/**
 * Google Calendar por profesional (opcional). Cada profesional vincula su calendario con OAuth de
 * Google (botón en Configuración > Equipo); los tokens se guardan cifrados.
 *   - Los turnos se copian a su calendario (alta, cambio de horario y cancelación).
 *   - Lo que tenga ocupado en su calendario (eventos que no vienen de la agenda) bloquea esos horarios.
 * Variables (las carga PymeAtenta una vez, de su proyecto de Google Cloud):
 *   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
 *   (para pruebas: GOOGLE_OAUTH_URL, GOOGLE_TOKEN_URL, GOOGLE_API_URL)
 * Si Google falla, la agenda sigue andando: se anota el error en la integración y listo.
 */
const axios = require('axios');
const pool = require('../../db');
const { currentTenant } = require('../../tenancy/context');
const { tenantTimezone } = require('../../tenancy/time');
const integraciones = require('./integraciones');
const oauth = require('./estadoOAuth');
const T = require('./tiempo');

const ALCANCE = 'https://www.googleapis.com/auth/calendar.events';
const authUrl = () => process.env.GOOGLE_OAUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
const tokenUrl = () => process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const apiUrl = () => String(process.env.GOOGLE_API_URL || 'https://www.googleapis.com/calendar/v3').replace(/\/+$/, '');
const disponible = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const redirectUri = () => `${oauth.apiPublica()}/public/agenda/google/callback`;
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });

function urlConexion({ profesionalId, userId }) {
  if (!disponible()) throw fail('La conexión con Google Calendar todavía no está habilitada en PymeAtenta', 503);
  const state = oauth.firmar({ t: currentTenant().slug, u: userId, p: Number(profesionalId), i: 'google' });
  const q = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(), response_type: 'code', scope: ALCANCE,
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  });
  return `${authUrl()}?${q}`;
}

async function pedirToken(params) {
  const r = await axios.post(tokenUrl(), new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, ...params,
  }).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 });
  const d = r.data || {};
  if (!d.access_token) throw new Error('Google no devolvió el token');
  return { access_token: d.access_token, refresh_token: d.refresh_token || null, expira: Date.now() + (Number(d.expires_in) || 3600) * 1000 };
}

async function completarConexion(code, profesionalId) {
  const tok = await pedirToken({ grant_type: 'authorization_code', code: String(code), redirect_uri: redirectUri() });
  let cuenta = 'Google Calendar';
  try {
    const c = await axios.get(`${apiUrl()}/calendars/primary`, { headers: { Authorization: `Bearer ${tok.access_token}` }, timeout: 10000 });
    cuenta = c.data?.id || cuenta;
  } catch { /* solo para mostrar */ }
  await integraciones.guardar('google', Number(profesionalId), { cuenta, datos: tok });
  await pool.execute('UPDATE ag_profesionales SET gcal_calendario = ? WHERE id = ?', [String(cuenta).slice(0, 200), profesionalId]);
  return cuenta;
}

async function accessToken(profesionalId) {
  const i = await integraciones.leer('google', Number(profesionalId));
  if (!i?.datos?.access_token) return null;
  const d = i.datos;
  if (d.expira - Date.now() > 60000) return d.access_token;
  if (!d.refresh_token || !disponible()) return null;
  const nuevo = await pedirToken({ grant_type: 'refresh_token', refresh_token: d.refresh_token });
  await integraciones.guardar('google', Number(profesionalId), { cuenta: i.cuenta, datos: { ...nuevo, refresh_token: nuevo.refresh_token || d.refresh_token } });
  return nuevo.access_token;
}

/** Diferencia hora local - UTC (ms) del negocio. */
const offset = () => T.ahoraMs(tenantTimezone()) - Math.floor(Date.now() / 1000) * 1000;
const aIso = (localMs) => new Date(localMs - offset()).toISOString();
const deIso = (iso) => Date.parse(iso) + offset();

