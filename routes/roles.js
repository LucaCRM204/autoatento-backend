/**
 * ============================================
 * ROLES Y PERMISOS DEL CRM (/api/roles)
 * ============================================
 * Cada CRM maneja sus roles sin tocar código (services/roles.js). Todo cambio vale en el
 * próximo pedido de cada usuario (los permisos se leen de la base en cada request), se avisa
 * por socket ("roles:actualizados") para que las pantallas se refresquen y queda en Auditoría.
 *
 *   GET    /                 roles + catálogo de módulos/acciones (cualquier usuario logueado:
 *                            hace falta para mostrar nombres y colores)
 *   POST   /                 roles.crear   { nombre, color?, depende_de?, alcance, recibe_leads, permisos, copiar_de? }
 *   PUT    /orden            roles.editar  { ids: [..] }
 *   PUT    /:id              roles.editar  { nombre?, color?, depende_de?, alcance?, recibe_leads?, permisos? }
 *                            (el dueño, rol 1, solo cambia de nombre)
 *   POST   /:id/activo       roles.editar  { activo, mover_a? }  desactivar pide a qué rol pasar sus usuarios
 *   DELETE /:id              roles.eliminar { mover_a? }        idem; nadie queda sin rol
 *
 * Reglas: nadie da permisos ni alcance que no tiene, ni toca el rol que tiene él mismo
 * (no se puede subir solo), ni un rol con más permisos que los suyos. El dueño puede todo.
 */
const router = require('express').Router();
const pool = require('../db');
const roles = require('../services/roles');
const { requirePermiso } = require('../middleware/auth');
const { auditarUsuario } = require('../superadmin/audit');
const { emitTenant } = require('../tenancy/realtime');

const err = (status, msg) => Object.assign(new Error(msg), { status });
const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
  console.error(`[roles] ${req.method} ${req.path}:`, e);
  res.status(500).json({ ok: false, error: 'No se pudo completar la operación' });
});

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function avisar() {
  try { emitTenant('roles:actualizados', { at: Date.now() }); } catch (_) { /* sin socket */ }
}

async function resincronizarReparto(userIds) {
  const dist = require('../services/distribucion.service');
  for (const id of userIds) {
    try { await dist.invalidarPorUsuario(id); } catch (e) { console.error('[roles] reparto:', e.message); }
  }
}

async function usuariosDe(rolId) {
  const [rows] = await pool.query('SELECT id FROM users WHERE role_id = ?', [rolId]);
  return rows.map((r) => Number(r.id));
}

/** El actor puede tocar este rol (no el suyo, no uno "más alto" que él). */
function exigirSobre(actor, rol) {
  if (roles.esOwner(actor)) return;
  if (Number(rol.id) === roles.OWNER_ID) throw err(403, 'Solo un dueño puede cambiar el rol de dueño');
  if (Number(rol.id) === Number(actor.role_id)) throw err(403, 'No podés cambiar el rol que tenés vos');
  const falta = roles.faltaParaDar(actor, rol);
  if (falta) throw err(403, 'Ese rol tiene permisos que vos no tenés');
}

/** Valida y normaliza lo que se quiere guardar. `base` = rol actual (al editar). */
async function datosValidos(actor, b, base = null) {
  const lista = await roles.listar(pool);
  const out = {};
  if (b.nombre !== undefined || !base) {
    const nombre = String(b.nombre ?? '').trim().replace(/\s+/g, ' ');
    if (!nombre || nombre.length > 60) throw err(400, 'El nombre es obligatorio (hasta 60 caracteres)');
    const repetido = lista.find((r) => r.nombre.toLowerCase() === nombre.toLowerCase() && Number(r.id) !== Number(base?.id));
    if (repetido) throw err(409, `Ya hay un rol que se llama "${repetido.nombre}"`);
    out.nombre = nombre;
  }
  if (b.color !== undefined) {
    if (!COLOR_RE.test(String(b.color))) throw err(400, 'Color inválido (formato #RRGGBB)');
    out.color = String(b.color).toUpperCase();
  }
  if (b.alcance !== undefined) {
    if (!roles.ALCANCES.includes(b.alcance)) throw err(400, 'Alcance inválido (propios, equipo o todos)');
    out.alcance = b.alcance;
  }
  if (b.recibe_leads !== undefined) out.recibe_leads = b.recibe_leads ? 1 : 0;
  if (b.permisos !== undefined) out.permisos = roles.normalizarPermisos(b.permisos);
  if (b.depende_de !== undefined) {
    const dep = b.depende_de === null || b.depende_de === '' ? null : Number(b.depende_de);
    if (dep !== null) {
      const padre = lista.find((r) => Number(r.id) === dep);
      if (!padre) throw err(400, 'El rol del que depende no existe');
      if (!padre.activo) throw err(400, 'El rol del que depende está desactivado');
      if (base && dep === Number(base.id)) throw err(400, 'Un rol no puede depender de sí mismo');
      if (base && roles.ancestros(lista, dep).includes(Number(base.id))) throw err(400, 'Esa dependencia arma un círculo');
    }
    out.depende_de = dep;
  }
  // No dar más de lo que uno tiene
  const final = { ...(base || {}), ...out, id: base?.id ?? 0 };
  const falta = roles.faltaParaDar(actor, final);
  if (falta) throw err(403, falta);
  return out;
}

