/**
 * ============================================
 * USUARIOS DEL TENANT (/api/users)
 * ============================================
 * Va detrás de authenticateToken (server.js). Antes cualquier usuario logueado
 * (incluso un vendedor) podía crear dueños, cambiar roles o borrar usuarios. Ahora:
 *
 *   GET     /            cualquier usuario logueado (sin contraseñas)
 *   POST    /            dueño, admin (director) o gerente
 *                        { name, email, role, reportsTo, password? }
 *                        sin password -> se manda invitación por email
 *   POST    /:id/invitar reenvía la invitación / link para elegir contraseña
 *   PUT     /:id         gestores según su alcance; cada uno puede cambiar
 *                        su propio nombre y contraseña
 *   DELETE  /:id         dueño o admin (nunca a sí mismo ni al último dueño)
 *
 * Accesos (mismo alcance que editar; las contraseñas no se ven nunca, se manda un link):
 *   POST    /:id/link              link para elegir contraseña (un solo uso, 24 h)
 *   POST    /:id/link/whatsapp     { telefono? } el link por WhatsApp desde el número de la plataforma
 *   POST    /:id/forzar-cambio     { activo } elegir otra contraseña en el próximo ingreso
 *   POST    /:id/bloquear          { activo } bloquear / desbloquear (corta sus sesiones)
 *   POST    /:id/cerrar-sesiones   invalida todos sus ingresos
 *   PUT     /:id/telefono          { telefono } (cada uno puede cargar el suyo)
 *
 * Alcance:
 *   - owner (dueño): todo.
 *   - director (admin): todo menos crear, editar o borrar dueños.
 *   - gerente: solo supervisores y vendedores de su equipo (que le reportan
 *     directo o a través de un supervisor suyo).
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

const ROLES = ['owner', 'director', 'gerente', 'supervisor', 'vendedor'];
const MIN_PASSWORD = 8;
const esDueno = (u) => u.role === 'owner' || u.role === 'dueño';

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

/** Ids del equipo de un gerente (supervisores y vendedores debajo de él). */
async function equipoDe(liderId) {
  const [rows] = await pool.query('SELECT id, reportsTo FROM users');
  const hijos = new Map();
  for (const r of rows) {
    if (!hijos.has(r.reportsTo)) hijos.set(r.reportsTo, []);
    hijos.get(r.reportsTo).push(r.id);
  }
  const out = new Set();
  const pila = [...(hijos.get(liderId) || [])];
  while (pila.length) {
    const id = pila.pop();
    if (out.has(id)) continue;
    out.add(id);
    pila.push(...(hijos.get(id) || []));
  }
  return out;
}

/** ¿El actor puede gestionar (crear/editar) a un usuario con este rol y jefe? */
async function puedeGestionar(actor, { role, reportsTo, id = null }) {
  if (esDueno(actor)) return true;
  if (actor.role === 'director') return !['owner', 'dueño'].includes(role);
  if (actor.role === 'gerente') {
    if (!['supervisor', 'vendedor'].includes(role)) return false;
    const equipo = await equipoDe(actor.id);
    if (id !== null && !equipo.has(Number(id))) return false;
    return reportsTo == null ? false : Number(reportsTo) === Number(actor.id) || equipo.has(Number(reportsTo));
  }
  return false;
}

function validarDatos({ name, email, role, password }, { nuevo }) {
  if (nuevo || name !== undefined) {
    if (!String(name || '').trim() || String(name).length > 100) throw err(400, 'El nombre es obligatorio (máx. 100 caracteres)');
  }
  if (nuevo || email !== undefined) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim())) throw err(400, 'Email inválido');
  }
  if (nuevo || role !== undefined) {
    if (!ROLES.includes(role)) throw err(400, `Rol inválido (${ROLES.join(', ')})`);
  }
  if (password !== undefined && password !== null && password !== '' && String(password).length < MIN_PASSWORD) {
    throw err(400, `La contraseña tiene que tener al menos ${MIN_PASSWORD} caracteres`);
  }
}

const COLS = 'id, name, email, role, reportsTo, active, created_at, updated_at';
const fila = async (id) => (await pool.query(`SELECT ${COLS} FROM users WHERE id = ?`, [id]))[0][0] || null;
/** Usuario con su estado de acceso (lo que devuelven alta y edición a los gestores). */
async function filaGestor(id) {
  const u = await fila(id);
  if (!u) return u;
  const a = await accesos.usuario(id).catch(() => null);
  return a ? { ...u, telefono: a.telefono, bloqueado: a.bloqueado, debe_cambiar_clave: a.debe_cambiar_clave, ultimo_ingreso: a.ultimo_ingreso } : u;
}

