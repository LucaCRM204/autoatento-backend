/**
 * Reparto que usan los CRMs que pasan a Alluma CRM:
 *   - pausar los leads de un vendedor (users.pausado_reparto): no recibe nada del reparto automático
 *   - marcas por vendedor (vendedor_marcas): solo recibe esas marcas; si nadie recibe, sin filtro
 *   - entradas de leads configurables: clave propia, destino usuario / equipo / lista / reparto,
 *     respaldo, assigned_to del bot, deduplicado, actualizar, log
 *   - permisos por la API (reparto.editar, configuracion.editar) y aislamiento entre CRMs
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

let srv;
let E;
const api = () => request(srv.base);

describe('reparto por vendedor y entradas de leads', () => {
  let A; let B;
  const tok = {};
  const como = (t, quien) => (m, ruta) => api()[m](ruta).set('X-Tenant', t.slug).set('Authorization', `Bearer ${tok[`${t.slug}:${quien}`]}`);
  const login = async (t, email) => {
    const r = await api().post('/api/auth/login').set('X-Tenant', t.slug).send({ email, password: E.PASSWORD });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.token;
  };
  let ow; let sup; let v1; let owB;
  let v3;
  const entrar = (t, slug, clave, body, header = 'x-sheet-key') => {
    const r = api().post(`/api/t/${t.slug}/webhooks/${slug}`);
    if (clave) r.set(header, clave);
    return r.send(body);
  };
  const asignado = async (t, id) => (await E.enBase(t, 'SELECT assigned_to, marca, fuente FROM leads WHERE id = ?', [id]))[0];
  let tel = 1166660000;
  const otroTel = () => String(++tel);

  before(async () => {
    E = require('../testing/entorno');
    await E.preparar();
    A = await E.crearTenant('rpa', { config: { marcas: ['fiat', 'vw', 'peugeot'], marcas_categorias: { chinos: ['chery', 'baic'] } } });
    B = await E.crearTenant('rpb');
    const bcrypt = require('bcrypt');
    const hash = await bcrypt.hash(E.PASSWORD, 8);
    // Tercer vendedor colgando del supervisor
    await E.enBase(A, "INSERT INTO users (name, email, password, role, role_id, reportsTo) VALUES ('Vend3', 'vend3@test.local', ?, 'vendedor', 5, ?)", [hash, A.ids.sup]);
    v3 = (await E.enBase(A, "SELECT id FROM users WHERE email = 'vend3@test.local'"))[0].id;
    const { levantarServer } = require('../scripts/lib/test-server');
    srv = await levantarServer({ TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '500', AGENT_DISABLED: '1', RESEND_API_KEY: '' });
    tok[`${A.slug}:ow`] = await login(A, 'owner@test.local');
    tok[`${A.slug}:sup`] = await login(A, 'super@test.local');
    tok[`${A.slug}:v1`] = await login(A, 'vend1@test.local');
    tok[`${B.slug}:ow`] = await login(B, 'owner@test.local');
    ow = como(A, 'ow'); sup = como(A, 'sup'); v1 = como(A, 'v1'); owB = como(B, 'ow');
  });

  after(async () => {
    if (srv) await srv.stop();
    if (E) await E.limpiar();
  });

  it('lista de vendedores por alcance; el vendedor no edita (403 por la API)', async () => {
    const r = await ow('get', '/api/reparto/vendedores');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const ids = r.body.vendedores.map((v) => v.id);
    for (const id of [A.ids.v1, A.ids.v2, v3]) assert.ok(ids.includes(id));
    assert.ok(!ids.includes(A.ids.sup), 'el supervisor no recibe leads');
    assert.deepEqual(r.body.marcas.map((m) => m.id).sort(), ['chinos', 'fiat', 'peugeot', 'vw']);
    assert.equal((await v1('put', `/api/reparto/vendedores/${A.ids.v2}/pausa`).send({ pausado: true })).status, 403);
    // Aislamiento: el dueño de B pausa a SU vendedor (mismo id en otra base); en A no cambia nada
    assert.equal((await owB('put', `/api/reparto/vendedores/${B.ids.v2}/pausa`).send({ pausado: true })).status, 200);
    assert.equal(Number((await E.enBase(A, 'SELECT pausado_reparto AS p FROM users WHERE id = ?', [A.ids.v2]))[0].p), 0);
    assert.equal(Number((await E.enBase(B, 'SELECT pausado_reparto AS p FROM users WHERE id = ?', [B.ids.v2]))[0].p), 1);
    assert.equal((await owB('put', `/api/reparto/vendedores/${B.ids.sup}/pausa`).send({ pausado: true })).status, 404, 'solo vendedores que reciben');
  });

  it('pausar leads: el vendedor pausado no recibe del reparto automático', async () => {
    assert.equal((await sup('put', `/api/reparto/vendedores/${A.ids.v1}/pausa`).send({ pausado: true })).status, 200);
    assert.equal((await sup('put', `/api/reparto/vendedores/${A.ids.v2}/pausa`).send({ pausado: true })).status, 200);
    for (let i = 0; i < 4; i++) {
      const r = await api().post(`/api/t/${A.slug}/webhooks/sheets`).set('x-api-key', A.keys['sheet-emanuel']).send({ nombre: `Pausa ${i}`, telefono: otroTel() });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.assignedTo, v3, 'solo recibe el que no está pausado');
    }
    const lista = await ow('get', '/api/reparto/vendedores');
    assert.equal(lista.body.vendedores.find((v) => v.id === A.ids.v1).pausado, true);
    await sup('put', `/api/reparto/vendedores/${A.ids.v1}/pausa`).send({ pausado: false });
    await sup('put', `/api/reparto/vendedores/${A.ids.v2}/pausa`).send({ pausado: false });
    const aud = await ow('get', '/api/auditoria');
    assert.equal(aud.body.eventos.filter((e) => /leads_vendedor$/.test(e.accion)).length, 4, 'queda en Auditoría');
  });

  it('marcas por vendedor: solo recibe esas marcas; si nadie recibe la marca, se reparte igual', async () => {
    assert.equal((await ow('put', '/api/reparto/vendedores/marcas').send({ cambios: [{ id: A.ids.v1, marcas: ['toyota'] }] })).status, 400, 'marca que la cuenta no tiene');
    const g = await ow('put', '/api/reparto/vendedores/marcas').send({ cambios: [
      { id: A.ids.v1, marcas: ['vw'] }, { id: A.ids.v2, marcas: ['fiat', 'chinos'] }, { id: v3, marcas: ['fiat'] }] });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    for (let i = 0; i < 3; i++) {
      const r = await api().post(`/api/t/${A.slug}/webhooks/sheets`).set('x-api-key', A.keys['sheet-emanuel']).send({ nombre: `VW ${i}`, telefono: otroTel(), marca: 'vw' });
      assert.equal(r.body.assignedTo, A.ids.v1, 'VW solo a vend1');
    }
    const ch = await api().post(`/api/t/${A.slug}/webhooks/sheets`).set('x-api-key', A.keys['sheet-emanuel']).send({ nombre: 'Chery', telefono: otroTel(), marca: 'Chery' });
    assert.equal(ch.body.assignedTo, A.ids.v2, 'Chery cae en la categoría chinos');
    const pg = await api().post(`/api/t/${A.slug}/webhooks/sheets`).set('x-api-key', A.keys['sheet-emanuel']).send({ nombre: 'Peugeot', telefono: otroTel(), marca: 'peugeot' });
    assert.ok([A.ids.v1, A.ids.v2, v3].includes(pg.body.assignedTo), 'nadie recibe peugeot: se reparte sin filtro');
    // Volver a "todas"
    assert.equal((await ow('put', `/api/reparto/vendedores/${v3}/marcas`).send({ marcas: null })).status, 200);
    const l = await ow('get', '/api/reparto/vendedores');
    assert.equal(l.body.vendedores.find((v) => v.id === v3).marcas, null);
    assert.deepEqual(l.body.vendedores.find((v) => v.id === A.ids.v1).marcas, ['vw']);
  });

  const claves = {};
  it('entradas: solo configuracion.editar las crea; la clave se muestra una sola vez', async () => {
    assert.equal((await sup('post', '/api/entradas').send({ slug: 'sheets-x', nombre: 'X', fuente: 'Emanuel' })).status, 403);
    assert.equal((await ow('post', '/api/entradas').send({ slug: 'sheets', nombre: 'X', fuente: 'Emanuel' })).status, 400, 'slug reservado');
    assert.equal((await ow('post', '/api/entradas').send({ slug: 'eq', nombre: 'X', fuente: 'Emanuel', destino_tipo: 'equipo' })).status, 400, 'equipo sin líder');
    const mk = async (b) => {
      const r = await ow('post', '/api/entradas').send(b);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      claves[b.slug] = r.body.clave;
      return r.body.entrada;
    };
    await mk({ slug: 'sheets-ponce', nombre: 'Sheets Ponce', fuente: 'Emanuel', marca: 'fiat', destino_tipo: 'usuario', destino_usuario_id: A.ids.v2 });
    await mk({ slug: 'sheets-equipo', nombre: 'Sheets equipo', fuente: 'Fast Leads', destino_tipo: 'equipo', destino_usuario_id: A.ids.sup, dedupe_dias: 30 });
    await mk({ slug: 'planes-oficiales', nombre: 'Planes', fuente: 'Planes Oficiales', marca: 'fiat', destino_tipo: 'lista',
      destino_lista: [{ user_id: A.ids.v2, peso: 800 }, { user_id: v3, peso: 200 }] });
    await mk({ slug: 'bot-alessio', nombre: 'Bot', fuente: 'Alessio', destino_tipo: 'reparto', permite_asignado: true });
    const l = await ow('get', '/api/entradas');
    assert.equal(l.body.entradas.length, 4);
    assert.ok(l.body.entradas.every((e) => e.conClave && !('clave_hash' in e)));
    assert.equal(l.body.entradas.find((e) => e.slug === 'sheets-ponce').path, `/api/t/${A.slug}/webhooks/sheets-ponce`);
    assert.equal((await owB('get', '/api/entradas')).body.entradas.length, 0, 'otro CRM no las ve');
  });

  it('entrada a usuario fijo: sin clave 401, otro CRM 404; pausado -> a su equipo', async () => {
    assert.equal((await entrar(A, 'sheets-ponce', null, { nombre: 'A', telefono: otroTel() })).status, 401);
    assert.equal((await entrar(A, 'sheets-ponce', 'mala', { nombre: 'A', telefono: otroTel() })).status, 401);
    assert.equal((await entrar(B, 'sheets-ponce', claves['sheets-ponce'], { nombre: 'A', telefono: otroTel() })).status, 404);
    assert.equal((await entrar(A, 'sheets-ponce', claves['sheets-ponce'], { nombre: 'A' })).status, 400);
    const r = await entrar(A, 'sheets-ponce', claves['sheets-ponce'], { nombre: 'Ponce 1', telefono: otroTel(), localidad: 'Pergamino', modelo: 'Cronos' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.assignedTo, A.ids.v2);
    const l = await asignado(A, r.body.leadId);
    assert.equal(l.fuente, 'Emanuel');
    assert.equal(l.marca, 'fiat');
    const [n] = await E.enBase(A, 'SELECT notas FROM leads WHERE id = ?', [r.body.leadId]);
    assert.match(n.notas, /Localidad: Pergamino/);
    await sup('put', `/api/reparto/vendedores/${A.ids.v2}/pausa`).send({ pausado: true });
    const p = await entrar(A, 'sheets-ponce', claves['sheets-ponce'], { nombre: 'Ponce 2', telefono: otroTel() }, 'x-api-key');
    assert.ok([A.ids.v1, v3].includes(p.body.assignedTo), 'pausado: va a su equipo');
    await sup('put', `/api/reparto/vendedores/${A.ids.v2}/pausa`).send({ pausado: false });
  });

  it('entrada a equipo con marca y deduplicado por 30 días', async () => {
    const t = otroTel();
    const r = await entrar(A, 'sheets-equipo', claves['sheets-equipo'], { nombre: 'Eq 1', telefono: t, modelo: 'Amarok V6' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.marca, 'vw', 'marca detectada por el modelo');
    const aj = await entrar(A, 'sheets-equipo', claves['sheets-equipo'], { nombre: 'Ajena', telefono: otroTel(), modelo: 'Renault Kwid' });
    assert.equal(aj.body.marca, 'renault', 'marca que la cuenta no trabaja: queda la real, no la default');
    assert.notEqual(r.body.assignedTo, A.ids.v2, 'vend2 no recibe VW (vend1 sí, vend3 recibe todas)');
    const d = await entrar(A, 'sheets-equipo', claves['sheets-equipo'], { nombre: 'Eq 1 bis', telefono: `+54 9 ${t}` });
    assert.equal(d.body.duplicado, true);
    assert.equal(d.body.leadId, r.body.leadId);
  });

  it('entrada con lista de pesos 800/200', async () => {
    const cuenta = new Map();
    for (let i = 0; i < 10; i++) {
      const r = await entrar(A, 'planes-oficiales', claves['planes-oficiales'], { nombre: `Plan ${i}`, telefono: otroTel() });
      assert.equal(r.status, 200);
      cuenta.set(r.body.assignedTo, (cuenta.get(r.body.assignedTo) || 0) + 1);
    }
    assert.equal(cuenta.get(A.ids.v2), 8);
    assert.equal(cuenta.get(v3), 2);
  });

  it('lista con un líder: el lead se reparte en su equipo; el bot manda equipo y fuente', async () => {
    const r = await ow('post', '/api/entradas').send({ slug: 'pool', nombre: 'Pool', fuente: 'Mastropasqua', destino_tipo: 'lista', destino_lista: [{ user_id: A.ids.sup, peso: 9 }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const e = await entrar(A, 'pool', r.body.clave, { nombre: 'Pool 1', telefono: otroTel(), marca: 'vw' });
    assert.ok([A.ids.v1, v3].includes(e.body.assignedTo), 'baja al equipo del supervisor y respeta la marca');
    const b = await ow('post', '/api/entradas').send({ slug: 'zapier-bot', nombre: 'Bot IA', fuente: 'community', permite_asignado: true });
    const z = await entrar(A, 'zapier-bot', b.body.clave, { nombre: 'Bot 2', telefono: otroTel(), supervisor_id: A.ids.sup, fuente: 'Instagram', marca: 'chery' }, 'x-zapier-key');
    assert.ok([A.ids.v2, v3].includes(z.body.assignedTo), 'supervisor_id = equipo; chery -> chinos: vend2 o vend3 (todas), nunca vend1');
    assert.equal(z.body.fuente, 'Instagram');
    const n = await entrar(A, 'zapier-bot/notificacion', b.body.clave, { leadId: z.body.leadId, phone: '1', message: 'hola' });
    assert.equal(n.status, 200);
    assert.equal(Number((await E.enBase(A, 'SELECT wa_unread FROM leads WHERE id = ?', [z.body.leadId]))[0].wa_unread), 1);
  });

  it('entrada de bot: acepta assigned_to; actualizar el lead; log de envíos', async () => {
    const r = await entrar(A, 'bot-alessio', claves['bot-alessio'], { nombre: 'Bot 1', telefono: otroTel(), assigned_to: v3 }, 'x-bot-key');
    assert.equal(r.body.assignedTo, v3);
    const u = await entrar(A, 'bot-alessio/actualizar', claves['bot-alessio'], { leadId: r.body.leadId, modelo: 'Pulse', notas: 'Quiere financiar' }, 'x-zapier-key');
    assert.equal(u.status, 200, JSON.stringify(u.body));
    const [l] = await E.enBase(A, 'SELECT modelo, notas FROM leads WHERE id = ?', [r.body.leadId]);
    assert.equal(l.modelo, 'Pulse');
    assert.match(l.notas, /Quiere financiar/);
    const ent = (await ow('get', '/api/entradas')).body.entradas.find((e) => e.slug === 'bot-alessio');
    const log = await ow('get', `/api/entradas/${ent.id}/log`);
    assert.deepEqual(log.body.envios.map((e) => e.resultado), ['actualizado', 'creado']);
    // Nueva clave: la vieja deja de andar
    const nc = await ow('post', `/api/entradas/${ent.id}/clave`);
    assert.equal((await entrar(A, 'bot-alessio', claves['bot-alessio'], { nombre: 'x', telefono: otroTel() })).status, 401);
    assert.equal((await entrar(A, 'bot-alessio', nc.body.clave, { nombre: 'x', telefono: otroTel() })).status, 200);
    // Con envíos: borrar = desactivar
    const del = await ow('delete', `/api/entradas/${ent.id}`);
    assert.equal(del.body.desactivada, true);
    assert.equal((await entrar(A, 'bot-alessio', nc.body.clave, { nombre: 'x', telefono: otroTel() })).status, 404);
  });
});
