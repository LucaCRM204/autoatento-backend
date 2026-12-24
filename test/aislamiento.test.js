/**
 * Tests de aislamiento multi-tenant (Fase 4).
 *
 *   npm test        (Linux / bash)
 *   npm.cmd test    (Windows PowerShell)
 *
 * Levanta el server real en un puerto libre contra la MySQL de desarrollo, con
 * dos tenants de prueba propios (crm_test_<run>_a / _b) que crea y borra
 * (ver testing/entorno.js). Usa node:test + supertest + socket.io-client.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { io: ioClient } = require('socket.io-client');
const E = require('../testing/entorno');
const { levantarServer } = require('../scripts/lib/test-server');
const { listMigrations } = require('../tenancy/migrate');
const { getControlPool } = require('../tenancy/control');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

// Graph API falsa (Meta) para los formularios de Lead Ads y las imágenes de anuncios
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const META = { pagina: '1234567890', token: 'TOKEN_PAGINA_DE_PRUEBA_123456789', secreto: 'secreto-app-meta-prueba', verificar: 'verificar-meta-prueba' };
let graphSrv;
let GRAPH;
function iniciarGraph() {
  return new Promise((resolve) => {
    graphSrv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const json = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/img/anuncio.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
      if (u.searchParams.get('access_token') !== META.token) return json({ error: { message: 'Invalid OAuth access token', code: 190 } }, 400);
      const p = u.pathname;
      if (p === `/${META.pagina}/subscribed_apps`) return json(req.method === 'POST' ? { success: true } : { data: [] });
      if (p === `/${META.pagina}`) return json({ id: META.pagina, name: 'Página de prueba' });
      if (p === '/777') return json({ id: '777', name: 'Formulario otoño' });
      if (p === '/2385') return json({ id: '2385', name: 'Anuncio otoño', creative: { title: 'Tu depto en cuotas', body: 'Cuotas fijas en pesos', thumbnail_url: `${GRAPH}/img/anuncio.png`, image_url: `${GRAPH}/img/anuncio.png`, effective_object_story_id: '111_222' } });
      if (/^\/9\d+$/.test(p)) {
        return json({
          id: p.slice(1), created_time: '2026-12-06T12:00:00+0000', ad_id: '2385', ad_name: 'Anuncio otoño', adset_id: '55', adset_name: 'Conjunto CABA',
          campaign_id: '44', campaign_name: 'Campaña otoño', form_id: '777',
          field_data: [
            { name: 'full_name', values: ['Ana Meta'] }, { name: 'phone_number', values: ['+5491155550123'] },
            { name: 'email', values: ['ana@meta.test'] }, { name: 'que_buscas', values: ['Departamento 2 ambientes'] },
          ],
        });
      }
      json({ error: { message: `No existe ${p}` } }, 404);
    });
    graphSrv.listen(0, '127.0.0.1', () => { GRAPH = `http://127.0.0.1:${graphSrv.address().port}`; resolve(); });
  });
}

// Bot de WhatsApp de Sando Call falso (pymeatenta-bot): anota lo que le pide el CRM
const BOT_SECRETO = 'secreto-bot-pymeatenta-de-prueba-123';
const botF = { pedidos: [], estado: { registrado: true, estado: 'esperando_qr', telefono: null, qr: 'data:image/png;base64,QRPRUEBA' } };
function iniciarBotFalso() {
  return new Promise((resolve) => {
    botF.srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        const body = b ? JSON.parse(b) : null;
        botF.pedidos.push({ metodo: req.method, ruta: req.url, key: req.headers['x-agent-key'], body });
        const json = (o, st = 200) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (req.headers['x-agent-key'] !== BOT_SECRETO) return json({ ok: false, error: 'No autorizado' }, 401);
        if (req.url.endsWith('/enviar')) return json({ ok: true, wa_id: `WA${botF.pedidos.length}` });
        if (req.url.endsWith('/desconectar')) return json({ ok: true, registrado: true, estado: 'desconectado' });
        json({ ok: true, ...botF.estado });
      });
    });
    botF.srv.listen(0, '127.0.0.1', () => { botF.url = `http://127.0.0.1:${botF.srv.address().port}`; resolve(); });
  });
}

// Emails del server de prueba (MAIL_TRANSPORT=archivo): una línea JSON por email
const MAILS = path.join(os.tmpdir(), `pymeatenta-mails-${process.pid}.jsonl`);
const mails = () => (fs.existsSync(MAILS) ? fs.readFileSync(MAILS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const ultimoMail = (para) => mails().filter((m) => m.para === para).pop();
const tokenDe = (link) => new URL(link).searchParams.get('token');

let srv;
const BASE = 'pymeatenta.test'; // BASE_DOMAIN del server de prueba
let A; // tenant con todos los módulos
let B; // tenant con el módulo metas apagado
let C; // rubro servicios: formulario web público
let P; // número de WhatsApp de Sando Call (tenant casa)
const tok = {}; // tokens: tok.A, tok.B, tok.vendA, ...

const api = () => request(srv.base);
const comoA = (r) => r.set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.A}`);
const comoB = (r) => r.set('X-Tenant', B.slug).set('Authorization', `Bearer ${tok.B}`);
const como = (t) => (t === A ? comoA : comoB);
const otro = (t) => (t === A ? B : A);
const txt = (res) => JSON.stringify(res.body);

async function login(t, email = 'owner@test.local') {
  let r = await api().post('/api/auth/login').set('X-Tenant', t.slug).send({ email, password: E.PASSWORD });
  // Tenant recién creado por el test (otro proceso): el server lo ve cuando vence su caché (TENANT_CACHE_TTL_MS = 500)
  for (let i = 0; i < 5 && r.status === 404 && /Tenant inexistente/.test(txt(r)); i++) {
    await new Promise((ok) => setTimeout(ok, 300));
    r = await api().post('/api/auth/login').set('X-Tenant', t.slug).send({ email, password: E.PASSWORD });
  }
  assert.equal(r.status, 200, `login ${email} en ${t.slug}: ${txt(r)}`);
  return r.body;
}

function conectar(token, slug) {
  return new Promise((resolve) => {
    const s = ioClient(srv.base, { auth: { token, tenant: slug }, transports: ['websocket'], reconnection: false, timeout: 5000 });
    const st = { s, ok: false, eventos: [], desconectado: false };
    s.onAny((ev, data) => st.eventos.push({ ev, data }));
    s.on('disconnect', (motivo) => { st.desconectado = true; st.motivo = `${motivo} @${new Date().toISOString()}`; });
    s.on('connect', () => { st.ok = true; resolve(st); });
    s.on('connect_error', (e) => { st.error = e.message; resolve(st); });
  });
}

before(async () => {
  await E.preparar();
  A = await E.crearTenant('a');
  B = await E.crearTenant('b', { modulos: { metas: false }, tz: 'America/Montevideo', rubro: 'inmobiliaria' });
  C = await E.crearTenant('c', { rubro: 'servicios' });
  P = await E.crearTenant('p'); // número de Sando Call (COBRANZAS_WA_SLUG): links y avisos por WhatsApp
  await require('../tenancy/provision').actualizarTenant(P.id, { config: { wa_bot_url: null } });
  await E.crearSuperadmin();
  await iniciarGraph();
  await iniciarBotFalso();
  srv = await levantarServer({
    META_GRAPH_URL: GRAPH,
    META_APP_SECRET: META.secreto,
    META_VERIFY_TOKEN: META.verificar,
    ORIGEN_MEDIA_LOCAL: '1',
    TENANTS_SOLO_PREFIJO: E.PREFIJO, // los loops solo procesan los tenants de esta corrida
    ACCEPTANCE_CHECK_MS: '2000',
    SUSPENSION_WATCH_MS: '1500',
    TENANT_CACHE_TTL_MS: '500',
    AGENT_DISABLED: '0',
    BASE_DOMAIN: BASE,
    MAIL_TRANSPORT: 'archivo',
    MAIL_ARCHIVO: MAILS,
    CORS_ORIGINS: 'https://permitido.test',
    RESEND_API_KEY: '',
    IA_TOPE_USD_DEFAULT: '',
    PUBLIC_LEADS_POR_MINUTO: '3',
    PUBLIC_LEADS_POR_HORA: '100',
    PUBLIC_LEADS_TENANT_POR_HORA: '1000',
    PYMEATENTA_BOT_URL: botF.url,
    PYMEATENTA_BOT_SECRET: BOT_SECRETO,
    COBRANZAS_WA_SLUG: P.slug,
  });
  tok.A = (await login(A)).token;
  tok.B = (await login(B)).token;
  const vA = await login(A, 'vend1@test.local');
  tok.vendA = vA.token;
  tok.vendB = (await login(B, 'vend1@test.local')).token;
});

after(async () => {
  if (srv) await srv.stop();
  if (graphSrv) graphSrv.close();
  if (botF.srv) botF.srv.close();
  try { fs.unlinkSync(MAILS); } catch { /* no estaba */ }
  await E.limpiar();
});

describe('setup', () => {
  it('cada tenant de prueba se creó con todas las migraciones y su owner', () => {
    assert.equal(A.migraciones.aplicadas.length, listMigrations().length);
    assert.equal(B.migraciones.aplicadas.length, listMigrations().length);
  });
});

describe('resolución de tenant', () => {
  it('sin X-Tenant -> 400', async () => {
    assert.equal((await api().get('/api/leads')).status, 400);
  });
  it('tenant inexistente -> 404', async () => {
    assert.equal((await api().get('/api/leads').set('X-Tenant', `${E.PREFIJO}nada`)).status, 404);
  });
  it('/api/public/tenant devuelve branding y módulos sin secretos', async () => {
    const r = await api().get('/api/public/tenant').query({ host: `${A.slug}.localhost` });
    assert.equal(r.status, 200);
    assert.equal(r.body.slug, A.slug);
    const s = txt(r);
    for (const k of Object.values(A.keys)) assert.ok(!s.includes(k), 'no expone lead_api_keys');
    assert.ok(!/mysql:|v1:|wa_bot_key|password/i.test(s), s);
  });
});

describe('subdominios automáticos (BASE_DOMAIN)', () => {
  const porHost = (host) => api().get('/api/public/tenant').query({ host });
  it('<slug>.BASE_DOMAIN resuelve el tenant sin cargarlo en dominios', async () => {
    const r = await porHost(`${A.slug}.${BASE}`);
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.slug, A.slug);
    assert.equal((await porHost(`${B.slug}.${BASE.toUpperCase()}:443`)).body.slug, B.slug);
  });
  it('el dominio propio del cliente sigue funcionando', async () => {
    assert.equal((await porHost(`crm.${A.slug}.test`)).body.slug, A.slug);
    assert.equal((await porHost(`www.crm.${B.slug}.test`)).body.slug, B.slug);
  });
  it('<slug>.localhost en desarrollo', async () => {
    assert.equal((await porHost(`${A.slug}.localhost`)).body.slug, A.slug);
  });
  it('dominio base, reservados, dos niveles o slug inexistente -> 404', async () => {
    for (const host of [BASE, `www.${BASE}`, `app.${BASE}`, `x.${A.slug}.${BASE}`, `${E.PREFIJO}nada.${BASE}`, `${A.slug}.otro-dominio.test`]) {
      assert.equal((await porHost(host)).status, 404, host);
    }
  });
});

