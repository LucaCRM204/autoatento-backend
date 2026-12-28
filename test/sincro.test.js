/**
 * Lo que siguió pasando en el CRM viejo después del pase (services/pase/sincro.js) y la guardia que lo corre:
 * trae lo hecho en el viejo, no pisa lo del nuevo, rescata leads sin repetir, cierra ingresos reversible y corre una sola vez.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

describe('sincronización con el CRM viejo', () => {
  let E; let V; let N; let sincro; let origen; let ids; let corte; const L = {};
  const v = (sql, p) => E.enBase(V, sql, p);
  const n = (sql, p) => E.enBase(N, sql, p);
  const nuevo = async (k) => (await n("SELECT l.* FROM pase_mapa m JOIN leads l ON l.id = m.destino_id WHERE m.tabla = 'leads' AND m.origen_id = ?", [String(L[k])]))[0];
  const uN = async (k) => Number((await n("SELECT destino_id d FROM pase_mapa WHERE tabla = 'users' AND origen_id = ?", [String(ids[k])]))[0].d);
  const lead = async (k, quien, estado = 'contactado', marca = 'fiat', tel = null, cuando = '2026-11-02 10:00:00') => {
    L[k] = (await v("INSERT INTO leads (nombre, telefono, marca, modelo, estado, assigned_to, created_at, updated_at, last_status_change, notas) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '')", [k, tel, marca, marca === 'fiat' ? 'Cronos' : 'Amarok', estado, quien, cuando, cuando, cuando])).insertId;
  };
  const HOY = "NOW()";

  before(async () => {
    E = require('../testing/entorno');
    await E.preparar();
    V = await E.crearTenant('sviejo', { modulos: { multi_marca: true } });
    N = await E.crearTenant('snuevo', { modulos: { multi_marca: true }, config: { marcas: ['fiat', 'peugeot'], marca_default: 'fiat', vuelve_dias: 30 } });
    for (const d of [V, N]) for (const t of ['agent_actions', 'wa_messages', 'tareas_asignadas', 'recordatorios', 'alertas', 'notas_internas', 'lead_history', 'leads']) await E.enBase(d, `DELETE FROM ${t}`);
    await n('DELETE FROM users WHERE role_id <> 1'); await v('UPDATE users SET active = 0 WHERE role_id <> 1');
    const u = async (name, rol, jefe) => (await v('INSERT INTO users (name, email, password, role, reportsTo, active) VALUES (?, ?, ?, ?, ?, 1)', [name, `s.${name}`, `$2b$08$${'a'.repeat(53)}`, rol, jefe])).insertId;
    ids = {}; ids.sup = await u('Sup', 'supervisor', V.ids.owner); ids.ana = await u('Ana', 'vendedor', ids.sup); ids.beto = await u('Beto', 'vendedor', ids.sup);
    ids.sup2 = await u('Sup2', 'supervisor', V.ids.owner); ids.caro = await u('Caro', 'vendedor', ids.sup2); ids.queda = await u('Queda', 'vendedor', ids.sup2);
    await lead('a', ids.ana); await lead('b', ids.ana); await lead('c', ids.beto); await lead('d', ids.beto); await lead('r', ids.ana, 'rellamado');
    origen = require('../services/pase/origen'); sincro = require('../services/pase/sincro');
    await origen.guardar('goldplan', V.dbUrl);
    // El pase: Sup, Ana, Beto, Sup2 y Caro. Queda sigue en el viejo
    const pase = require('../services/pase/pase'); const { getControlPool } = require('../tenancy/control');
    const [r] = await getControlPool().query("INSERT INTO pases (destino_slug, origen, cabeza_id, nombre, usuarios, opciones, depende_de) VALUES (?, 'goldplan', ?, 'S', ?, ?, ?)",
      [N.slug, ids.sup, JSON.stringify([ids.sup, ids.ana, ids.beto, ids.sup2, ids.caro]), JSON.stringify({ desde: '2026-01-01' }), JSON.stringify({ tipo: 'dueno' })]);
    await pase.ejecutar(await pase.obtener(r.insertId));
    assert.equal((await n('SELECT COUNT(*) c FROM leads'))[0].c, 4);
    corte = new Date(Date.now() - 3600e3).toISOString().slice(0, 19).replace('T', ' ');
  });
  after(async () => { if (E) await E.limpiar(); });

  it('ver no cambia nada', async () => {
    await v(`UPDATE leads SET estado = 'interesado', last_status_change = ${HOY} WHERE id = ?`, [L.a]);
    const antes = (await n('CHECKSUM TABLE leads, pase_mapa')).map((x) => x.Checksum);
    const r = await sincro.sincronizar(N.slug, { ver: true, corte });
    assert.equal(r.origenes[0].leads.actualizados, 1);
    assert.deepEqual((await n('CHECKSUM TABLE leads, pase_mapa')).map((x) => x.Checksum), antes);
  });

  it('trae estados, notas, reasignaciones y leads nuevos; si se tocó en el nuevo, vale el nuevo y queda anotado', async () => {
    await v('UPDATE leads SET assigned_to = ? WHERE id = ?', [ids.beto, L.b]);
    await v("INSERT INTO notas_internas (lead_id, texto, usuario, user_id) VALUES (?, 'nota en el viejo', 'Ana', ?)", [L.a, ids.ana]);
    await v("UPDATE leads SET estado = 'perdido' WHERE id = ?", [L.c]);
    await n("UPDATE leads SET estado = 'interesado' WHERE id = ?", [(await nuevo('c')).id]);
    await v('UPDATE leads SET assigned_to = ? WHERE id = ?', [ids.queda, L.d]); // a quien no pasó
    await v(`UPDATE leads SET estado = 'nuevo', last_status_change = ${HOY} WHERE id = ?`, [L.r]); // no había pasado
    const ahora = new Date(Date.now() - 60e3).toISOString().slice(0, 19).replace('T', ' ');
    await lead('e', ids.ana, 'contactado', 'fiat', '1155550001', ahora); await lead('vw', ids.ana, 'contactado', 'vw', null, ahora); await lead('q', ids.queda, 'contactado', 'fiat', null, ahora);
    const dBeto = await uN('beto');
    const o = (await sincro.sincronizar(N.slug, { corte })).origenes[0];
    assert.equal(o.leads.creados, 2); // e y r
    assert.equal((await nuevo('a')).estado, 'interesado'); assert.equal(Number((await nuevo('b')).assigned_to), dBeto);
    assert.equal((await nuevo('c')).estado, 'interesado'); assert.equal(Number((await nuevo('d')).assigned_to), dBeto);
    assert.equal((await nuevo('r')).estado, 'nuevo'); assert.equal((await nuevo('e')).telefono, '1155550001');
    assert.equal(await nuevo('vw'), undefined); assert.equal(await nuevo('q'), undefined);
    assert.equal((await n("SELECT COUNT(*) c FROM notas_internas WHERE texto = 'nota en el viejo' AND lead_id = ?", [(await nuevo('a')).id]))[0].c, 1);
    assert.deepEqual(o.registro.filter((x) => x.que === 'vale_el_nuevo').map((x) => [x.viejo, x.estado_viejo, x.estado_nuevo]), [[L.c, 'perdido', 'interesado']]);
    assert.equal(o.registro.find((x) => x.viejo === L.a).antes.estado, 'contactado');
    assert.ok(o.fuera.some((x) => x.que === 'otra_marca' && x.viejo === L.vw) && o.fuera.some((x) => x.que === 'reasignado_a_quien_no_paso' && x.viejo === L.d));
  });

  it('repetir no duplica', async () => {
    const cuenta = async () => (await n('SELECT (SELECT COUNT(*) FROM leads) l, (SELECT COUNT(*) FROM notas_internas) a, (SELECT COUNT(*) FROM lead_history) h'))[0];
    const antes = await cuenta(); const o = (await sincro.sincronizar(N.slug, { corte })).origenes[0];
    assert.equal(o.leads.creados + o.leads.actualizados, 0); assert.deepEqual(await cuenta(), antes);
  });

  it('rescata una sola vez lo que entra al viejo, con aviso al vendedor; el inactivo no recibe', async () => {
    const ahora = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await lead('f', ids.ana, 'nuevo', 'fiat', '1155550002', ahora); await lead('g', ids.beto, 'nuevo', 'fiat', '1155550003', ahora); await lead('h', ids.queda, 'nuevo', 'fiat', '1155550004', ahora);
    await n('UPDATE users SET active = 0 WHERE id = ?', [await uN('beto')]);
    const r = await sincro.rescatar(N.slug, corte);
    assert.deepEqual(r.map((x) => x.viejo).sort(), [L.f, L.g].sort());
    assert.equal(Number((await nuevo('f')).assigned_to), await uN('ana')); assert.equal(Number((await nuevo('g')).assigned_to), await uN('ana'));
    assert.ok((await n('SELECT COUNT(*) c FROM alertas WHERE lead_id = ?', [(await nuevo('f')).id]))[0].c >= 1);
    assert.equal((await sincro.rescatar(N.slug, corte)).length, 0);
    // después lo trabajan en el viejo: la sincronización lo actualiza
    await v("UPDATE leads SET estado = 'contactado' WHERE id = ?", [L.f]);
    await sincro.sincronizar(N.slug, { corte });
    assert.equal((await nuevo('f')).estado, 'contactado'); assert.equal(Number((await nuevo('g')).assigned_to), await uN('ana'));
    await n('UPDATE users SET active = 1 WHERE id = ?', [await uN('beto')]);
  });

  it('sin modelo, la marca que el viejo pone sola no lo deja afuera; una marca que no se trabaja queda anotada', async () => {
    const ahora = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await lead('sm', ids.ana, 'nuevo', 'vw', '1155550011', ahora); await v("UPDATE leads SET modelo = 'No definido' WHERE id = ?", [L.sm]);
    await lead('am', ids.ana, 'nuevo', 'vw', '1155550012', ahora);
    const fuera = []; const r = await sincro.rescatar(N.slug, corte, fuera);
    assert.deepEqual(r.map((x) => x.viejo), [L.sm]); assert.deepEqual(fuera.map((x) => x.viejo), [L.am]);
    const l = await nuevo('sm'); assert.equal(l.marca, null); assert.equal(Number(l.assigned_to), await uN('ana'));
  });

  it('lo que pide el cliente: no cuenta el usado que entrega', () => {
    const { pedidas } = require('../services/pase/vw'); const p = (...m) => [...pedidas(m.map((t) => (t.startsWith('>') ? { entra: false, texto: t } : { entra: true, texto: t })))].sort().join();
    assert.equal(p('Hola, quiero info de la Amarok'), 'vw'); assert.equal(p('Una T-Cross', '>¿Tenés un usado para entregar?', 'Fiat Palio'), 'vw');
    assert.equal(p('Tera', 'Tengo un gol 2013 y un Fiat Uno'), 'vw'); assert.equal(p('Nivus', 'Peugeot 408 feline 2.0 2011 . 256.000 kilómetros'), 'vw');
    assert.equal(p('Amarok 2008'), 'vw'); assert.equal(p('Taos o un Cronos'), 'fiat,vw'); assert.equal(p('Polo', 'y Corolla tenés?'), 'otra,vw');
    assert.equal(p('Hola', '¿Dónde están?'), ''); assert.equal(p('Un 2008 0km'), 'peugeot'); assert.equal(p('Virtus 2026'), 'vw');
  });

  it('VW por los números de GoldPlan: a ALRA por turnos y con aviso; con otra marca o sin marca queda en GoldPlan', async () => {
    const vw = require('../services/pase/vw'); const X = await E.crearTenant('salra', { config: { marcas: ['vw'], marca_default: 'vw', vuelve_dias: 30 } });
    const x = (sql, pr) => E.enBase(X, sql, pr); const eq = [X.ids.v1, X.ids.v2].map(Number);
    const [{ reportsTo: jefe }] = await x('SELECT reportsTo FROM users WHERE id = ?', [eq[0]]); await x('UPDATE users SET reportsTo = ? WHERE id IN (?)', [jefe, eq]);
    const cfg = { ...vw.CFG, crm: N.slug, hacia: X.slug, equipo: jefe, viejas: { sup_1: '1666' }, nuevas: { sup_9: '1666' } };
    const hace = (m) => new Date(Date.now() - m * 60e3).toISOString().slice(0, 19).replace('T', ' ');
    const charla = async (f, linea, tel, min, ...t) => { for (const m of t) await f('INSERT INTO wa_messages (session_id, phone, direction, message, created_at) VALUES (?, ?, ?, ?, NOW() - INTERVAL ? MINUTE)', [linea, `549${tel}`, 'in', m, min]); };
    const caso = async (k, tel, modelo, min, ...t) => { await lead(k, ids.ana, 'nuevo', 'vw', tel, hace(min)); await v('UPDATE leads SET modelo = ?, created_at = NOW() - INTERVAL ? MINUTE WHERE id = ?', [modelo, min, L[k]]); await charla(v, 'sup_1', tel, min, ...t); };
    await caso('w1', '1155551001', 'Amarok', 12, 'Quiero una Amarok'); await caso('w2', '1155551002', 'No definido', 12, 'Info de la Taos'); await caso('w3', '1155551003', 'Nivus', 12, 'Nivus o un Cronos');
    await caso('w4', '1155551004', 'No definido', 12, 'Hola'); await caso('w5', '1155551005', 'Tera', 1, 'Busco una Tera');
    const vuelta = async () => { const a = await vw.derivar(corte, cfg); const fuera = []; await sincro.rescatar(N.slug, corte, fuera, a); return { a, fuera: fuera.map((y) => y.viejo) }; };
    let r = await vuelta();
    assert.deepEqual(r.a.derivados.map((y) => y.viejo).sort(), [L.w1, L.w2].sort()); assert.ok(!r.fuera.some((y) => [L.w1, L.w2, L.w3, L.w5].includes(y)));
    const enX = await x("SELECT l.id, l.assigned_to a, l.notas, (SELECT COUNT(*) FROM alertas z WHERE z.lead_id = l.id AND z.user_id = l.assigned_to) al FROM leads l JOIN pase_mapa m ON m.tabla = 'leads' AND m.destino_id = l.id");
    assert.equal(enX.length, 2); assert.equal(new Set(enX.map((y) => Number(y.a))).size, 2); assert.ok(enX.every((y) => eq.includes(Number(y.a)) && y.al >= 1 && /…1666/.test(y.notas)));
    assert.equal(await nuevo('w1'), undefined); assert.equal((await nuevo('w3')).marca, 'fiat'); assert.equal((await nuevo('w4')).marca, null); assert.equal(await nuevo('w5'), undefined);
    assert.equal((await vuelta()).a.derivados.length, 0); // no repite
    // el que no había dicho marca la dice después: nadie lo tocó, pasa a ALRA y en GoldPlan queda anotado
    await charla(v, 'sup_1', '1155551004', 6, 'Me interesa el Polo'); r = await vuelta();
    assert.deepEqual(r.a.derivados.map((y) => y.viejo), [L.w4]); const g = await nuevo('w4'); assert.equal(g.estado, 'perdido'); assert.match(g.notas, /Pasó a ALRA/);
    // con el número ya en el bot nuevo; el que tomó un vendedor no se mueve
    const alta = async (tel) => (await n("INSERT INTO leads (nombre, telefono, modelo, estado, assigned_to, created_at) VALUES ('Nuevo', ?, 'Consultando...', 'nuevo', ?, NOW() - INTERVAL 12 MINUTE)", [`549${tel}`, await uN('ana')])).insertId;
    const n1 = await alta('1155551006'); const n2 = await alta('1155551007'); await charla(n, 'sup_9', '1155551006', 12, 'Una Saveiro'); await charla(n, 'sup_9', '1155551007', 12, 'Una Saveiro');
    await n("INSERT INTO notas_internas (lead_id, texto, usuario, user_id) VALUES (?, 'lo llamo', 'Ana', ?)", [n2, await uN('ana')]);
    r = await vuelta(); assert.deepEqual(r.a.derivados.map((y) => [y.origen, y.viejo]), [['crm-goldplan', n1]]);
    assert.deepEqual((await n('SELECT estado FROM leads WHERE id IN (?, ?) ORDER BY id', [n1, n2])).map((y) => y.estado), ['perdido', 'nuevo']);
  });

  it('las noches: una por día a las 20 de Argentina hasta el 4/1, y no reabre ni cierra ingresos', async () => {
    const { TAREAS, sincronizarNoche } = require('../services/guardia');
    assert.equal(new Set(TAREAS.map((t) => t.nombre)).size, 8);
    for (const t of TAREAS) assert.equal(new Date(t.a).getUTCHours(), 23);
    assert.equal(new Date(TAREAS.at(-1).a).toISOString(), '2027-01-04T23:00:00.000Z');
    const s0 = sincro.CORTE[N.slug]; sincro.CORTE[N.slug] = corte;
    await v("UPDATE leads SET estado = 'interesado' WHERE id = ?", [L.e]); const antes = await v('CHECKSUM TABLE users');
    const r = await sincronizarNoche({}, 'sincro_prueba', [N.slug]);
    assert.equal(r.ok, true); assert.equal(r.crms[N.slug].creados, 0); assert.ok(r.crms[N.slug].actualizados >= 1); assert.equal((await nuevo('e')).estado, 'interesado'); assert.equal((await nuevo('sm')).marca, null);
    assert.deepEqual(await v('CHECKSUM TABLE users'), antes);
    if (s0) sincro.CORTE[N.slug] = s0; else delete sincro.CORTE[N.slug];
  });

  it('cierra el ingreso solo de quienes pasaron y no tienen gente que no pasó; se deshace y no toca leads ni active', async () => {
    const { cerrar, quedan } = await sincro.aCerrar('goldplan', [N.slug]);
    assert.deepEqual(cerrar.map((x) => x.id).sort((a, b) => a - b), [ids.sup, ids.ana, ids.beto, ids.caro]);
    assert.deepEqual(quedan.map((x) => x.id), [ids.sup2]);
    const foto = async () => JSON.stringify([await v('CHECKSUM TABLE leads'), await v('SELECT id, active, password FROM users ORDER BY id')]);
    const antes = await foto(); const lista = cerrar.map((x) => x.id);
    assert.equal(await origen.ingreso('goldplan', lista), 4); assert.equal(await origen.ingreso('goldplan', lista), 0);
    const [a] = await v('SELECT password, active FROM users WHERE id = ?', [ids.ana]);
    assert.equal(await require('bcrypt').compare('x', a.password), false); assert.ok(a.password.startsWith(origen.CERRADO)); assert.equal(a.active, 1);
    assert.ok(!(await v('SELECT password FROM users WHERE id = ?', [ids.queda]))[0].password.startsWith(origen.CERRADO));
    await sincro.sincronizar(N.slug, { corte }); // con el ingreso cerrado, la clave del nuevo sigue sirviendo
    assert.ok((await n('SELECT password FROM users WHERE id = ?', [await uN('ana')]))[0].password.startsWith('$2b$'));
    assert.equal(await origen.ingreso('goldplan', lista, true), 4); assert.equal(await foto(), antes);
  });

  it('la tarea con hora corre a su hora, una sola vez aunque haya dos servidores, y reintenta si falla', async () => {
    const { tareas } = require('../services/guardia'); let veces = 0; const a = Date.now();
    const t = [{ nombre: `prueba_${a}`, a, titulo: 'Prueba', fn: async () => { veces += 1; await new Promise((r) => setTimeout(r, 200)); return { ok: veces > 1 }; } }];
    await tareas(a - 1000, t); assert.equal(veces, 0);
    await Promise.all([tareas(a, t), tareas(a, t)]); assert.equal(veces, 1);
    await tareas(a + 60e3, t); assert.equal(veces, 1);
    await tareas(a + 6 * 60e3, t); assert.equal(veces, 2);
    await tareas(a + 20 * 60e3, t); assert.equal(veces, 2);
  });
});