async function moverUsuarios(req, desde, haciaId) {
  const ids = await usuariosDe(desde.id);
  if (!ids.length) return { movidos: 0, ids };
  if (haciaId == null || haciaId === '') throw err(409, `"${desde.nombre}" tiene ${ids.length} usuario(s): elegí a qué rol pasarlos`);
  const hacia = await roles.porId(pool, haciaId);
  if (!hacia || !hacia.activo) throw err(400, 'El rol de destino no existe o está desactivado');
  if (Number(hacia.id) === Number(desde.id)) throw err(400, 'Elegí otro rol de destino');
  if (Number(hacia.id) === roles.OWNER_ID && !roles.esOwner(req.user)) throw err(403, 'Solo un dueño puede pasar usuarios al rol de dueño');
  const falta = roles.faltaParaDar(req.user, hacia);
  if (falta) throw err(403, falta);
  await pool.query(
    `UPDATE users SET role_id = ?, role = ?, reportsTo = IF(? = ${roles.OWNER_ID}, NULL, reportsTo) WHERE role_id = ?`,
    [hacia.id, roles.legacyDe(hacia), hacia.id, desde.id]);
  return { movidos: ids.length, ids, hacia };
}

router.get('/', h(async (req, res) => {
  const lista = await roles.listar(pool);
  const gestiona = roles.puede(req.user, 'roles', 'ver');
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    // Sin permiso de roles: solo lo necesario para mostrar nombres y colores
    roles: gestiona ? lista : lista.map(({ id, nombre, color, orden, activo, depende_de, alcance, recibe_leads }) => ({ id, nombre, color, orden, activo, depende_de, alcance, recibe_leads })),
    owner_id: roles.OWNER_ID,
    catalogo: gestiona ? { modulos: roles.MODULOS, acciones: roles.ACCIONES, alcances: roles.ALCANCES, ayuda: roles.AYUDA_ACCIONES } : undefined,
  });
}));

router.post('/', requirePermiso('roles', 'crear'), h(async (req, res) => {
  const b = { ...(req.body || {}) };
  // Duplicar: parte de un rol existente (sus permisos, alcance, dependencia y color)
  if (b.copiar_de) {
    const origen = await roles.porId(pool, b.copiar_de);
    if (!origen) throw err(400, 'El rol a duplicar no existe');
    for (const k of ['color', 'alcance', 'recibe_leads', 'permisos', 'depende_de']) if (b[k] === undefined) b[k] = origen[k];
    if (Number(origen.id) === roles.OWNER_ID && b.depende_de === undefined) b.depende_de = roles.OWNER_ID;
  }
  const d = await datosValidos(req.user, { alcance: 'propios', recibe_leads: 0, permisos: {}, depende_de: null, color: '#64748B', ...b });
  const [[{ orden }]] = await pool.query('SELECT COALESCE(MAX(orden), 0) + 1 AS orden FROM roles');
  const [r] = await pool.query(
    `INSERT INTO roles (nombre, color, orden, activo, sistema, depende_de, alcance, recibe_leads, permisos)
     VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?)`,
    [d.nombre, d.color || '#64748B', orden, d.depende_de ?? null, d.alcance, d.recibe_leads, JSON.stringify(d.permisos || {})]);
  const rol = await roles.porId(pool, r.insertId);
  await auditarUsuario(req, 'rol_crear', { rol_id: rol.id, nombre: rol.nombre, copiar_de: b.copiar_de || null, alcance: rol.alcance, recibe_leads: rol.recibe_leads, permisos: rol.permisos });
  avisar();
  res.status(201).json({ ok: true, rol });
}));

router.put('/orden', requirePermiso('roles', 'editar'), h(async (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) throw err(400, 'Falta el orden');
  const lista = await roles.listar(pool);
  const existentes = new Set(lista.map((r) => Number(r.id)));
  if (ids.some((id) => !existentes.has(id))) throw err(400, 'Hay roles que no existen');
  // El dueño siempre primero
  const final = [roles.OWNER_ID, ...ids.filter((id) => id !== roles.OWNER_ID)];
  for (const r of lista) if (!final.includes(Number(r.id))) final.push(Number(r.id));
  for (let i = 0; i < final.length; i++) await pool.query('UPDATE roles SET orden = ? WHERE id = ?', [i + 1, final[i]]);
  await auditarUsuario(req, 'rol_orden', { ids: final });
  avisar();
  res.json({ ok: true, roles: await roles.listar(pool) });
}));

