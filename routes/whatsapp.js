/**
 * ============================================
 * WHATSAPP DESDE EL CRM  (/api/whatsapp)
 * ============================================
 * El mini-chat de cada lead lee las charlas directo de la base (wa_messages /
 * wa_conversations, que escribe el bot) y manda mensajes a través del bot.
 * Todo con el login del CRM: cada usuario ve solo los leads que le tocan.
 *
 * Bot por tenant (los mismos datos que usa el Agente IA):
 *   tenants.config.wa_bot_url / wa_bot_key  (fallback WA_BOT_URL / WA_BOT_KEY solo
 *   para los tenants de tenancy/settings.puedeUsarBotGlobal)
 *   wa_bot_key = AGENT_BOT_KEY del .env del bot
 */
const express = require('express');
const axios = require('axios');
const pool = require('../db');
const { authenticateToken, requirePermiso } = require('../middleware/auth');

const { waBot } = require('../tenancy/settings');
const wa = require('../services/waBot');

const router = express.Router();

const digits = (s) => String(s || '').replace(/\D/g, '');
const clave = (tel) => digits(tel).slice(-10);

/**
 * Teléfono en formato WhatsApp (549 + 10 dígitos) a partir de lo cargado en
 * el lead: acepta 11 2345-6789, 011 15 2345-6789, +54 9 11..., 54 11..., etc.
 */
function telefonoWhatsApp(tel) {
  let d = digits(tel);
  if (d.startsWith('549')) d = d.slice(3);
  else if (d.startsWith('54')) d = d.slice(2);
  if (d.startsWith('0')) d = d.slice(1);
  // Sacar el "15" de celular que va después del código de área (2, 3 o 4 dígitos)
  if (d.length === 12) {
    for (const a of [2, 3, 4]) {
      if (d.slice(a, a + 2) === '15') { d = d.slice(0, a) + d.slice(a + 2); break; }
    }
  }
  return d.length === 10 ? `549${d}` : digits(tel);
}

/** Lead + permiso: owner/director/gerente todo; supervisor su equipo; vendedor lo suyo. */
async function leadAccesible(req, leadId) {
  const [[lead]] = await pool.execute('SELECT id, nombre, telefono, modelo, assigned_to FROM leads WHERE id = ?', [leadId]);
  if (!lead) return { error: 404 };
  // Misma regla que el resto del CRM (services/acceso.js)
  if (await require('../services/acceso').puedeVer(req.user, lead)) return { lead };
  return { error: 403 };
}

function responderError(res, code) {
  return res.status(code).json({ ok: false, error: code === 404 ? 'Lead no encontrado' : 'No tenés acceso a este lead' });
}

/** Número exacto y sesión del bot con los que se chateó con este lead. */
async function charlaDelLead(lead) {
  const k = clave(lead.telefono);
  const [m] = await pool.execute(
    `SELECT phone, session_id FROM wa_messages
      WHERE lead_id = ? ${k.length >= 8 ? 'OR phone LIKE ?' : ''}
      ORDER BY id DESC LIMIT 1`,
    k.length >= 8 ? [lead.id, `%${k}`] : [lead.id]);
  const [c] = k.length >= 8
    ? await pool.execute('SELECT * FROM wa_conversations WHERE phone LIKE ? ORDER BY updated_at DESC LIMIT 1', [`%${k}`])
    : [[]];
  return { phone: m[0]?.phone || c[0]?.phone || null, session: m[0]?.session_id || c[0]?.session_id || null, conv: c[0] || null };
}

// GET charla completa del lead
/**
 * GET /api/whatsapp/estado — estado de la conexión de WhatsApp del tenant.
 *   resumen: 'conectado' (al menos un número conectado), 'desconectado'
 *   (bot andando pero ningún número conectado), 'sin_respuesta' (el bot no
 *   contesta), 'sin_configurar' (el tenant no tiene bot).
 * Dueño, admin y gerentes ven el detalle por número; el resto solo el resumen.
 */
