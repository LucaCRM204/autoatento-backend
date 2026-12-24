/**
 * Bot de WhatsApp de Alluma CRM (servicio pymeatenta-bot, uno para todos los tenants).
 *
 * El bot no toca la base: todo pasa por la API.
 *   bot -> CRM  /api/t/<slug>/webhooks/wa-*   (x-api-key = lead_api_keys['whatsapp-bot'] del tenant)
 *   CRM -> bot  <PYMEATENTA_BOT_URL>/t/<slug>/* (x-agent-key = PYMEATENTA_BOT_SECRET)
 *
 * Acá: llamar al bot, guardar mensajes y adjuntos del chat, y el estado de cada
 * charla (bot pausado por un vendedor o por una derivación, cliente que pidió la baja).
 */
const crypto = require('crypto');
const axios = require('axios');
const pool = require('../db');
const { waBot } = require('../tenancy/settings');
const { currentTenant } = require('../tenancy/context');

const digits = (s) => String(s || '').replace(/\D/g, '');
const clave = (tel) => digits(tel).slice(-10);
const MAX_MEDIA = 12 * 1024 * 1024; // MEDIUMBLOB llega a 16 MB; el resto se ve en el teléfono
const TIPOS_MEDIA = ['image', 'audio', 'video', 'document', 'sticker'];
const SESION = 'pymeatenta';

/** ¿El tenant actual usa el bot de la plataforma? */
function usaBotPymeatenta() {
  const b = waBot();
  return b.tipo === 'pymeatenta' && !!b.key;
}

/** Llamada al bot de la plataforma para el tenant actual (o el que se pase). */
async function llamarBot(metodo, ruta, body, { tenant = currentTenant(), timeout = 15000 } = {}) {
  const b = waBot(tenant);
  if (b.tipo !== 'pymeatenta' || !b.key) {
    const e = new Error('El bot de WhatsApp de Alluma CRM no está configurado (PYMEATENTA_BOT_URL / PYMEATENTA_BOT_SECRET)');
    e.status = 503;
    throw e;
  }
  try {
    const r = await axios({ method: metodo, url: `${b.url}${ruta}`, data: body, headers: { 'x-agent-key': b.key }, timeout, maxBodyLength: 20 * 1024 * 1024 });
    return r.data;
  } catch (err) {
    const e = new Error(err.response?.data?.error || 'El bot de WhatsApp no respondió');
    e.status = err.response?.status && err.response.status < 500 ? err.response.status : 502;
    throw e;
  }
}

/** Estado de la conexión del número del tenant: { estado, telefono, qr, alcanzable }. */
async function estadoConexion(tenant = currentTenant()) {
  try {
    const r = await llamarBot('get', '/estado', undefined, { tenant, timeout: 4000 });
    return { alcanzable: true, estado: r.estado || 'desconectado', telefono: r.telefono || null, qr: r.qr || null, registrado: !!r.registrado, desde: r.desde || null };
  } catch (e) {
    return { alcanzable: false, estado: 'sin_respuesta', telefono: null, qr: null, error: e.message };
  }
}

// ---------- adjuntos ----------

/** Guarda una foto, audio o documento del chat. Devuelve el valor para wa_messages.media_url ('wa-media:<token>'). */
async function guardarMedia({ phone, tipo, mime, nombre, base64 }) {
  if (!base64) return null;
  const datos = Buffer.from(String(base64), 'base64');
  if (!datos.length || datos.length > MAX_MEDIA) return null;
  const token = crypto.randomBytes(20).toString('hex');
  await pool.execute(
    'INSERT INTO wa_media (token, phone, tipo, mime, nombre, bytes, datos) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [token, phone || null, TIPOS_MEDIA.includes(tipo) ? tipo : 'document', String(mime || 'application/octet-stream').slice(0, 100),
      nombre ? String(nombre).slice(0, 200) : null, datos.length, datos]);
  return `wa-media:${token}`;
}

