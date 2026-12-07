/**
 * POST /api/pagos/mp/webhook — notificaciones de Mercado Pago (sin login, firmadas).
 * Mercado Pago manda ?data.id=<id>&type=<tipo> y el body { id, type, action, data: { id } }.
 * Respuestas: 200 procesada o duplicada; 401 firma inválida; 503 sin configurar
 * (MP reintenta); 500 si falló el proceso (MP reintenta y se vuelve a procesar).
 * Todo aviso que no se procesa queda en Panel → Errores (nunca falla en silencio). Si un
 * aviso se pierde, la verificación por external_reference (cada 10 min y botón) lo cubre.
 */
const router = require('express').Router();
const mp = require('../services/cobranzas/mercadopago');
const mpWebhook = require('../services/cobranzas/mpWebhook');
const errores = require('../services/errores');
const estadoSistema = require('../services/estadoSistema');

/** Registra el aviso rechazado. Mensaje fijo por motivo: los repetidos suman "veces". */
function rechazado(req, status, motivo, extra) {
  console.warn(`[mp] aviso rechazado (${status}): ${motivo}`, JSON.stringify(extra));
  errores.registrar({
    origen: 'back', tenant: null, metodo: 'POST', ruta: '/api/pagos/mp/webhook', status,
    mensaje: `Mercado Pago: aviso rechazado: ${motivo}`, userAgent: req.get('user-agent'), extra,
  });
}

router.post('/mp/webhook', async (req, res) => {
  const b = req.body || {};
  const dataId = req.query['data.id'] ?? req.query.id ?? b.data?.id;
  const tipo = req.query.type || req.query.topic || b.type || b.topic;
  const info = {
    tipo: tipo || null, data_id: dataId ?? null, accion: b.action || null, live_mode: b.live_mode ?? null,
    con_firma: !!req.get('x-signature'), con_request_id: !!req.get('x-request-id'),
  };
  const marcar = (status, resultado) => estadoSistema.guardar('mp_ultimo_webhook', { status, tipo: info.tipo, resultado: String(resultado || '').slice(0, 120) });
  if (!mp.habilitado() || !process.env.MP_WEBHOOK_SECRET) {
    rechazado(req, 503, 'Mercado Pago no está habilitado en el backend (MP_HABILITADO, MP_ACCESS_TOKEN o MP_WEBHOOK_SECRET)', info);
    marcar(503, 'MP apagado');
    return res.status(503).json({ ok: false, error: 'Mercado Pago no está habilitado' });
  }
  if (!dataId || !tipo) {
    rechazado(req, 400, 'sin data.id o type', info);
    marcar(400, 'sin data.id o type');
    return res.status(400).json({ ok: false, error: 'Notificación sin data.id o type' });
  }
  const firmaOk = mp.verificarFirma({ firma: req.get('x-signature'), requestId: req.get('x-request-id'), dataId: req.query['data.id'] ?? dataId });
  if (!firmaOk) {
    rechazado(req, 401, info.con_firma ? 'firma inválida (revisá que MP_WEBHOOK_SECRET sea la clave secreta de esta aplicación)' : 'sin firma (x-signature)', info);
    marcar(401, info.con_firma ? 'firma inválida' : 'sin firma');
    return res.status(401).json({ ok: false, error: 'Firma inválida' });
  }
  try {
    const r = await mpWebhook.procesar({ tipo, dataId: String(dataId), accion: b.action || '', notificacionId: b.id ? String(b.id) : '' });
    console.log(`[mp] aviso ${tipo} ${dataId}: ${r.duplicado ? 'duplicado' : r.resultado}`);
    marcar(200, r.duplicado ? 'duplicado' : r.resultado);
    res.json({ ok: true, ...r });
  } catch (e) {
    rechazado(req, 500, `no se pudo procesar (${e.message})`, info);
    marcar(500, 'error al procesar');
    res.status(500).json({ ok: false, error: 'No se pudo procesar, reintentá' });
  }
});

module.exports = router;
