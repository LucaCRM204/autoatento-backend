const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const pool = require('../db');
const { cookieName } = require('../tenancy/middleware');
const { crearLimite } = require('../utils/limite');
const cuentas = require('../services/cuentas');
const accesos = require('../services/accesos');
const roles = require('../services/roles');
const waCasa = require('../services/waCasa');
const { registrar: registrarAuditoria } = require('../superadmin/audit');
const router = express.Router();

// Intentos fallidos cada 15 minutos: 10 por tenant + email y 50 por tenant + IP
// (una oficina entera sale por la misma IP: el de IP es más generoso)
const limiteEmail = crearLimite({ max: 10, ventanaMs: 15 * 60 * 1000 });
const limiteIp = crearLimite({ max: 50, ventanaMs: 15 * 60 * 1000 });
// 5 pedidos de recuperación por tenant + IP por hora
const limiteOlvide = crearLimite({ max: 5, ventanaMs: 60 * 60 * 1000 });
const MIN_PASSWORD = 8;

// Middleware: valida token desde header o cookie del tenant, y en la base que el usuario
// siga activo, sin bloquear y con la sesión vigente. NO frena a quien debe cambiar la
// contraseña (justamente lo usa /cambiar-clave).
// (resolveTenant ya rechazó con 401 los tokens de otro tenant o sin tid)
async function requireAuth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/, '') || req.cookies?.[cookieName(req.tenant.slug)];
  if (!token) return res.status(401).json({ error: 'no_token' });
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (e) {
    return res.status(401).json({ error: 'invalid_token' });
  }
  try {
    const u = await roles.cargarUsuario(pool, decoded.id || decoded.uid);
    if (!u || !u.active) return res.status(401).json({ error: 'Tu usuario fue dado de baja', codigo: 'usuario_inactivo' });
    const problema = accesos.problemaSesion(u, decoded);
    if (problema) return res.status(401).json({ ok: false, ...problema });
    req.user = { ...decoded, id: u.id, uid: u.id, email: u.email, name: u.name, active: u.active, reportsTo: u.reportsTo, debe_cambiar_clave: !!u.debe_cambiar_clave, ...roles.sesionDe(u) };
    next();
  } catch (e) {
    console.error('[auth] requireAuth:', e.message);
    res.status(503).json({ ok: false, error: 'No se pudo verificar la sesión, probá de nuevo' });
  }
}

