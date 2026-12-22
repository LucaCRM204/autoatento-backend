/**
 * ============================================
 * DE DÓNDE VINO CADA LEAD (tabla lead_origen, migración 011)
 * ============================================
 * Canales:
 *   anuncio_whatsapp  anuncio de Meta que abre WhatsApp (Click-to-WhatsApp)
 *   formulario_meta   formulario de Meta (Lead Ads), por webhook o por Zapier/Make
 *   web               formulario web (con UTM, fbclid, gclid)
 *   whatsapp          WhatsApp directo (sin anuncio)
 *   google_ads        anuncio de Google que abre WhatsApp (el bot de la plataforma lo reconoce por el mensaje)
 *   manual            carga manual en el CRM
 *   importado         planillas (Google Sheets) o importaciones
 *   otro
 *
 * Solo se guarda una fila cuando hay datos (anuncio, campaña, UTM). Si no hay
 * fila, el canal se deduce de la fuente del lead (canalDeducido).
 *
 * Los datos del anuncio se guardan la PRIMERA vez (INSERT IGNORE): si el
 * cliente vuelve a escribir desde otro anuncio, el origen no cambia.
 *
 * Las URLs de imágenes de Meta vencen: al recibir el anuncio se descarga la
 * imagen (o la miniatura) y se guarda una copia en lead_origen_media.
 *
 * Aparte, leads.canal_ref (migración 013) es el CANAL DE MARKETING: google-ads,
 * meta-ads, meta, google-organico, referido, directo, whatsapp-directo o el
 * utm_source. Lo manda la página (campo `canal` del formulario o "(ref: canal)"
 * al final del mensaje de WhatsApp) o se deduce con las mismas reglas que usa
 * la página (canalDeVisita). Sirve para filtrar y contar leads por canal.
 */
const pool = require('../db');

const CANALES = {
  anuncio_whatsapp: 'Anuncio de Meta → WhatsApp',
  formulario_meta: 'Formulario de Meta',
  web: 'Formulario web',
  whatsapp: 'WhatsApp directo',
  google_ads: 'Google Ads',
  manual: 'Carga manual',
  importado: 'Importado',
  otro: 'Otro',
};

const CAMPOS = [
  'canal', 'ad_id', 'ad_name', 'adset_id', 'adset_name', 'campaign_id', 'campaign_name',
  'form_id', 'form_name', 'leadgen_id', 'page_id', 'titulo', 'texto', 'media_type', 'media_url',
  'thumbnail_url', 'source_url', 'ctwa_clid', 'utm_source', 'utm_medium', 'utm_campaign',
  'utm_content', 'utm_term', 'fbclid', 'gclid', 'landing_url', 'referrer', 'formulario', 'ejemplo',
];
// Canal de marketing (leads.canal_ref): etiquetas de los conocidos; el resto (utm_source) se muestra tal cual
const CANALES_REF = {
  'google-ads': 'Google Ads',
  'meta-ads': 'Meta Ads',
  meta: 'Meta (orgánico)',
  'google-organico': 'Google (orgánico)',
  referido: 'Referido (otra web)',
  directo: 'Directo (entró a la página)',
  'whatsapp-directo': 'WhatsApp directo',
};
const etiquetaCanalRef = (c) => (c ? CANALES_REF[c] || c.charAt(0).toUpperCase() + c.slice(1) : null);

/** "Google Ads " -> "google-ads": minúsculas, letras, números, - y _ (hasta 30). null si queda vacío. */
function normalizarCanal(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim().toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9_-]/g, '').slice(0, 30);
  return s || null;
}

/**
 * Canal de marketing con las mismas reglas que la página (pymeatenta.vercel.app):
 * gclid o google/cpc -> google-ads; fbclid o facebook|instagram|meta -> meta-ads (pago) o meta;
 * otro utm_source tal cual; sin UTM, por el referrer (google-organico, meta, referido).
 * Devuelve null si no hay ningún dato (no es lo mismo que "directo").
 */
