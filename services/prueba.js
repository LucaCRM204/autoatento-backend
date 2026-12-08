/**
 * Leads de prueba: los que crea una prueba (en producción o no) con un teléfono de
 * simulación (prefijo BOT_SIMULACION_PREFIJO, default 549110000: el mismo que acepta
 * /simular del bot). Quedan marcados en leads.es_prueba (migración 014) y todo el
 * sistema los ignora:
 *   - Agente IA: no encola eventos, no propone ni ejecuta acciones, no avisa recordatorios.
 *   - Bot: no crea tareas ni avisos para el dueño; no manda WhatsApp a esos números.
 *   - Cobranzas: no manda WhatsApp a esos números.
 *   - Avisos: sin alertas ni notificaciones de "lead asignado".
 * Se borran al terminar la prueba (Panel → Bot de WhatsApp → Borrar pruebas, o el
 * script de la prueba). Al borrar cualquier lead, sus propuestas pendientes del
 * Agente IA se descartan solas (descartarPendientes).
 */
const pool = require('../db');
const { PREFIJO_PRUEBA, digitos } = require('./casa/config');

const esTelefonoPrueba = (tel) => !!tel && digitos(tel).startsWith(PREFIJO_PRUEBA);
/** Valor para la columna es_prueba al crear un lead. */
const flag = (tel) => (esTelefonoPrueba(tel) ? 1 : 0);
// Manda la marca guardada (no el teléfono): los leads de ejemplo de las demos usan números
// 54911000001xx que tienen el mismo prefijo y NO son de prueba.
const esLeadPrueba = (lead) => !!lead && Number(lead.es_prueba) === 1;

/**
 * Estado de un lead para decidir si se puede actuar sobre él:
 *   'ok' | 'prueba' | 'inexistente'
 */
async function estadoLead(leadId, conn = pool) {
  if (!leadId) return 'ok';
  const [[l]] = await conn.execute('SELECT id, telefono, es_prueba FROM leads WHERE id = ?', [leadId]);
  if (!l) return 'inexistente';
  return esLeadPrueba(l) ? 'prueba' : 'ok';
}

const ignorar = (e) => {
  if (e && (e.code === 'ER_NO_SUCH_TABLE' || e.errno === 1146)) return;
  throw e;
};

/**
 * Descarta (sin ejecutar) las propuestas pendientes del Agente IA y los eventos en
 * cola de esos leads. Se llama al borrar leads y cuando un lead resulta ser de prueba.
 * Devuelve { acciones, eventos } descartados.
 */
async function descartarPendientes(leadIds, motivo = 'Lead eliminado', conn = pool) {
  const ids = [...new Set((Array.isArray(leadIds) ? leadIds : [leadIds]).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  if (!ids.length) return { acciones: 0, eventos: 0 };
  const nota = `Descartada automáticamente: ${motivo}`.slice(0, 255);
  let acciones = 0, eventos = 0;
  try {
    const [a] = await conn.query(
      "UPDATE agent_actions SET status = 'rejected', decided_at = NOW(), decision_note = ? WHERE status = 'pending' AND lead_id IN (?)", [nota, ids]);
    acciones = a.affectedRows;
    // Propuestas viejas sin lead_id (avisos): cuelgan del lead por el evento que las originó
    const [b] = await conn.query(
      `UPDATE agent_actions a JOIN agent_events e ON e.id = a.event_id
          SET a.status = 'rejected', a.decided_at = NOW(), a.decision_note = ?
        WHERE a.status = 'pending' AND a.lead_id IS NULL AND e.lead_id IN (?)`, [nota, ids]);
    acciones += b.affectedRows;
  } catch (e) { ignorar(e); }
  try {
    const [ev] = await conn.query(
      "UPDATE agent_events SET status = 'skipped', error = ?, processed_at = NOW() WHERE status = 'pending' AND lead_id IN (?)", [nota, ids]);
    eventos = ev.affectedRows;
  } catch (e) { ignorar(e); }
  return { acciones, eventos };
}

module.exports = { PREFIJO: PREFIJO_PRUEBA, esTelefonoPrueba, flag, esLeadPrueba, estadoLead, descartarPendientes };
