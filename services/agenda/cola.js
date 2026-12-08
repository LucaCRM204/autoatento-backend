/**
 * Mensajes que la agenda le manda al cliente por el WhatsApp del negocio (recordatorios,
 * lista de espera, seña vencida, "volvé"). Nunca salen de golpe: una tanda chica por minuto
 * con pausas al azar entre mensaje y mensaje (además de los límites del propio bot), para que
 * WhatsApp no lo tome como envío masivo.
 * Teléfonos de prueba (549110000...): se marcan como simulados y no salen.
 */
const pool = require('../../db');
const waBot = require('../waBot');
const { esTelefonoPrueba } = require('../prueba');
const T = require('./tiempo');

const POR_TANDA = Number(process.env.AGENDA_COLA_POR_MINUTO) || 4;
const PAUSA_MIN_MS = Number(process.env.AGENDA_COLA_PAUSA_MS ?? 6000);
const MAX_INTENTOS = 5;
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

async function encolar({ telefono, texto, tipo, turnoId = null, desde = null }, conn = pool) {
  if (!telefono || !texto) return null;
  const [r] = await conn.execute('INSERT INTO ag_cola (telefono, texto, tipo, turno_id, enviar_desde) VALUES (?, ?, ?, ?, ?)',
    [String(telefono).replace(/\D/g, ''), String(texto).slice(0, 4000), tipo, turnoId, desde || T.deMs(T.ahoraMs())]);
  return r.insertId;
}

/** Manda una tanda. Lo llama el job cada minuto (por tenant con agenda). */
async function procesar({ pausaMs = PAUSA_MIN_MS, enviarFn = null } = {}) {
  const ahora = T.deMs(T.ahoraMs());
  const [pend] = await pool.query(
    `SELECT * FROM ag_cola WHERE enviado_at IS NULL AND intentos < ${MAX_INTENTOS} AND enviar_desde <= ? ORDER BY enviar_desde, id LIMIT ${POR_TANDA}`, [ahora]);
  let enviados = 0;
  for (const [i, m] of pend.entries()) {
    if (esTelefonoPrueba(m.telefono)) {
      await pool.execute("UPDATE ag_cola SET enviado_at = ?, error = 'simulado (teléfono de prueba)' WHERE id = ?", [ahora, m.id]);
      await waBot.guardarMensaje({ telefono: m.telefono, direccion: 'out', enviadoPor: 'bot', texto: m.texto }).catch(() => {});
      continue;
    }
    // Si pidió la baja, solo le llegan los avisos de un turno que él mismo sacó (no el "volvé")
    const [[conv]] = await pool.execute('SELECT baja FROM wa_conversations WHERE phone = ?', [m.telefono]);
    if (conv?.baja && m.tipo === 'volver') {
      await pool.execute("UPDATE ag_cola SET enviado_at = ?, error = 'no enviado: pidió que no le escriban' WHERE id = ?", [ahora, m.id]);
      continue;
    }
    if (i > 0 && pausaMs > 0) await esperar(pausaMs + Math.floor(Math.random() * pausaMs));
    try {
      const r = enviarFn ? await enviarFn(m) : await waBot.llamarBot('post', '/enviar', { telefono: m.telefono, texto: m.texto }, { timeout: 30000 });
      await pool.execute('UPDATE ag_cola SET enviado_at = ?, error = NULL, intentos = intentos + 1 WHERE id = ?', [T.deMs(T.ahoraMs()), m.id]);
      await waBot.guardarMensaje({ telefono: m.telefono, direccion: 'out', enviadoPor: 'bot', texto: m.texto, waId: r?.wa_id || undefined }).catch(() => {});
      enviados++;
    } catch (e) {
      // Reintenta en 10 minutos (el WhatsApp puede estar reconectando)
      await pool.execute('UPDATE ag_cola SET intentos = intentos + 1, error = ?, enviar_desde = ? WHERE id = ?',
        [String(e.message).slice(0, 255), T.deMs(T.ahoraMs() + 10 * T.MIN), m.id]);
    }
  }
  return { pendientes: pend.length, enviados };
}

async function resumen() {
  const [[r]] = await pool.query(`SELECT SUM(enviado_at IS NULL AND intentos < ${MAX_INTENTOS}) AS pendientes,
    SUM(enviado_at IS NULL AND intentos >= ${MAX_INTENTOS}) AS fallidos, SUM(enviado_at IS NOT NULL) AS enviados FROM ag_cola`);
  return { pendientes: Number(r.pendientes || 0), fallidos: Number(r.fallidos || 0), enviados: Number(r.enviados || 0) };
}

module.exports = { encolar, procesar, resumen };
