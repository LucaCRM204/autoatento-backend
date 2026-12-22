/**
 * Avisos: para el superadmin (tabla `avisos` de la base de control, se ven en
 * el panel) y para los dueños/admins de un tenant (tabla `alertas` del tenant
 * + notificación en tiempo real en el CRM).
 *
 * crear() con `clave` no repite: si ya existe un aviso con esa clave, no hace
 * nada y devuelve { nuevo: false }.
 */
const { getControlPool } = require('../tenancy/control');
const { runWithTenant } = require('../tenancy/context');

async function crear({ tenantId = null, tipo, nivel = 'info', titulo, detalle = null, clave = null }) {
  const [r] = await getControlPool().execute(
    'INSERT IGNORE INTO avisos (tenant_id, tipo, nivel, titulo, detalle, clave) VALUES (?, ?, ?, ?, ?, ?)',
    [tenantId, tipo, nivel, String(titulo).slice(0, 200), detalle ? JSON.stringify(detalle) : null, clave]);
  return { nuevo: r.affectedRows === 1, id: r.insertId || null };
}

const parse = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
};

async function listar({ estado = null, limite = 100 } = {}) {
  const params = [];
  let where = '';
  if (estado) { where = 'WHERE a.estado = ?'; params.push(estado); }
  const [rows] = await getControlPool().query(
    `SELECT a.id, a.tenant_id, t.slug AS tenant_slug, t.nombre AS tenant_nombre, a.tipo, a.nivel, a.titulo, a.detalle,
            a.estado, a.resuelto_por, a.resuelto_at, a.created_at
       FROM avisos a LEFT JOIN tenants t ON t.id = a.tenant_id
       ${where} ORDER BY a.estado = 'nuevo' DESC, a.created_at DESC LIMIT ?`,
    [...params, Math.min(500, Math.max(1, Number(limite) || 100))]);
  return rows.map((r) => ({ ...r, detalle: parse(r.detalle) }));
}

async function contarNuevos() {
  const [[r]] = await getControlPool().query("SELECT COUNT(*) AS n FROM avisos WHERE estado = 'nuevo'");
  return Number(r.n);
}

async function resolver(id, quien) {
  const [r] = await getControlPool().execute(
    "UPDATE avisos SET estado = 'resuelto', resuelto_por = ?, resuelto_at = NOW() WHERE id = ? AND estado = 'nuevo'", [quien, id]);
  return r.affectedRows === 1;
}

/**
 * Aviso para el dueño y los admins (director) activos del tenant: fila en
 * `alertas` (campana del CRM) + notificación en tiempo real.
 */
async function avisarDuenos(tenant, { tipo, mensaje, titulo }) {
  return runWithTenant(tenant, async () => {
    const pool = require('../db');
    const acceso = require('./acceso');
    const duenos = (await require('./roles').idsVenTodo(pool)).map((id) => ({ id }));
    for (const u of duenos) {
      const [r] = await pool.execute('INSERT INTO alertas (user_id, type, message) VALUES (?, ?, ?)', [u.id, tipo, mensaje]);
      acceso.emitNotificacion({
        id: `alerta-${r.insertId}`,
        type: tipo,
        title: titulo,
        message: mensaje,
        timestamp: new Date().toISOString(),
        read: false,
        severity: 'warning',
        targetUserId: u.id,
      });
    }
    return duenos.length;
  });
}

module.exports = { crear, listar, contarNuevos, resolver, avisarDuenos };
