/**
 * Lista de espera. Cuando se libera un lugar (cancelación, cambio de horario o seña vencida),
 * se le ofrece a los anotados de a uno, en el orden en que se anotaron: el primero tiene
 * `espera_minutos` para responder SÍ; si no responde, pasa al siguiente.
 */
const pool = require('../../db');
const T = require('./tiempo');
const config = require('./config');
const catalogo = require('./catalogo');
const slots = require('./slots');

const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });

async function anotar({ clienteId, servicioId, profesionalId = null, desde = null, hasta = null }) {
  const serv = await catalogo.servicio(servicioId);
  if (!serv) throw fail('Servicio inexistente');
  const d = desde && T.FECHA_RE.test(desde) ? desde : null;
  const h = hasta && T.FECHA_RE.test(hasta) ? hasta : null;
  const [[ya]] = await pool.execute("SELECT id FROM ag_espera WHERE cliente_id = ? AND servicio_id = ? AND estado IN ('activa','avisada')", [clienteId, servicioId]);
  if (ya) {
    await pool.execute('UPDATE ag_espera SET profesional_id = ?, desde = ?, hasta = ? WHERE id = ?', [profesionalId || null, d, h, ya.id]);
    return { id: ya.id, ya_estaba: true };
  }
  const [r] = await pool.execute('INSERT INTO ag_espera (cliente_id, servicio_id, profesional_id, desde, hasta) VALUES (?, ?, ?, ?, ?)',
    [clienteId, servicioId, profesionalId || null, d, h]);
  return { id: r.insertId, ya_estaba: false };
}

async function listar({ todas = false } = {}) {
  const [rows] = await pool.query(
    `SELECT e.*, c.nombre AS cliente, c.telefono, s.nombre AS servicio, p.nombre AS profesional
       FROM ag_espera e JOIN ag_clientes c ON c.id = e.cliente_id LEFT JOIN ag_servicios s ON s.id = e.servicio_id
       LEFT JOIN ag_profesionales p ON p.id = e.profesional_id
      ${todas ? '' : "WHERE e.estado IN ('activa','avisada')"} ORDER BY e.created_at, e.id LIMIT 500`);
  return rows.map((e) => ({
    id: e.id, cliente_id: e.cliente_id, cliente: e.cliente, telefono: e.telefono, servicio_id: e.servicio_id, servicio: e.servicio,
    profesional_id: e.profesional_id, profesional: e.profesional, desde: T.soloFecha(e.desde), hasta: T.soloFecha(e.hasta), estado: e.estado,
    oferta_inicio: T.texto(e.oferta_inicio), oferta_vence: T.texto(e.oferta_vence), avisos: e.avisos, created_at: e.created_at,
  }));
}

async function quitar(id) {
  const [r] = await pool.execute("UPDATE ag_espera SET estado = 'cancelada' WHERE id = ? AND estado IN ('activa','avisada')", [id]);
  if (!r.affectedRows) throw fail('No está en la lista de espera', 404);
}

/**
 * Se liberó el lugar del turno t ({ inicio, profesional_id, servicio_id }): se le ofrece al primero
 * que corresponda. Devuelve el id de la entrada avisada o null.
 */
