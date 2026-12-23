/**
 * ============================================
 * ROLES Y PERMISOS (editables por CRM)
 * ============================================
 * Cada CRM (base del tenant) tiene su tabla `roles`. El código NUNCA compara nombres de rol:
 * decide por permisos (módulo + acción), por el alcance del rol (propios / equipo / todos),
 * por `recibe_leads` y, solo para el dueño, por el ID fijo OWNER_ID.
 *
 * IDs fijos de los roles que vienen cargados (migración 018). Los roles nuevos arrancan en 100.
 *   1 owner · 2 admin · 3 gerente · 4 supervisor · 5 vendedor · 6 scoring · 7 administración
 *
 * users.role (ENUM viejo) se sigue completando con un valor equivalente (legacyDe) solo para
 * poder volver al código anterior sin perder accesos; el código nuevo no lo lee para decidir nada.
 */
const OWNER_ID = 1;
const IDS = Object.freeze({ owner: 1, admin: 2, gerente: 3, supervisor: 4, vendedor: 5, scoring: 6, administracion: 7 });

const ACCIONES = ['ver', 'crear', 'editar', 'eliminar', 'exportar', 'reasignar', 'aprobar'];

/** Módulos de permisos y las acciones que tienen sentido en cada uno (lo que muestra la pantalla). */
const MODULOS = [
  { key: 'leads', nombre: 'Leads', acciones: ['ver', 'crear', 'editar', 'eliminar', 'exportar', 'reasignar'] },
  { key: 'reparto', nombre: 'Reparto de leads', acciones: ['ver', 'editar'] },
  { key: 'seguimiento', nombre: 'Tareas, recordatorios y agenda', acciones: ['ver', 'crear', 'editar', 'eliminar', 'reasignar'] },
  { key: 'whatsapp', nombre: 'WhatsApp', acciones: ['ver', 'crear', 'editar', 'eliminar'] },
  { key: 'agente_ia', nombre: 'Agente IA', acciones: ['ver', 'editar', 'aprobar'] },
  { key: 'presupuestos', nombre: 'Presupuestos', acciones: ['ver', 'crear', 'editar', 'eliminar', 'aprobar'] },
  { key: 'scoring', nombre: 'Scoring de ventas', acciones: ['ver', 'crear', 'editar', 'eliminar', 'reasignar', 'aprobar'] },
  { key: 'scoring_pagos', nombre: 'Scoring: pagos', acciones: ['ver', 'editar'] },
  { key: 'metas', nombre: 'Metas', acciones: ['ver', 'editar'] },
  { key: 'reportes', nombre: 'Reportes', acciones: ['ver', 'exportar'] },
  { key: 'usuarios', nombre: 'Usuarios', acciones: ['ver', 'crear', 'editar', 'eliminar'] },
  { key: 'roles', nombre: 'Roles y permisos', acciones: ['ver', 'crear', 'editar', 'eliminar'] },
  { key: 'configuracion', nombre: 'Configuración e integraciones', acciones: ['ver', 'editar'] },
  { key: 'auditoria', nombre: 'Auditoría', acciones: ['ver'] },
];
const MOD_POR_KEY = new Map(MODULOS.map((m) => [m.key, m]));

/** Qué significa cada acción en cada módulo (ayuda de la pantalla "Roles y permisos"). */
const AYUDA_ACCIONES = {
  'whatsapp.crear': 'Mandar mensajes', 'whatsapp.editar': 'Conectar y repartir números', 'whatsapp.eliminar': 'Desconectar números',
  'agente_ia.editar': 'Configurar el agente', 'agente_ia.aprobar': 'Aprobar lo que propone',
  'leads.reasignar': 'Reasignar leads (uno o varios)', 'seguimiento.reasignar': 'Asignar tareas a otros',
  'presupuestos.aprobar': 'Aprobar presupuestos',
  'scoring.crear': 'Cargar ventas', 'scoring.aprobar': 'Autorizar o rechazar ventas de su equipo',
  'scoring.editar': 'Tomar ventas y avanzarlas', 'scoring.reasignar': 'Jefe de scoring: ver todas, cualquier estado, reactivar leads rechazados',
  'scoring.eliminar': 'Borrar ventas', 'scoring_pagos.editar': 'Seña, finalizada, cargada y montos',
  'reparto.editar': 'Pausar vendedores y cambiar el reparto',
};

