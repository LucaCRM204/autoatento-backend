/**
 * Lo que el bot recepcionista (pymeatenta-bot, modo Atiendex) le pide a la agenda.
 *
 * contexto(): antes de responder. Si el mensaje es una respuesta cerrada lo resuelve acá, sin IA
 *   ("1/2/3" a un recordatorio, el número de una de las opciones ofrecidas, "sí" a un lugar de la
 *   lista de espera) y devuelve { manejado, mensajes }. Si no, devuelve el contexto para la IA:
 *   servicios, profesionales, datos del negocio, turnos del cliente y las opciones ofrecidas.
 * accion(): después de la IA, ejecuta lo que decidió (ofrecer horarios, reservar, cancelar,
 *   reprogramar, confirmar, lista de espera) y devuelve los mensajes para el cliente.
 * Las opciones ofrecidas se guardan en la charla (wa_conversations.data.agenda) por 2 horas.
 */
const pool = require('../../db');
const { currentTenant } = require('../../tenancy/context');
const T = require('./tiempo');
const config = require('./config');
const catalogo = require('./catalogo');
const slots = require('./slots');
const clientes = require('./clientes');
const turnos = require('./turnos');
const espera = require('./espera');
const feriados = require('./feriados');
const M = require('./mensajes');

const OFERTA_VIGENCIA = 2 * 60 * T.MIN;
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9ñ\s]/g, ' ').replace(/\s+/g, ' ').trim();
const digitos = (t) => String(t || '').replace(/\D/g, '');

async function estadoCharla(tel) {
  const [[c]] = await pool.execute('SELECT data FROM wa_conversations WHERE phone = ?', [digitos(tel)]);
  let d = c?.data;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch { d = null; } }
  return d?.agenda && typeof d.agenda === 'object' ? d.agenda : {};
}
async function guardarCharla(tel, agenda) {
  const phone = digitos(tel);
  await pool.execute(
    `INSERT INTO wa_conversations (phone, session_id, origen, step, data) VALUES (?, 'pymeatenta', 'bot', 'inicio', JSON_OBJECT('agenda', CAST(? AS JSON)))
     ON DUPLICATE KEY UPDATE data = JSON_SET(COALESCE(data, JSON_OBJECT()), '$.agenda', CAST(? AS JSON))`,
    [phone, JSON.stringify(agenda), JSON.stringify(agenda)]);
}

const nombreNegocio = () => currentTenant()?.branding?.nombre || currentTenant()?.nombre || 'el negocio';

/** Horario de atención en texto, armado con los horarios de los profesionales. */
function horarioTexto(profs) {
  const porDia = new Map();
  for (const p of profs) for (const h of p.horarios) {
    const l = porDia.get(h.dia) || [];
    l.push([T.minutos(h.desde), T.minutos(h.hasta)]);
    porDia.set(h.dia, l);
  }
  const partes = [];
  for (const dia of [1, 2, 3, 4, 5, 6, 0]) {
    const l = porDia.get(dia);
    if (!l) continue;
    const a = Math.min(...l.map((x) => x[0]));
    const b = Math.max(...l.map((x) => x[1]));
    partes.push(`${T.DIAS[dia]} de ${T.hhmm(a)} a ${T.hhmm(b)}`);
  }
  return partes.join(', ');
}

