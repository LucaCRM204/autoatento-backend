/**
 * Retell AI (https://docs.retellai.com) con telefonía propia por SIP (Twilio Elastic SIP Trunk con
 * número argentino): Retell no vende números de Argentina.
 *
 * Variables de entorno (nunca en archivos ni logs):
 *   RETELL_API_KEY        key de la API (la misma firma los webhooks: header x-retell-signature)
 *   RETELL_API_URL        opcional (default https://api.retellai.com; los tests usan uno falso)
 *   LLAMADOR_PUBLIC_URL   URL pública del backend para los webhooks (default PUBLIC_API_URL)
 *   LLAMADOR_LLM_MODELO   modelo del agente en Retell (default gpt-4.1-mini)
 *   LLAMADOR_IDIOMA       idioma del reconocimiento de voz (default es-419)
 *   LLAMADOR_VOZ_DEFAULT  voz si la campaña no eligió una (id de voz de Retell)
 * El número saliente (from_number) tiene que estar importado en Retell (Phone Numbers → Connect
 * via SIP trunking) con la terminación de Twilio. Ver LLAMADOR-IA.md.
 */
const crypto = require('crypto');
const axios = require('axios');

const TITULO = 'Retell AI';
const base = () => (process.env.RETELL_API_URL || 'https://api.retellai.com').replace(/\/$/, '');
const key = () => process.env.RETELL_API_KEY || '';
const configurado = () => !!key();
const faltantes = () => (key() ? [] : ['RETELL_API_KEY']);