const todas = () => Object.fromEntries(MODULOS.map((m) => [m.key, [...m.acciones]]));
const P = (o) => o;

/** Roles que vienen cargados en cada CRM. */
const DEFAULTS = [
  { id: 1, clave: 'owner', nombre: 'Dueño', color: '#7C3AED', orden: 1, alcance: 'todos', recibe_leads: 0, depende_de: null, permisos: todas() },
  { id: 2, clave: 'admin', nombre: 'Admin', color: '#2563EB', orden: 2, alcance: 'todos', recibe_leads: 0, depende_de: 1, permisos: todas() },
  { id: 3, clave: 'gerente', nombre: 'Gerente', color: '#0891B2', orden: 3, alcance: 'equipo', recibe_leads: 0, depende_de: 2, permisos: P({
    leads: ['ver', 'crear', 'editar', 'exportar', 'reasignar'], reparto: ['ver', 'editar'],
    seguimiento: ['ver', 'crear', 'editar', 'eliminar', 'reasignar'], whatsapp: ['ver', 'crear', 'editar'],
    agente_ia: ['ver', 'aprobar'], presupuestos: ['ver', 'crear', 'editar', 'eliminar', 'aprobar'], scoring: ['ver', 'crear', 'aprobar'],
    metas: ['ver', 'editar'], reportes: ['ver', 'exportar'], usuarios: ['ver', 'crear', 'editar'],
  }) },
  { id: 4, clave: 'supervisor', nombre: 'Supervisor', color: '#059669', orden: 4, alcance: 'equipo', recibe_leads: 0, depende_de: 3, permisos: P({
    leads: ['ver', 'crear', 'editar', 'exportar', 'reasignar'], reparto: ['ver', 'editar'],
    seguimiento: ['ver', 'crear', 'editar', 'eliminar', 'reasignar'], whatsapp: ['ver', 'crear'],
    presupuestos: ['ver', 'crear', 'editar'], scoring: ['ver', 'crear', 'aprobar'], metas: ['ver', 'editar'],
  }) },
  { id: 5, clave: 'vendedor', nombre: 'Vendedor', color: '#D97706', orden: 5, alcance: 'propios', recibe_leads: 1, depende_de: 4, permisos: P({
    leads: ['ver', 'crear', 'editar'], seguimiento: ['ver', 'crear', 'editar', 'eliminar'], whatsapp: ['ver', 'crear'],
    presupuestos: ['ver', 'crear', 'editar'], scoring: ['ver', 'crear'], metas: ['ver'],
  }) },
  { id: 6, clave: 'scoring', nombre: 'Scoring', color: '#DB2777', orden: 6, alcance: 'todos', recibe_leads: 0, depende_de: 2, permisos: P({
    leads: ['ver', 'editar'], seguimiento: ['ver', 'crear', 'editar'], presupuestos: ['ver'],
    scoring: ['ver', 'editar'],
  }) },
  { id: 7, clave: 'administracion', nombre: 'Administración', color: '#475569', orden: 7, alcance: 'todos', recibe_leads: 0, depende_de: 2, permisos: P({
    leads: ['ver', 'exportar'], seguimiento: ['ver', 'crear', 'editar'], presupuestos: ['ver'],
    scoring: ['ver'], scoring_pagos: ['ver', 'editar'], metas: ['ver'], reportes: ['ver', 'exportar'],
  }) },
];

const ALCANCES = ['propios', 'equipo', 'todos'];
const RANGO_ALCANCE = { propios: 0, equipo: 1, todos: 2 };

/** Deja solo módulos y acciones válidos, sin repetidos. */
function normalizarPermisos(p) {
  const src = typeof p === 'string' ? (() => { try { return JSON.parse(p); } catch { return {}; } })() : (p || {});
  const out = {};
  for (const m of MODULOS) {
    const lista = Array.isArray(src[m.key]) ? src[m.key] : [];
    const ok = m.acciones.filter((a) => lista.includes(a));
    if (ok.length) out[m.key] = ok;
  }
  return out;
}

const esOwner = (u) => Number(u?.role_id) === OWNER_ID;

/** ¿El usuario (req.user con permisos cargados) puede hacer `accion` en `modulo`? */
function puede(user, modulo, accion = 'ver') {
  if (!user) return false;
  if (esOwner(user)) return true;
  return !!user.permisos?.[modulo]?.includes(accion);
}

