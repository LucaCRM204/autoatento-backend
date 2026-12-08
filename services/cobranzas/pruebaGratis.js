/**
 * Prueba gratis: el plan define cuántos días (planes.prueba_dias, se edita en el panel).
 * Se implementa con la fecha de alta de facturación: el primer abono se genera el día que
 * termina la prueba (y desde ahí, todos los meses ese mismo día). Durante la prueba no hay
 * cobros, así que no hay mora ni recargos.
 */
const { getControlPool } = require('../../tenancy/control');
const ajustes = require('../ajustes');
const { hoyAR, sumarDias, fecha } = require('./util');

/** Arranca la prueba del tenant recién creado. dias: los del plan si no se dice otra cosa. Devuelve { dias, hasta } o null. */
async function iniciar(tenant, { dias = null, hoy = hoyAR() } = {}) {
  const plan = await ajustes.plan(tenant.plan);
  const n = dias === null || dias === undefined || dias === '' ? plan.prueba_dias : Number(dias);
  if (!Number.isInteger(n) || n <= 0 || n > 365) return null;
  const hasta = sumarDias(hoy, n);
  const pool = getControlPool();
  await pool.execute('INSERT IGNORE INTO facturacion_clientes (tenant_id) VALUES (?)', [tenant.id]);
  const [r] = await pool.execute(
    'UPDATE facturacion_clientes SET fecha_alta = ?, dia_cobro = ? WHERE tenant_id = ? AND fecha_alta IS NULL',
    [hasta, Math.min(28, Number(hasta.slice(8))), tenant.id]);
  return r.affectedRows ? { dias: n, hasta } : null;
}

/** { activa, hasta, dias_restantes } según la fecha de alta de facturación (sin cobros todavía). */
async function estado(tenantId, hoy = hoyAR()) {
  try {
    const [[f]] = await getControlPool().execute('SELECT fecha_alta FROM facturacion_clientes WHERE tenant_id = ?', [tenantId]);
    const alta = f?.fecha_alta ? fecha(f.fecha_alta) : null;
    if (!alta || alta <= hoy) return { activa: false, hasta: alta };
    const [[c]] = await getControlPool().execute("SELECT COUNT(*) AS n FROM cobros WHERE tenant_id = ? AND tipo = 'abono'", [tenantId]);
    if (Number(c.n) > 0) return { activa: false, hasta: alta };
    const dias = Math.round((Date.parse(`${alta}T00:00:00Z`) - Date.parse(`${hoy}T00:00:00Z`)) / 86400000);
    return { activa: true, hasta: alta, dias_restantes: dias };
  } catch {
    return { activa: false, hasta: null };
  }
}

module.exports = { iniciar, estado };
