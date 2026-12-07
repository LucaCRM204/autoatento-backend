/**
 * POST /api/pagos/mp/webhook — notificaciones de Mercado Pago (sin login, firmadas).
 * Mercado Pago manda ?data.id=<id>&type=<tipo> y el body { id, type, action, data: { id } }.
 * Respuestas: 200 procesada o duplicada; 401 firma inválida; 503 sin configurar
 * (MP reintenta); 500 si falló el proceso (MP reintenta y se vuelve a procesar).
 */
const router = require('express').Router();
const mp = require('../services/cobranzas/mercadopago');
const mpWebhook = require('../services/cobranzas/mpWebhook');

router.post('/mp/webhook', async (req, res) => {
  const b = req.body || {};
  const dataId = req.query['data.id'] ?? req.query.id ?? b.data?.id;
  const tipo = req.query.type || req.query.topic || b.type || b.topic;
  if (!mp.habilitado() || !process.env.MP_WEBHOOK_SECRET) return res.status(503).json({ ok: false, error: 'Mercado Pago no está habilitado' });
  if (!dataId || !tipo) return res.status(400).json({ ok: false, error: 'Notificación sin data.id o type' });
  const firmaOk = mp.verificarFirma({ firma: req.get('x-signature'), requestId: req.get('x-request-id'), dataId: req.query['data.id'] ?? dataId });
  if (!firmaOk) {
    console.warn(`[mp] firma inválida (${tipo} ${dataId})`);
    return res.status(401).json({ ok: false, error: 'Firma inválida' });
  }
  try {
    const r = await mpWebhook.procesar({ tipo, dataId: String(dataId), accion: b.action || '', notificacionId: b.id ? String(b.id) : '' });
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error(`[mp] ${tipo} ${dataId}:`, e.message);
    res.status(500).json({ ok: false, error: 'No se pudo procesar, reintentá' });
  }
});

module.exports = router;