function canalDeVisita(d = {}) {
  const src = String(d.utm_source || '').toLowerCase().trim();
  const med = String(d.utm_medium || '').toLowerCase();
  if (d.gclid || (src === 'google' && /cpc|ppc|paid|ads/.test(med))) return 'google-ads';
  if (d.fbclid || /^(facebook|instagram|meta|fb|ig)$/.test(src)) return d.fbclid || /cpc|paid|ads/.test(med) ? 'meta-ads' : 'meta';
  if (src) return normalizarCanal(src);
  let host = String(d.referrer || '').trim().toLowerCase();
  try { if (/^https?:\/\//.test(host)) host = new URL(host).hostname; } catch { /* queda como vino */ }
  if (!host) return null;
  if (/(^|\.)google\./.test(host)) return 'google-organico';
  if (/facebook|instagram/.test(host)) return 'meta';
  return 'referido';
}

/** Canal de marketing de un origen: el que mandó la página, o el deducido de UTM / anuncio. */
function canalRefDe(datos = {}) {
  return normalizarCanal(datos.ref_canal)
    || canalDeVisita(datos)
    || (['anuncio_whatsapp', 'formulario_meta'].includes(datos.canal) ? 'meta-ads' : null);
}

/** Pone el canal de marketing al lead si todavía no tiene (el primero que se supo queda). */
async function ponerCanalRef(leadId, canal, conn = pool) {
  const c = normalizarCanal(canal);
  if (!leadId || !c) return false;
  const [r] = await conn.execute('UPDATE leads SET canal_ref = ? WHERE id = ? AND canal_ref IS NULL', [c, leadId]);
  return r.affectedRows > 0;
}

const LARGOS = { titulo: 500, texto: 4000, media_url: 2000, thumbnail_url: 2000, source_url: 2000, landing_url: 2000, referrer: 2000, fbclid: 500, gclid: 500, ctwa_clid: 255 };

function txt(v, max = 255) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

/** Fuente del lead -> canal, cuando no hay fila en lead_origen. */
function canalDeducido(lead) {
  const f = String(lead?.fuente || '').toLowerCase();
  // Lo cargó una persona en el CRM (aunque haya elegido la fuente "WhatsApp")
  if (lead?.created_by) return 'manual';
  if (f === 'google_ads') return 'google_ads';
  if (['whatsapp', 'community', 'bot'].includes(f)) return 'whatsapp';
  if (['web', 'formulario'].includes(f)) return 'web';
  if (['facebook', 'instagram'].includes(f)) return 'formulario_meta';
  if (['fast_lead', 'emanuel', 'sheets', 'importado'].includes(f)) return 'importado';
  if (f === 'creado_por' || lead?.created_by) return 'manual';
  return 'otro';
}

/**
 * Anuncio de Click-to-WhatsApp, venga como lo mande la API oficial
 * (`referral` del mensaje) o Baileys (`contextInfo.externalAdReply`).
 * Devuelve null si no hay datos de anuncio.
 */
function anuncioWhatsApp(body = {}) {
  const r = body.referral || body.anuncio?.referral || null;
  const x = body.externalAdReply || body.contextInfo?.externalAdReply || body.anuncio?.externalAdReply || null;
  if (r && typeof r === 'object') {
    const media = String(r.media_type || '').toLowerCase();
    return {
      canal: 'anuncio_whatsapp',
      ad_id: txt(r.source_type === 'post' ? null : r.source_id, 64),
      titulo: txt(r.headline, LARGOS.titulo),
      texto: txt(r.body, LARGOS.texto),
      media_type: media === 'video' ? 'video' : media === 'image' ? 'image' : txt(media, 20),
      media_url: txt(r.image_url || r.video_url, LARGOS.media_url),
      thumbnail_url: txt(r.thumbnail_url || r.image_url, LARGOS.thumbnail_url),
      source_url: txt(r.source_url, LARGOS.source_url),
      ctwa_clid: txt(r.ctwa_clid, LARGOS.ctwa_clid),
      _miniatura: null,
    };
  }
  if (x && typeof x === 'object') {
    // Baileys: mediaType 1 = imagen, 2 = video; thumbnail viene en bytes (base64 si pasó por JSON)
    const mt = Number(x.mediaType);
    let miniatura = null;
    if (typeof x.thumbnail === 'string' && x.thumbnail.length > 50) miniatura = x.thumbnail;
    else if (x.thumbnail && Array.isArray(x.thumbnail.data)) miniatura = Buffer.from(x.thumbnail.data).toString('base64');
    return {
      canal: 'anuncio_whatsapp',
      ad_id: txt(x.sourceType === 'post' ? null : x.sourceId, 64),
      titulo: txt(x.title, LARGOS.titulo),
      texto: txt(x.body, LARGOS.texto),
      media_type: mt === 2 ? 'video' : mt === 1 ? 'image' : null,
      media_url: txt(x.mediaUrl, LARGOS.media_url),
      thumbnail_url: txt(x.thumbnailUrl || x.originalImageUrl, LARGOS.thumbnail_url),
      source_url: txt(x.sourceUrl, LARGOS.source_url),
      ctwa_clid: txt(x.ctwaClid, LARGOS.ctwa_clid),
      _miniatura: miniatura,
    };
  }
  return null;
}

/** Campaña, conjunto y anuncio que mandan Zapier/Make (Meta Lead Ads) o el formulario. */
function datosCampania(b = {}) {
  const pick = (...ks) => { for (const k of ks) if (b[k] !== undefined && b[k] !== null && String(b[k]).trim()) return b[k]; return null; };
  return {
    ad_id: txt(pick('ad_id', 'adId'), 64),
    ad_name: txt(pick('ad_name', 'anuncio', 'adName')),
    adset_id: txt(pick('adset_id', 'adsetId'), 64),
    adset_name: txt(pick('adset_name', 'conjunto', 'adsetName')),
    campaign_id: txt(pick('campaign_id', 'campaignId'), 64),
    campaign_name: txt(pick('campaign_name', 'campania', 'campaña', 'campaignName')),
    form_id: txt(pick('form_id', 'formId'), 64),
    form_name: txt(pick('form_name', 'formName'), 255),
  };
}

/** UTM, fbclid y gclid (del body o de la URL de la página donde se completó el formulario). */
function datosUtm(b = {}) {
  let q = {};
  const pagina = txt(b.landing_url || b.pagina || b.page_url, LARGOS.landing_url);
  if (pagina) {
    try { q = Object.fromEntries(new URL(pagina).searchParams); } catch { q = {}; }
  }
  const v = (k) => txt(b[k] ?? q[k], LARGOS[k] || 255);
  return {
    utm_source: v('utm_source'), utm_medium: v('utm_medium'), utm_campaign: v('utm_campaign'),
    utm_content: v('utm_content'), utm_term: v('utm_term'), fbclid: v('fbclid'), gclid: v('gclid'),
    landing_url: pagina, referrer: txt(b.referrer, LARGOS.referrer),
  };
}

const hayDatos = (d) => Object.entries(d).some(([k, v]) => k !== 'canal' && !k.startsWith('_') && v !== null && v !== undefined && v !== 0);

/**
 * Guarda el origen la primera vez (si ya hay fila, no la pisa salvo `completar`,
 * que solo llena columnas vacías). Descarga la imagen si hay URL o miniatura.
 */
async function guardar(leadId, datos, { completar = false, conn = pool } = {}) {
  if (leadId && datos) {
    await ponerCanalRef(leadId, canalRefDe(datos), conn).catch((e) => console.warn(`[origen] lead #${leadId}: canal (${e.message})`));
  }
  if (!leadId || !datos || !hayDatos(datos)) return false;
  const fila = {};
  for (const k of CAMPOS) if (datos[k] !== undefined && datos[k] !== null) fila[k] = k === 'formulario' && typeof datos[k] !== 'string' ? JSON.stringify(datos[k]) : datos[k];
  if (!fila.canal) fila.canal = 'otro';
  const cols = Object.keys(fila);
  const sql = completar
    ? `INSERT INTO lead_origen (lead_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})
       ON DUPLICATE KEY UPDATE ${cols.filter((c) => c !== 'canal').map((c) => `${c} = COALESCE(${c}, VALUES(${c}))`).join(', ') || 'lead_id = lead_id'}`
    : `INSERT IGNORE INTO lead_origen (lead_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`;
  const [r] = await conn.execute(sql, [leadId, ...cols.map((c) => fila[c])]);
  if (r.affectedRows) {
    await copiarImagen(leadId, datos, conn).catch((e) => console.warn(`[origen] lead #${leadId}: no se pudo copiar la imagen (${e.message})`));
  }
  return r.affectedRows > 0;
}

// ─── Copia propia de la imagen del anuncio ───
const MAX_BYTES = 5 * 1024 * 1024;
const HOSTS_META = /(^|\.)(fbcdn\.net|facebook\.com|fbsbx\.com|whatsapp\.net|cdninstagram\.com|instagram\.com)$/i;

function urlPermitida(u) {
  let url;
  try { url = new URL(u); } catch { return false; }
  if (url.protocol === 'https:' && HOSTS_META.test(url.hostname)) return true;
  // Tests y entorno de desarrollo: servidor de imágenes local
  return process.env.ORIGEN_MEDIA_LOCAL === '1' && ['127.0.0.1', 'localhost'].includes(url.hostname);
}

async function descargar(u) {
  if (!urlPermitida(u)) throw new Error('URL de imagen no permitida');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(u, { signal: ctrl.signal, redirect: 'follow' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const mime = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!/^image\/(jpeg|png|webp|gif)$/.test(mime)) throw new Error(`no es una imagen (${mime || 'sin tipo'})`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length || buf.length > MAX_BYTES) throw new Error('imagen vacía o de más de 5 MB');
    return { mime, buf };
  } finally {
    clearTimeout(t);
  }
}

/** Primero la imagen del anuncio; si es video, la miniatura; si no hay URL, la miniatura que trajo Baileys. */
async function copiarImagen(leadId, datos, conn = pool) {
  const urls = [];
  if (datos.media_type !== 'video' && datos.media_url) urls.push(datos.media_url);
  if (datos.thumbnail_url) urls.push(datos.thumbnail_url);
  for (const u of [...new Set(urls)]) {
    try {
      const { mime, buf } = await descargar(u);
      await conn.execute(
        'REPLACE INTO lead_origen_media (lead_id, mime, datos, bytes, origen_url) VALUES (?, ?, ?, ?, ?)',
        [leadId, mime, buf, buf.length, u.slice(0, 2000)]);
      return true;
    } catch (e) {
      if (u === urls[urls.length - 1] && !datos._miniatura) throw e;
    }
  }
  if (datos._miniatura) {
    const buf = Buffer.from(datos._miniatura, 'base64');
    if (buf.length && buf.length <= MAX_BYTES) {
      await conn.execute(
        'REPLACE INTO lead_origen_media (lead_id, mime, datos, bytes, origen_url) VALUES (?, ?, ?, ?, NULL)',
        [leadId, 'image/jpeg', buf, buf.length]);
      return true;
    }
  }
  return false;
}

// ─── Anuncio que llegó antes que el lead ───
// El bot ve el anuncio en el PRIMER mensaje, pero el lead se crea después (cuando
// ya tiene el nombre). Mientras tanto queda pendiente por teléfono.
const claveTel = (t) => String(t || '').replace(/\D/g, '').slice(-10);

async function guardarPendiente(telefono, datos) {
  const k = claveTel(telefono);
  if (k.length < 8 || !datos || !hayDatos(datos)) return false;
  const [r] = await pool.execute(
    'INSERT IGNORE INTO lead_origen_pendiente (clave, datos) VALUES (?, ?)', [k, JSON.stringify(datos)]);
  return r.affectedRows > 0;
}

/** Si había un anuncio pendiente para ese teléfono, lo pasa al lead. */
async function aplicarPendiente(leadId, telefono) {
  const k = claveTel(telefono);
  if (k.length < 8) return false;
  const [[p]] = await pool.execute(
    'SELECT datos FROM lead_origen_pendiente WHERE clave = ? AND created_at > NOW() - INTERVAL 30 DAY', [k]);
  if (!p) return false;
  const datos = typeof p.datos === 'string' ? JSON.parse(p.datos) : p.datos;
  const ok = await guardar(leadId, datos);
  await pool.execute('DELETE FROM lead_origen_pendiente WHERE clave = ?', [k]);
  return ok;
}

/** Lead más reciente con ese teléfono (o null). */
async function leadPorTelefono(telefono) {
  const k = claveTel(telefono);
  if (k.length < 8) return null;
  const [[l]] = await pool.execute('SELECT * FROM leads WHERE telefono LIKE ? ORDER BY id DESC LIMIT 1', [`%${k}`]);
  return l || null;
}

/** Origen para la ficha: la fila guardada o lo deducido de la fuente. */
async function deLead(lead) {
  const [[o]] = await pool.execute('SELECT * FROM lead_origen WHERE lead_id = ?', [lead.id]);
  const [[m]] = await pool.execute('SELECT bytes FROM lead_origen_media WHERE lead_id = ?', [lead.id]);
  let canal = o?.canal || canalDeducido(lead);
  // Entró por WhatsApp (o sin dato claro) con canal de marketing google-ads: el canal de entrada es Google Ads
  if (['otro', 'whatsapp'].includes(canal) && lead.canal_ref === 'google-ads') canal = 'google_ads';
  let formulario = null;
  if (o?.formulario) {
    try { formulario = typeof o.formulario === 'string' ? JSON.parse(o.formulario) : o.formulario; } catch { formulario = null; }
  }
  const datos = o ? Object.fromEntries(CAMPOS.filter((k) => k !== 'formulario' && k !== 'canal').map((k) => [k, o[k] ?? null])) : {};
  const tieneAnuncio = !!(o && (o.ad_id || o.ad_name || o.campaign_name || o.titulo || o.texto || o.source_url || m));
  const canalRef = lead.canal_ref || null;
  return {
    canal,
    canal_label: CANALES[canal] || CANALES.otro,
    canal_ref: canalRef,
    canal_ref_label: etiquetaCanalRef(canalRef),
    guardado: !!o,
    tiene_anuncio: tieneAnuncio,
    imagen: !!m,
    ...datos,
    ejemplo: !!o?.ejemplo,
    formulario,
    recibido: o?.created_at || null,
  };
}

module.exports = {
  guardarPendiente, aplicarPendiente, leadPorTelefono, claveTel, CANALES, canalDeducido, anuncioWhatsApp, datosCampania, datosUtm, guardar, copiarImagen, deLead, urlPermitida, hayDatos,
  CANALES_REF, etiquetaCanalRef, normalizarCanal, canalDeVisita, canalRefDe, ponerCanalRef,
};
