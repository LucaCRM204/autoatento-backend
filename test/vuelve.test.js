/** Regla de 30 días (config.vuelve_dias): quien vuelve a escribir sigue con su mismo vendedor. */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

describe('quien vuelve sigue con su vendedor', () => {
  let srv; let E; let A; let B; let v3; let clave; let claveB;
  const api = () => request(srv.base);
  let tel = 1177770000;
  const otroTel = () => String(++tel);
  const q = (sql, p) => E.enBase(A, sql, p);
  const entrar = (body, t = A, k = clave) => api().post(`/api/t/${t.slug}/webhooks/zapier`).set('x-api-key', k).send(body);
  const aviso = (body) => api().post(`/api/t/${A.slug}/webhooks/zapier/notificacion`).set('x-api-key', clave).send(body);
  const alertas = async (lead, user) => (await q('SELECT message m FROM alertas WHERE lead_id = ? AND user_id = ?', [lead, user])).map((x) => x.m);
  const lead = async (id) => (await q('SELECT * FROM leads WHERE id = ?', [id]))[0];

  before(async () => {
    E = require('../testing/entorno');
    await E.preparar();
    A = await E.crearTenant('vua', { config: { vuelve_dias: 30 } });
    B = await E.crearTenant('vub');
    const hash = await require('bcrypt').hash(E.PASSWORD, 8);
    await q("INSERT INTO users (name, email, password, role, role_id, reportsTo) VALUES ('Vend3', 'vend3@test.local', ?, 'vendedor', 5, ?)", [hash, A.ids.sup]);
    v3 = (await q("SELECT id FROM users WHERE email = 'vend3@test.local'"))[0].id;
    const { levantarServer } = require('../scripts/lib/test-server');
    srv = await levantarServer({ TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '500', AGENT_DISABLED: '1', RESEND_API_KEY: '' });
    for (const t of [A, B]) {
      const l = await api().post('/api/auth/login').set('X-Tenant', t.slug).send({ email: 'owner@test.local', password: E.PASSWORD });
      const r = await api().post('/api/entradas').set('X-Tenant', t.slug).set('Authorization', `Bearer ${l.body.token}`).send({ slug: 'zapier', nombre: 'Bot', fuente: 'community', permite_asignado: true });
      assert.ok(r.body.clave, JSON.stringify(r.body));
      if (t === A) clave = r.body.clave; else claveB = r.body.clave;
    }
  });
  after(async () => { if (srv) await srv.stop(); if (E) await E.limpiar(); });

  it('dentro de los 30 días: mismo lead, mismo vendedor, aviso y nota', async () => {
    const t = otroTel();
    const a = await entrar({ nombre: 'Ana', telefono: t, modelo: 'Cronos', assigned_to: v3 });
    assert.equal(a.body.assignedTo, v3);
    await q('DELETE FROM alertas WHERE lead_id = ?', [a.body.leadId]);
    const b = await entrar({ nombre: 'WA', telefono: `+54 9 ${t}`, modelo: 'Argo', assigned_to: A.ids.v1 });
    assert.deepEqual([b.body.duplicado, b.body.leadId, b.body.assignedTo], [true, a.body.leadId, v3]);
    assert.equal((await alertas(a.body.leadId, v3)).length, 1);
    assert.match((await lead(a.body.leadId)).notas, /Volvió a consultar: Argo/);
    await entrar({ nombre: 'WA', telefono: t });
    assert.equal((await alertas(a.body.leadId, v3)).length, 1, 'no más de un aviso cada 30 minutos');
  });

  it('dos mensajes juntos no crean dos leads', async () => {
    const t = otroTel();
    const r = await Promise.all([1, 2, 3].map(() => entrar({ nombre: 'Juntos', telefono: t })));
    assert.equal(new Set(r.map((x) => x.body.leadId)).size, 1);
  });

  it('pasados los 30 días se carga de nuevo; si el vendedor lo trabajó hace poco, sigue igual', async () => {
    const t = otroTel();
    const a = (await entrar({ nombre: 'Viejo', telefono: t, assigned_to: v3 })).body.leadId;
    await q('UPDATE leads SET created_at = NOW() - INTERVAL 40 DAY WHERE id = ?', [a]);
    const n = await aviso({ telefono: t, message: 'hola' });
    assert.deepEqual([n.body.nuevo, n.body.viejo], [true, a]);
    await q("INSERT INTO lead_history (lead_id, action, user_id, user_name, created_at) VALUES (?, 'update', ?, 'V', NOW() - INTERVAL 5 DAY)", [a, v3]);
    assert.equal((await entrar({ nombre: 'Viejo', telefono: t })).body.leadId, a);
    await q('DELETE FROM lead_history WHERE lead_id = ?', [a]);
    const b = await entrar({ nombre: 'Viejo', telefono: t });
    assert.ok(!b.body.duplicado && b.body.leadId !== a);
  });

  it('vendedor inactivo: pasa por reparto a otro de su equipo; un vendido no se reasigna', async () => {
    const t = otroTel(); const t2 = otroTel();
    const a = (await entrar({ nombre: 'Inactivo', telefono: t, assigned_to: v3 })).body.leadId;
    const s = (await entrar({ nombre: 'Comprador', telefono: t2, assigned_to: v3 })).body.leadId;
    await q("UPDATE leads SET estado = 'vendido', created_at = NOW() - INTERVAL 90 DAY WHERE id = ?", [s]);
    await q('UPDATE users SET active = 0 WHERE id = ?', [v3]);
    const r = await aviso({ telefono: t, message: '¿Siguen ahí?', pausa: true });
    assert.equal(r.body.leadId, a);
    const l = await lead(a);
    const jefe = (await q('SELECT reportsTo j FROM users WHERE id = ?', [l.assigned_to]))[0].j;
    assert.ok(l.assigned_to !== v3 && jefe === A.ids.sup, 'mismo equipo');
    assert.equal(Number(l.wa_unread), 1);
    assert.match((await alertas(a, l.assigned_to))[0], /Siguen ahí.*respondele desde la ficha/);
    const v = await entrar({ nombre: 'Comprador', telefono: t2, modelo: 'Otro' });
    assert.equal(v.body.leadId, s);
    const ls = await lead(s);
    assert.deepEqual([ls.assigned_to, ls.estado, /Otro/.test(ls.notas || '')], [v3, 'vendido', false]);
    assert.equal((await alertas(s, A.ids.sup)).length, 1, 'el aviso le llega al jefe');
    await q('UPDATE users SET active = 1 WHERE id = ?', [v3]);
  });

  it('mientras atiende el bot, un mensaje más de la charla no avisa', async () => {
    const t = otroTel();
    const a = (await entrar({ nombre: 'Charla', telefono: t, assigned_to: v3 })).body.leadId;
    await q('DELETE FROM alertas WHERE lead_id = ?', [a]);
    await q("INSERT INTO wa_messages (session_id, lead_id, phone, direction, message, created_at) VALUES ('ger_1', ?, ?, 'in', 'x', NOW() - INTERVAL 5 MINUTE)", [a, t]);
    await aviso({ telefono: t, message: 'sigo', atiende: true });
    assert.equal((await alertas(a, v3)).length, 0);
    await aviso({ telefono: t, message: 'sigo', atiende: false });
    assert.equal((await alertas(a, v3)).length, 1);
  });

  it('bot de Fiat y Peugeot: misma regla por whatsapp-bot y wa-aviso', async () => {
    const t = otroTel(); const k = A.keys['whatsapp-bot'];
    const post = (ruta, body) => api().post(`/api/t/${A.slug}/webhooks/${ruta}`).set('x-api-key', k).send(body);
    const a = await post('whatsapp-bot', { nombre: 'Bot', telefono: t, ownerId: v3, modelo: 'Fiat Argo' });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const b = await post('whatsapp-bot', { nombre: 'Bot', telefono: t, ownerId: A.ids.v1 });
    assert.deepEqual([b.body.leadId, b.body.assignedTo], [a.body.leadId, v3]);
    assert.equal((await post('wa-aviso', { telefono: t, mensaje: 'hola' })).body.leadId, a.body.leadId);
    assert.equal((await post('wa-aviso', { telefono: otroTel(), mensaje: 'hola' })).body.nuevo, true);
    assert.equal((await api().post(`/api/t/${A.slug}/webhooks/wa-aviso`).send({ telefono: t })).status, 401);
  });

  it('sin la regla, todo sigue como antes', async () => {
    const t = otroTel();
    const a = await entrar({ nombre: 'B', telefono: t }, B, claveB); const b = await entrar({ nombre: 'B', telefono: t }, B, claveB);
    assert.ok(a.body.leadId && a.body.leadId !== b.body.leadId);
  });
});
