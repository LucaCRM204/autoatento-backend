/**
 * Notificaciones de Mercado Pago (POST /api/pagos/mp/webhook).
 *
 *   1. Firma (x-signature + x-request-id + data.id) con MP_WEBHOOK_SECRET: inválida -> 401.
 *   2. Idempotencia: cada notificación (id de la notificación o tipo+recurso+acción) se
 *      procesa una vez (tabla mp_eventos); además cada pago se aplica una sola vez
 *      (pagos: proveedor + ref + estado únicos).
 *   3. Se consulta el recurso en la API (nunca se confía en el body) y:
 *        payment aprobado                     -> cobro pagado (Checkout Pro: cobro:<id>;
 *                                                débito: tenant:<id>, el abono abierto más viejo)
 *        subscription_authorized_payment      -> cobro del débito aprobado / rechazado (MP reintenta)
 *        subscription_preapproval cancelada/pausada (p. ej. 3 cuotas rechazadas)
 *                                             -> cliente marcado, link para cargar otra tarjeta, avisos
 */
const { getControlPool } = require('../../tenancy/control');
const registry = require('../../tenancy/registry');
const mp = require('./mercadopago');
const cobros = require('./cobros');
const notificar = require('./notificar');
const { r2, plata } = require('./util');

const TIPOS_PAGO = new Set(['payment']);
const TIPOS_COBRO_SUSCRIPCION = new Set(['subscription_authorized_payment', 'authorized_payment']);
const TIPOS_SUSCRIPCION = new Set(['subscription_preapproval', 'preapproval']);

/** Cobro al que corresponde un pago según su external_reference. */
async function cobroDePago(ref) {
  const m1 = /^cobro:(\d+)$/.exec(String(ref || ''));
  if (m1) return cobros.obtener(Number(m1[1]));
  const m2 = /^tenant:(\d+)$/.exec(String(ref || ''));
  if (m2) return abonoAbierto(Number(m2[1]));
  return null;
}

async function abonoAbierto(tenantId) {
  const [[c]] = await getControlPool().execute(
    "SELECT id FROM cobros WHERE tenant_id = ? AND tipo = 'abono' AND estado IN ('pendiente','vencido') ORDER BY fecha, id LIMIT 1", [tenantId]);
  return c ? cobros.obtener(c.id) : null;
}

async function registrarRechazo({ tenantId, cobroId, ref, monto, detalle }) {
  await getControlPool().execute(
    "INSERT IGNORE INTO pagos (cobro_id, tenant_id, proveedor, ref, estado, monto, detalle) VALUES (?, ?, 'mercadopago', ?, 'rejected', ?, ?)",
    [cobroId, tenantId, String(ref), r2(monto || 0), JSON.stringify(detalle || {})]);
}

async function procesarPago(id) {
  const r = await mp.obtenerPago(id);
  if (!r.ok) throw new Error(`No se pudo leer el pago ${id}: ${r.error}`);
  const p = r.data;
  const cobro = await cobroDePago(p.external_reference || (p.metadata?.cobro_id ? `cobro:${p.metadata.cobro_id}` : null));
  if (!cobro) return `pago ${id} (${p.status}) sin cobro asociado`;
  if (p.status === 'approved') {
    const medio = /^tenant:/.test(p.external_reference || '') ? 'mp_suscripcion' : 'mp_checkout';
    const a = await cobros.aplicarPago(cobro.id, { monto: p.transaction_amount, medio, proveedor: 'mercadopago', ref: p.id, detalle: { tipo: p.payment_type_id, metodo: p.payment_method_id, cuotas: p.installments } });
    return a.duplicado ? `pago ${id} ya aplicado` : `cobro #${cobro.id} pagado`;
  }
  if (p.status === 'rejected') {
    await registrarRechazo({ tenantId: cobro.tenant_id, cobroId: cobro.id, ref: p.id, monto: p.transaction_amount, detalle: { motivo: p.status_detail } });
    return `pago ${id} rechazado (${p.status_detail || 'sin detalle'})`;
  }
  return `pago ${id}: ${p.status}`;
}

