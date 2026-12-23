/**
 * ============================================
 * REPARTO AUTOMÁTICO DE LEADS (un solo lugar)
 * ============================================
 * Lo usan todos los canales: alta manual sin vendedor, formulario web,
 * Zapier, Google Sheets, Meta Lead Ads, el bot de WhatsApp y la derivación
 * a una persona. Antes cada canal repartía distinto y Zapier/Sheets/web/bot
 * ignoraban los porcentajes y las pausas de la pantalla de Distribución.
 *
 * Orden:
 *   1. Si hay un equipo configurado en Distribución (distribucion_equipos),
 *      se usa el equipo "raíz" (el que no cuelga de otro equipo configurado)
 *      con su reparto por porcentaje, pausas y cascada.
 *   2. Si no, entre los vendedores activos que no están pausados ni excluidos:
 *      por users.lead_percentage (déficit del último mes) si alguno tiene
 *      porcentaje, y si no, al que hace más tiempo que no recibe un lead.
 *   3. elegirConRespaldo(): si no hay vendedores, al dueño (o admin/gerente):
 *      un lead nunca se pierde por falta de vendedores.
 */
const pool = require('../db');
const dist = require('./distribucion.service');
const acceso = require('./acceso');

const roles = require('./roles');
const marcasVendedor = require('./marcasVendedor');

/** Equipo de Distribución desde el que se reparte todo lo que entra, o null. */
async function equipoRaiz() {
  const [equipos] = await pool.query(
    `SELECT e.lider_id, (u.role_id = ${roles.OWNER_ID}) AS es_owner, COALESCE((SELECT r.orden FROM roles r WHERE r.id = u.role_id), 999) AS orden
       FROM distribucion_equipos e JOIN users u ON u.id = e.lider_id
      WHERE e.activo = 1 AND u.active = 1`);
  if (!equipos.length) return null;
  const [usuarios] = await pool.query('SELECT id, reportsTo FROM users');
  const padre = new Map(usuarios.map((u) => [Number(u.id), u.reportsTo ? Number(u.reportsTo) : null]));
  const lideres = new Set(equipos.map((e) => Number(e.lider_id)));
  const raices = equipos.filter((e) => {
    let p = padre.get(Number(e.lider_id));
    for (let i = 0; p && i < 20; i++) {
      if (lideres.has(p)) return false;
      p = padre.get(p);
    }
    return true;
  });
  // El de más arriba: el dueño, después por orden del rol
  raices.sort((a, b) => Number(b.es_owner) - Number(a.es_owner) || Number(a.orden) - Number(b.orden) || a.lider_id - b.lider_id);
  return raices[0]?.lider_id ?? null;
}

/** Vendedores que pueden recibir: activos, no excluidos y no pausados en Distribución. */
async function vendedoresDisponibles() {
  const [rows] = await pool.query(
    `SELECT u.id, u.name, COALESCE(u.lead_percentage, 0) AS pct
       FROM users u
      WHERE ${roles.SQL_RECIBE('u')} AND u.active = 1
        AND COALESCE(u.pausado_reparto, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM distribucion_pesos d WHERE d.user_id = u.id AND d.activo = 1 AND d.pausado = 1)
      ORDER BY u.id`);
  const fuera = dist.excluidos ? dist.excluidos() : new Set();
  return rows.filter((v) => !fuera.has(Number(v.id)));
}

/** Por porcentaje: el que más lejos está de su parte en los últimos 30 días. */
async function porDeficit(vendedores) {
  const ids = vendedores.map((v) => v.id);
  const [counts] = await pool.query(
    `SELECT assigned_to, COUNT(*) AS total FROM leads
      WHERE assigned_to IN (${ids.map(() => '?').join(',')}) AND created_at >= NOW() - INTERVAL 30 DAY
      GROUP BY assigned_to`, ids);
  const recibidos = new Map(counts.map((c) => [Number(c.assigned_to), Number(c.total)]));
  const total = [...recibidos.values()].reduce((a, b) => a + b, 0) || 1;
  let mejor = vendedores[0];
  let maxDeficit = -Infinity;
  for (const v of vendedores) {
    const deficit = Number(v.pct) - ((recibidos.get(Number(v.id)) || 0) / total) * 100;
    if (deficit > maxDeficit) { maxDeficit = deficit; mejor = v; }
  }
  return mejor;
}

