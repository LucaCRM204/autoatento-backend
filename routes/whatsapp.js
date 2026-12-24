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
const lineas = require('../services/waLineas');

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
 * Foto, audio, video o archivo de la charla de un lead. Con login y solo para quien ve ESE lead:
 * el archivo tiene que ser del teléfono del lead o de un mensaje suyo.
 */
async function esDelLead(lead, phone, mediaUrl) {
  const k = clave(lead.telefono);
  if (k.length >= 8 && clave(phone) === k) return true;
  const [r] = await pool.execute('SELECT 1 FROM wa_messages WHERE lead_id = ? AND media_url = ? LIMIT 1', [lead.id, mediaUrl]);
  return r.length > 0;
}
router.get('/leads/:leadId/media/:token', authenticateToken, requirePermiso('whatsapp', 'ver'), async (req, res) => {
  try {
    const { lead, error } = await leadAccesible(req, parseInt(req.params.leadId, 10));
    if (error) return responderError(res, error);
    const { token } = req.params;
    const [[m]] = /^[a-f0-9]{40}$/.test(token) ? await pool.execute('SELECT phone, mime, nombre, datos FROM wa_media WHERE token = ?', [token]) : [[]];
    if (!m || !(await esDelLead(lead, m.phone, `wa-media:${token}`))) return res.status(404).json({ ok: false, error: 'No se encontró el archivo' });
    wa.responderMedia(res, m);
  } catch (e) {
    console.error('[whatsapp] media:', e.message);
    res.status(500).json({ ok: false, error: 'No se pudo abrir el archivo' });
  }
});
// Archivos que un bot propio guardó en su carpeta antes de pasar: se los pide el CRM con su clave
router.get('/leads/:leadId/media-bot/:archivo', authenticateToken, requirePermiso('whatsapp', 'ver'), async (req, res) => {
  try {
    const { lead, error } = await leadAccesible(req, parseInt(req.params.leadId, 10));
    if (error) return responderError(res, error);
    const { archivo } = req.params; const bot = waBot();
    const [[m]] = /^[\w-]+\.\w+$/.test(archivo) && bot.tipo === 'propio'
      ? await pool.execute('SELECT phone, media_type FROM wa_messages WHERE media_url = ? LIMIT 1', [`/media/${archivo}`]) : [[]];
    if (!m || !(await esDelLead(lead, m.phone, `/media/${archivo}`))) return res.status(404).json({ ok: false, error: 'No se encontró el archivo' });
    const r = await axios.get(`${bot.url}/media/${archivo}`, { headers: { 'x-agent-key': bot.key }, responseType: 'arraybuffer', timeout: 20000, maxContentLength: 20 * 1024 * 1024 });
    wa.responderMedia(res, { mime: r.headers['content-type'], nombre: archivo, datos: Buffer.from(r.data) });
  } catch (e) {
    console.error('[whatsapp] media del bot:', e.message);
    res.status(502).json({ ok: false, error: 'No se pudo abrir el archivo' });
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
    const { conv, session } = await charlaDelLead(lead);
    const linea = await lineas.lineaDe(session);
    res.json({
      ok: true,
      // Los bots propios mandan notas de voz; el de la plataforma, no
      puedeAudio: ['propio', 'prueba'].includes(linea.tipo),
      linea: { tipo: linea.tipo, conectada: linea.conectada, aviso: linea.aviso },
      conversation: conv && {
        phone: conv.phone,
        nombre: conv.nombre,
        modelo: conv.modelo,
        step: conv.step,
        origen: conv.origen,
        vendorTakeover: !!conv.vendor_takeover,
        leadSent: !!conv.lead_sent,
        // Ya se lo pasó a un asesor: el bot no contesta más, aunque nadie lo haya pausado a mano
        derivado: conv.step === 'lead_enviado',
        pausaMotivo: conv.pausa_motivo || null,
        baja: !!conv.baja,
      },
      messages: wa.conLinks(lead.id, rows.reverse()),
    });
  } catch (e) {
    console.error('[whatsapp] GET charla:', e);
    res.status(500).json({ ok: false, error: 'No se pudo cargar la charla' });
  }
});

