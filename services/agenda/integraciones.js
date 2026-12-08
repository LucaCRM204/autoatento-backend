/**
 * Tokens de Mercado Pago (cuenta del negocio, para cobrar señas) y de Google Calendar (por
 * profesional). Se guardan cifrados (AES-256-GCM con TENANT_DB_KEY) en ag_integraciones:
 * nunca se muestran ni se loguean. profesional_id = 0 para lo que es del negocio.
 */
const pool = require('../../db');
const { encryptJSON, decryptJSON } = require('../../tenancy/crypto');

async function leer(tipo, profesionalId = 0, conn = pool) {
  const [[r]] = await conn.execute('SELECT * FROM ag_integraciones WHERE tipo = ? AND profesional_id = ?', [tipo, profesionalId]);
  if (!r) return null;
  let datos = null;
  try { datos = decryptJSON(r.datos_cifrados); } catch { datos = null; }
  return { id: r.id, cuenta: r.cuenta, estado: r.estado, error: r.error, datos, updated_at: r.updated_at };
}

async function guardar(tipo, profesionalId, { cuenta = null, datos, estado = 'conectado' }, conn = pool) {
  await conn.execute(
    `INSERT INTO ag_integraciones (tipo, profesional_id, cuenta, datos_cifrados, estado, error) VALUES (?, ?, ?, ?, ?, NULL)
     ON DUPLICATE KEY UPDATE cuenta = VALUES(cuenta), datos_cifrados = VALUES(datos_cifrados), estado = VALUES(estado), error = NULL`,
    [tipo, profesionalId, cuenta ? String(cuenta).slice(0, 160) : null, encryptJSON(datos), estado]);
}

async function marcarError(tipo, profesionalId, error, conn = pool) {
  await conn.execute("UPDATE ag_integraciones SET estado = 'error', error = ? WHERE tipo = ? AND profesional_id = ?", [String(error).slice(0, 255), tipo, profesionalId]);
}

async function borrar(tipo, profesionalId = 0, conn = pool) {
  const [r] = await conn.execute('DELETE FROM ag_integraciones WHERE tipo = ? AND profesional_id = ?', [tipo, profesionalId]);
  return r.affectedRows > 0;
}

/** Para la pantalla: sin tokens. */
async function resumen(conn = pool) {
  const [rows] = await conn.query('SELECT tipo, profesional_id, cuenta, estado, error, updated_at FROM ag_integraciones');
  return rows;
}

module.exports = { leer, guardar, marcarError, borrar, resumen };