describe('JWT con tid', () => {
  it('el login firma el tid del tenant', () => {
    assert.equal(jwt.decode(tok.A).tid, A.id);
    assert.equal(jwt.decode(tok.B).tid, B.id);
  });
  it('token de A usado en B -> 401', async () => {
    const r = await api().get('/api/leads').set('X-Tenant', B.slug).set('Authorization', `Bearer ${tok.A}`);
    assert.equal(r.status, 401);
  });
  it('token de B usado en A -> 401', async () => {
    const r = await api().get('/api/leads').set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.B}`);
    assert.equal(r.status, 401);
  });
  it('token sin tid -> 401', async () => {
    const sinTid = jwt.sign({ id: A.ids.owner, uid: A.ids.owner, role: 'owner' }, process.env.JWT_SECRET, { expiresIn: '5m' });
    const r = await api().get('/api/leads').set('X-Tenant', A.slug).set('Authorization', `Bearer ${sinTid}`);
    assert.equal(r.status, 401);
  });
  it('mismo email y contraseña: cada login da el usuario de su base', async () => {
    const a = await login(A);
    const b = await login(B);
    assert.notEqual(jwt.decode(a.token).tid, jwt.decode(b.token).tid);
    assert.match(a.user.name, new RegExp(A.marca));
    assert.match(b.user.name, new RegExp(B.marca));
  });
});

describe('A no ve datos de B (y viceversa)', () => {
  // [descripción, ruta(t), conDatos]
  const recursos = [
    ['leads', () => '/api/leads'],
    ['lead por id', (t) => `/api/leads/${t.ids.lead}`],
    ['notas', (t) => `/api/notas/leads/${t.ids.lead}/notas`],
    ['alertas', () => '/api/alertas'],
    ['tareas', () => '/api/tareas'],
    ['mensajes de WhatsApp', (t) => `/api/whatsapp/leads/${t.ids.lead}`],
    ['recordatorios', (t) => `/api/recordatorios/leads/${t.ids.lead}/recordatorios`],
    ['acciones del agente', () => '/api/agent/actions?estado=pending'],
    ['usuarios', () => '/api/users'],
  ];
  for (const [nombre, ruta] of recursos) {
    for (const lado of ['A', 'B']) {
      it(`${nombre}: ${lado} ve lo suyo y nada del otro`, async () => {
        const t = lado === 'A' ? A : B;
        const r = await como(t)(api().get(ruta(t)));
        assert.equal(r.status, 200, `${ruta(t)} -> ${r.status} ${txt(r).slice(0, 200)}`);
        assert.ok(txt(r).includes(t.marca), `${ruta(t)} no trae datos de ${t.slug}`);
        assert.ok(!txt(r).includes(otro(t).marca), `${ruta(t)} trae datos del otro tenant`);
      });
    }
  }

  it('un id que solo existe en B da 404 en A', async () => {
    const [{ id }] = await E.enBase(B, "SELECT MAX(id) + 1000 AS id FROM leads");
    await E.enBase(B, "INSERT INTO leads (id, nombre, telefono, modelo) VALUES (?, ?, '1', 'X')", [id, `Solo ${B.marca}`]);
    assert.equal((await comoA(api().get(`/api/leads/${id}`))).status, 404);
    assert.equal((await comoB(api().get(`/api/leads/${id}`))).status, 200);
  });

  it('una nota creada en A no aparece en B aunque el lead tenga el mismo id', async () => {
    assert.equal(A.ids.lead, B.ids.lead, 'los dos tenants tienen ids iguales (bases separadas)');
    const r = await comoA(api().post(`/api/notas/leads/${A.ids.lead}/notas`)).send({ texto: `Nueva ${A.marca}` });
    assert.equal(r.status, 200, txt(r));
    const enB = await comoB(api().get(`/api/notas/leads/${B.ids.lead}/notas`));
    assert.ok(!txt(enB).includes(`Nueva ${A.marca}`));
  });

  it('webhook: la key de A solo sirve en A', async () => {
    const ok = await api().post(`/api/t/${A.slug}/webhooks/whatsapp-bot`).set('x-api-key', A.keys['whatsapp-bot'])
      .send({ nombre: `Webhook ${A.marca}`, telefono: '1144440000' });
    assert.equal(ok.status, 200, txt(ok));
    const cruzada = await api().post(`/api/t/${B.slug}/webhooks/whatsapp-bot`).set('x-api-key', A.keys['whatsapp-bot'])
      .send({ nombre: 'X', telefono: '1' });
    assert.equal(cruzada.status, 401);
    const leadsB = await comoB(api().get('/api/leads'));
    assert.ok(!txt(leadsB).includes(`Webhook ${A.marca}`));
  });
});

describe('sockets aislados', () => {
  let sA;
  let sB;
  before(async () => {
    sA = await conectar(tok.A, A.slug);
    sB = await conectar(tok.B, B.slug);
  });
  after(() => { sA?.s.close(); sB?.s.close(); });

  it('cada uno conecta a su tenant', () => {
    assert.ok(sA.ok, sA.error);
    assert.ok(sB.ok, sB.error);
  });
  it('token de A pidiendo el tenant B -> rechazado', async () => {
    const x = await conectar(tok.A, B.slug);
    x.s.close();
    assert.equal(x.ok, false);
  });
  it('sin tenant -> rechazado', async () => {
    const x = await conectar(tok.A, '');
    x.s.close();
    assert.equal(x.ok, false);
  });
  it('un lead creado en A llega a A y no a B', async () => {
    const r = await comoA(api().post('/api/leads')).send({ nombre: `Socket ${A.marca}`, telefono: `11${Date.now() % 1e8}`, modelo: 'Cronos' });
    assert.equal(r.status, 200, txt(r));
    const llego = await E.esperar(() => sA.eventos.some((e) => e.ev === 'lead:created' && e.data?.nombre === `Socket ${A.marca}`), { ms: 5000, cada: 100 });
    assert.ok(llego, 'A no recibió lead:created');
    await new Promise((res) => setTimeout(res, 800));
    assert.ok(!sB.eventos.some((e) => JSON.stringify(e.data ?? '').includes(A.marca)), 'B recibió un evento de A');
    assert.ok(!sB.eventos.some((e) => e.ev === 'lead:created'));
  });
  it('presencia separada: users:online de B no incluye usuarios de A', async () => {
    const vend = await conectar(tok.vendA, A.slug);
    await new Promise((res) => setTimeout(res, 600));
    vend.s.close();
    const r = await comoB(api().get('/api/activity/online'));
    assert.equal(r.status, 200);
    assert.ok(r.body.users.every((u) => !String(u.odUserName || '').includes(A.marca)), txt(r));
  });
});

describe('loops en segundo plano por tenant', () => {
  it('checker de aceptación: cada oferta vencida pasa al otro vendedor de su propio tenant', async () => {
    let estado = {};
    const listo = await E.esperar(async () => {
      const [a] = await E.enBase(A, 'SELECT current_offer_to, pending_acceptance, acceptance_attempts, acceptance_expires_at FROM leads WHERE id = ?', [A.ids.ofertado]);
      const [b] = await E.enBase(B, 'SELECT current_offer_to, pending_acceptance, acceptance_attempts, acceptance_expires_at FROM leads WHERE id = ?', [B.ids.ofertado]);
      estado = { a, b, v2A: A.ids.v2, v2B: B.ids.v2 };
      return a.current_offer_to === A.ids.v2 && b.current_offer_to === B.ids.v2;
    }, { ms: 30000 });
    assert.ok(listo, `la oferta vencida no pasó a vend2 en los dos tenants: ${JSON.stringify(estado)}`);
    // La oferta nueva vence en 10 minutos (NOW() + INTERVAL en MySQL): no tiene
    // que seguir rotando, sin importar la zona horaria del proceso de Node.
    await new Promise((res) => setTimeout(res, 5000));
    const [a2] = await E.enBase(A, 'SELECT current_offer_to, TIMESTAMPDIFF(MINUTE, NOW(), acceptance_expires_at) AS faltan FROM leads WHERE id = ?', [A.ids.ofertado]);
    assert.equal(a2.current_offer_to, A.ids.v2, 'la oferta siguió rotando entre vendedores');
    assert.ok(a2.faltan >= 8 && a2.faltan <= 10, `vencimiento fuera de rango: faltan ${a2.faltan} min`);
    const logA = await E.enBase(A, "SELECT COUNT(*) AS n FROM lead_acceptance_log WHERE lead_id = ? AND action = 'timeout'", [A.ids.ofertado]);
    const logB = await E.enBase(B, "SELECT COUNT(*) AS n FROM lead_acceptance_log WHERE lead_id = ? AND action = 'timeout'", [B.ids.ofertado]);
    assert.ok(logA[0].n >= 1 && logB[0].n >= 1);
  });
  it('scanner: el recordatorio vencido genera la alerta en su tenant y con sus datos', async () => {
    const alertas = await E.esperar(async () => {
      const a = await E.enBase(A, "SELECT message FROM alertas WHERE type = 'recordatorio' AND message LIKE '⏰%'");
      const b = await E.enBase(B, "SELECT message FROM alertas WHERE type = 'recordatorio' AND message LIKE '⏰%'");
      return a.length && b.length ? { a, b } : null;
    }, { ms: 40000 });
    assert.ok(alertas, 'no se generaron las alertas de recordatorio');
    assert.equal(alertas.a.length, 1);
    assert.equal(alertas.b.length, 1);
    assert.ok(alertas.a[0].message.includes(`Vencido ${A.marca}`) && !alertas.a[0].message.includes(B.marca));
    assert.ok(alertas.b[0].message.includes(`Vencido ${B.marca}`) && !alertas.b[0].message.includes(A.marca));
  });
});

describe('fechas independientes de la zona horaria del proceso', () => {
  it('completar un recordatorio guarda completed_at con la hora de MySQL', async () => {
    const [rec] = await E.enBase(A, "SELECT id FROM recordatorios WHERE descripcion = ?", [`Recordatorio ${A.marca}`]);
    const r = await comoA(api().put(`/api/recordatorios/recordatorios/${rec.id}`)).send({ completado: true });
    assert.equal(r.status, 200, txt(r));
    const [fila] = await E.enBase(A, 'SELECT completado, ABS(TIMESTAMPDIFF(SECOND, completed_at, NOW())) AS dif FROM recordatorios WHERE id = ?', [rec.id]);
    assert.equal(Number(fila.completado), 1);
    assert.ok(fila.dif < 60, `completed_at desfasado ${fila.dif} s`);
  });
  it('/recordatorios/verificar usa la hora local del tenant', async () => {
    // verificar devuelve los recordatorios del usuario: el lead es de vend1
    const r = await api().get('/api/recordatorios/recordatorios/verificar').set('X-Tenant', B.slug).set('Authorization', `Bearer ${tok.vendB}`);
    assert.equal(r.status, 200, txt(r));
    const desc = r.body.recordatorios.map((x) => x.descripcion);
    // B está en America/Montevideo: el "vencido hace 5 min" aparece y el de mañana no
    assert.ok(desc.includes(`Vencido ${B.marca}`), JSON.stringify(desc));
    assert.ok(!desc.includes(`Recordatorio ${B.marca}`), JSON.stringify(desc));
  });
});

describe('módulos', () => {
  it('módulo apagado (metas en B) -> 403', async () => {
    const r = await comoB(api().get('/api/metas'));
    assert.equal(r.status, 403);
    assert.equal(r.body.modulo, 'metas');
  });
  it('el mismo módulo prendido en A responde', async () => {
    assert.equal((await comoA(api().get('/api/metas'))).status, 200);
  });
  it('/api/public/tenant informa el módulo apagado', async () => {
    const r = await api().get('/api/public/tenant').query({ slug: B.slug });
    assert.equal(r.body.modulos.metas, false);
    assert.equal(r.body.modulos.agente_ia, true);
  });
});

describe('multi-rubro (A concesionaria, B inmobiliaria)', () => {
  it('/api/public/tenant trae la config del rubro de cada uno, sin prompts', async () => {
    const a = await api().get('/api/public/tenant').query({ slug: A.slug });
    const b = await api().get('/api/public/tenant').query({ slug: B.slug });
    assert.equal(a.body.crm.rubro, 'concesionaria');
    assert.equal(b.body.crm.rubro, 'inmobiliaria');
    assert.ok(b.body.crm.etapas.some((e) => e.key === 'visita_agendada'));
    assert.ok(!a.body.crm.etapas.some((e) => e.key === 'visita_agendada'));
    assert.equal(b.body.crm.vocabulario.leads, 'Consultas');
    assert.ok(!('prompt_bot' in b.body.crm) && !('prompt_agente' in b.body.crm));
  });
  it('el rubro apaga presupuestos en la inmobiliaria y lo deja en la concesionaria', async () => {
    const a = await api().get('/api/public/tenant').query({ slug: A.slug });
    const b = await api().get('/api/public/tenant').query({ slug: B.slug });
    assert.equal(a.body.modulos.presupuestos, true);
    assert.equal(b.body.modulos.presupuestos, false);
    assert.equal(b.body.modulos.metas, false, 'los módulos pedidos explícitamente ganan');
  });
  it('/api/configuracion: el dueño ve los prompts, el vendedor no y no puede editar', async () => {
    const owner = await comoB(api().get('/api/configuracion'));
    assert.equal(owner.status, 200);
    assert.equal(owner.body.puede_editar, true);
    assert.match(owner.body.crm.prompt_bot, /inmobiliaria/);
    const vend = await api().get('/api/configuracion').set('X-Tenant', B.slug).set('Authorization', `Bearer ${tok.vendB}`);
    assert.equal(vend.status, 200);
    assert.equal(vend.body.puede_editar, false);
    assert.ok(!('prompt_bot' in vend.body.crm));
    const put = await api().put('/api/configuracion/crm').set('X-Tenant', B.slug).set('Authorization', `Bearer ${tok.vendB}`)
      .send({ etiquetas: [] });
    assert.equal(put.status, 403);
  });
  it('validación: no se puede sacar una etapa de sistema ni usar colores inventados', async () => {
    const sinVendido = (await comoB(api().get('/api/configuracion'))).body.crm.etapas.filter((e) => e.key !== 'vendido');
    assert.equal((await comoB(api().put('/api/configuracion/crm').send({ etapas: sinVendido }))).status, 400);
    const r = await comoB(api().put('/api/configuracion/crm').send({ etiquetas: [{ key: 'x', label: 'X', color: '#fff' }] }));
    assert.equal(r.status, 400);
    assert.equal((await comoB(api().put('/api/configuracion/crm').send({ inventada: 1 }))).status, 400);
  });
  it('lo que edita B no cambia a A, y "volver a la plantilla" lo restaura', async () => {
    const tags = [{ key: 'urgente', label: 'Urgente', color: 'rojo', icono: '🚨' }];
    const r = await comoB(api().put('/api/configuracion/crm').send({ etiquetas: tags }));
    assert.equal(r.status, 200, txt(r));
    assert.deepEqual(r.body.crm.etiquetas.map((t) => t.key), ['urgente']);
    assert.ok(r.body.crm.personalizado.includes('etiquetas'));
    const a = await comoA(api().get('/api/configuracion'));
    assert.deepEqual(a.body.crm.etiquetas.map((t) => t.key), ['caliente', 'tibio', 'frio']);
    const vuelta = await comoB(api().put('/api/configuracion/crm').send({ etiquetas: null }));
    assert.deepEqual(vuelta.body.crm.etiquetas.map((t) => t.key), ['caliente', 'tibio', 'frio']);
    const [aud] = await getControlPool().execute(
      "SELECT actor_tipo, accion FROM audit_log WHERE tenant_id = ? AND accion = 'config_crm'", [B.id]);
    assert.ok(aud.length >= 2 && aud.every((x) => x.actor_tipo === 'usuario'));
  });
  it('alta de lead: campos y etiqueta del rubro, obligatorios según el rubro', async () => {
    const falta = await comoB(api().post('/api/leads').send({ nombre: 'Sin operación', telefono: '1144440001' }));
    assert.equal(falta.status, 400, txt(falta));
    assert.match(falta.body.error, /Operación/);
    const ok = await comoB(api().post('/api/leads').send({
      nombre: 'Consulta depto', telefono: '1144440002', etiqueta: 'caliente',
      campos: { operacion: 'Alquiler', zona: 'Centro', ambientes: '3', inventado: 'x' },
    }));
    assert.ok([200, 201].includes(ok.status), txt(ok));
    const lead = ok.body.lead || ok.body;
    const [row] = await E.enBase(B, 'SELECT campos, etiqueta, modelo, fuente FROM leads WHERE id = ?', [lead.id]);
    const campos = typeof row.campos === 'string' ? JSON.parse(row.campos) : row.campos;
    assert.deepEqual(campos, { operacion: 'Alquiler', zona: 'Centro', ambientes: 3 });
    assert.equal(row.etiqueta, 'caliente');
    assert.equal(row.modelo, null);
    assert.notEqual(row.fuente, 'community');
    // En la concesionaria el modelo sigue siendo obligatorio
    const sinModelo = await comoA(api().post('/api/leads').send({ nombre: 'Sin modelo', telefono: '1144440003' }));
    assert.equal(sinModelo.status, 400, txt(sinModelo));
    // Etiqueta que no existe
    const mala = await comoB(api().post('/api/leads').send({ nombre: 'X', telefono: '1144440004', etiqueta: 'tibiecito', campos: { operacion: 'Compra' } }));
    assert.equal(mala.status, 400);
  });
  it('las etapas propias valen solo en su tenant', async () => {
    const enB = await comoB(api().put(`/api/leads/${B.ids.lead}`).send({ estado: 'visita_agendada' }));
    assert.equal(enB.status, 200, txt(enB));
    const enA = await comoA(api().put(`/api/leads/${A.ids.lead}`).send({ estado: 'visita_agendada' }));
    assert.equal(enA.status, 400, txt(enA));
  });
  it('webhook del bot: fuente según el rubro y campos del payload', async () => {
    const r = await api().post(`/api/t/${B.slug}/webhooks/whatsapp-bot`).set('x-api-key', B.keys['whatsapp-bot'])
      .send({ nombre: 'Bot inmo', telefono: '5491144440010', campos: { operacion: 'Compra' }, etiqueta: 'tibio' });
    assert.ok([200, 201].includes(r.status), txt(r));
    const [row] = await E.enBase(B, "SELECT fuente, etiqueta, campos FROM leads WHERE telefono LIKE '%44440010' ORDER BY id DESC LIMIT 1");
    assert.equal(row.fuente, 'whatsapp');
    assert.equal(row.etiqueta, 'tibio');
  });
  it('bot-config: prompt del rubro con el nombre del tenant, solo con su API key', async () => {
    const r = await api().get(`/api/t/${B.slug}/webhooks/bot-config`).set('x-api-key', B.keys['whatsapp-bot']);
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.rubro, 'inmobiliaria');
    assert.ok(r.body.prompt.includes(r.body.empresa) && !r.body.prompt.includes('{{empresa}}'));
    assert.ok(r.body.campos.some((c) => c.key === 'operacion' && c.requerido));
    const cruzada = await api().get(`/api/t/${B.slug}/webhooks/bot-config`).set('x-api-key', A.keys['whatsapp-bot']);
    assert.equal(cruzada.status, 401);
  });
});

describe('usuarios: permisos por rol', () => {
  const comoVend = (r) => r.set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.vendA}`);
  it('un vendedor no puede crear usuarios (ni dueños)', async () => {
    const r = await comoVend(api().post('/api/users')).send({ name: 'Intruso', email: 'intruso@test.local', role: 'owner', password: 'clave-larga-123' });
    assert.equal(r.status, 403, txt(r));
  });
  it('un supervisor tampoco', async () => {
    const sup = await login(A, 'super@test.local');
    const r = await api().post('/api/users').set('X-Tenant', A.slug).set('Authorization', `Bearer ${sup.token}`)
      .send({ name: 'X', email: 'x@test.local', role: 'vendedor', reportsTo: A.ids.sup, password: 'clave-larga-123' });
    assert.equal(r.status, 403);
  });
  it('el vendedor cambia su nombre pero no su rol ni su estado', async () => {
    assert.equal((await comoVend(api().put(`/api/users/${A.ids.v1}`)).send({ role: 'owner' })).status, 403);
    assert.equal((await comoVend(api().put(`/api/users/${A.ids.v1}`)).send({ active: 0 })).status, 403);
    assert.equal((await comoVend(api().put(`/api/users/${A.ids.v2}`)).send({ name: 'Otro' })).status, 403);
    const ok = await comoVend(api().put(`/api/users/${A.ids.v1}`)).send({ name: `Vend1 ${A.marca}` });
    assert.equal(ok.status, 200, txt(ok));
  });
  it('la lista de usuarios no trae contraseñas', async () => {
    const r = await comoVend(api().get('/api/users'));
    assert.equal(r.status, 200);
    assert.ok(!/password|\$2[aby]\$/.test(txt(r)));
  });
  it('no se puede dejar la cuenta sin dueño ni borrarse a uno mismo', async () => {
    assert.equal((await comoA(api().put(`/api/users/${A.ids.owner}`)).send({ active: 0 })).status, 403);
    assert.equal((await comoA(api().delete(`/api/users/${A.ids.owner}`))).status, 400);
  });
  it('usuario desactivado: no hace login ni conecta el socket', async () => {
    const v2 = await login(A, 'vend2@test.local');
    assert.equal((await comoA(api().put(`/api/users/${A.ids.v2}`)).send({ active: 0 })).status, 200);
    const r = await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email: 'vend2@test.local', password: E.PASSWORD });
    assert.equal(r.status, 403, txt(r));
    const s = await conectar(v2.token, A.slug);
    assert.ok(!s.ok, 'el socket de un usuario desactivado no conecta');
    s.s.close();
    // 401 (no 403): la sesión ya no sirve y el front vuelve al login
    const r2 = await api().get('/api/leads').set('X-Tenant', A.slug).set('Authorization', `Bearer ${v2.token}`);
    assert.equal(r2.status, 401, txt(r2));
    assert.equal(r2.body.codigo, 'usuario_inactivo');
    assert.equal((await comoA(api().put(`/api/users/${A.ids.v2}`)).send({ active: 1 })).status, 200);
  });
});

describe('permisos sobre leads según la jerarquía', () => {
  let tokV2;
  let tokSup;
  let deV1;
  let deV2;
  let sinAsignar;
  const como = (tk) => (r) => r.set('X-Tenant', A.slug).set('Authorization', `Bearer ${tk}`);
  const comoV1 = (r) => como(tok.vendA)(r);
  const crear = async (body) => {
    const r = await comoA(api().post('/api/leads')).send({ telefono: `11${Date.now() % 1e8}${Math.floor(Math.random() * 90 + 10)}`, modelo: 'Auto', ...body });
    assert.equal(r.status, 200, txt(r));
    return r.body.lead;
  };
  before(async () => {
    tokV2 = (await login(A, 'vend2@test.local')).token;
    tokSup = (await login(A, 'super@test.local')).token;
    deV1 = await crear({ nombre: 'Perm V1', assigned_to: A.ids.v1 });
    deV2 = await crear({ nombre: 'Perm V2', assigned_to: A.ids.v2 });
    const db = await require('mysql2/promise').createConnection({ uri: A.dbUrl });
    try {
      const [r] = await db.execute("INSERT INTO leads (nombre, telefono, modelo, estado, fuente, assigned_to) VALUES ('Perm libre', '1199990000', 'Auto', 'nuevo', 'otro', NULL)");
      sinAsignar = r.insertId;
    } finally { await db.end(); }
  });

  it('el vendedor ve solo sus leads y los sin asignar', async () => {
    const r = await comoV1(api().get('/api/leads'));
    assert.equal(r.status, 200, txt(r));
    const ids = r.body.leads.map((l) => l.id);
    assert.ok(ids.includes(deV1.id));
    assert.ok(ids.includes(sinAsignar));
    assert.ok(!ids.includes(deV2.id), 'no ve el lead de otro vendedor');
    assert.ok(r.body.leads.every((l) => l.assigned_to === null || l.assigned_to === A.ids.v1));
  });

  it('el supervisor ve los de su equipo', async () => {
    const r = await como(tokSup)(api().get('/api/leads'));
    const ids = r.body.leads.map((l) => l.id);
    assert.ok(ids.includes(deV1.id) && ids.includes(deV2.id));
  });

  it('lead ajeno: GET, PUT, historial, notas y recordatorios -> 403', async () => {
    const id = deV2.id;
    assert.equal((await comoV1(api().get(`/api/leads/${id}`))).status, 403);
    assert.equal((await comoV1(api().put(`/api/leads/${id}`)).send({ estado: 'contactado' })).status, 403);
    assert.equal((await comoV1(api().put(`/api/leads/${id}`)).send({ assigned_to: A.ids.v1 })).status, 403);
    assert.equal((await comoV1(api().get(`/api/leads/${id}/history`))).status, 403);
    assert.equal((await comoV1(api().get(`/api/notas/leads/${id}/notas`))).status, 403);
    assert.equal((await comoV1(api().post(`/api/notas/leads/${id}/notas`)).send({ texto: 'x' })).status, 403);
    assert.equal((await comoV1(api().get(`/api/recordatorios/leads/${id}/recordatorios`))).status, 403);
    assert.equal((await comoV1(api().post('/api/recordatorios/recordatorios')).send({ leadId: id, fecha: '2030-01-01', hora: '10:00', descripcion: 'x' })).status, 403);
    // El módulo de llamadas se retiró: la API ya no existe
    assert.equal((await comoV1(api().get(`/api/calls/${id}`))).status, 404);
    // el suyo sí
    assert.equal((await comoV1(api().get(`/api/leads/${deV1.id}`))).status, 200);
    assert.equal((await comoV1(api().put(`/api/leads/${deV1.id}`)).send({ estado: 'contactado' })).status, 200);
    assert.equal((await comoV1(api().get(`/api/notas/leads/${deV1.id}/notas`))).status, 200);
  });

  it('"Rechazado por supervisor" ya no existe: ni en la config ni como etapa', async () => {
    const cfg = await api().get('/api/public/tenant').query({ host: `${A.slug}.localhost` });
    assert.ok(!cfg.body.crm.etapas.some((e) => e.key === 'rechazado_supervisor' || e.tipo === 'bloqueada'));
    const r = await comoV1(api().put(`/api/leads/${deV1.id}`)).send({ estado: 'rechazado_supervisor' });
    assert.equal(r.status, 400);
  });

  it('cambiar de etapa guarda la fecha del cambio (last_status_change)', async () => {
    const r = await comoV1(api().get(`/api/leads/${deV1.id}`));
    assert.ok(r.body.lead.last_status_change, txt(r));
  });

  it('borrar leads: solo dueño o admin', async () => {
    assert.equal((await comoV1(api().delete(`/api/leads/${deV1.id}`))).status, 403);
    assert.equal((await como(tokSup)(api().delete(`/api/leads/${deV1.id}`))).status, 403);
    const tmp = await crear({ nombre: 'Perm borrar', assigned_to: A.ids.v1 });
    assert.equal((await comoA(api().delete(`/api/leads/${tmp.id}`))).status, 200);
    assert.equal((await comoA(api().delete(`/api/leads/${tmp.id}`))).status, 404);
  });

  it('alertas: solo a uno mismo o a su equipo', async () => {
    const r = await comoV1(api().post('/api/alertas')).send({ userId: A.ids.v2, type: 'tarea', message: 'hola' });
    assert.equal(r.status, 403, txt(r));
    assert.equal((await comoV1(api().post('/api/alertas')).send({ userId: A.ids.v1, type: 'tarea', message: 'yo' })).status, 200);
    assert.equal((await como(tokSup)(api().post('/api/alertas')).send({ userId: A.ids.v2, type: 'tarea', message: 'equipo' })).status, 200);
    // la ruta de limpiar leídas ya no la tapa DELETE /:id
    assert.equal((await comoV1(api().delete('/api/alertas/limpiar-leidas'))).status, 200);
  });

  it('metas: el vendedor no crea ni borra; el supervisor sí, para su equipo', async () => {
    const mes = '2031-01';
    assert.equal((await comoV1(api().post('/api/metas')).send({ vendedor_id: A.ids.v1, mes, meta_ventas: 5 })).status, 403);
    const c = await como(tokSup)(api().post('/api/metas')).send({ vendedor_id: A.ids.v1, mes, meta_ventas: 5 });
    assert.equal(c.status, 201, txt(c));
    assert.equal((await como(tokSup)(api().post('/api/metas')).send({ vendedor_id: A.ids.v1, mes: 'enero', meta_ventas: 5 })).status, 400);
    assert.equal((await comoV1(api().delete(`/api/metas/${c.body.id}`))).status, 403);
    const p = await comoV1(api().get(`/api/metas/progreso/${A.ids.v1}/${mes}`));
    assert.equal(p.status, 200, txt(p));
    assert.equal((await comoV1(api().get(`/api/metas/progreso/${A.ids.v2}/${mes}`))).status, 403);
    assert.equal((await como(tokSup)(api().delete(`/api/metas/${c.body.id}`))).status, 200);
  });

  it('la lista de usuarios no le muestra al vendedor los emails de otros', async () => {
    const r = await comoV1(api().get('/api/users'));
    assert.equal(r.status, 200);
    assert.equal(r.body.find((u) => u.id === A.ids.v2).email, null);
    assert.equal(r.body.find((u) => u.id === A.ids.v1).email, 'vend1@test.local');
  });

  it('tiempo real: el lead de un vendedor no le llega a otro vendedor', async () => {
    const s1 = await conectar(tok.vendA, A.slug);
    const s2 = await conectar(tokV2, A.slug);
    const sSup = await conectar(tokSup, A.slug);
    try {
      assert.ok(s1.ok && s2.ok && sSup.ok);
      const l = await crear({ nombre: 'Perm RT', assigned_to: A.ids.v2 });
      await new Promise((r) => setTimeout(r, 600));
      const llego = (st) => st.eventos.some((e) => e.ev === 'lead:created' && e.data?.id === l.id);
      assert.ok(llego(s2), 'le llega al asignado');
      assert.ok(llego(sSup), 'le llega al supervisor');
      assert.ok(!llego(s1), 'no le llega a otro vendedor');
      // un cliente no puede falsificar eventos para los demás
      s1.s.emit('lead:created', { id: 999999, nombre: 'falso' });
      s1.s.emit('alert:broadcast', { message: 'falsa' });
      await new Promise((r) => setTimeout(r, 400));
      assert.ok(!s2.eventos.some((e) => e.data?.id === 999999 || e.ev === 'alert:received'));
    } finally {
      for (const st of [s1, s2, sSup]) st.s.close();
    }
  });

  it('sesión vencida o token inválido -> 401 con mensaje claro', async () => {
    const r = await api().get('/api/leads').set('X-Tenant', A.slug).set('Authorization', 'Bearer x.y.z');
    assert.equal(r.status, 401);
    assert.equal(r.body.codigo, 'sesion_vencida');
  });
});

