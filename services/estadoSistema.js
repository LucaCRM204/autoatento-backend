/**
 * Estado del sistema para Panel → Estado del sistema: marcas de tiempo y resultados de los
 * procesos automáticos (último aviso de Mercado Pago, última verificación de pagos, modo de las
 * credenciales de MP, último backup). Se guardan en ajustes con clave "estado_<x>" (JSON), así
 * sobreviven a los deploys y el servicio de backups (otro proceso) también puede escribir.
 * Nunca tira y nunca guarda secretos.
 */
const { getControlPool } = require('../tenancy/control');

const CLAVES = ['mp_modo', 'mp_ultimo_webhook', 'mp_ultima_verificacion', 'mp_links_modo', 'backup'];

async function guardar(clave, valor) {
  try {
    await getControlPool().execute(
      'INSERT INTO ajustes (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)',
      [`estado_${clave}`, JSON.stringify({ ...valor, at: valor.at || new Date().toISOString() })]);
  } catch (e) {
    console.error(`[estado] no se pudo guardar ${clave}:`, e.message);
  }
}

async function leer(clave) {
  try {
    const [[r]] = await getControlPool().execute('SELECT valor FROM ajustes WHERE clave = ?', [`estado_${clave}`]);
    return r?.valor ? JSON.parse(r.valor) : null;
  } catch {
    return null;
  }
}

async function todos() {
  const out = {};
  for (const c of CLAVES) out[c] = await leer(c);
  return out;
}

module.exports = { guardar, leer, todos, CLAVES };