/** Alcance de los leads del usuario. */
function alcanceDe(user) {
  if (esOwner(user)) return 'todos';
  return ALCANCES.includes(user?.alcance) ? user.alcance : 'propios';
}

/** Valor para la columna vieja users.role (ENUM), solo para poder volver al código anterior. */
function legacyDe(rol) {
  if (!rol) return 'vendedor';
  if (Number(rol.id) === OWNER_ID) return 'owner';
  const p = normalizarPermisos(rol.permisos);
  if (rol.alcance === 'todos' && p.usuarios?.includes('editar')) return 'director';
  if (Number(rol.recibe_leads)) return 'vendedor';
  if (p.usuarios?.includes('crear')) return 'gerente';
  return 'supervisor';
}

/** Fila de la tabla -> objeto. */
function deFila(r) {
  if (!r) return null;
  return {
    id: Number(r.id), clave: r.clave, nombre: r.nombre, color: r.color || '#64748B', orden: Number(r.orden) || 0,
    activo: !!Number(r.activo ?? 1), sistema: !!Number(r.sistema ?? 0), depende_de: r.depende_de == null ? null : Number(r.depende_de),
    alcance: ALCANCES.includes(r.alcance) ? r.alcance : 'propios', recibe_leads: !!Number(r.recibe_leads),
    permisos: Number(r.id) === OWNER_ID ? todas() : normalizarPermisos(r.permisos),
  };
}

async function listar(pool, { soloActivos = false } = {}) {
  const [rows] = await pool.query(`SELECT r.*, (SELECT COUNT(*) FROM users u WHERE u.role_id = r.id) AS usuarios,
      (SELECT COUNT(*) FROM users u WHERE u.role_id = r.id AND u.active = 1) AS usuarios_activos
    FROM roles r ${soloActivos ? 'WHERE r.activo = 1' : ''} ORDER BY r.orden, r.id`);
  return rows.map((r) => ({ ...deFila(r), usuarios: Number(r.usuarios), usuarios_activos: Number(r.usuarios_activos) }));
}

async function porId(pool, id) {
  const [[r]] = await pool.query('SELECT * FROM roles WHERE id = ?', [Number(id)]);
  return deFila(r);
}

/** Ids de los roles que reciben leads en el reparto automático (SQL listo para IN). */
async function idsQueRecibenLeads(pool) {
  const [rows] = await pool.query('SELECT id FROM roles WHERE recibe_leads = 1 AND activo = 1');
  return rows.map((r) => Number(r.id));
}

/** Subconsulta SQL: usuarios que reciben leads (alias de users configurable). */
const SQL_RECIBE = (alias = 'u') => `${alias}.role_id IN (SELECT id FROM roles WHERE recibe_leads = 1 AND activo = 1)`;
/** Subconsulta SQL: usuarios con alcance "todos" (ven toda la cuenta) o dueños. */
const SQL_VE_TODO = (alias = 'u') => `(${alias}.role_id = ${OWNER_ID} OR ${alias}.role_id IN (SELECT id FROM roles WHERE alcance = 'todos' AND activo = 1))`;
/** ORDER BY para elegir "el responsable" de la cuenta: dueño, después los de alcance todos con usuarios.editar, después el resto. */
const SQL_ORDEN_RESPONSABLE = (alias = 'u') => `(${alias}.role_id = ${OWNER_ID}) DESC, (SELECT r.orden FROM roles r WHERE r.id = ${alias}.role_id), ${alias}.id`;

/** El responsable activo de la cuenta (dueño o el de mayor rango con alcance todos/equipo). */
async function responsable(pool, { conAlcance = ['todos', 'equipo'] } = {}) {
  const [[u]] = await pool.query(
    `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
      WHERE u.active = 1 AND (u.role_id = ${OWNER_ID} OR r.alcance IN (${conAlcance.map(() => '?').join(',')}))
      ORDER BY ${SQL_ORDEN_RESPONSABLE('u')} LIMIT 1`, conAlcance);
  return u ? Number(u.id) : null;
}

/** Usuarios activos que ven toda la cuenta (para avisos). */
async function idsVenTodo(pool) {
  const [rows] = await pool.query(`SELECT u.id FROM users u WHERE u.active = 1 AND ${SQL_VE_TODO('u')}`);
  return rows.map((r) => Number(r.id));
}

