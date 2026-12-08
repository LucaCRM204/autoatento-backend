/**
 * Turnos: alta (bot, a mano o desde la lista de espera), mover, cancelar, estados y seña.
 * Estados: pendiente_sena -> confirmado -> asistio | no_vino;  cualquiera -> cancelado.
 * El alta y el cambio de horario se serializan por profesional (SELECT ... FOR UPDATE de su
 * fila): dos reservas al mismo tiempo nunca se pisan.
 */
const pool = require('../../db');
const T = require('./tiempo');
const config = require('./config');
const catalogo = require('./catalogo');
const slots = require('./slots');
const clientes = require('./clientes');

const fail = (msg, status = 400, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
const ESTADOS = ['pendiente_sena', 'confirmado', 'asistio', 'no_vino', 'cancelado'];
const ACTIVOS = ['pendiente_sena', 'confirmado'];

const SELECT = `SELECT t.*, c.nombre AS cliente, c.telefono AS cliente_telefono, c.es_prueba AS cliente_prueba,
       s.nombre AS servicio, s.indicaciones, s.duracion_min, p.nombre AS profesional, p.color AS profesional_color
  FROM ag_turnos t LEFT JOIN ag_clientes c ON c.id = t.cliente_id LEFT JOIN ag_servicios s ON s.id = t.servicio_id
  LEFT JOIN ag_profesionales p ON p.id = t.profesional_id`;

function vista(t) {
  if (!t) return null;
  const n = (x) => (x === null || x === undefined ? null : Number(x));
  return {
    id: t.id, cliente_id: t.cliente_id, cliente: t.cliente, cliente_telefono: t.cliente_telefono, servicio_id: t.servicio_id, servicio: t.servicio,
    indicaciones: t.indicaciones, profesional_id: t.profesional_id, profesional: t.profesional, profesional_color: t.profesional_color,
    inicio: T.texto(t.inicio), fin: T.texto(t.fin), buffer_min: t.buffer_min, estado: t.estado, origen: t.origen, sobreturno: !!t.sobreturno,
    fuera_horario: !!t.fuera_horario, precio: n(t.precio), sena_monto: n(t.sena_monto), sena_vence: T.texto(t.sena_vence), sena_link: t.sena_link,
    sena_pagada_at: T.texto(t.sena_pagada_at), recordatorio_24_at: T.texto(t.recordatorio_24_at), recordatorio_2_at: T.texto(t.recordatorio_2_at),
    respuesta_recordatorio: t.respuesta_recordatorio, cancelado_por: t.cancelado_por, motivo_cancelacion: t.motivo_cancelacion, notas: t.notas,
    es_prueba: !!t.cliente_prueba, created_at: t.created_at,
  };
}

async function obtener(id, conn = pool) {
  const [[t]] = await conn.execute(`${SELECT} WHERE t.id = ?`, [id]);
  return vista(t);
}

async function listar({ desde, hasta, profesionalId = null, estados = null } = {}, conn = pool) {
  const where = ['t.inicio < ?', 't.fin > ?'];
  const vals = [T.texto(hasta) || `${hasta} 00:00:00`, T.texto(desde) || `${desde} 00:00:00`];
  if (profesionalId) { where.push('t.profesional_id = ?'); vals.push(Number(profesionalId)); }
  const est = (estados || []).filter((e) => ESTADOS.includes(e));
  if (est.length) where.push(`t.estado IN (${est.map(() => '?').join(',')})`), vals.push(...est);
  const [rows] = await conn.execute(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY t.inicio, t.profesional_id LIMIT 2000`, vals);
  return rows.map(vista);
}

/** Turnos que vienen (pendientes o confirmados) de un cliente. */
async function proximosDeCliente(clienteId, conn = pool) {
  const [rows] = await conn.execute(`${SELECT} WHERE t.cliente_id = ? AND t.estado IN ('pendiente_sena','confirmado') AND t.inicio >= ? ORDER BY t.inicio LIMIT 10`,
    [clienteId, T.deMs(T.ahoraMs() - 60 * T.MIN)]);
  return rows.map(vista);
}

async function enTransaccion(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const r = await fn(conn);
    await conn.commit();
    return r;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

/**
 * Alta. d: { cliente_id? | cliente: { nombre, telefono }, servicio_id, profesional_id, inicio, sobreturno?, notas?, pedir_sena? }
 * origen: 'bot' | 'manual' | 'espera'. El bot y la lista de espera respetan horario, anticipación y
 * nunca pisan otro turno; a mano se puede cargar fuera de horario y, si el negocio lo permite, sobreturnos.
 */
async function crear(d, { origen = 'manual', por = null } = {}) {
  const inicio = T.texto(d.inicio);
  if (!inicio) throw fail('Falta la fecha y hora del turno');
  const serv = await catalogo.servicio(d.servicio_id);
  if (!serv || !serv.activo) throw fail('Elegí un servicio activo');
  const profesionalId = Number(d.profesional_id);
  if (!serv.profesionales.includes(profesionalId)) throw fail('Ese profesional no hace este servicio');
  const reglas = await config.get('reglas');
  const sobreturno = origen === 'manual' && !!d.sobreturno;
  if (sobreturno && !reglas.sobreturnos) throw fail('El negocio no acepta sobreturnos (Configuración > Reglas)');
  if (origen !== 'manual') {
    const ahora = T.ahoraMs();
    const ms = T.aMs(inicio);
    if (ms < ahora + reglas.anticipacion_min_horas * 60 * T.MIN) throw fail(`Los turnos se sacan con al menos ${reglas.anticipacion_min_horas} h de anticipación`, 409, { codigo: 'anticipacion' });
    if (ms > ahora + reglas.anticipacion_max_dias * T.DIA) throw fail(`Se reserva hasta ${reglas.anticipacion_max_dias} días para adelante`, 409, { codigo: 'anticipacion' });
    if (!(await slots.dentroDeHorario({ profesionalId, inicio, duracionMin: serv.duracion_min }))) throw fail('Ese horario está fuera de la agenda', 409, { codigo: 'fuera_de_agenda' });
  } else if (T.aMs(inicio) < T.ahoraMs() - 7 * T.DIA) {
    throw fail('No se cargan turnos de hace más de una semana');
  }
  const cliente = d.cliente_id ? { id: Number(d.cliente_id) } : await clientes.asegurar(d.cliente || {});
  const fueraHorario = origen === 'bot' ? !(await slots.abiertoAhora()) : false;
  // Seña: la pide el servicio y el negocio conectó Mercado Pago (a mano, solo si el equipo la pide)
  const sena = require('./sena');
  const pideSena = !!serv.sena_monto && (origen !== 'manual' || !!d.pedir_sena) && await sena.conectado();
  const fin = T.deMs(T.aMs(inicio) + serv.duracion_min * T.MIN);

  const id = await enTransaccion(async (conn) => {
    const [[p]] = await conn.execute('SELECT id, activo FROM ag_profesionales WHERE id = ? FOR UPDATE', [profesionalId]);
    if (!p || !p.activo) throw fail('Profesional inexistente o inactivo');
    if (!sobreturno) {
      const choque = await slots.conflicto({ profesionalId, inicio, duracionMin: serv.duracion_min, bufferMin: serv.buffer_min }, conn);
      if (choque) throw fail(choque, 409, { codigo: 'ocupado' });
    }
    const [r] = await conn.execute(
      `INSERT INTO ag_turnos (cliente_id, servicio_id, profesional_id, inicio, fin, buffer_min, estado, origen, sobreturno, fuera_horario,
                              precio, sena_monto, sena_vence, notas, creado_por)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [cliente.id, serv.id, profesionalId, inicio, fin, serv.buffer_min || 0, pideSena ? 'pendiente_sena' : 'confirmado', origen, sobreturno ? 1 : 0,
        fueraHorario ? 1 : 0, serv.precio, pideSena ? serv.sena_monto : null,
        pideSena ? T.deMs(T.ahoraMs() + reglas.sena_minutos * T.MIN) : null, d.notas ? String(d.notas).trim().slice(0, 500) : null, por]);
    return r.insertId;
  });
  let turno = await obtener(id);
  if (pideSena) {
    const link = await sena.crearLink(turno).catch((e) => { console.error('[agenda] link de seña:', e.message); return null; });
    if (link) { await pool.execute('UPDATE ag_turnos SET sena_link = ? WHERE id = ?', [link, id]); turno = { ...turno, sena_link: link }; }
  }
  require('./gcal').sincronizar(turno).catch(() => {});
  return turno;
}

