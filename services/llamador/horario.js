/**
 * Horarios en que el Llamador IA puede llamar (hora de Argentina, UTC-3 todo el año).
 *
 * Rango legal por defecto: lunes a viernes de 9 a 20 y sábados de 9 a 13. Nunca domingos ni
 * feriados nacionales (services/agenda/feriados). La cuenta o la campaña lo pueden achicar, nunca
 * agrandar. Una llamada arranca solo si entra entera (con su duración máxima) antes del cierre.
 *
 * Reintentos: hasta 3 por número y por campaña, cada uno en una franja distinta
 * (mañana 9-13, tarde 13-17, noche 17-20) y con al menos 2 horas entre intentos.
 */
const feriados = require('../agenda/feriados');

const LEGAL = Object.freeze({ semana: { desde: '09:00', hasta: '20:00' }, sabado: { desde: '09:00', hasta: '13:00' } });
const FRANJAS = Object.freeze([
  { key: 'manana', nombre: 'mañana', desde: 9 * 60, hasta: 13 * 60 },
  { key: 'tarde', nombre: 'tarde', desde: 13 * 60, hasta: 17 * 60 },
  { key: 'noche', nombre: 'noche', desde: 17 * 60, hasta: 20 * 60 },
]);
const OFFSET_MS = 3 * 3600 * 1000; // Argentina: UTC-3, sin horario de verano
const MIN_ENTRE_INTENTOS_MS = 2 * 3600 * 1000;

const pad = (n) => String(n).padStart(2, '0');
const aMin = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return Number(m[1]) * 60 + Number(m[2]);
};
const aHhmm = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

/** Fecha, día de la semana (0 = domingo) y minutos desde la medianoche en Argentina. */
function local(date = new Date()) {
  const d = new Date(date.getTime() - OFFSET_MS);
  return { fecha: d.toISOString().slice(0, 10), dia: d.getUTCDay(), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
}
/** Instante UTC de una fecha local ('YYYY-MM-DD') + minutos. */
const instante = (fecha, min) => new Date(Date.parse(`${fecha}T00:00:00Z`) + min * 60000 + OFFSET_MS);
const sumarDia = (fecha, n = 1) => new Date(Date.parse(`${fecha}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/**
 * Valida un horario contra el rango legal. Acepta { semana: {desde, hasta}, sabado: {desde, hasta} | null }.
 * Tira error (status 400) si se sale del rango; sin dato, devuelve el legal.
 */
function validar(h) {
  if (!h) return { semana: { ...LEGAL.semana }, sabado: { ...LEGAL.sabado } };
  const out = {};
  for (const k of ['semana', 'sabado']) {
    const v = h[k];
    if (v === null || v === false) { if (k === 'semana') throw err('Tiene que haber horario de lunes a viernes'); out[k] = null; continue; }
    const rango = v || LEGAL[k];
    const desde = aMin(rango.desde);
    const hasta = aMin(rango.hasta);
    if (desde === null || hasta === null || desde >= hasta) throw err(`Horario inválido (${k === 'semana' ? 'lunes a viernes' : 'sábados'})`);
    if (desde < aMin(LEGAL[k].desde) || hasta > aMin(LEGAL[k].hasta)) {
      throw err(`Fuera del horario permitido: ${k === 'semana' ? 'lunes a viernes de 9 a 20' : 'sábados de 9 a 13'} (Ley 26.951)`);
    }
    out[k] = { desde: aHhmm(desde), hasta: aHhmm(hasta) };
  }
  return out;
}
function err(m) { return Object.assign(new Error(m), { status: 400 }); }

/** Ventana [desde, hasta) en minutos para esa fecha, o null si ese día no se llama (y por qué). */
function ventana(fecha, horario) {
  const h = validar(horario);
  const dia = new Date(`${fecha}T12:00:00Z`).getUTCDay();
  if (dia === 0) return { cerrado: 'domingo' };
  const fer = feriados.nacional(fecha);
  if (fer) return { cerrado: `feriado (${fer})` };
  const r = dia === 6 ? h.sabado : h.semana;
  if (!r) return { cerrado: 'sábado (la campaña no llama los sábados)' };
  return { desde: aMin(r.desde), hasta: aMin(r.hasta) };
}

const franjaDe = (min) => FRANJAS.find((f) => min >= f.desde && min < f.hasta)?.key || null;

/**
 * ¿Se puede arrancar una llamada ahora? La llamada tiene que entrar entera antes del cierre.
 * @returns {{ ok: boolean, motivo?: string, franja?: string }}
 */
function puedeLlamar(date = new Date(), horario = null, maxDuracionSeg = 0) {
  const l = local(date);
  const v = ventana(l.fecha, horario);
  if (v.cerrado) return { ok: false, motivo: `No se llama: ${v.cerrado}` };
  const durMin = Math.ceil((Number(maxDuracionSeg) || 0) / 60);
  if (l.min < v.desde) return { ok: false, motivo: `Todavía no: se llama desde las ${aHhmm(v.desde)}` };
  if (l.min + durMin >= v.hasta) return { ok: false, motivo: `Fuera de horario: se llama hasta las ${aHhmm(v.hasta)}` };
  return { ok: true, franja: franjaDe(l.min) };
}

/**
 * Próximo momento para llamar a un contacto: en una franja que todavía no se usó, dentro del horario,
 * al menos 2 horas después del último intento. null si no hay (en 21 días).
 */
function proximoIntento({ desde = new Date(), ultimo = null, usadas = [], horario = null, maxDuracionSeg = 0 } = {}) {
  let piso = desde.getTime();
  if (ultimo) piso = Math.max(piso, new Date(ultimo).getTime() + MIN_ENTRE_INTENTOS_MS);
  const durMin = Math.ceil((Number(maxDuracionSeg) || 0) / 60);
  const usadasSet = new Set(usadas || []);
  let fecha = local(new Date(piso)).fecha;
  for (let i = 0; i < 21; i++, fecha = sumarDia(fecha)) {
    const v = ventana(fecha, horario);
    if (v.cerrado) continue;
    for (const f of FRANJAS) {
      if (usadasSet.has(f.key)) continue;
      const ini = Math.max(f.desde, v.desde);
      const fin = Math.min(f.hasta, v.hasta) - durMin; // último minuto de arranque
      if (ini >= fin) continue;
      const desdeMs = Math.max(instante(fecha, ini).getTime(), piso);
      if (desdeMs < instante(fecha, fin).getTime()) return new Date(Math.ceil(desdeMs / 60000) * 60000);
    }
  }
  return null;
}

/** Texto para la pantalla: "Lunes a viernes de 9 a 20 y sábados de 9 a 13". */
function texto(horario) {
  const h = validar(horario);
  const r = (x) => `de ${x.desde.replace(/:00$/, '')} a ${x.hasta.replace(/:00$/, '')}`;
  return `Lunes a viernes ${r(h.semana)}${h.sabado ? ` y sábados ${r(h.sabado)}` : ' (sábados no)'}, hora de Argentina. Nunca domingos ni feriados.`;
}

module.exports = { LEGAL, FRANJAS, validar, ventana, puedeLlamar, proximoIntento, franjaDe, local, instante, texto, MIN_ENTRE_INTENTOS_MS };
