/**
 * Ajustes del Llamador IA de la cuenta (ll_ajustes, clave -> JSON):
 *   horario            horario de llamadas por defecto de la cuenta (dentro del rango legal)
 *   retencion          { dias } días que se guardan las grabaciones (default 90)
 *   registro_nollame   estado del archivo del Registro No Llame (ver cumplimiento.js)
 */
const pool = require('../../db');

const parse = (v) => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);

async function get(clave) {
  const [[r]] = await pool.query('SELECT valor FROM ll_ajustes WHERE clave = ?', [clave]);
  return r ? parse(r.valor) : null;
}

async function set(clave, valor) {
  await pool.query('INSERT INTO ll_ajustes (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', [clave, JSON.stringify(valor)]);
  return valor;
}

const RETENCION_DEFAULT = 90;
async function retencionDias() {
  const r = await get('retencion');
  const d = Number(r?.dias);
  return Number.isInteger(d) && d >= 1 && d <= 730 ? d : RETENCION_DEFAULT;
}

module.exports = { get, set, retencionDias, RETENCION_DEFAULT };