router.get('/estado', authenticateToken, async (req, res) => {
  try {
    if (wa.usaBotPymeatenta()) {
      // Bot de la plataforma: un número por tenant, el estado lo da el bot
      const e = await wa.estadoConexion();
      const resumen = !e.alcanzable ? 'sin_respuesta'
        : e.estado === 'conectado' ? 'conectado'
          : e.estado === 'esperando_qr' ? 'esperando_qr'
            : e.registrado ? 'desconectado' : 'sin_configurar';
      res.set('Cache-Control', 'no-store');
      return res.json({
        ok: true, resumen, conectadas: e.estado === 'conectado' ? 1 : 0, total: e.registrado ? 1 : 0, falta_key: false, bot: 'pymeatenta',
        ...(require('../services/roles').puede(req.user, 'whatsapp', 'editar')
          ? { sesiones: e.registrado ? [{ nombre: 'Bot de WhatsApp', telefono: e.telefono, estado: e.estado, bot_activo: true, actualizado: e.desde }] : [] }
          : {}),
      });
    }
    const e = await require('../superadmin/uso').estadoBot();
    const conectadas = (e.sesiones || []).filter((x) => /^(connected|conectad|open|ready)/i.test(String(x.status || ''))).length;
    let resumen;
    if (!e.url) resumen = 'sin_configurar';
    else if (e.alcanzable === false) resumen = 'sin_respuesta';
    else resumen = conectadas ? 'conectado' : 'desconectado';
    const gestor = require('../services/roles').puede(req.user, 'whatsapp', 'editar');
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      resumen,
      conectadas,
      total: (e.sesiones || []).length,
      // Sin key el CRM no puede mandar mensajes por el bot (mini-chat, agente)
      falta_key: !!e.url && !e.configurado,
      ...(gestor ? {
        sesiones: (e.sesiones || []).map((x) => ({
          nombre: x.supervisor_name, telefono: x.phone, estado: x.status, bot_activo: !!x.bot_enabled, actualizado: x.updated_at,
        })),
      } : {}),
    });
  } catch (err) {
    console.error('[whatsapp] estado:', err.message);
    res.status(500).json({ ok: false, error: 'No se pudo consultar el estado de WhatsApp' });
  }
});

/**
 * GET /api/t/<slug>/whatsapp/media/:token — foto, audio o documento de un chat.
 * Sin login: el token (160 bits al azar) es el permiso, como los links de WhatsApp.
 */
router.get('/media/:token', async (req, res) => {
  try {
    if (!/^[a-f0-9]{40}$/.test(req.params.token)) return res.status(404).end();
    const [[m]] = await pool.execute('SELECT mime, nombre, datos FROM wa_media WHERE token = ?', [req.params.token]);
    if (!m) return res.status(404).end();
    res.set('Content-Type', m.mime);
    res.set('Cache-Control', 'private, max-age=86400');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.set('X-Content-Type-Options', 'nosniff');
    if (!/^(image|audio|video)\//.test(m.mime)) {
      res.set('Content-Disposition', `attachment; filename="${String(m.nombre || 'archivo').replace(/[^\w.\- ]/g, '_')}"`);
    }
    res.send(m.datos);
  } catch (e) {
    console.error('[whatsapp] media:', e.message);
    res.status(500).end();
  }
});

router.get('/leads/:leadId', authenticateToken, requirePermiso('whatsapp', 'ver'), async (req, res) => {
  try {
    const { lead, error } = await leadAccesible(req, parseInt(req.params.leadId, 10));
    if (error) return responderError(res, error);
    const k = clave(lead.telefono);
    const [rows] = await pool.execute(
      `SELECT id, phone, session_id, direction, sent_by, message, media_type, media_url, timestamp, created_at
         FROM wa_messages
        WHERE lead_id = ? ${k.length >= 8 ? 'OR phone LIKE ?' : ''}
        ORDER BY id DESC LIMIT 300`,
      k.length >= 8 ? [lead.id, `%${k}`] : [lead.id]);
    const { conv } = await charlaDelLead(lead);
    const bot = waBot();
    res.json({
      ok: true,
      // Los bots propios de los CRMs migrados aceptan audios (/api/send-audio); el de la plataforma, no
      puedeAudio: bot.tipo === 'propio' && !!bot.url,
      conversation: conv && {
        phone: conv.phone,
        nombre: conv.nombre,
        modelo: conv.modelo,
        step: conv.step,
        origen: conv.origen,
        vendorTakeover: !!conv.vendor_takeover,
        leadSent: !!conv.lead_sent,
        pausaMotivo: conv.pausa_motivo || null,
        baja: !!conv.baja,
      },
      messages: wa.conLinks(req, rows.reverse()),
    });
  } catch (e) {
    console.error('[whatsapp] GET charla:', e);
    res.status(500).json({ ok: false, error: 'No se pudo cargar la charla' });
  }
});

