/**
 * Lo que siguió pasando en los CRMs viejos después del pase del 26/12/2026.
 *   sincronizar(slug)  trae al nuevo lo que hicieron en el viejo quienes ya pasaron: leads, notas, estados, reasignaciones y scoring.
 *                      Lo que también se tocó en el nuevo no se pisa: vale el nuevo y queda anotado.
 *   rescatar(slug)     leads que siguen entrando al viejo para alguien que ya pasó: se cargan en el nuevo y se avisa al vendedor.
 *                      Los de una marca que ese CRM no trabaja no se cargan: quedan en `fuera`.
 *   aCerrar(clave)     a quiénes se les cierra el ingreso al viejo (y a quiénes no, y por qué).
 * Los viejos se leen en solo lectura. Todo lo agregado queda en pase_mapa con pase_id 2000 o más.
 */
const origen = require('./origen');
const { real, trabaja, porModelo } = require('./marcas');
const { tenantDestino, abrirDestino, int: I } = require('./pase');
const { runWithTenant } = require('../../tenancy/context');

const CORTE = { fiat: '2026-12-26 15:41:00', peugeot: '2026-12-26 15:47:00', pergamino: '2026-12-26 15:50:30', motos: '2026-12-26 15:54:00', goldplan: '2026-12-26 15:59:30', alra: '2026-12-26 16:08:00' };
const CRMS = Object.keys(CORTE);
const PASAN = [...origen.PASAN, 'no_contesta_1', 'no_contesta_2', 'no_contesta_3'];
const PASE = 2000;
const usuariosDe = async (dst) => (await dst.query(
  `SELECT m.origen, m.origen_id, m.destino_id, u.name, u.active, u.role_id, u.reportsTo FROM pase_mapa m JOIN users u ON u.id = m.destino_id WHERE m.tabla = 'users'`))[0];

/** Ids de leads con algo nuevo desde el corte. */
async function conMovimiento(src, perfil, corte) {
  const ids = new Set(); const nuevos = new Set();
  const sumar = async (sql, p, a = ids) => { for (const x of (await src.query(sql, p))[0]) if (x.id != null) { ids.add(Number(x.id)); a.add(Number(x.id)); } };
  await sumar('SELECT id FROM leads WHERE updated_at >= ? OR created_at >= ?', [corte, corte], nuevos);
  for (const [t, f] of [['notas_internas', 'timestamp'], ['lead_history', 'created_at'], ['recordatorios', 'created_at'], ['tareas_asignadas', 'created_at'], ['call_logs', 'created_at'], ['ventas_scoring', 'updated_at']]) {
    const a = perfil.tablas?.[t] || {}; const de = a.de === undefined ? t : a.de;
    if (de && await origen.hayTabla(src, de)) await sumar(`SELECT DISTINCT lead_id id FROM \`${de}\` WHERE \`${a.columnas?.[f] || f}\` >= ?`, [corte], t === 'lead_history' ? nuevos : ids);
  }
  for (const t of ['scoring_notas', 'scoring_mensajes']) if (await origen.hayTabla(src, t) && await origen.hayTabla(src, 'ventas_scoring')) await sumar(`SELECT DISTINCT v.lead_id id FROM ${t} x JOIN ventas_scoring v ON v.id = x.venta_id WHERE x.created_at >= ?`, [corte]);
  return { ids, nuevos };
}

