/**
 * Vincular el WhatsApp de una cuenta (bot de la plataforma, un número por cuenta) sin contraseñas:
 *
 *   - Superadmin: desde el panel (Tenants → cuenta → WhatsApp).
 *   - Dueño (y director/gerente): desde su CRM (sección WhatsApp).
 *   - Link de vinculación: un link de un solo uso que vence en 1 hora, para mandarle al cliente
 *     y que escanee el QR él mismo desde su teléfono. Sirve para conectar ese número y nada más:
 *     no da acceso al CRM ni puede desconectar. Al conectarse queda usado.
 *
 * Tabla wa_vinculos (migración 015) en la base del tenant: solo se guarda el sha256 del token.
 * Las funciones corren en el contexto del tenant (runWithTenant).
 */
const crypto = require('crypto');
const pool = require('../db');
const registry = require('../tenancy/registry');
const provision = require('../tenancy/provision');
const { currentTenant } = require('../tenancy/context');
const { linkTenant } = require('../tenancy/urls');
const waBot = require('./waBot');

const HORAS = 1;
const hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const err = (status, msg) => Object.assign(new Error(msg), { status });

/** ¿Esta cuenta usa el bot de la plataforma? (las que tienen bot propio se manejan aparte) */
function disponible(t = currentTenant()) {
  return !t?.config?.wa_bot_url && !!(process.env.PYMEATENTA_BOT_URL && process.env.PYMEATENTA_BOT_SECRET);
}

/** Key whatsapp-bot del tenant (la usa el bot para escribirle al CRM); si no tiene, la crea sin tocar las otras. */
async function asegurarKeyBot(tenantId) {
  registry.invalidate();
  const t = await registry.getById(Number(tenantId));
  if (!t) throw err(404, 'Tenant inexistente');
  const keys = { ...(registry.secretsOf(t)?.lead_api_keys || {}) };
  if (keys['whatsapp-bot']) return { key: keys['whatsapp-bot'], creada: false };
  keys['whatsapp-bot'] = crypto.randomBytes(24).toString('base64url');
  await provision.actualizarTenant(t.id, { config: { lead_api_keys: keys } });
  registry.invalidate();
  return { key: keys['whatsapp-bot'], creada: true };
}

/** Estado del número: { alcanzable, estado, telefono, qr, registrado, desde } */
async function estado(t = currentTenant()) {
  return waBot.estadoConexion(t);
}

/**
 * Pide el QR. Si ya está conectado no hace nada (nunca corta una sesión que anda).
 * Devuelve el estado del bot después del pedido.
 */
async function conectar(t = currentTenant()) {
  if (!disponible(t)) throw err(409, 'Esta cuenta no usa el WhatsApp de Alluma CRM');
  if (t.estado && t.estado !== 'activo') throw err(409, 'La cuenta no está activa');
  const actual = await estado(t);
  if (actual.estado === 'conectado') return { ...actual, ya_conectado: true };
  const k = await asegurarKeyBot(t.id);
  const r = await waBot.llamarBot('post', '/conectar', { crm_key: k.key }, { tenant: t, timeout: 20000 });
  return { alcanzable: true, estado: r.estado || 'esperando_qr', telefono: r.telefono || null, qr: r.qr || null, registrado: true, key_nueva: k.creada };
}

/** Cierra la sesión de WhatsApp (hay que volver a escanear). Solo superadmin y dueño, nunca el link. */
async function desconectar(t = currentTenant()) {
  if (!disponible(t)) throw err(409, 'Esta cuenta no usa el WhatsApp de Alluma CRM');
  const r = await waBot.llamarBot('post', '/desconectar', {}, { tenant: t, timeout: 20000 });
  await provision.actualizarTenant(t.id, { config: { wa_estado: { estado: 'desconectado', telefono: null, desde: new Date().toISOString() } } });
  registry.invalidate();
  return r;
}

/** Link de vinculación (1 h, un solo uso). Uno nuevo invalida los anteriores. */
async function crearLink(t = currentTenant(), { creadoPor = null } = {}) {
  if (!disponible(t)) throw err(409, 'Esta cuenta no usa el WhatsApp de Alluma CRM');
  const token = crypto.randomBytes(24).toString('base64url');
  await pool.execute('UPDATE wa_vinculos SET used_at = NOW() WHERE used_at IS NULL');
  await pool.execute(
    'INSERT INTO wa_vinculos (token_hash, expires_at, creado_por) VALUES (?, DATE_ADD(NOW(), INTERVAL ? HOUR), ?)',
    [hash(token), HORAS, creadoPor ? String(creadoPor).slice(0, 160) : null]);
  return { link: linkTenant(t, 'vincular', { token }), vence_en: '1 hora' };
}

function textoLink(t, link) {
  const { tenantNombre } = require('../tenancy/settings');
  return `Hola! Para conectar el WhatsApp de ${tenantNombre(t)} con el bot, abrí este link en una computadora (o en otro teléfono) y escaneá el código QR con el WhatsApp del número que querés conectar (Dispositivos vinculados → Vincular un dispositivo).\n${link}\n\nEl link sirve una sola vez y vence en 1 hora.`;
}

async function vinculoValido(token) {
  if (!token || String(token).length < 20) return null;
  const [[v]] = await pool.execute(
    'SELECT id FROM wa_vinculos WHERE token_hash = ? AND used_at IS NULL AND expires_at > NOW()', [hash(token)]);
  return v || null;
}

const INVALIDO = 'El link no es válido, ya se usó o venció. Pedile uno nuevo a quien te lo mandó.';

/**
 * Página pública del link: estado del número y, si hace falta, el QR.
 * accion 'conectar' pide el QR. Cuando queda conectado, el link se marca usado.
 * No devuelve datos de la cuenta más allá del nombre.
 */
async function usarLink(token, { accion = 'estado' } = {}) {
  const t = currentTenant();
  const v = await vinculoValido(token);
  if (!v) throw err(410, INVALIDO);
  if (!disponible(t)) throw err(409, 'Esta cuenta no usa el WhatsApp de Alluma CRM');
  const e = accion === 'conectar' ? await conectar(t) : await estado(t);
  const conectado = e.estado === 'conectado';
  if (conectado) await pool.execute('UPDATE wa_vinculos SET used_at = NOW() WHERE id = ?', [v.id]);
  const { tenantNombre } = require('../tenancy/settings');
  return {
    cuenta: tenantNombre(t),
    estado: e.alcanzable === false ? 'sin_respuesta' : e.estado,
    qr: conectado ? null : e.qr || null,
    telefono: conectado ? e.telefono || null : null,
    usado: conectado,
  };
}

module.exports = { disponible, asegurarKeyBot, estado, conectar, desconectar, crearLink, textoLink, usarLink, hash, HORAS, INVALIDO };