async function enviarPorBot(req, res, extra) {
  const { lead, error } = await leadAccesible(req, parseInt(req.params.leadId, 10));
  if (error) return responderError(res, error);
  const bot = waBot();
  if (bot.tipo === 'pymeatenta') return enviarPorBotPymeatenta(req, res, lead, extra);
  if (!bot.url || !bot.key) return res.status(500).json({ ok: false, error: 'El bot de WhatsApp no está configurado para esta cuenta (wa_bot_url / wa_bot_key)' });

  const { phone, session } = await charlaDelLead(lead);
  // Si ya chatearon, se responde desde el mismo número; si no, desde el del vendedor asignado
  const userId = wa.usuarioDeSesion(session) || lead.assigned_to;
  if (!userId) return res.status(409).json({ ok: false, error: 'El lead no tiene vendedor asignado' });

  try {
    await axios.post(`${bot.url}/api/agent/send`, {
      userId,
      phone: phone || telefonoWhatsApp(lead.telefono),
      leadId: lead.id,
      sentBy: 'vendedor',
      ...extra,
    }, { headers: { 'x-agent-key': bot.key }, timeout: 30000, maxBodyLength: 20 * 1024 * 1024 });
    res.json({ ok: true });
  } catch (e) {
    const msg = e.response?.data?.error || 'El bot de WhatsApp no respondió';
    console.error('[whatsapp] enviar:', msg);
    res.status(e.response?.status === 409 ? 409 : 502).json({ ok: false, error: msg });
  }
}

/**
 * Vendedor que escribe desde la ficha, por el bot de la plataforma (el número del negocio).
 * Para cuidar el número: solo a clientes que ya escribieron y que no pidieron la baja.
 * Al escribir el vendedor, el bot se calla en esa charla.
 */
async function enviarPorBotPymeatenta(req, res, lead, extra) {
  const { phone, conv } = await charlaDelLead(lead);
  const destino = phone || telefonoWhatsApp(lead.telefono);
  if (conv?.baja) return res.status(409).json({ ok: false, error: 'Este cliente pidió que no le escriban más por WhatsApp' });
  if (!(await wa.escribioAlguna(destino))) {
    return res.status(409).json({ ok: false, error: 'Este cliente todavía no escribió a tu WhatsApp. Para cuidar el número, el primer mensaje lo tiene que mandar él.' });
  }
  try {
    const r = await wa.llamarBot('post', '/enviar', { telefono: destino, texto: extra.texto || '', imagen: extra.imagen || null }, { timeout: 30000 });
    await wa.guardarMensaje({
      telefono: destino, direccion: 'out', enviadoPor: 'vendedor', texto: extra.texto || null, waId: r.wa_id,
      media: extra.imagen ? { tipo: 'image', mime: extra.imagen.mimetype, base64: extra.imagen.base64 } : null,
    });
    await wa.pausar(destino, 'vendedor');
    res.json({ ok: true });
  } catch (e) {
    console.error('[whatsapp] enviar (bot Alluma CRM):', e.message);
    res.status(e.status === 409 ? 409 : 502).json({ ok: false, error: e.message });
  }
}