async function reunir(src, dst, perfil, p, t, us, corte, fuera) {
  const todos = await origen.usuarios(src, perfil);
  const porId = new Map(todos.map((u) => [u.id, u]));
  const U = new Map(us.map((x) => [Number(x.origen_id), x]));
  const viejoDe = new Map(us.map((x) => [Number(x.destino_id), Number(x.origen_id)]));
  const mapaLeads = await I.mapaDe(dst, p.origen, 'leads');
  const mov = await conMovimiento(src, perfil, corte);
  const leads = [];
  const ids = [...mov.ids];
  for (let i = 0; i < ids.length; i += 500) leads.push(...(await src.query('SELECT * FROM leads WHERE id IN (?)', [ids.slice(i, i + 500)]))[0]);
  const actuales = new Map();
  const mapeados = leads.map((l) => mapaLeads.get(String(l.id))?.destino_id).filter(Boolean);
  for (let i = 0; i < mapeados.length; i += 500) for (const x of (await dst.query('SELECT id, assigned_to FROM leads WHERE id IN (?)', [mapeados.slice(i, i + 500)]))[0]) actuales.set(Number(x.id), x);
  const tels = new Map();
  for (const x of (await dst.query('SELECT id, telefono FROM leads WHERE telefono IS NOT NULL'))[0]) { const k = I.tel10(x.telefono); if (k) tels.set(k, Number(x.id)); }
  const ventas = await origen.fechasDeVenta(src, leads.filter((l) => l.estado === 'vendido'));
  const turnos = new Map();
  /** Si en el nuevo esa persona está inactiva, va por turnos a otro activo de su mismo jefe. */
  const activo = (id) => {
    const u = U.get(id);
    if (u.active) return id;
    const eq = us.filter((x) => x.active && Number(x.role_id) === 5 && x.reportsTo === u.reportsTo);
    if (!eq.length) return id;
    const n = turnos.get(u.reportsTo) || 0; turnos.set(u.reportsTo, n + 1);
    return Number(eq[n % eq.length].origen_id);
  };
  const pasan = []; const ordenados = leads.sort((a, b) => b.id - a.id); // de un mismo teléfono queda el más nuevo
  for (const l of ordenados) {
    const id = Number(l.id); const ya = mapaLeads.get(String(id)); const dueno = Number(l.assigned_to) || null;
    const v = porId.get(dueno) || { id: dueno, name: null, marcas: null, reportsTo: null };
    const m = real(l, { perfil, marcasVendedor: v.marcas });
    const x = { ...l, id, vendedor: v, marcaReal: m.como === 'dudosa' ? null : m.marca, como: m.como, asignar: dueno };
    if (l.estado === 'vendido') { x.vendido_at = ventas.get(id); x.vendido_por = I.nombreDe(p, v); }
    if (ya) {
      if (!trabaja(t.config, x.marcaReal)) x.marcaReal = null; // conserva la marca que tiene en el nuevo
      if (U.has(dueno) && !U.get(dueno).active) x.asignar = viejoDe.get(Number(actuales.get(ya.destino_id)?.assigned_to)) ?? dueno; // no vuelve a un inactivo
      if (!U.has(dueno)) { // en el viejo quedó en manos de alguien que no pasó: sigue con quien lo tiene en el nuevo
        const a = actuales.get(ya.destino_id);
        x.asignar = viejoDe.get(Number(a?.assigned_to)) ?? null;
        if (a && dueno) fuera.push({ que: 'reasignado_a_quien_no_paso', viejo: id, id: ya.destino_id, a: v.name });
        if (!x.asignar) continue;
      }
      pasan.push(x); continue;
    }
    if (!U.has(dueno)) continue;
    const no = (que, extra) => fuera.push({ que, viejo: id, nombre: l.nombre, estado: l.estado, vendedor: v.name, ...extra });
    if (!mov.nuevos.has(id)) { no('lead_que_no_habia_pasado'); continue; }
    if (!PASAN.includes(l.estado || 'nuevo')) { no('estado_que_no_pasa'); continue; }
    if (m.como === 'dudosa') { no('marca_dudosa'); continue; }
    if (!trabaja(t.config, m.marca)) { no('otra_marca', { marca: m.marca }); continue; }
    const k = I.tel10(l.telefono);
    if (k && tels.has(k)) { no('telefono_ya_esta', { id: tels.get(k) }); continue; }
    if (k) tels.set(k, -1);
    if (l.estado !== 'vendido') x.asignar = activo(dueno);
    pasan.push(x);
  }
  pasan.sort((a, b) => a.id - b.id);
  const idsU = new Set(U.keys());
  return { pasan, porId, todos, ids: idsU, usuariosPasan: todos.filter((u) => idsU.has(u.id)), mapaLeads, op: {} };
}

