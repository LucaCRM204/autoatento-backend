/**
 * Cumplimiento legal del Llamador IA (Ley 26.951 "No Llame" y Ley 25.326 de datos personales).
 *
 *  - Registro Nacional No Llame: la cuenta sube el archivo que descargó del registro. Se guardan los
 *    números normalizados (ll_registro_nollame). Si el archivo tiene más de 30 días (desde la
 *    descarga), ninguna campaña arranca. Se filtra al importar Y de nuevo justo antes de discar.
 *  - Lista interna "no me llamen más" (ll_no_llamar): si alguien lo pide en una llamada, baja
 *    inmediata y no se lo vuelve a llamar nunca (en ninguna campaña de la cuenta). Lo pedido en
 *    una llamada no se puede sacar de la lista.
 */
const pool = require('../../db');
const tel = require('./telefono');
const ajustes = require('./ajustes');

const VIGENCIA_DIAS = 30;
const LOTE = 2000;

const hoyAR = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
const diasEntre = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);

/** Estado del archivo del Registro No Llame de la cuenta. */
async function estadoRegistro(hoy = hoyAR()) {
  const r = (await ajustes.get('registro_nollame')) || null;
  if (!r || !r.fecha_descarga) return { cargado: false, vigente: false, estado: 'sin_archivo', motivo: 'Falta subir el archivo del Registro Nacional No Llame' };
  const dias = diasEntre(r.fecha_descarga, hoy);
  const vigente = r.estado === 'ok' && dias <= VIGENCIA_DIAS;
  let motivo = null;
  if (r.estado === 'cargando') motivo = 'El archivo del Registro No Llame se está cargando';
  else if (r.estado === 'error') motivo = `No se pudo cargar el archivo del Registro No Llame: ${r.error || 'error'}`;
  else if (!vigente) motivo = `El archivo del Registro No Llame tiene ${dias} días (máximo ${VIGENCIA_DIAS}): descargá uno nuevo y subilo`;
  return { cargado: r.estado === 'ok', vigente, estado: r.estado, motivo, fecha_descarga: r.fecha_descarga, cargado_at: r.cargado_at || null, numeros: r.numeros || 0, dias, vence_en: VIGENCIA_DIAS - dias, archivo: r.archivo || null };
}

/** Saca los números de cualquier formato de texto (CSV, TXT, una columna o varias). */
function numerosDelArchivo(texto) {
  const out = new Set();
  let leidos = 0;
  for (const linea of String(texto || '').split(/\r?\n/)) {
    for (const m of linea.matchAll(/\+?\d[\d\s().-]{6,20}\d/g)) {
      leidos++;
      const n = tel.normalizar(m[0]);
      if (n.ok) out.add(n.tel);
    }
  }
  return { numeros: [...out], leidos };
}

/**
 * Reemplaza el registro de la cuenta por el del archivo. fechaDescarga = día en que se descargó
 * del registro (no puede ser futuro ni de hace más de 30 días).
 */
async function cargarRegistro(texto, { fechaDescarga, archivo = null, por = null } = {}) {
  const hoy = hoyAR();
  const f = String(fechaDescarga || hoy).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) throw Object.assign(new Error('Fecha de descarga inválida'), { status: 400 });
  if (f > hoy) throw Object.assign(new Error('La fecha de descarga no puede ser futura'), { status: 400 });
  if (diasEntre(f, hoy) > VIGENCIA_DIAS) throw Object.assign(new Error(`Ese archivo tiene más de ${VIGENCIA_DIAS} días: descargá uno nuevo del registro`), { status: 400 });
  const { numeros, leidos } = numerosDelArchivo(texto);
  if (!numeros.length) throw Object.assign(new Error('No encontré números de teléfono en el archivo'), { status: 400 });
  await ajustes.set('registro_nollame', { estado: 'cargando', fecha_descarga: f, archivo, por, desde: new Date().toISOString() });
  try {
    await pool.query('DELETE FROM ll_registro_nollame');
    for (let i = 0; i < numeros.length; i += LOTE) {
      const lote = numeros.slice(i, i + LOTE);
      await pool.query(`INSERT IGNORE INTO ll_registro_nollame (telefono) VALUES ${lote.map(() => '(?)').join(',')}`, lote);
    }
  } catch (e) {
    await ajustes.set('registro_nollame', { estado: 'error', error: e.message.slice(0, 200), fecha_descarga: f, archivo, por });
    throw e;
  }
  const info = { estado: 'ok', fecha_descarga: f, cargado_at: new Date().toISOString(), numeros: numeros.length, leidos, archivo, por };
  await ajustes.set('registro_nollame', info);
  return info;
}