describe('errores: registro y respuestas en castellano', () => {
  it('ruta /api inexistente -> 404 en JSON', async () => {
    const r = await comoA(api().get('/api/no-existe'));
    assert.equal(r.status, 404);
    assert.equal(r.body.ok, false);
  });

  it('JSON mal formado -> 400 en castellano (no el HTML de Express)', async () => {
    const r = await comoA(api().post('/api/leads')).set('Content-Type', 'application/json').send('{malo');
    assert.equal(r.status, 400);
    assert.match(r.body.error, /no son válidos/);
  });

  it('el front reporta un error y el superadmin lo ve en el panel, con tenant y usuario', async () => {
    const msg = `TypeError de prueba ${Date.now()}`;
    const r = await api().post('/api/errores').set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.vendA}`)
      .send({ mensaje: msg, stack: 'at x (CRM.tsx:1:1)', ruta: '/t/a/leads?token=secreto' });
    assert.equal(r.status, 201, txt(r));
    await api().post('/api/errores').set('X-Tenant', A.slug).send({ mensaje: msg, ruta: '/t/a/leads?token=secreto' });
    assert.equal((await api().post('/api/errores').send({})).status, 400);
    const sa = (await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD })).body.token;
    const l = await api().get('/api/superadmin/errores').query({ q: msg }).set('Authorization', `Bearer ${sa}`);
    assert.equal(l.status, 200, txt(l));
    assert.equal(l.body.errores.length, 1, 'el repetido suma veces en la misma fila');
    const e = l.body.errores[0];
    assert.equal(e.origen, 'front');
    assert.equal(e.tenant_slug, A.slug);
    assert.equal(e.user_id, A.ids.v1);
    assert.equal(e.veces, 2);
    assert.ok(!/secreto/.test(e.ruta), 'no guarda tokens de la URL');
    assert.equal((await api().post(`/api/superadmin/errores/${e.id}/resolver`).set('Authorization', `Bearer ${sa}`)).status, 200);
  });
});

describe('invitaciones y recuperación de contraseña', () => {
  const email = 'nuevo@test.local';
  let token;
  it('el dueño crea un usuario sin contraseña y le llega la invitación al CRM de su tenant', async () => {
    const r = await comoA(api().post('/api/users')).send({ name: 'Nuevo', email, role: 'vendedor', reportsTo: A.ids.sup });
    assert.equal(r.status, 201, txt(r));
    assert.equal(r.body.invitacion.enviada, true);
    const m = ultimoMail(email);
    assert.ok(m, 'mandó el email');
    assert.ok(m.link.startsWith(`https://crm.${A.slug}.test/restablecer?token=`), m.link);
    token = tokenDe(m.link);
  });
  it('el link sirve en su tenant y no en otro', async () => {
    assert.equal((await api().get(`/api/auth/restablecer/${token}`).set('X-Tenant', B.slug)).status, 404);
    const r = await api().get(`/api/auth/restablecer/${token}`).set('X-Tenant', A.slug);
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.tipo, 'invitacion');
    assert.equal(r.body.email, email);
  });
  it('elige contraseña (mínimo 8), entra, y el link no se puede volver a usar', async () => {
    assert.equal((await api().post('/api/auth/restablecer').set('X-Tenant', A.slug).send({ token, password: 'corta' })).status, 400);
    const ok = await api().post('/api/auth/restablecer').set('X-Tenant', A.slug).send({ token, password: 'una-clave-nueva' });
    assert.equal(ok.status, 200, txt(ok));
    const l = await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email, password: 'una-clave-nueva' });
    assert.equal(l.status, 200);
    assert.equal((await api().post('/api/auth/restablecer').set('X-Tenant', A.slug).send({ token, password: 'otra-clave-mas' })).status, 404);
  });
  it('"olvidé mi contraseña" responde igual exista o no el email, y solo manda si existe', async () => {
    const antes = mails().length;
    const r1 = await api().post('/api/auth/olvide').set('X-Tenant', A.slug).send({ email: 'no-existe@test.local' });
    const r2 = await api().post('/api/auth/olvide').set('X-Tenant', A.slug).send({ email });
    assert.equal(r1.status, 200);
    assert.deepEqual(r1.body, r2.body);
    assert.equal(mails().length, antes + 1);
    const t2 = tokenDe(ultimoMail(email).link);
    const ok = await api().post('/api/auth/restablecer').set('X-Tenant', A.slug).send({ token: t2, password: 'clave-recuperada' });
    assert.equal(ok.status, 200);
    assert.equal((await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email, password: 'clave-recuperada' })).status, 200);
  });
  it('login: 10 intentos fallidos bloquean ese email y no al resto', async () => {
    let ultimo;
    for (let i = 0; i < 11; i++) {
      ultimo = await api().post('/api/auth/login').set('X-Tenant', B.slug).send({ email: 'fuerza@bruta.test', password: `mala-${i}` });
    }
    assert.equal(ultimo.status, 429);
    assert.equal((await api().post('/api/auth/login').set('X-Tenant', B.slug).send({ email: 'owner@test.local', password: E.PASSWORD })).status, 200);
  });
});

describe('consumo de IA por tenant', () => {
  it('el bot reporta tokens y se suman solo a su tenant, con costo estimado', async () => {
    const r = await api().post(`/api/t/${A.slug}/webhooks/uso-ia`).set('x-api-key', A.keys['whatsapp-bot'])
      .send({ modelo: 'gpt-4o-mini', tokens_entrada: 100000, tokens_salida: 20000 });
    assert.equal(r.status, 200, txt(r));
    const a = (await comoA(api().get('/api/configuracion'))).body.ia;
    const b = (await comoB(api().get('/api/configuracion'))).body.ia;
    assert.equal(a.usadas, 1, 'el dueño ve respuestas usadas');
    assert.ok(!('gastado_usd' in a), 'el costo en USD lo ve solo el superadmin');
    assert.equal(b.usadas, 0);
    const sa = (await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD })).body.token;
    const ia = (await api().get(`/api/superadmin/tenants/${A.id}/uso`).set('Authorization', `Bearer ${sa}`)).body.ia;
    assert.equal(ia.tokens_entrada, 100000);
    assert.ok(Math.abs(ia.gastado_usd - 0.027) < 0.0001, String(ia.gastado_usd)); // 0.1M*0.15 + 0.02M*0.6
    const vend = await api().get('/api/configuracion').set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.vendA}`);
    assert.ok(!('ia' in vend.body), 'el vendedor no ve el consumo');
  });
  it('datos inválidos -> 400; key de otro tenant -> 401', async () => {
    assert.equal((await api().post(`/api/t/${A.slug}/webhooks/uso-ia`).set('x-api-key', A.keys['whatsapp-bot']).send({ modelo: 'x', tokens_entrada: -1, tokens_salida: 1 })).status, 400);
    assert.equal((await api().post(`/api/t/${A.slug}/webhooks/uso-ia`).set('x-api-key', B.keys['whatsapp-bot']).send({ modelo: 'x', tokens_entrada: 1, tokens_salida: 1 })).status, 401);
  });
  it('con el tope alcanzado el bot recibe permitido: false (y el otro tenant no)', async () => {
    const sa = (await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD })).body.token;
    const patch = (v) => api().patch(`/api/superadmin/tenants/${A.id}`).set('Authorization', `Bearer ${sa}`).send({ config: { ia_tope_usd: v } });
    assert.equal((await patch(0.01)).status, 200);
    await new Promise((r) => setTimeout(r, 700)); // caché del registro
    const a = await api().get(`/api/t/${A.slug}/webhooks/uso-ia`).set('x-api-key', A.keys['whatsapp-bot']);
    assert.equal(a.body.permitido, false, txt(a));
    const b = await api().get(`/api/t/${B.slug}/webhooks/uso-ia`).set('x-api-key', B.keys['whatsapp-bot']);
    assert.equal(b.body.permitido, true);
    const uso = await api().get(`/api/superadmin/tenants/${A.id}/uso`).set('Authorization', `Bearer ${sa}`);
    assert.equal(uso.body.ia.bloqueado, true);
    assert.equal((await patch(0)).status, 200);
  });
});

describe('control de la IA: cupos, avisos, derivación y paquetes (superadmin)', () => {
  const mysql = require('mysql2/promise');
  let sa;
  const comoSA = (r) => r.set('Authorization', `Bearer ${sa}`);
  const bot = (t) => ({
    uso: () => api().get(`/api/t/${t.slug}/webhooks/uso-ia`).set('x-api-key', t.keys['whatsapp-bot']),
    respuesta: () => api().post(`/api/t/${t.slug}/webhooks/uso-ia`).set('x-api-key', t.keys['whatsapp-bot'])
      .send({ modelo: 'gpt-4o-mini', tokens_entrada: 1000, tokens_salida: 200 }),
    derivar: (body) => api().post(`/api/t/${t.slug}/webhooks/derivar`).set('x-api-key', t.keys['whatsapp-bot']).send(body),
  });
  let tokC;
  const comoC = (r) => r.set('X-Tenant', C.slug).set('Authorization', `Bearer ${tokC}`);
  const espera = () => new Promise((r) => setTimeout(r, 700)); // caché del registro de tenants
  async function enC(sql, p = []) {
    const db = await mysql.createConnection({ uri: C.dbUrl });
    try { return (await db.execute(sql, p))[0]; } finally { await db.end(); }
  }
  const avisosDe = async (tenantId) => (await getControlPool().execute('SELECT tipo, estado, detalle FROM avisos WHERE tenant_id = ? ORDER BY id', [tenantId]))[0];

  before(async () => {
    sa = (await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD })).body.token;
    tokC = (await login(C)).token;
  });

  it('el dueño ve sus respuestas del mes (sin costos en USD); el vendedor no puede', async () => {
    const r = await comoC(api().get('/api/ia'));
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.cupo, 1000, 'por defecto, 1.000 respuestas por mes');
    assert.equal(r.body.activa, true);
    assert.ok(!('gastado_usd' in r.body) && !/usd/i.test(Object.keys(r.body).join(',')), 'el dueño no ve el costo');
    const v = await api().get('/api/ia').set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.vendA}`);
    assert.equal(v.status, 403);
  });

  it('solo el superadmin cambia el cupo: con 5 respuestas, avisa al 80 % y al 100 % y el bot recibe la derivación', async () => {
    const p = await comoSA(api().patch(`/api/superadmin/tenants/${C.id}/ia`)).send({ cupo_mensual: 5 });
    assert.equal(p.status, 200, txt(p));
    await espera();
    for (let i = 0; i < 3; i++) assert.equal((await bot(C).respuesta()).status, 200);
    assert.deepEqual((await avisosDe(C.id)).map((a) => a.tipo), [], 'al 60 % todavía no avisa');
    const r4 = await bot(C).respuesta();
    assert.equal(r4.body.permitido, true);
    assert.deepEqual((await avisosDe(C.id)).map((a) => a.tipo), ['ia_80']);
    const r5 = await bot(C).respuesta();
    assert.equal(r5.body.permitido, false);
    assert.equal(r5.body.motivo, 'cupo');
    assert.deepEqual((await avisosDe(C.id)).map((a) => a.tipo), ['ia_80', 'ia_100']);
    const u = await bot(C).uso();
    assert.equal(u.body.permitido, false);
    assert.equal(u.body.mensaje_derivacion, 'Gracias, en breve te escribe una persona del equipo.');
    const alertas = await enC("SELECT message FROM alertas WHERE type = 'ia_cupo' ORDER BY id");
    assert.equal(alertas.length, 2, 'el dueño recibió los dos avisos en el CRM');
    assert.match(alertas[1].message, /Se agotaron/);
    // el dueño no puede tocar el cupo ni el modelo
    const intento = await comoC(api().patch(`/api/superadmin/tenants/${C.id}/ia`)).send({ cupo_mensual: 9999 });
    assert.equal(intento.status, 401);
  });

  it('derivar: crea o encuentra el lead, lo asigna, lo marca para atender y guarda el contexto', async () => {
    const r = await bot(C).derivar({ telefono: '+54 9 341 555-7788', nombre: 'Cliente Bot', motivo: 'cupo', contexto: 'Preguntó por el abono mensual', ultimo_mensaje: '¿Cuánto sale?' });
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.creado, true);
    assert.ok(r.body.asignado_a, 'quedó asignado');
    assert.equal(r.body.mensaje, 'Gracias, en breve te escribe una persona del equipo.');
    const [l] = await enC('SELECT * FROM leads WHERE id = ?', [r.body.lead_id]);
    assert.equal(Number(l.atender_humano), 1);
    assert.match(l.atender_motivo, /respuestas de IA/);
    const notas = await enC('SELECT texto FROM notas_internas WHERE lead_id = ?', [l.id]);
    assert.match(notas[0].texto, /abono mensual/);
    const otra = await bot(C).derivar({ telefono: '3415557788', motivo: 'pedido_cliente' });
    assert.equal(otra.body.lead_id, r.body.lead_id, 'mismo teléfono, mismo lead');
    assert.equal(otra.body.creado, false);
    assert.equal((await bot(C).derivar({})).status, 400);
    // moverlo de etapa lo saca de "para atender"
    const put = await comoC(api().put(`/api/leads/${l.id}`)).send({ estado: 'contactado' });
    assert.equal(put.status, 200, txt(put));
    assert.equal(Number(put.body.lead.atender_humano), 0);
  });

  it('"Pedir más respuestas": aviso en el panel; el superadmin habilita un paquete y el cupo sube', async () => {
    const r = await comoC(api().post('/api/ia/pedir-mas')).send({ respuestas: 500, mensaje: 'Estamos con mucha demanda' });
    assert.equal(r.status, 201, txt(r));
    assert.equal((await comoC(api().post('/api/ia/pedir-mas')).send({})).status, 409, 'un pedido pendiente a la vez');
    const av = await comoSA(api().get('/api/superadmin/avisos?estado=nuevo'));
    const pedido = av.body.avisos.find((a) => a.tenant_id === C.id && a.tipo === 'ia_solicitud');
    assert.ok(pedido, txt(av));
    assert.equal(pedido.detalle.respuestas, 500);
    const pq = await comoSA(api().post(`/api/superadmin/tenants/${C.id}/ia/paquetes`)).send({ respuestas: 10, aviso_id: pedido.id });
    assert.equal(pq.status, 201, txt(pq));
    assert.equal(pq.body.estado.cupo, 15);
    assert.equal(pq.body.estado.permitido, true);
    const ia = await comoC(api().get('/api/ia'));
    assert.equal(ia.body.extra, 10);
    assert.equal(ia.body.pedido_pendiente, null, 'el pedido quedó resuelto');
    assert.equal((await bot(C).uso()).body.permitido, true);
    assert.equal((await comoSA(api().post(`/api/superadmin/tenants/${C.id}/ia/paquetes`)).send({ respuestas: 0 })).status, 400);
  });

  it('IA apagada por el superadmin: el bot deriva y el agente queda en off; el dueño no puede prenderla ni apagarla', async () => {
    assert.equal((await comoSA(api().patch(`/api/superadmin/tenants/${C.id}/ia`)).send({ activa: false })).status, 200);
    await espera();
    const u = await bot(C).uso();
    assert.equal(u.body.permitido, false);
    assert.equal(u.body.motivo, 'apagada');
    const cfg = await comoC(api().get('/api/agent/config'));
    assert.equal(cfg.body.config.mode, 'off');
    assert.equal(cfg.body.config.apagada_por_plataforma, true);
    assert.equal((await comoC(api().put('/api/agent/config')).send({ mode: 'off' })).status, 403);
    assert.equal((await comoSA(api().patch(`/api/superadmin/tenants/${C.id}/ia`)).send({ activa: true, modelo: 'gpt-4.1-mini' })).status, 200);
    await espera();
    const bc = await api().get(`/api/t/${C.slug}/webhooks/bot-config`).set('x-api-key', C.keys['whatsapp-bot']);
    assert.deepEqual(bc.body.ia, { activa: true, modelo: 'gpt-4.1-mini' });
  });

  it('el dueño edita la información del negocio (la usa el bot) pero no los prompts', async () => {
    const r = await comoC(api().put('/api/ia/negocio')).send({ horarios: 'Lunes a viernes de 9 a 18', precios: 'Abono desde $50.000' });
    assert.equal(r.status, 200, txt(r));
    await espera();
    const bc = await api().get(`/api/t/${C.slug}/webhooks/bot-config`).set('x-api-key', C.keys['whatsapp-bot']);
    assert.equal(bc.body.info_negocio.horarios, 'Lunes a viernes de 9 a 18');
    assert.equal((await comoC(api().put('/api/ia/negocio')).send({ horarios: 'x'.repeat(4001) })).status, 400);
    const pr = await comoC(api().put('/api/configuracion/crm')).send({ prompt_bot: 'Sos un bot' });
    assert.equal(pr.status, 403);
    const sp = await comoSA(api().patch(`/api/superadmin/tenants/${C.id}/ia`)).send({ prompt_bot: 'Prompt propio de {empresa}' });
    assert.equal(sp.status, 200, txt(sp));
    const det = await comoSA(api().get(`/api/superadmin/tenants/${C.id}/ia`));
    assert.equal(det.body.prompts.prompt_bot, 'Prompt propio de {empresa}');
    assert.equal(det.body.prompts.propio_bot, true);
  });

  it('límite general de respuestas de IA editable (sin planes ni precios); validación', async () => {
    const antes = (await comoSA(api().get('/api/superadmin/ia'))).body.ajustes.ia_respuestas_mes_default;
    assert.equal((await comoSA(api().get('/api/superadmin/ia'))).body.planes, undefined);
    const r = await comoSA(api().put('/api/superadmin/ia/ajustes')).send({ ia_respuestas_mes_default: 3000 });
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.ajustes.ia_respuestas_mes_default, 3000);
    assert.equal((await comoSA(api().put('/api/superadmin/ia/ajustes')).send({ ia_respuestas_mes_default: -1 })).status, 400);
    assert.equal((await comoSA(api().put('/api/superadmin/ia/ajustes')).send({ bloque_precio: 1 })).status, 400, 'los ajustes de cobranzas ya no existen');
    await comoSA(api().put('/api/superadmin/ia/ajustes')).send({ ia_respuestas_mes_default: antes });
  });

  it('tope global de gasto: si se supera, frena la IA de todos y avisa al superadmin', async () => {
    const ant = (await comoSA(api().get('/api/superadmin/ia'))).body.ajustes.ia_tope_global_usd;
    try {
      const r = await comoSA(api().put('/api/superadmin/ia/ajustes')).send({ ia_tope_global_usd: 0.000001 });
      assert.equal(r.status, 200, txt(r));
      assert.equal(r.body.global.superado, true);
      const u = await bot(A).uso();
      assert.equal(u.body.permitido, false);
      assert.equal(u.body.motivo, 'tope_global');
      const [[g]] = await getControlPool().execute("SELECT COUNT(*) AS n FROM avisos WHERE tipo = 'ia_tope_global'");
      assert.ok(g.n >= 1);
      assert.equal((await comoSA(api().put('/api/superadmin/ia/ajustes')).send({ ia_tope_global_usd: -5 })).status, 400);
    } finally {
      await comoSA(api().put('/api/superadmin/ia/ajustes')).send({ ia_tope_global_usd: ant });
    }
    assert.equal((await bot(A).uso()).body.permitido, true);
  });

  it('reporte: consumo y costo de IA por CRM (sin precios) y costo promedio real por respuesta', async () => {
    const r = await comoSA(api().get('/api/superadmin/ia/reporte'));
    assert.equal(r.status, 200, txt(r));
    const c = r.body.tenants.find((t) => t.id === C.id);
    assert.equal(c.respuestas, 5);
    assert.ok(c.costo_usd > 0);
    assert.equal(c.extra, 10);
    assert.equal(c.paga, undefined, 'sin precios');
    assert.ok(r.body.promedio.costo_por_respuesta_usd > 0);
    assert.equal((await comoSA(api().get('/api/superadmin/ia/reporte?mes=2026-13'))).status, 400);
  });
});