async function procesarCobroSuscripcion(id) {
  const r = await mp.obtenerCobroSuscripcion(id);
  if (!r.ok) throw new Error(`No se pudo leer el cobro de suscripción ${id}: ${r.error}`);
  const ap = r.data;
  const [[fact]] = await getControlPool().execute('SELECT * FROM facturacion_clientes WHERE mp_preapproval_id = ?', [String(ap.preapproval_id || '')]);
  if (!fact) return `cobro de suscripción ${id} sin cliente`;
  const estadoPago = ap.payment?.status || ap.status;
  const cobro = await abonoAbierto(fact.tenant_id);
  if (estadoPago === 'approved') {
    if (!cobro) {
      await notificar.admin({ tenantId: fact.tenant_id, tipo: 'cobranza_pago_doble', nivel: 'alerta', clave: `debito_sin_cobro:${id}`, titulo: `Débito aprobado de ${plata(ap.transaction_amount)} sin abono pendiente (suscripción ${ap.preapproval_id}): revisar` });
      return 'débito aprobado sin abono pendiente';
    }
    const a = await cobros.aplicarPago(cobro.id, { monto: ap.transaction_amount, medio: 'mp_suscripcion', proveedor: 'mercadopago', ref: ap.payment?.id || `ap-${id}`, detalle: { authorized_payment: id, intento: ap.retry_attempt } });
    return a.duplicado ? 'débito ya aplicado' : `cobro #${cobro.id} pagado por débito`;
  }
  if (['rejected', 'recycling', 'cancelled'].includes(estadoPago)) {
    await registrarRechazo({ tenantId: fact.tenant_id, cobroId: cobro?.id || null, ref: ap.payment?.id || `ap-${id}`, monto: ap.transaction_amount, detalle: { authorized_payment: id, intento: ap.retry_attempt, estado: estadoPago } });
    const tenant = await registry.getById(fact.tenant_id);
    if (tenant) {
      await notificar.cliente({ tenant, fact, tipo: 'cobranza', titulo: 'No se pudo debitar el abono', mensaje: `Mercado Pago rechazó el débito de ${plata(ap.transaction_amount)}. Lo va a reintentar en los próximos días; si querés, cargá otra tarjeta o pagalo desde Mi cuenta → Facturación.`, link: cobros.linkFacturacion(tenant) });
    }
    return `débito rechazado (intento ${ap.retry_attempt ?? '?'})`;
  }
  return `cobro de suscripción ${id}: ${estadoPago}`;
}