/** extra: { texto, media: { tipo: 'image' | 'audio', mime, base64 } }. Sale por la línea en la que escribió el cliente. */
async function enviarPorBot(req, res, extra) {
  const { lead, error } = await leadAccesible(req, parseInt(req.params.leadId, 10));
  if (error) return responderError(res, error);
  const { phone, session, conv } = await charlaDelLead(lead);
  const linea = await lineas.lineaDe(session);
  if (linea.tipo === 'plataforma') return enviarPorBotPymeatenta(req, res, lead, extra);
  if (!linea.tipo) return res.status(409).json({ ok: false, error: 'Esta cuenta no tiene un WhatsApp conectado' });
  if (conv?.baja) return res.status(409).json({ ok: false, error: 'Este cliente pidió que no le escriban más por WhatsApp' });

  // Si ya chatearon, se responde por la misma línea; si no, por la del vendedor asignado
  const userId = wa.usuarioDeSesion(session) || lead.assigned_to;
  if (!userId) return res.status(409).json({ ok: false, error: 'El lead no tiene vendedor asignado' });
  const destino = phone || telefonoWhatsApp(lead.telefono);
  let media = null;
  try {
    if (extra.media) {
      media = await wa.guardarMedia({ phone: destino, ...extra.media });
      if (!media) return res.status(400).json({ ok: false, error: 'El archivo está vacío o pesa demasiado' });
    }
    await lineas.mandar(linea, { userId, phone: destino, leadId: lead.id, sesion: linea.linea, sentBy: 'vendedor', texto: extra.texto || '', media });
    await wa.pausarPorClave(destino, 'vendedor'); // una persona tomó la charla: el bot se calla
    res.json({ ok: true });
  } catch (e) {
    if (media && e.status !== 502) await wa.borrarMedia(media);
    console.error('[whatsapp] enviar:', e.message);
    res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'No se pudo enviar el mensaje' });
  }
}

/**
 * Vendedor que escribe desde la ficha, por el bot de la plataforma (el número del negocio).
 * Para cuidar el número: solo a clientes que ya escribieron y que no pidieron la baja.
 * Al escribir el vendedor, el bot se calla en esa charla.
 */
async function enviarPorBotPymeatenta(req, res, lead, extra) {
  if (extra.media?.tipo === 'audio') return res.status(409).json({ ok: false, error: 'Este número de WhatsApp no permite mandar audios desde el CRM' });
  const imagen = extra.media ? { base64: extra.media.base64, mimetype: extra.media.mime } : null;
  const { phone, conv } = await charlaDelLead(lead);
  const destino = phone || telefonoWhatsApp(lead.telefono);
  if (conv?.baja) return res.status(409).json({ ok: false, error: 'Este cliente pidió que no le escriban más por WhatsApp' });
  if (!(await wa.escribioAlguna(destino))) {
    return res.status(409).json({ ok: false, error: 'Este cliente todavía no escribió a tu WhatsApp. Para cuidar el número, el primer mensaje lo tiene que mandar él.' });
  }
  try {
    const r = await wa.llamarBot('post', '/enviar', { telefono: destino, texto: extra.texto || '', imagen }, { timeout: 30000 });
    await wa.guardarMensaje({
      telefono: destino, direccion: 'out', enviadoPor: 'vendedor', texto: extra.texto || null, waId: r.wa_id,
      media: extra.media || null,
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
  await enviarPorBot(req, res, { texto: String(caption || '').slice(0, 1000), media: { tipo: 'image', mime: mimetype, base64 } });
});

// POST audio (base64) — grabado en el navegador; al cliente le llega como nota de voz
const MIME_AUDIO = /^audio\/(webm|ogg|mpeg|mp4|aac|x-m4a|wav)(;.*)?$/;
router.post('/leads/:leadId/send-audio', authenticateToken, requirePermiso('whatsapp', 'crear'), async (req, res) => {
  const { base64, mimetype } = req.body || {};
  if (!base64 || !MIME_AUDIO.test(mimetype || '')) return res.status(400).json({ ok: false, error: 'Mandá un audio' });
  const buf = Buffer.from(String(base64), 'base64');
  if (!buf.length || buf.length > 10 * 1024 * 1024) return res.status(400).json({ ok: false, error: 'El audio tiene que pesar menos de 10 MB' });
  const { error } = await leadAccesible(req, parseInt(req.params.leadId, 10));
  if (error) return responderError(res, error);
  let voz;
  try { voz = await require('../services/audioVoz').aNotaDeVoz(buf); } catch (e) {
    console.error('[whatsapp] audio:', e.message);
    return res.status(400).json({ ok: false, error: 'No se pudo leer el audio. Grabalo de nuevo.' });
  }
  await enviarPorBot(req, res, { media: { tipo: 'audio', mime: 'audio/ogg; codecs=opus', base64: voz.toString('base64') } });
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
    await (activo ? wa.pausar(conv.phone, 'vendedor') : wa.reactivar(conv.phone));
    res.json({ ok: true, vendorTakeover: activo });
  } catch (e) {
    console.error('[whatsapp] takeover:', e);
    res.status(500).json({ ok: false, error: 'No se pudo cambiar el control de la charla' });
  }
});

module.exports = router;