describe('WhatsApp: estado visible para el tenant', () => {
  it('el dueño ve el estado y el detalle; el vendedor solo el resumen', async () => {
    const r = await comoA(api().get('/api/whatsapp/estado'));
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.resumen, 'sin_respuesta'); // el bot de prueba apunta a un puerto cerrado
    assert.ok(Array.isArray(r.body.sesiones));
    const v = await api().get('/api/whatsapp/estado').set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.vendA}`);
    assert.equal(v.status, 200);
    assert.ok(!('sesiones' in v.body));
    assert.ok(!/127\.0\.0\.1/.test(txt(r)), 'no expone la URL del bot');
  });
});

describe('CORS y URLs por variables de entorno', () => {
  const pre = (origin) => api().options('/api/leads').set('Origin', origin).set('Access-Control-Request-Method', 'GET');
  it('permite CORS_ORIGINS, el demo viejo y los dominios de los tenants', async () => {
    for (const o of ['https://permitido.test', 'https://autoatento.vercel.app', `https://crm.${A.slug}.test`, `https://${B.slug}.${BASE}`, 'http://localhost:5173']) {
      assert.equal((await pre(o)).headers['access-control-allow-origin'], o, o);
    }
  });
  it('rechaza cualquier otro origen', async () => {
    for (const o of ['https://malicioso.test', `https://${A.slug}.otro-dominio.test`]) {
      assert.equal((await pre(o)).headers['access-control-allow-origin'], undefined, o);
    }
  });
});

describe('panel superadmin', () => {
  let saToken;
  before(async () => {
    const r = await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD });
    assert.equal(r.status, 200, txt(r));
    saToken = r.body.token;
  });

  it('sin token de superadmin no entra -> 401', async () => {
    assert.equal((await api().get('/api/superadmin/tenants')).status, 401);
  });
  it('contraseña mala -> 401', async () => {
    assert.equal((await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: 'mala-mala-mala' })).status, 401);
  });
  it('el token de un owner de un tenant no sirve en /api/superadmin -> 401', async () => {
    const r = await api().get('/api/superadmin/tenants').set('Authorization', `Bearer ${tok.A}`);
    assert.equal(r.status, 401);
  });
  it('el owner tampoco pasa mandando X-Tenant', async () => {
    const r = await api().get('/api/superadmin/tenants').set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.A}`);
    assert.equal(r.status, 401);
  });
  it('el token de superadmin no sirve como sesión de un CRM', async () => {
    const r = await api().get('/api/leads').set('X-Tenant', A.slug).set('Authorization', `Bearer ${saToken}`);
    assert.notEqual(r.status, 200);
  });
  it('con token de superadmin ve los tenants sin secretos', async () => {
    const r = await api().get('/api/superadmin/tenants').set('Authorization', `Bearer ${saToken}`);
    assert.equal(r.status, 200);
    const s = txt(r);
    assert.ok(s.includes(A.slug) && s.includes(B.slug));
    for (const k of [...Object.values(A.keys), ...Object.values(B.keys)]) assert.ok(!s.includes(k));
  });

  it('GET /config devuelve el dominio base y los slugs reservados', async () => {
    const r = await api().get('/api/superadmin/config').set('Authorization', `Bearer ${saToken}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.base_domain, BASE);
    assert.ok(r.body.slugs_reservados.includes('www'));
    assert.equal((await api().get('/api/superadmin/config')).status, 401);
  });
  it('la lista de tenants trae la URL por subdominio', async () => {
    const r = await api().get('/api/superadmin/tenants').set('Authorization', `Bearer ${saToken}`);
    assert.equal(r.body.tenants.find((t) => t.slug === A.slug).url, `https://${A.slug}.${BASE}`);
  });
  it('alta: el slug tiene que servir como subdominio -> 400', async () => {
    const alta = { nombre: 'X', owner: { email: 'o@test.local', password: 'una-clave-larga' } };
    for (const slug of ['Mal_Slug', '-empieza', 'termina-', 'dos--guiones', 'www', 'app', 'a'.repeat(61)]) {
      const r = await api().post('/api/superadmin/tenants').set('Authorization', `Bearer ${saToken}`).send({ ...alta, slug });
      assert.equal(r.status, 400, `${slug}: ${txt(r)}`);
      assert.match(r.body.error, /[Ss]lug/, slug);
    }
  });
  it('alta: un subdominio de BASE_DOMAIN no se carga como dominio propio -> 400', async () => {
    const r = await api().post('/api/superadmin/tenants').set('Authorization', `Bearer ${saToken}`)
      .send({ slug: `${E.PREFIJO}nuevo`, nombre: 'X', dominios: [`otro.${BASE}`], owner: { email: 'o@test.local', password: 'una-clave-larga' } });
    assert.equal(r.status, 400, txt(r));
    assert.match(r.body.error, /automáticos/);
  });

  it('invitar: crea el usuario en la base del tenant y manda el email', async () => {
    const r = await api().post(`/api/superadmin/tenants/${B.id}/invitar`).set('Authorization', `Bearer ${saToken}`)
      .send({ email: 'duenio2@test.local', name: 'Dueño 2', role: 'owner' });
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.creado, true);
    const [u] = await E.enBase(B, "SELECT role FROM users WHERE email = 'duenio2@test.local'");
    assert.equal(u.role, 'owner');
    assert.equal((await E.enBase(A, "SELECT id FROM users WHERE email = 'duenio2@test.local'")).length, 0);
    assert.ok(ultimoMail('duenio2@test.local').link.includes(B.slug));
  });
  it('alta con owner.invitar: crea el owner sin contraseña conocida y le manda la invitación', async () => {
    // Base existente con nombre crm_test_* para que la limpieza la borre.
    const schema = E.schemaDe('inv');
    const mysql = require('mysql2/promise');
    const env = require('../tenancy/env');
    const c = await mysql.createConnection({ uri: env.tenantServerUrl() });
    try { await c.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`); } finally { await c.end(); }
    const slug = `${E.PREFIJO}inv`;
    const r = await api().post('/api/superadmin/tenants').set('Authorization', `Bearer ${saToken}`).send({
      slug, nombre: 'Invitado SA', rubro: 'consultorio', migrar: true,
      db_url: env.withDatabase(env.tenantServerUrl(), schema),
      owner: { email: 'duenio-inv@test.local', name: 'Dueña', invitar: true },
    });
    assert.equal(r.status, 201, txt(r));
    assert.equal(r.body.invitacion?.enviada, true, txt(r));
    const link = ultimoMail('duenio-inv@test.local').link;
    assert.ok(link.includes(slug));
    // Elige su contraseña con el link y entra.
    const nueva = 'mi-clave-nueva-123';
    const rr = await api().post('/api/auth/restablecer').set('X-Tenant', slug).send({ token: tokenDe(link), password: nueva });
    assert.equal(rr.status, 200, txt(rr));
    const login = await api().post('/api/auth/login').set('X-Tenant', slug).send({ email: 'duenio-inv@test.local', password: nueva });
    assert.equal(login.status, 200, txt(login));
    assert.equal(login.body.user.role, 'owner');
  });
  it('alta sin contraseña y sin invitar -> 400', async () => {
    const r = await api().post('/api/superadmin/tenants').set('Authorization', `Bearer ${saToken}`)
      .send({ slug: `${E.PREFIJO}sinpass`, nombre: 'X', rubro: 'servicios', owner: { email: 'o@test.local' } });
    assert.equal(r.status, 400, txt(r));
  });
  it('GET /config trae los rubros y los planes', async () => {
    const r = await api().get('/api/superadmin/config').set('Authorization', `Bearer ${saToken}`);
    assert.deepEqual(r.body.rubros.map((x) => x.key).sort(), ['comercio', 'concesionaria', 'consultorio', 'inmobiliaria', 'servicios']);
    assert.ok(r.body.planes.includes('pro'));
  });

  describe('suspensión', () => {
    after(async () => {
      await api().post(`/api/superadmin/tenants/${B.id}/reactivar`).set('Authorization', `Bearer ${saToken}`);
    });
    it('suspender B: HTTP 402, sockets de B cortados y A sigue andando', async () => {
      const sB = await conectar(tok.B, B.slug);
      assert.ok(sB.ok, sB.error);
      const r = await api().post(`/api/superadmin/tenants/${B.id}/suspender`).set('Authorization', `Bearer ${saToken}`).send({ motivo: 'test' });
      assert.equal(r.status, 200, txt(r));
      // Si falla, que diga por qué: respuesta, estado del socket y lo que logueó el server
      assert.ok(r.body.sockets_cortados >= 1, JSON.stringify({
        body: r.body, socket: { ok: sB.ok, desconectado: sB.desconectado, motivo: sB.motivo, eventos: sB.eventos.map((e) => e.ev) },
        ahora: new Date().toISOString(),
        server: srv.logs.join('').split(/\r?\n/).filter((l) => /conectad|🔌|Socket auth|realtime|baja|suspend/i.test(l)).slice(-25),
      }, null, 1));
      const cortado = await E.esperar(() => sB.desconectado, { ms: 3000, cada: 100 });
      assert.ok(cortado, 'el socket de B no se cortó');
      assert.ok(sB.eventos.some((e) => e.ev === 'tenant:estado' && e.data.estado === 'suspendido'));

      const susp = await comoB(api().get('/api/leads'));
      assert.equal(susp.status, 402);
      assert.match(susp.body.error, /suspendida/i);
      assert.equal((await comoA(api().get('/api/leads'))).status, 200);

      const reco = await conectar(tok.B, B.slug);
      reco.s.close();
      assert.equal(reco.ok, false, 'el socket de un tenant suspendido no puede reconectar');
    });
    it('reactivar B vuelve a dar 200', async () => {
      const r = await api().post(`/api/superadmin/tenants/${B.id}/reactivar`).set('Authorization', `Bearer ${saToken}`);
      assert.equal(r.status, 200);
      const ok = await E.esperar(async () => (await comoB(api().get('/api/leads'))).status === 200, { ms: 3000, cada: 200 });
      assert.ok(ok);
    });
  });
});

describe('leads públicos desde una web: POST /api/public/leads/:slug', () => {
  const mysql = require('mysql2/promise');
  const ORIGEN = 'https://permitido.test';
  let ipN = 0;
  const ipNueva = () => `10.77.${Math.floor(++ipN / 250)}.${(ipN % 250) + 1}`;
  const enviar = (slug, body, ip = ipNueva()) => api().post(`/api/public/leads/${slug}`)
    .set('Origin', ORIGEN).set('X-Forwarded-For', ip).send(body);
  const landing = (extra = {}) => ({
    nombre: `Web ${Math.random().toString(36).slice(2, 8)}`, negocio: 'Estudio Pérez', rubro: 'Contable',
    ciudad: 'Rosario', necesidad: 'Quiero ordenar las consultas de WhatsApp', origen: 'landing',
    fecha: '2026-12-06T15:00:00.000Z', ...extra,
  });
  async function leadsDe(t, nombre) {
    const db = await mysql.createConnection({ uri: t.dbUrl });
    try {
      const [rows] = await db.execute('SELECT * FROM leads WHERE nombre = ?', [nombre]);
      return rows.map((r) => ({ ...r, campos: typeof r.campos === 'string' ? JSON.parse(r.campos) : r.campos }));
    } finally { await db.end(); }
  }

  it('preflight (OPTIONS) desde un origen permitido: 200 con Content-Type permitido; origen ajeno sin CORS', async () => {
    const pre = (origin) => api().options(`/api/public/leads/${C.slug}`)
      .set('Origin', origin).set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'content-type');
    const ok = await pre(ORIGEN);
    assert.ok([200, 204].includes(ok.status), String(ok.status));
    assert.equal(ok.headers['access-control-allow-origin'], ORIGEN);
    assert.match(ok.headers['access-control-allow-methods'], /POST/);
    assert.match(ok.headers['access-control-allow-headers'], /Content-Type/i);
    assert.equal((await pre('https://evil.example.com')).headers['access-control-allow-origin'], undefined);
  });

  it('servicios: crea el lead sin login, con los datos en sus campos y el resto en notas', async () => {
    const b = landing();
    const r = await enviar(C.slug, b);
    assert.equal(r.status, 201, txt(r));
    assert.deepEqual(Object.keys(r.body).sort(), ['mensaje', 'ok'], 'no expone el lead ni a quién se asignó');
    assert.equal(r.headers['access-control-allow-origin'], ORIGEN);
    const [l] = await leadsDe(C, b.nombre);
    assert.ok(l, 'el lead está en la base del tenant');
    assert.equal(l.estado, 'nuevo');
    assert.equal(l.fuente, 'web');
    assert.equal(l.campos.empresa, 'Estudio Pérez');
    assert.equal(l.campos.rubro_cliente, 'Contable');
    assert.equal(l.modelo, b.necesidad);
    assert.match(l.notas, /Ciudad: Rosario/);
    assert.match(l.notas, /Necesidad: Quiero ordenar/);
    assert.match(l.notas, /landing/);
    assert.ok([C.ids.v1, C.ids.v2].includes(l.assigned_to), `asignado a un vendedor (${l.assigned_to})`);
    assert.equal((await leadsDe(A, b.nombre)).length + (await leadsDe(B, b.nombre)).length, 0, 'no cae en otro tenant');
  });

  it('teléfono y email opcionales; en inmobiliaria la ciudad va a "zona"', async () => {
    const b = landing({ telefono: '+54 9 341 555-1234', email: 'cliente@ejemplo.com' });
    assert.equal((await enviar(B.slug, b)).status, 201);
    const [l] = await leadsDe(B, b.nombre);
    assert.equal(l.telefono, '+54 9 341 555-1234');
    assert.equal(l.campos.zona, 'Rosario');
    assert.match(l.notas, /Email: cliente@ejemplo.com/, 'inmobiliaria no tiene campo email: va a notas');
  });

  it('el mismo envío repetido (doble click) no duplica el lead', async () => {
    const b = landing();
    assert.equal((await enviar(C.slug, b)).status, 201);
    assert.equal((await enviar(C.slug, b)).status, 201);
    assert.equal((await leadsDe(C, b.nombre)).length, 1);
  });

  it('honeypot completado: responde igual que un envío bueno, pero no guarda nada', async () => {
    const b = landing({ website: 'http://spam.example' });
    const r = await enviar(C.slug, b);
    assert.equal(r.status, 201);
    assert.equal(r.body.ok, true);
    assert.equal((await leadsDe(C, b.nombre)).length, 0);
  });

  it('validación: sin nombre o con email inválido -> 400; tenant inexistente -> 404', async () => {
    assert.equal((await enviar(C.slug, landing({ nombre: '' }))).status, 400);
    assert.equal((await enviar(C.slug, landing({ email: 'no-es-email' }))).status, 400);
    assert.equal((await enviar(C.slug, landing({ telefono: 'llamame' }))).status, 400);
    assert.equal((await enviar(`${E.PREFIJO}nada`, landing())).status, 404);
  });

  it('rate limit por IP: después de PUBLIC_LEADS_POR_MINUTO envíos -> 429 con Retry-After; otra IP sigue pasando', async () => {
    const ip = ipNueva();
    for (let i = 0; i < 3; i++) assert.equal((await enviar(C.slug, landing(), ip)).status, 201);
    const r = await enviar(C.slug, landing(), ip);
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers['retry-after']) > 0);
    assert.equal((await enviar(C.slug, landing())).status, 201);
  });

  it('sin vendedores activos, el lead va al dueño', async () => {
    const db = await mysql.createConnection({ uri: C.dbUrl });
    try { await db.execute("UPDATE users SET active = 0 WHERE role = 'vendedor'"); } finally { await db.end(); }
    const b = landing();
    assert.equal((await enviar(C.slug, b)).status, 201);
    assert.equal((await leadsDe(C, b.nombre))[0].assigned_to, C.ids.owner);
  });

  it('tenant suspendido -> 403 y no guarda', async () => {
    await getControlPool().execute("UPDATE tenants SET estado = 'suspendido' WHERE id = ?", [C.id]);
    try {
      await new Promise((r) => setTimeout(r, 700)); // TENANT_CACHE_TTL_MS
      const b = landing();
      assert.equal((await enviar(C.slug, b)).status, 403);
      assert.equal((await leadsDe(C, b.nombre)).length, 0);
    } finally {
      await getControlPool().execute("UPDATE tenants SET estado = 'activo' WHERE id = ?", [C.id]);
    }
  });
});

describe('sin email configurado (producción sin RESEND_API_KEY): el panel recibe el link', () => {
  // Segundo server como en producción todavía sin dominio de email.
  let srv2;
  let saToken;
  const api2 = () => request(srv2.base);
  const comoA2 = (r) => r.set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.A}`);
  const email = 'sin-mail@test.local';
  let userId;
  before(async () => {
    srv2 = await levantarServer({
      NODE_ENV: 'production',
      TENANTS_SOLO_PREFIJO: E.PREFIJO,
      TENANT_CACHE_TTL_MS: '500',
      AGENT_DISABLED: '1',
      BASE_DOMAIN: BASE,
      MAIL_TRANSPORT: '',
      MAIL_ARCHIVO: '',
      RESEND_API_KEY: '',
      APP_URL: 'https://app.pymeatenta.test',
    });
    const r = await api2().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD });
    assert.equal(r.status, 200, txt(r));
    saToken = r.body.token;
  });
  after(async () => { if (srv2) await srv2.stop(); });

  it('crear usuario con invitación: no falla, avisa que no salió y devuelve el link', async () => {
    const r = await comoA2(api2().post('/api/users')).send({ name: 'Sin Mail', email, role: 'vendedor', reportsTo: A.ids.sup });
    assert.equal(r.status, 201, txt(r));
    assert.equal(r.body.invitacion.enviada, false);
    assert.equal(r.body.invitacion.via, 'ninguna');
    assert.ok(r.body.invitacion.link.startsWith(`https://crm.${A.slug}.test/restablecer?token=`), r.body.invitacion.link);
    userId = r.body.id;
    const info = await api2().get(`/api/auth/restablecer/${tokenDe(r.body.invitacion.link)}`).set('X-Tenant', A.slug);
    assert.equal(info.status, 200, txt(info));
    assert.equal(info.body.tipo, 'invitacion');
  });
  it('reenviar invitación devuelve un link nuevo y el anterior deja de servir', async () => {
    const r1 = await comoA2(api2().post(`/api/users/${userId}/invitar`));
    const r2 = await comoA2(api2().post(`/api/users/${userId}/invitar`));
    assert.equal(r2.status, 200, txt(r2));
    assert.equal(r2.body.enviada, false);
    assert.equal((await api2().get(`/api/auth/restablecer/${tokenDe(r1.body.link)}`).set('X-Tenant', A.slug)).status, 404);
    assert.equal((await api2().get(`/api/auth/restablecer/${tokenDe(r2.body.link)}`).set('X-Tenant', A.slug)).status, 200);
  });
  it('link de recuperación desde el panel: sirve para elegir contraseña y entrar', async () => {
    const r = await comoA2(api2().post(`/api/users/${userId}/recuperar`));
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.enviada, false);
    const token = tokenDe(r.body.link);
    assert.equal((await api2().get(`/api/auth/restablecer/${token}`).set('X-Tenant', A.slug)).body.tipo, 'reset');
    const ok = await api2().post('/api/auth/restablecer').set('X-Tenant', A.slug).send({ token, password: 'clave-sin-mail-1' });
    assert.equal(ok.status, 200, txt(ok));
    const l = await api2().post('/api/auth/login').set('X-Tenant', A.slug).send({ email, password: 'clave-sin-mail-1' });
    assert.equal(l.status, 200, txt(l));
  });
  it('un vendedor no puede pedir el link de otro usuario -> 403', async () => {
    const r = await api2().post(`/api/users/${userId}/recuperar`).set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.vendA}`);
    assert.equal(r.status, 403, txt(r));
    assert.ok(!r.body.link);
  });
  it('"olvidé mi contraseña" nunca devuelve el link', async () => {
    const r = await api2().post('/api/auth/olvide').set('X-Tenant', A.slug).send({ email });
    assert.equal(r.status, 200);
    assert.ok(!/token|restablecer\?/.test(txt(r)), txt(r));
  });
  it('superadmin: invitar (email con "s") y alta con owner.invitar devuelven el link', async () => {
    const inv = await api2().post(`/api/superadmin/tenants/${B.id}/invitar`).set('Authorization', `Bearer ${saToken}`)
      .send({ email: 'sofia.suarez@test.local', name: 'Sofía', role: 'vendedor' });
    assert.equal(inv.status, 200, txt(inv));
    assert.equal(inv.body.enviada, false);
    assert.ok(inv.body.link.includes(B.slug) && inv.body.link.includes('/restablecer?token='), inv.body.link);

    const schema = E.schemaDe('sinmail');
    const mysql = require('mysql2/promise');
    const env = require('../tenancy/env');
    const c = await mysql.createConnection({ uri: env.tenantServerUrl() });
    try { await c.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`); } finally { await c.end(); }
    const slug = `${E.PREFIJO}sinmail`;
    const alta = await api2().post('/api/superadmin/tenants').set('Authorization', `Bearer ${saToken}`).send({
      slug, nombre: 'Sin Mail SA', rubro: 'servicios', migrar: true,
      db_url: env.withDatabase(env.tenantServerUrl(), schema),
      owner: { email: 'duenia-sin-mail@test.local', name: 'Dueña', invitar: true },
    });
    assert.equal(alta.status, 201, txt(alta));
    assert.equal(alta.body.invitacion.enviada, false);
    const link = alta.body.invitacion.link;
    assert.ok(link.includes(slug), link);
    const rr = await api2().post('/api/auth/restablecer').set('X-Tenant', slug).send({ token: tokenDe(link), password: 'clave-duenia-123' });
    assert.equal(rr.status, 200, txt(rr));
    const login = await api2().post('/api/auth/login').set('X-Tenant', slug).send({ email: 'duenia-sin-mail@test.local', password: 'clave-duenia-123' });
    assert.equal(login.status, 200, txt(login));
    // El link nunca queda en la auditoría
    const [aud] = await getControlPool().query("SELECT detalle FROM audit_log WHERE accion IN ('crear_tenant','invitar_usuario') ORDER BY id DESC LIMIT 5");
    assert.ok(!JSON.stringify(aud).includes('token='));
  });
  it('con el email funcionando, el link NO viaja en la respuesta', async () => {
    const r = await comoA(api().post(`/api/users/${userId}/invitar`));
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.enviada, true);
    assert.equal(r.body.link, undefined);
  });
});

