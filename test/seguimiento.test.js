/**
 * Leads sin atender, módulos por CRM y aprobación del Agente IA:
 *   - sin atender: etapa Nuevo y sin nota, llamada ni WhatsApp de una persona (bot y agente no cuentan)
 *   - cada módulo apagado responde 403 en ese CRM y sigue andando en el otro
 *   - qué acciones del agente piden aprobación se configura por CRM; aprobar pide permiso y ejecuta
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

let srv; let E;
const api = () => request(srv.base);
const RUTAS = {
  metas: '/api/metas', ranking: '/api/ranking', scoring: '/api/scoring', asignar_tareas: '/api/tareas',
  chat_whatsapp: '/api/whatsapp/leads/1', whatsapp_bot: '/api/whatsapp-conexion', agente_ia: '/api/agent/status',
  presupuestos: '/api/presupuestos',
};

describe('sin atender, módulos por CRM y aprobación del agente', () => {
  let A; let B; let ow; let v1; let owB;
  const entrar = async (t, email) => {
    const r = await api().post('/api/auth/login').set('X-Tenant', t.slug).send({ email, password: E.PASSWORD });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return (m, ruta) => api()[m](ruta).set('X-Tenant', t.slug).set('Authorization', `Bearer ${r.body.token}`);
  };
  const nuevoLead = async (nombre, vendedor = A.ids.v1) => (await E.enBase(A,
    "INSERT INTO leads (nombre, telefono, modelo, fuente, estado, assigned_to) VALUES (?, ?, 'Cronos', 'otro', 'nuevo', ?)",
    [nombre, `11${Math.floor(1e7 + Math.random() * 8e7)}`, vendedor])).insertId;
  const sinAtender = async (quien = ow) => {
    const r = await quien('get', '/api/leads?sin_atender=1&pagina=1&por_pagina=200');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.leads.map((l) => l.id);
  };

  before(async () => {
    E = require('../testing/entorno');
    await E.preparar();
    const todos = (v) => Object.fromEntries(Object.keys(RUTAS).map((k) => [k, v]));
    A = await E.crearTenant('sga', { modulos: todos(true) });
    B = await E.crearTenant('sgb', { modulos: todos(false) });
    const { levantarServer } = require('../scripts/lib/test-server');
    srv = await levantarServer({ TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '500', AGENT_DISABLED: '1', RESEND_API_KEY: '' });
    ow = await entrar(A, 'owner@test.local'); v1 = await entrar(A, 'vend1@test.local'); owB = await entrar(B, 'owner@test.local');
  });
  after(async () => { if (srv) await srv.stop(); if (E) await E.limpiar(); });

  it('un lead nuevo está sin atender; una nota, una llamada, un WhatsApp del vendedor o cambiar de etapa lo sacan', async () => {
    const [nota, llamada, wa, etapa, bot] = [await nuevoLead('Nota'), await nuevoLead('Llamada'), await nuevoLead('WA'), await nuevoLead('Etapa'), await nuevoLead('Bot')];
    let ids = await sinAtender();
    for (const id of [nota, llamada, wa, etapa, bot]) assert.ok(ids.includes(id), `falta #${id}`);

    assert.ok((await v1('post', `/api/notas/leads/${nota}/notas`).send({ texto: 'Lo llamo mañana' })).status < 300);
    assert.equal((await v1('post', `/api/leads/${llamada}/llamadas`).send({ resultado: 'contactado' })).status, 201);
    await E.enBase(A, "INSERT INTO wa_messages (lead_id, phone, direction, sent_by, message) VALUES (?, '1', 'out', 'vendedor', 'hola'), (?, '2', 'out', 'bot', 'hola'), (?, '2', 'in', 'cliente', 'hola')", [wa, bot, bot]);
    await E.enBase(A, "UPDATE leads SET estado = 'contactado' WHERE id = ?", [etapa]);
    ids = await sinAtender();
    for (const id of [nota, llamada, wa, etapa]) assert.ok(!ids.includes(id), `sobra #${id}`);
    assert.ok(ids.includes(bot), 'lo que escribe el bot no cuenta como atendido');

    const l = (await ow('get', '/api/leads')).body.leads;
    assert.equal(l.find((x) => x.id === bot).sin_atender, 1);
    assert.equal(l.find((x) => x.id === nota).sin_atender, 0);
  });

  it('la nota del Agente IA no lo da por atendido', async () => {
    const id = await nuevoLead('Agente');
    const { AGENT_EMAIL } = require('../agent/schema');
    let [u] = await E.enBase(A, 'SELECT id FROM users WHERE email = ?', [AGENT_EMAIL]);
    if (!u) u = { id: (await E.enBase(A, "INSERT INTO users (name, email, password, role, role_id, active) VALUES ('Agente IA', ?, 'x', 'supervisor', 4, 0)", [AGENT_EMAIL])).insertId };
    await E.enBase(A, "INSERT INTO notas_internas (lead_id, user_id, usuario, texto) VALUES (?, ?, 'Agente IA', '🤖 nota')", [id, u.id]);
    assert.ok((await sinAtender()).includes(id));
  });

  it('el vendedor solo ve sin atender los suyos', async () => {
    const ajeno = await nuevoLead('Ajeno', A.ids.v2); const propio = await nuevoLead('Propio');
    const ids = await sinAtender(v1);
    assert.ok(ids.includes(propio) && !ids.includes(ajeno));
  });

  for (const [modulo, ruta] of Object.entries(RUTAS)) {
    it(`módulo ${modulo}: apagado da 403 en un CRM y en el otro sigue andando`, async () => {
      const off = await owB('get', ruta);
      assert.equal(off.status, 403, `${ruta}: ${JSON.stringify(off.body)}`);
      assert.match(String(off.body.error), /Módulo no habilitado/);
      const on = await ow('get', ruta);
      assert.ok(!/Módulo no habilitado/.test(JSON.stringify(on.body)), `${ruta} -> ${on.status} ${JSON.stringify(on.body)}`);
      assert.ok(on.status < 500, `${ruta} -> ${on.status}`);
    });
  }

  it('qué acciones del agente piden aprobación se configura; aprobar pide permiso y recién ahí se ejecuta', async () => {
    const registry = require('../tenancy/registry');
    const { runWithTenant } = require('../tenancy/context');
    const tools = require('../agent/tools');
    const cambiar = async (body) => { const r = await ow('put', '/api/agent/config').send(body); assert.equal(r.status, 200, JSON.stringify(r.body)); };
    const mover = async (lead) => runWithTenant(await registry.getById(A.id), async () => {
      await require('../agent/state').ensureReady();
      await require('../agent/config').set({}); // este proceso tiene su propia caché de config (15 s): la suelta
      return tools.executeTool('update_lead_estado', { lead_id: lead, estado: 'contactado', motivo: 'prueba' }, { source: 'agent' });
    });
    const estado = async (id) => (await E.enBase(A, 'SELECT estado FROM leads WHERE id = ?', [id]))[0].estado;

    await cambiar({ mode: 'auto', tools_con_aprobacion: 'update_lead_estado' });
    const a = await nuevoLead('Con aprobación');
    const r = await mover(a);
    assert.equal(r.queued, true, JSON.stringify(r));
    assert.equal(await estado(a), 'nuevo', 'no se ejecuta sin aprobar');
    assert.equal((await v1('post', `/api/agent/actions/${r.action_id}/approve`)).status, 403);
    assert.equal(await estado(a), 'nuevo');
    const ok = await ow('post', `/api/agent/actions/${r.action_id}/approve`);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(await estado(a), 'contactado');
    assert.equal((await ow('post', `/api/agent/actions/${r.action_id}/approve`)).status, 409, 'no se aprueba dos veces');

    const c = await nuevoLead('Rechazada');
    const rc = await mover(c);
    assert.equal((await ow('post', `/api/agent/actions/${rc.action_id}/reject`).send({ motivo: 'no' })).status, 200);
    assert.equal(await estado(c), 'nuevo');

    await cambiar({ tools_con_aprobacion: '' });
    const b = await nuevoLead('Sin aprobación');
    const r2 = await mover(b);
    assert.ok(!r2.queued && !r2.error, JSON.stringify(r2));
    assert.equal(await estado(b), 'contactado');
  });
});