/** Cambia el horario o el profesional. Si el cliente lo pide (origen 'bot') respeta el plazo de cambios. */
async function mover(id, d, { origen = 'manual' } = {}) {
  const actual = await obtener(id);
  if (!actual) throw fail('Turno inexistente', 404);
  if (!ACTIVOS.includes(actual.estado)) throw fail('Solo se mueven turnos pendientes o confirmados');
  const inicio = T.texto(d.inicio) || actual.inicio;
  const profesionalId = Number(d.profesional_id || actual.profesional_id);
  const serv = await catalogo.servicio(actual.servicio_id);
  if (!serv) throw fail('El servicio del turno ya no existe');
  if (!serv.profesionales.includes(profesionalId)) throw fail('Ese profesional no hace este servicio');
  const reglas = await config.get('reglas');
  if (origen !== 'manual') {
    if (T.aMs(actual.inicio) - T.ahoraMs() < reglas.cancelar_hasta_horas * 60 * T.MIN) throw fail('Fuera del plazo para cambiar el turno', 409, { codigo: 'plazo' });
    if (T.aMs(inicio) < T.ahoraMs() + reglas.anticipacion_min_horas * 60 * T.MIN) throw fail('Muy sobre la hora', 409, { codigo: 'anticipacion' });
    if (!(await slots.dentroDeHorario({ profesionalId, inicio, duracionMin: serv.duracion_min }))) throw fail('Ese horario está fuera de la agenda', 409, { codigo: 'fuera_de_agenda' });
  }
  const sobreturno = origen === 'manual' && !!d.sobreturno && reglas.sobreturnos;
  const fin = T.deMs(T.aMs(inicio) + serv.duracion_min * T.MIN);
  await enTransaccion(async (conn) => {
    await conn.execute('SELECT id FROM ag_profesionales WHERE id = ? FOR UPDATE', [profesionalId]);
    if (!sobreturno) {
      const choque = await slots.conflicto({ profesionalId, inicio, duracionMin: serv.duracion_min, bufferMin: serv.buffer_min, excluirTurnoId: id }, conn);
      if (choque) throw fail(choque, 409, { codigo: 'ocupado' });
    }
    await conn.execute(
      `UPDATE ag_turnos SET inicio = ?, fin = ?, profesional_id = ?, buffer_min = ?, sobreturno = ?, recordatorio_24_at = NULL, recordatorio_2_at = NULL,
              respuesta_recordatorio = IF(? = 'bot', 'reprogramo', respuesta_recordatorio) WHERE id = ?`,
      [inicio, fin, profesionalId, serv.buffer_min || 0, sobreturno ? 1 : 0, origen, id]);
  });
  const turno = await obtener(id);
  require('./gcal').sincronizar(turno).catch(() => {});
  if (actual.inicio !== turno.inicio || actual.profesional_id !== turno.profesional_id) {
    await require('./espera').liberado(actual).catch((e) => console.error('[agenda] lista de espera:', e.message));
  }
  return turno;
}

