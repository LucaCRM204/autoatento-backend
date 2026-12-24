/** Bots propios de los CRMs que pasan: de quién es cada número y dónde están sus fotos y audios. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
// El entorno va primero: define a qué base se conecta todo lo demás
require('../testing/entorno');
const wa = require('../services/waBot');
const request = require('supertest');

describe('bots propios', () => {
  it('reconoce la sesión de los tres bots y descarta las de otro CRM', () => {
    assert.deepEqual(['user_22', 'sup_507', 'ger_21'].map(wa.usuarioDeSesion), [22, 507, 21]);
    assert.deepEqual(['goldplan:sup_507', 'crm', '', null, 'user_x', 'sup_5_1'].map(wa.usuarioDeSesion), [null, null, null, null, null, null]);
  });
  it('los adjuntos se piden con la sesión del CRM; una ruta rara no se arma', () => {
    const tok = 'a'.repeat(40);
    assert.deepEqual(wa.conLinks(7, [{ media_url: `wa-media:${tok}` }, { media_url: '/media/1_549.jpg' }, { media_url: '/media/../../etc' }, { media_url: null }]).map((m) => m.media_url),
      [`/whatsapp/leads/7/media/${tok}`, '/whatsapp/leads/7/media-bot/1_549.jpg', null, null]);
  });
});

describe('la ficha contesta por la línea del cliente', () => {
  let srv; let E; let A; let v1; let v2; let ow; let pararBot; let visto;
  const TEL = '5491144445555';
  const api = () => request(srv.base);
  before(async () => {
    E = require('../testing/entorno');
    await E.preparar();
    A = await E.crearTenant('lin', { config: { wa_bot_url: '' } });
    const { levantarServer } = require('../scripts/lib/test-server');
    // Como en producción: hay un bot de la plataforma. Acá apunta a un puerto muerto: si alguien lo llama, falla con 502
    srv = await levantarServer({ TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '500', AGENT_DISABLED: '1', RESEND_API_KEY: '', PYMEATENTA_BOT_URL: 'http://127.0.0.1:9', PYMEATENTA_BOT_SECRET: 'x'.repeat(32) });
    const entrar = async (email) => {
      const r = await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email, password: E.PASSWORD });
      return (m, ruta) => api()[m](ruta).set('X-Tenant', A.slug).set('Authorization', `Bearer ${r.body.token}`);
    };
    v1 = await entrar('vend1@test.local'); v2 = await entrar('vend2@test.local'); ow = await entrar('owner@test.local');
    await E.enBase(A, 'UPDATE leads SET telefono = ? WHERE id = ?', [TEL, A.ids.lead]);
    await E.enBase(A, "INSERT INTO wa_messages (session_id, lead_id, phone, direction, message, media_type, media_url) VALUES ('user_77', ?, ?, 'in', '[Archivo] nota.html', 'document', ?)", [A.ids.lead, TEL, `wa-media:${'b'.repeat(40)}`]);
    await E.enBase(A, "INSERT INTO wa_media (token, phone, tipo, mime, nombre, bytes, datos) VALUES (?, ?, 'document', 'text/html', 'nota.html', 9, '<b>x</b>'), (?, '5491199998888', 'image', 'image/png', NULL, 3, 'png')", ['b'.repeat(40), TEL, 'c'.repeat(40)]);
    await E.enBase(A, "INSERT INTO wa_conversations (phone, session_id, step, lead_sent, data) VALUES (?, 'user_77', 'lead_enviado', 1, '{\"modelo\":\"Cronos\"}')", [TEL]);
  });
  after(async () => { pararBot?.(); if (srv) await srv.stop(); if (E) await E.limpiar(); });
  const mandar = (q, message = 'ok') => q('post', `/api/whatsapp/leads/${A.ids.lead}/send`).send({ message });
  const ver = async (q = v1) => (await q('get', `/api/whatsapp/leads/${A.ids.lead}`)).body;
  /** Lo que hace el bot en la PC: avisa que está vivo y toma la cola. */
  const prenderBot = (resultado) => {
    visto = [];
    const t = setInterval(async () => {
      await E.enBase(A, "INSERT INTO wa_lineas (linea, conectada, latido) VALUES ('user_77', 1, NOW()) ON DUPLICATE KEY UPDATE conectada = 1, latido = NOW()").catch(() => {});
      if (!resultado) return;
      for (const p of await E.enBase(A, "SELECT * FROM wa_cola WHERE estado = 'pendiente'").catch(() => [])) {
        visto.push(typeof p.cuerpo === 'string' ? JSON.parse(p.cuerpo) : p.cuerpo);
        await E.enBase(A, 'UPDATE wa_cola SET estado = ?, error = ? WHERE id = ?', [resultado, resultado === 'error' ? 'El número no tiene WhatsApp' : null, p.id]);
      }
    }, 200);
    return () => clearInterval(t);
  };

  it('sin la línea conectada avisa claro y no prueba por otra', async () => {
    const c = await ver();
    assert.equal(c.linea.conectada, false);
    assert.equal(c.puedeAudio, true);
    assert.equal(c.conversation.derivado, true);
    const r = await mandar(v1);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /línea por la que escribió este cliente no está conectada/);
  });
  it('con la prueba abierta sale por esa línea y el bot se pausa solo', async () => {
    pararBot = prenderBot('enviado');
    await new Promise((r) => setTimeout(r, 600));
    assert.deepEqual([(await ver()).linea.tipo, (await ver()).linea.conectada], ['prueba', true]);
    const r = await mandar(v1, 'hola desde la ficha');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([visto[0].sesion, visto[0].phone, visto[0].texto, visto[0].sentBy], ['user_77', TEL, 'hola desde la ficha', 'vendedor']);
    const c = await ver();
    assert.equal(c.conversation.vendorTakeover, true);
    assert.equal(c.conversation.pausaMotivo, 'vendedor');
  });
  it('"Volver a activar bot" lo deja atender aunque ya hubiera derivado, sin perder los datos', async () => {
    assert.equal((await v1('post', `/api/whatsapp/leads/${A.ids.lead}/takeover`).send({ vendedor: false })).status, 200);
    const [c] = await E.enBase(A, 'SELECT * FROM wa_conversations WHERE phone = ?', [TEL]);
    const d = typeof c.data === 'string' ? JSON.parse(c.data) : c.data;
    assert.deepEqual([c.vendor_takeover, c.step, d.reactivado, d.modelo], [0, 'conversando', true, 'Cronos']);
  });
  it('si el bot avisa un error, se muestra; si no contesta, el mensaje se anula y no sale tarde', async () => {
    pararBot(); pararBot = prenderBot('error');
    let r = await mandar(v1);
    assert.deepEqual([r.status, r.body.error], [409, 'El número no tiene WhatsApp']);
    pararBot(); pararBot = prenderBot(null);
    r = await mandar(v1, 'nadie lo toma');
    assert.equal(r.status, 409);
    assert.match(r.body.error, /no se mandó/);
    const [ult] = await E.enBase(A, 'SELECT estado FROM wa_cola ORDER BY id DESC LIMIT 1');
    assert.equal(ult.estado, 'vencido');
    pararBot();
    await E.enBase(A, 'UPDATE wa_lineas SET latido = NOW() - INTERVAL 60 SECOND');
    assert.match((await ver()).linea.aviso, /La prueba terminó/);
  });
  it('los archivos los ve solo quien ve ese lead, y uno peligroso se descarga en vez de abrirse', async () => {
    const url = (await ver()).messages.find((m) => m.media_type === 'document').media_url;
    const r = await v1('get', `/api${url}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/octet-stream');
    assert.match(r.headers['content-disposition'], /^attachment/);
    assert.equal((await ow('get', `/api${url}`)).status, 200);
    assert.equal((await v2('get', `/api${url}`)).status, 403, 'otro vendedor no');
    assert.equal((await api().get(`/api${url}`).set('X-Tenant', A.slug)).status, 401, 'sin sesión no');
    assert.equal((await v1('get', `/api/whatsapp/leads/${A.ids.lead}/media/${'c'.repeat(40)}`)).status, 404, 'archivo de otro cliente');
    assert.equal((await api().get(`/api/t/${A.slug}/whatsapp/media/${'b'.repeat(40)}`)).status, 404, 'ya no hay link público');
  });
});
