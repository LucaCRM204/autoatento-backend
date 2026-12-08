/**
 * Invitaciones y recuperación de contraseña (tabla password_resets del tenant).
 * El link apunta al CRM del tenant (tenancy/urls.linkTenant): dominio propio,
 * subdominio o APP_URL/t/<slug>.
 */
const crypto = require('crypto');
const pool = require('../db');
const mailer = require('./mailer');
const { linkTenant } = require('../tenancy/urls');
const { tenantNombre } = require('../tenancy/settings');

const HORAS = { reset: 1, invitacion: 72 };
const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

async function crearToken(userId, tipo = 'reset', { createdBy = null, ip = null, horas = null } = {}) {
  const token = crypto.randomBytes(32).toString('base64url');
  // Un link nuevo invalida los anteriores del mismo usuario
  await pool.execute('UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [userId]);
  await pool.execute(
    'INSERT INTO password_resets (user_id, token_hash, tipo, expires_at, created_by, ip) VALUES (?, ?, ?, NOW() + INTERVAL ? HOUR, ?, ?)',
    [userId, sha(token), tipo, horas || HORAS[tipo] || 1, createdBy, ip ? String(ip).slice(0, 64) : null]);
  return token;
}

/** Fila vigente del token (o null). */
async function buscarToken(token) {
  if (!token || String(token).length < 20) return null;
  const [rows] = await pool.execute(
    `SELECT pr.id, pr.user_id, pr.tipo, u.email, u.name, u.active
       FROM password_resets pr JOIN users u ON u.id = pr.user_id
      WHERE pr.token_hash = ? AND pr.used_at IS NULL AND pr.expires_at > NOW() AND COALESCE(u.bloqueado, 0) = 0 LIMIT 1`, [sha(token)]);
  return rows[0] || null;
}

async function marcarUsado(id) {
  await pool.execute('UPDATE password_resets SET used_at = NOW() WHERE id = ?', [id]);
}

async function enviarInvitacion(tenant, user, { invitadoPor = null, ip = null } = {}) {
  const token = await crearToken(user.id, 'invitacion', { createdBy: invitadoPor?.id || null, ip });
  const link = linkTenant(tenant, 'restablecer', { token });
  const empresa = tenantNombre(tenant);
  const r = await mailer.enviar({
    para: user.email,
    asunto: `Te invitaron al CRM de ${empresa}`,
    titulo: `Hola ${user.name || ''}`.trim(),
    parrafos: [
      `${invitadoPor?.name ? `${invitadoPor.name} te invitó` : 'Te invitaron'} a usar el CRM de ${empresa}.`,
      'Elegí tu contraseña para entrar. El link vence en 72 horas.',
    ],
    boton: 'Crear mi contraseña',
    link,
    pie: 'Si no esperabas este email, ignoralo.',
  });
  return { ...r, link };
}

async function enviarReset(tenant, user, { ip = null } = {}) {
  const token = await crearToken(user.id, 'reset', { ip });
  const link = linkTenant(tenant, 'restablecer', { token });
  const r = await mailer.enviar({
    para: user.email,
    asunto: 'Recuperá tu contraseña',
    titulo: 'Recuperar contraseña',
    parrafos: [
      `Pediste cambiar tu contraseña del CRM de ${tenantNombre(tenant)}.`,
      'El link vence en 1 hora y sirve una sola vez.',
    ],
    boton: 'Elegir contraseña nueva',
    link,
    pie: 'Si no lo pediste vos, ignorá este email: tu contraseña no cambia.',
  });
  return { ...r, link };
}

/**
 * Lo que se le devuelve al panel (dueño/admin o superadmin que pidió el link):
 * si el email no salió (por ejemplo, todavía sin RESEND_API_KEY), va el link
 * para copiarlo y mandarlo a mano. Si salió, el link no viaja en la respuesta.
 * Nunca se usa en "olvidé mi contraseña" (ahí no hay nadie autorizado mirando).
 */
function paraPanel(r) {
  return { enviada: !!r.ok, via: r.via, ...(r.ok ? {} : { link: r.link }) };
}

module.exports = { crearToken, buscarToken, marcarUsado, enviarInvitacion, enviarReset, paraPanel, sha };