/** Cancela. por: 'cliente' | 'negocio' | 'sistema'. El lugar va a la lista de espera. */
async function cancelar(id, { por = 'negocio', motivo = null, respuesta = null } = {}) {
  const actual = await obtener(id);
  if (!actual) throw fail('Turno inexistente', 404);
  if (actual.estado === 'cancelado') return actual;
  if (!ACTIVOS.includes(actual.estado)) throw fail('Ese turno ya pasó: marcalo como "asistió" o "no vino"');
  if (por === 'cliente') {
    const reglas = await config.get('reglas');
    if (T.aMs(actual.inicio) - T.ahoraMs() < reglas.cancelar_hasta_horas * 60 * T.MIN) throw fail('Fuera del plazo para cancelar', 409, { codigo: 'plazo' });
  }
  await pool.execute(
    `UPDATE ag_turnos SET estado = 'cancelado', cancelado_at = ?, cancelado_por = ?, motivo_cancelacion = ?,
            respuesta_recordatorio = COALESCE(?, respuesta_recordatorio) WHERE id = ?`,
    [T.deMs(T.ahoraMs()), por, motivo ? String(motivo).slice(0, 150) : null, respuesta, id]);
  const turno = await obtener(id);
  require('./gcal').sincronizar(turno).catch(() => {});
  await require('./espera').liberado(actual).catch((e) => console.error('[agenda] lista de espera:', e.message));
  return turno;
}

