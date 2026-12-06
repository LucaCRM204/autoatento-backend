/**
 * POST /api/errores: el front reporta errores de JavaScript (window.onerror,
 * promesas sin catch, ErrorBoundary). No pide login (puede fallar la pantalla
 * de login), pero si viene el token se asocia al usuario; el tenant sale de
 * X-Tenant. Límite: 30 reportes por minuto por IP.
 */
const router = require('express').Router();
const jwt = require('jsonwebtoken');
const errores = require('../services/errores');
const registry = require('../tenancy/registry');

const VENTANA = 60 * 1000;
const MAX = 30;
const porIp = new Map();

function limitar(ip) {
  const ahora = Date.now();
  const r = porIp.get(ip);
  if (!r || ahora - r.desde > VENTANA) { porIp.set(ip, { desde: ahora, n: 1 }); return true; }
  r.n += 1;
  if (porIp.size > 5000) porIp.clear();
  return r.n <= MAX;
}

router.post('/', async (req, res) => {
  if (!limitar(req.ip)) return res.status(429).json({ ok: false, error: 'Demasiados reportes' });
  const b = req.body || {};
  const mensaje = String(b.mensaje || '').trim();
  if (!mensaje) return res.status(400).json({ ok: false, error: 'Falta el mensaje' });

  let tenant = null;
  const slug = String(req.get('x-tenant') || b.tenant || '').trim().toLowerCase();
  if (slug && /^[a-z0-9-]{1,64}$/.test(slug)) tenant = await registry.getBySlug(slug).catch(() => null);

  let user = null;
  const token = (req.get('authorization') || '').split(' ')[1];
  if (token) {
    try {
      const d = jwt.verify(token, process.env.JWT_SECRET);
      if (!tenant || Number(d.tid) === Number(tenant.id)) user = { id: d.id || d.uid, email: d.email };
    } catch { /* token vencido: se registra sin usuario */ }
  }

  await errores.registrar({
    origen: 'front',
    tenant,
    user,
    metodo: b.metodo ? String(b.metodo).slice(0, 10) : null,
    ruta: b.ruta || req.get('referer') || null,
    status: Number.isInteger(b.status) ? b.status : null,
    mensaje,
    stack: b.stack,
    userAgent: req.get('user-agent'),
    extra: b.extra && typeof b.extra === 'object' ? b.extra : null,
  });
  res.status(201).json({ ok: true });
});

module.exports = router;
