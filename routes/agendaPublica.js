/**
 * Rutas públicas de Atiendex (sin login; van antes de resolver el tenant):
 *   GET  /api/public/agenda/mp/callback?code&state         vuelta del OAuth de Mercado Pago (cuenta del negocio)
 *   POST /api/public/agenda/mp/webhook/:slug              aviso de pago de una seña (se verifica con MP)
 *   GET  /api/public/agenda/google/callback?code&state    vuelta del OAuth de Google Calendar (por profesional)
 * El "state" es un JWT corto firmado por el backend: dice a qué cuenta vuelve.
 */
const express = require('express');
const registry = require('../tenancy/registry');
const { runWithTenant } = require('../tenancy/context');
const { urlTenant } = require('../tenancy/urls');
const oauth = require('../services/agenda/estadoOAuth');
const { registrar: auditarRegistro } = require('../superadmin/audit');

const router = express.Router();

function volver(res, tenant, resultado) {
  const base = urlTenant(tenant);
  res.redirect(302, `${base}${base.includes('?') ? '&' : '?'}agenda=${encodeURIComponent(resultado)}`);
}

async function tenantDelState(state, tipo) {
  const d = oauth.leer(state);
  if (!d || d.i !== tipo) return { d: null, tenant: null };
  const tenant = await registry.getBySlug(d.t);
  return { d, tenant: tenant && tenant.estado === 'activo' && tenant.modulos?.agenda ? tenant : null };
}

router.get('/mp/callback', async (req, res) => {
  const { d, tenant } = await tenantDelState(req.query.state, 'mp').catch(() => ({}));
  if (!tenant) return res.status(400).send('El link para vincular Mercado Pago venció o no es válido. Volvé a intentarlo desde la app.');
  if (req.query.error || !req.query.code) return volver(res, tenant, 'mp_cancelado');
  try {
    const cuenta = await runWithTenant(tenant, () => require('../services/agenda/sena').completarConexion(req.query.code));
    await auditarRegistro({ actorTipo: 'usuario', actorId: d.u, tenantId: tenant.id, accion: 'agenda_mp_conectado', detalle: { cuenta } }).catch(() => {});
    volver(res, tenant, 'mp_ok');
  } catch (e) {
    console.error(`[agenda] ${tenant.slug}: vincular Mercado Pago:`, e.response?.data?.message || e.message);
    volver(res, tenant, 'mp_error');
  }
});

router.post('/mp/webhook/:slug', express.json({ limit: '64kb' }), async (req, res) => {
  res.status(200).json({ ok: true }); // MP reintenta si no recibe 200: se contesta enseguida
  try {
    const tenant = await registry.getBySlug(String(req.params.slug || '').toLowerCase());
    if (!tenant || !tenant.modulos?.agenda) return;
    const tipo = req.body?.type || req.query.type || req.query.topic;
    const pagoId = req.body?.data?.id || req.query['data.id'] || req.query.id;
    if (tipo !== 'payment' || !pagoId) return;
    const r = await runWithTenant(tenant, () => require('../services/agenda/sena').webhook(String(pagoId)));
    if (r.confirmado) console.log(`[agenda] ${tenant.slug}: seña acreditada (turno #${r.turnoId})`);
  } catch (e) {
    console.error('[agenda] webhook de Mercado Pago:', e.response?.data?.message || e.message);
  }
});

router.get('/google/callback', async (req, res) => {
  const { d, tenant } = await tenantDelState(req.query.state, 'google').catch(() => ({}));
  if (!tenant) return res.status(400).send('El link para conectar Google Calendar venció o no es válido. Volvé a intentarlo desde la app.');
  if (req.query.error || !req.query.code) return volver(res, tenant, 'google_cancelado');
  try {
    const cuenta = await runWithTenant(tenant, () => require('../services/agenda/gcal').completarConexion(req.query.code, d.p));
    await auditarRegistro({ actorTipo: 'usuario', actorId: d.u, tenantId: tenant.id, accion: 'agenda_google_conectado', detalle: { profesional_id: d.p, cuenta } }).catch(() => {});
    volver(res, tenant, 'google_ok');
  } catch (e) {
    console.error(`[agenda] ${tenant.slug}: conectar Google Calendar:`, e.response?.data?.error_description || e.message);
    volver(res, tenant, 'google_error');
  }
});

module.exports = router;