function firmarSesion(req, res, user) {
  const token = jwt.sign(
    // tid: tenant de la sesión (se valida en cada request y en el handshake del socket)
    { uid: user.id, id: user.id, email: user.email, active: user.active, tid: req.tenant.id },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
  );
  // Un solo backend para todos los dominios: la cookie lleva el slug para no pisar la de otro tenant
  res.cookie(cookieName(req.tenant.slug), token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'none',
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
  return token;
}

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'missing_fields' });

    const kEmail = `${req.tenant.id}:${String(email).toLowerCase()}`;
    const kIp = `${req.tenant.id}:${req.ip}`;
    const lim = limiteEmail.bloqueado(kEmail) ? [limiteEmail, kEmail] : limiteIp.bloqueado(kIp) ? [limiteIp, kIp] : null;
    if (lim) {
      res.set('Retry-After', String(lim[0].segundosRestantes(lim[1])));
      return res.status(429).json({ error: 'Demasiados intentos. Esperá unos minutos o recuperá tu contraseña.' });
    }
    const fallo = () => {
      limiteEmail.sumar(kEmail);
      limiteIp.sumar(kIp);
      return res.status(401).json({ error: 'Email o contraseña incorrectos' });
    };

    const [rows] = await pool.execute('SELECT *, UNIX_TIMESTAMP(sesiones_desde) AS sesiones_ts FROM users WHERE email = ? LIMIT 1', [email]);
    const user = rows[0];
    if (!user || !user.password) return fallo();

    const ok = await bcrypt.compare(password, user.password);
    if (!ok) return fallo();
    // Usuario dado de baja: no entra (antes recibía un token que fallaba en cada request)
    if (!user.active) return res.status(403).json({ error: 'Tu usuario está desactivado. Hablá con el administrador de tu cuenta.' });
    if (Number(user.bloqueado) === 1) return res.status(403).json({ error: 'Tu usuario está bloqueado. Hablá con el dueño de la cuenta.', codigo: 'usuario_bloqueado' });
    limiteEmail.limpiar(kEmail);

    // Si le acaban de cerrar las sesiones (o cambió la clave) en este mismo segundo, esperar el corte
    await accesos.esperarCorte(user.sesiones_ts);
    const token = firmarSesion(req, res, user);
    const conRol = await roles.cargarUsuario(pool, user.id);

    // Registro de login para el uso mensual (usuarios activos). Si la tabla
    // todavía no existe (tenant sin migrar) no frena el login.
    pool.execute('INSERT INTO user_logins (user_id, ip) VALUES (?, ?)', [user.id, String(req.ip || '').slice(0, 64)])
      .catch((e) => console.warn(`[auth] user_logins [${req.tenant.slug}]:`, e.code || e.message));

    res.json({
      ok: true,
      token: token,
      debe_cambiar_clave: Number(user.debe_cambiar_clave) === 1,
      user: {
        id: user.id,
        email: user.email,
        name: user.name || user.email.split('@')[0],
        active: user.active,
        reportsTo: user.reportsTo || null,
        ...roles.sesionDe(conRol),
      }
    });

  } catch (error) {
    console.error('Error en login:', error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// GET /api/auth/me
router.get('/me', requireAuth, (req, res) => {
  res.json({
    id: req.user.uid,
    name: req.user.name,
    role: req.user.role,
    role_id: req.user.role_id,
    rol: req.user.rol,
    alcance: req.user.alcance,
    recibe_leads: req.user.recibe_leads,
    permisos: req.user.permisos,
    reportsTo: req.user.reportsTo ?? null,
    email: req.user.email,
    active: req.user.active,
    debe_cambiar_clave: !!req.user.debe_cambiar_clave,
  });
});

// POST /api/auth/cambiar-clave  { actual, nueva }  el usuario logueado cambia su contraseña
// (también cuando lo obligaron a cambiarla). Cierra sus otras sesiones y devuelve una nueva.
const limiteCambio = crearLimite({ max: 10, ventanaMs: 15 * 60 * 1000 });
router.post('/cambiar-clave', requireAuth, async (req, res) => {
  try {
    const { actual, nueva } = req.body || {};
    const k = `${req.tenant.id}:${req.user.id}`;
    if (limiteCambio.bloqueado(k)) return res.status(429).json({ ok: false, error: 'Demasiados intentos. Esperá unos minutos.' });
    if (!nueva || String(nueva).length < MIN_PASSWORD) return res.status(400).json({ ok: false, error: `La contraseña nueva tiene que tener al menos ${MIN_PASSWORD} caracteres` });
    const [[u]] = await pool.execute('SELECT id, email, role, active, password FROM users WHERE id = ?', [req.user.id]);
    if (!u || !(await bcrypt.compare(String(actual || ''), u.password))) {
      limiteCambio.sumar(k);
      return res.status(400).json({ ok: false, error: 'La contraseña actual no es correcta' });
    }
    if (await bcrypt.compare(String(nueva), u.password)) return res.status(400).json({ ok: false, error: 'La contraseña nueva tiene que ser distinta de la actual' });
    const hash = await bcrypt.hash(String(nueva), 10);
    const c = accesos.corte();
    await pool.execute('UPDATE users SET password = ?, debe_cambiar_clave = 0, sesiones_desde = FROM_UNIXTIME(?) WHERE id = ?', [hash, c, u.id]);
    limiteCambio.limpiar(k);
    // El token nuevo no puede quedar "antes" del corte de sesiones
    await accesos.esperarCorte(c);
    const token = firmarSesion(req, res, u);
    await registrarAuditoria({ actorTipo: 'usuario', actorId: u.id, actorEmail: u.email, tenantId: req.tenant.id, accion: 'cambiar_clave_propia', detalle: { usuario_id: u.id, email: u.email, obligado: !!req.user.debe_cambiar_clave }, ip: req.ip });
    res.json({ ok: true, token });
  } catch (e) {
    console.error('[auth] cambiar-clave:', e.message);
    res.status(500).json({ ok: false, error: 'No se pudo cambiar la contraseña' });
  }
});

// POST /api/auth/olvide  { email }
// Siempre responde lo mismo (no revela si el email existe). El link (1 hora, un solo uso) va
// por email (si hay proveedor configurado) y por WhatsApp al teléfono del usuario, desde el
// número de la plataforma.
router.post('/olvide', async (req, res) => {
  const generico = { ok: true, mensaje: 'Si el email está registrado, te mandamos un link para elegir una contraseña nueva por email o por WhatsApp.' };
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error: 'Falta el email' });
    const clave = `${req.tenant.id}:${req.ip}`;
    if (limiteOlvide.bloqueado(clave)) return res.status(429).json({ error: 'Demasiados pedidos. Probá en una hora.' });
    limiteOlvide.sumar(clave);
    const [[user]] = await pool.execute('SELECT id, email, name, active, bloqueado, telefono FROM users WHERE LOWER(email) = ? LIMIT 1', [email]);
    // Responde siempre igual y al mismo ritmo: el envío sigue después de responder
    res.json(generico);
    if (user && user.active && !Number(user.bloqueado)) {
      const r = await cuentas.enviarReset(req.tenant, user, { ip: req.ip });
      const wa = user.telefono ? await waCasa.enviar(user.telefono, accesos.textoLink(req.tenant, user, r.link, 1)) : { ok: false, motivo: 'sin_telefono' };
      await registrarAuditoria({ actorTipo: 'usuario', actorId: user.id, actorEmail: user.email, tenantId: req.tenant.id, accion: 'olvide_clave', detalle: { usuario_id: user.id, email: user.email, email_enviado: !!r.ok, whatsapp: wa.ok ? (wa.simulado ? 'simulado' : 'enviado') : wa.motivo }, ip: req.ip });
    }
  } catch (e) {
    console.error(`[auth] olvide [${req.tenant?.slug}]:`, e.message);
    if (!res.headersSent) res.json(generico);
  }
});

