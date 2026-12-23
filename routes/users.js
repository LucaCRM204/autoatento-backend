/**
 * ============================================
 * USUARIOS DEL TENANT (/api/users)
 * ============================================
 * Va detrás de authenticateToken (server.js). Antes cualquier usuario logueado
 * (incluso un vendedor) podía crear dueños, cambiar roles o borrar usuarios. Ahora:
 *
 *   GET     /            cualquier usuario logueado (sin contraseñas)
 *   POST    /            permiso usuarios.crear
 *                        { name, email, role_id, reportsTo, password? }
 *                        sin password -> se manda invitación por email
 *   POST    /:id/invitar reenvía la invitación / link para elegir contraseña
 *   PUT     /:id         usuarios.editar según su alcance; cada uno puede cambiar
 *                        su propio nombre y contraseña
 *   DELETE  /:id         usuarios.eliminar (nunca a sí mismo ni al último dueño)
 *
 * Accesos (mismo alcance que editar; las contraseñas no se ven nunca, se manda un link):
 *   POST    /:id/link              link para elegir contraseña (un solo uso, 24 h)
 *   POST    /:id/link/whatsapp     { telefono? } el link por WhatsApp desde el número de la plataforma
 *   POST    /:id/forzar-cambio     { activo } elegir otra contraseña en el próximo ingreso
 *   POST    /:id/bloquear          { activo } bloquear / desbloquear (corta sus sesiones)
 *   POST    /:id/cerrar-sesiones   invalida todos sus ingresos
 *   PUT     /:id/telefono          { telefono } (cada uno puede cargar el suyo)
 *
 * Alcance (roles editables, services/roles.js; nunca por nombre de rol):
 *   - dueño (rol fijo 1): todo.
 *   - el resto, con el permiso de usuarios que corresponda y según el alcance de su rol:
 *     "todos" -> cualquier usuario; "equipo" -> los que cuelgan de él; "propios" -> nadie.
 *   - nadie da un rol con permisos o alcance que no tiene, ni el rol de dueño (solo un dueño),
 *     ni toca a un dueño si no es dueño, ni se cambia su propio rol.
 */
const express = require('express');
const crypto = require('crypto');
const pool = require('../db');
const bcrypt = require('bcrypt');
const dist = require('../services/distribucion.service'); // distribución ponderada
const cuentas = require('../services/cuentas');
const bajas = require('../services/bajas');
const { disconnectTenantUser } = require('../tenancy/realtime');
const { auditarUsuario } = require('../superadmin/audit');
const accesos = require('../services/accesos');
const router = express.Router();

const roles = require('../services/roles');
const { emitTenant, emitTenantUser } = require('../tenancy/realtime');
const MIN_PASSWORD = 8;
const esDueno = (u) => roles.esOwner(u);
// Clave técnica vieja (scripts, API anterior) -> id fijo. La clave no es el nombre visible.
const CLAVE_VIEJA = { owner: 1, 'dueño': 1, director: 2, admin: 2, gerente: 3, supervisor: 4, vendedor: 5, scoring: 6, administracion: 7 };

function err(status, msg) {
  const e = new Error(msg);
  e.status = status;
  return e;
}

const responder = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
  if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ ok: false, error: 'Ya hay un usuario con ese email' });
  console.error(`[USERS] ${req.method} ${req.path}:`, e);
  res.status(500).json({ ok: false, error: 'No se pudo completar la operación' });
});

/** Rol pedido en el body: role_id (o la clave vieja en `role`, por compatibilidad). */
async function rolPedido(b, actualId = null) {
  let id = b.role_id ?? null;
  if (id == null && b.role != null) id = CLAVE_VIEJA[String(b.role)] ?? null;
  if (id == null) id = actualId;
  if (id == null) return null;
  const rol = await roles.porId(pool, id);
  if (!rol) throw err(400, 'Rol inválido');
  return rol;
}

