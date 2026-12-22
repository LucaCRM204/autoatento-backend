/**
 * ============================================
 * ACCESO A LEADS SEGÚN LA JERARQUÍA
 * ============================================
 * Quién ve qué (lo mismo que muestra el front, pero validado acá), según el ALCANCE del rol
 * (roles editables, services/roles.js; nunca por el nombre del rol):
 *   todos    -> todos los leads del tenant (el dueño siempre)
 *   equipo   -> los asignados a él o a alguien de su equipo (reportsTo, recursivo)
 *   propios  -> los asignados a él
 *   cualquiera -> los leads sin asignar (la "bolsa" que se toma o se reparte)
 *
 * También arma la lista de destinatarios de los eventos en tiempo real de un
 * lead, para no mandarle a un vendedor los datos de leads ajenos.
 */
const pool = require('../db');
const { emitTenant, emitTenantUser } = require('../tenancy/realtime');

const roles = require('./roles');

async function usuarios() {
  const [rows] = await pool.query(
    `SELECT u.id, u.role_id, u.reportsTo, u.active, (${roles.SQL_VE_TODO('u')}) AS ve_todo FROM users u`);
  return rows;
}

/** Ids del equipo de `id` (él incluido), siguiendo reportsTo hacia abajo. */
function equipoDe(lista, id) {
  const hijos = new Map();
  for (const u of lista) {
    if (u.reportsTo === null || u.reportsTo === undefined) continue;
    if (!hijos.has(u.reportsTo)) hijos.set(u.reportsTo, []);
    hijos.get(u.reportsTo).push(u.id);
  }
  const out = new Set([Number(id)]);
  const cola = [Number(id)];
  while (cola.length) {
    for (const h of hijos.get(cola.shift()) || []) {
      if (!out.has(h)) { out.add(h); cola.push(h); }
    }
  }
  return out;
}

/** null = ve todo; si no, Set con los ids de usuario cuyos leads puede ver. */
async function idsVisibles(user) {
  if (!user) return new Set();
  const alcance = roles.alcanceDe(user);
  if (alcance === 'todos') return null;
  if (alcance === 'propios') return new Set([Number(user.id)]);
  return equipoDe(await usuarios(), user.id);
}

/** Condición SQL para filtrar leads (alias `l`). */
async function filtroSql(user, alias = 'l') {
  const ids = await idsVisibles(user);
  if (ids === null) return { where: '1=1', params: [] };
  const lista = [...ids];
  return {
    where: `(${alias}.assigned_to IS NULL OR ${alias}.assigned_to IN (${lista.map(() => '?').join(',')}))`,
    params: lista,
  };
}

async function puedeVer(user, lead) {
  if (!lead) return false;
  const ids = await idsVisibles(user);
  if (ids === null) return true;
  if (lead.assigned_to === null || lead.assigned_to === undefined) return true;
  return ids.has(Number(lead.assigned_to));
}

/**
 * Trae el lead si el usuario lo puede ver. Si no existe responde 404 y si no
 * tiene acceso 403; en los dos casos devuelve null y el handler corta.
 */
async function leadAccesible(req, res, id) {
  const leadId = Number(id);
  if (!Number.isInteger(leadId) || leadId <= 0) {
    res.status(400).json({ ok: false, error: 'Lead inválido' });
    return null;
  }
  const [rows] = await pool.execute('SELECT * FROM leads WHERE id = ?', [leadId]);
  if (!rows.length) {
    res.status(404).json({ ok: false, error: 'Lead no encontrado' });
    return null;
  }
  if (!(await puedeVer(req.user, rows[0]))) {
    res.status(403).json({ ok: false, error: 'No tenés acceso a este lead' });
    return null;
  }
  return rows[0];
}

/** Middleware para rutas con :leadId (o :id) que leen o escriben datos de un lead. */
function requireLeadAccess(param = 'leadId') {
  return async (req, res, next) => {
    try {
      const lead = await leadAccesible(req, res, req.params[param] ?? req.body?.lead_id ?? req.body?.leadId);
      if (!lead) return;
      req.lead = lead;
      next();
    } catch (e) {
      next(e);
    }
  };
}

/** Ids de usuario que tienen que enterarse de cambios en este lead, o null = todo el tenant. */
async function destinatarios(lead) {
  if (!lead || lead.assigned_to === null || lead.assigned_to === undefined) return null;
  const lista = await usuarios();
  const porId = new Map(lista.map((u) => [Number(u.id), u]));
  const out = new Set(lista.filter((u) => Number(u.ve_todo)).map((u) => Number(u.id)));
  // El asignado y toda su cadena hacia arriba (supervisor, gerente, ...)
  out.add(Number(lead.assigned_to));
  let actual = porId.get(Number(lead.assigned_to));
  const vistos = new Set();
  while (actual && !vistos.has(actual.id)) {
    vistos.add(actual.id);
    out.add(Number(actual.id));
    actual = actual.reportsTo ? porId.get(Number(actual.reportsTo)) : null;
  }
  return [...out];
}

/**
 * Emite un evento de lead solo a quienes lo pueden ver. Si cambió el asignado,
 * pasar el anterior en `antes` para que a ese usuario le llegue también
 * (así lo saca de su lista).
 */
async function emitLead(evento, lead, { antes = null } = {}) {
  try {
    const ids = await destinatarios(lead);
    if (ids === null) return emitTenant(evento, lead);
    const todos = new Set(ids);
    if (antes && antes.assigned_to && Number(antes.assigned_to) !== Number(lead.assigned_to)) {
      for (const id of (await destinatarios(antes)) || []) {
        if (!todos.has(id)) emitTenantUser(id, 'lead:deleted', lead.id);
      }
    }
    for (const id of todos) emitTenantUser(id, evento, lead);
    return true;
  } catch (e) {
    console.error(`[acceso] no se pudo emitir ${evento}:`, e.message);
    return false;
  }
}

/** Notificación: si tiene destinatario va solo a ese usuario; si no, a todo el tenant. */
function emitNotificacion(n) {
  if (n && n.targetUserId) return emitTenantUser(n.targetUserId, 'notification', n);
  return emitTenant('notification', n);
}

module.exports = {
  idsVisibles, filtroSql, puedeVer, leadAccesible, requireLeadAccess, destinatarios, emitLead, emitNotificacion, equipoDe,
};
