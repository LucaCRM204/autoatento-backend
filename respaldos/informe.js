/**
 * Informa el resultado de un backup a Panel → Estado del sistema
 * (autoatento_control.ajustes, clave estado_backup). Nunca tira: el backup ya
 * está hecho (o falló igual). Lo usan el programador diario y el backup manual.
 */
async function informar(resultado, { url = process.env.MYSQL_URL, log = console.log } = {}) {
  let c;
  try {
    const mysql = require('mysql2/promise');
    c = await mysql.createConnection({ uri: url, database: process.env.CONTROL_DB_NAME || 'autoatento_control' });
    const [[prev]] = await c.query("SELECT valor FROM ajustes WHERE clave = 'estado_backup'");
    const anterior = prev?.valor ? JSON.parse(prev.valor) : {};
    const at = new Date().toISOString();
    const valor = resultado.ok
      ? { ok: true, at, ultimo_ok: { at: resultado.at || at, fecha: resultado.fecha, bases: resultado.bases, kb: resultado.kb, segundos: resultado.segundos, r2: resultado.r2, r2_at: resultado.r2 ? (resultado.r2_at || at) : null, manual: !!resultado.manual } }
      : { ok: false, at, error: String(resultado.error || '').slice(0, 200), ultimo_ok: anterior.ultimo_ok || null };
    await c.query("INSERT INTO ajustes (clave, valor) VALUES ('estado_backup', ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)", [JSON.stringify(valor)]);
    return true;
  } catch (e) {
    log(`[backup] no se pudo informar el estado al panel: ${e.message}`);
    return false;
  } finally {
    if (c) await c.end().catch(() => {});
  }
}

/** Resumen de la carpeta de un día (bases y KB) a partir de su resumen.json. */
function resumenDia(dir, fecha) {
  const fs = require('fs');
  const path = require('path');
  const archivo = path.join(dir, fecha, 'resumen.json');
  const res = JSON.parse(fs.readFileSync(archivo, 'utf8'));
  const bases = res.bases || {};
  return {
    fecha: res.fecha || fecha,
    bases: Object.keys(bases).length,
    kb: Math.round(Object.values(bases).reduce((a, b) => a + (b.bytes || 0), 0) / 1024),
    at: fs.statSync(archivo).mtime.toISOString(), // la hora real del backup
  };
}

module.exports = { informar, resumenDia };
