/**
 * ============================================
 * LINK DE VINCULACIÓN DE WHATSAPP  (/api/vincular, sin login)
 * ============================================
 * La persona que recibió el link (un solo uso, 1 h) ve el QR y lo escanea con su teléfono.
 * El token es el permiso: solo sirve para conectar el número de esa cuenta (nunca desconecta).
 *
 *   GET  /:token            estado y QR (si ya pidió conectar)
 *   POST /:token/conectar   pide el QR
 */
const express = require('express');
const waVinculo = require('../services/waVinculo');

const router = express.Router();

// Freno a pedidos repetidos por IP (el bot genera un QR por pedido)
const pedidos = new Map();
function demasiados(ip) {
  const ahora = Date.now();
  const r = pedidos.get(ip);
  if (!r || ahora - r.desde > 60000) { pedidos.set(ip, { n: 1, desde: ahora }); return false; }
  r.n += 1;
  return r.n > 60;
}

const h = (fn) => (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  if (demasiados(req.ip)) return res.status(429).json({ ok: false, error: 'Demasiados intentos. Esperá un minuto.' });
  return fn(req, res).catch((e) => {
    if (e.status && e.status < 500) return res.status(e.status).json({ ok: false, error: e.message });
    console.error(`[vincular] ${req.method}:`, e.message);
    res.status(502).json({ ok: false, error: 'El servicio de WhatsApp no respondió. Probá de nuevo en un rato.' });
  });
};

router.get('/:token', h(async (req, res) => {
  res.json({ ok: true, ...(await waVinculo.usarLink(req.params.token)) });
}));

router.post('/:token/conectar', h(async (req, res) => {
  const r = await waVinculo.usarLink(req.params.token, { accion: 'conectar' });
  const { registrar } = require('../superadmin/audit');
  await registrar({ actorTipo: 'sistema', tenantId: req.tenant.id, accion: 'vinculo_whatsapp_qr', detalle: { estado: r.estado }, ip: req.ip });
  res.json({ ok: true, ...r });
}));

module.exports = router;