/** Contexto para la IA (o respuesta directa). */
async function contexto({ telefono, texto = '' }) {
  const [reglas, bot, negocio, profs, servs] = await Promise.all([
    config.get('reglas'), config.get('bot'), config.get('negocio'), catalogo.profesionales(), catalogo.servicios(),
  ]);
  const cliente = await clientes.porTelefono(telefono);
  const proximos = cliente ? await turnos.proximosDeCliente(cliente.id) : [];
  const charla = await estadoCharla(telefono);
  const ahora = T.ahoraMs();
  const oferta = charla.oferta && ahora - (charla.oferta.at || 0) < OFERTA_VIGENCIA ? charla.oferta : null;
  const t = norm(texto);
  const tz = undefined;
  const ctxMensaje = { tono: bot.tono, negocio: { ...negocio, nombre: nombreNegocio() }, tz };

  // 1. Respuesta a un recordatorio (si es lo último que le mandamos)
  const conRecordatorio = proximos.find((x) => x.recordatorio_24_at && !x.respuesta_recordatorio && ahora - T.aMs(x.recordatorio_24_at) < 30 * 60 * T.MIN);
  const ofertaMasNueva = oferta && conRecordatorio && oferta.at > T.aMs(conRecordatorio.recordatorio_24_at);
  if (conRecordatorio && !ofertaMasNueva) {
    if (/^(1|confirmo|confirmado|si confirmo|confirmar|si|ok|dale|perfecto|ahi estare|ahi voy)$/.test(t)) {
      await pool.execute("UPDATE ag_turnos SET respuesta_recordatorio = 'confirmo', confirmado_cliente_at = ? WHERE id = ?", [T.deMs(ahora), conRecordatorio.id]);
      return { manejado: true, accion: 'confirmo_recordatorio', mensajes: [M.confirmoRecordatorio(conRecordatorio, ctxMensaje)] };
    }
    if (/^(3|cancelo|cancelar|cancelalo|no puedo ir|no voy a poder ir)$/.test(t)) {
      return cancelarTurno(conRecordatorio, ctxMensaje, reglas, 'cancelo');
    }
    if (/^(2|reprogramo|reprogramar|cambiar|cambiarlo|otro dia|otro horario)$/.test(t)) {
      return ofrecer({ telefono, servicioId: conRecordatorio.servicio_id, profesionalId: conRecordatorio.profesional_id, reprograma: conRecordatorio }, { reglas, bot, ctxMensaje });
    }
  }
  // 2. Eligió una de las opciones ofrecidas
  const m = /^(?:el |la )?(?:opcion |numero |nro )?([1-3])(?: (?:por favor|porfa|gracias))?$/.exec(t);
  if (oferta && m && oferta.opciones[Number(m[1]) - 1]) {
    return reservarOpcion({ telefono, nombre: cliente?.nombre || null, oferta, n: Number(m[1]) }, { reglas, bot, ctxMensaje });
  }
  // 3. Aceptó un lugar de la lista de espera
  const ofertaEspera = cliente ? await espera.ofertaVigente(cliente.id) : null;
  if (ofertaEspera && /^(si|sii|si quiero|lo quiero|dale|quiero|si dale|si por favor|ok|de una)$/.test(t)) {
    const turno = await espera.aceptar(cliente.id);
    if (turno) return { manejado: true, accion: 'acepto_espera', turno_id: turno.id, mensajes: [mensajeReserva(turno, ctxMensaje, reglas)] };
    return { manejado: true, accion: 'espera_ocupada', mensajes: [`Uy, ese lugar ya se ocupó. Si ${bot.tono === 'usted' ? 'quiere' : 'querés'}, ${bot.tono === 'usted' ? 'le' : 'te'} busco otro horario.`] };
  }

  // Bot apagado (Recepcionista > Bot prendido): solo contesta lo automático de arriba
  if (bot.activo === false) return { manejado: true, accion: 'bot_apagado', mensajes: [] };

  // Contexto para la IA
  const hoy = T.hoy();
  const proxFeriados = [];
  const ferCfg = await config.get('feriados');
  for (let i = 0; i < 30 && proxFeriados.length < 4; i++) {
    const f = T.sumarDias(hoy, i);
    const nombre = feriados.cerrado(f, ferCfg);
    if (nombre) proxFeriados.push(`${T.cuando(`${f} 00:00:00`, { conHora: false })} (${nombre})`);
  }
  return {
    manejado: false,
    agenda: {
      negocio: { nombre: nombreNegocio(), ...negocio, horario_texto: negocio.horario_texto || horarioTexto(profs) },
      bot: { nombre: bot.nombre, tono: bot.tono, saludo: bot.saludo || null },
      reglas: { cancelar_hasta_horas: reglas.cancelar_hasta_horas, anticipacion_min_horas: reglas.anticipacion_min_horas, anticipacion_max_dias: reglas.anticipacion_max_dias },
      servicios: servs.filter((s) => s.profesionales.length).map((s) => ({
        id: s.id, nombre: s.nombre, descripcion: s.descripcion || null, duracion_min: s.duracion_min, precio: s.precio, sena: s.sena_monto, indicaciones: s.indicaciones || null,
        profesionales: s.profesionales.map((id) => profs.find((p) => p.id === id)?.nombre).filter(Boolean),
      })),
      profesionales: profs.map((p) => ({ id: p.id, nombre: p.nombre })),
      cliente: cliente ? { nombre: cliente.nombre || null, conocido: true } : { nombre: null, conocido: false },
      turnos: proximos.map((x) => ({ id: x.id, servicio: x.servicio, profesional: x.profesional, cuando: T.cuando(x.inicio), estado: x.estado, sena_link: x.estado === 'pendiente_sena' ? x.sena_link : null })),
      opciones_ofrecidas: oferta ? oferta.opciones.map((o, i) => ({ n: i + 1, cuando: T.cuando(o.inicio), profesional: o.profesional })) : [],
      reprogramando: oferta?.reprograma_turno_id || null,
      lugar_espera_ofrecido: ofertaEspera ? { servicio: ofertaEspera.servicio, cuando: T.cuando(ofertaEspera.inicio), profesional: ofertaEspera.profesional } : null,
      abierto_ahora: await slots.abiertoAhora(),
      feriados_proximos: proxFeriados,
      hoy: T.cuando(`${hoy} 00:00:00`, { conHora: false }),
    },
  };
}