// GET /users  → lista usuarios
// Todos ven la lista (nombres y jerarquía para asignar y filtrar), pero el
// email solo lo ven dueño/admin/gerente, y el resto solo el suyo y el de su equipo.
router.get('/', responder(async (req, res) => {
  const [rows] = await pool.query(`SELECT ${COLS} FROM users ORDER BY id ASC`);
  if (['owner', 'dueño', 'director', 'gerente'].includes(req.user.role)) {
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
  const b = req.body || {};
  const role = b.role || 'vendedor';
  const reportsTo = role === 'owner' ? null : (b.reportsTo ?? null);
  validarDatos({ ...b, role }, { nuevo: true });
  if (!(await puedeGestionar(req.user, { role, reportsTo }))) throw err(403, 'No tenés permisos para crear un usuario con ese rol o en ese equipo');

  const invitar = !b.password;
  // Sin contraseña: una aleatoria que nadie conoce hasta que use el link de la invitación
  const password = invitar ? crypto.randomBytes(24).toString('base64url') : String(b.password);
  const hashed = await bcrypt.hash(password, 10);
  const [r] = await pool.query(
    'INSERT INTO users (name, email, password, role, reportsTo, active) VALUES (?, ?, ?, ?, ?, ?)',
    [String(b.name).trim(), String(b.email).trim().toLowerCase(), hashed, role, reportsTo, b.active === 0 || b.active === false ? 0 : 1]);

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
  await auditarUsuario(req, 'crear_usuario', { usuario_id: creado.id, email: creado.email, role, invitacion: !!invitar });
  res.status(201).json({ ...creado, invitacion });
}));

// POST /users/:id/invitar  → reenvía el link para elegir contraseña
router.post('/:id/invitar', responder(async (req, res) => {
  const u = await fila(req.params.id);
  if (!u) throw err(404, 'Usuario inexistente');
  if (!(await puedeGestionar(req.user, { role: u.role, reportsTo: u.reportsTo, id: u.id }))) throw err(403, 'No tenés permisos sobre este usuario');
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
  if (!(await puedeGestionar(req.user, { role: u.role, reportsTo: u.reportsTo, id: u.id }))) throw err(403, 'No tenés permisos sobre este usuario');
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
  if (!(await puedeGestionar(req.user, { role: u.role, reportsTo: u.reportsTo, id: u.id }))) throw err(403, 'No tenés permisos sobre este usuario');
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
    const [[{ n }]] = await pool.query(
      "SELECT COUNT(*) AS n FROM users WHERE role IN ('owner','dueño') AND active = 1 AND COALESCE(bloqueado, 0) = 0 AND id <> ?", [u.id]);
    if (!n) throw err(400, 'La cuenta tiene que tener al menos un dueño que pueda entrar');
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
  const b = req.body || {};
  validarDatos(b, { nuevo: false });

  const propio = id === Number(req.user.id);
  // true/1, "3"/3 y null/"" son lo mismo (el front manda el usuario completo)
  const norm = (f, v) => (f === 'active' ? (v ? 1 : 0) : f === 'reportsTo' ? (v === null || v === undefined || v === '' ? null : Number(v)) : String(v ?? '').trim().toLowerCase());
  const cambia = (f) => f in b && norm(f, b[f]) !== norm(f, actual[f]);
  const sensibles = ['role', 'reportsTo', 'active', 'email'].filter(cambia);

  if (propio) {
    // Cada uno puede cambiar su nombre y su contraseña. Para lo demás hace
    // falta otro gestor (así nadie se desactiva ni se cambia el rol solo),
    // salvo el dueño, que puede editarse el email.
    const prohibidos = sensibles.filter((f) => !(f === 'email' && esDueno(req.user)));
    if (prohibidos.length) throw err(403, 'No podés cambiar tu propio rol, equipo o estado');
  } else {
    const destino = { role: b.role ?? actual.role, reportsTo: 'reportsTo' in b ? b.reportsTo : actual.reportsTo, id };
    const sobreActual = await puedeGestionar(req.user, { role: actual.role, reportsTo: actual.reportsTo, id });
    const sobreDestino = await puedeGestionar(req.user, destino);
    if (!sobreActual || !sobreDestino) throw err(403, 'No tenés permisos sobre este usuario');
  }

  // No dejar la cuenta sin dueño activo
  if (esDueno(actual) && (cambia('role') || (cambia('active') && !Number(b.active)))) {
    const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM users WHERE role IN ('owner','dueño') AND active = 1 AND id <> ?", [id]);
    if (!n) throw err(400, 'La cuenta tiene que tener al menos un dueño activo');
  }

  const sets = [];
  const vals = [];
  for (const f of ['name', 'email', 'role', 'reportsTo', 'active']) {
    if (!(f in b)) continue;
    sets.push(`${f} = ?`);
    if (f === 'email') vals.push(String(b.email).trim().toLowerCase());
    else if (f === 'active') vals.push(b.active ? 1 : 0);
    else if (f === 'reportsTo') vals.push((b.role ?? actual.role) === 'owner' ? null : b.reportsTo ?? null);
    else vals.push(f === 'name' ? String(b.name).trim() : b[f]);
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
  if (sensibles.some((f) => ['active', 'reportsTo', 'role'].includes(f))) {
    try { await dist.invalidarPorUsuario(id); }
    catch (e) { console.error('[USERS UPDATE] resync distribucion:', e.message); }
  }
  if (sensibles.length || b.password) {
    await auditarUsuario(req, 'editar_usuario', { usuario_id: id, campos: [...sensibles, ...(b.password ? ['password'] : [])] });
  }
  res.json(await filaGestor(id));
}));

// GET /users/:id/baja  → qué pasa si se lo da de baja (leads abiertos, equipo)
router.get('/:id/baja', responder(async (req, res) => {
  const u = await fila(Number(req.params.id));
  if (!u) throw err(404, 'Usuario inexistente');
  if (!(await puedeGestionar(req.user, u))) throw err(403, 'No tenés permisos sobre este usuario');
  res.json({ ok: true, ...(await bajas.previsualizar(u.id)) });
}));

// POST /users/:id/baja  → dar de baja: no entra más y sus leads abiertos se reparten
router.post('/:id/baja', responder(async (req, res) => {
  const id = Number(req.params.id);
  const u = await fila(id);
  if (!u) throw err(404, 'Usuario inexistente');
  if (id === Number(req.user.id)) throw err(400, 'No podés darte de baja a vos mismo');
  if (!(await puedeGestionar(req.user, u))) throw err(403, 'No tenés permisos sobre este usuario');
  if (!u.active) throw err(409, 'El usuario ya estaba dado de baja');
  if (esDueno(u)) {
    const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM users WHERE role IN ('owner','dueño') AND active = 1 AND id <> ?", [id]);
    if (!n) throw err(400, 'La cuenta tiene que tener al menos un dueño activo');
  }
  const r = await bajas.darDeBaja(u, req.user);
  disconnectTenantUser(id);
  await auditarUsuario(req, 'baja_usuario', { usuario_id: id, email: u.email, ...r });
  res.json({ ok: true, ...r, usuario: await fila(id) });
}));

// DELETE /users/:id  → eliminar usuario (dueño o admin)
router.delete('/:id', responder(async (req, res) => {
  const id = Number(req.params.id);
  if (!esDueno(req.user) && req.user.role !== 'director') throw err(403, 'Solo el dueño o un admin pueden eliminar usuarios');
  if (id === Number(req.user.id)) throw err(400, 'No podés eliminarte a vos mismo');
  const prev = await fila(id);
  if (!prev) throw err(404, 'Usuario inexistente');
  if (esDueno(prev) && !esDueno(req.user)) throw err(403, 'Solo un dueño puede eliminar a otro dueño');
  if (esDueno(prev)) {
    const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM users WHERE role IN ('owner','dueño') AND active = 1 AND id <> ?", [id]);
    if (!n) throw err(400, 'La cuenta tiene que tener al menos un dueño activo');
  }

  // Antes de borrarlo, sus leads abiertos y su equipo pasan a otros (igual que la baja)
  if (prev.active) await bajas.darDeBaja(prev, req.user);
  disconnectTenantUser(id);
  await pool.query('DELETE FROM users WHERE id = ?', [id]);
  await pool.query('DELETE FROM distribucion_pesos WHERE user_id = ?', [id]);

  if (prev.reportsTo) {
    try { await dist.sincronizarEquipo(prev.reportsTo); }
    catch (e) { console.error('[USERS DELETE] resync distribucion:', e.message); }
  }
  await auditarUsuario(req, 'eliminar_usuario', { usuario_id: id, email: prev.email, role: prev.role });
  res.json({ ok: true });
}));

module.exports = router;