/** Asistió / no vino / confirmado (p. ej. seña cobrada en el local). */
async function cambiarEstado(id, estado) {
  if (!['confirmado', 'asistio', 'no_vino'].includes(estado)) throw fail('Estado inválido (confirmado, asistio o no_vino)');
  const actual = await obtener(id);
  if (!actual) throw fail('Turno inexistente', 404);
  if (actual.estado === 'cancelado') throw fail('El turno está cancelado');
  if (['asistio', 'no_vino'].includes(estado) && T.aMs(actual.inicio) > T.ahoraMs() + 60 * T.MIN) throw fail('Todavía no llegó el horario del turno');
  await pool.execute('UPDATE ag_turnos SET estado = ?, sena_vence = IF(? = \'confirmado\', NULL, sena_vence) WHERE id = ?', [estado, estado, id]);
  return obtener(id);
}

/** La seña se acreditó (webhook o verificación de Mercado Pago). */
async function confirmarSena(id, { pagoId }) {
  const [r] = await pool.execute(
    "UPDATE ag_turnos SET estado = 'confirmado', sena_pago_id = ?, sena_pagada_at = ?, sena_vence = NULL WHERE id = ? AND estado = 'pendiente_sena'",
    [String(pagoId).slice(0, 40), T.deMs(T.ahoraMs()), id]);
  return { confirmado: r.affectedRows === 1, turno: await obtener(id) };
}

/** Señas vencidas: se libera el turno y se avisa al cliente. Lo corre el job. */
async function vencerSenas() {
  const [rows] = await pool.execute("SELECT id FROM ag_turnos WHERE estado = 'pendiente_sena' AND sena_vence IS NOT NULL AND sena_vence < ?", [T.deMs(T.ahoraMs())]);
  const { tono } = await config.get('bot');
  let n = 0;
  for (const { id } of rows) {
    // Antes de liberarlo, una última verificación por si el pago entró y el aviso no llegó
    const pagado = await require('./sena').verificar(id).catch(() => false);
    if (pagado) continue;
    const t = await cancelar(id, { por: 'sistema', motivo: 'Seña no pagada a tiempo' }).catch(() => null);
    if (!t) continue;
    n++;
    if (t.cliente_telefono) {
      await require('./cola').encolar({ telefono: t.cliente_telefono, texto: require('./mensajes').senaVencida(t, { tono, tz: undefined }), tipo: 'sena_vencida', turnoId: id });
    }
  }
  return n;
}

module.exports = { ESTADOS, ACTIVOS, vista, obtener, listar, proximosDeCliente, crear, mover, cancelar, cambiarEstado, confirmarSena, vencerSenas, SELECT };