describe('datos demo por rubro', () => {
  const { sembrarDemo, DATOS, RUBROS_DEMO } = require('../scripts/lib/demo-rubros');
  const rubrosMod = require('../rubros');
  const mysql = require('mysql2/promise');
  const env = require('../tenancy/env');
  let dbUrl;
  before(async () => {
    const schema = E.schemaDe('demo');
    const c = await mysql.createConnection({ uri: env.tenantServerUrl() });
    try { await c.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`); } finally { await c.end(); }
    dbUrl = env.withDatabase(env.tenantServerUrl(), schema);
    await require('../tenancy/migrate').migrateDatabase(dbUrl);
    const d = await mysql.createConnection({ uri: dbUrl });
    try {
      await d.query("INSERT INTO users (name, email, password, role, role_id, active) VALUES ('Dueño', 'o@demo.test', 'x', 'owner', 1, 1), ('Vend', 'v@demo.test', 'x', 'vendedor', 5, 1)");
      await d.query("INSERT INTO leads (nombre, telefono, estado) VALUES ('Lead real', '1100000000', 'nuevo')");
    } finally { await d.end(); }
  });
  const leer = async (sql, p) => {
    const d = await mysql.createConnection({ uri: dbUrl });
    try { return (await d.query(sql, p))[0]; } finally { await d.end(); }
  };

  it('hay datos para los cinco rubros', () => {
    assert.deepEqual([...RUBROS_DEMO].sort(), rubrosMod.listaRubros().map((r) => r.key).sort());
  });
  for (const rubro of ['concesionaria', 'inmobiliaria', 'consultorio', 'comercio', 'servicios']) {
    it(`${rubro}: carga leads con etapas y campos del rubro, y --reemplazar no toca los reales`, async () => {
      const r = await sembrarDemo(dbUrl, rubro, { reemplazar: true });
      assert.equal(r.leads, DATOS[rubro].length);
      const filas = await leer("SELECT estado, etiqueta, campos, assigned_to FROM leads WHERE JSON_EXTRACT(campos, '$._demo') IS NOT NULL");
      assert.equal(filas.length, DATOS[rubro].length, 'solo quedan los demo de este rubro');
      const p = rubrosMod.plantilla(rubro);
      const etapas = new Set(p.etapas.map((e) => e.key));
      const claves = new Set([...p.campos.map((c) => c.key), '_demo']);
      for (const f of filas) {
        assert.ok(etapas.has(f.estado), f.estado);
        const campos = typeof f.campos === 'string' ? JSON.parse(f.campos) : f.campos;
        assert.equal(campos._demo, rubro);
        for (const k of Object.keys(campos)) assert.ok(claves.has(k), `${rubro}: campo ${k}`);
        assert.ok(f.assigned_to);
      }
      assert.equal((await leer("SELECT id FROM leads WHERE nombre = 'Lead real'")).length, 1);
    });
  }
});

describe('migración de Fiat (copia de prueba, nunca producción)', () => {
  const mysql = require('mysql2/promise');
  const bcrypt = require('bcrypt');
  const fs = require('fs');
  const path = require('path');
  const env = require('../tenancy/env');
  const fiat = require('../scripts/migrar-fiat');
  const slug = `${E.PREFIJO}fiat`;
  let dbUrl;
  const correr = (...args) => fiat.main(['--slug', slug, ...args]);
  const leer = async (sql, p) => {
    const d = await mysql.createConnection({ uri: dbUrl });
    try { return (await d.query(sql, p))[0]; } finally { await d.end(); }
  };
  const log = console.log;

  before(async () => {
    // Copia del esquema de Fiat en producción: database.sql (= 000) + lo que
    // agregaba su backend al arrancar (= 001 y 002), sin schema_migrations.
    const schema = E.schemaDe('fiat');
    const c = await mysql.createConnection({ uri: env.tenantServerUrl() });
    try { await c.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`); } finally { await c.end(); }
    dbUrl = env.withDatabase(env.tenantServerUrl(), schema);
    const d = await mysql.createConnection({ uri: dbUrl, multipleStatements: true });
    try {
      for (const f of ['000_baseline.sql', '001_agente_ia.sql', '002_wa_messages_sent_by.sql']) {
        await d.query(fs.readFileSync(path.join(__dirname, '..', 'migrations', f), 'utf8'));
      }
      const hash = await bcrypt.hash(E.PASSWORD, 8);
      await d.query(`INSERT INTO users (name, email, password, role, active) VALUES
        ('Dueño Fiat', 'owner@fiat.test', ?, 'owner', 1), ('Vend Fiat', 'vend@fiat.test', ?, 'vendedor', 1),
        ('Agente IA', 'agente@fiat.test', ?, 'supervisor', 0)`, [hash, hash, hash]);
      await d.query(`INSERT INTO leads (nombre, telefono, modelo, marca, estado, fuente, assigned_to) VALUES
        ('L1', '1155550001', 'Cronos', 'fiat', 'nuevo', 'community', 2), ('L2', '1155550002', 'Pulse', 'fiat', 'rellamado', 'Emanuel', 2),
        ('L3', '1155550003', 'Toro', 'fiat', 'en_espera', 'fast_lead', 2), ('L4', '1155550004', 'Argo', 'fiat', 'vendido', 'whatsapp-bot', 2)`);
      await d.query("INSERT INTO notas_internas (lead_id, texto, usuario, user_id) VALUES (1, 'nota', 'Vend Fiat', 2)");
      await d.query("INSERT INTO wa_messages (session_id, lead_id, phone, direction, message) VALUES ('user_2', 1, '5491155550001', 'in', 'hola')");
    } finally { await d.end(); }
    process.env.FIAT_DB_URL = dbUrl;
    console.log = () => {}; // el script imprime el informe
  });
  after(() => { console.log = log; delete process.env.FIAT_DB_URL; });

  it('inspección: solo lectura, ve estados y fuentes que la plantilla no tiene y todas las migraciones pendientes', async () => {
    const r = await correr();
    assert.equal(r.paso, 'inspeccionar');
    assert.equal(r.filas.leads, 4);
    assert.deepEqual(r.estados_nuevos, ['en_espera']);
    assert.deepEqual([...r.fuentes_nuevas].sort(), ['Emanuel', 'whatsapp-bot']);
    assert.ok(r.pendientes.includes('000_baseline') && r.pendientes.includes('007_password_resets'));
    assert.equal((await leer("SHOW TABLES LIKE 'schema_migrations'")).length, 0, 'no crea nada');
  });
  it('guardas: fuera de producción solo bases crm_test_*, y producción pide --confirmo-produccion', async () => {
    process.env.FIAT_DB_URL = env.withDatabase(env.tenantServerUrl(), 'railway');
    await assert.rejects(correr(), /crm_test_/);
    process.env.FIAT_DB_URL = dbUrl;
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await assert.rejects(correr('--registrar'), /PRODUCCIÓN/);
      await assert.rejects(correr('--migrar'), /PRODUCCIÓN/);
    } finally { process.env.NODE_ENV = prev; }
    assert.equal(fiat.esProduccion('mysql://u:p@otro-host.ejemplo:3306/railway'), true);
  });
  it('migrar antes de registrar -> error', async () => {
    await assert.rejects(correr('--migrar'), /registr/);
  });
  it('registrar: tenant suspendido, sin migrar, con las etapas y fuentes de la base', async () => {
    const r = await correr('--registrar');
    assert.deepEqual(r.etapasExtra, ['en_espera']);
    assert.deepEqual(r.fuentesExtra, ['Emanuel']);
    assert.deepEqual(r.invalidas, ['fuente "whatsapp-bot"']);
    const [t] = await getControlPool().query('SELECT estado, config FROM tenants WHERE slug = ?', [slug]);
    assert.equal(t[0].estado, 'suspendido');
    const config = typeof t[0].config === 'string' ? JSON.parse(t[0].config) : t[0].config;
    assert.equal(config.rubro, 'concesionaria');
    assert.ok(config.crm.etapas.some((e) => e.key === 'en_espera'));
    assert.equal(config.sheet_fuentes['sheet-emanuel'], 'Emanuel');
    assert.equal((await leer("SHOW TABLES LIKE 'schema_migrations'")).length, 0, 'todavía sin migrar');
    await assert.rejects(correr('--registrar'), /ya está registrado/);
  });
  it('migrar: aplica 000 a 007 sin perder filas y el owner entra después de reactivar', async () => {
    const r = await correr('--migrar');
    assert.deepEqual(r.perdidas, []);
    assert.ok(r.aplicadas.includes('003_leads_marca_varchar') && r.aplicadas.includes('007_password_resets'));
    assert.equal(r.despues.leads, 4);
    assert.equal(r.despues.users, 3);
    const [col] = await leer("SELECT DATA_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'leads' AND COLUMN_NAME = 'marca'");
    assert.equal(col.t, 'varchar');
    const sa = await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD });
    const [[t]] = await getControlPool().query('SELECT id FROM tenants WHERE slug = ?', [slug]);
    assert.equal((await api().post(`/api/superadmin/tenants/${t.id}/reactivar`).set('Authorization', `Bearer ${sa.body.token}`)).status, 200);
    const login = await api().post('/api/auth/login').set('X-Tenant', slug).send({ email: 'owner@fiat.test', password: E.PASSWORD });
    assert.equal(login.status, 200, txt(login));
    const leads = await api().get('/api/leads').set('X-Tenant', slug).set('Authorization', `Bearer ${login.body.token}`);
    assert.equal(leads.status, 200, txt(leads));
    assert.equal((leads.body.leads || leads.body).length, 4);
  });
});

describe('reparto, baja de usuarios, exportación y listados grandes', () => {
  let D;
  let tokD;
  let tokSupD;
  const comoD = (tk) => (r) => r.set('X-Tenant', D.slug).set('Authorization', `Bearer ${tk}`);
  const binario = (res, cb) => {
    const partes = [];
    res.on('data', (c) => partes.push(c));
    res.on('end', () => cb(null, Buffer.concat(partes)));
  };
  before(async () => {
    D = await E.crearTenant('d');
    tokD = (await login(D)).token;
    tokSupD = (await login(D, 'super@test.local')).token;
  });

  it('alta sin vendedor: el reparto respeta las pausas de Distribución', async () => {
    await E.enBase(D, "INSERT INTO distribucion_pesos (scope, user_id, peso, activo, pausado) VALUES (?, ?, 50, 1, 1)", [`lider:${D.ids.sup}`, D.ids.v2]);
    for (const n of [1, 2]) {
      const r = await comoD(tokD)(api().post('/api/leads')).send({ nombre: `Reparto ${n}`, telefono: `116000000${n}`, modelo: 'X' });
      assert.equal(r.status, 200, txt(r));
      assert.equal(r.body.lead.assigned_to, D.ids.v1, 'v2 está pausado: no recibe');
    }
    await E.enBase(D, 'DELETE FROM distribucion_pesos WHERE user_id = ?', [D.ids.v2]);
    const r = await comoD(tokD)(api().post('/api/leads')).send({ nombre: 'Reparto 3', telefono: '1160000003', modelo: 'X' });
    assert.equal(r.body.lead.assigned_to, D.ids.v2, 'sin pausa recibe el que hace más que no recibe');
    const libre = await comoD(tokD)(api().post('/api/leads')).send({ nombre: 'Libre a propósito', telefono: '1160000004', modelo: 'X', sin_asignar: true });
    assert.equal(libre.status, 200, txt(libre));
    assert.equal(libre.body.lead.assigned_to, null, 'sin_asignar: queda sin vendedor');
    await E.enBase(D, 'UPDATE users SET active = 0 WHERE id = ?', [D.ids.v2]);
    try {
      const inactivo = await comoD(tokD)(api().post('/api/leads')).send({ nombre: 'A inactivo', telefono: '1160000005', modelo: 'X', assigned_to: D.ids.v2 });
      assert.equal(inactivo.status, 400, 'no se asigna a alguien dado de baja');
    } finally {
      await E.enBase(D, 'UPDATE users SET active = 1 WHERE id = ?', [D.ids.v2]);
    }
  });

  it('dar de baja: vista previa, reparto de los leads abiertos, corte de sesión y aviso', async () => {
    const prev = await comoD(tokD)(api().get(`/api/users/${D.ids.v1}/baja`));
    assert.equal(prev.status, 200, txt(prev));
    assert.ok(prev.body.leads_abiertos >= 3, txt(prev));
    const tokV1 = (await login(D, 'vend1@test.local')).token;
    const sock = await conectar(tokV1, D.slug);
    assert.ok(sock.ok, sock.error);
    // un vendedor no puede dar de baja a nadie
    assert.equal((await comoD(tokV1)(api().post(`/api/users/${D.ids.v2}/baja`))).status, 403);

    const r = await comoD(tokD)(api().post(`/api/users/${D.ids.v1}/baja`));
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.reasignados, prev.body.leads_abiertos, txt(r));
    assert.equal(r.body.sin_destino, 0);
    const abiertos = await E.enBase(D, "SELECT COUNT(*) AS n FROM leads WHERE assigned_to = ? AND estado IN ('nuevo','contactado')", [D.ids.v1]);
    assert.equal(Number(abiertos[0].n), 0, 'no le queda ningún lead abierto');
    const hist = await E.enBase(D, "SELECT COUNT(*) AS n FROM lead_history WHERE action = 'reasignacion' AND new_value LIKE '%baja de%'");
    assert.ok(Number(hist[0].n) >= 3);
    const alertas = await E.enBase(D, "SELECT message FROM alertas WHERE user_id = ? AND type = 'lead_assigned' AND message LIKE 'Te pasaron%'", [D.ids.v2]);
    assert.equal(alertas.length, 1, 'un solo aviso por persona, no uno por lead');
    assert.ok(await E.esperar(() => sock.desconectado, { ms: 5000, cada: 100 }), 'se corta su conexión en tiempo real');
    const reLogin = await api().post('/api/auth/login').set('X-Tenant', D.slug).send({ email: 'vend1@test.local', password: E.PASSWORD });
    assert.ok([401, 403].includes(reLogin.status), txt(reLogin));
    const viejo = await comoD(tokV1)(api().get('/api/leads'));
    assert.equal(viejo.status, 401);
    assert.equal(viejo.body.codigo, 'usuario_inactivo');
    assert.equal((await comoD(tokD)(api().post(`/api/users/${D.ids.v1}/baja`))).status, 409, 'dos veces no');
  });

  it('dar de baja a un supervisor: su equipo pasa a su jefe', async () => {
    const r = await comoD(tokD)(api().post(`/api/users/${D.ids.sup}/baja`));
    assert.equal(r.status, 200, txt(r));
    const [v2] = await E.enBase(D, 'SELECT reportsTo FROM users WHERE id = ?', [D.ids.v2]);
    assert.equal(Number(v2.reportsTo), D.ids.owner);
    assert.equal((await comoD(tokD)(api().post(`/api/users/${D.ids.owner}/baja`))).status, 400, 'no se da de baja a sí mismo');
  });

  it('activar el reparto por porcentaje desde el CRM', async () => {
    assert.equal((await comoD(tokSupD)(api().post('/api/distribution/activar'))).status, 401, 'el supervisor dado de baja ya no entra');
    const r = await comoD(tokD)(api().post('/api/distribution/activar')).send({});
    assert.ok([200, 201].includes(r.status), txt(r));
    assert.equal(r.body.lider_id, D.ids.owner);
    const eq = await E.enBase(D, 'SELECT activo FROM distribucion_equipos WHERE lider_id = ?', [D.ids.owner]);
    assert.equal(Number(eq[0].activo), 1);
    const l = await comoD(tokD)(api().post('/api/leads')).send({ nombre: 'Con reparto', telefono: '1160000009', modelo: 'X' });
    assert.equal(l.body.lead.assigned_to, D.ids.v2);
  });

  it('exportar a Excel: respeta permisos y filtros', async () => {
    const tokV2 = (await login(D, 'vend2@test.local')).token;
    assert.equal((await comoD(tokV2)(api().get('/api/leads/exportar'))).status, 403);
    const r = await comoD(tokD)(api().get('/api/leads/exportar')).buffer(true).parse(binario);
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /spreadsheetml/);
    assert.match(r.headers['content-disposition'], /leads-\d{4}-\d{2}-\d{2}\.xlsx/);
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.body);
    const ws = wb.worksheets[0];
    const cab = ws.getRow(1).values.filter(Boolean);
    for (const c of ['ID', 'Nombre', 'Teléfono', 'Etapa', 'Calificación', 'Fuente', 'Vendedor']) assert.ok(cab.includes(c), `columna ${c}`);
    const total = Number(r.headers['x-total-leads']);
    assert.equal(ws.rowCount - 1, total);
    const [{ n }] = await E.enBase(D, 'SELECT COUNT(*) AS n FROM leads');
    assert.equal(total, Number(n), 'el dueño exporta todos');
    const f = await comoD(tokD)(api().get('/api/leads/exportar').query({ q: 'Reparto' })).buffer(true).parse(binario);
    assert.equal(Number(f.headers['x-total-leads']), 4, 'Reparto 1-3 y "Con reparto"');
    assert.equal((await comoD(tokD)(api().get('/api/leads/exportar').query({ desde: '2026-13-45' }))).status, 400);
  });

  it('listado paginado con búsqueda: anda con 10.000 leads', async () => {
    const filas = [];
    for (let i = 0; i < 10000; i++) {
      filas.push([`Masivo ${i}`, `11${String(70000000 + i)}`, 'Auto', i % 2 ? 'nuevo' : 'contactado', 'web', i % 3 ? D.ids.v2 : null]);
    }
    const c = await require('mysql2/promise').createConnection({ uri: D.dbUrl });
    try {
      for (let i = 0; i < filas.length; i += 2000) {
        await c.query('INSERT INTO leads (nombre, telefono, modelo, estado, fuente, assigned_to) VALUES ?', [filas.slice(i, i + 2000)]);
      }
    } finally { await c.end(); }

    const t0 = Date.now();
    const r = await comoD(tokD)(api().get('/api/leads').query({ pagina: 3, por_pagina: 50 }));
    const ms = Date.now() - t0;
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.leads.length, 50);
    assert.ok(r.body.total >= 10000);
    assert.equal(r.body.pagina, 3);
    assert.ok(ms < 3000, `tardó ${ms} ms`);

    const q = await comoD(tokD)(api().get('/api/leads').query({ pagina: 1, q: '70004321' }));
    assert.equal(q.body.total, 1);
    assert.equal(q.body.leads[0].nombre, 'Masivo 4321');
    const porNombre = await comoD(tokD)(api().get('/api/leads').query({ pagina: 1, q: 'Masivo 999', por_pagina: 5 }));
    assert.equal(porNombre.body.total, 11); // 999 y 9990..9999
    const sin = await comoD(tokD)(api().get('/api/leads').query({ pagina: 1, vendedor: 'sin', estado: 'contactado' }));
    assert.ok(sin.body.leads.every((l) => l.assigned_to === null && l.estado === 'contactado'));
    const tokV2 = (await login(D, 'vend2@test.local')).token;
    const v = await comoD(tokV2)(api().get('/api/leads').query({ pagina: 1, por_pagina: 500 }));
    assert.equal(v.body.por_pagina, 200, 'tope por página');
    assert.ok(v.body.leads.every((l) => l.assigned_to === null || l.assigned_to === D.ids.v2));
    assert.equal((await comoD(tokD)(api().get('/api/leads').query({ pagina: 1, hasta: 'ayer' }))).status, 400);
    // sin "pagina" sigue devolviendo la lista completa (pantallas viejas)
    const todo = await comoD(tokD)(api().get('/api/leads'));
    assert.equal(todo.body.total, undefined);
    assert.ok(todo.body.leads.length >= 10000);
  });

  it('filtro por fecha: días del tenant, "hasta" inclusive', async () => {
    const hoy = require('../tenancy/time').nowInTz('America/Argentina/Buenos_Aires').date;
    const r = await comoD(tokD)(api().get('/api/leads').query({ pagina: 1, desde: hoy, hasta: hoy, q: 'Reparto' }));
    assert.equal(r.body.total, 4, txt(r));
    const ayer = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    const r2 = await comoD(tokD)(api().get('/api/leads').query({ pagina: 1, hasta: ayer, q: 'Reparto' }));
    assert.equal(r2.body.total, 0);
  });

  it('migración 009: índices para los listados', async () => {
    const idx = await E.enBase(D, "SELECT DISTINCT INDEX_NAME AS i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('leads','notas_internas')");
    const nombres = idx.map((x) => x.i);
    for (const n of ['idx_leads_telefono', 'idx_leads_status_change', 'idx_leads_assigned_created', 'idx_leads_estado_created', 'idx_notas_lead_user_ts']) assert.ok(nombres.includes(n), n);
  });

  it('bot sin vendedores activos: el lead lo recibe el dueño y le llega el aviso', async () => {
    await E.enBase(D, "UPDATE users SET active = 0 WHERE role = 'vendedor'");
    const r = await api().post('/api/webhooks/whatsapp-bot').set('X-Tenant', D.slug).set('x-api-key', D.keys['whatsapp-bot'])
      .send({ nombre: 'Sin vendedores', telefono: '1160000077' });
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.assignedTo, D.ids.owner);
    const al = await E.enBase(D, "SELECT COUNT(*) AS n FROM alertas WHERE user_id = ? AND type = 'lead_assigned' AND lead_id = ?", [D.ids.owner, r.body.leadId]);
    assert.equal(Number(al[0].n), 1);
  });

  it('Meta Lead Ads por Zapier/Make: acepta full_name/phone_number y la fuente facebook', async () => {
    const r = await api().post('/api/webhooks/zapier-formularios').set('X-Tenant', D.slug).set('x-api-key', D.keys['sheet-emanuel'])
      .send({ full_name: 'Meta Lead', phone_number: '+5491160000088', email: 'meta@test.local', fuente: 'facebook' });
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.lead.nombre, 'Meta Lead');
    assert.equal(r.body.lead.fuente, 'facebook');
    assert.match(r.body.lead.notas, /meta@test\.local/);
    const rep = await api().post('/api/webhooks/zapier-formularios').set('X-Tenant', D.slug).set('x-api-key', D.keys['sheet-emanuel'])
      .send({ full_name: 'Meta Lead', phone_number: '+5491160000088', fuente: 'facebook' });
    assert.equal(rep.body.duplicado, true, 'el reintento de Zapier no duplica');
    assert.equal(rep.body.leadId, r.body.leadId);
    const otra = await api().post('/api/webhooks/zapier-formularios').set('X-Tenant', D.slug).set('x-api-key', D.keys['sheet-emanuel'])
      .send({ nombre: 'Fuente rara', telefono: '1160000089', fuente: 'inventada' });
    assert.notEqual(otra.body.lead.fuente, 'inventada', 'una fuente que el rubro no tiene se ignora');
    assert.equal((await api().post('/api/webhooks/zapier-formularios').set('X-Tenant', D.slug).send({ full_name: 'X', phone_number: '1' })).status, 401);
  });
});