async function procesarSuscripcion(id) {
  const r = await mp.obtenerSuscripcion(id);
  if (!r.ok) throw new Error(`No se pudo leer la suscripción ${id}: ${r.error}`);
  const s = r.data;
  const pool = getControlPool();
  let [[fact]] = await pool.execute('SELECT * FROM facturacion_clientes WHERE mp_preapproval_id = ?', [String(s.id)]);
  if (!fact) {
    const m = /^tenant:(\d+)$/.exec(String(s.external_reference || ''));
    if (m) [[fact]] = await pool.execute('SELECT * FROM facturacion_clientes WHERE tenant_id = ?', [Number(m[1])]);
  }
  if (!fact) return `suscripción ${id} sin cliente`;
  const tenant = await registry.getById(fact.tenant_id);
  if (s.status === 'authorized') {
    await pool.execute(
      "UPDATE facturacion_clientes SET mp_preapproval_id = ?, mp_preapproval_estado = 'authorized', mp_preapproval_monto = ?, medio_caido = 0 WHERE tenant_id = ?",
      [String(s.id), r2(s.auto_recurring?.transaction_amount || 0), fact.tenant_id]);
    if (fact.mp_preapproval_estado !== 'authorized' && tenant) {
      await notificar.cliente({ tenant, fact, tipo: 'cobranza', titulo: 'Débito automático activo', mensaje: 'Listo: el abono se debita solo cada mes de la tarjeta que adheriste.' });
      await notificar.admin({ tenantId: fact.tenant_id, tipo: 'cobranza_debito', nivel: 'info', clave: `debito_ok:${s.id}`, titulo: `${tenant.nombre} adhirió el débito automático` });
    }
    return 'suscripción autorizada';
  }
  if (['cancelled', 'paused'].includes(s.status)) {
    if (fact.mp_preapproval_id && String(fact.mp_preapproval_id) !== String(s.id)) return `suscripción vieja ${id} ${s.status}: se ignora`;
    // Mercado Pago la da de baja después de 3 cuotas rechazadas (o el cliente la canceló): link para cargar otra tarjeta
    let link = null;
    // Solo a un cliente vivo y facturable (no a una baja, demo, prueba o "no facturar": ahí la baja fue a propósito)
    const facturable = tenant && tenant.estado !== 'baja' && !fact.no_facturar && (fact.tipo_cuenta || 'cliente') === 'cliente';
    if (!facturable) {
      await pool.execute('UPDATE facturacion_clientes SET mp_preapproval_estado = ?, mp_init_point = NULL WHERE tenant_id = ?', [s.status, fact.tenant_id]);
      return `suscripción ${s.status}: cuenta no facturable, no se recrea`;
    }
    if (tenant) {
      const nueva = await mp.crearSuscripcion({ tenant, fact, monto: s.auto_recurring?.transaction_amount || fact.mp_preapproval_monto || 0 });
      if (nueva.ok) {
        link = nueva.init_point;
        await pool.execute(
          "UPDATE facturacion_clientes SET mp_preapproval_id = ?, mp_preapproval_estado = 'pending', mp_init_point = ?, medio_caido = 1 WHERE tenant_id = ?",
          [String(nueva.id), link, fact.tenant_id]);
      } else {
        await pool.execute("UPDATE facturacion_clientes SET mp_preapproval_estado = ?, medio_caido = 1 WHERE tenant_id = ?", [s.status, fact.tenant_id]);
      }
      await notificar.cliente({ tenant, fact, tipo: 'cobranza', titulo: 'Tu débito automático se dio de baja', mensaje: 'Mercado Pago no pudo cobrar el abono con tu tarjeta y dio de baja el débito. Cargá otra tarjeta con este link (es un minuto) para que no se corte el servicio.', link: link || cobros.linkFacturacion(tenant), boton: 'Cargar otra tarjeta' });
      await notificar.admin({ tenantId: fact.tenant_id, tipo: 'cobranza_debito_caido', nivel: 'alerta', clave: `debito_caido:${s.id}`, titulo: `${tenant.nombre}: Mercado Pago dio de baja el débito automático (${s.status}). Se le mandó un link para cargar otra tarjeta.` });
    }
    return `suscripción ${s.status}: cliente marcado`;
  }
  await pool.execute('UPDATE facturacion_clientes SET mp_preapproval_estado = ? WHERE tenant_id = ? AND mp_preapproval_id = ?', [String(s.status).slice(0, 20), fact.tenant_id, String(s.id)]);
  return `suscripción ${s.status}`;
}

/**
 * Procesa una notificación ya validada. Devuelve { duplicado?, resultado }.
 * Si falla, borra la marca de idempotencia para que el reintento de MP la procese.
 */
async function procesar({ tipo, dataId, accion = '', notificacionId = '' }) {
  const t = String(tipo || '');
  const clave = (notificacionId ? `n:${notificacionId}` : `${t}:${dataId}:${accion}`).slice(0, 120);
  const pool = getControlPool();
  const [ins] = await pool.execute('INSERT IGNORE INTO mp_eventos (clave, tipo, recurso) VALUES (?, ?, ?)', [clave, t.slice(0, 60), String(dataId).slice(0, 80)]);
  if (ins.affectedRows === 0) return { duplicado: true };
  try {
    let resultado;
    if (TIPOS_PAGO.has(t)) resultado = await procesarPago(dataId);
    else if (TIPOS_COBRO_SUSCRIPCION.has(t)) resultado = await procesarCobroSuscripcion(dataId);
    else if (TIPOS_SUSCRIPCION.has(t)) resultado = await procesarSuscripcion(dataId);
    else resultado = `tipo ${t} ignorado`;
    await pool.execute('UPDATE mp_eventos SET resultado = ? WHERE clave = ?', [String(resultado).slice(0, 300), clave]);
    return { resultado };
  } catch (e) {
    await pool.execute('DELETE FROM mp_eventos WHERE clave = ?', [clave]).catch(() => {});
    throw e;
  }
}

module.exports = { procesar, procesarPago, procesarCobroSuscripcion, procesarSuscripcion };