/** Saca un adjunto que no llegó a mandarse. */
const borrarMedia = (mediaUrl) => pool.execute('DELETE FROM wa_media WHERE token = ?', [String(mediaUrl).replace('wa-media:', '')]).catch(() => {});

/** Manda un adjunto guardado: solo lo que el navegador puede mostrar sin riesgo va "en línea"; el resto se descarga. */
function responderMedia(res, m) {
  const mime = String(m.mime || '').split(';')[0].trim().toLowerCase();
  const seguro = /^(image\/(jpeg|png|webp|gif)|audio\/[\w.+-]+|video\/[\w.+-]+|application\/pdf)$/.test(mime);
  res.set('Content-Type', seguro ? mime : 'application/octet-stream');
  res.set('Content-Disposition', `${seguro ? 'inline' : 'attachment'}; filename="${String(m.nombre || 'archivo').replace(/[^\w.\- ]/g, '_')}"`);
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(m.datos);
}

/** Base pública de la API (para armar links que se abren desde el navegador). */
function baseApi(req) {
  const env = String(process.env.PUBLIC_API_URL || '').replace(/\/$/, '');
  if (env) return env;
  return `${req.protocol}://${req.get('host')}/api`;
}

/**
 * Dónde pide el CRM un adjunto, CON la sesión del usuario (no hay links públicos). `base` es la ruta que
 * controla el acceso: /whatsapp/leads/<id> o /agenda/mensajes/<tel>.
 *   'wa-media:<token>' -> <base>/media/<token>      '/media/x.jpg' (bot propio viejo) -> <base>/media-bot/x.jpg
 */
function linkMedia(base, mediaUrl) {
  const m = /^wa-media:([a-f0-9]{40})$/.exec(String(mediaUrl || ''));
  if (m) return `${base}/media/${m[1]}`;
  const viejo = /^\/media\/([\w.-]+)$/.exec(String(mediaUrl || ''));
  return viejo ? `${base}/media-bot/${viejo[1]}` : null;
}

/** Id del usuario dueño del número a partir de la sesión del bot (user_22, sup_507, ger_21); null si es de otro CRM. */
const usuarioDeSesion = (s) => Number(/^(?:user|sup|ger)_(\d+)$/.exec(String(s || ''))?.[1]) || null;

const conLinks = (leadId, mensajes) => mensajes.map((m) => (m.media_url ? { ...m, media_url: linkMedia(`/whatsapp/leads/${leadId}`, m.media_url) } : m));

// ---------- charlas ----------

async function leadDe(telefono) {
  const k = clave(telefono);
  if (k.length < 8) return null;
  const [[l]] = await pool.execute('SELECT id, nombre, etiqueta, assigned_to FROM leads WHERE telefono LIKE ? ORDER BY id DESC LIMIT 1', [`%${k}`]);
  return l || null;
}

async function conversacion(telefono) {
  const [[c]] = await pool.execute('SELECT * FROM wa_conversations WHERE phone = ?', [digits(telefono)]);
  return c || null;
}

async function asegurarConversacion(telefono, nombre = null) {
  await pool.execute(
    `INSERT INTO wa_conversations (phone, session_id, nombre, origen, step) VALUES (?, ?, ?, 'bot', 'inicio')
     ON DUPLICATE KEY UPDATE nombre = COALESCE(VALUES(nombre), nombre), session_id = COALESCE(session_id, VALUES(session_id))`,
    [digits(telefono), SESION, nombre ? String(nombre).slice(0, 100) : null]);
}

// Cuándo se pausó cada charla (data.pausa_at): para que el bot vuelva solo si nadie contesta
const MARCAR_PAUSA = "data = JSON_SET(COALESCE(data, JSON_OBJECT()), '$.pausa_at', ?)";
const ahoraIso = () => new Date().toISOString();

