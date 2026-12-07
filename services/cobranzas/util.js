/**
 * Helpers de cobranzas: todo en pesos con 2 decimales y fechas de negocio en
 * hora de Argentina (UTC-3, sin horario de verano). Las fechas se manejan como
 * texto 'YYYY-MM-DD' para no depender de la zona horaria del proceso.
 */
const { nowInTz } = require('../../tenancy/time');

const TZ = 'America/Argentina/Buenos_Aires';

/** Redondeo a centavos (evita 0.1 + 0.2). */
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** "$ 120.000,37" */
const plata = (n) => `$ ${r2(n).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Hoy en Argentina, 'YYYY-MM-DD'. */
const hoyAR = (d = new Date()) => nowInTz(TZ, d).date;
const mesAR = (d = new Date()) => nowInTz(TZ, d).monthKey;

const aUTC = (f) => { const [y, m, d] = String(f).slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d); };
const deUTC = (ms) => new Date(ms).toISOString().slice(0, 10);

/** 'YYYY-MM-DD' + n días corridos. */
const sumarDias = (f, n) => deUTC(aUTC(f) + Number(n) * 86400000);

/** Días de a hasta b (b - a). */
const diasEntre = (a, b) => Math.round((aUTC(b) - aUTC(a)) / 86400000);

/** Fecha de una DATE de MySQL (Date o string) como 'YYYY-MM-DD'. */
const fecha = (v) => {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10); // el pool usa timezone 'Z': DATE llega a las 00:00 UTC
  return String(v).slice(0, 10);
};

/** Mes anterior a 'YYYY-MM'. */
const mesAnterior = (mes) => { const [y, m] = mes.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };

/** Último día de 'YYYY-MM'. */
const finDeMes = (mes) => { const [y, m] = mes.split('-').map(Number); return deUTC(Date.UTC(y, m, 0)); };

/** Día de cobro para un mes: el del alta, o el último día si el mes es más corto. */
const fechaCobroDelMes = (mes, dia) => { const ultimo = Number(finDeMes(mes).slice(8)); return `${mes}-${String(Math.min(dia, ultimo)).padStart(2, '0')}`; };

const parseJSON = (v, def = null) => {
  if (v === null || v === undefined) return def;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return def; }
};

const flag = (nombre) => process.env[nombre] === '1' || process.env[nombre] === 'true';

module.exports = { TZ, r2, plata, hoyAR, mesAR, sumarDias, diasEntre, fecha, mesAnterior, finDeMes, fechaCobroDelMes, parseJSON, flag };
