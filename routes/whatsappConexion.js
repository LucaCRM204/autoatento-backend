/**
 * ============================================
 * WHATSAPP DE LA CUENTA DESDE EL CRM  (/api/whatsapp-conexion)
 * ============================================
 * Para las cuentas con el bot de la plataforma (un número por cuenta). Sin contraseña aparte:
 * entra quien tiene el rol (dueño, admin o gerente). Todo queda en Auditoría.
 *
 *   GET  /              estado del número (conectado, esperando_qr con el QR, desconectado)
 *   POST /conectar      pide el QR para escanear (si ya está conectado no toca nada)
 *   POST /desconectar   cierra la sesión de WhatsApp (solo dueño o admin)
 *   POST /vinculo       { telefono? } link de un solo uso (1 h) para que otra persona escanee el QR;
 *                       con teléfono se lo manda por WhatsApp desde el número de la plataforma
 */
const express = require('express');
const waVinculo = require('../services/waVinculo');
const { auditarUsuario } = require('../superadmin/audit');

const router = express.Router();
const { puede } = require('../services/roles');
const err = (status, msg) => Object.assign(new Error(msg), { status });

const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status && e.status < 500) return res.status(e.status).json({ ok: false, error: e.message });
  console.error(`[whatsapp-conexion] ${req.method} ${req.path}:`, e.message);
  res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'No se pudo completar la operación' });
});

router.use((req, res, next) => {
  if (!puede(req.user, 'whatsapp', 'editar')) return res.status(403).json({ ok: false, error: 'Tu rol no tiene permiso para administrar el WhatsApp' });
  next();
});

router.get('/', h(async (req, res) => {
  const disponible = waVinculo.disponible(req.tenant);
  const e = disponible ? await waVinculo.estado(req.tenant) : null;
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    disponible,
    bot_propio: !!req.tenant.config?.wa_bot_url,
    estado: e ? (e.alcanzable === false ? 'sin_respuesta' : e.estado) : null,
    telefono: e?.telefono || null,
    qr: e?.estado === 'conectado' ? null : e?.qr || null,
    registrado: !!e?.registrado,
    desde: e?.desde || req.tenant.config?.wa_estado?.desde || null,
    puede_desconectar: puede(req.user, 'whatsapp', 'eliminar'),
  });
}));

router.post('/conectar', h(async (req, res) => {
  const r = await waVinculo.conectar(req.tenant);
  if (!r.ya_conectado) await auditarUsuario(req, 'conectar_whatsapp', { key_nueva: !!r.key_nueva });
  res.json({ ok: true, estado: r.estado, qr: r.qr || null, telefono: r.telefono || null, ya_conectado: !!r.ya_conectado });
}));

router.post('/desconectar', h(async (req, res) => {
  if (!puede(req.user, 'whatsapp', 'eliminar')) throw err(403, 'Tu rol no tiene permiso para desconectar el WhatsApp');
  if (req.body?.confirmar !== true) throw err(400, 'Falta confirmar: el bot deja de responder hasta que se vuelva a escanear el QR');
  await waVinculo.desconectar(req.tenant);
  await auditarUsuario(req, 'desconectar_whatsapp', {});
  res.json({ ok: true });
}));

router.post('/vinculo', h(async (req, res) => {
  const l = await waVinculo.crearLink(req.tenant, { creadoPor: `usuario:${req.user.id}:${req.user.email}` });
  let envio = null;
  if (req.body?.telefono) {
    const waCasa = require('../services/waCasa');
    const s = await waCasa.enviar(req.body.telefono, waVinculo.textoLink(req.tenant, l.link));
    envio = s.ok ? { enviado: true, telefono: s.telefono, simulado: !!s.simulado } : { enviado: false, error: waCasa.MOTIVOS[s.motivo] || 'El WhatsApp no salió' };
  }
  await auditarUsuario(req, 'link_vinculo_whatsapp', { enviado_a: envio?.enviado ? envio.telefono : null });
  res.json({ ok: true, ...l, envio });
}));

module.exports = router;
