/**
 * Seña con Mercado Pago, a la cuenta del NEGOCIO (no a la de Sando Call).
 * El negocio vincula su cuenta con OAuth de Mercado Pago (botón "Conectar Mercado Pago"):
 * nunca se le piden claves. Variables (las carga Sando Call una sola vez, de su aplicación de MP):
 *   MP_OAUTH_CLIENT_ID, MP_OAUTH_CLIENT_SECRET   (aplicación de Mercado Pago con OAuth)
 *   MP_AUTH_URL (default https://auth.mercadopago.com.ar), MP_API_URL (default https://api.mercadopago.com)
 * Flujo: el turno queda "pendiente de seña" X minutos con un link de pago (preferencia de Checkout
 * Pro con external_reference atx:<slug>:<turno>). El aviso de MP (webhook) o la verificación antes
 * de liberarlo lo confirman. El webhook no se cree a sí mismo: se consulta el pago a MP.
 */
const axios = require('axios');
const pool = require('../../db');
const { currentTenant } = require('../../tenancy/context');
const integraciones = require('./integraciones');
const oauth = require('./estadoOAuth');
const T = require('./tiempo');

const api = () => String(process.env.MP_API_URL || 'https://api.mercadopago.com').replace(/\/+$/, '');
const auth = () => String(process.env.MP_AUTH_URL || 'https://auth.mercadopago.com.ar').replace(/\/+$/, '');
const disponible = () => !!(process.env.MP_OAUTH_CLIENT_ID && process.env.MP_OAUTH_CLIENT_SECRET);
const redirectUri = () => `${oauth.apiPublica()}/public/agenda/mp/callback`;
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });

function urlConexion({ userId }) {
  if (!disponible()) throw fail('La vinculación con Mercado Pago todavía no está habilitada en Sando Call', 503);
  const state = oauth.firmar({ t: currentTenant().slug, u: userId, i: 'mp' });
  const q = new URLSearchParams({ client_id: process.env.MP_OAUTH_CLIENT_ID, response_type: 'code', platform_id: 'mp', state, redirect_uri: redirectUri() });
  return `${auth()}/authorization?${q}`;
}

async function pedirToken(body) {
  const r = await axios.post(`${api()}/oauth/token`, {
    client_id: process.env.MP_OAUTH_CLIENT_ID, client_secret: process.env.MP_OAUTH_CLIENT_SECRET, ...body,
  }, { timeout: 15000, headers: { 'Content-Type': 'application/json' } });
  const d = r.data || {};
  if (!d.access_token) throw new Error('Mercado Pago no devolvió el token');
  return {
    access_token: d.access_token, refresh_token: d.refresh_token || null, user_id: d.user_id || null, public_key: d.public_key || null,
    expira: d.expires_in ? Date.now() + Number(d.expires_in) * 1000 : null,
  };
}

/** Callback del OAuth (ya dentro del tenant del state). Devuelve la cuenta vinculada. */
async function completarConexion(code) {
  const tok = await pedirToken({ grant_type: 'authorization_code', code: String(code), redirect_uri: redirectUri() });
  let cuenta = tok.user_id ? `Cuenta ${tok.user_id}` : 'Cuenta de Mercado Pago';
  try {
    const me = await axios.get(`${api()}/users/me`, { headers: { Authorization: `Bearer ${tok.access_token}` }, timeout: 10000 });
    cuenta = me.data?.nickname || me.data?.email || cuenta;
  } catch { /* el nombre es solo para mostrar */ }
  await integraciones.guardar('mercadopago', 0, { cuenta, datos: tok });
  return cuenta;
}

/** Token vigente del negocio (lo renueva si está por vencer). null si no conectó. */
async function token() {
  const i = await integraciones.leer('mercadopago', 0);
  if (!i?.datos?.access_token || i.estado === 'desconectado') return null;
  const d = i.datos;
  if (d.expira && d.refresh_token && d.expira - Date.now() < 7 * 86400000 && disponible()) {
    try {
      const nuevo = await pedirToken({ grant_type: 'refresh_token', refresh_token: d.refresh_token });
      await integraciones.guardar('mercadopago', 0, { cuenta: i.cuenta, datos: nuevo });
      return nuevo.access_token;
    } catch (e) {
      console.warn(`[agenda] ${currentTenant()?.slug}: no se pudo renovar el token de Mercado Pago (${e.message})`);
    }
  }
  return d.access_token;
}

