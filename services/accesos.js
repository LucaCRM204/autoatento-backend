/**
 * Accesos de los usuarios de un tenant (migración 015). Lo usan el panel superadmin
 * (Tenants → cuenta → Usuarios) y el dueño desde su CRM (Usuarios), con la misma lógica:
 *
 *   listar()                 usuarios con rol, estado y último ingreso
 *   link(tenant, u)          link de un solo uso para elegir contraseña (vence en 24 h)
 *   mandarLink(...)          el link por WhatsApp desde el número de la plataforma
 *   forzarCambio(u, on)      tiene que elegir otra contraseña en el próximo ingreso
 *   bloquear(u, on)          no puede entrar; corta sus sesiones al bloquear
 *   cerrarSesiones(u)        invalida todos sus tokens y corta los sockets
 *   problemaSesion(fila, jwt) lo usan el middleware de auth y el socket
 *
 * Las contraseñas solo se guardan como hash (bcrypt) y nadie las ve: se cambian con un link.
 * Corre en el contexto del tenant (runWithTenant): `pool` es la base del tenant.
 */
const pool = require('../db');
const cuentas = require('./cuentas');
const waCasa = require('./waCasa');
const { linkTenant } = require('../tenancy/urls');
const { tenantNombre } = require('../tenancy/settings');
const { disconnectTenantUser } = require('../tenancy/realtime');

const LINK_HORAS = 24;

/**
 * Corte de sesiones: los tokens con iat (segundos) menor al corte dejan de valer. Se calcula con el
 * reloj de este servidor (no el de la base) y es el segundo siguiente, así un token emitido en este
 * mismo segundo también queda afuera. Se guarda con FROM_UNIXTIME y se lee con UNIX_TIMESTAMP.
 */
const corte = () => Math.floor(Date.now() / 1000) + 1;
/** Antes de emitir un token nuevo, esperar a que pase el corte (como mucho ~1 s). */
async function esperarCorte(ts) {
  const falta = Number(ts || 0) * 1000 - Date.now();
  if (falta > 0) await new Promise((r) => setTimeout(r, Math.min(falta, 2000) + 20));
}
const err = (status, msg) => Object.assign(new Error(msg), { status });

const COLS = `u.id, u.name, u.email, u.role, u.role_id, u.reportsTo, u.active, u.telefono, u.bloqueado, u.debe_cambiar_clave,
  (SELECT MAX(l.created_at) FROM user_logins l WHERE l.user_id = u.id) AS ultimo_ingreso`;

const vista = (u) => u && ({
  id: u.id, name: u.name, email: u.email, role: u.role, role_id: u.role_id ?? null, reportsTo: u.reportsTo ?? null,
  active: !!u.active, bloqueado: !!u.bloqueado, debe_cambiar_clave: !!u.debe_cambiar_clave,
  telefono: u.telefono || null, ultimo_ingreso: u.ultimo_ingreso || null,
});

async function listar() {
  const [rows] = await pool.query(
    `SELECT ${COLS} FROM users u WHERE u.email NOT LIKE '%@sistema.local'
      ORDER BY u.active DESC, (SELECT r.orden FROM roles r WHERE r.id = u.role_id), u.name`);
  return rows.map(vista);
}

async function usuario(id) {
  const [[u]] = await pool.query(`SELECT ${COLS} FROM users u WHERE u.id = ? AND u.email NOT LIKE '%@sistema.local'`, [Number(id)]);
  if (!u) throw err(404, 'Usuario inexistente');
  return vista(u);
}

/** Link para elegir contraseña (un solo uso, 24 h). Uno nuevo invalida los anteriores. */
async function link(tenant, u, { creadoPor = null, ip = null } = {}) {
  if (!u.active) throw err(409, 'El usuario está dado de baja: reactivalo primero');
  if (u.bloqueado) throw err(409, 'El usuario está bloqueado: desbloquealo primero');
  const token = await cuentas.crearToken(u.id, 'reset', { createdBy: creadoPor, ip, horas: LINK_HORAS });
  return { link: linkTenant(tenant, 'restablecer', { token }), vence_en: `${LINK_HORAS} horas` };
}

