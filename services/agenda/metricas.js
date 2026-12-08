/**
 * Métricas del negocio para un período [desde, hasta) (fechas locales):
 *   turnos dados por el bot y cuántos de esos fuera del horario de atención,
 *   ausencias (no vino) y ausencias evitadas por el recordatorio (el cliente avisó que cancelaba o
 *   reprogramaba al recibirlo: sin el recordatorio, ese lugar se perdía),
 *   ocupación por profesional (minutos con turno / minutos de agenda abierta),
 *   ingresos estimados (precio de los turnos que se atendieron y de los confirmados que vienen).
 */
const pool = require('../../db');
const T = require('./tiempo');
const config = require('./config');
const catalogo = require('./catalogo');
const feriados = require('./feriados');

async function calcular({ desde, hasta }) {
  const d = T.FECHA_RE.test(desde || '') ? desde : T.sumarDias(T.hoy(), -29);
  const h = T.FECHA_RE.test(hasta || '') ? hasta : T.sumarDias(T.hoy(), 1);
  const dIni = `${d} 00:00:00`;
  const hIni = `${h} 00:00:00`;
  const [[r]] = await pool.execute(
    `SELECT COUNT(*) AS total,
            SUM(t.origen = 'bot') AS por_bot,
            SUM(t.origen = 'bot' AND t.fuera_horario = 1) AS fuera_horario,
            SUM(t.estado = 'no_vino') AS no_vino,
            SUM(t.estado = 'asistio') AS asistio,
            SUM(t.estado = 'cancelado') AS cancelados,
            SUM(t.respuesta_recordatorio IN ('cancelo','reprogramo')) AS evitados,
            SUM(t.respuesta_recordatorio = 'confirmo') AS confirmados_por_recordatorio,
            SUM(t.recordatorio_24_at IS NOT NULL) AS con_recordatorio,
            SUM(IF(t.estado = 'asistio', COALESCE(t.precio, 0), 0)) AS ingresos_atendidos,
            SUM(IF(t.estado = 'confirmado', COALESCE(t.precio, 0), 0)) AS ingresos_confirmados,
            SUM(IF(t.sena_pagada_at IS NOT NULL, COALESCE(t.sena_monto, 0), 0)) AS senas_cobradas
       FROM ag_turnos t LEFT JOIN ag_clientes c ON c.id = t.cliente_id
      WHERE t.inicio >= ? AND t.inicio < ? AND COALESCE(c.es_prueba, 0) = 0`, [dIni, hIni]);
  const num = (x) => Number(x || 0);
  const pasados = num(r.asistio) + num(r.no_vino);

  // Ocupación por profesional
  const [profs, fer] = await Promise.all([catalogo.profesionales({ incluirInactivos: true }), config.get('feriados')]);
  const [bloq] = await pool.execute('SELECT profesional_id, desde, hasta FROM ag_bloqueos WHERE desde < ? AND hasta > ?', [hIni, dIni]);
  const [ocup] = await pool.execute(
    `SELECT t.profesional_id, SUM(TIMESTAMPDIFF(MINUTE, t.inicio, t.fin)) AS min, COUNT(*) AS n
       FROM ag_turnos t LEFT JOIN ag_clientes c ON c.id = t.cliente_id
      WHERE t.inicio >= ? AND t.inicio < ? AND t.estado IN ('pendiente_sena','confirmado','asistio','no_vino') AND COALESCE(c.es_prueba, 0) = 0
      GROUP BY t.profesional_id`, [dIni, hIni]);
  const porProf = new Map(ocup.map((o) => [o.profesional_id, o]));
  const ocupacion = profs.filter((p) => p.activo || porProf.has(p.id)).map((p) => {
    let disponible = 0;
    for (let f = d; f < h; f = T.sumarDias(f, 1)) {
      if (feriados.cerrado(f, fer)) continue;
      const dia0 = T.aMs(`${f} 00:00:00`);
      for (const fr of p.horarios.filter((x) => x.dia === T.diaSemana(f))) {
        const a = dia0 + T.minutos(fr.desde) * T.MIN;
        const b = dia0 + T.minutos(fr.hasta) * T.MIN;
        let libre = b - a;
        for (const bl of bloq.filter((x) => !x.profesional_id || x.profesional_id === p.id)) {
          const x = Math.max(a, T.aMs(bl.desde));
          const y = Math.min(b, T.aMs(bl.hasta));
          if (y > x) libre -= y - x;
        }
        disponible += Math.max(0, libre) / T.MIN;
      }
    }
    const o = porProf.get(p.id);
    const usados = num(o?.min);
    return { profesional_id: p.id, profesional: p.nombre, color: p.color, turnos: num(o?.n), minutos_ocupados: usados, minutos_disponibles: Math.round(disponible),
      ocupacion: disponible > 0 ? Math.min(100, Math.round((usados / disponible) * 100)) : null };
  });

  return {
    desde: d, hasta: h,
    turnos: num(r.total), turnos_bot: num(r.por_bot), fuera_horario: num(r.fuera_horario), cancelados: num(r.cancelados),
    asistio: num(r.asistio), no_vino: num(r.no_vino), tasa_ausencia: pasados ? Math.round((num(r.no_vino) / pasados) * 100) : null,
    ausencias_evitadas: num(r.evitados), confirmados_por_recordatorio: num(r.confirmados_por_recordatorio), con_recordatorio: num(r.con_recordatorio),
    ingresos_atendidos: num(r.ingresos_atendidos), ingresos_confirmados: num(r.ingresos_confirmados),
    ingresos_estimados: num(r.ingresos_atendidos) + num(r.ingresos_confirmados), senas_cobradas: num(r.senas_cobradas),
    ocupacion,
  };
}

module.exports = { calcular };
