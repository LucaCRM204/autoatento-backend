/**
 * ============================================
 * AUTH MIDDLEWARE
 * ============================================
 * Middleware para autenticar y autorizar usuarios.
 * Obtiene el rol actualizado de la base de datos en cada request
 * (no confía solo en lo que dice el JWT, por si el rol cambió).
 */

const jwt = require('jsonwebtoken');
const roles = require('../services/roles');

/**
 * Middleware para verificar token JWT
 */
const authenticateToken = async (req, res, next) => {
  // Ya validado en este mismo pedido (ruta montada con auth + permiso): no repetir la consulta
  if (req.user && req._autenticado) return next();
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

  if (!token) {
    return res.status(401).json({ ok: false, error: 'Token requerido' });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    // Obtener el rol actualizado de la base de datos
    const pool = req.app.get('db');
    if (pool) {
      try {
        const user = await roles.cargarUsuario(pool, decoded.id || decoded.uid);

        if (user) {

          if (!user.active) {
            // 401: la sesión ya no sirve (el front cierra sesión y vuelve al login)
            return res.status(401).json({ ok: false, error: 'Tu usuario fue dado de baja. Hablá con el dueño de la cuenta.', codigo: 'usuario_inactivo' });
          }
          // Bloqueado o con las sesiones cerradas (desde el panel o por el dueño): 401, vuelve al login
          const problema = require('../services/accesos').problemaSesion(user, decoded);
          if (problema) return res.status(401).json({ ok: false, ...problema });
          // Tiene que elegir otra contraseña antes de usar el CRM (salvo soporte de Alluma CRM)
          if (Number(user.debe_cambiar_clave) === 1 && !decoded.imp) {
            return res.status(403).json({ ok: false, codigo: 'debe_cambiar_clave', error: 'Tenés que elegir una contraseña nueva para seguir.' });
          }

          req.user = {
            id: user.id,
            uid: user.id,
            email: user.email,
            name: user.name,
            active: user.active,
            reportsTo: user.reportsTo,
            ...roles.sesionDe(user),
          };
          req._autenticado = true;
        } else {
          return res.status(401).json({ ok: false, error: 'Tu usuario ya no existe en esta cuenta', codigo: 'usuario_inexistente' });
        }
      } catch (dbError) {
        // Antes seguía con los datos del token (fail-open): un usuario dado de
        // baja entraba igual si la base fallaba. Ahora se corta.
        console.error('Error consultando usuario en DB:', dbError.message);
        return res.status(503).json({ ok: false, error: 'No se pudo verificar la sesión, probá de nuevo' });
      }
    } else {
      return res.status(503).json({ ok: false, error: 'Servidor sin base configurada' });
    }

    next();
  } catch (err) {
    console.error('Token verification error:', err.message);
    return res.status(401).json({ ok: false, error: 'Tu sesión venció, volvé a iniciar sesión', codigo: 'sesion_vencida' });
  }
};

/**
 * Permiso por módulo y acción (roles editables: services/roles.js). Nunca por nombre de rol.
 *   requirePermiso('leads', 'exportar')
 *   requirePermiso('usuarios', ['crear', 'editar'])  -> alcanza con una
 */
const requirePermiso = (modulo, acciones = 'ver') => {
  const lista = Array.isArray(acciones) ? acciones : [acciones];
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ ok: false, error: 'No autenticado' });
    if (lista.some((a) => roles.puede(req.user, modulo, a))) return next();
    return res.status(403).json({ ok: false, error: 'No tenés permiso para esta acción', permiso: `${modulo}.${lista.join('|')}` });
  };
};

/**
 * Permiso del módulo según el método: GET -> ver, POST -> crear, PUT/PATCH -> editar,
 * DELETE -> eliminar (mapa para cambiar alguno). Para montar delante de un router entero.
 */
const permisoPorMetodo = (modulo, mapa = {}) => {
  const m = { GET: 'ver', HEAD: 'ver', POST: 'crear', PUT: 'editar', PATCH: 'editar', DELETE: 'eliminar', ...mapa };
  return (req, res, next) => requirePermiso(modulo, m[req.method] || 'ver')(req, res, next);
};

/** Solo el dueño (rol con ID fijo 1). */
const requireOwner = (req, res, next) => {
  if (!req.user) return res.status(401).json({ ok: false, error: 'No autenticado' });
  if (roles.esOwner(req.user)) return next();
  return res.status(403).json({ ok: false, error: 'Solo el dueño de la cuenta puede hacer esto' });
};

/** El propio usuario o alguien que puede ver usuarios. */
const requireSelfOrSupervisor = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ ok: false, error: 'No autenticado' });
  }
  const targetUserId = parseInt(req.params.userId || req.params.id);
  if (req.user.id === targetUserId || roles.puede(req.user, 'usuarios', 'ver')) return next();
  return res.status(403).json({ ok: false, error: 'Solo podés acceder a tus propios recursos' });
};

module.exports = {
  authenticateToken,
  requirePermiso,
  permisoPorMetodo,
  requireOwner,
  requireSelfOrSupervisor
};