function mensajeReserva(turno, ctxMensaje, reglas) {
  if (turno.estado === 'pendiente_sena') {
    return turno.sena_link ? M.pedirSena(turno, { ...ctxMensaje, minutos: reglas.sena_minutos }) : M.senaSinLink(turno, ctxMensaje);
  }
  return M.confirmado(turno, ctxMensaje);
}

async function cancelarTurno(turno, ctxMensaje, reglas, respuesta = null) {
  try {
    const t = await turnos.cancelar(turno.id, { por: 'cliente', motivo: 'Lo canceló por WhatsApp', respuesta });
    return { manejado: true, accion: 'cancelado', turno_id: t.id, mensajes: [M.cancelado(t, ctxMensaje)] };
  } catch (e) {
    if (e.codigo === 'plazo') return { manejado: true, accion: 'fuera_de_plazo', derivar: { motivo: 'cancelacion_fuera_de_plazo' }, mensajes: [M.fueraDePlazo(turno, { ...ctxMensaje, horas: reglas.cancelar_hasta_horas })] };
    throw e;
  }
}

/** Busca y ofrece 2 o 3 horarios. Guarda la oferta en la charla. */
async function ofrecer({ telefono, servicioId, profesionalId = null, fecha = null, franja = null, reprograma = null, prefijo = null }, { reglas, bot, ctxMensaje }) {
  const serv = await catalogo.servicio(servicioId);
  if (!serv || !serv.activo) return { manejado: true, accion: 'sin_servicio', mensajes: [] };
  if (reprograma && T.aMs(reprograma.inicio) - T.ahoraMs() < reglas.cancelar_hasta_horas * 60 * T.MIN) {
    return { manejado: true, accion: 'fuera_de_plazo', derivar: { motivo: 'cambio_fuera_de_plazo' }, mensajes: [M.fueraDePlazo(reprograma, { ...ctxMensaje, horas: reglas.cancelar_hasta_horas })] };
  }
  const base = { servicioId: serv.id, profesionalId, excluirTurnoId: reprograma?.id || null };
  let lista = await slots.disponibles({ ...base, desde: fecha, dias: fecha ? 7 : 21, franja, limite: 120 });
  let aviso = null;
  if (!lista.length && (fecha || franja)) {
    lista = await slots.disponibles({ ...base, dias: 21, limite: 120 });
    if (lista.length) aviso = `Para ${fecha ? T.cuando(`${fecha} 00:00:00`, { conHora: false }) : 'ese horario'} no me quedan lugares.`;
  }
  if (!lista.length && profesionalId) {
    const prof = (await catalogo.profesionales()).find((p) => p.id === Number(profesionalId));
    return { manejado: true, accion: 'sin_horarios', mensajes: [`${prof ? `${prof.nombre} no tiene` : 'No hay'} horarios libres en las próximas semanas. ¿${bot.tono === 'usted' ? 'Le' : 'Te'} busco con otra persona del equipo o ${bot.tono === 'usted' ? 'lo anoto' : 'te anoto'} en la lista de espera?`] };
  }
  if (!lista.length) {
    await guardarCharla(telefono, { ...(await estadoCharla(telefono)), oferta: null, espera_servicio_id: serv.id });
    return { manejado: true, accion: 'sin_horarios', mensajes: [M.sinHorarios({ tono: bot.tono, servicio: serv.nombre })] };
  }
  const opciones = slots.elegirOpciones(lista, 3);
  const varios = new Set(opciones.map((o) => o.profesional_id)).size > 1 || !profesionalId;
  await guardarCharla(telefono, {
    ...(await estadoCharla(telefono)),
    oferta: { at: T.ahoraMs(), servicio_id: serv.id, opciones, reprograma_turno_id: reprograma?.id || null },
  });
  const texto = M.opciones(opciones, { tono: bot.tono, servicio: serv.nombre, conProfesional: varios });
  return { manejado: true, accion: 'ofrecer', opciones, mensajes: [[prefijo, aviso, texto].filter(Boolean).join('\n')] };
}