/** Los rescatados no tienen huella: si nadie los tocó en el nuevo, se les pone para que se puedan actualizar. */
async function ponerHuellas(dst, org) {
  const [r] = await dst.query(`SELECT l.*, m.origen_id oid FROM pase_mapa m JOIN leads l ON l.id = m.destino_id
     WHERE m.origen = ? AND m.tabla = 'leads' AND m.huella IS NULL AND m.creado = 1 AND l.estado = 'nuevo'
       AND NOT EXISTS (SELECT 1 FROM lead_history h WHERE h.lead_id = l.id) AND NOT EXISTS (SELECT 1 FROM notas_internas n WHERE n.lead_id = l.id)`, [org]);
  for (const x of r) await dst.query("UPDATE pase_mapa SET huella = ? WHERE origen = ? AND tabla = 'leads' AND origen_id = ?", [I.huella(x), org, x.oid]);
}

/** Ventas de scoring que ya habían pasado y siguieron cambiando en el viejo. */
async function ventas(src, dst, org, us, corte, registro) {
  if (!await origen.hayTabla(src, 'ventas_scoring') || !await origen.hayTabla(dst, 'ventas_scoring')) return 0;
  const mapa = await I.mapaDe(dst, org, 'ventas_scoring');
  const U = new Map(us.map((x) => [Number(x.origen_id), Number(x.destino_id)]));
  const [cols] = await dst.query("SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ventas_scoring' AND EXTRA NOT LIKE '%GENERATED%' OR (TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ventas_scoring' AND COLUMN_NAME = 'updated_at')");
  const usar = cols.map((x) => x.c).filter((c) => !['id', 'lead_id', 'created_at'].includes(c));
  const [r] = await src.query('SELECT * FROM ventas_scoring WHERE updated_at >= ?', [corte]);
  let n = 0;
  for (const v of r) {
    const m = mapa.get(String(v.id)); if (!m) continue;
    const [[a]] = await dst.query('SELECT * FROM ventas_scoring WHERE id = ?', [m.destino_id]);
    if (!a || m.pase_id >= PASE) continue; // entró recién, ya está al día
    const cambios = {};
    for (const c of usar) {
      if (v[c] === undefined || a[c] === undefined) continue;
      const val = /(_id|_por)$/.test(c) && v[c] != null && /^\d+$/.test(String(v[c])) ? U.get(Number(v[c])) ?? a[c] : v[c];
      if (String(val ?? '') !== String(a[c] ?? '')) cambios[c] = val;
    }
    const ks = Object.keys(cambios).filter((c) => c !== 'updated_at');
    if (!ks.length) continue;
    if (String(a.updated_at) >= corte) { registro.push({ que: 'scoring_vale_el_nuevo', id: a.lead_id, venta: a.id, estado_nuevo: a.estado, estado_viejo: v.estado }); continue; }
    registro.push({ que: 'scoring_actualizado', id: a.lead_id, venta: a.id, antes: Object.fromEntries(ks.map((c) => [c, a[c]])) });
    const todas = Object.keys(cambios);
    await dst.query(`UPDATE ventas_scoring SET ${todas.map((c) => `\`${c}\` = ?`).join(', ')} WHERE id = ?`, [...todas.map((c) => cambios[c]), a.id]);
    n += 1;
  }
  return n;
}

class SoloVer extends Error {}
/** ver: hace todo dentro de la transacción y la descarta: muestra exactamente lo que haría. */
async function sincronizar(slug, { ver = false, corte = CORTE[slug] } = {}) {
  const t = await tenantDestino(slug);
  const dst = await abrirDestino(t);
  const out = { slug, origenes: [] };
  try {
    return await I.conCandado(dst, slug, async () => {
      const us = await usuariosDe(dst);
      const claves = [...new Set(us.map((x) => x.origen))];
      try {
        await I.enTransaccion(dst, async () => {
          for (const [i, k] of claves.entries()) {
            const mios = us.filter((x) => x.origen === k);
            const p = { id: PASE + Math.max(0, CRMS.indexOf(slug)) * 10 + i, origen: k, destino_slug: slug, usuarios: mios.map((x) => Number(x.origen_id)), opciones: {}, depende_de: null };
            const registro = []; const fuera = [];
            await ponerHuellas(dst, k);
            const r = await origen.leer(k, async (src, perfil) => {
              const d = await reunir(src, dst, perfil, p, t, mios, corte, fuera);
              const c = await I.copiar(src, dst, perfil, p, t, { reunido: d, registro });
              if (c.usuarios.creados) throw new Error('creó usuarios');
              c.ventas = await ventas(src, dst, k, mios, corte, registro);
              return c;
            });
            // Recordatorios que ya vencieron: quedan como avisados, para que no salten todos juntos
            await dst.query(`INSERT INTO alertas (user_id, type, message, lead_id, related_id, timestamp, is_read)
               SELECT l.assigned_to, 'recordatorio', LEFT(CONCAT('⏰ ', COALESCE(r.descripcion, '')), 300), r.lead_id, r.id, NOW(), 1
                 FROM recordatorios r JOIN pase_mapa m ON m.tabla = 'recordatorios' AND m.destino_id = r.id AND m.pase_id = ? JOIN leads l ON l.id = r.lead_id
                WHERE r.completado = 0 AND l.assigned_to IS NOT NULL AND TIMESTAMP(r.fecha, r.hora) <= NOW() - INTERVAL 3 HOUR AND TIMESTAMP(r.fecha, r.hora) > NOW() - INTERVAL 52 HOUR`, [p.id]);
            out.origenes.push({ origen: k, leads: r.leads, filas: r.filas, ventas: r.ventas, totales: r.totales.length, registro, fuera });
          }
          if (ver) throw new SoloVer();
        });
      } catch (e) { if (!(e instanceof SoloVer)) throw e; }
      return out;
    });
  } finally { await dst.end().catch(() => {}); }
}

/** Leads que entraron al viejo para alguien que ya pasó. Devuelve los cargados. */
async function rescatar(slug, desde = CORTE[slug], fuera = null, { saltar = null, marcas = null } = {}) {
  const t = await tenantDestino(slug);
  const dst = await abrirDestino(t);
  const q = async (s, p) => (await dst.query(s, p))[0];
  const out = [];
  try {
    await I.conCandado(dst, slug, async () => { // nunca a la vez que una sincronización
    const us = await usuariosDe(dst);
    for (const k of new Set(us.map((x) => x.origen))) {
      const U = new Map(us.filter((x) => x.origen === k).map((x) => [Number(x.origen_id), x]));
      const [leads, perfil] = await origen.leer(k, async (src, pf) => [(await src.query('SELECT * FROM leads WHERE created_at >= ? AND assigned_to IN (?)', [desde, [...U.keys()]]))[0], pf]);
      for (const l of leads) {
        const [ya] = await q("SELECT 1 FROM pase_mapa WHERE origen = ? AND tabla = 'leads' AND origen_id = ?", [k, String(l.id)]);
        if (ya || (k === 'goldplan' && saltar?.has(Number(l.id))) || (l.estado && l.estado !== 'nuevo')) continue; // lo trabajado en el viejo lo trae la sincronización
        const m = real(l, { perfil });
        const u = U.get(Number(l.assigned_to));
        let marca = m.como === 'dudosa' ? t.config.marca_default : m.marca;
        if (k === 'goldplan' && marcas?.has(Number(l.id))) { // pregunta por Volkswagen y por otra: queda acá con la otra
          marca = marcas.get(Number(l.id));
          if (marca && !trabaja(t.config, marca)) marca = null;
        } else if (!trabaja(t.config, marca)) {
          // La marca era la que el CRM viejo pone sola (sin modelo): no se pierde, va sin marca a la misma persona
          if (!(perfil.deducirMarca && marca === perfil.deducirMarca && !porModelo(l.modelo)) || [1, 2].includes(Number(u.role_id))) {
            if (fuera) fuera.push({ origen: k, viejo: Number(l.id), nombre: l.nombre, modelo: l.modelo, marca, vendedor: u.name });
            continue;
          }
          marca = null;
        }
        const tel = I.tel10(l.telefono);
        const nota = `[CRM anterior] ${[l.modelo, l.fuente, l.notas].filter(Boolean).join(' | ')}`.slice(0, 1000);
        const r = await runWithTenant(t, async () => {
          const vuelve = require('../vuelve');
          return vuelve.enFila(l.telefono, async () => {
            const v = tel && vuelve.dias() ? await vuelve.volvio({ telefono: l.telefono, nota }) : { mismo: false };
            if (v.mismo) return { id: v.lead.id, creado: 0 };
            let para = Number(u.destino_id);
            if (!u.active) para = (await require('../entradas').enEquipo(u.reportsTo, marca)).userId || (await require('../asignacion').elegirConRespaldo({ marca })).userId || para;
            const [ins] = await dst.query("INSERT INTO leads (nombre, telefono, modelo, marca, formaPago, estado, fuente, notas, assigned_to, created_at, assigned_at) VALUES (?, ?, ?, ?, ?, 'nuevo', ?, ?, ?, ?, NOW())",
              [l.nombre || 'Sin nombre', l.telefono, l.modelo || 'Consultar', marca, l.formaPago || 'Consultar', l.fuente, l.notas || '', para, l.created_at]);
            const [lead] = await q('SELECT * FROM leads WHERE id = ?', [ins.insertId]);
            require('../acceso').emitLead('lead:created', lead);
            await require('../asignacion').notificarAsignado(lead, 'entró por el CRM anterior');
            return { id: ins.insertId, creado: 1 };
          });
        });
        await q("INSERT INTO pase_mapa (origen, tabla, origen_id, destino_id, creado, pase_id) VALUES (?, 'leads', ?, ?, ?, ?)", [k, String(l.id), r.id, r.creado, PASE + 900]);
        out.push({ origen: k, viejo: l.id, id: r.id, creado: r.creado, modelo: l.modelo, vendedor: u.name });
      }
    }
    });
  } finally { await dst.end().catch(() => {}); }
  return out;
}

/** De un CRM viejo: a quiénes se les cierra el ingreso y a quiénes no. No escribe. */
async function aCerrar(clave, crms = CRMS) {
  const paso = new Map();
  for (const s of crms) {
    const dst = await abrirDestino(await tenantDestino(s));
    try { for (const u of await usuariosDe(dst)) if (u.origen === clave) (paso.get(Number(u.origen_id)) || paso.set(Number(u.origen_id), []).get(Number(u.origen_id))).push({ ...u, slug: s }); } finally { await dst.end().catch(() => {}); }
  }
  return origen.leer(clave, async (src, perfil) => {
    const [us] = await src.query('SELECT id, name, email, role, active, reportsTo, password FROM users');
    const debajo = (id, v = new Set([id])) => us.filter((x) => Number(x.reportsTo) === id && !v.has(Number(x.id))).flatMap((x) => { v.add(Number(x.id)); return [x, ...debajo(Number(x.id), v)]; });
    const cerrar = []; const quedan = [];
    for (const u of us) {
      const id = Number(u.id); const n = paso.get(id); if (!n) continue;
      const rol = perfil.rolesOrigen[String(u.role || '').toLowerCase()] ?? 5;
      const sinPasar = debajo(id).filter((x) => Number(x.active) && !paso.has(Number(x.id)));
      const por = [1, 2].includes(rol) || n.some((x) => [1, 2].includes(Number(x.role_id))) ? 'dueño o director'
        : [6, 7, 100].includes(rol) || n.some((x) => [6, 7, 100].includes(Number(x.role_id))) ? 'scoring'
          : sinPasar.length ? `tiene gente a cargo que no pasó: ${sinPasar.map((x) => x.name).join(', ')}` : null;
      (por ? quedan : cerrar).push({ id, nombre: u.name, rol: u.role, por, cerrado: String(u.password || '').startsWith(origen.CERRADO) });
    }
    return { cerrar, quedan };
  });
}

module.exports = { sincronizar, rescatar, aCerrar, CORTE, CRMS, PASE };
