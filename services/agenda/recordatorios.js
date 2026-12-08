/**
 * Tareas automáticas de la agenda (job cada 5 minutos por cuenta con agenda):
 *   - Recordatorio 24 h antes (con "1 confirmo / 2 reprogramo / 3 cancelo") y, si el negocio lo
 *     prende, otro 2 h antes. Solo a turnos sacados con más anticipación que eso, y en horario
 *     razonable (24 h: de 9 a 21; 2 h: desde las 7).
 *   - Señas vencidas -> se libera el turno.  - Ofertas de lista de espera vencidas -> siguiente.
 *   - "Volvé": a clientes que ya vinieron, cuando pasaron los días que dice el servicio.
 *     Solo una vez por turno, nunca a quien pidió que no le escriban (Ley 25.326).
 * Todo sale por la cola escalonada (cola.js).
 */
const pool = require('../../db');
const { currentTenant } = require('../../tenancy/context');
const T = require('./tiempo');
const config = require('./config');
const cola = require('./cola');
const M = require('./mensajes');
const turnos = require('./turnos');

const HORA = 60 * T.MIN;
const creadoLocal = (t) => (t.created_at instanceof Date ? T.ahoraMs(undefined, t.created_at) : T.aMs(t.created_at));

async function recordatorios({ ahora = T.ahoraMs() } = {}) {
  const [reglas, bot, negocio] = await Promise.all([config.get('reglas'), config.get('bot'), config.get('negocio')]);
  const neg = { ...negocio, nombre: currentTenant()?.branding?.nombre || currentTenant()?.nombre };
  const hora = new Date(ahora).getUTCHours();
  let enviados = 0;
  if (reglas.recordatorio_24 && hora >= 9 && hora < 21) {
    const [rows] = await pool.execute(
      `${turnos.SELECT} WHERE t.estado = 'confirmado' AND t.recordatorio_24_at IS NULL AND t.inicio <= ? AND t.inicio > ? AND c.telefono IS NOT NULL`,
      [T.deMs(ahora + 24 * HORA), T.deMs(ahora + 3 * HORA)]);
    for (const r of rows) {
      const t = turnos.vista(r);
      if (T.aMs(t.inicio) - creadoLocal(r) < 24 * HORA) { // lo sacó hace menos de un día: no hace falta
        await pool.execute('UPDATE ag_turnos SET recordatorio_24_at = ? WHERE id = ?', [T.deMs(ahora), t.id]);
        continue;
      }
      await cola.encolar({ telefono: t.cliente_telefono, texto: M.recordatorio24(t, { tono: bot.tono, negocio: neg }), tipo: 'recordatorio_24', turnoId: t.id });
      await pool.execute('UPDATE ag_turnos SET recordatorio_24_at = ? WHERE id = ?', [T.deMs(ahora), t.id]);
      enviados++;
    }
  }
  if (reglas.recordatorio_2 && hora >= 7) {
    const [rows] = await pool.execute(
      `${turnos.SELECT} WHERE t.estado = 'confirmado' AND t.recordatorio_2_at IS NULL AND t.inicio <= ? AND t.inicio > ? AND c.telefono IS NOT NULL`,
      [T.deMs(ahora + 2 * HORA), T.deMs(ahora + 30 * T.MIN)]);
    for (const r of rows) {
      const t = turnos.vista(r);
      await pool.execute('UPDATE ag_turnos SET recordatorio_2_at = ? WHERE id = ?', [T.deMs(ahora), t.id]);
      if (T.aMs(t.inicio) - creadoLocal(r) < 3 * HORA) continue;
      await cola.encolar({ telefono: t.cliente_telefono, texto: M.recordatorio2(t, { tono: bot.tono, negocio: neg }), tipo: 'recordatorio_2', turnoId: t.id });
      enviados++;
    }
  }
  return enviados;
}

async function volver({ ahora = T.ahoraMs(), limite = 30 } = {}) {
  const hora = new Date(ahora).getUTCHours();
  if (hora < 10 || hora >= 19) return 0;
  const [servs] = await pool.query('SELECT id, nombre, volver_dias FROM ag_servicios WHERE activo = 1 AND volver_dias IS NOT NULL AND volver_dias > 0');
  if (!servs.length) return 0;
  const [bot, negocio] = await Promise.all([config.get('bot'), config.get('negocio')]);
  const neg = { ...negocio, nombre: currentTenant()?.branding?.nombre || currentTenant()?.nombre };
  let n = 0;
  for (const s of servs) {
    if (n >= limite) break;
    const [rows] = await pool.execute(
      `SELECT t.id, t.cliente_id, c.nombre, c.telefono FROM ag_turnos t JOIN ag_clientes c ON c.id = t.cliente_id
        LEFT JOIN wa_conversations w ON w.phone = c.telefono
        WHERE t.servicio_id = ? AND t.estado = 'asistio' AND t.volver_enviado_at IS NULL AND t.inicio <= ? AND t.inicio > ?
          AND c.no_volver = 0 AND c.es_prueba = 0 AND c.telefono IS NOT NULL AND COALESCE(w.baja, 0) = 0
          AND NOT EXISTS (SELECT 1 FROM ag_turnos t2 WHERE t2.cliente_id = t.cliente_id AND t2.servicio_id = t.servicio_id AND t2.inicio > t.inicio AND t2.estado IN ('asistio','confirmado','pendiente_sena'))
          AND NOT EXISTS (SELECT 1 FROM ag_turnos t3 WHERE t3.cliente_id = t.cliente_id AND t3.inicio >= ? AND t3.estado IN ('confirmado','pendiente_sena'))
        ORDER BY t.inicio LIMIT ${Math.max(1, limite - n)}`,
      [s.id, T.deMs(ahora - s.volver_dias * T.DIA), T.deMs(ahora - (s.volver_dias + 14) * T.DIA), T.deMs(ahora)]);
    for (const r of rows) {
      await pool.execute('UPDATE ag_turnos SET volver_enviado_at = ? WHERE id = ?', [T.deMs(ahora), r.id]);
      await cola.encolar({ telefono: r.telefono, texto: M.volver(r, { tono: bot.tono, negocio: neg, servicio: s.nombre, dias: s.volver_dias }), tipo: 'volver', turnoId: r.id });
      n++;
    }
  }
  return n;
}

/** Todo lo periódico de la agenda de una cuenta. */
async function ciclo() {
  const out = {};
  out.senas_vencidas = await turnos.vencerSenas();
  out.espera = await require('./espera').vencerOfertas();
  out.recordatorios = await recordatorios();
  out.volver = await volver();
  return out;
}

module.exports = { recordatorios, volver, ciclo };