/** ¿`a` tiene todos los permisos de `b`? (para no dar permisos que uno no tiene) */
function contiene(a, b) {
  for (const [mod, acc] of Object.entries(normalizarPermisos(b))) {
    for (const x of acc) if (!a?.[mod]?.includes(x)) return false;
  }
  return true;
}

/** Lo que el actor no puede dar de este rol, o null si puede. */
function faltaParaDar(actor, rol) {
  if (esOwner(actor)) return null;
  if (Number(rol.id) === OWNER_ID) return 'Solo un dueño puede dar el rol de dueño';
  if (!contiene(actor.permisos, rol.permisos)) return 'No podés dar permisos que vos no tenés';
  if (RANGO_ALCANCE[rol.alcance] > RANGO_ALCANCE[alcanceDe(actor)]) return 'No podés dar un alcance de leads mayor que el tuyo';
  return null;
}

/** Cadena de roles de los que depende `rolId` (sin él): [supervisor, gerente, admin, owner]. */
function ancestros(lista, rolId) {
  const porId = new Map(lista.map((r) => [Number(r.id), r]));
  const out = [];
  const vistos = new Set([Number(rolId)]);
  let r = porId.get(Number(rolId));
  while (r && r.depende_de != null && !vistos.has(Number(r.depende_de))) {
    vistos.add(Number(r.depende_de));
    r = porId.get(Number(r.depende_de));
    if (r) out.push(Number(r.id));
  }
  return out;
}

/**
 * Usuario con su rol, para armar req.user en cada request (sin caché: un cambio de rol o de
 * permisos vale en el próximo pedido, sin volver a entrar).
 */
/**
 * Usuarios cargados por fuera de la API (scripts viejos, importaciones) sin role_id: se les asigna
 * con el mismo mapeo de la migración 018. Es la única traducción desde la columna vieja.
 */
const SQL_REPARAR = `UPDATE users SET role_id = CASE role
    WHEN 'owner' THEN 1 WHEN 'director' THEN 2 WHEN 'gerente' THEN 3 WHEN 'supervisor' THEN 4 ELSE 5 END
  WHERE role_id IS NULL`;
async function repararSinRol(pool) {
  const [r] = await pool.query(SQL_REPARAR);
  return r.affectedRows || 0;
}

async function cargarUsuario(pool, id, { reparar = true } = {}) {
  const [[u]] = await pool.query(
    `SELECT u.id, u.email, u.name, u.role, u.role_id, u.active, u.reportsTo, u.bloqueado, u.debe_cambiar_clave,
            UNIX_TIMESTAMP(u.sesiones_desde) AS sesiones_ts,
            r.nombre AS rol_nombre, r.color AS rol_color, r.alcance AS rol_alcance, r.recibe_leads AS rol_recibe,
            r.permisos AS rol_permisos, r.activo AS rol_activo, r.depende_de AS rol_depende
       FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = ? LIMIT 1`, [Number(id)]);
  if (u && u.role_id == null && reparar && (await repararSinRol(pool))) return cargarUsuario(pool, id, { reparar: false });
  return u || null;
}

/** Campos de rol para req.user / la respuesta de login y /me. */
function sesionDe(u) {
  const owner = Number(u.role_id) === OWNER_ID;
  return {
    role: u.role, // valor viejo, solo informativo
    role_id: u.role_id == null ? null : Number(u.role_id),
    rol: { id: Number(u.role_id) || null, nombre: u.rol_nombre || 'Sin rol', color: u.rol_color || '#64748B' },
    alcance: owner ? 'todos' : (ALCANCES.includes(u.rol_alcance) ? u.rol_alcance : 'propios'),
    recibe_leads: !!Number(u.rol_recibe),
    // Rol desactivado o borrado: sin permisos hasta que le asignen otro
    permisos: owner ? todas() : (Number(u.rol_activo) ? normalizarPermisos(u.rol_permisos) : {}),
  };
}

module.exports = {
  cargarUsuario, sesionDe, repararSinRol, SQL_REPARAR,
  OWNER_ID, IDS, ACCIONES, MODULOS, MOD_POR_KEY, AYUDA_ACCIONES, DEFAULTS, ALCANCES, RANGO_ALCANCE,
  normalizarPermisos, esOwner, puede, alcanceDe, legacyDe, deFila, listar, porId, idsQueRecibenLeads,
  SQL_RECIBE, SQL_VE_TODO, SQL_ORDEN_RESPONSABLE, responsable, idsVenTodo, contiene, faltaParaDar, ancestros, todas,
};
