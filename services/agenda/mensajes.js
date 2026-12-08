/**
 * Textos que la agenda le manda al cliente por WhatsApp. Respetan el tono elegido (vos / usted).
 * Cortos, sin datos sensibles: solo el turno.
 */
const T = require('./tiempo');

const plata = (n) => (n === null || n === undefined ? null : `$${Number(n).toLocaleString('es-AR', { maximumFractionDigits: 2 })}`);
const v = (tono, vos, usted) => (tono === 'usted' ? usted : vos);
const saludo = (nombre) => (nombre ? `Hola ${String(nombre).split(' ')[0]}! ` : 'Hola! ');

function detalle(t, tz) {
  return `${t.servicio || 'Turno'} ${T.cuandoRelativo(t.inicio, tz)}${t.profesional ? ` con ${t.profesional}` : ''}`;
}

function confirmado(t, { tono, negocio, tz }) {
  const partes = [`Listo, ${v(tono, 'te reservé', 'le reservé')}: ${detalle(t, tz)}.`];
  if (negocio?.direccion) partes.push(`📍 ${negocio.direccion}`);
  if (t.indicaciones) partes.push(`Importante: ${t.indicaciones}`);
  partes.push(v(tono, 'Si necesitás cambiarlo, escribime por acá.', 'Si necesita cambiarlo, escríbame por acá.'));
  return partes.join('\n');
}

function pedirSena(t, { tono, tz, minutos }) {
  return [
    `${v(tono, 'Te guardo', 'Le guardo')} ${detalle(t, tz)}. Para confirmarlo hace falta una seña de ${plata(t.sena_monto)}.`,
    `${v(tono, 'Pagala desde este link', 'Puede pagarla desde este link')} (vale ${minutos} minutos): ${t.sena_link}`,
    v(tono, 'Apenas se acredite te confirmo el turno.', 'Apenas se acredite le confirmo el turno.'),
  ].join('\n');
}

const senaSinLink = (t, { tono, tz }) => `${v(tono, 'Te reservé', 'Le reservé')} ${detalle(t, tz)}. Este servicio pide seña: en un rato ${v(tono, 'te escribimos', 'le escribimos')} con los datos para pagarla.`;

const senaAcreditada = (t, { tono, tz }) => `¡Recibimos la seña! ${v(tono, 'Tu turno', 'Su turno')} quedó confirmado: ${detalle(t, tz)}.`;

const senaVencida = (t, { tono, tz }) => `${saludo(t.cliente)}No se acreditó la seña a tiempo, así que liberamos el turno de ${detalle(t, tz)}. Si ${v(tono, 'querés', 'quiere')} otro horario, ${v(tono, 'escribime', 'escríbame')} y lo vemos.`;

function recordatorio24(t, { tono, negocio, tz }) {
  return [
    `${saludo(t.cliente)}${v(tono, 'Te recuerdo tu turno', 'Le recuerdo su turno')} de ${detalle(t, tz)}${negocio?.nombre ? ` en ${negocio.nombre}` : ''}.`,
    t.indicaciones ? `Importante: ${t.indicaciones}` : null,
    `${v(tono, 'Respondé', 'Responda')} con un número:\n1 - Confirmo\n2 - Reprogramo\n3 - Cancelo`,
  ].filter(Boolean).join('\n');
}

const recordatorio2 = (t, { tono, negocio, tz }) => `${saludo(t.cliente)}${v(tono, 'Te esperamos', 'Lo esperamos')} ${T.cuandoRelativo(t.inicio, tz)}${t.profesional ? ` con ${t.profesional}` : ''}${negocio?.direccion ? ` en ${negocio.direccion}` : ''}.`;

const confirmoRecordatorio = (t, { tono }) => v(tono, `¡Gracias! Te esperamos 🙌`, '¡Gracias! Lo esperamos.') + (t.indicaciones ? `\nRecordá: ${t.indicaciones}` : '');

const cancelado = (t, { tono, tz }) => `Listo, cancelé ${v(tono, 'tu', 'su')} turno de ${detalle(t, tz)}. Si ${v(tono, 'querés', 'quiere')} sacar otro, ${v(tono, 'escribime', 'escríbame')} cuando ${v(tono, 'quieras', 'quiera')}.`;

const fueraDePlazo = (t, { tono, horas }) => `Los turnos se pueden cancelar o cambiar hasta ${horas} horas antes, y ya estamos dentro de ese plazo. ${v(tono, 'Te paso', 'Le paso')} con una persona del equipo para verlo.`;

function ofertaEspera(t, { tono, tz, minutos }) {
  return `${saludo(t.cliente)}Se liberó un lugar para ${detalle(t, tz)}. ¿Lo ${v(tono, 'querés', 'quiere')}? ${v(tono, 'Respondé', 'Responda')} SÍ y es ${v(tono, 'tuyo', 'suyo')} (lo guardo ${minutos} minutos).`;
}

function volver(c, { tono, negocio, servicio, dias }) {
  const semanas = Math.round(dias / 7);
  const tiempo = dias >= 56 ? `${Math.round(dias / 30)} meses` : semanas >= 2 ? `${semanas} semanas` : `${dias} días`;
  return `${saludo(c.nombre)}Ya pasaron ${tiempo} de ${v(tono, 'tu', 'su')} último ${servicio.toLowerCase()}${negocio?.nombre ? ` en ${negocio.nombre}` : ''}. ¿${v(tono, 'Querés que te reserve', 'Quiere que le reserve')} un turno? ${v(tono, 'Escribime', 'Escríbame')} y ${v(tono, 'te paso', 'le paso')} horarios.\n(Si no ${v(tono, 'querés', 'quiere')} que ${v(tono, 'te escribamos', 'le escribamos')} más, ${v(tono, 'respondé', 'responda')} BAJA.)`;
}

/** "1) martes 10/12 a las 15:00 con Juan" — las opciones que se ofrecen. */
function opciones(lista, { tono, servicio, conProfesional = true }) {
  const lineas = lista.map((o, i) => `${i + 1}) ${T.cuando(o.inicio)}${conProfesional && o.profesional ? ` con ${o.profesional}` : ''}`);
  return `Para ${servicio} tengo estos horarios:\n${lineas.join('\n')}\n¿Cuál ${v(tono, 'te', 'le')} queda mejor? ${v(tono, 'Respondé', 'Responda')} con el número.`;
}

const sinHorarios = ({ tono, servicio }) => `Para ${servicio} no tengo horarios libres en los próximos días. ¿${v(tono, 'Querés', 'Quiere')} que ${v(tono, 'te anote', 'lo anote')} en la lista de espera? Si se libera un lugar ${v(tono, 'te aviso', 'le aviso')} enseguida.`;

const ocupado = ({ tono }) => `Uy, ese horario se acaba de ocupar. ${v(tono, 'Te paso', 'Le paso')} otros:`;

const anotadoEspera = ({ tono, servicio }) => `Listo, ${v(tono, 'te anoté', 'lo anoté')} en la lista de espera para ${servicio}. Si se libera un lugar, ${v(tono, 'te aviso', 'le aviso')} por acá.`;

module.exports = {
  plata, detalle, confirmado, pedirSena, senaSinLink, senaAcreditada, senaVencida, recordatorio24, recordatorio2, confirmoRecordatorio,
  cancelado, fueraDePlazo, ofertaEspera, volver, opciones, sinHorarios, ocupado, anotadoEspera,
};