async function api(metodo, ruta, data) {
  if (!key()) throw Object.assign(new Error('Falta RETELL_API_KEY'), { status: 503 });
  try {
    const r = await axios({ method: metodo, url: `${base()}${ruta}`, data, timeout: 20000, headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' } });
    return r.data;
  } catch (e) {
    const st = e.response?.status;
    // Nunca se loguea la key: solo el status y el mensaje del proveedor
    const m = e.response?.data?.message || e.response?.data?.error_message || e.response?.data?.error || e.message;
    throw Object.assign(new Error(`Retell ${metodo.toUpperCase()} ${ruta.split('/').slice(0, 3).join('/')}: ${st || ''} ${typeof m === 'string' ? m : JSON.stringify(m)}`.slice(0, 300)), { status: st === 404 ? 404 : 502, proveedorStatus: st });
  }
}

/** Herramientas del agente: terminar, pasar a una persona (si hay número) y "no me llamen más". */
function herramientas(def) {
  const t = [{ type: 'end_call', name: 'terminar_llamada', description: 'Terminar la llamada después de despedirte.' }];
  if (def.transferirA) {
    t.push({
      type: 'transfer_call', name: 'pasar_a_persona', description: 'Pasar la llamada a una persona del negocio cuando la persona lo pide.',
      transfer_destination: { type: 'predefined', number: def.transferirA },
    });
  }
  t.push({
    type: 'custom', name: 'no_llamar_mas', url: def.funcionesUrl, speak_during_execution: false, speak_after_execution: true,
    description: 'Registrar que la persona pidió que no la llamen más. Usala apenas lo pida, antes de despedirte.',
    parameters: { type: 'object', properties: { motivo: { type: 'string', description: 'Lo que dijo la persona, breve' } } },
  });
  return t;
}

async function sincronizarAgente(def, prev = {}) {
  const llm = {
    general_prompt: def.prompt,
    begin_message: def.apertura,
    general_tools: herramientas(def),
    model: process.env.LLAMADOR_LLM_MODELO || 'gpt-4.1-mini',
    model_temperature: 0.3,
  };
  let llmId = prev.llm;
  if (llmId) await api('patch', `/update-retell-llm/${encodeURIComponent(llmId)}`, llm);
  else llmId = (await api('post', '/create-retell-llm', llm)).llm_id;

  const agente = {
    agent_name: String(def.nombre || 'Llamador IA').slice(0, 80),
    response_engine: { type: 'retell-llm', llm_id: llmId },
    voice_id: def.voz || process.env.LLAMADOR_VOZ_DEFAULT || '11labs-Adrian',
    language: process.env.LLAMADOR_IDIOMA || 'es-419',
    webhook_url: def.webhookUrl,
    max_call_duration_ms: Math.round(def.maxDuracionSeg * 1000),
    end_call_after_silence_ms: 20000,
    interruption_sensitivity: 0.9,
    responsiveness: 1,
    enable_backchannel: false,
    enable_voicemail_detection: true,
    voicemail_message: def.contestador?.accion === 'mensaje' ? String(def.contestador.mensaje || '').slice(0, 300) : '',
    post_call_analysis_data: def.analisis,
  };
  let agenteId = prev.agente;
  if (agenteId) await api('patch', `/update-agent/${encodeURIComponent(agenteId)}`, agente);
  else agenteId = (await api('post', '/create-agent', agente)).agent_id;
  return { agente: agenteId, llm: llmId };
}

async function llamar({ agente, desde, a, variables = {}, metadata = {} }) {
  const r = await api('post', '/v2/create-phone-call', {
    from_number: desde, to_number: a, override_agent_id: agente, metadata,
    retell_llm_dynamic_variables: Object.fromEntries(Object.entries(variables).map(([k, v]) => [k, String(v ?? '')])),
  });
  if (!r?.call_id) throw Object.assign(new Error('Retell no devolvió el id de la llamada'), { status: 502 });
  return { id: r.call_id };
}

// ---------- eventos ----------
const NO_ATENDIO = ['dial_no_answer', 'dial_busy', 'user_declined', 'no_valid_payment'];
const FALLO = ['dial_failed', 'invalid_destination', 'telephony_provider_permission_denied', 'telephony_provider_unavailable', 'sip_routing_error',
  'marked_as_spam', 'error_llm_websocket_open', 'error_retell', 'error_unknown', 'error_no_audio_received', 'scam_detected'];

function normalizar(call, tipo) {
  if (!call?.call_id) return null;
  const a = call.call_analysis || null;
  const c = a?.custom_analysis_data || {};
  const motivo = call.disconnection_reason || null;
  const ini = call.start_timestamp ? new Date(Number(call.start_timestamp)) : null;
  const fin = call.end_timestamp ? new Date(Number(call.end_timestamp)) : null;
  const dur = call.duration_ms != null ? Math.round(Number(call.duration_ms) / 1000) : (ini && fin ? Math.round((fin - ini) / 1000) : 0);
  const centavos = call.call_cost?.combined_cost;
  const estado = call.call_status === 'ended' ? 'terminada' : call.call_status === 'error' ? 'error' : call.call_status === 'ongoing' ? 'en_curso' : 'iniciando';
  return {
    id: call.call_id,
    tipo: tipo || (a ? 'analizada' : estado === 'terminada' || estado === 'error' ? 'terminada' : 'iniciada'),
    estado,
    metadata: call.metadata || {},
    inicio: ini, fin, duracionSeg: dur,
    transcripcion: typeof call.transcript === 'string' ? call.transcript : null,
    motivoCorte: motivo,
    contestador: motivo === 'voicemail_reached' || a?.in_voicemail === true,
    noAtendio: NO_ATENDIO.includes(motivo),
    fallo: FALLO.includes(motivo) || call.call_status === 'error',
    transferida: motivo === 'call_transfer',
    analisis: a ? {
      resumen: a.call_summary || null,
      resultado: c.resultado || null,
      puntaje: c.puntaje != null && c.puntaje !== '' ? Number(c.puntaje) : null,
      volver_fecha: c.volver_fecha || null,
      acepta_whatsapp: c.acepta_whatsapp === true || c.acepta_whatsapp === 'true',
      pidio_no_llamar: c.pidio_no_llamar === true || c.pidio_no_llamar === 'true',
      pidio_persona: c.pidio_persona === true || c.pidio_persona === 'true',
    } : null,
    proveedorUsd: centavos != null ? Number(centavos) / 100 : null,
    tieneGrabacion: !!call.recording_url,
  };
}

async function obtener(id) {
  try { return normalizar(await api('get', `/v2/get-call/${encodeURIComponent(id)}`)); } catch (e) { if (e.status === 404) return null; throw e; }
}
async function colgar(id) {
  await api('post', `/v2/end-call/${encodeURIComponent(id)}`, {}).catch((e) => { if (e.status !== 404) throw e; });
}
async function grabacion(id) {
  const c = await api('get', `/v2/get-call/${encodeURIComponent(id)}`);
  return c?.recording_url ? { url: c.recording_url } : null;
}
async function borrarGrabacion(id) {
  await api('delete', `/v2/delete-call/${encodeURIComponent(id)}`).catch((e) => { if (e.status !== 404) throw e; });
}

/**
 * Firma de Retell: header x-retell-signature = "v=<timestamp ms>,d=<hex>" con
 * d = HMAC-SHA256(key, body + timestamp) (también se acepta el formato viejo: hex del HMAC del body).
 * Se rechaza si la marca de tiempo tiene más de 5 minutos.
 */
function verificarFirma(req) {
  const firma = String(req.headers['x-retell-signature'] || '');
  const body = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
  if (!firma || !key()) return false;
  const igual = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const m = /^v=(\d+),d=([0-9a-f]+)$/i.exec(firma);
  if (m) {
    if (Math.abs(Date.now() - Number(m[1])) > 5 * 60 * 1000) return false;
    return igual(crypto.createHmac('sha256', key()).update(body + m[1]).digest('hex'), m[2].toLowerCase());
  }
  return igual(crypto.createHmac('sha256', key()).update(body).digest('hex'), firma.toLowerCase());
}

/** Webhook de eventos: { event: call_started | call_ended | call_analyzed, call } */
function evento(body) {
  const tipos = { call_started: 'iniciada', call_ended: 'terminada', call_analyzed: 'analizada' };
  const tipo = tipos[body?.event];
  return tipo ? normalizar(body.call, tipo) : null;
}

/** Función durante la charla: { name, args, call } */
function funcion(body) {
  if (!body?.name) return null;
  return { nombre: body.name, args: body.args || {}, id: body.call?.call_id || null, metadata: body.call?.metadata || {} };
}

module.exports = { TITULO, configurado, faltantes, sincronizarAgente, llamar, obtener, colgar, grabacion, borrarGrabacion, verificarFirma, evento, funcion, normalizar };
