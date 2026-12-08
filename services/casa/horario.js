/**
 * Horario de atención ({ dias: [0..6] (0 = domingo), desde: 'HH:MM', hasta: 'HH:MM' }), la misma
 * cuenta que hace pymeatenta-bot (src/horario.js). Sin horario cargado: siempre abierto.
 */
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

function horaLocal(fecha, zona) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: zona, hourCycle: 'h23', weekday: 'short', hour: '2-digit', minute: '2-digit',
  }).formatToParts(fecha).map((x) => [x.type, x.value]));
  const dia = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { dia, minutos: Number(p.hour) * 60 + Number(p.minute) };
}

const aMin = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };
const legible = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return m ? `${h}:${String(m).padStart(2, '0')}` : `${h}`; };

/** { abierto, proximo } — proximo: "hoy a partir de las 9", "mañana a partir de las 9", "el lunes a partir de las 9". */
function estadoHorario(horario, zona = 'America/Argentina/Buenos_Aires', ahora = new Date()) {
  if (!horario || !Array.isArray(horario.dias) || !horario.dias.length) return { abierto: true, proximo: null };
  let tz = zona;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { tz = 'America/Argentina/Buenos_Aires'; }
  const { dia, minutos } = horaLocal(ahora, tz);
  const desde = aMin(horario.desde);
  const hasta = aMin(horario.hasta);
  if (horario.dias.includes(dia) && minutos >= desde && minutos < hasta) return { abierto: true, proximo: null };
  const desdeTxt = `a partir de las ${legible(horario.desde)}`;
  if (horario.dias.includes(dia) && minutos < desde) return { abierto: false, proximo: `hoy ${desdeTxt}` };
  for (let i = 1; i <= 7; i++) {
    const d = (dia + i) % 7;
    if (horario.dias.includes(d)) return { abierto: false, proximo: i === 1 ? `mañana ${desdeTxt}` : `el ${DIAS[d]} ${desdeTxt}` };
  }
  return { abierto: false, proximo: null };
}

module.exports = { estadoHorario, horaLocal };