async function reservarOpcion({ telefono, nombre, oferta, n }, { reglas, bot, ctxMensaje }) {
  const o = oferta.opciones[n - 1];
  try {
    let turno;
    if (oferta.reprograma_turno_id) {
      turno = await turnos.mover(oferta.reprograma_turno_id, { inicio: o.inicio, profesional_id: o.profesional_id }, { origen: 'bot' });
    } else {
      const c = await clientes.asegurar({ telefono, nombre });
      turno = await turnos.crear({ cliente_id: c.id, servicio_id: oferta.servicio_id, profesional_id: o.profesional_id, inicio: o.inicio }, { origen: 'bot' });
    }
    await guardarCharla(telefono, { ...(await estadoCharla(telefono)), oferta: null });
    return { manejado: true, accion: oferta.reprograma_turno_id ? 'reprogramado' : 'reservado', turno_id: turno.id, mensajes: [mensajeReserva(turno, ctxMensaje, reglas)] };
  } catch (e) {
    if (e.status !== 409) throw e;
    if (e.codigo === 'plazo') return { manejado: true, accion: 'fuera_de_plazo', derivar: { motivo: 'cambio_fuera_de_plazo' }, mensajes: [M.fueraDePlazo({}, { ...ctxMensaje, horas: reglas.cancelar_hasta_horas })] };
    const reprograma = oferta.reprograma_turno_id ? await turnos.obtener(oferta.reprograma_turno_id) : null;
    return ofrecer({ telefono, servicioId: oferta.servicio_id, reprograma, prefijo: M.ocupado({ tono: bot.tono }) }, { reglas, bot, ctxMensaje });
  }
}

/**
 * Ejecuta la acción que decidió la IA. datos: { accion, servicio_id, profesional_id, fecha, franja, opcion, turno_id, nombre }
 * Devuelve { mensajes, derivar?, accion }.
 */
