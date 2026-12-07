/**
 * Transferencias: el cliente ve CBU / CVU / alias y un monto con centavos
 * únicos por cobro (ej. $ 120.000,37). Sube el comprobante desde el CRM y el
 * superadmin confirma con un clic (queda quién confirmó).
 * Si la transferencia entra a la cuenta de Mercado Pago, conciliar() la busca
 * por el monto único (MP_CONCILIAR_TRANSFERENCIAS=1) y marca el cobro solo.
 */
const { getControlPool } = require('../../tenancy/control');
const registry = require('../../tenancy/registry');
const cobros = require('./cobros');
const mp = require('./mercadopago');
const notificar = require('./notificar');
const { r2, plata, flag } = require('./util');

const MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const MAX_BYTES = 5 * 1024 * 1024;

async function subirComprobante({ tenantId, cobroId, base64, mime, nombre, por }) {
  const c = await cobros.obtener(cobroId);
  if (!c || c.tenant_id !== tenantId) throw Object.assign(new Error('Cobro inexistente'), { status: 404 });
  if (!['pendiente', 'vencido'].includes(c.estado)) throw Object.assign(new Error('Ese cobro no está pendiente'), { status: 409 });
  if (!MIMES.has(mime)) throw Object.assign(new Error('Subí el comprobante en PDF, JPG, PNG o WEBP'), { status: 400 });
  const datos = Buffer.from(String(base64 || ''), 'base64');
  if (!datos.length) throw Object.assign(new Error('El archivo está vacío'), { status: 400 });
  if (datos.length > MAX_BYTES) throw Object.assign(new Error('El comprobante pesa más de 5 MB'), { status: 400 });
  const [r] = await getControlPool().execute(
    'INSERT INTO comprobantes_transferencia (cobro_id, tenant_id, nombre, mime, bytes, datos, subido_por) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [c.id, tenantId, String(nombre || 'comprobante').slice(0, 200), mime, datos.length, datos, por]);
  const tenant = await registry.getById(tenantId);
  await notificar.admin({ tenantId, tipo: 'cobranza_comprobante', nivel: 'alerta', clave: `comprobante:${r.insertId}`,
    titulo: `${tenant?.nombre || tenantId} subió un comprobante de transferencia para el cobro #${c.id} (${plata(c.monto_transferencia || c.total)}): confirmalo en Cobranzas` });
  return { id: r.insertId };
}

/** El superadmin confirma la transferencia de un cobro (con o sin comprobante). */
async function confirmar({ cobroId, comprobanteId = null, monto = null, por }) {
  const c = await cobros.obtener(cobroId);
  if (!c) throw Object.assign(new Error('Cobro inexistente'), { status: 404 });
  if (comprobanteId) {
    await getControlPool().execute("UPDATE comprobantes_transferencia SET estado = 'confirmado', revisado_por = ?, revisado_at = NOW() WHERE id = ? AND cobro_id = ?", [por, comprobanteId, c.id]);
  }
  const importe = monto !== null && monto !== undefined && monto !== '' ? r2(monto) : (c.monto_transferencia || c.total);
  return cobros.aplicarPago(c.id, { monto: importe, medio: 'transferencia', proveedor: 'transferencia', ref: comprobanteId ? `comprobante:${comprobanteId}` : `manual:${c.id}`, por });
}

async function rechazarComprobante({ comprobanteId, por }) {
  const [r] = await getControlPool().execute("UPDATE comprobantes_transferencia SET estado = 'rechazado', revisado_por = ?, revisado_at = NOW() WHERE id = ? AND estado = 'pendiente'", [por, comprobanteId]);
  return r.affectedRows === 1;
}

/**
 * Busca en Mercado Pago los ingresos aprobados de los últimos días y concilia los
 * que coinciden exactamente con el monto único de un cobro abierto.
 */
async function conciliar({ dias = 3 } = {}) {
  if (!mp.habilitado() || !flag('MP_CONCILIAR_TRANSFERENCIAS')) return { conciliados: [], motivo: 'apagado' };
  const r = await mp.buscarPagos({ dias });
  if (!r.ok) return { conciliados: [], error: r.error };
  const [abiertos] = await getControlPool().query("SELECT id, monto_transferencia FROM cobros WHERE estado IN ('pendiente','vencido') AND monto_transferencia IS NOT NULL");
  const porMonto = new Map(abiertos.map((c) => [Math.round(Number(c.monto_transferencia) * 100), c.id]));
  const conciliados = [];
  for (const p of r.data?.results || []) {
    if (p.status !== 'approved' || p.external_reference) continue; // los de Checkout Pro / débito llegan por webhook
    const id = porMonto.get(Math.round(Number(p.transaction_amount) * 100));
    if (!id) continue;
    const a = await cobros.aplicarPago(id, { monto: p.transaction_amount, medio: 'transferencia_mp', proveedor: 'mercadopago', ref: p.id, por: 'conciliación automática', detalle: { tipo: p.payment_type_id, operacion: p.operation_type } });
    if (!a.duplicado) conciliados.push({ cobro: id, pago: p.id });
  }
  return { conciliados };
}

module.exports = { subirComprobante, confirmar, rechazarComprobante, conciliar, MIMES, MAX_BYTES };