/** Copia el turno al calendario del profesional (o lo borra si se canceló). No tira errores. */
async function sincronizar(turno) {
  if (!turno?.profesional_id) return;
  let tk;
  try { tk = await accessToken(turno.profesional_id); } catch (e) { await integraciones.marcarError('google', turno.profesional_id, e.message).catch(() => {}); return; }
  if (!tk) return;
  const h = { Authorization: `Bearer ${tk}` };
  const base = `${apiUrl()}/calendars/primary/events`;
  try {
    if (turno.estado === 'cancelado') {
      if (turno.gcal_event_id) await axios.delete(`${base}/${encodeURIComponent(turno.gcal_event_id)}`, { headers: h, timeout: 10000 }).catch(() => {});
      await pool.execute('UPDATE ag_turnos SET gcal_event_id = NULL WHERE id = ?', [turno.id]);
      return;
    }
    const tz = tenantTimezone();
    const ev = {
      summary: `${turno.servicio || 'Turno'}${turno.cliente ? ` · ${turno.cliente}` : ''}`,
      description: `Turno de la agenda (${turno.estado === 'pendiente_sena' ? 'pendiente de seña' : 'confirmado'}).`,
      start: { dateTime: T.texto(turno.inicio).replace(' ', 'T'), timeZone: tz },
      end: { dateTime: T.texto(turno.fin).replace(' ', 'T'), timeZone: tz },
      extendedProperties: { private: { atx: String(turno.id), atx_tenant: currentTenant().slug } },
    };
    const [[fila]] = await pool.execute('SELECT gcal_event_id FROM ag_turnos WHERE id = ?', [turno.id]);
    if (fila?.gcal_event_id) {
      await axios.patch(`${base}/${encodeURIComponent(fila.gcal_event_id)}`, ev, { headers: h, timeout: 10000 });
    } else {
      const r = await axios.post(base, ev, { headers: h, timeout: 10000 });
      if (r.data?.id) await pool.execute('UPDATE ag_turnos SET gcal_event_id = ? WHERE id = ?', [String(r.data.id).slice(0, 200), turno.id]);
    }
  } catch (e) {
    await integraciones.marcarError('google', turno.profesional_id, e.response?.data?.error?.message || e.message).catch(() => {});
  }
}

const cache = new Map(); // `${slug}:${prof}:${desde}:${hasta}` -> { at, ivs }
/** Intervalos ocupados [a, b) (ms locales) del calendario del profesional, sin los eventos de la agenda. */
async function ocupado(profesionalId, desdeMs, hastaMs) {
  if (!disponible()) return [];
  const k = `${currentTenant()?.slug}:${profesionalId}:${desdeMs}:${hastaMs}`;
  const c = cache.get(k);
  if (c && Date.now() - c.at < 5 * 60000) return c.ivs;
  let tk;
  try { tk = await accessToken(profesionalId); } catch { return []; }
  if (!tk) return [];
  try {
    const r = await axios.get(`${apiUrl()}/calendars/primary/events`, {
      params: { timeMin: aIso(desdeMs), timeMax: aIso(hastaMs), singleEvents: true, maxResults: 250 },
      headers: { Authorization: `Bearer ${tk}` }, timeout: 8000,
    });
    const ivs = [];
    for (const ev of r.data?.items || []) {
      if (ev.status === 'cancelled' || ev.transparency === 'transparent' || ev.extendedProperties?.private?.atx) continue;
      if (ev.start?.dateTime && ev.end?.dateTime) ivs.push([deIso(ev.start.dateTime), deIso(ev.end.dateTime)]);
      else if (ev.start?.date && ev.end?.date) ivs.push([T.aMs(`${ev.start.date} 00:00:00`), T.aMs(`${ev.end.date} 00:00:00`)]);
    }
    cache.set(k, { at: Date.now(), ivs });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return ivs;
  } catch (e) {
    await integraciones.marcarError('google', profesionalId, e.response?.data?.error?.message || e.message).catch(() => {});
    return [];
  }
}

async function desconectar(profesionalId) {
  await pool.execute('UPDATE ag_profesionales SET gcal_calendario = NULL WHERE id = ?', [profesionalId]);
  return integraciones.borrar('google', Number(profesionalId));
}

module.exports = { disponible, urlConexion, completarConexion, sincronizar, ocupado, desconectar, ALCANCE };