/** De una lista de teléfonos, cuáles están en el Registro No Llame. */
async function enRegistro(tels) {
  const lista = [...new Set((tels || []).filter(Boolean))];
  const out = new Set();
  for (let i = 0; i < lista.length; i += LOTE) {
    const lote = lista.slice(i, i + LOTE);
    const [rows] = await pool.query(`SELECT telefono FROM ll_registro_nollame WHERE telefono IN (${lote.map(() => '?').join(',')})`, lote);
    rows.forEach((r) => out.add(r.telefono));
  }
  return out;
}

/** De una lista de teléfonos, cuáles pidieron que no los llamen más (lista interna). */
async function enNoLlamar(tels) {
  const lista = [...new Set((tels || []).filter(Boolean))];
  const out = new Set();
  for (let i = 0; i < lista.length; i += LOTE) {
    const lote = lista.slice(i, i + LOTE);
    const [rows] = await pool.query(`SELECT telefono FROM ll_no_llamar WHERE telefono IN (${lote.map(() => '?').join(',')})`, lote);
    rows.forEach((r) => out.add(r.telefono));
  }
  return out;
}

/** ¿Se puede llamar a este número ahora? (chequeo final, justo antes de discar) */
async function puedeLlamarA(numero) {
  const [[nl]] = await pool.query('SELECT telefono FROM ll_no_llamar WHERE telefono = ?', [numero]);
  if (nl) return { ok: false, motivo: 'no_llamar' };
  const [[rg]] = await pool.query('SELECT telefono FROM ll_registro_nollame WHERE telefono = ?', [numero]);
  if (rg) return { ok: false, motivo: 'no_llame' };
  return { ok: true };
}

/**
 * Baja: el número no se vuelve a llamar nunca. Lo saca de todas las campañas de la cuenta en el
 * momento (los contactos pendientes quedan excluidos).
 */
async function agregarNoLlamar(numero, { origen = 'manual', llamadaId = null, nota = null, por = null } = {}) {
  const n = tel.normalizar(numero);
  if (!n.ok) throw Object.assign(new Error(`Teléfono inválido (${n.motivo})`), { status: 400 });
  await pool.query(
    `INSERT INTO ll_no_llamar (telefono, origen, llamada_id, nota, por) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE origen = IF(origen = 'llamada', origen, VALUES(origen)), llamada_id = COALESCE(llamada_id, VALUES(llamada_id))`,
    [n.tel, origen, llamadaId, nota ? String(nota).slice(0, 200) : null, por]);
  const [r] = await pool.query(
    "UPDATE ll_contactos SET estado = 'excluido', excluido_motivo = 'no_llamar', proximo_at = NULL WHERE telefono = ? AND estado IN ('pendiente')",
    [n.tel]);
  return { telefono: n.tel, contactos_excluidos: r.affectedRows };
}

/** Sacar de la lista interna: solo lo cargado a mano (lo que se pidió en una llamada queda para siempre). */
async function quitarNoLlamar(numero) {
  const n = tel.normalizar(numero);
  if (!n.ok) throw Object.assign(new Error('Teléfono inválido'), { status: 400 });
  const [[f]] = await pool.query('SELECT origen FROM ll_no_llamar WHERE telefono = ?', [n.tel]);
  if (!f) return { quitado: false };
  if (f.origen === 'llamada') throw Object.assign(new Error('Esa persona pidió en una llamada que no la llamen más: no se puede sacar de la lista'), { status: 409 });
  await pool.query('DELETE FROM ll_no_llamar WHERE telefono = ?', [n.tel]);
  return { quitado: true };
}

async function listaNoLlamar({ q = '', limite = 500 } = {}) {
  const d = String(q || '').replace(/\D/g, '');
  const [rows] = await pool.query(
    `SELECT telefono, origen, llamada_id, nota, created_at FROM ll_no_llamar ${d ? 'WHERE telefono LIKE ?' : ''} ORDER BY created_at DESC LIMIT ${Math.min(Number(limite) || 500, 5000)}`,
    d ? [`%${d}%`] : []);
  const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM ll_no_llamar');
  return { total: n, lista: rows.map((r) => ({ ...r, formato: tel.formato(r.telefono) })) };
}

module.exports = { estadoRegistro, cargarRegistro, numerosDelArchivo, enRegistro, enNoLlamar, puedeLlamarA, agregarNoLlamar, quitarNoLlamar, listaNoLlamar, VIGENCIA_DIAS, hoyAR, diasEntre };