// POST texto
router.post('/leads/:leadId/send', authenticateToken, requirePermiso('whatsapp', 'crear'), async (req, res) => {
  const texto = String(req.body?.message || '').trim();
  if (!texto) return res.status(400).json({ ok: false, error: 'El mensaje está vacío' });
  if (texto.length > 4000) return res.status(400).json({ ok: false, error: 'Mensaje demasiado largo' });
  await enviarPorBot(req, res, { texto });
});

// POST imagen (base64)
router.post('/leads/:leadId/send-image', authenticateToken, requirePermiso('whatsapp', 'crear'), async (req, res) => {
  const { base64, mimetype, caption } = req.body || {};
  if (!base64 || !/^image\/(jpeg|png|webp)$/.test(mimetype || '')) {
    return res.status(400).json({ ok: false, error: 'Mandá una imagen JPG, PNG o WEBP' });
  }
  await enviarPorBot(req, res, { texto: String(caption || '').slice(0, 1000), imagen: { base64, mimetype } });
});

// POST audio (base64) — solo por los bots propios de cada concesionaria (mismo contrato que usaban sus CRMs)
const MIME_AUDIO = /^audio\/(webm|ogg|mpeg|mp4|aac|x-m4a|wav)(;.*)?$/;
router.post('/leads/:leadId/send-audio', authenticateToken, requirePermiso('whatsapp', 'crear'), async (req, res) => {
  const { base64, mimetype } = req.body || {};
  if (!base64 || !MIME_AUDIO.test(mimetype || '')) return res.status(400).json({ ok: false, error: 'Mandá un audio' });
  const buf = Buffer.from(String(base64), 'base64');
  if (!buf.length || buf.length > 10 * 1024 * 1024) return res.status(400).json({ ok: false, error: 'El audio tiene que pesar menos de 10 MB' });
  const { lead, error } = await leadAccesible(req, parseInt(req.params.leadId, 10));
  if (error) return responderError(res, error);
  const bot = waBot();
  if (bot.tipo !== 'propio' || !bot.url) return res.status(409).json({ ok: false, error: 'Este número de WhatsApp no permite mandar audios desde el CRM' });
  const { phone, session } = await charlaDelLead(lead);
  const sessionId = (wa.usuarioDeSesion(session) && session) || (lead.assigned_to ? `user_${lead.assigned_to}` : '');
  if (!sessionId) return res.status(409).json({ ok: false, error: 'El lead no tiene vendedor asignado' });
  try {
    const qs = new URLSearchParams({ phone: phone || telefonoWhatsApp(lead.telefono), sessionId });
    await axios.post(`${bot.url}/api/send-audio?${qs}`, buf, {
      headers: { 'Content-Type': String(mimetype).split(';')[0], 'x-agent-key': bot.key },
      timeout: 60000, maxBodyLength: 12 * 1024 * 1024,
    });
    res.json({ ok: true });
  } catch (e) {
    const msg = e.response?.data?.error || 'El bot de WhatsApp no respondió';
    console.error('[whatsapp] audio:', msg);
    res.status(502).json({ ok: false, error: msg });
  }
});

// POST tomar la charla (el bot se calla) o devolvérsela al bot
router.post('/leads/:leadId/takeover', authenticateToken, requirePermiso('whatsapp', 'crear'), async (req, res) => {
  try {
    const { lead, error } = await leadAccesible(req, parseInt(req.params.leadId, 10));
    if (error) return responderError(res, error);
    const { conv } = await charlaDelLead(lead);
    if (!conv) return res.status(404).json({ ok: false, error: 'Este lead no tiene charla con el bot' });
    const activo = req.body?.vendedor !== false;
    if (!activo && conv.baja) return res.status(409).json({ ok: false, error: 'Este cliente pidió que no le escriban más: el bot no lo va a atender' });
    await wa.pausar(conv.phone, activo ? 'vendedor' : null);
    res.json({ ok: true, vendorTakeover: activo });
  } catch (e) {
    console.error('[whatsapp] takeover:', e);
    res.status(500).json({ ok: false, error: 'No se pudo cambiar el control de la charla' });
  }
});

module.exports = router;
