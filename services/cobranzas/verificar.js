/**
 * Respaldo del webhook de Mercado Pago: busca en MP los pagos de cada cobro abierto por su
 * external_reference (cobro:<id>) y marca pagado el cobro si hay uno aprobado. También revisa
 * los débitos automáticos (tenant:<id>) de los últimos días.
 *
 *   - Botón "Verificar pago" en cada cobro pendiente (panel) y al volver del checkout (cliente).
 *   - Cada 10 minutos mientras Mercado Pago esté habilitado (MP_VERIFICAR_MS para cambiarlo).
 *
 * Idempotente: usa el mismo camino que el webhook (cada pago se aplica una sola vez,
 * pagos: proveedor + ref + estado únicos), así que webhook y verificación pueden cruzarse.
 */
const { getControlPool } = require('../../tenancy/control');
const errores = require('../errores');
const mp = require('./mercadopago');
const cobros = require('./cobros');
const mpWebhook = require('./mpWebhook');
const estadoSistema = require('../estadoSistema');

const ABIERTO = new Set(['pendiente', 'vencido']);

async function aplicarResultados(ref, resultados) {
  const vistos = [];
  // Primero los aprobados: un rechazo previo no tiene que tapar el pago bueno
  const orden = [...resultados].sort((a, b) => (a.status === 'approved' ? -1 : 0) - (b.status === 'approved' ? -1 : 0));
  for (const p of orden) {
    if (!p?.id || !['approved', 'rejected'].includes(p.status)) { vistos.push({ id: p?.id, estado: p?.status }); continue; }
    const resultado = await mpWebhook.procesarPago(String(p.id));
    vistos.push({ id: p.id, estado: p.status, resultado });
  }
  return vistos;
}

/** Verifica un cobro. Devuelve { cobro, pagos, pagado }. Tira si Mercado Pago no responde. */
async function verificarCobro(cobroId) {
  if (!mp.habilitado()) throw Object.assign(new Error('Mercado Pago no está habilitado (MP_HABILITADO + MP_ACCESS_TOKEN)'), { status: 409 });
  const antes = await cobros.obtener(cobroId);
  if (!antes) throw Object.assign(new Error('Cobro inexistente'), { status: 404 });
  if (!ABIERTO.has(antes.estado)) return { cobro: antes, pagos: [], pagado: antes.estado === 'pagado', sin_cambios: true };
  const r = await mp.pagosPorReferencia(`cobro:${antes.id}`);
  if (!r.ok) throw Object.assign(new Error(`Mercado Pago no respondió la búsqueda de pagos: ${r.error}`), { status: 502 });
  const pagos = await aplicarResultados(`cobro:${antes.id}`, r.data?.results || []);
  const despues = await cobros.obtener(antes.id);
  return { cobro: despues, pagos, pagado: despues.estado === 'pagado' };
}

/** Todos los cobros abiertos de un tenant (al volver del checkout). */
async function verificarTenant(tenantId) {
  const [rows] = await getControlPool().execute(
    "SELECT id FROM cobros WHERE tenant_id = ? AND estado IN ('pendiente','vencido') AND mp_preference_id IS NOT NULL ORDER BY id", [tenantId]);
  const out = [];
  for (const { id } of rows) out.push(await verificarCobro(id));
  return out;
}

/** Pasada automática: cobros abiertos con link de MP + débitos de los últimos 7 días. */
async function verificarPendientes({ limite = 200 } = {}) {
  if (!mp.habilitado()) return { revisados: 0, pagados: [] };
  const pool = getControlPool();
  const [rows] = await pool.query(
    `SELECT id FROM cobros WHERE estado IN ('pendiente','vencido') AND mp_preference_id IS NOT NULL
       AND fecha >= CURDATE() - INTERVAL 120 DAY ORDER BY id LIMIT ?`, [limite]);
  const pagados = [];
  const fallas = [];
  for (const { id } of rows) {
    try {
      const r = await verificarCobro(id);
      if (r.pagado) pagados.push(id);
    } catch (e) {
      fallas.push(`cobro #${id}: ${e.message}`);
    }
  }
  const [subs] = await pool.query("SELECT tenant_id FROM facturacion_clientes WHERE mp_preapproval_id IS NOT NULL AND no_facturar = 0");
  for (const { tenant_id: t } of subs) {
    try {
      const r = await mp.pagosPorReferencia(`tenant:${t}`, { dias: 7 });
      if (!r.ok) throw new Error(r.error);
      await aplicarResultados(`tenant:${t}`, (r.data?.results || []).filter((p) => p.status === 'approved'));
    } catch (e) {
      fallas.push(`débito del tenant ${t}: ${e.message}`);
    }
  }
  if (fallas.length) {
    await errores.registrar({
      origen: 'back', tenant: null, metodo: 'JOB', ruta: 'cobranzas/verificar-pagos-mp', status: 502,
      mensaje: 'Mercado Pago: falló la verificación automática de pagos', extra: { fallas: fallas.slice(0, 20) },
    });
  }
  await estadoSistema.guardar('mp_ultima_verificacion', { ok: !fallas.length, revisados: rows.length, pagados: pagados.length, fallas: fallas.length });
  return { revisados: rows.length, pagados, fallas };
}

module.exports = { verificarCobro, verificarTenant, verificarPendientes };