async function liberado(t) {
  const inicio = T.texto(t.inicio);
  if (!inicio || !t.servicio_id) return null;
  const reglas = await config.get('reglas');
  if (T.aMs(inicio) < T.ahoraMs() + reglas.anticipacion_min_horas * 60 * T.MIN) return null; // ya no llega
  // Ya hay alguien con este lugar ofrecido
  const [[enCurso]] = await pool.execute("SELECT id FROM ag_espera WHERE estado = 'avisada' AND oferta_inicio = ? AND oferta_profesional_id = ?", [inicio, t.profesional_id]);
  if (enCurso) return null;
  const fecha = inicio.slice(0, 10);
  const [cands] = await pool.execute(
    `SELECT e.*, c.nombre AS cliente, c.telefono FROM ag_espera e JOIN ag_clientes c ON c.id = e.cliente_id
      WHERE e.estado = 'activa' AND e.servicio_id = ? AND (e.profesional_id IS NULL OR e.profesional_id = ?)
        AND (e.desde IS NULL OR e.desde <= ?) AND (e.hasta IS NULL OR e.hasta >= ?)
        AND (e.oferta_inicio IS NULL OR e.oferta_inicio <> ?) AND c.telefono IS NOT NULL
      ORDER BY e.created_at, e.id`, [t.servicio_id, t.profesional_id, fecha, fecha, inicio]);
  if (!cands.length) return null;
  const serv = await catalogo.servicio(t.servicio_id);
  if (!serv) return null;
  if (await slots.conflicto({ profesionalId: t.profesional_id, inicio, duracionMin: serv.duracion_min, bufferMin: serv.buffer_min })) return null;
  const e = cands[0];
  const prof = (await catalogo.profesionales({ incluirInactivos: true })).find((p) => p.id === Number(t.profesional_id));
  const vence = T.deMs(T.ahoraMs() + reglas.espera_minutos * T.MIN);
  await pool.execute("UPDATE ag_espera SET estado = 'avisada', oferta_inicio = ?, oferta_profesional_id = ?, oferta_vence = ?, avisos = avisos + 1 WHERE id = ?",
    [inicio, t.profesional_id, vence, e.id]);
  const { tono } = await config.get('bot');
  const texto = require('./mensajes').ofertaEspera({ cliente: e.cliente, servicio: serv.nombre, inicio, profesional: prof?.nombre }, { tono, minutos: reglas.espera_minutos });
  await require('./cola').encolar({ telefono: e.telefono, texto, tipo: 'espera' });
  return e.id;
}

/** El cliente respondió SÍ a una oferta vigente: se le reserva. Devuelve el turno o null (ya no está). */
async function aceptar(clienteId) {
  const [[e]] = await pool.execute("SELECT * FROM ag_espera WHERE cliente_id = ? AND estado = 'avisada' AND oferta_vence >= ? ORDER BY oferta_vence DESC LIMIT 1",
    [clienteId, T.deMs(T.ahoraMs())]);
  if (!e) return null;
  try {
    const turno = await require('./turnos').crear({ cliente_id: clienteId, servicio_id: e.servicio_id, profesional_id: e.oferta_profesional_id, inicio: T.texto(e.oferta_inicio) }, { origen: 'espera' });
    await pool.execute("UPDATE ag_espera SET estado = 'reservo' WHERE id = ?", [e.id]);
    return turno;
  } catch (err) {
    if (err.status === 409) {
      await pool.execute("UPDATE ag_espera SET estado = 'activa', oferta_vence = NULL WHERE id = ?", [e.id]);
      return null;
    }
    throw err;
  }
}

/** ¿Tiene una oferta vigente? */
async function ofertaVigente(clienteId) {
  const [[e]] = await pool.execute(
    `SELECT e.*, s.nombre AS servicio, p.nombre AS profesional FROM ag_espera e LEFT JOIN ag_servicios s ON s.id = e.servicio_id
       LEFT JOIN ag_profesionales p ON p.id = e.oferta_profesional_id
      WHERE e.cliente_id = ? AND e.estado = 'avisada' AND e.oferta_vence >= ? ORDER BY e.oferta_vence DESC LIMIT 1`, [clienteId, T.deMs(T.ahoraMs())]);
  return e ? { id: e.id, servicio: e.servicio, inicio: T.texto(e.oferta_inicio), profesional: e.profesional } : null;
}

/** Ofertas que nadie aceptó a tiempo: vuelven a la lista (conservan su lugar) y se ofrece al siguiente. */
async function vencerOfertas() {
  const [rows] = await pool.execute("SELECT * FROM ag_espera WHERE estado = 'avisada' AND oferta_vence < ?", [T.deMs(T.ahoraMs())]);
  let n = 0;
  for (const e of rows) {
    await pool.execute("UPDATE ag_espera SET estado = 'activa', oferta_vence = NULL WHERE id = ? AND estado = 'avisada'", [e.id]);
    n++;
    await liberado({ inicio: e.oferta_inicio, profesional_id: e.oferta_profesional_id, servicio_id: e.servicio_id }).catch(() => null);
  }
  // Entradas viejas: si su rango de fechas ya pasó, vencen
  await pool.execute("UPDATE ag_espera SET estado = 'vencida' WHERE estado = 'activa' AND hasta IS NOT NULL AND hasta < ?", [T.hoy()]);
  return n;
}

module.exports = { anotar, listar, quitar, liberado, aceptar, ofertaVigente, vencerOfertas };