describe('tests: una corrida nunca borra las bases de otra que sigue viva', () => {
  it('solo son "restos" las corridas de hace más de 3 horas (o del formato viejo)', () => {
    assert.equal(E.esResto(E.RUN), false, 'la corrida actual no es resto');
    const hace = (h) => `${(Date.now() - h * 3600e3).toString(36).padStart(8, '0')}ab`;
    assert.equal(E.esResto(hace(0.5)), false, 'otra corrida de hace media hora sigue viva');
    assert.equal(E.esResto(hace(4)), true);
    assert.equal(E.esResto('a1b2c3'), true, 'formato viejo');
  });
});

describe('ficha del lead, de dónde vino y formularios de Meta', () => {
  const mysql = require('mysql2/promise');
  const enBase = async (t, sql, params = []) => {
    const db = await mysql.createConnection({ uri: t.dbUrl });
    try { return (await db.execute(sql, params))[0]; } finally { await db.end(); }
  };
  const esperar = async (fn, ms = 10000) => {
    const fin = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > fin) return v;
      await new Promise((r) => setTimeout(r, 200));
    }
  };
  const bot = (path) => api().post(`/api/t/${A.slug}/webhooks/${path}`).set('x-api-key', A.keys['whatsapp-bot']);
  let saToken;
  before(async () => {
    const r = await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD });
    assert.equal(r.status, 200, txt(r));
    saToken = r.body.token;
  });

  it('ficha: el dueño la ve con su historial; un vendedor no ve la de un lead ajeno (403)', async () => {
    const alta = await comoA(api().post('/api/leads')).send({ nombre: 'Ficha Ajena', telefono: '1155551111', modelo: 'Pulse', vendedor: A.ids.v2 });
    assert.equal(alta.status, 200, txt(alta));
    const id = alta.body.lead.id;
    await comoA(api().post(`/api/notas/leads/${id}/notas`)).send({ texto: 'Nota para la ficha' });
    const r = await comoA(api().get(`/api/leads/${id}/ficha`));
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.lead.id, id);
    assert.ok(r.body.eventos.some((e) => e.tipo === 'creacion'));
    assert.ok(r.body.eventos.some((e) => e.tipo === 'nota' && /Nota para la ficha/.test(e.texto)));
    assert.equal(r.body.origen.canal, 'manual');
    assert.equal(r.body.origen.tiene_anuncio, false);
    assert.ok(r.body.ultima_actividad);
    const ajena = await api().get(`/api/leads/${id}/ficha`).set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.vendA}`);
    assert.equal(ajena.status, 403);
    assert.equal((await comoA(api().get('/api/leads/99999999/ficha'))).status, 404);
  });

  it('anuncio de WhatsApp (Baileys) antes del lead: queda pendiente y al crearlo se ve en "De dónde vino" con la imagen copiada', async () => {
    const tel = '5491166667777';
    const pend = await bot('whatsapp-anuncio').send({
      telefono: tel,
      externalAdReply: { title: 'Promo Cronos', body: 'Cuotas sin interés', mediaType: 1, thumbnailUrl: `${GRAPH}/img/anuncio.png`, sourceUrl: 'https://fb.me/anuncio-cronos', sourceId: '120200000001', sourceType: 'ad', ctwaClid: 'clid-baileys' },
    });
    assert.equal(pend.status, 200, txt(pend));
    assert.equal(pend.body.pendiente, true);
    const alta = await bot('whatsapp-bot').send({ nombre: 'Cliente Anuncio', telefono: tel });
    assert.equal(alta.status, 200, txt(alta));
    const id = alta.body.leadId;
    const r = await comoA(api().get(`/api/leads/${id}/ficha`));
    assert.equal(r.body.origen.canal, 'anuncio_whatsapp');
    assert.equal(r.body.origen.titulo, 'Promo Cronos');
    assert.equal(r.body.origen.ad_id, '120200000001');
    assert.equal(r.body.origen.ctwa_clid, 'clid-baileys');
    assert.equal(r.body.origen.imagen, true);
    const img = await comoA(api().get(`/api/leads/${id}/origen/imagen`)).buffer(true);
    assert.equal(img.status, 200);
    assert.match(img.headers['content-type'], /image\/png/);
    assert.ok(Buffer.compare(img.body, PNG) === 0, 'es la copia propia de la imagen');
    // otro anuncio después no pisa el primero
    const otra = await bot('whatsapp-anuncio').send({ telefono: tel, referral: { source_id: '999', headline: 'Otro anuncio', source_type: 'ad' } });
    assert.equal(otra.body.ya_tenia_origen, true);
    assert.equal((await comoA(api().get(`/api/leads/${id}/ficha`))).body.origen.titulo, 'Promo Cronos');
  });

  it('API oficial: el referral en el alta del bot queda en el lead; sin datos de anuncio -> "Sin datos" sin romper', async () => {
    const alta = await bot('whatsapp-bot').send({
      nombre: 'Cliente Cloud', telefono: '5491166668888',
      referral: { source_url: 'https://fb.me/cloud', source_id: '120200000002', source_type: 'ad', headline: 'Hot Sale', body: 'Solo hoy', media_type: 'video', video_url: `${GRAPH}/video.mp4`, thumbnail_url: `${GRAPH}/img/anuncio.png`, ctwa_clid: 'clid-cloud' },
    });
    assert.equal(alta.status, 200, txt(alta));
    const o = (await comoA(api().get(`/api/leads/${alta.body.leadId}/ficha`))).body.origen;
    assert.equal(o.canal, 'anuncio_whatsapp');
    assert.equal(o.media_type, 'video');
    assert.equal(o.source_url, 'https://fb.me/cloud');
    assert.equal(o.imagen, true, 'del video se guarda la miniatura');
    const sin = await bot('whatsapp-bot').send({ nombre: 'Cliente Directo', telefono: '5491166669999' });
    const o2 = (await comoA(api().get(`/api/leads/${sin.body.leadId}/ficha`))).body.origen;
    assert.equal(o2.tiene_anuncio, false);
    assert.equal(o2.imagen, false);
    assert.equal((await comoA(api().get(`/api/leads/${sin.body.leadId}/origen/imagen`))).status, 404);
    // sin datos del anuncio -> 400 claro
    assert.equal((await bot('whatsapp-anuncio').send({ telefono: '5491166669999' })).status, 400);
  });

  it('formulario web: guarda utm_*, fbclid y gclid (también sacados de la URL de la página)', async () => {
    const nombre = `Web UTM ${Math.random().toString(36).slice(2, 7)}`;
    const r = await api().post(`/api/public/leads/${C.slug}`).set('Origin', 'https://permitido.test').set('X-Forwarded-For', '10.99.0.7')
      .send({ nombre, necesidad: 'Quiero info', origen: 'landing', utm_source: 'facebook', utm_medium: 'cpc', utm_campaign: 'verano', fbclid: 'fb-123',
        landing_url: 'https://cliente.test/promo?utm_content=video-1&utm_term=crm&gclid=g-456' });
    assert.equal(r.status, 201, txt(r));
    const [lead] = await enBase(C, 'SELECT id FROM leads WHERE nombre = ?', [nombre]);
    const [o] = await enBase(C, 'SELECT * FROM lead_origen WHERE lead_id = ?', [lead.id]);
    assert.equal(o.canal, 'web');
    assert.deepEqual([o.utm_source, o.utm_medium, o.utm_campaign, o.utm_content, o.utm_term, o.fbclid, o.gclid],
      ['facebook', 'cpc', 'verano', 'video-1', 'crm', 'fb-123', 'g-456']);
  });

  it('formulario de la página: canal, UTM, referrer y página de entrada quedan como origen; se filtra y se cuenta por canal', async () => {
    const tc = (await login(C)).token;
    const comoC = (r) => r.set('X-Tenant', C.slug).set('Authorization', `Bearer ${tc}`);
    const sfx = Math.random().toString(36).slice(2, 7);
    const enviarWeb = (nombre, extra) => api().post(`/api/public/leads/${C.slug}`).set('Origin', 'https://permitido.test').set('X-Forwarded-For', `10.98.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`)
      .send({ nombre, negocio: 'Neg', telefono: '1155550000', necesidad: 'Info', origen: 'landing', ...extra });
    // Como lo manda la página: canal calculado + UTM + referrer (host) + página de entrada (path)
    const r1 = await enviarWeb(`Canal IG ${sfx}`, { canal: 'instagram', utm_source: 'instagram', utm_medium: 'social', utm_campaign: 'dic', utm_content: 'reel-1', utm_term: 'bot', referrer: 'l.instagram.com', pagina_entrada: '/precios' });
    assert.equal(r1.status, 201, txt(r1));
    const [l1] = await enBase(C, 'SELECT id, canal_ref, notas FROM leads WHERE nombre = ?', [`Canal IG ${sfx}`]);
    assert.equal(l1.canal_ref, 'instagram');
    const [o1] = await enBase(C, 'SELECT * FROM lead_origen WHERE lead_id = ?', [l1.id]);
    assert.deepEqual([o1.canal, o1.utm_source, o1.utm_medium, o1.utm_campaign, o1.utm_content, o1.utm_term, o1.referrer, o1.landing_url],
      ['web', 'instagram', 'social', 'dic', 'reel-1', 'bot', 'l.instagram.com', 'https://permitido.test/precios']);
    assert.doesNotMatch(l1.notas, /utm_|instagram/i, 'el origen no va a las notas');
    // Sin `canal` (otra web): se deduce con las mismas reglas que la página
    await enviarWeb(`Canal GA ${sfx}`, { gclid: 'g-1', pagina_entrada: '/' });
    await enviarWeb(`Canal Dir ${sfx}`, { canal: 'directo' });
    const [l2] = await enBase(C, 'SELECT canal_ref FROM leads WHERE nombre = ?', [`Canal GA ${sfx}`]);
    assert.equal(l2.canal_ref, 'google-ads');
    const [l3] = await enBase(C, 'SELECT canal_ref FROM leads WHERE nombre = ?', [`Canal Dir ${sfx}`]);
    assert.equal(l3.canal_ref, 'directo');
    // Ficha: "De dónde vino" con el canal
    const o = (await comoC(api().get(`/api/leads/${l1.id}/ficha`))).body.origen;
    assert.equal(o.canal_ref, 'instagram');
    assert.equal(o.canal_ref_label, 'Instagram');
    const og = (await comoC(api().get(`/api/leads/${(await enBase(C, 'SELECT id FROM leads WHERE nombre = ?', [`Canal GA ${sfx}`]))[0].id}/ficha`))).body.origen;
    assert.equal(og.canal_ref_label, 'Google Ads');
    // Reporte: cuenta por canal (todos los leads del período) y filtra campañas por canal
    const rep = await comoC(api().get('/api/leads/reporte-publicidad'));
    assert.equal(rep.status, 200, txt(rep));
    const fila = (c) => rep.body.por_canal.find((x) => x.canal === c);
    assert.ok(fila('instagram')?.leads >= 1 && fila('google-ads')?.leads >= 1 && fila('directo')?.leads >= 1);
    assert.equal(fila('directo').canal_label, 'Directo (entró a la página)');
    const repIg = await comoC(api().get('/api/leads/reporte-publicidad').query({ canal: 'instagram' }));
    assert.ok(repIg.body.por_campania.some((x) => x.campania === 'dic'));
    assert.ok(!repIg.body.por_campania.some((x) => x.campania === 'verano'), 'el filtro de canal deja solo esas campañas');
    // Listado y Excel: filtro ?canal=
    const lista = await comoC(api().get('/api/leads').query({ pagina: 1, por_pagina: 200, canal: 'instagram' }));
    assert.equal(lista.status, 200, txt(lista));
    const filas = lista.body.leads || lista.body.data || lista.body;
    assert.ok(Array.isArray(filas) && filas.length >= 1 && filas.every((l) => l.canal_ref === 'instagram'));
  });

  it('Zapier/Make con Meta Lead Ads: campaña, conjunto, anuncio y ad_id; el reporte de publicidad los cuenta', async () => {
    const r = await api().post(`/api/t/${A.slug}/webhooks/zapier-formularios`).set('x-api-key', A.keys['whatsapp-bot'])
      .send({ full_name: 'Zap Meta', phone_number: '1155552222', campaign_name: 'Campaña Zapier', adset_name: 'Conjunto Z', ad_name: 'Anuncio Z', ad_id: '3141' });
    assert.equal(r.status, 200, txt(r));
    const o = (await comoA(api().get(`/api/leads/${r.body.leadId}/ficha`))).body.origen;
    assert.equal(o.canal, 'formulario_meta');
    assert.deepEqual([o.campaign_name, o.adset_name, o.ad_name, o.ad_id], ['Campaña Zapier', 'Conjunto Z', 'Anuncio Z', '3141']);
    const rep = await comoA(api().get('/api/leads/reporte-publicidad'));
    assert.equal(rep.status, 200, txt(rep));
    const c = rep.body.por_campania.find((x) => x.campania === 'Campaña Zapier');
    assert.equal(c?.leads, 1);
    assert.ok(rep.body.por_anuncio.some((x) => x.anuncio === 'Anuncio Z'));
    // un vendedor solo ve lo de su equipo: el reporte responde igual (sin errores)
    const rv = await api().get('/api/leads/reporte-publicidad').set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.vendA}`);
    assert.equal(rv.status, 200);
  });

  it('webhook de Meta: verificación GET y firma obligatoria', async () => {
    const ok = await api().get('/api/meta/leadgen').query({ 'hub.mode': 'subscribe', 'hub.verify_token': META.verificar, 'hub.challenge': 'abc123' });
    assert.equal(ok.status, 200);
    assert.equal(ok.text, 'abc123');
    assert.equal((await api().get('/api/meta/leadgen').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'otro', 'hub.challenge': 'x' })).status, 403);
    const sinFirma = await api().post('/api/meta/leadgen').send({ object: 'page', entry: [] });
    assert.equal(sinFirma.status, 401);
    const mala = await api().post('/api/meta/leadgen').set('X-Hub-Signature-256', 'sha256=00').send({ object: 'page', entry: [] });
    assert.equal(mala.status, 401);
  });

  it('webhook de Meta: con la página conectada crea el lead con campaña, formulario y creatividad, una sola vez', async () => {
    const payload = (leadgen, pagina = META.pagina) => JSON.stringify({ object: 'page', entry: [{ id: pagina, time: 1, changes: [{ field: 'leadgen', value: { leadgen_id: leadgen, page_id: pagina, form_id: '777', ad_id: '2385', created_time: 1 } }] }] });
    const enviar = (cuerpo) => api().post('/api/meta/leadgen').set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', `sha256=${crypto.createHmac('sha256', META.secreto).update(cuerpo).digest('hex')}`).send(cuerpo);

    // Sin conectar: se ignora (no rompe nada)
    assert.equal((await enviar(payload('9001'))).status, 200);

    // Probar conexión y activar desde el panel
    const sa = (r) => r.set('Authorization', `Bearer ${saToken}`);
    const mal = await sa(api().post(`/api/superadmin/tenants/${A.id}/meta/probar`)).send({ page_id: META.pagina, page_token: 'TOKEN_EQUIVOCADO_1234567890' });
    assert.equal(mal.status, 400);
    assert.match(mal.body.error, /Meta rechazó/);
    const prueba = await sa(api().post(`/api/superadmin/tenants/${A.id}/meta/probar`)).send({ page_id: META.pagina, page_token: META.token });
    assert.equal(prueba.status, 200, txt(prueba));
    assert.equal(prueba.body.page_name, 'Página de prueba');
    const act = await sa(api().put(`/api/superadmin/tenants/${A.id}/meta`)).send({ page_id: META.pagina, page_token: META.token, activo: true });
    assert.equal(act.status, 200, txt(act));
    assert.equal(act.body.tenant.config.meta.activo, true);
    assert.equal(act.body.tenant.secretos.meta_page_token, true);
    assert.ok(!JSON.stringify(act.body).includes(META.token), 'el token no vuelve en la respuesta');

    assert.equal((await enviar(payload('9002'))).status, 200);
    const fila = await esperar(async () => (await enBase(A, 'SELECT * FROM lead_origen WHERE leadgen_id = ?', ['9002']))[0]);
    assert.ok(fila, 'el lead se creó');
    assert.equal(fila.canal, 'formulario_meta');
    assert.deepEqual([fila.campaign_name, fila.adset_name, fila.ad_name, fila.form_name, fila.titulo], ['Campaña otoño', 'Conjunto CABA', 'Anuncio otoño', 'Formulario otoño', 'Tu depto en cuotas']);
    const [lead] = await enBase(A, 'SELECT * FROM leads WHERE id = ?', [fila.lead_id]);
    assert.equal(lead.nombre, 'Ana Meta');
    assert.equal(lead.telefono, '+5491155550123');
    assert.match(lead.notas, /Departamento 2 ambientes/);
    const ficha = (await comoA(api().get(`/api/leads/${fila.lead_id}/ficha`))).body;
    assert.equal(ficha.origen.imagen, true);
    assert.ok(Array.isArray(ficha.origen.formulario) && ficha.origen.formulario.length === 4);

    // Meta reintenta: el mismo leadgen_id no crea otro lead
    await enviar(payload('9002'));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal((await enBase(A, 'SELECT COUNT(*) AS n FROM lead_origen WHERE leadgen_id = ?', ['9002']))[0].n, 1);
    // El aviso de la página sin conectar no creó nada
    assert.equal((await enBase(A, 'SELECT COUNT(*) AS n FROM lead_origen WHERE leadgen_id = ?', ['9001']))[0].n, 0);

    // Apagar: los avisos se ignoran
    const off = await sa(api().put(`/api/superadmin/tenants/${A.id}/meta`)).send({ activo: false });
    assert.equal(off.status, 200, txt(off));
    await enviar(payload('9003'));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal((await enBase(A, 'SELECT COUNT(*) AS n FROM lead_origen WHERE leadgen_id = ?', ['9003']))[0].n, 0);
  });
});

