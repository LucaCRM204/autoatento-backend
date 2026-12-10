/**
 * ============================================
 * AUTH MIDDLEWARE
 * ============================================
 * Middleware para autenticar y autorizar usuarios.
 * Obtiene el rol actualizado de la base de datos en cada request
 * (no confía solo en lo que dice el JWT, por si el rol cambió).
 */

const jwt = require('jsonwebtoken');

/**
 * Middleware para verificar token JWT
 */
const authenticateToken = async (req, res, next) => {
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
        const [users] = await pool.query(
          'SELECT id, email, name, role, active, reportsTo, bloqueado, debe_cambiar_clave, UNIX_TIMESTAMP(sesiones_desde) AS sesiones_ts FROM users WHERE id = ? LIMIT 1',
          [decoded.id || decoded.uid]
        );

        if (users.length > 0) {
          const user = users[0];

          if (!user.active) {
            // 401: la sesión ya no sirve (el front cierra sesión y vuelve al login)
            return res.status(401).json({ ok: false, error: 'Tu usuario fue dado de baja. Hablá con el dueño de la cuenta.', codigo: 'usuario_inactivo' });
          }
          // Bloqueado o con las sesiones cerradas (desde el panel o por el dueño): 401, vuelve al login
          const problema = require('../services/accesos').problemaSesion(user, decoded);
          if (problema) return res.status(401).json({ ok: false, ...problema });
          // Tiene que elegir otra contraseña antes de usar el CRM (salvo soporte de Sando Call)
          if (Number(user.debe_cambiar_clave) === 1 && !decoded.imp) {
            return res.status(403).json({ ok: false, codigo: 'debe_cambiar_clave', error: 'Tenés que elegir una contraseña nueva para seguir.' });
          }

          req.user = {
            id: user.id,
            uid: user.id,
            email: user.email,
            name: user.name,
            role: user.role,
            active: user.active,
            reportsTo: user.reportsTo
          };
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
 * Middleware para verificar roles
 * @param {string[]} allowedRoles - Roles permitidos
 */
const requireRole = (allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ ok: false, error: 'No autenticado' });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        ok: false,
        error: 'No tenés permisos para esta acción',
        requiredRoles: allowedRoles,
        yourRole: req.user.role
      });
    }

    next();
  };
};

/**
 * Middleware para verificar que es el owner o tiene rol específico
 */
const requireOwnerOrRole = (allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ ok: false, error: 'No autenticado' });
    }

    if (req.user.role === 'owner') {
      return next();
    }

    if (allowedRoles.includes(req.user.role)) {
      return next();
    }

    return res.status(403).json({
      ok: false,
      error: 'No tenés permisos para esta acción'
    });
  };
};

/**
 * Middleware para verificar que el usuario accede a sus propios recursos
 * o tiene rol de supervisor/gerente/etc
 */
const requireSelfOrSupervisor = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ ok: false, error: 'No autenticado' });
  }

  const targetUserId = parseInt(req.params.userId || req.params.id);

  if (req.user.id === targetUserId) {
    return next();
  }

  const supervisorRoles = ['owner', 'director', 'gerente', 'supervisor'];
  if (supervisorRoles.includes(req.user.role)) {
    return next();
  }

  return res.status(403).json({
    ok: false,
    error: 'Solo podés acceder a tus propios recursos'
  });
};

module.exports = {
  authenticateToken,
  requireRole,
  requireOwnerOrRole,
  requireSelfOrSupervisor
};
