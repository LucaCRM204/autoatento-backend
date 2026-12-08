/**
 * Feriados nacionales de Argentina, calculados por año (sin depender de un servicio externo).
 *   - Inamovibles: 1/1, 24/3, 2/4, 1/5, 25/5, 20/6, 9/7, 8/12, 25/12.
 *   - Carnaval (lunes y martes, 48 y 47 días antes de Pascua) y Viernes Santo.
 *   - Trasladables (Ley 27.399): 17/6, 17/8, 12/10 y 20/11. Si caen martes o miércoles pasan al
 *     lunes anterior; jueves o viernes, al lunes siguiente.
 * Los "días no laborables con fines turísticos" los fija un decreto cada año: el negocio los
 * agrega como cierre (Configuración > Feriados) o marca que abre un feriado puntual.
 */
const { sumarDias, diaSemana } = require('./tiempo');

const pad = (n) => String(n).padStart(2, '0');
const f = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

/** Domingo de Pascua (algoritmo anónimo gregoriano). */
function pascua(y) {
  const a = y % 19; const b = Math.floor(y / 100); const c = y % 100;
  const d = Math.floor(b / 4); const e = b % 4; const g = Math.floor((8 * b + 13) / 25);
  const h = (19 * a + b - d - g + 15) % 30; const i = Math.floor(c / 4); const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7; const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31); const dia = ((h + l - 7 * m + 114) % 31) + 1;
  return f(y, mes, dia);
}

function trasladar(fecha) {
  const dow = diaSemana(fecha);
  if (dow === 2) return sumarDias(fecha, -1);
  if (dow === 3) return sumarDias(fecha, -2);
  if (dow === 4) return sumarDias(fecha, 4);
  if (dow === 5) return sumarDias(fecha, 3);
  return fecha;
}

const cache = new Map();
/** Map 'YYYY-MM-DD' -> nombre del feriado. */
function delAnio(y) {
  if (cache.has(y)) return cache.get(y);
  const p = pascua(y);
  const lista = [
    [f(y, 1, 1), 'Año Nuevo'],
    [sumarDias(p, -48), 'Carnaval'],
    [sumarDias(p, -47), 'Carnaval'],
    [f(y, 3, 24), 'Día de la Memoria'],
    [f(y, 4, 2), 'Día de los Veteranos y Caídos en Malvinas'],
    [sumarDias(p, -2), 'Viernes Santo'],
    [f(y, 5, 1), 'Día del Trabajador'],
    [f(y, 5, 25), 'Revolución de Mayo'],
    [trasladar(f(y, 6, 17)), 'Paso a la Inmortalidad de Güemes'],
    [f(y, 6, 20), 'Día de la Bandera'],
    [f(y, 7, 9), 'Día de la Independencia'],
    [trasladar(f(y, 8, 17)), 'Paso a la Inmortalidad de San Martín'],
    [trasladar(f(y, 10, 12)), 'Día del Respeto a la Diversidad Cultural'],
    [trasladar(f(y, 11, 20)), 'Día de la Soberanía Nacional'],
    [f(y, 12, 8), 'Inmaculada Concepción'],
    [f(y, 12, 25), 'Navidad'],
  ];
  const m = new Map();
  for (const [fecha, nombre] of lista) m.set(fecha, m.has(fecha) ? `${m.get(fecha)} / ${nombre}` : nombre);
  cache.set(y, m);
  return m;
}

/** Nombre del feriado nacional de esa fecha, o null. */
function nacional(fecha) {
  return delAnio(Number(String(fecha).slice(0, 4))).get(String(fecha).slice(0, 10)) || null;
}

/** Lista ordenada [{ fecha, nombre }] del año. */
function lista(y) {
  return [...delAnio(Number(y)).entries()].sort(([a], [b]) => a.localeCompare(b)).map(([fecha, nombre]) => ({ fecha, nombre }));
}

/**
 * ¿El negocio está cerrado ese día por feriado? ajustes = { abre_feriados, cerrados: [], abiertos: [] }:
 * cerrados = días extra que cierra (no laborables, feriados provinciales); abiertos = feriados que trabaja.
 */
function cerrado(fecha, ajustes = {}) {
  const d = String(fecha).slice(0, 10);
  if ((ajustes.cerrados || []).includes(d)) return 'Cerrado';
  if ((ajustes.abiertos || []).includes(d)) return null;
  if (ajustes.abre_feriados) return null;
  return nacional(d);
}

module.exports = { pascua, delAnio, nacional, lista, cerrado, trasladar };