describe('ranking calculado en el servidor', () => {
  it('el vendedor ve a sus compañeros de equipo con sus totales (no solo a él)', async () => {
    const r = await api().get('/api/ranking').set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.vendA}`);
    assert.equal(r.status, 200, txt(r));
    const ids = r.body.ranking.map((f) => f.id);
    assert.ok(ids.includes(A.ids.v1) && ids.includes(A.ids.v2), txt(r));
    assert.ok(r.body.ranking.every((f) => typeof f.ventas === 'number' && typeof f.leads === 'number' && f.puesto >= 1));
    assert.ok(!('leads_detalle' in r.body) && !txt(r).includes('telefono'), 'solo totales, nunca leads ajenos');
  });
  it('mes inválido -> 400; módulo apagado no aplica en A', async () => {
    const r = await comoA(api().get('/api/ranking').query({ mes: '2026-13' }));
    assert.equal(r.status, 400);
    const ok = await comoA(api().get('/api/ranking').query({ mes: '2026-12' }));
    assert.equal(ok.status, 200);
  });
});

describe('Bot de WhatsApp de Sando Call (pymeatenta-bot)', () => {
  const mysql = require('mysql2/promise');
  let W; // tenant sin bot propio: usa el de Sando Call
  let sa;
  let tokW;
  const comoW = (r) => r.set('X-Tenant', W.slug).set('Authorization', `Bearer ${tokW}`);
  const comoSA = (r) => r.set('Authorization', `Bearer ${sa}`);
  const wh = (ruta) => api().post(`/api/t/${W.slug}/webhooks/${ruta}`).set('x-api-key', W.keys['whatsapp-bot']);
  async function enW(sql, p = []) {
    const db = await mysql.createConnection({ uri: W.dbUrl });
    try { return (await db.execute(sql, p))[0]; } finally { await db.end(); }
  }
  const TEL = '5491166660001';

  before(async () => {
    W = await E.crearTenant('w', { rubro: 'inmobiliaria' });
    const provision = require('../tenancy/provision');
    await provision.actualizarTenant(W.id, { config: { wa_bot_url: null, lead_api_keys: { 'sheet-emanuel': W.keys['sheet-emanuel'] } } });
    await new Promise((r) => setTimeout(r, 700)); // caché del registro
    sa = (await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD })).body.token;
    tokW = (await login(W)).token;
  });

  it('el tenant nuevo arranca con la plantilla de "Entrenamiento del bot" de su rubro', async () => {
    const r = await comoW(api().get('/api/ia/negocio'));
    assert.equal(r.status, 200, txt(r));
    assert.match(r.body.info.productos, /Venta y alquiler/);
    assert.ok(r.body.info.faq && r.body.info.tono, 'trae preguntas frecuentes y tono');
    assert.equal(r.body.rubro, 'inmobiliaria');
    const p = await comoW(api().get('/api/ia/negocio/plantilla?rubro=consultorio'));
    assert.match(p.body.plantilla.tono, /médic/);
  });

  it('panel: generar la key whatsapp-bot (sin pisar las otras) y conectar (QR)', async () => {
    let r = await comoSA(api().get(`/api/superadmin/tenants/${W.id}/whatsapp`));
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.configurado, true);
    assert.equal(r.body.tiene_key, false);
    r = await comoSA(api().post(`/api/superadmin/tenants/${W.id}/whatsapp/key`));
    assert.equal(r.body.creada, true, txt(r));
    assert.deepEqual(r.body.tenant.secretos.lead_api_keys.sort(), ['sheet-emanuel', 'whatsapp-bot']);
    assert.equal((await comoSA(api().post(`/api/superadmin/tenants/${W.id}/whatsapp/key`))).body.creada, false, 'no la pisa');
    const sec = await comoSA(api().get(`/api/superadmin/tenants/${W.id}/secretos/lead_api_keys`));
    W.keys['whatsapp-bot'] = sec.body.valor['whatsapp-bot'];
    botF.pedidos = [];
    r = await comoSA(api().post(`/api/superadmin/tenants/${W.id}/whatsapp/conectar`));
    assert.equal(r.status, 200, txt(r));
    const p = botF.pedidos.find((x) => x.ruta === `/t/${W.slug}/conectar`);
    assert.ok(p, JSON.stringify(botF.pedidos));
    assert.equal(p.body.crm_key, W.keys['whatsapp-bot'], 'el bot recibe la key del tenant');
    r = await comoSA(api().get(`/api/superadmin/tenants/${W.id}/whatsapp`));
    assert.equal(r.body.estado.estado, 'esperando_qr');
    assert.match(r.body.estado.qr, /^data:image\/png/);
    // en el CRM, el dueño ve "esperando QR"
    const e = await comoW(api().get('/api/whatsapp/estado'));
    assert.equal(e.body.resumen, 'esperando_qr', txt(e));
    assert.ok(!txt(e).includes(botF.url), 'no expone la URL del bot');
  });

  it('wa-mensaje guarda el chat (con el audio), devuelve el historial y el estado de la charla', async () => {
    const audio = Buffer.from('OggS-audio-de-prueba');
    let r = await wh('wa-mensaje').send({ telefono: TEL, direccion: 'in', texto: '🎤 Hola, busco un 2 ambientes', nombre: 'Lucía', wa_id: 'IN-1', media: { tipo: 'audio', mime: 'audio/ogg', base64: audio.toString('base64') } });
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.pausado, false);
    assert.equal(r.body.baja, false);
    assert.deepEqual(r.body.historial, [{ rol: 'cliente', texto: '🎤 Hola, busco un 2 ambientes' }]);
    assert.equal((await wh('wa-mensaje').send({ telefono: TEL, direccion: 'in', texto: 'x', wa_id: 'IN-1' })).body.duplicado, true, 'mismo wa_id: no se repite');
    r = await wh('wa-mensaje').send({ telefono: TEL, direccion: 'out', enviado_por: 'bot', texto: '¡Hola Lucía! ¿Para alquilar o comprar?', wa_id: 'OUT-1' });
    assert.equal(r.body.historial, undefined);
    // el bot carga el lead y el chat queda en su ficha, con el audio
    const alta = await wh('whatsapp-bot').send({ nombre: 'Lucía', telefono: TEL, modelo: '2 ambientes', etiqueta: 'tibio' });
    assert.equal(alta.status, 200, txt(alta));
    W.leadBot = alta.body.leadId;
    const chat = await comoW(api().get(`/api/whatsapp/leads/${W.leadBot}`));
    assert.equal(chat.status, 200, txt(chat));
    assert.equal(chat.body.messages.length, 2);
    const conAudio = chat.body.messages.find((m) => m.media_type === 'audio');
    assert.match(conAudio.media_url, new RegExp(`^/whatsapp/leads/${W.leadBot}/media/[a-f0-9]{40}$`));
    const url = `${srv.base}/api/t/${W.slug}${conAudio.media_url}`;
    assert.equal((await fetch(url)).status, 401, 'sin sesión no se ve');
    const conSesion = { headers: { Authorization: comoW(api().get('/api')).get('Authorization') } };
    const bajado = await fetch(url, conSesion);
    assert.equal(bajado.status, 200);
    assert.equal(bajado.headers.get('content-type'), 'audio/ogg');
    assert.equal(bajado.headers.get('cache-control'), 'private, no-store');
    assert.equal(Buffer.from(await bajado.arrayBuffer()).toString(), audio.toString());
    assert.equal((await fetch(url.replace(/[a-f0-9]{40}$/, 'a'.repeat(40)), conSesion)).status, 404);
    const ficha = await comoW(api().get(`/api/leads/${W.leadBot}/ficha`));
    assert.ok(ficha.body.mensajes.some((m) => /^\/whatsapp\/leads\//.test(m.media_url || '')), 'la ficha también trae el link');
  });

  it('wa-lead actualiza la temperatura del lead (no lo crea)', async () => {
    let r = await wh('wa-lead').send({ telefono: TEL, etiqueta: 'caliente' });
    assert.equal(r.status, 200, txt(r));
    assert.deepEqual(r.body.cambios, ['etiqueta']);
    const [l] = await enW('SELECT etiqueta FROM leads WHERE id = ?', [W.leadBot]);
    assert.equal(l.etiqueta, 'caliente');
    r = await wh('wa-lead').send({ telefono: '5491166669999', etiqueta: 'frio' });
    assert.equal(r.status, 404);
  });

  it('vendedor escribe desde la ficha: sale por el bot y el bot se calla; "Volver a activar bot" lo reactiva', async () => {
    botF.pedidos = [];
    let r = await comoW(api().post(`/api/whatsapp/leads/${W.leadBot}/send`)).send({ message: 'Hola Lucía, soy de la inmobiliaria' });
    assert.equal(r.status, 200, txt(r));
    const env = botF.pedidos.find((p) => p.ruta === `/t/${W.slug}/enviar`);
    assert.equal(env.body.telefono, TEL);
    assert.equal(env.body.texto, 'Hola Lucía, soy de la inmobiliaria');
    let chat = await comoW(api().get(`/api/whatsapp/leads/${W.leadBot}`));
    assert.equal(chat.body.conversation.vendorTakeover, true);
    assert.equal(chat.body.conversation.pausaMotivo, 'vendedor');
    assert.equal(chat.body.messages.at(-1).sent_by, 'vendedor');
    assert.equal((await wh('wa-mensaje').send({ telefono: TEL, direccion: 'in', texto: 'Gracias!', wa_id: 'IN-2' })).body.pausado, true, 'el bot no responde');
    r = await comoW(api().post(`/api/whatsapp/leads/${W.leadBot}/takeover`)).send({ vendedor: false });
    assert.equal(r.status, 200, txt(r));
    assert.equal((await wh('wa-mensaje').send({ telefono: TEL, direccion: 'in', texto: 'Hola?', wa_id: 'IN-3' })).body.pausado, false);
    // imagen desde la ficha
    r = await comoW(api().post(`/api/whatsapp/leads/${W.leadBot}/send-image`)).send({ base64: PNG.toString('base64'), mimetype: 'image/png', caption: 'Plano' });
    assert.equal(r.status, 200, txt(r));
    assert.equal(botF.pedidos.at(-1).body.imagen.mimetype, 'image/png');
    // a un lead que nunca escribió no se le escribe en frío
    const [frio] = await enW("INSERT INTO leads (nombre, telefono, estado, fuente, assigned_to) VALUES ('Frío', '5491166660777', 'nuevo', 'web', ?)", [W.ids.v1]).then((x) => [x]);
    r = await comoW(api().post(`/api/whatsapp/leads/${frio.insertId}/send`)).send({ message: 'Hola' });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /primer mensaje lo tiene que mandar él/);
  });

  it('un vendedor responde desde el teléfono (wa-mensaje out vendedor) -> pausa; derivar -> pausa', async () => {
    let r = await wh('wa-mensaje').send({ telefono: TEL, direccion: 'out', enviado_por: 'vendedor', texto: 'Te llamo', wa_id: 'OUT-TEL-1' });
    assert.equal(r.body.pausado, true);
    assert.equal(r.body.pausa_motivo, 'vendedor');
    await comoW(api().post(`/api/whatsapp/leads/${W.leadBot}/takeover`)).send({ vendedor: false });
    r = await wh('derivar').send({ telefono: TEL, motivo: 'listo_para_comprar' });
    assert.equal(r.status, 200, txt(r));
    const c = await enW('SELECT vendor_takeover, pausa_motivo FROM wa_conversations WHERE phone = ?', [TEL]);
    assert.equal(Number(c[0].vendor_takeover), 1);
    assert.equal(c[0].pausa_motivo, 'derivado');
  });

  it('"baja": se marca, el bot no responde, no se puede reactivar ni escribirle', async () => {
    let r = await wh('wa-baja').send({ telefono: TEL });
    assert.equal(r.body.nuevo, true, txt(r));
    assert.equal(r.body.lead_id, W.leadBot);
    assert.equal((await wh('wa-baja').send({ telefono: TEL })).body.nuevo, false);
    r = await wh('wa-mensaje').send({ telefono: TEL, direccion: 'in', texto: 'hola', wa_id: 'IN-4' });
    assert.equal(r.body.baja, true);
    assert.equal((await comoW(api().post(`/api/whatsapp/leads/${W.leadBot}/takeover`)).send({ vendedor: false })).status, 409);
    assert.equal((await comoW(api().post(`/api/whatsapp/leads/${W.leadBot}/send`)).send({ message: 'hola' })).status, 409);
    const chat = await comoW(api().get(`/api/whatsapp/leads/${W.leadBot}`));
    assert.equal(chat.body.conversation.baja, true);
    const h = await enW("SELECT new_value FROM lead_history WHERE lead_id = ? AND action = 'whatsapp_baja'", [W.leadBot]);
    assert.equal(h.length, 1);
  });

  it('wa-estado: si se cae el WhatsApp, aviso al dueño (campana) y en el panel; desconectar manual no avisa', async () => {
    assert.equal((await wh('wa-estado').send({ estado: 'conectado', telefono: '5491100001111' })).status, 200);
    await new Promise((r) => setTimeout(r, 700));
    const r = await wh('wa-estado').send({ estado: 'cerrada' });
    assert.equal(r.body.avisado, true, txt(r));
    const al = await enW("SELECT message FROM alertas WHERE type = 'whatsapp_desconectado'");
    assert.ok(al.length >= 1);
    assert.match(al[0].message, /escaneando el QR/);
    const av = await comoSA(api().get('/api/superadmin/avisos?estado=nuevo'));
    assert.ok(av.body.avisos.some((a) => a.tenant_id === W.id && a.tipo === 'whatsapp_desconectado'));
    await wh('wa-estado').send({ estado: 'conectado', telefono: '5491100001111' });
    await new Promise((r2) => setTimeout(r2, 700));
    assert.equal((await wh('wa-estado').send({ estado: 'desconectado', manual: true })).body.avisado, false);
    assert.equal((await wh('wa-estado').send({ estado: 'raro' })).status, 400);
  });

  it('bot-config trae el entrenamiento y el horario; el dueño los edita', async () => {
    let r = await comoW(api().put('/api/ia/negocio')).send({ zona: 'Palermo y Belgrano', faq: '¿Piden garantía? Sí, propietaria o seguro de caución', tono: 'Cercano' });
    assert.equal(r.status, 200, txt(r));
    r = await comoW(api().put('/api/ia/horario')).send({ dias: [1, 2, 3, 4, 5], desde: '09:00', hasta: '18:00' });
    assert.equal(r.status, 200, txt(r));
    assert.equal((await comoW(api().put('/api/ia/horario')).send({ dias: [1], desde: '18:00', hasta: '09:00' })).status, 400);
    assert.equal((await comoW(api().put('/api/ia/horario')).send({ dias: [], desde: '09:00', hasta: '18:00' })).status, 400);
    await new Promise((r2) => setTimeout(r2, 700));
    const c = await api().get(`/api/t/${W.slug}/webhooks/bot-config`).set('x-api-key', W.keys['whatsapp-bot']);
    assert.equal(c.status, 200, txt(c));
    assert.equal(c.body.entrenamiento.zona, 'Palermo y Belgrano');
    assert.match(c.body.entrenamiento.productos, /Venta y alquiler/);
    assert.deepEqual(c.body.horario, { dias: [1, 2, 3, 4, 5], desde: '09:00', hasta: '18:00' });
    assert.ok(c.body.zona_horaria);
    const v = await api().put('/api/ia/negocio').set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.vendA}`).send({ zona: 'x' });
    assert.equal(v.status, 403, 'el vendedor no entrena al bot');
  });

  it('panel: desconectar el WhatsApp', async () => {
    botF.pedidos = [];
    const r = await comoSA(api().post(`/api/superadmin/tenants/${W.id}/whatsapp/desconectar`));
    assert.equal(r.status, 200, txt(r));
    assert.ok(botF.pedidos.some((p) => p.ruta === `/t/${W.slug}/desconectar`));
  });
});

