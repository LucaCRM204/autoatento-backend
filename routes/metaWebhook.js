/**
 * ============================================
 * WEBHOOK DE META (Lead Ads) — uno solo para todos los tenants
 * ============================================
 *   GET  /api/meta/leadgen   verificación de Meta (hub.mode, hub.verify_token, hub.challenge)
 *   POST /api/meta/leadgen   aviso de formulario completado (firma X-Hub-Signature-256)
 *
 * Variables (nuevas, no pisan ninguna existente):
 *   META_VERIFY_TOKEN  el texto que se carga en la app de Meta como "Verify token"
 *   META_APP_SECRET    la "App secret" de la app de Meta (firma de cada aviso)
 * Sin estas variables el webhook responde 503 y no hace nada.
 *
 * El tenant sale de la página (page_id) que el superadmin conectó en el panel
 * ("Conectar Meta"); si nadie la tiene conectada y activa, se ignora.
 * Ver services/metaLeads.js y META-SETUP.md.
 */
const crypto = require('crypto');
const router = require('express').Router();
const metaLeads = require('../services/metaLeads');

function iguales(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

router.get('/leadgen', (req, res) => {
  const token = process.env.META_VERIFY_TOKEN;
  if (!token) return res.status(503).send('Webhook de Meta sin configurar');
  if (req.query['hub.mode'] === 'subscribe' && iguales(req.query['hub.verify_token'] || '', token)) {
    return res.status(200).type('text/plain').send(String(req.query['hub.challenge'] || ''));
  }
  res.status(403).send('Token de verificación incorrecto');
});

router.post('/leadgen', (req, res) => {
  const secreto = process.env.META_APP_SECRET;
  if (!secreto) return res.status(503).json({ ok: false, error: 'Webhook de Meta sin configurar' });
  const firma = String(req.get('x-hub-signature-256') || '');
  const crudo = req.rawBody;
  if (!crudo || !firma.startsWith('sha256=')) return res.status(401).json({ ok: false, error: 'Falta la firma' });
  const esperada = `sha256=${crypto.createHmac('sha256', secreto).update(crudo).digest('hex')}`;
  if (!iguales(firma, esperada)) return res.status(401).json({ ok: false, error: 'Firma inválida' });

  const body = req.body || {};
  const cambios = [];
  if (body.object === 'page') {
    for (const entry of Array.isArray(body.entry) ? body.entry : []) {
      for (const ch of Array.isArray(entry.changes) ? entry.changes : []) {
        if (ch.field === 'leadgen' && ch.value) cambios.push({ ...ch.value, page_id: ch.value.page_id || entry.id });
      }
    }
  }
  // Meta pide respuesta rápida: se contesta y se procesa después
  res.status(200).json({ ok: true, recibidos: cambios.length });
  (async () => {
    for (const c of cambios) await metaLeads.procesarCambio(c);
  })().catch((e) => console.error('[meta] webhook:', e.message));
});

module.exports = router;