/** Pausa (o reactiva) el bot en una charla. motivo: 'vendedor' | 'derivado' | 'spam' | null. */
async function pausar(telefono, motivo) {
  await asegurarConversacion(telefono);
  await pool.execute(`UPDATE wa_conversations SET vendor_takeover = ?, pausa_motivo = ?, ${MARCAR_PAUSA} WHERE phone = ?`,
    [motivo ? 1 : 0, motivo || null, motivo ? ahoraIso() : null, digits(telefono)]);
}

/**
 * Vuelve a activar el bot en una charla. Los bots de Fiat y Peugeot dejan de atender cuando entregan el lead:
 * la marca `reactivado` les dice que atiendan de nuevo.
 */
async function reactivar(telefono) {
  await pausar(telefono, null);
  await pool.execute(
    "UPDATE wa_conversations SET step = 'conversando', data = JSON_SET(COALESCE(data, JSON_OBJECT()), '$.reactivado', CAST('true' AS JSON)) WHERE phone = ? AND step = 'lead_enviado'", [digits(telefono)]);
}

/** Pausa la charla del teléfono que coincida (por los últimos 10 dígitos), si existe. */
async function pausarPorClave(telefono, motivo) {
  const k = clave(telefono);
  if (k.length < 8) return 0;
  const [r] = await pool.execute(`UPDATE wa_conversations SET vendor_takeover = 1, pausa_motivo = ?, ${MARCAR_PAUSA} WHERE phone LIKE ?`, [motivo, ahoraIso(), `%${k}`]);
  return r.affectedRows;
}

/**
 * Guarda un mensaje del chat. direccion 'in' (cliente) u 'out' (bot o vendedor).
 * Si ya se guardó (mismo wa_id), no lo repite. Devuelve { id, duplicado, lead_id }.
 */