async function accion({ telefono, nombre_wa = null, datos = {} }) {
  const [reglas, bot, negocio] = await Promise.all([config.get('reglas'), config.get('bot'), config.get('negocio')]);
  const ctxMensaje = { tono: bot.tono, negocio: { ...negocio, nombre: nombreNegocio() } };
  const d = datos || {};
  let cliente = await clientes.porTelefono(telefono);
  if (d.nombre && String(d.nombre).trim().length >= 2) cliente = await clientes.asegurar({ telefono, nombre: String(d.nombre).trim() });
  const proximos = cliente ? await turnos.proximosDeCliente(cliente.id) : [];
  const turnoDe = (id) => proximos.find((x) => x.id === Number(id)) || (proximos.length === 1 ? proximos[0] : null);
  const fecha = T.FECHA_RE.test(d.fecha || '') ? d.fecha : null;
  const franja = slots.FRANJAS[d.franja] ? d.franja : null;
  const ctx = { reglas, bot, ctxMensaje };

  switch (d.accion) {
    case 'ofrecer': {
      if (!d.servicio_id) return { accion: 'falta_servicio', mensajes: [] };
      return ofrecer({ telefono, servicioId: d.servicio_id, profesionalId: d.profesional_id || null, fecha, franja }, ctx);
    }
    case 'reservar': {
      const charla = await estadoCharla(telefono);
      const oferta = charla.oferta && T.ahoraMs() - (charla.oferta.at || 0) < OFERTA_VIGENCIA ? charla.oferta : null;
      const n = Number(d.opcion);
      if (!oferta || !oferta.opciones[n - 1]) {
        if (d.servicio_id) return ofrecer({ telefono, servicioId: d.servicio_id, profesionalId: d.profesional_id || null, fecha, franja }, ctx);
        return { accion: 'sin_oferta', mensajes: [] };
      }
      return reservarOpcion({ telefono, nombre: cliente?.nombre || d.nombre || nombre_wa, oferta, n }, ctx);
    }
    case 'cancelar': {
      const t = turnoDe(d.turno_id);
      if (!t) return { accion: 'sin_turno', mensajes: proximos.length ? [] : [`No ${bot.tono === 'usted' ? 'encuentro turnos a su nombre' : 'encuentro turnos tuyos'} para cancelar.`] };
      return cancelarTurno(t, ctxMensaje, reglas);
    }
    case 'reprogramar': {
      const t = turnoDe(d.turno_id);
      if (!t) return { accion: 'sin_turno', mensajes: proximos.length ? [] : [`No ${bot.tono === 'usted' ? 'encuentro turnos a su nombre' : 'encuentro turnos tuyos'} para cambiar.`] };
      return ofrecer({ telefono, servicioId: t.servicio_id, profesionalId: d.profesional_id || t.profesional_id, fecha, franja, reprograma: t }, ctx);
    }
    case 'confirmar': {
      const t = turnoDe(d.turno_id);
      if (!t) return { accion: 'sin_turno', mensajes: [] };
      await pool.execute("UPDATE ag_turnos SET respuesta_recordatorio = IF(recordatorio_24_at IS NULL, respuesta_recordatorio, 'confirmo'), confirmado_cliente_at = ? WHERE id = ?", [T.deMs(T.ahoraMs()), t.id]);
      return { accion: 'confirmado', mensajes: [] };
    }
    case 'espera': {
      const charla = await estadoCharla(telefono);
      const servicioId = d.servicio_id || charla.espera_servicio_id;
      const serv = servicioId ? await catalogo.servicio(servicioId) : null;
      if (!serv) return { accion: 'falta_servicio', mensajes: [] };
      const c = await clientes.asegurar({ telefono, nombre: cliente?.nombre || d.nombre || nombre_wa });
      await espera.anotar({ clienteId: c.id, servicioId: serv.id, profesionalId: d.profesional_id || null, desde: fecha, hasta: fecha ? T.sumarDias(fecha, 6) : null });
      return { accion: 'espera', mensajes: [M.anotadoEspera({ tono: bot.tono, servicio: serv.nombre })] };
    }
    case 'aceptar_espera': {
      if (!cliente) return { accion: 'sin_oferta', mensajes: [] };
      const t = await espera.aceptar(cliente.id);
      return t ? { accion: 'acepto_espera', mensajes: [mensajeReserva(t, ctxMensaje, reglas)] } : { accion: 'espera_ocupada', mensajes: ['Uy, ese lugar ya se ocupó.'] };
    }
    default:
      return { accion: 'ninguna', mensajes: [] };
  }
}

module.exports = { contexto, accion, horarioTexto, estadoCharla, guardarCharla, norm };