async function conectado() {
  const i = await integraciones.leer('mercadopago', 0).catch(() => null);
  return !!i?.datos?.access_token && i.estado !== 'desconectado';
}

const referencia = (turnoId) => `atx:${currentTenant().slug}:${turnoId}`;

/** Link de pago de la seña. Devuelve la URL (init_point) o null. */
async function crearLink(turno) {
  const tk = await token();
  if (!tk || !turno.sena_monto) return null;
  const negocio = currentTenant()?.branding?.nombre || currentTenant()?.nombre || 'el negocio';
  const venceEn = Math.max(5 * 60000, T.aMs(turno.sena_vence) - T.ahoraMs());
  const r = await axios.post(`${api()}/checkout/preferences`, {
    items: [{ id: `turno-${turno.id}`, title: `Seña ${turno.servicio || 'turno'} - ${negocio}`.slice(0, 250), quantity: 1, unit_price: Number(turno.sena_monto), currency_id: 'ARS' }],
    external_reference: referencia(turno.id),
    notification_url: `${oauth.apiPublica()}/public/agenda/mp/webhook/${currentTenant().slug}`,
    expires: true,
    expiration_date_to: new Date(Date.now() + venceEn).toISOString(),
    statement_descriptor: String(negocio).slice(0, 22),
  }, { headers: { Authorization: `Bearer ${tk}` }, timeout: 15000 });
  return r.data?.init_point || null;
}

async function procesarPago(pago) {
  const ref = String(pago?.external_reference || '');
  const pref = `atx:${currentTenant().slug}:`;
  if (!ref.startsWith(pref) || pago.status !== 'approved') return { confirmado: false };
  const turnoId = Number(ref.slice(pref.length));
  const [[t]] = await pool.execute('SELECT id, sena_monto, estado FROM ag_turnos WHERE id = ?', [turnoId]);
  if (!t || Number(pago.transaction_amount) + 0.01 < Number(t.sena_monto || 0)) return { confirmado: false };
  const r = await require('./turnos').confirmarSena(turnoId, { pagoId: pago.id });
  if (r.confirmado && r.turno?.cliente_telefono) {
    const { tono } = await require('./config').get('bot');
    await require('./cola').encolar({ telefono: r.turno.cliente_telefono, texto: require('./mensajes').senaAcreditada(r.turno, { tono }), tipo: 'sena_ok', turnoId });
  }
  return { confirmado: r.confirmado, turnoId };
}

/** Aviso de Mercado Pago (tipo payment): se consulta el pago con el token del negocio. */
async function webhook(pagoId) {
  const tk = await token();
  if (!tk || !pagoId) return { confirmado: false };
  const r = await axios.get(`${api()}/v1/payments/${encodeURIComponent(pagoId)}`, { headers: { Authorization: `Bearer ${tk}` }, timeout: 15000 });
  return procesarPago(r.data);
}

/** ¿Ya se pagó la seña de este turno? (se usa antes de liberarlo). Si sí, lo confirma. */
async function verificar(turnoId) {
  const tk = await token();
  if (!tk) return false;
  const r = await axios.get(`${api()}/v1/payments/search`, {
    params: { external_reference: referencia(turnoId), status: 'approved' }, headers: { Authorization: `Bearer ${tk}` }, timeout: 15000,
  });
  for (const p of r.data?.results || []) if ((await procesarPago(p)).confirmado) return true;
  return false;
}

async function desconectar() {
  return integraciones.borrar('mercadopago', 0);
}

module.exports = { disponible, urlConexion, completarConexion, conectado, crearLink, webhook, verificar, desconectar, token };
