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

let srv;
const BASE = 'pymeatenta.test'; // BASE_DOMAIN del server de prueba
let A; // tenant con todos los módulos
let B; // tenant con el módulo metas apagado
const tok = {}; // tokens: tok.A, tok.B, tok.vendA, ...

const api = () => request(srv.base);
const comoA = (r) => r.set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok.A}`);
const comoB = (r) => r.set('X-Tenant', B.slug).set('Authorization', `Bearer ${tok.B}`);
const como = (t) => (t === A ? comoA : comoB);
const otro = (t) => (t === A ? B : A);
const txt = (res) => JSON.stringify(res.body);

async function login(t, email = 'owner@test.local') {
  const r = await api().post('/api/auth/login').set('X-Tenant', t.slug).send({ email, password: E.PASSWORD });
  assert.equal(r.status, 200, `login ${email} en ${t.slug}: ${txt(r)}`);
  return r.body;
}

function conectar(token, slug) {
  return new Promise((resolve) => {
    const s = ioClient(srv.base, { auth: { token, tenant: slug }, transports: ['websocket'], reconnection: false, timeout: 5000 });
    const st = { s, ok: false, eventos: [], desconectado: false };
    s.onAny((ev, data) => st.eventos.push({ ev, data }));
    s.on('disconnect', () => { st.desconectado = true; });
    s.on('connect', () => { st.ok = true; resolve(st); });
    s.on('connect_error', (e) => { st.error = e.message; resolve(st); });
  });
}

before(async () => {
  await E.preparar();
  A = await E.crearTenant('a');
  B = await E.crearTenant('b', { modulos: { metas: false }, tz: 'America/Montevideo', rubro: 'inmobiliaria' });
  await E.crearSuperadmin();
  srv = await levantarServer({
    TENANTS_SOLO_PREFIJO: E.PREFIJO, // los loops solo procesan los tenants de esta corrida
    ACCEPTANCE_CHECK_MS: '2000',
    SUSPENSION_WATCH_MS: '1500',
    TENANT_CACHE_TTL_MS: '500',
    AGENT_DISABLED: '0',
    BASE_DOMAIN: BASE,
  });
  tok.A = (await login(A)).token;
  tok.B = (await login(B)).token;
  const vA = await login(A, 'vend1@test.local');
  tok.vendA = vA.token;
  tok.vendB = (await login(B, 'vend1@test.local')).token;
});

after(async () => {
  if (srv) await srv.stop();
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

  describe('suspensión', () => {
    after(async () => {
      await api().post(`/api/superadmin/tenants/${B.id}/reactivar`).set('Authorization', `Bearer ${saToken}`);
    });
    it('suspender B: HTTP 402, sockets de B cortados y A sigue andando', async () => {
      const sB = await conectar(tok.B, B.slug);
      assert.ok(sB.ok, sB.error);
      const r = await api().post(`/api/superadmin/tenants/${B.id}/suspender`).set('Authorization', `Bearer ${saToken}`).send({ motivo: 'test' });
      assert.equal(r.status, 200, txt(r));
      assert.ok(r.body.sockets_cortados >= 1);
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

describe('capa de tenancy (sin HTTP)', () => {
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