// GET /api/auth/restablecer/:token  -> { ok, email, nombre, tipo } si el link sirve
router.get('/restablecer/:token', async (req, res) => {
  try {
    const t = await cuentas.buscarToken(req.params.token);
    if (!t) return res.status(404).json({ ok: false, error: 'El link venció o ya se usó. Pedí uno nuevo.' });
    res.json({ ok: true, email: t.email, nombre: t.name, tipo: t.tipo });
  } catch (e) {
    console.error('[auth] restablecer GET:', e.message);
    res.status(500).json({ ok: false, error: 'Error interno' });
  }
});

// POST /api/auth/restablecer  { token, password }
router.post('/restablecer', async (req, res) => {
  try {
    const { token, password } = req.body || {};
    if (!password || String(password).length < MIN_PASSWORD) {
      return res.status(400).json({ ok: false, error: `La contraseña tiene que tener al menos ${MIN_PASSWORD} caracteres` });
    }
    const t = await cuentas.buscarToken(token);
    if (!t) return res.status(404).json({ ok: false, error: 'El link venció o ya se usó. Pedí uno nuevo.' });
    // Si lo desactivaron después de mandarle el link, el link no sirve
    if (!t.active) return res.status(403).json({ ok: false, error: 'Tu usuario está desactivado' });
    const hash = await bcrypt.hash(String(password), 10);
    // Contraseña nueva: deja de estar obligado a cambiarla y se cierran las sesiones abiertas
    const c = accesos.corte();
    await pool.execute('UPDATE users SET password = ?, debe_cambiar_clave = 0, sesiones_desde = FROM_UNIXTIME(?) WHERE id = ?', [hash, c, t.user_id]);
    await cuentas.marcarUsado(t.id);
    await registrarAuditoria({ actorTipo: 'usuario', actorId: t.user_id, actorEmail: t.email, tenantId: req.tenant.id, accion: 'restablecer_clave', detalle: { usuario_id: t.user_id, email: t.email, tipo: t.tipo }, ip: req.ip });
    res.json({ ok: true, email: t.email });
  } catch (e) {
    console.error('[auth] restablecer POST:', e.message);
    res.status(500).json({ ok: false, error: 'Error interno' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  res.clearCookie(cookieName(req.tenant.slug), { path: '/' });
  res.json({ ok: true });
});

module.exports = router;