function textoLink(tenant, u, lnk, horas = LINK_HORAS) {
  return `Hola${u.name ? ` ${u.name.split(' ')[0]}` : ''}! Para elegir tu contraseña del CRM de ${tenantNombre(tenant)} entrá a este link (sirve una sola vez y vence en ${horas === 1 ? '1 hora' : `${horas} horas`}):\n${lnk}\n\nSi no lo pediste, ignorá este mensaje: tu contraseña no cambia.`;
}

/** Genera un link y lo manda por WhatsApp (al teléfono indicado o al del usuario). */
async function mandarLink(tenant, u, { telefono = null, creadoPor = null, ip = null } = {}) {
  const destino = waCasa.normalizar(telefono || u.telefono);
  if (!destino) throw err(400, u.telefono || telefono ? waCasa.MOTIVOS.telefono_invalido : 'El usuario no tiene teléfono cargado: cargalo o copiá el link');
  const l = await link(tenant, u, { creadoPor, ip });
  const r = await waCasa.enviar(destino, textoLink(tenant, u, l.link));
  // Si no salió, el link va en la respuesta para copiarlo (quien lo pidió está autorizado)
  return r.ok
    ? { enviado: true, telefono: destino, simulado: !!r.simulado, vence_en: l.vence_en }
    : { enviado: false, error: waCasa.MOTIVOS[r.motivo] || 'El WhatsApp no salió', link: l.link, vence_en: l.vence_en };
}

async function setTelefono(u, telefono) {
  const vacio = telefono === null || telefono === undefined || String(telefono).trim() === '';
  const tel = vacio ? null : waCasa.normalizar(telefono);
  if (!vacio && !tel) throw err(400, waCasa.MOTIVOS.telefono_invalido);
  await pool.execute('UPDATE users SET telefono = ? WHERE id = ?', [tel, u.id]);
  return tel;
}

async function forzarCambio(u, activo) {
  await pool.execute('UPDATE users SET debe_cambiar_clave = ? WHERE id = ?', [activo ? 1 : 0, u.id]);
}

async function cerrarSesiones(u) {
  await pool.execute('UPDATE users SET sesiones_desde = FROM_UNIXTIME(?) WHERE id = ?', [corte(), u.id]);
  disconnectTenantUser(u.id);
}

async function bloquear(u, activo) {
  if (activo) {
    await pool.execute('UPDATE users SET bloqueado = 1, sesiones_desde = FROM_UNIXTIME(?) WHERE id = ?', [corte(), u.id]);
    // Un link pendiente tampoco sirve mientras esté bloqueado
    await pool.execute('UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [u.id]);
    disconnectTenantUser(u.id);
  } else {
    await pool.execute('UPDATE users SET bloqueado = 0 WHERE id = ?', [u.id]);
  }
}

/**
 * ¿La sesión de este token sigue valiendo? fila: { bloqueado, sesiones_ts } (sesiones_ts =
 * UNIX_TIMESTAMP(sesiones_desde)). Devuelve null o { codigo, error }.
 */
function problemaSesion(fila, decoded) {
  if (!fila) return null;
  if (Number(fila.bloqueado) === 1) return { codigo: 'usuario_bloqueado', error: 'Tu usuario está bloqueado. Hablá con el dueño de la cuenta.' };
  const desde = Number(fila.sesiones_ts) || 0;
  if (desde && Number(decoded?.iat || 0) < desde) return { codigo: 'sesion_cerrada', error: 'Tu sesión se cerró. Volvé a iniciar sesión.' };
  return null;
}

module.exports = {
  listar, usuario, link, mandarLink, textoLink, setTelefono, forzarCambio, cerrarSesiones, bloquear, problemaSesion, LINK_HORAS, vista, corte, esperarCorte,
};