/** ¿El actor puede gestionar (crear/editar) a un usuario con este rol y jefe? Devuelve el motivo si no. */
async function motivoNoGestiona(actor, { rol, reportsTo, id = null, rolActualId = null }) {
  if (esDueno(actor)) return null;
  if (rol && !rol.activo) return 'Ese rol está desactivado';
  if (Number(rolActualId) === roles.OWNER_ID) return 'Solo un dueño puede editar a un dueño';
  if (rol) {
    const falta = roles.faltaParaDar(actor, rol);
    if (falta) return falta;
  }
  const alcance = roles.alcanceDe(actor);
  if (alcance === 'todos') return null;
  if (alcance === 'propios') return 'Tu rol no gestiona usuarios';
  const [lista] = await pool.query('SELECT id, reportsTo FROM users');
  const equipo = require('../services/acceso').equipoDe(lista, actor.id);
  equipo.delete(Number(actor.id));
  if (id !== null && !equipo.has(Number(id))) return 'Ese usuario no es de tu equipo';
  if (reportsTo == null || !(Number(reportsTo) === Number(actor.id) || equipo.has(Number(reportsTo)))) return 'Tiene que quedar dentro de tu equipo';
  return null;
}
async function exigir(actor, datos) {
  const m = await motivoNoGestiona(actor, datos);
  if (m) throw err(403, m);
}
const sobreUsuario = (u) => ({ rol: null, reportsTo: u.reportsTo, id: u.id, rolActualId: u.role_id });

async function quedaOtroDueno(excluirId, { soloDesbloqueados = false } = {}) {
  const [[{ n }]] = await pool.query(
    `SELECT COUNT(*) AS n FROM users WHERE role_id = ${roles.OWNER_ID} AND active = 1 ${soloDesbloqueados ? 'AND COALESCE(bloqueado, 0) = 0' : ''} AND id <> ?`, [excluirId]);
  return Number(n) > 0;
}

/** Avisa en vivo: la lista de usuarios cambió y, al afectado, que recargue sus permisos. */
function avisarCambio(userId = null) {
  try {
    emitTenant('usuarios:actualizados', { userId });
    if (userId) emitTenantUser(userId, 'permisos:actualizados', { userId });
  } catch (_) { /* sin socket no se corta la respuesta */ }
}

function validarDatos({ name, email, password }, { nuevo }) {
  if (nuevo || name !== undefined) {
    if (!String(name || '').trim() || String(name).length > 100) throw err(400, 'El nombre es obligatorio (máx. 100 caracteres)');
  }
  if (nuevo || email !== undefined) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim())) throw err(400, 'Email inválido');
  }
  if (password !== undefined && password !== null && password !== '' && String(password).length < MIN_PASSWORD) {
    throw err(400, `La contraseña tiene que tener al menos ${MIN_PASSWORD} caracteres`);
  }
}

const COLS = `u.id, u.name, u.email, u.role, u.role_id, r.nombre AS rol_nombre, r.color AS rol_color,
  COALESCE(r.alcance, 'propios') AS rol_alcance, COALESCE(r.recibe_leads, 0) AS recibe_leads, u.reportsTo, u.active, u.created_at, u.updated_at`;
const DESDE = 'FROM users u LEFT JOIN roles r ON r.id = u.role_id';
const fila = async (id) => (await pool.query(`SELECT ${COLS} ${DESDE} WHERE u.id = ?`, [id]))[0][0] || null;
/** Usuario con su estado de acceso (lo que devuelven alta y edición a los gestores). */
async function filaGestor(id) {
  const u = await fila(id);
  if (!u) return u;
  const a = await accesos.usuario(id).catch(() => null);
  return a ? { ...u, telefono: a.telefono, bloqueado: a.bloqueado, debe_cambiar_clave: a.debe_cambiar_clave, ultimo_ingreso: a.ultimo_ingreso } : u;
}

// GET /users  → lista usuarios
// Todos ven la lista (nombres y jerarquía para asignar y filtrar), pero el
// email solo lo ven quienes gestionan usuarios, y el resto solo el suyo y el de su equipo.
router.get('/', responder(async (req, res) => {
  const [rows] = await pool.query(`SELECT ${COLS} ${DESDE} ORDER BY u.id ASC`);
  if (roles.puede(req.user, 'usuarios', 'editar') || roles.puede(req.user, 'usuarios', 'crear')) {
    // Gestores: también estado de acceso (bloqueado, cambio obligado, teléfono, último ingreso)
    const acc = new Map((await accesos.listar()).map((u) => [Number(u.id), u]));
    return res.json(rows.map((u) => {
      const a = acc.get(Number(u.id));
      return a ? { ...u, telefono: a.telefono, bloqueado: a.bloqueado, debe_cambiar_clave: a.debe_cambiar_clave, ultimo_ingreso: a.ultimo_ingreso } : u;
    }));
  }
  const equipo = require('../services/acceso').equipoDe(rows, req.user.id);
  res.json(rows.map((u) => (equipo.has(Number(u.id)) ? u : { ...u, email: null })));
}));