/** Al que hace más tiempo que no recibe un lead (persistente, sobrevive a reinicios). */
async function menosReciente(ids) {
  if (!ids.length) return null;
  const [rows] = await pool.query(
    `SELECT u.id, (SELECT MAX(COALESCE(l.assigned_at, l.created_at)) FROM leads l WHERE l.assigned_to = u.id) AS ultimo
       FROM users u WHERE u.id IN (${ids.map(() => '?').join(',')})
      ORDER BY ultimo IS NOT NULL, ultimo ASC, u.id ASC LIMIT 1`, ids);
  return rows[0] ? Number(rows[0].id) : null;
}

/**
 * Elige el vendedor para un lead nuevo. Devuelve { userId, motivo }
 * (userId null si no hay ningún vendedor disponible).
 */
async function elegirVendedor({ fuente = null, leadId = null, marca = null } = {}) {
  const raiz = await equipoRaiz();
  if (raiz) {
    try {
      const r = await dist.siguienteVendedor(raiz, leadId, fuente, { marca });
      if (r.gestionado && r.userId) return { userId: Number(r.userId), motivo: 'reparto por porcentaje (Distribución)' };
    } catch (e) {
      console.error('[asignacion] reparto del equipo raíz:', e.message);
    }
  }
  let vendedores = await vendedoresDisponibles();
  if (!vendedores.length) return { userId: null, motivo: 'sin vendedores disponibles' };
  // Marcas por vendedor: solo los que reciben esa marca; si no queda nadie, todos
  if (marca) {
    const ok = new Set((await marcasVendedor.filtrar(vendedores.map((v) => Number(v.id)), marca)).map(Number));
    if (ok.size) vendedores = vendedores.filter((v) => ok.has(Number(v.id)));
  }
  if (vendedores.some((v) => Number(v.pct) > 0)) {
    const v = await porDeficit(vendedores.filter((x) => Number(x.pct) > 0));
    return { userId: Number(v.id), motivo: 'reparto por porcentaje' };
  }
  return { userId: await menosReciente(vendedores.map((v) => v.id)), motivo: 'reparto parejo (al que hace más que no recibe)' };
}

/** Como elegirVendedor, pero si no hay vendedores lo recibe el dueño (o un admin/gerente). */
async function elegirConRespaldo(opts = {}) {
  const r = await elegirVendedor(opts);
  if (r.userId) return r;
  const resp = await roles.responsable(pool);
  return { userId: resp, motivo: 'sin vendedores: lo recibe el dueño' };
}

/** Aviso al asignado (campanita + tiempo real) cuando un lead entra solo. */
async function notificarAsignado(lead, origen = 'automático') {
  if (!lead?.assigned_to) return;
  if (require('./prueba').esLeadPrueba(lead)) return; // leads de prueba: sin alertas ni notificaciones
  const msg = `${lead.nombre || 'Lead nuevo'}${lead.modelo && lead.modelo !== 'Consultar' ? ` - ${lead.modelo}` : ''} (${origen})`.slice(0, 500);
  try {
    await pool.execute(
      "INSERT INTO alertas (user_id, type, message, lead_id, timestamp) VALUES (?, 'lead_assigned', ?, ?, NOW())",
      [lead.assigned_to, `Nuevo lead asignado: ${msg}`, lead.id]);
  } catch (e) {
    console.error('[asignacion] alerta:', e.message);
  }
  acceso.emitNotificacion({
    id: `lead-${lead.id}-${Date.now()}`, type: 'lead_assigned', title: '🔔 Nuevo lead asignado', message: msg,
    timestamp: new Date().toISOString(), read: false, severity: 'info', leadId: lead.id, targetUserId: lead.assigned_to, sound: true,
  });
}

module.exports = { elegirVendedor, elegirConRespaldo, notificarAsignado, equipoRaiz, vendedoresDisponibles, menosReciente };