describe('accesos: links, bloqueo, sesiones, cambio obligado y vinculación de WhatsApp', () => {
  const mysql = require('mysql2/promise');
  let sa;
  const comoSA = (r) => r.set('Authorization', `Bearer ${sa}`);
  const enDb = async (t, sql, p = []) => {
    const db = await mysql.createConnection({ uri: t.dbUrl });
    try { return (await db.execute(sql, p))[0]; } finally { await db.end(); }
  };
  const auditoria = async (t) => (await comoSA(api().get('/api/superadmin/auditoria').query({ tenant_id: t.id, limit: 200 }))).body.eventos;
  const enviosCasa = () => botF.pedidos.filter((p) => p.ruta === `/t/${P.slug}/enviar`);
  const leads = (token, t = A) => api().get('/api/leads').set('X-Tenant', t.slug).set('Authorization', `Bearer ${token}`);
  let U; // usuario de prueba en A: { id, email }
  const CLAVE = 'clave-provisoria-1';

  before(async () => {
    sa = (await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD })).body.token;
    // El dueño lo crea con contraseña: es provisoria (tiene que cambiarla al entrar)
    const r = await comoA(api().post('/api/users')).send({ name: 'Acceso Prueba', email: 'acceso@test.local', role: 'vendedor', reportsTo: A.ids.sup, password: CLAVE });
    assert.equal(r.status, 201, txt(r));
    U = { id: r.body.id, email: 'acceso@test.local' };
  });

  it('panel → Usuarios: rol, estado, último ingreso y teléfono, sin contraseñas', async () => {
    const r = await comoSA(api().get(`/api/superadmin/tenants/${A.id}/usuarios`));
    assert.equal(r.status, 200, txt(r));
    const owner = r.body.usuarios.find((u) => u.id === A.ids.owner);
    assert.ok(owner.ultimo_ingreso, 'el dueño ya entró');
    const u = r.body.usuarios.find((x) => x.id === U.id);
    assert.equal(u.debe_cambiar_clave, true, 'contraseña puesta por otro: provisoria');
    assert.equal(u.bloqueado, false);
    assert.equal(u.ultimo_ingreso, null);
    assert.ok(!/password|\$2[aby]\$/.test(txt(r)));
  });

  it('contraseña provisoria: entra, pero hasta cambiarla solo puede cambiarla', async () => {
    const l = await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email: U.email, password: CLAVE });
    assert.equal(l.status, 200, txt(l));
    assert.equal(l.body.debe_cambiar_clave, true);
    const r = await leads(l.body.token);
    assert.equal(r.status, 403);
    assert.equal(r.body.codigo, 'debe_cambiar_clave');
    const me = await api().get('/api/auth/me').set('X-Tenant', A.slug).set('Authorization', `Bearer ${l.body.token}`);
    assert.equal(me.status, 200, txt(me));
    assert.equal(me.body.debe_cambiar_clave ?? me.body.user?.debe_cambiar_clave, true);
    const cambiar = (body) => api().post('/api/auth/cambiar-clave').set('X-Tenant', A.slug).set('Authorization', `Bearer ${l.body.token}`).send(body);
    assert.equal((await cambiar({ actual: 'mala-mala-1', nueva: 'clave-propia-123' })).status, 400);
    assert.equal((await cambiar({ actual: CLAVE, nueva: CLAVE })).status, 400, 'tiene que ser distinta');
    const ok = await cambiar({ actual: CLAVE, nueva: 'clave-propia-123' });
    assert.equal(ok.status, 200, txt(ok));
    assert.equal((await leads(ok.body.token)).status, 200, 'con el token nuevo entra');
    const viejo = await leads(l.body.token);
    assert.equal(viejo.status, 401, 'el token anterior ya no sirve');
    assert.equal(viejo.body.codigo, 'sesion_cerrada');
    U.token = ok.body.token;
    const ev = await auditoria(A);
    assert.ok(ev.some((e) => e.accion === 'cambiar_clave_propia' && e.detalle?.usuario_id === U.id && e.detalle?.obligado === true));
  });

  it('panel: forzar cambio en el próximo ingreso (y quitarlo), auditado', async () => {
    let r = await comoSA(api().post(`/api/superadmin/tenants/${A.id}/usuarios/${U.id}/forzar-cambio`)).send({ activo: true });
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.usuario.debe_cambiar_clave, true);
    assert.equal((await leads(U.token)).body.codigo, 'debe_cambiar_clave');
    r = await comoSA(api().post(`/api/superadmin/tenants/${A.id}/usuarios/${U.id}/forzar-cambio`)).send({ activo: false });
    assert.equal(r.body.usuario.debe_cambiar_clave, false);
    assert.equal((await leads(U.token)).status, 200);
    const ev = await auditoria(A);
    const f = ev.find((e) => e.accion === 'forzar_cambio_clave');
    assert.equal(f.actor_tipo, 'superadmin');
    assert.equal(f.actor_email, E.SA_EMAIL);
    assert.equal(f.detalle.user_id, U.id);
    assert.equal(f.detalle.email, U.email);
    assert.ok(ev.some((e) => e.accion === 'quitar_cambio_clave'));
  });

  it('panel: link para elegir contraseña (un solo uso, 24 h)', async () => {
    const r = await comoSA(api().post(`/api/superadmin/tenants/${A.id}/usuarios/${U.id}/link`));
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.vence_en, '24 horas');
    assert.match(r.body.link, /\/restablecer\?token=/);
    const [pr] = await enDb(A, 'SELECT TIMESTAMPDIFF(MINUTE, NOW(), expires_at) AS min FROM password_resets WHERE user_id = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1', [U.id]);
    assert.ok(pr.min > 23 * 60 && pr.min <= 24 * 60, String(pr.min));
    const g = await api().get(`/api/auth/restablecer/${tokenDe(r.body.link)}`).set('X-Tenant', A.slug);
    assert.equal(g.status, 200, txt(g));
    assert.ok((await auditoria(A)).some((e) => e.accion === 'link_contrasena' && e.detalle?.user_id === U.id));
  });

  it('panel: el link por WhatsApp sale desde el número de Sando Call; a teléfonos de prueba se simula', async () => {
    let r = await comoSA(api().post(`/api/superadmin/tenants/${A.id}/usuarios/${U.id}/link/whatsapp`));
    assert.equal(r.status, 400, 'sin teléfono cargado');
    assert.equal((await comoSA(api().put(`/api/superadmin/tenants/${A.id}/usuarios/${U.id}/telefono`)).send({ telefono: '12' })).status, 400);
    r = await comoSA(api().put(`/api/superadmin/tenants/${A.id}/usuarios/${U.id}/telefono`)).send({ telefono: '11 6666-0002' });
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.telefono, '5491166660002');
    botF.pedidos = [];
    r = await comoSA(api().post(`/api/superadmin/tenants/${A.id}/usuarios/${U.id}/link/whatsapp`));
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.enviado, true);
    assert.equal(r.body.simulado, false);
    assert.ok(!r.body.link, 'si salió, el link no vuelve en la respuesta');
    const env = enviosCasa();
    assert.equal(env.length, 1, JSON.stringify(botF.pedidos));
    assert.equal(env[0].body.telefono, '5491166660002');
    assert.match(env[0].body.texto, /restablecer\?token=/);
    assert.match(env[0].body.texto, /24 horas/);
    // Teléfono de prueba: no sale nada
    botF.pedidos = [];
    r = await comoSA(api().post(`/api/superadmin/tenants/${A.id}/usuarios/${U.id}/link/whatsapp`)).send({ telefono: '5491100001234' });
    assert.equal(r.body.simulado, true, txt(r));
    assert.equal(enviosCasa().length, 0);
    // El link no queda en ningún chat ni en los logs
    const [m] = await enDb(P, "SELECT COUNT(*) AS n FROM wa_messages WHERE message LIKE '%restablecer%'");
    assert.equal(Number(m.n), 0);
    assert.ok(!srv.logs.join('').includes(tokenDe(env[0].body.texto.match(/https?:\/\/\S+/)[0])), 'el token no se loguea');
  });

  it('bloquear: no entra, se cortan sus sesiones y sus links; desbloquear lo deja entrar', async () => {
    const s = await conectar(U.token, A.slug);
    assert.ok(s.ok, s.error);
    let r = await comoSA(api().post(`/api/superadmin/tenants/${A.id}/usuarios/${U.id}/bloquear`)).send({ activo: true });
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.usuario.bloqueado, true);
    const t = await leads(U.token);
    assert.equal(t.status, 401);
    assert.equal(t.body.codigo, 'usuario_bloqueado');
    const l = await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email: U.email, password: 'clave-propia-123' });
    assert.equal(l.status, 403);
    assert.equal(l.body.codigo, 'usuario_bloqueado');
    const s2 = await conectar(U.token, A.slug);
    assert.ok(!s2.ok, 'el socket de un bloqueado no conecta');
    s2.s.close();
    s.s.close();
    assert.equal((await comoSA(api().post(`/api/superadmin/tenants/${A.id}/usuarios/${U.id}/link`))).status, 409, 'no se le generan links');
    // olvidé: misma respuesta y no se manda nada
    botF.pedidos = [];
    const antes = mails().length;
    const o = await api().post('/api/auth/olvide').set('X-Tenant', A.slug).send({ email: U.email });
    assert.equal(o.status, 200);
    await new Promise((ok) => setTimeout(ok, 300));
    assert.equal(mails().length, antes);
    assert.equal(enviosCasa().length, 0);
    r = await comoSA(api().post(`/api/superadmin/tenants/${A.id}/usuarios/${U.id}/bloquear`)).send({ activo: false });
    assert.equal(r.body.usuario.bloqueado, false);
    const l2 = await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email: U.email, password: 'clave-propia-123' });
    assert.equal(l2.status, 200, txt(l2));
    U.token = l2.body.token;
    const ev = await auditoria(A);
    assert.ok(ev.some((e) => e.accion === 'bloquear_usuario' && e.detalle?.user_id === U.id));
    assert.ok(ev.some((e) => e.accion === 'desbloquear_usuario' && e.detalle?.user_id === U.id));
  });

  it('cerrar todas sus sesiones: los tokens anteriores dejan de valer y puede volver a entrar en el acto', async () => {
    const otra = (await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email: U.email, password: 'clave-propia-123' })).body.token;
    const r = await comoSA(api().post(`/api/superadmin/tenants/${A.id}/usuarios/${U.id}/cerrar-sesiones`));
    assert.equal(r.status, 200, txt(r));
    for (const tk of [U.token, otra]) {
      const x = await leads(tk);
      assert.equal(x.status, 401);
      assert.equal(x.body.codigo, 'sesion_cerrada');
    }
    const l = await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email: U.email, password: 'clave-propia-123' });
    assert.equal(l.status, 200);
    assert.equal((await leads(l.body.token)).status, 200, 'el ingreso nuevo vale');
    U.token = l.body.token;
    assert.ok((await auditoria(A)).some((e) => e.accion === 'cerrar_sesiones' && e.detalle?.user_id === U.id));
  });

  it('"olvidé mi contraseña": el link va por WhatsApp al teléfono del usuario, sin revelar si existe', async () => {
    botF.pedidos = [];
    const r1 = await api().post('/api/auth/olvide').set('X-Tenant', A.slug).send({ email: 'nadie@test.local' });
    const r2 = await api().post('/api/auth/olvide').set('X-Tenant', A.slug).send({ email: U.email });
    assert.deepEqual(r1.body, r2.body);
    await new Promise((ok) => setTimeout(ok, 500));
    const env = enviosCasa();
    assert.equal(env.length, 1, JSON.stringify(botF.pedidos));
    assert.equal(env[0].body.telefono, '5491166660002');
    assert.match(env[0].body.texto, /restablecer\?token=/);
    const tk = tokenDe(env[0].body.texto.match(/https?:\/\/\S+/)[0]);
    const ok = await api().post('/api/auth/restablecer').set('X-Tenant', A.slug).send({ token: tk, password: 'clave-por-whatsapp' });
    assert.equal(ok.status, 200, txt(ok));
    assert.equal((await leads(U.token)).status, 401, 'cambiar la clave cierra las sesiones abiertas');
    const l = await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email: U.email, password: 'clave-por-whatsapp' });
    assert.equal(l.status, 200);
    U.token = l.body.token;
    const ev = await auditoria(A);
    assert.ok(ev.some((e) => e.accion === 'olvide_clave' && e.detalle?.usuario_id === U.id && e.detalle?.whatsapp === 'enviado'));
    assert.ok(ev.some((e) => e.accion === 'restablecer_clave' && e.detalle?.usuario_id === U.id));
  });

  it('el dueño hace lo mismo desde su CRM; un vendedor no; nadie se bloquea a sí mismo', async () => {
    let r = await comoA(api().get('/api/users'));
    const u = r.body.find((x) => x.id === U.id);
    assert.equal(u.telefono, '5491166660002');
    assert.ok('ultimo_ingreso' in u && 'bloqueado' in u);
    const v = await api().get('/api/users').set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.vendA}`);
    assert.ok(!('bloqueado' in v.body[0]), 'el vendedor no ve el estado de acceso');
    r = await comoA(api().post(`/api/users/${U.id}/link`));
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.vence_en, '24 horas');
    botF.pedidos = [];
    r = await comoA(api().post(`/api/users/${U.id}/link/whatsapp`));
    assert.equal(r.body.enviado, true, txt(r));
    assert.equal(enviosCasa().length, 1);
    r = await comoA(api().post(`/api/users/${U.id}/bloquear`)).send({ activo: true });
    assert.equal(r.status, 200, txt(r));
    assert.equal((await leads(U.token)).status, 401);
    r = await comoA(api().post(`/api/users/${U.id}/bloquear`)).send({ activo: false });
    assert.equal(r.body.usuario.bloqueado, false);
    assert.equal((await comoA(api().post(`/api/users/${U.id}/forzar-cambio`)).send({ activo: true })).body.usuario.debe_cambiar_clave, true);
    assert.equal((await comoA(api().post(`/api/users/${U.id}/forzar-cambio`)).send({ activo: false })).body.usuario.debe_cambiar_clave, false);
    assert.equal((await comoA(api().post(`/api/users/${U.id}/cerrar-sesiones`))).status, 200);
    assert.equal((await comoA(api().post(`/api/users/${A.ids.owner}/bloquear`)).send({ activo: true })).status, 400, 'a sí mismo no');
    const comoVend = (x) => x.set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.vendA}`);
    assert.equal((await comoVend(api().post(`/api/users/${U.id}/bloquear`)).send({ activo: true })).status, 403);
    assert.equal((await comoVend(api().post(`/api/users/${U.id}/link`))).status, 403);
    // cada uno carga su propio teléfono
    assert.equal((await comoVend(api().put(`/api/users/${A.ids.v1}/telefono`)).send({ telefono: '1166660003' })).status, 200);
    const ev = await auditoria(A);
    const b = ev.find((e) => e.accion === 'bloquear_usuario' && e.actor_tipo === 'usuario');
    assert.equal(b.actor_email, 'owner@test.local');
    assert.equal(b.detalle.usuario_id, U.id);
  });

  it('superadmin: cambia su contraseña desde el panel (sin script); las otras sesiones se cierran', async () => {
    const cambiar = (tk, body) => api().post('/api/superadmin/me/clave').set('Authorization', `Bearer ${tk}`).send(body);
    assert.equal((await cambiar(sa, { actual: 'mala-mala-mala', nueva: 'una-nueva-clave-larga' })).status, 400);
    assert.equal((await cambiar(sa, { actual: E.SA_PASSWORD, nueva: 'corta' })).status, 400);
    const r = await cambiar(sa, { actual: E.SA_PASSWORD, nueva: 'una-nueva-clave-larga' });
    assert.equal(r.status, 200, txt(r));
    assert.equal((await api().get('/api/superadmin/me').set('Authorization', `Bearer ${sa}`)).status, 401, 'el token anterior no sirve');
    assert.equal((await api().get('/api/superadmin/me').set('Authorization', `Bearer ${r.body.token}`)).status, 200);
    assert.equal((await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD })).status, 401);
    const l = await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: 'una-nueva-clave-larga' });
    assert.equal(l.status, 200);
    assert.equal((await api().get('/api/superadmin/me').set('Authorization', `Bearer ${l.body.token}`)).status, 200, 'el ingreso nuevo vale en el acto');
    // la dejo como estaba (la usan otros tests)
    const back = await cambiar(l.body.token, { actual: 'una-nueva-clave-larga', nueva: E.SA_PASSWORD });
    assert.equal(back.status, 200, txt(back));
    sa = back.body.token;
    const ev = (await comoSA(api().get('/api/superadmin/auditoria').query({ limit: 50 }))).body.eventos;
    assert.ok(ev.some((e) => e.accion === 'cambiar_clave_superadmin' && e.actor_email === E.SA_EMAIL));
    assert.ok(!JSON.stringify(ev).includes('una-nueva-clave-larga'), 'la clave no queda en la auditoría');
  });

  describe('vinculación de WhatsApp (sin contraseña: por rol o con link de 1 h)', () => {
    let W2;
    let tokW2;
    const comoW2 = (r) => r.set('X-Tenant', W2.slug).set('Authorization', `Bearer ${tokW2}`);
    const estadoOriginal = { ...botF.estado };
    before(async () => {
      W2 = await E.crearTenant('w2', { rubro: 'inmobiliaria' });
      await require('../tenancy/provision').actualizarTenant(W2.id, { config: { wa_bot_url: null } });
      await new Promise((r) => setTimeout(r, 700));
      tokW2 = (await login(W2)).token;
      botF.estado = { registrado: true, estado: 'esperando_qr', telefono: null, qr: 'data:image/png;base64,QRPRUEBA' };
    });
    after(() => { botF.estado = estadoOriginal; });

    it('el dueño ve y conecta su WhatsApp desde el CRM; un vendedor no', async () => {
      let r = await comoW2(api().get('/api/whatsapp-conexion'));
      assert.equal(r.status, 200, txt(r));
      assert.equal(r.body.disponible, true);
      assert.equal(r.body.estado, 'esperando_qr');
      const vend = (await login(W2, 'vend1@test.local')).token;
      assert.equal((await api().get('/api/whatsapp-conexion').set('X-Tenant', W2.slug).set('Authorization', `Bearer ${vend}`)).status, 403);
      botF.pedidos = [];
      r = await comoW2(api().post('/api/whatsapp-conexion/conectar'));
      assert.equal(r.status, 200, txt(r));
      assert.match(r.body.qr, /^data:image\/png/);
      assert.ok(botF.pedidos.some((p) => p.ruta === `/t/${W2.slug}/conectar` && p.body.crm_key), 'genera la key y pide el QR');
      assert.equal((await comoW2(api().post('/api/whatsapp-conexion/desconectar')).send({})).status, 400, 'pide confirmación');
      // en una cuenta con bot propio no aplica
      const a = await comoA(api().get('/api/whatsapp-conexion'));
      assert.equal(a.body.disponible, false);
    });

    it('link de vinculación: el cliente escanea el QR, sirve una vez y vence en 1 h', async () => {
      botF.pedidos = [];
      let r = await comoSA(api().post(`/api/superadmin/tenants/${W2.id}/whatsapp/vinculo`)).send({ telefono: '11 6666-0004' });
      assert.equal(r.status, 200, txt(r));
      assert.equal(r.body.vence_en, '1 hora');
      assert.match(r.body.link, /\/vincular\?token=/);
      assert.equal(r.body.envio.enviado, true, txt(r));
      const env = enviosCasa();
      assert.equal(env[0].body.telefono, '5491166660004');
      assert.ok(env[0].body.texto.includes(r.body.link));
      const tk = tokenDe(r.body.link);
      const pub = (ruta = '', metodo = 'get', t = W2) => api()[metodo](`/api/vincular/${tk}${ruta}`).set('X-Tenant', t.slug);
      assert.notEqual((await pub('', 'get', A)).status, 200, 'el link no sirve en otra cuenta');
      r = await pub();
      assert.equal(r.status, 200, txt(r));
      assert.equal(r.body.estado, 'esperando_qr');
      assert.ok(!/crm_key|token|slug/i.test(Object.keys(r.body).join(',')), txt(r));
      botF.pedidos = [];
      r = await pub('/conectar', 'post');
      assert.equal(r.status, 200, txt(r));
      assert.match(r.body.qr, /^data:image\/png/);
      assert.ok(botF.pedidos.some((p) => p.ruta === `/t/${W2.slug}/conectar`));
      // escaneó: queda conectado y el link se usa
      botF.estado = { registrado: true, estado: 'conectado', telefono: '5491166660005', qr: null };
      r = await pub();
      assert.equal(r.body.estado, 'conectado');
      assert.equal(r.body.usado, true);
      assert.equal((await pub()).status, 410, 'un solo uso');
      // con el número conectado, pedir el QR no corta nada
      botF.pedidos = [];
      const c = await comoW2(api().post('/api/whatsapp-conexion/conectar'));
      assert.equal(c.body.ya_conectado, true, txt(c));
      assert.ok(!botF.pedidos.some((p) => p.ruta.endsWith('/conectar')));
      // vencido
      const l2 = (await comoW2(api().post('/api/whatsapp-conexion/vinculo'))).body;
      await enDb(W2, 'UPDATE wa_vinculos SET expires_at = NOW() - INTERVAL 1 MINUTE WHERE used_at IS NULL');
      assert.equal((await api().get(`/api/vincular/${tokenDe(l2.link)}`).set('X-Tenant', W2.slug)).status, 410);
      // uno nuevo invalida el anterior
      const l3 = (await comoW2(api().post('/api/whatsapp-conexion/vinculo'))).body;
      const l4 = (await comoW2(api().post('/api/whatsapp-conexion/vinculo'))).body;
      assert.equal((await api().get(`/api/vincular/${tokenDe(l3.link)}`).set('X-Tenant', W2.slug)).status, 410);
      assert.equal((await api().get(`/api/vincular/${tokenDe(l4.link)}`).set('X-Tenant', W2.slug)).status, 200);
      const [{ n }] = await enDb(W2, 'SELECT COUNT(*) AS n FROM wa_vinculos WHERE token_hash = ?', [tokenDe(l4.link)]);
      assert.equal(Number(n), 0, 'solo se guarda el hash');
      const ev = await auditoria(W2);
      assert.ok(ev.some((e) => e.accion === 'link_vinculo_whatsapp' && e.actor_tipo === 'superadmin'));
      assert.ok(ev.some((e) => e.accion === 'link_vinculo_whatsapp' && e.actor_tipo === 'usuario'));
    });

    it('si se cae el WhatsApp de una cuenta: aviso en el panel, al dueño en su CRM y WhatsApp al número de aviso', async () => {
      const wh = (body) => api().post(`/api/t/${W2.slug}/webhooks/wa-estado`).set('x-api-key', W2.keysBot).send(body);
      const sec = await comoSA(api().get(`/api/superadmin/tenants/${W2.id}/secretos/lead_api_keys`));
      W2.keysBot = sec.body.valor['whatsapp-bot'];
      assert.equal((await wh({ estado: 'conectado', telefono: '5491166660005' })).status, 200);
      await new Promise((r) => setTimeout(r, 700));
      botF.pedidos = [];
      const r = await wh({ estado: 'desconectado' });
      assert.equal(r.body.avisado, true, txt(r));
      const av = botF.pedidos.find((p) => p.ruta === `/t/${P.slug}/avisar`);
      assert.ok(av, JSON.stringify(botF.pedidos));
      assert.match(av.body.texto, new RegExp(W2.slug));
      const al = await enDb(W2, "SELECT COUNT(*) AS n FROM alertas WHERE type = 'whatsapp_desconectado'");
      assert.ok(Number(al[0].n) >= 1, 'aviso al dueño en su CRM');
      const avisos = await comoSA(api().get('/api/superadmin/avisos?estado=nuevo'));
      assert.ok(avisos.body.avisos.some((a) => a.tenant_id === W2.id && a.tipo === 'whatsapp_desconectado'), 'aviso en el panel');
      // si titila, no se repite el WhatsApp
      await wh({ estado: 'conectado', telefono: '5491166660005' });
      await new Promise((r2) => setTimeout(r2, 700));
      botF.pedidos = [];
      await wh({ estado: 'desconectado' });
      assert.ok(!botF.pedidos.some((p) => p.ruta.endsWith('/avisar')));
    });
  });
});

describe('capa de tenancy (sin HTTP)', () => {
  it('el bot global (WA_BOT_URL) solo lo usan los tenants viejos, nunca uno con rubro', () => {
    const { puedeUsarBotGlobal } = require('../tenancy/settings');
    const antes = process.env.WA_BOT_FALLBACK_TENANTS;
    delete process.env.WA_BOT_FALLBACK_TENANTS;
    assert.equal(puedeUsarBotGlobal({ slug: 'demo', config: {} }), true);
    assert.equal(puedeUsarBotGlobal({ slug: 'nuevo', config: { rubro: 'inmobiliaria' } }), false);
    process.env.WA_BOT_FALLBACK_TENANTS = 'demo';
    assert.equal(puedeUsarBotGlobal({ slug: 'fiat', config: {} }), false);
    assert.equal(puedeUsarBotGlobal({ slug: 'demo', config: { rubro: 'concesionaria' } }), true);
    if (antes === undefined) delete process.env.WA_BOT_FALLBACK_TENANTS; else process.env.WA_BOT_FALLBACK_TENANTS = antes;
  });
  it('db sin tenant en el contexto tira NO_TENANT (nunca usa un pool por defecto)', async () => {
    const db = require('../db');
    await assert.rejects(() => db.query('SELECT 1'), (e) => e.code === 'NO_TENANT');
  });
  it('emitTenant sin tenant descarta el evento', () => {
    const { emitTenant } = require('../tenancy/realtime');
    const errorOriginal = console.error;
    console.error = () => {};
    try {
      assert.equal(emitTenant('x', {}), false);
    } finally {
      console.error = errorOriginal;
    }
  });
  it('el server no registró consultas ni eventos sin tenant', () => {
    assert.ok(!/sin tenant en el contexto/.test(srv.logs.join('')), srv.logs.join('').match(/.*sin tenant en el contexto.*/g)?.slice(0, 3).join('\n'));
  });
});