// POST /users  → crear usuario (con contraseña o invitación por email)
router.post('/', responder(async (req, res) => {
  if (!roles.puede(req.user, 'usuarios', 'crear')) throw err(403, 'Tu rol no tiene permiso para crear usuarios');
  const b = req.body || {};
  const rol = await rolPedido(b, roles.IDS.vendedor);
  const reportsTo = rol.id === roles.OWNER_ID ? null : (b.reportsTo ?? null);
  validarDatos(b, { nuevo: true });
  await exigir(req.user, { rol, reportsTo });

  const invitar = !b.password;
  // Sin contraseña: una aleatoria que nadie conoce hasta que use el link de la invitación
  const password = invitar ? crypto.randomBytes(24).toString('base64url') : String(b.password);
  const hashed = await bcrypt.hash(password, 10);
  const [r] = await pool.query(
    'INSERT INTO users (name, email, password, role, role_id, reportsTo, active) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [String(b.name).trim(), String(b.email).trim().toLowerCase(), hashed, roles.legacyDe(rol), rol.id, reportsTo, b.active === 0 || b.active === false ? 0 : 1]);

  // Contraseña puesta por quien lo creó: provisoria, la cambia en el primer ingreso
  if (!invitar) await pool.query('UPDATE users SET debe_cambiar_clave = 1 WHERE id = ?', [r.insertId]);

  // Entra al reparto de su equipo y los porcentajes se reacomodan solos.
  try { await dist.invalidarPorUsuario(r.insertId); }
  catch (e) { console.error('[USERS CREATE] resync distribucion:', e.message); }

  const creado = await filaGestor(r.insertId);
  let invitacion = null;
  if (invitar) {
    const inv = await cuentas.enviarInvitacion(req.tenant, creado, { invitadoPor: req.user, ip: req.ip });
    invitacion = cuentas.paraPanel(inv);
  }
  await auditarUsuario(req, 'crear_usuario', { usuario_id: creado.id, email: creado.email, rol_id: rol.id, rol: rol.nombre, invitacion: !!invitar });
  avisarCambio();
  res.status(201).json({ ...creado, invitacion });
}));

// POST /users/:id/invitar  → reenvía el link para elegir contraseña
router.post('/:id/invitar', responder(async (req, res) => {
  const u = await fila(req.params.id);
  if (!u) throw err(404, 'Usuario inexistente');
  if (!roles.puede(req.user, 'usuarios', 'editar') && !roles.puede(req.user, 'usuarios', 'crear')) throw err(403, 'Tu rol no gestiona usuarios');
  await exigir(req.user, sobreUsuario(u));
  if (!u.active) throw err(400, 'El usuario está desactivado');
  const inv = await cuentas.enviarInvitacion(req.tenant, u, { invitadoPor: req.user, ip: req.ip });
  await auditarUsuario(req, 'invitar_usuario', { usuario_id: u.id, email: u.email });
  res.json({ ok: true, ...cuentas.paraPanel(inv) });
}));

// POST /users/:id/recuperar  → link para elegir contraseña nueva (vence en 1 hora).
// Sirve cuando el usuario se olvidó la contraseña y el email no llega.
router.post('/:id/recuperar', responder(async (req, res) => {
  const u = await fila(req.params.id);
  if (!u) throw err(404, 'Usuario inexistente');
  if (!roles.puede(req.user, 'usuarios', 'editar') && !roles.puede(req.user, 'usuarios', 'crear')) throw err(403, 'Tu rol no gestiona usuarios');
  await exigir(req.user, sobreUsuario(u));
  if (!u.active) throw err(400, 'El usuario está desactivado');
  const r = await cuentas.enviarReset(req.tenant, u, { ip: req.ip });
  await auditarUsuario(req, 'link_recuperacion', { usuario_id: u.id, email: u.email });
  res.json({ ok: true, ...cuentas.paraPanel(r) });
}));

// ─── Accesos ───
/** Usuario sobre el que el actor puede actuar (no a sí mismo, salvo que se permita). */
async function objetivo(req, { propio = false } = {}) {
  const id = Number(req.params.id);
  const u = await accesos.usuario(id);
  if (id === Number(req.user.id)) {
    if (!propio) throw err(400, 'Sobre tu propio usuario no podés hacer esto');
    return u;
  }
  if (!roles.puede(req.user, 'usuarios', 'editar')) throw err(403, 'Tu rol no tiene permiso para editar usuarios');
  const [[conRol]] = await pool.query('SELECT role_id FROM users WHERE id = ?', [id]);
  await exigir(req.user, { ...sobreUsuario(u), rolActualId: conRol?.role_id });
  if (!roles.puede(req.user, 'usuarios', 'editar') && !roles.puede(req.user, 'usuarios', 'crear')) throw err(403, 'Tu rol no gestiona usuarios');
  await exigir(req.user, sobreUsuario(u));
  return u;
}

router.post('/:id/link', responder(async (req, res) => {
  const u = await objetivo(req);
  const r = await accesos.link(req.tenant, u, { creadoPor: req.user.id, ip: req.ip });
  await auditarUsuario(req, 'link_contrasena', { usuario_id: u.id, email: u.email });
  res.json({ ok: true, ...r, user: { id: u.id, name: u.name, email: u.email } });
}));

router.post('/:id/link/whatsapp', responder(async (req, res) => {
  const u = await objetivo(req);
  const r = await accesos.mandarLink(req.tenant, u, { telefono: req.body?.telefono || null, creadoPor: req.user.id, ip: req.ip });
  await auditarUsuario(req, 'link_contrasena_whatsapp', { usuario_id: u.id, email: u.email, enviado: r.enviado, telefono: r.telefono || null });
  res.json({ ok: true, ...r });
}));

router.post('/:id/forzar-cambio', responder(async (req, res) => {
  const u = await objetivo(req);
  const activo = req.body?.activo !== false;
  await accesos.forzarCambio(u, activo);
  await auditarUsuario(req, activo ? 'forzar_cambio_clave' : 'quitar_cambio_clave', { usuario_id: u.id, email: u.email });
  res.json({ ok: true, usuario: await accesos.usuario(u.id) });
}));

router.post('/:id/bloquear', responder(async (req, res) => {
  const u = await objetivo(req);
  const activo = req.body?.activo !== false;
  if (activo && esDueno(u)) {
    if (!(await quedaOtroDueno(u.id, { soloDesbloqueados: true }))) throw err(400, 'La cuenta tiene que tener al menos un dueño que pueda entrar');
  }
  await accesos.bloquear(u, activo);
  await auditarUsuario(req, activo ? 'bloquear_usuario' : 'desbloquear_usuario', { usuario_id: u.id, email: u.email });
  res.json({ ok: true, usuario: await accesos.usuario(u.id) });
}));

router.post('/:id/cerrar-sesiones', responder(async (req, res) => {
  const u = await objetivo(req, { propio: true });
  await accesos.cerrarSesiones(u);
  await auditarUsuario(req, 'cerrar_sesiones', { usuario_id: u.id, email: u.email });
  res.json({ ok: true, usuario: await accesos.usuario(u.id) });
}));

router.put('/:id/telefono', responder(async (req, res) => {
  const u = await objetivo(req, { propio: true });
  const tel = await accesos.setTelefono(u, req.body?.telefono);
  await auditarUsuario(req, 'telefono_usuario', { usuario_id: u.id, email: u.email, telefono: tel });
  res.json({ ok: true, telefono: tel, usuario: await accesos.usuario(u.id) });
}));

// PUT /users/:id  → actualizar usuario
router.put('/:id', responder(async (req, res) => {
  const id = Number(req.params.id);
  const actual = await fila(id);
  if (!actual) throw err(404, 'Usuario inexistente');
  const b = { ...(req.body || {}) };
  // Los usuarios que vinieron de un CRM viejo entran con un nombre, no con un email: si no cambia, queda como está
  if (b.email !== undefined && String(b.email ?? '').trim().toLowerCase() === String(actual.email).trim().toLowerCase()) delete b.email;
  validarDatos(b, { nuevo: false });

  const propio = id === Number(req.user.id);
  // true/1, "3"/3 y null/"" son lo mismo (el front manda el usuario completo)
  const norm = (f, v) => (f === 'active' ? (v ? 1 : 0) : f === 'reportsTo' ? (v === null || v === undefined || v === '' ? null : Number(v)) : String(v ?? '').trim().toLowerCase());
  const cambia = (f) => f in b && norm(f, b[f]) !== norm(f, actual[f]);
  // El rol se pide por role_id (o la clave vieja en `role`); se compara por id
  const rolNuevo = ('role_id' in b || 'role' in b) ? await rolPedido(b, actual.role_id) : null;
  const cambiaRol = !!rolNuevo && Number(rolNuevo.id) !== Number(actual.role_id);
  const sensibles = [...(cambiaRol ? ['rol'] : []), ...['reportsTo', 'active', 'email'].filter(cambia)];

  if (propio) {
    // Cada uno puede cambiar su nombre y su contraseña. Para lo demás hace
    // falta otro gestor (así nadie se desactiva ni se cambia el rol solo),
    // salvo el dueño, que puede editarse el email.
    const prohibidos = sensibles.filter((f) => !(f === 'email' && esDueno(req.user)));
    if (prohibidos.length) throw err(403, 'No podés cambiar tu propio rol, equipo o estado');
  } else {
    if (!roles.puede(req.user, 'usuarios', 'editar')) throw err(403, 'Tu rol no tiene permiso para editar usuarios');
    const reportsToDestino = 'reportsTo' in b ? b.reportsTo : actual.reportsTo;
    await exigir(req.user, { rol: null, reportsTo: actual.reportsTo, id, rolActualId: actual.role_id });
    await exigir(req.user, { rol: cambiaRol ? rolNuevo : null, reportsTo: reportsToDestino, id, rolActualId: actual.role_id });
  }

  // No dejar la cuenta sin dueño activo
  if (esDueno(actual) && (cambiaRol || (cambia('active') && !Number(b.active)))) {
    if (!(await quedaOtroDueno(id))) throw err(400, 'La cuenta tiene que tener al menos un dueño activo');
  }

  const sets = [];
  const vals = [];
  const rolFinalId = cambiaRol ? rolNuevo.id : Number(actual.role_id);
  for (const f of ['name', 'email', 'reportsTo', 'active']) {
    if (!(f in b)) continue;
    sets.push(`${f} = ?`);
    if (f === 'email') vals.push(String(b.email).trim().toLowerCase());
    else if (f === 'active') vals.push(b.active ? 1 : 0);
    else if (f === 'reportsTo') vals.push(rolFinalId === roles.OWNER_ID ? null : b.reportsTo ?? null);
    else vals.push(String(b.name).trim());
  }
  if (cambiaRol) {
    sets.push('role_id = ?', 'role = ?');
    vals.push(rolNuevo.id, roles.legacyDe(rolNuevo));
    if (rolNuevo.id === roles.OWNER_ID && !('reportsTo' in b)) sets.push('reportsTo = NULL');
  }
  if (b.password) {
    sets.push('password = ?');
    vals.push(await bcrypt.hash(String(b.password), 10));
    // Una contraseña que puso otro es provisoria: la tiene que cambiar al entrar, y se cierran sus sesiones
    if (!propio) {
      sets.push('debe_cambiar_clave = 1', 'sesiones_desde = FROM_UNIXTIME(?)');
      vals.push(accesos.corte());
    }
  }
  if (!sets.length) return res.status(400).json({ ok: false, error: 'Nada para actualizar' });
  vals.push(id);
  await pool.query(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, vals);

  // Desactivarlo desde "Editar" es una baja: se reparten sus leads abiertos
  if (cambia('active') && !b.active) {
    const r = await bajas.darDeBaja({ ...actual, reportsTo: 'reportsTo' in b ? b.reportsTo : actual.reportsTo }, req.user);
    disconnectTenantUser(id);
    await auditarUsuario(req, 'baja_usuario', { usuario_id: id, ...r });
  }

  // Si lo desactivaron, lo reactivaron o lo cambiaron de equipo,
  // sale/entra del reparto en el acto y los demás se reacomodan.
  if (sensibles.some((f) => ['active', 'reportsTo', 'rol'].includes(f))) {
    try { await dist.invalidarPorUsuario(id); }
    catch (e) { console.error('[USERS UPDATE] resync distribucion:', e.message); }
  }
  if (sensibles.length || b.password) {
    await auditarUsuario(req, 'editar_usuario', {
      usuario_id: id, campos: [...sensibles, ...(b.password ? ['password'] : [])],
      ...(cambiaRol ? { rol_antes: actual.role_id, rol_despues: rolNuevo.id, rol: rolNuevo.nombre } : {}),
    });
    avisarCambio(id);
  }
  res.json(await filaGestor(id));
}));

// GET /users/:id/baja  → qué pasa si se lo da de baja (leads abiertos, equipo)
router.get('/:id/baja', responder(async (req, res) => {
  const u = await fila(Number(req.params.id));
  if (!u) throw err(404, 'Usuario inexistente');
  if (!roles.puede(req.user, 'usuarios', 'editar')) throw err(403, 'Tu rol no tiene permiso para dar de baja usuarios');
  await exigir(req.user, sobreUsuario(u));
  res.json({ ok: true, ...(await bajas.previsualizar(u.id)) });
}));

// POST /users/:id/baja  → dar de baja: no entra más y sus leads abiertos se reparten
router.post('/:id/baja', responder(async (req, res) => {
  const id = Number(req.params.id);
  const u = await fila(id);
  if (!u) throw err(404, 'Usuario inexistente');
  if (id === Number(req.user.id)) throw err(400, 'No podés darte de baja a vos mismo');
  if (!roles.puede(req.user, 'usuarios', 'editar')) throw err(403, 'Tu rol no tiene permiso para dar de baja usuarios');
  await exigir(req.user, sobreUsuario(u));
  if (!u.active) throw err(409, 'El usuario ya estaba dado de baja');
  if (esDueno(u) && !(await quedaOtroDueno(id))) throw err(400, 'La cuenta tiene que tener al menos un dueño activo');
  const r = await bajas.darDeBaja(u, req.user);
  disconnectTenantUser(id);
  await auditarUsuario(req, 'baja_usuario', { usuario_id: id, email: u.email, ...r });
  avisarCambio();
  res.json({ ok: true, ...r, usuario: await fila(id) });
}));

// DELETE /users/:id  → eliminar usuario (permiso usuarios.eliminar)
router.delete('/:id', responder(async (req, res) => {
  const id = Number(req.params.id);
  if (!roles.puede(req.user, 'usuarios', 'eliminar')) throw err(403, 'Tu rol no tiene permiso para eliminar usuarios');
  if (id === Number(req.user.id)) throw err(400, 'No podés eliminarte a vos mismo');
  const prev = await fila(id);
  if (!prev) throw err(404, 'Usuario inexistente');
  await exigir(req.user, sobreUsuario(prev));
  if (esDueno(prev) && !(await quedaOtroDueno(id))) throw err(400, 'La cuenta tiene que tener al menos un dueño activo');

  // Antes de borrarlo, sus leads abiertos y su equipo pasan a otros (igual que la baja)
  if (prev.active) await bajas.darDeBaja(prev, req.user);
  disconnectTenantUser(id);
  await pool.query('DELETE FROM users WHERE id = ?', [id]);
  await pool.query('DELETE FROM distribucion_pesos WHERE user_id = ?', [id]);

  if (prev.reportsTo) {
    try { await dist.sincronizarEquipo(prev.reportsTo); }
    catch (e) { console.error('[USERS DELETE] resync distribucion:', e.message); }
  }
  await auditarUsuario(req, 'eliminar_usuario', { usuario_id: id, email: prev.email, rol_id: prev.role_id, rol: prev.rol_nombre });
  avisarCambio();
  res.json({ ok: true });
}));

module.exports = router;