async function guardarMensaje({ telefono, direccion, enviadoPor, texto, media, waId, timestamp, nombre }) {
  const phone = digits(telefono);
  if (waId) {
    const [[ya]] = await pool.execute('SELECT id, lead_id FROM wa_messages WHERE wa_id = ? LIMIT 1', [String(waId).slice(0, 80)]);
    if (ya) return { id: ya.id, duplicado: true, lead_id: ya.lead_id };
  }
  await asegurarConversacion(phone, direccion === 'in' ? nombre : null);
  const lead = await leadDe(phone);
  let mediaUrl = null;
  if (media?.base64) mediaUrl = await guardarMedia({ phone, tipo: media.tipo, mime: media.mime, nombre: media.nombre, base64: media.base64 });
  const [r] = await pool.execute(
    `INSERT INTO wa_messages (session_id, lead_id, phone, direction, sent_by, message, media_type, media_url, timestamp, wa_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [SESION, lead?.id || null, phone, direccion === 'out' ? 'out' : 'in', enviadoPor || (direccion === 'out' ? 'bot' : 'cliente'),
      texto ? String(texto).slice(0, 8000) : null, media?.tipo ? String(media.tipo).slice(0, 20) : null, mediaUrl,
      Number(timestamp) || Date.now(), waId ? String(waId).slice(0, 80) : null]);
  return { id: r.insertId, duplicado: false, lead_id: lead?.id || null };
}

/** Últimos mensajes de la charla para la IA: [{ rol: 'cliente'|'bot'|'vendedor', texto }]. */
async function historial(telefono, limite = 20) {
  const [rows] = await pool.execute(
    `SELECT direction, sent_by, message, media_type FROM wa_messages WHERE phone = ? ORDER BY id DESC LIMIT ${Math.min(50, Number(limite) || 20)}`,
    [digits(telefono)]);
  return rows.reverse().map((m) => ({
    rol: m.direction === 'in' ? 'cliente' : (m.sent_by === 'vendedor' || m.sent_by === 'agente' ? 'vendedor' : m.sent_by === 'cobranza' ? 'aviso' : 'bot'),
    texto: m.message || (m.media_type ? `[${m.media_type}]` : ''),
  })).filter((m) => m.texto);
}

const datosDe = (c) => {
  let d = c?.data;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch { d = null; } }
  return d && typeof d === 'object' ? d : {};
};

/**
 * Si la charla está pausada (una persona la tomó, se derivó o era spam) y pasaron
 * `horas` sin que nadie del equipo escriba, el bot vuelve a atenderla. La baja nunca vuelve.
 * Devuelve true si la reactivó. Con horas = 0 no hace nada (los bots de los clientes).
 */
async function reanudarSiCorresponde(c, horas) {
  if (!c?.vendor_takeover || c.baja || !(horas > 0)) return false;
  if (!['vendedor', 'derivado', 'spam'].includes(c.pausa_motivo)) return false;
  const [[ult]] = await pool.execute(
    "SELECT MAX(created_at) AS at FROM wa_messages WHERE phone = ? AND direction = 'out' AND sent_by IN ('vendedor','agente')", [c.phone]);
  const marcas = [datosDe(c).pausa_at, ult?.at].filter(Boolean).map((x) => new Date(x).getTime()).filter(Number.isFinite);
  const desde = marcas.length ? Math.max(...marcas) : new Date(c.updated_at).getTime();
  if (!Number.isFinite(desde) || Date.now() - desde < horas * 3600 * 1000) return false;
  await pool.execute('UPDATE wa_conversations SET vendor_takeover = 0, pausa_motivo = NULL WHERE phone = ? AND vendor_takeover = 1 AND baja = 0', [c.phone]);
  return true;
}

/** Estado de la charla para el bot: si responde o no, y con qué lead. */
async function estadoCharla(telefono, { reanudarHoras = 0 } = {}) {
  let c = await conversacion(telefono);
  const reanudado = await reanudarSiCorresponde(c, reanudarHoras);
  if (reanudado) c = await conversacion(telefono);
  const lead = await leadDe(telefono);
  return {
    lead_id: lead?.id || null,
    lead_nombre: lead?.nombre || null,
    etiqueta: lead?.etiqueta || null,
    pausado: !!c?.vendor_takeover,
    pausa_motivo: c?.pausa_motivo || null,
    baja: !!c?.baja,
    ...(reanudado ? { reanudado: true } : {}),
    paso: c?.step || null,
  };
}

/** ¿El cliente escribió alguna vez por este número? (para no mandar mensajes en frío) */
async function escribioAlguna(telefono) {
  const k = clave(telefono);
  if (k.length < 8) return false;
  const [[r]] = await pool.execute("SELECT id FROM wa_messages WHERE direction = 'in' AND phone LIKE ? LIMIT 1", [`%${k}`]);
  return !!r;
}

/** El cliente pidió que no le escriban más. */
async function marcarBaja(telefono) {
  const phone = digits(telefono);
  await asegurarConversacion(phone);
  const [r] = await pool.execute('UPDATE wa_conversations SET baja = 1, baja_at = NOW(), vendor_takeover = 1, pausa_motivo = ? WHERE phone = ? AND baja = 0', ['baja', phone]);
  const lead = await leadDe(phone);
  if (lead && r.affectedRows) {
    await pool.execute(
      'INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [lead.id, 'whatsapp_baja', 'whatsapp', null, 'Pidió que no le escriban más por WhatsApp', null, 'Bot de WhatsApp']).catch(() => {});
  }
  return { nuevo: r.affectedRows === 1, lead_id: lead?.id || null };
}

module.exports = {
  SESION, usaBotPymeatenta, llamarBot, estadoConexion, guardarMedia, borrarMedia, responderMedia, linkMedia, conLinks, usuarioDeSesion, baseApi,
  leadDe, conversacion, asegurarConversacion, pausar, reactivar, pausarPorClave, guardarMensaje, historial, estadoCharla, escribioAlguna, marcarBaja,
  reanudarSiCorresponde, datosDe,
};
