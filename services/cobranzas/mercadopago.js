/**
 * Mercado Pago (API REST). Bandera: MP_HABILITADO=1 + MP_ACCESS_TOKEN.
 *   Checkout Pro (preferencias) para setup, deudas, bloques y extras: tarjeta de
 *     crédito en cuotas o débito, dinero en cuenta, Rapipago y Pago Fácil.
 *   Suscripciones (preapproval) para el débito automático del abono.
 *   Webhooks firmados (x-signature, MP_WEBHOOK_SECRET).
 * MP_API_URL permite apuntar a un mock (tests). MP_SANDBOX=1 usa el sandbox_init_point.
 */
const crypto = require('crypto');
const axios = require('axios');
const { r2, flag } = require('./util');

const base = () => String(process.env.MP_API_URL || 'https://api.mercadopago.com').replace(/\/+$/, '');
const habilitado = () => flag('MP_HABILITADO') && !!process.env.MP_ACCESS_TOKEN;

const API_PUBLICA = () => String(process.env.PUBLIC_API_URL || '').replace(/\/+$/, '');
const urlWebhook = () => (API_PUBLICA() ? `${API_PUBLICA()}/pagos/mp/webhook` : null);

async function llamar(metodo, ruta, data, { idem = null } = {}) {
  try {
    const r = await axios({
      method: metodo, url: `${base()}${ruta}`, data, timeout: 20000,
      headers: {
        Authorization: `Bearer ${process.env.MP_ACCESS_TOKEN}`, 'Content-Type': 'application/json',
        ...(idem ? { 'X-Idempotency-Key': idem } : {}),
      },
    });
    return { ok: true, data: r.data };
  } catch (e) {
    const d = e.response?.data;
    return { ok: false, status: e.response?.status || 0, error: d?.message || d?.error || e.message };
  }
}

/** Preferencia de Checkout Pro para un cobro. */
async function crearPreferencia({ cobro, tenant, fact }) {
  const app = require('./cobros').linkFacturacion(tenant) || undefined;
  const body = {
    items: [{ id: `cobro-${cobro.id}`, title: `PymeAtenta · ${cobro.descripcion}`.slice(0, 250), quantity: 1, unit_price: r2(cobro.total), currency_id: 'ARS' }],
    external_reference: `cobro:${cobro.id}`,
    ...(fact?.email_facturacion ? { payer: { email: fact.email_facturacion } } : {}),
    ...(urlWebhook() ? { notification_url: urlWebhook() } : {}),
    ...(app ? { back_urls: { success: `${app}?pago=ok`, failure: `${app}?pago=error`, pending: `${app}?pago=pendiente` }, auto_return: 'approved' } : {}),
    // Todos los medios: tarjeta de crédito (hasta 12 cuotas) o débito, dinero en cuenta, Rapipago y Pago Fácil
    payment_methods: { installments: 12, excluded_payment_types: [], excluded_payment_methods: [] },
    statement_descriptor: 'PYMEATENTA',
    metadata: { cobro_id: cobro.id, tenant_id: tenant.id },
  };
  const r = await llamar('POST', '/checkout/preferences', body, { idem: `pref-${cobro.id}-${Math.round(cobro.total * 100)}` });
  if (!r.ok) return r;
  return { ok: true, id: r.data.id, init_point: flag('MP_SANDBOX') ? (r.data.sandbox_init_point || r.data.init_point) : r.data.init_point };
}

/** Suscripción (débito automático): el cliente adhiere la tarjeta una vez desde init_point. */
async function crearSuscripcion({ tenant, fact, monto }) {
  if (!fact?.email_facturacion) return { ok: false, error: 'Falta el email de facturación del cliente (Mercado Pago lo pide para la suscripción)' };
  const app = require('./cobros').linkFacturacion(tenant);
  const body = {
    reason: `PymeAtenta · abono ${tenant.nombre}`.slice(0, 250),
    external_reference: `tenant:${tenant.id}`,
    payer_email: fact.email_facturacion,
    auto_recurring: { frequency: 1, frequency_type: 'months', transaction_amount: r2(monto), currency_id: 'ARS' },
    ...(app ? { back_url: `${app}?debito=ok` } : {}),
    status: 'pending',
  };
  const r = await llamar('POST', '/preapproval', body, { idem: `sus-${tenant.id}-${Date.now()}` });
  if (!r.ok) return r;
  return { ok: true, id: r.data.id, init_point: r.data.init_point, estado: r.data.status };
}

/** Cambia el monto de la suscripción (bloques, usuarios extra, IPC). */
async function actualizarSuscripcion(id, monto) {
  return llamar('PUT', `/preapproval/${encodeURIComponent(id)}`, { auto_recurring: { transaction_amount: r2(monto), currency_id: 'ARS' } });
}

const obtenerPago = (id) => llamar('GET', `/v1/payments/${encodeURIComponent(id)}`);
const obtenerSuscripcion = (id) => llamar('GET', `/preapproval/${encodeURIComponent(id)}`);
const obtenerCobroSuscripcion = (id) => llamar('GET', `/authorized_payments/${encodeURIComponent(id)}`);

/** Pagos aprobados de los últimos `dias` días (conciliación de transferencias). */
async function buscarPagos({ dias = 3 } = {}) {
  const fin = new Date();
  const ini = new Date(fin.getTime() - dias * 86400000);
  const q = new URLSearchParams({ sort: 'date_created', criteria: 'desc', range: 'date_created', begin_date: ini.toISOString(), end_date: fin.toISOString(), status: 'approved', limit: '100' });
  return llamar('GET', `/v1/payments/search?${q}`);
}

/**
 * Valida x-signature: "ts=<ts>,v1=<hmac>". Manifiesto:
 *   id:<data.id del query, en minúsculas si es alfanumérico>;request-id:<x-request-id>;ts:<ts>;
 * HMAC-SHA256 con MP_WEBHOOK_SECRET.
 */
function verificarFirma({ firma, requestId, dataId, secreto = process.env.MP_WEBHOOK_SECRET }) {
  if (!secreto || !firma) return false;
  const partes = Object.fromEntries(String(firma).split(',').map((p) => p.split('=').map((x) => x.trim())).filter((p) => p.length === 2));
  if (!partes.ts || !partes.v1) return false;
  const id = dataId !== undefined && dataId !== null && dataId !== '' ? (/^[a-z0-9]+$/i.test(String(dataId)) ? String(dataId).toLowerCase() : String(dataId)) : null;
  let manifiesto = '';
  if (id) manifiesto += `id:${id};`;
  if (requestId) manifiesto += `request-id:${requestId};`;
  manifiesto += `ts:${partes.ts};`;
  const esperado = crypto.createHmac('sha256', secreto).update(manifiesto).digest('hex');
  const a = Buffer.from(esperado);
  const b = Buffer.from(String(partes.v1));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  habilitado, crearPreferencia, crearSuscripcion, actualizarSuscripcion, obtenerPago, obtenerSuscripcion,
  obtenerCobroSuscripcion, buscarPagos, verificarFirma, urlWebhook,
};