router.put('/:id', requirePermiso('roles', 'editar'), h(async (req, res) => {
  const rol = await roles.porId(pool, req.params.id);
  if (!rol) throw err(404, 'Rol inexistente');
  exigirSobre(req.user, rol);
  const b = req.body || {};
  let d;
  if (Number(rol.id) === roles.OWNER_ID) {
    // Al dueño solo se le cambia el nombre: siempre tiene todos los permisos
    const otros = Object.keys(b).filter((k) => k !== 'nombre' && b[k] !== undefined);
    if (otros.length) throw err(400, 'Al rol de dueño solo se le puede cambiar el nombre');
    d = await datosValidos(req.user, { nombre: b.nombre }, rol);
  } else {
    d = await datosValidos(req.user, b, rol);
  }
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(d)) {
    sets.push(`${k} = ?`);
    vals.push(k === 'permisos' ? JSON.stringify(v) : v);
  }
  if (!sets.length) throw err(400, 'Nada para cambiar');
  vals.push(rol.id);
  await pool.query(`UPDATE roles SET ${sets.join(', ')} WHERE id = ?`, vals);
  const nuevo = await roles.porId(pool, rol.id);
  // El valor viejo users.role acompaña (solo para poder volver atrás)
  await pool.query('UPDATE users SET role = ? WHERE role_id = ?', [roles.legacyDe(nuevo), rol.id]);
  if ('recibe_leads' in d && !!d.recibe_leads !== !!rol.recibe_leads) await resincronizarReparto(await usuariosDe(rol.id));
  const antes = {};
  for (const k of Object.keys(d)) antes[k] = rol[k];
  await auditarUsuario(req, 'rol_editar', { rol_id: rol.id, nombre: nuevo.nombre, antes, despues: d });
  avisar();
  res.json({ ok: true, rol: nuevo });
}));

router.post('/:id/activo', requirePermiso('roles', 'editar'), h(async (req, res) => {
  const rol = await roles.porId(pool, req.params.id);
  if (!rol) throw err(404, 'Rol inexistente');
  if (Number(rol.id) === roles.OWNER_ID) throw err(400, 'El rol de dueño no se puede desactivar');
  exigirSobre(req.user, rol);
  const activo = req.body?.activo !== false;
  let mov = { movidos: 0, ids: [] };
  if (!activo) {
    const [[hijo]] = await pool.query('SELECT nombre FROM roles WHERE depende_de = ? AND activo = 1 LIMIT 1', [rol.id]);
    if (hijo) throw err(409, `"${hijo.nombre}" depende de este rol: cambiale primero de quién depende`);
    mov = await moverUsuarios(req, rol, req.body?.mover_a);
  }
  await pool.query('UPDATE roles SET activo = ? WHERE id = ?', [activo ? 1 : 0, rol.id]);
  if (mov.movidos) await resincronizarReparto(mov.ids);
  await auditarUsuario(req, activo ? 'rol_activar' : 'rol_desactivar', { rol_id: rol.id, nombre: rol.nombre, usuarios_movidos: mov.movidos, mover_a: mov.hacia?.id || null });
  avisar();
  res.json({ ok: true, rol: await roles.porId(pool, rol.id), usuarios_movidos: mov.movidos });
}));

router.delete('/:id', requirePermiso('roles', 'eliminar'), h(async (req, res) => {
  const rol = await roles.porId(pool, req.params.id);
  if (!rol) throw err(404, 'Rol inexistente');
  if (Number(rol.id) === roles.OWNER_ID) throw err(400, 'El rol de dueño no se puede eliminar');
  exigirSobre(req.user, rol);
  const moverA = req.body?.mover_a ?? req.query?.mover_a;
  const mov = await moverUsuarios(req, rol, moverA);
  // Los roles que dependían de este pasan a depender del suyo
  await pool.query('UPDATE roles SET depende_de = ? WHERE depende_de = ?', [rol.depende_de, rol.id]);
  await pool.query('DELETE FROM roles WHERE id = ?', [rol.id]);
  if (mov.movidos) await resincronizarReparto(mov.ids);
  await auditarUsuario(req, 'rol_eliminar', { rol_id: rol.id, nombre: rol.nombre, usuarios_movidos: mov.movidos, mover_a: mov.hacia?.id || null, permisos: rol.permisos });
  avisar();
  res.json({ ok: true, usuarios_movidos: mov.movidos });
}));

module.exports = router;
