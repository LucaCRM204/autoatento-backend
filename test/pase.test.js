/**
 * Pase de equipos (superadmin): un CRM viejo de prueba (origen goldplan) y dos CRMs nuevos vacíos.
 *   vista previa, equipo que cambia de CRM, equipo dividido en dos, marcas, usuarios unificados,
 *   repetir sin duplicar, no pisar lo trabajado acá, deshacer, solo lectura del origen, Excel y permisos.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const jwt = require('jsonwebtoken');

let srv; let E;
describe('pase de equipos', () => {
  const ABIERTOS = ['nuevo', 'contactado', 'interesado', 'negociacion', 'rellamado'];
  let V; let N1; let N2; let sa; let ids; let ownerNuevo;
  const llamar = (m, ruta) => request(srv.base)[m](`/api/superadmin/pase${ruta}`).set('Authorization', `Bearer ${sa}`);
  const enV = (sql, p) => E.enBase(V, sql, p);
  const correr = async (p, d) => {
    const r = await llamar('post', `/${p}/ejecutar`).send({ confirmacion: d.slug });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    return E.esperar(async () => { const x = await uno(p); return x.estado === 'corriendo' ? null : x; }, { cada: 100 });
  };
  const uno = async (id) => (await llamar('get', '')).body.pases.find((x) => x.id === id);
  const cargar = async (o) => {
    const r = await llamar('post', '').send({ origen: 'goldplan', opciones: { desde: '2020-01-01', estados: ABIERTOS }, depende_de: { tipo: 'dueno' }, ...o });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.pase.id;
  };
  const vista = async (id) => { const r = await llamar('post', `/${id}/vista`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.vista; };
  const foto = async () => {
    const out = {};
    for (const t of ['users', 'leads', 'notas_internas', 'lead_history', 'recordatorios', 'wa_messages', 'wa_conversations']) out[t] = (await enV(`CHECKSUM TABLE ${t}`))[0].Checksum;
    return out;
  };
  const contar = async (d, t, w = '1=1') => Number((await E.enBase(d, `SELECT COUNT(*) n FROM ${t} WHERE ${w}`))[0].n);

  before(async () => {
    E = require('../testing/entorno');
    await E.preparar();
    await E.crearSuperadmin();
    V = await E.crearTenant('viejo', { modulos: { multi_marca: true } });
    const m = { modulos: { multi_marca: true }, config: { marcas: ['fiat', 'peugeot'], marca_default: 'fiat', marcas_categorias: { chinos: ['baic', 'chery'] } } };
    N1 = await E.crearTenant('uno', m);
    N2 = await E.crearTenant('dos', { config: { marcas: ['motos'], marca_default: 'motos' } });
    // Los nuevos arrancan vacíos: solo el dueño
    for (const d of [N1, N2]) {
      for (const t of ['agent_actions', 'wa_messages', 'tareas_asignadas', 'recordatorios', 'alertas', 'notas_internas', 'leads']) await E.enBase(d, `DELETE FROM ${t}`);
      await E.enBase(d, 'DELETE FROM users WHERE role_id <> 1');
    }
    [{ id: ownerNuevo }] = await E.enBase(N1, 'SELECT id FROM users WHERE role_id = 1');
    // Los ids viejos chocan a propósito con los nuevos: el pase los tiene que cambiar
    const ins = async (n, rol, jefe, activo = 1) => (await enV('INSERT INTO users (name, email, password, role, reportsTo, active) VALUES (?, ?, ?, ?, ?, ?)', [n, n.replace(/ /g, '.'), `$2b$08$${'a'.repeat(53)}`, rol, jefe, activo])).insertId;
    await enV("DELETE FROM leads"); await enV("DELETE FROM wa_messages"); await enV('UPDATE users SET active = 0 WHERE role_id <> 1');
    ids = {};
    ids.ger = await ins('GER VW', 'gerente', V.ids.owner);
    ids.sup = await ins('Sup Uno', 'supervisor', ids.ger);
    ids.a = await ins('Ana', 'vendedor', ids.sup); ids.b = await ins('Beto', 'vendedor', ids.sup); ids.c = await ins('Caro', 'vendedor', ids.sup);
    ids.ido = await ins('Ido', 'vendedor', ids.sup, 0);
    for (const u of [ids.a, ids.b]) await enV('INSERT INTO vendedor_marcas (usuario_id, marcas) VALUES (?, ?)', [u, '["fiat","peugeot"]']);
    await enV('INSERT INTO vendedor_marcas (usuario_id, marcas) VALUES (?, ?)', [ids.c, '["motos"]']);
    const lead = async (quien, nombre, marca, modelo, estado = 'contactado', tel = null) => (await enV("INSERT INTO leads (nombre, telefono, marca, modelo, estado, assigned_to, created_by, created_at, notas) VALUES (?, ?, ?, ?, ?, ?, ?, '2026-11-02 10:20:30', 'obs')", [nombre, tel, marca, modelo, estado, quien, ids.sup])).insertId;
    ids.l1 = await lead(ids.a, 'Cronos', 'fiat', 'Cronos', 'interesado', '1155551111');
    ids.l2 = await lead(ids.a, 'BJ30', 'vw', 'BJ30');
    ids.l3 = await lead(ids.a, 'Amarok', 'vw', 'Amarok');
    ids.l4 = await lead(ids.b, 'Sin modelo', 'vw', 'No definido');
    await lead(ids.b, 'Perdido', 'fiat', 'Cronos', 'perdido'); await lead(ids.b, 'Invalido', 'fiat', 'Cronos', 'numero_invalido'); await lead(ids.b, 'Vendido', 'fiat', 'Cronos', 'vendido');
    ids.l5 = await lead(ids.b, 'Peugeot', 'peugeot', '208', 'rellamado', '1155552222');
    await lead(ids.ido, 'De inactivo', 'fiat', 'Cronos');
    ids.m1 = await lead(ids.c, 'NK', 'vw', '300NK'); ids.m2 = await lead(ids.c, 'Moto sin modelo', 'vw', 'No definido', 'nuevo');
    await enV("INSERT INTO notas_internas (lead_id, texto, usuario, user_id, timestamp) VALUES (?, 'de Ana', 'Ana', ?, '2026-11-03 09:00:00'), (?, 'de alguien que no pasa', 'Dueño viejo', ?, '2026-11-04 09:00:00')", [ids.l1, ids.a, ids.l1, V.ids.owner]);
    await enV("INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name, created_at) VALUES (?, 'cambio', 'Equipo', ?, ?, ?, 'Ana', '2026-11-03 09:01:00')", [ids.l1, String(ids.ger), String(ids.sup), ids.a]);
    await enV("INSERT INTO recordatorios (lead_id, fecha, hora, descripcion, created_by) VALUES (?, '2027-01-10', '10:00:00', 'Llamar', ?)", [ids.l1, V.ids.owner]);
    await enV("INSERT INTO wa_messages (session_id, lead_id, phone, direction, message) VALUES (?, ?, '5491155551111', 'in', 'hola'), ('sup_999999', NULL, '5491155551111', 'out', 'suelto'), ('x', NULL, '5491199999999', 'in', 'de otro')", [`user_${ids.a}`, ids.l1]);
    await enV("INSERT INTO wa_conversations (phone, session_id, nombre, data) VALUES ('5491155551111', ?, 'Cliente', ?), ('5491199999999', 'x', 'Otro', NULL)", [`user_${ids.a}`, JSON.stringify({ crmLeadId: ids.l1, leadId: 987654, mensajes: [{ dir: 'in', text: 'hola' }] })]);

    const { levantarServer } = require('../scripts/lib/test-server');
    srv = await levantarServer({ TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '300', AGENT_DISABLED: '1', RESEND_API_KEY: '' });
    const r = await request(srv.base).post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD });
    sa = r.body.token;
    await require('../services/pase/origen').guardar('goldplan', V.dbUrl);
  });
  after(async () => { if (srv) await srv.stop(); if (E) await E.limpiar(); });

  it('sin sesión del panel, o con la de un CRM, no se entra', async () => {
    assert.equal((await request(srv.base).get('/api/superadmin/pase')).status, 401);
    const falso = jwt.sign({ id: 1, scope: 'crm' }, 'otra-clave');
    assert.equal((await request(srv.base).get('/api/superadmin/pase').set('Authorization', `Bearer ${falso}`)).status, 401);
  });

  it('lista los equipos activos con sus leads en trabajo, y nunca devuelve la conexión ni las claves', async () => {
    const r = await llamar('get', '/origenes/goldplan/equipos?desde=2020-01-01');
    const e = r.body.equipos.find((x) => x.cabeza_id === ids.sup);
    assert.deepEqual(e.usuarios.map((u) => u.name), ['Sup Uno', 'Ana', 'Beto', 'Caro']);
    assert.equal(e.gerente, 'GER VW');
    assert.equal(e.leads, 6); // el rellamado no cuenta: por defecto pasan nuevo, contactado, interesado y negociación
    assert.deepEqual(e.inactivos.map((x) => [x.name, x.leads]), [['Ido', 1]]);
    const o = await llamar('get', '/origenes');
    assert.equal(o.body.origenes.find((x) => x.clave === 'alra').conectado, false);
    assert.ok(!/mysql:|password|\$2b\$/.test(JSON.stringify([r.body, o.body])));
    assert.equal((await llamar('get', '/origenes/alra/equipos')).status, 409);
  });

  it('el CRM viejo se abre en solo lectura: MySQL rechaza escribir', async () => {
    const o = require('../services/pase/origen');
    for (const sql of ["UPDATE leads SET nombre = 'x'", 'DELETE FROM users', 'INSERT INTO leads (nombre) VALUES (1)']) {
      await assert.rejects(o.leer('goldplan', (c) => c.query(sql)), /READ ONLY/i);
    }
  });

  let pA; let pB; let pG;
  it('vista previa de un equipo dividido en dos: marcas, dudosos, inactivos; no escribe nada', async () => {
    const antes = await foto();
    pG = await cargar({ cabeza_id: ids.ger, nombre: 'GER VW', destino_slug: N1.slug, usuarios: [ids.ger], nombres: { [ids.ger]: 'Nombre Real' } });
    pA = await cargar({ cabeza_id: ids.sup, nombre: 'Sup Uno', destino_slug: N1.slug, usuarios: [ids.sup, ids.a, ids.b], depende_de: { tipo: 'origen', id: ids.ger, nombre: 'Nombre Real' } });
    pB = await cargar({ cabeza_id: ids.sup, nombre: 'Sup Uno (motos)', destino_slug: N2.slug, usuarios: [ids.c] });
    const v = await vista(pA);
    assert.equal(v.leads.total, 3); // Cronos, BJ30 y 208
    assert.deepEqual(v.leads.por_marca.map((x) => x.k).sort(), ['baic', 'fiat', 'peugeot']);
    assert.deepEqual(v.no_pasan.marca.detalle, [{ vendedor: 'Ana', marca: 'vw', n: 1 }]);
    assert.equal(v.no_pasan.dudosos.n, 1);
    assert.deepEqual(v.sin_vendedor_activo, { n: 1, pasan: false, como: 'no', sin_equipo: 0, reparto: [], vendidos: 0, detalle: [{ vendedor: 'Ido', n: 1 }] });
    assert.equal(v.depende_de.pendiente, true);
    const w = await vista(pB);
    assert.deepEqual(w.leads.por_marca, [{ k: 'motos', n: 2 }]);
    assert.equal(w.no_pasan.marca.n, 0);
    assert.equal(await contar(N1, 'users'), 1); assert.equal(await contar(N1, 'leads'), 0); assert.equal(await contar(N1, 'pase_mapa'), 0);
    assert.deepEqual(await foto(), antes);
  });

  it('pide confirmar con el nombre del CRM y no deja pasar antes que el jefe', async () => {
    assert.equal((await llamar('post', `/${pA}/ejecutar`).send({})).status, 400);
    const r = await correr(pA, N1);
    assert.equal(r.estado, 'error');
    assert.match(r.resultado.error, /Primero hay que pasar a/);
    assert.equal(await contar(N1, 'users'), 1);
  });

  it('pasa el CRM entero en orden: usuarios con su clave y jerarquía, leads con todo, y totales iguales', async () => {
    const antes = await foto();
    const r = await llamar('post', `/destino/${N1.slug}/ejecutar`).send({ confirmacion: N1.slug });
    assert.deepEqual(r.body.pases, [pG, pA]);
    const p = await E.esperar(async () => { const x = await uno(pA); return x.estado === 'pasado' ? x : null; }, { cada: 100, ms: 20000 });
    assert.ok(p, JSON.stringify(await uno(pA)));
    assert.ok(p.resultado.totales.length > 8 && p.resultado.totales.every((x) => x.ok), JSON.stringify(p.resultado.totales));
    const us = await E.enBase(N1, "SELECT u.name, u.email, u.password, u.role_id, j.name jefe FROM users u LEFT JOIN users j ON j.id = u.reportsTo WHERE u.email NOT LIKE '%@sistema.local' ORDER BY u.id");
    assert.deepEqual(us.slice(1).map((u) => [u.name, u.email, u.role_id]), [['Nombre Real', 'GER.VW', 3], ['Sup Uno', 'Sup.Uno', 4], ['Ana', 'Ana', 5], ['Beto', 'Beto', 5]]);
    assert.ok(us.slice(1).every((u) => u.password === `$2b$08$${'a'.repeat(53)}`));
    assert.equal(us[1].jefe, us[0].name); assert.equal(us[2].jefe, 'Nombre Real'); assert.equal(us[3].jefe, 'Sup Uno');
    const [l] = await E.enBase(N1, "SELECT l.*, DATE_FORMAT(l.created_at, '%Y-%m-%d') dia, u.name vend FROM leads l JOIN users u ON u.id = l.assigned_to WHERE l.nombre = 'Cronos'");
    assert.equal(l.vend, 'Ana'); assert.equal(l.dia, '2026-11-02'); assert.equal(l.notas, 'obs'); assert.equal(l.estado, 'interesado');
    const notas = await E.enBase(N1, "SELECT n.usuario, u.name, DATE_FORMAT(n.timestamp, '%Y-%m-%d') d FROM notas_internas n JOIN users u ON u.id = n.user_id ORDER BY n.id");
    assert.deepEqual(notas.map((n) => [n.usuario, n.name, n.d]), [['Ana', 'Ana', '2026-11-03'], ['Dueño viejo', 'CRM anterior', '2026-11-04']]);
    const [hi] = await E.enBase(N1, 'SELECT old_value, new_value FROM lead_history');
    assert.deepEqual([hi.old_value, hi.new_value], ['GER VW', 'Sup Uno']);
    const wa = await E.enBase(N1, 'SELECT session_id, lead_id, message FROM wa_messages ORDER BY id');
    const [{ id: ana }] = await E.enBase(N1, "SELECT id FROM users WHERE email = 'Ana'");
    assert.deepEqual(wa.map((m) => [m.session_id, m.lead_id, m.message]), [[`user_${ana}`, l.id, 'hola'], ['goldplan:sup_999999', l.id, 'suelto']]);
    assert.equal(await contar(N1, 'wa_conversations'), 1);
    // La charla apunta al lead de acá, no al número que tenía en el CRM viejo
    const [{ data }] = await E.enBase(N1, 'SELECT data FROM wa_conversations');
    assert.deepEqual(data, { crmLeadId: l.id, leadId: l.id, mensajes: [{ dir: 'in', text: 'hola' }] });
    assert.deepEqual(await foto(), antes); // el viejo, intacto
  });

  it('el nombre real se ve en el CRM y las notas de quien no pasó muestran a su autor', async () => {
    const t = await request(srv.base).post('/api/auth/login').set('X-Tenant', N1.slug).send({ email: 'owner@test.local', password: E.PASSWORD });
    const [l] = await E.enBase(N1, "SELECT id FROM leads WHERE nombre = 'Cronos'");
    const r = await request(srv.base).get(`/api/notas/leads/${l.id}/notas`).set('X-Tenant', N1.slug).set('Authorization', `Bearer ${t.body.token}`);
    assert.deepEqual(r.body.notas.map((n) => n.usuario).sort(), ['Ana', 'Dueño viejo']);
    // Quien entra con un nombre (no un email) se puede editar y conserva su usuario
    const [ger] = await E.enBase(N1, "SELECT id, reportsTo FROM users WHERE email = 'GER.VW'");
    const ed = (b) => request(srv.base).put(`/api/users/${ger.id}`).set('X-Tenant', N1.slug).set('Authorization', `Bearer ${t.body.token}`).send(b);
    assert.equal((await ed({ name: 'Nombre Real', email: 'GER.VW', role_id: 3, reportsTo: ger.reportsTo, active: 1 })).status, 200);
    assert.equal((await ed({ email: 'otro nombre' })).status, 400);
    assert.equal((await E.enBase(N1, 'SELECT email FROM users WHERE id = ?', [ger.id]))[0].email, 'GER.VW');
  });

  it('repetir no duplica: trae lo nuevo, actualiza lo que nadie tocó y respeta lo trabajado acá', async () => {
    await E.enBase(N1, "UPDATE leads SET estado = 'negociacion' WHERE nombre = 'Cronos'");
    await enV("UPDATE leads SET estado = 'perdido' WHERE id IN (?)", [[ids.l1, ids.l5]]);
    await enV("INSERT INTO notas_internas (lead_id, texto, usuario, user_id) VALUES (?, 'nota nueva', 'Beto', ?)", [ids.l5, ids.b]);
    await enV("INSERT INTO leads (nombre, marca, modelo, estado, assigned_to) VALUES ('Nuevo', 'fiat', 'Toro', 'nuevo', ?)", [ids.b]);
    const p = await correr(pA, N1);
    assert.equal(p.estado, 'pasado', JSON.stringify(p.resultado));
    assert.deepEqual(p.resultado.leads, { creados: 1, actualizados: 1, sin_cambios: 1, cambiados_en_nuevo: 1, borrados_en_nuevo: 0 });
    assert.equal(p.resultado.usuarios.creados, 0);
    const e = Object.fromEntries((await E.enBase(N1, 'SELECT nombre, estado FROM leads')).map((x) => [x.nombre, x.estado]));
    assert.deepEqual(e, { Cronos: 'negociacion', BJ30: 'contactado', Peugeot: 'perdido', Nuevo: 'nuevo' });
    assert.equal(await contar(N1, 'notas_internas'), 3); assert.equal(await contar(N1, 'wa_messages'), 2);
  });

  it('deshacer avisa si ya se trabajó, y con forzar borra solo lo que trajo ese pase', async () => {
    let r = await llamar('post', `/${pA}/deshacer`).send({ confirmacion: N1.slug });
    assert.equal(r.status, 409); assert.equal(r.body.cambios, 1);
    await E.enBase(N1, "INSERT INTO leads (nombre, estado) VALUES ('Propio del nuevo', 'nuevo')");
    r = await llamar('post', `/${pA}/deshacer`).send({ confirmacion: N1.slug, forzar: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual((await E.enBase(N1, 'SELECT nombre FROM leads')).map((x) => x.nombre), ['Propio del nuevo']);
    assert.deepEqual((await E.enBase(N1, 'SELECT name FROM users ORDER BY id')).slice(1).map((x) => x.name), ['Nombre Real']);
    for (const t of ['notas_internas', 'lead_history', 'recordatorios', 'wa_messages', 'wa_conversations']) assert.equal(await contar(N1, t), 0, t);
    // Se puede volver a pasar después de deshacer
    const p = await correr(pA, N1);
    assert.equal(p.estado, 'pasado', JSON.stringify(p.resultado));
    assert.equal(await contar(N1, 'users', "email IN ('Ana', 'Beto', 'Sup.Uno')"), 3);
  });

  it('la otra mitad va a su CRM; el usuario que ya existe se unifica y deshacer no lo borra', async () => {
    const h = `$2b$08$${'z'.repeat(53)}`;
    await E.enBase(N2, "INSERT INTO users (name, email, password, role, role_id) VALUES ('Carolina', 'caro', ?, 'vendedor', 5)", [h]);
    assert.equal((await vista(pB)).usuarios[0].en_destino, 'se_unifica');
    const p = await correr(pB, N2);
    assert.equal(p.estado, 'pasado', JSON.stringify(p.resultado));
    assert.equal(p.resultado.usuarios.unificados, 1);
    const l = await E.enBase(N2, 'SELECT l.marca, u.name FROM leads l JOIN users u ON u.id = l.assigned_to');
    assert.deepEqual(l.map((x) => [x.marca, x.name]), [['motos', 'Carolina'], ['motos', 'Carolina']]);
    assert.equal((await llamar('post', `/${pB}/deshacer`).send({ confirmacion: N2.slug })).status, 200);
    const [u] = await E.enBase(N2, "SELECT name, password FROM users WHERE email = 'caro'");
    assert.deepEqual([u.name, u.password], ['Carolina', h]);
    assert.equal(await contar(N2, 'leads'), 0);
    // Un pase deshecho sigue en la lista: "Pasar todo" lo vuelve a traer
    assert.deepEqual((await llamar('post', `/destino/${N2.slug}/ejecutar`).send({ confirmacion: N2.slug })).body.pases, [pB]);
    await E.esperar(async () => (await uno(pB)).estado === 'pasado' || null, { cada: 100 });
    assert.equal(await contar(N2, 'leads'), 2);
    assert.equal((await llamar('post', `/${pB}/deshacer`).send({ confirmacion: N2.slug })).status, 200);
  });

  it('opciones: vendidos, dudosos, leads de inactivos al supervisor y teléfonos repetidos', async () => {
    await E.enBase(N2, "INSERT INTO leads (nombre, telefono, estado) VALUES ('Ya estaba', '+54 9 11 5555-2222', 'nuevo')");
    await enV("UPDATE leads SET estado = 'rellamado' WHERE id = ?", [ids.l5]);
    const id = await cargar({ cabeza_id: ids.sup, nombre: 'x', destino_slug: N1.slug, usuarios: [ids.sup, ids.b], opciones: { desde: '2020-01-01', estados: ['vendido', 'contactado', 'rellamado'], dudosas: true, inactivos: 'supervisor' } });
    // En N1 ese equipo ya pasó: se prueba en seco sobre N2 cambiando el destino
    let r = await llamar('patch', `/${id}`).send({ destino_slug: N2.slug });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await E.enBase({ dbUrl: N2.dbUrl.replace(/\/[^/]*$/, `/${E.CONTROL_DB_TEST}`) }, "UPDATE tenants SET config = JSON_SET(config, '$.marcas', JSON_ARRAY('fiat','peugeot','motos')) WHERE slug = ?", [N2.slug]);
    const v = await vista(id);
    assert.equal(v.leads.total, 4); // vendido, dudoso, 208 y el del inactivo
    assert.equal(v.sin_vendedor_activo.pasan, true);
    assert.deepEqual(v.telefonos_repetidos, { n: 1, pasan: true });
    assert.equal(v.usuarios.find((u) => u.nombre === 'Sup Uno').leads, 1);
    r = await llamar('patch', `/${id}`).send({ opciones: { desde: '2020-01-01', repetidos: 'saltear', estados: ['rellamado'] } });
    assert.equal((await vista(id)).leads.total, 0);
    assert.equal((await llamar('delete', `/${id}`)).status, 200);
    assert.equal((await llamar('delete', `/${pA}`)).status, 409);
  });

  it('leads de inactivos por turnos como rellamado, rol cambiado, usuarios bloqueados y estados por defecto', async () => {
    const mas = async (n) => { for (let i = 0; i < n; i++) await enV("INSERT INTO leads (nombre, marca, modelo, estado, fuente, notas, assigned_to, created_at) VALUES (?, 'fiat', 'Cronos', 'interesado', 'facebook', 'nota vieja', ?, '2026-11-05 10:00:00')", [`Inac ${Date.now()}${i}`, ids.ido]); };
    await mas(4);
    // Venta de un vendedor inactivo, con su fecha en el historial; la de Beto no tiene historial
    const { insertId: vi } = await enV("INSERT INTO leads (nombre, marca, modelo, estado, assigned_to, created_at) VALUES ('Venta de Ido', 'fiat', 'Toro', 'vendido', ?, '2026-11-05 10:00:00')", [ids.ido]);
    await enV("INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name, created_at) VALUES (?, 'cambio', 'Estado', 'negociacion', 'vendido', ?, 'Ido', '2026-11-09 15:00:00')", [vi, ids.ido]);
    await enV("UPDATE leads SET last_status_change = '2026-11-08 12:00:00' WHERE nombre = 'Vendido'");
    const id = await cargar({ cabeza_id: ids.sup, nombre: 'turnos', destino_slug: N2.slug, usuarios: [ids.sup, ids.a, ids.b], opciones: { desde: '2020-01-01', inactivos: 'repartir', bloqueados: true, roles: { [ids.sup]: 2 } } });
    const v = await vista(id);
    assert.equal(v.usuarios.find((u) => u.id === ids.sup).rol_id, 2);
    assert.ok(!v.leads.por_estado.some((x) => ['perdido', 'numero_invalido'].includes(x.k)));
    assert.equal(v.leads.vendidos, 2); assert.equal(v.sin_vendedor_activo.vendidos, 1);
    assert.deepEqual(v.sin_vendedor_activo.reparto.map((x) => x.n).sort(), [2, 3]); // el vendido no entra en la rueda
    let p = await correr(id, N2);
    assert.equal(p.estado, 'pasado', JSON.stringify(p.resultado));
    const deInac = () => E.enBase(N2, "SELECT l.id, l.estado, l.fuente, l.notas, u.name FROM leads l JOIN users u ON u.id = l.assigned_to WHERE l.nombre LIKE 'Inac%' OR l.nombre = 'De inactivo' ORDER BY l.id");
    const ventas = await E.enBase(N2, "SELECT l.estado, u.email, l.vendido_por, DATE_FORMAT(l.vendido_at, '%Y-%m-%d') d FROM leads l JOIN users u ON u.id = l.assigned_to WHERE l.nombre IN ('Vendido', 'Venta de Ido') ORDER BY l.nombre");
    assert.deepEqual(ventas.map((x) => Object.values(x)), [['vendido', 'Beto', 'Beto', '2026-11-08'], ['vendido', 'Sup.Uno', 'Ido', '2026-11-09']]);
    const antes = await deInac();
    assert.equal(antes.length, 5);
    assert.ok(antes.every((l) => l.estado === 'rellamado')); assert.ok(antes.slice(1).every((l) => l.fuente === 'facebook' && l.notas === 'nota vieja'));
    const us = await E.enBase(N2, "SELECT email, role_id, bloqueado FROM users WHERE email IN ('Sup.Uno', 'Ana', 'Beto') ORDER BY id");
    assert.deepEqual(us.map((u) => [u.role_id, u.bloqueado]), [[2, 1], [5, 1], [5, 1]]);
    // Repetir: cada lead sigue con quien le tocó y el nuevo entra en la rueda
    await mas(1);
    p = await correr(id, N2);
    assert.equal(p.estado, 'pasado', JSON.stringify(p.resultado));
    assert.deepEqual((await deInac()).slice(0, 5), antes);
    assert.equal(p.resultado.leads.creados, 1);
    assert.equal((await llamar('post', `/${id}/deshacer`).send({ confirmacion: N2.slug })).status, 200);
    assert.equal((await llamar('delete', `/${id}`)).status, 200);
  });

  it('un equipo se queda con lo suyo y los leads de sus inactivos van a los vendedores de los otros equipos', async () => {
    const op = { desde: '2020-01-01', inactivos: 'repartir' };
    const otro = await cargar({ cabeza_id: ids.ger, nombre: 'otros', destino_slug: N2.slug, usuarios: [ids.ger, ids.b, ids.c], opciones: op });
    const solo = await cargar({ cabeza_id: ids.sup, nombre: 'solo Ana', destino_slug: N2.slug, usuarios: [ids.sup, ids.a], opciones: { ...op, repartir_en: 'crm' } });
    const v = await vista(solo);
    assert.deepEqual(v.sin_vendedor_activo.reparto.map((x) => x.vendedor).sort(), ['Beto', 'Caro']);
    assert.equal((await correr(solo, N2)).estado, 'error'); // primero tienen que estar los que reciben
    const r = await llamar('post', `/destino/${N2.slug}/ejecutar`).send({ confirmacion: N2.slug });
    assert.ok(r.body.pases.indexOf(otro) < r.body.pases.indexOf(solo), JSON.stringify(r.body));
    const p = await E.esperar(async () => { const x = await uno(solo); return ['pasado', 'error'].includes(x.estado) && x.pasado_at ? x : null; }, { cada: 100, ms: 20000 });
    assert.equal(p?.estado, 'pasado', JSON.stringify(await uno(solo)));
    const q = await E.enBase(N2, "SELECT u.email, l.estado, COUNT(*) n FROM leads l JOIN users u ON u.id = l.assigned_to WHERE l.nombre LIKE 'Inac%' OR l.nombre IN ('De inactivo', 'Venta de Ido') GROUP BY 1, 2 ORDER BY 1");
    assert.deepEqual(q.map((x) => [x.email, x.estado, Number(x.n)]), [['Beto', 'rellamado', 3], ['caro', 'rellamado', 3], ['Sup.Uno', 'vendido', 1]]);
    for (const id of [solo, otro, pB]) {
      assert.equal((await llamar('post', `/${id}/deshacer`).send({ confirmacion: N2.slug, forzar: true })).status, 200);
      if (id !== pB) assert.equal((await llamar('delete', `/${id}`)).status, 200);
    }
  });

  it('los vendidos se cuentan por fecha de venta; quien no pasa puede entregar sus leads; scoring corre primero', async () => {
    const lead = async (nombre, estado, quien, creado, vendido) => {
      const { insertId } = await enV("INSERT INTO leads (nombre, marca, modelo, estado, assigned_to, created_at, last_status_change) VALUES (?, 'fiat', 'Toro', ?, ?, ?, ?)", [nombre, estado, quien, creado, vendido || creado]);
      if (vendido) await enV("INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name, created_at) VALUES (?, 'cambio', 'Estado', 'nuevo', 'vendido', ?, 'x', ?)", [insertId, quien, vendido]);
      return insertId;
    };
    const { insertId: cuenta } = await enV("INSERT INTO users (name, email, password, role, reportsTo, active) VALUES ('Datos viejos', 'datos', 'x', 'vendedor', ?, 1)", [ids.ger]);
    await lead('FV viejo vendido ahora', 'vendido', ids.a, '2025-02-01 10:00:00', '2026-12-10 10:00:00');
    await lead('FV viejo vendido antes', 'vendido', ids.a, '2025-02-01 10:00:00', '2025-03-10 10:00:00');
    await lead('FV viejo en curso', 'interesado', ids.a, '2025-02-01 10:00:00');
    await lead('FV entrega', 'interesado', cuenta, '2026-12-10 10:00:00'); await lead('FV entrega vieja', 'interesado', cuenta, '2025-02-01 10:00:00');
    const id = await cargar({ cabeza_id: ids.sup, nombre: 'ventas', destino_slug: N2.slug, usuarios: [ids.sup, ids.a, ids.b], opciones: { desde: '2026-12-01', inactivos: 'repartir', entregan: [cuenta] } });
    const sc = await cargar({ cabeza_id: ids.ger, nombre: 'primero', destino_slug: N2.slug, usuarios: [ids.ger], opciones: { desde: '2026-12-01', primero: true } });
    const r = await llamar('post', `/destino/${N2.slug}/ejecutar`).send({ confirmacion: N2.slug });
    assert.equal(r.body.pases[0], sc, JSON.stringify(r.body));
    const p = await E.esperar(async () => { const x = await uno(id); return ['pasado', 'error'].includes(x.estado) ? x : null; }, { cada: 100, ms: 20000 });
    assert.equal(p.estado, 'pasado', JSON.stringify(p.resultado));
    const l = await E.enBase(N2, "SELECT l.nombre, l.estado, u.email, DATE_FORMAT(l.vendido_at, '%Y-%m-%d') d FROM leads l JOIN users u ON u.id = l.assigned_to WHERE l.nombre LIKE 'FV %' ORDER BY l.nombre");
    assert.deepEqual(l.map((x) => [x.nombre, x.estado, x.d]), [['FV entrega', 'rellamado', null], ['FV viejo vendido ahora', 'vendido', '2026-12-10']]);
    assert.ok(['Ana', 'Beto'].includes(l[0].email)); assert.equal(await contar(N2, 'users', "email = 'datos'"), 0);
    // El equipo muestra las ventas con el mismo criterio
    const eq = (await llamar('get', '/origenes/goldplan/equipos?desde=2026-12-01')).body.equipos.find((x) => x.cabeza_id === ids.sup);
    assert.equal(eq.usuarios.find((u) => u.id === ids.a).vendidos, 1);
    for (const x of [id, sc]) { assert.equal((await llamar('post', `/${x}/deshacer`).send({ confirmacion: N2.slug, forzar: true })).status, 200); assert.equal((await llamar('delete', `/${x}`)).status, 200); }
    assert.equal((await llamar('post', `/${pB}/deshacer`).send({ confirmacion: N2.slug, forzar: true })).status, 200);
    await enV("DELETE FROM leads WHERE nombre LIKE 'FV %'"); await enV('UPDATE users SET active = 0 WHERE id = ?', [cuenta]);
  });

  it('Excel: baja con todos los equipos, se lee completo y marca lo que no entiende', async () => {
    const ExcelJS = require('exceljs');
    const baja = await llamar('get', '/excel').buffer(true).parse((res, cb) => { const b = []; res.on('data', (x) => b.push(x)); res.on('end', () => cb(null, Buffer.concat(b))); });
    assert.equal(baja.status, 200);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(baja.body);
    const ws = wb.getWorksheet('Equipos');
    const fila = (n) => { let f; ws.eachRow((r, i) => { if (i > 1 && String(r.getCell(3).value).startsWith(n)) f = r; }); return f; };
    const f = fila('Sup Uno');
    assert.equal(f.getCell(6).value, 'Sí'); assert.equal(f.getCell(7).value, N1.slug);
    const subir = async () => (await llamar('post', '/excel').attach('archivo', Buffer.from(await wb.xlsx.writeBuffer()), 'e.xlsx')).body;
    // Dividir: la misma fila dos veces, con distinta gente
    const copia = ws.addRow(f.values.slice(1)); copia.getCell(7).value = N2.slug; copia.getCell(9).value = 'Caro'; copia.getCell(8).value = 'Dueño';
    const mal = ws.addRow(f.values.slice(1)); mal.getCell(6).value = 'quizás';
    const mal2 = ws.addRow(f.values.slice(1)); mal2.getCell(8).value = 'Nadie Conocido'; mal2.getCell(9).value = 'Caro';
    let r = await subir();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.errores.length, 2, JSON.stringify(r.errores));
    assert.match(r.errores.map((x) => x.motivo).join(), /Sí o No/); assert.match(r.errores.map((x) => x.motivo).join(), /no pasa a/);
    const ps = (await llamar('get', '')).body.pases;
    assert.deepEqual(ps.filter((p) => p.destino_slug === N2.slug && p.estado === 'borrador').map((p) => p.usuarios), [[ids.c]]);
    // Leerlo otra vez no duplica
    const n = ps.length; await subir();
    assert.equal((await llamar('get', '')).body.pases.length, n);
    r = await llamar('post', '/excel').attach('archivo', Buffer.from('no es un excel'), 'x.xlsx');
    assert.equal(r.status, 400);
  });

  it('todo queda en Auditoría, sin claves', async () => {
    const r = await request(srv.base).get('/api/superadmin/auditoria?limit=300').set('Authorization', `Bearer ${sa}`);
    const a = r.body.eventos.map((e) => e.accion);
    for (const x of ['pase_cargar', 'pase_hecho', 'pase_deshacer', 'pase_error', 'pase_excel_leer']) assert.ok(a.includes(x), x);
    assert.ok(!/\$2b\$|mysql:/.test(JSON.stringify(r.body)));
    assert.ok(ownerNuevo);
  });
});
