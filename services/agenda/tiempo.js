/**
 * Fechas de la agenda: todo en hora LOCAL del negocio, como texto 'YYYY-MM-DD HH:MM:SS'
 * (así se guarda en ag_turnos). Para hacer cuentas se pasa a "ms" tratando esa hora local
 * como si fuera UTC: no hay corrimientos de zona horaria (Argentina no tiene horario de verano).
 */
const { nowInTz, tenantTimezone } = require('../../tenancy/time');

const MIN = 60000;
const DIA = 1440 * MIN;
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const DIAS_CORTOS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;
const FECHA_HORA_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;

/** Date de mysql2 (timezone 'Z') o texto -> 'YYYY-MM-DD HH:MM:SS' (o null). */
function texto(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 19).replace('T', ' ');
  const m = FECHA_HORA_RE.exec(String(v).trim());
  if (!m) return null;
  return `${m[1]} ${m[2]}:${m[3]}:${m[4] || '00'}`;
}
/** Fecha (Date o texto) -> 'YYYY-MM-DD'. */
function soloFecha(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v || '').slice(0, 10);
  return FECHA_RE.test(s) ? s : null;
}
const aMs = (v) => { const t = texto(v); return t ? Date.parse(`${t.replace(' ', 'T')}Z`) : NaN; };
const deMs = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const fechaDe = (ms) => deMs(ms).slice(0, 10);
const horaDe = (v) => texto(v)?.slice(11, 16) || '';
/** 'HH:MM[:SS]' -> minutos desde las 0 h. */
const minutos = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + (m || 0); };
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const diaSemana = (fecha) => new Date(`${fecha}T00:00:00Z`).getUTCDay();
const sumarDias = (fecha, n) => fechaDe(Date.parse(`${fecha}T00:00:00Z`) + n * DIA);

/** Hora local del negocio, en ms "locales". */
function ahoraMs(tz = tenantTimezone(), date = new Date()) {
  const n = nowInTz(tz, date);
  return Date.parse(`${n.date}T${n.time}:00Z`) + date.getUTCSeconds() * 1000;
}
const hoy = (tz) => fechaDe(ahoraMs(tz));

/** "martes 10/12 a las 15:30" */
function cuando(v, { conHora = true } = {}) {
  const t = texto(v);
  if (!t) return '';
  const f = t.slice(0, 10);
  const [, m, d] = f.split('-');
  return `${DIAS[diaSemana(f)]} ${Number(d)}/${Number(m)}${conHora ? ` a las ${t.slice(11, 16)}` : ''}`;
}
/** "hoy", "mañana" o "el martes 10/12", con la hora. */
function cuandoRelativo(v, tz) {
  const t = texto(v);
  if (!t) return '';
  const h = hoy(tz);
  const f = t.slice(0, 10);
  const hora = t.slice(11, 16);
  if (f === h) return `hoy a las ${hora}`;
  if (f === sumarDias(h, 1)) return `mañana ${cuando(t, { conHora: false })} a las ${hora}`;
  return `el ${cuando(t)}`;
}

module.exports = {
  MIN, DIA, DIAS, DIAS_CORTOS, MESES, FECHA_RE, texto, soloFecha, aMs, deMs, fechaDe, horaDe, minutos, hhmm, diaSemana, sumarDias,
  ahoraMs, hoy, cuando, cuandoRelativo,
};
