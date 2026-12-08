/**
 * Clientes del negocio (Atiendex). Solo datos de contacto y de sus turnos: nunca datos
 * clínicos (Ley 25.326 — datos sensibles). no_volver = pidió que no le escribamos para
 * invitarlo a volver (se respeta siempre).
 */
const pool = require('../../db');
const { esTelefonoPrueba } = require('../prueba');
const T = require('./tiempo');

const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });
const digitos = (t) => String(t || '').replace(/\D/g, '');
/** Teléfono normalizado (solo dígitos, con 549 si es un celular argentino sin código de país). */
function normalizarTel(t) {
  let d = digitos(t);
  if (!d) return null;
  if (d.length === 10) d = `549${d}`; // 11 2345 6789 -> 5491123456789
  else if (d.length === 12 && d.startsWith('54') && !d.startsWith('549')) d = `549${d.slice(2)}`;
  return d.length >= 8 && d.length <= 15 ? d : null;
}
const clave = (t) => digitos(t).slice(-10);

async function porTelefono(tel, conn = pool) {
  const k = clave(tel);
  if (k.length < 8) return null;
  const [[c]] = await conn.execute('SELECT * FROM ag_clientes WHERE telefono LIKE ? ORDER BY id LIMIT 1', [`%${k}`]);
  return c || null;
}

/** Busca por teléfono o lo crea. Si viene un nombre y no tenía, lo completa. */
async function asegurar({ telefono, nombre = null, email = null }, conn = pool) {
  const tel = telefono ? normalizarTel(telefono) : null;
  const nom = nombre ? String(nombre).trim().slice(0, 120) : null;
  if (tel) {
    const ya = await porTelefono(tel, conn);
    if (ya) {
      if (nom && (!ya.nombre || /^\+?\d[\d\s-]*$/.test(ya.nombre))) await conn.execute('UPDATE ag_clientes SET nombre = ? WHERE id = ?', [nom, ya.id]);
      return { ...ya, nombre: nom && !ya.nombre ? nom : ya.nombre };
    }
  }
  if (!tel && !nom) throw fail('Cliente: poné al menos el nombre o el teléfono');
  const [r] = await conn.execute('INSERT INTO ag_clientes (nombre, telefono, email, es_prueba) VALUES (?, ?, ?, ?)',
    [nom, tel, email ? String(email).trim().slice(0, 160) : null, tel && esTelefonoPrueba(tel) ? 1 : 0]);
  const [[c]] = await conn.execute('SELECT * FROM ag_clientes WHERE id = ?', [r.insertId]);
  return c;
}

async function listar({ q = '', limite = 100, offset = 0 } = {}, conn = pool) {
  const lim = Math.min(Number(limite) || 100, 500);
  const off = Math.max(Number(offset) || 0, 0);
  const where = q ? 'WHERE (c.nombre LIKE ? OR c.telefono LIKE ? OR c.email LIKE ?)' : '';
  const like = `%${String(q).trim()}%`;
  const [rows] = await conn.query(
    `SELECT c.*, (SELECT COUNT(*) FROM ag_turnos t WHERE t.cliente_id = c.id AND t.estado <> 'cancelado') AS turnos,
            (SELECT COUNT(*) FROM ag_turnos t WHERE t.cliente_id = c.id AND t.estado = 'no_vino') AS ausencias,
            (SELECT MAX(t.inicio) FROM ag_turnos t WHERE t.cliente_id = c.id AND t.estado IN ('asistio','confirmado')) AS ultimo_turno,
            (SELECT MIN(t.inicio) FROM ag_turnos t WHERE t.cliente_id = c.id AND t.estado IN ('confirmado','pendiente_sena') AND t.inicio >= ?) AS proximo_turno
       FROM ag_clientes c ${where} ORDER BY c.updated_at DESC, c.id DESC LIMIT ${lim} OFFSET ${off}`,
    [`${T.hoy()} 00:00:00`, ...(q ? [like, like, like] : [])]);
  const [[{ total }]] = await conn.query(`SELECT COUNT(*) AS total FROM ag_clientes c ${where}`, q ? [like, like, like] : []);
  return { total: Number(total), clientes: rows.map(vista) };
}

const vista = (c) => ({
  id: c.id, nombre: c.nombre, telefono: c.telefono, email: c.email, notas: c.notas, no_volver: !!c.no_volver, es_prueba: !!c.es_prueba,
  turnos: c.turnos !== undefined ? Number(c.turnos) : undefined, ausencias: c.ausencias !== undefined ? Number(c.ausencias) : undefined,
  ultimo_turno: c.ultimo_turno !== undefined ? T.texto(c.ultimo_turno) : undefined, proximo_turno: c.proximo_turno !== undefined ? T.texto(c.proximo_turno) : undefined,
  created_at: c.created_at,
});

async function ficha(id, conn = pool) {
  const [[c]] = await conn.execute('SELECT * FROM ag_clientes WHERE id = ?', [id]);
  if (!c) throw fail('Cliente inexistente', 404);
  const [turnos] = await conn.execute(
    `SELECT t.id, t.inicio, t.estado, t.origen, t.precio, s.nombre AS servicio, p.nombre AS profesional
       FROM ag_turnos t LEFT JOIN ag_servicios s ON s.id = t.servicio_id LEFT JOIN ag_profesionales p ON p.id = t.profesional_id
      WHERE t.cliente_id = ? ORDER BY t.inicio DESC LIMIT 100`, [id]);
  return { ...vista(c), historial: turnos.map((t) => ({ ...t, inicio: T.texto(t.inicio), precio: t.precio === null ? null : Number(t.precio) })) };
}

async function actualizar(id, d, conn = pool) {
  const [[c]] = await conn.execute('SELECT * FROM ag_clientes WHERE id = ?', [id]);
  if (!c) throw fail('Cliente inexistente', 404);
  const sets = []; const vals = [];
  if (d.nombre !== undefined) { const n = String(d.nombre || '').trim(); if (!n || n.length > 120) throw fail('Nombre: entre 1 y 120 caracteres'); sets.push('nombre = ?'); vals.push(n); }
  if (d.telefono !== undefined) {
    const t = d.telefono ? normalizarTel(d.telefono) : null;
    if (d.telefono && !t) throw fail('Teléfono inválido');
    if (t) { const otro = await porTelefono(t, conn); if (otro && otro.id !== c.id) throw fail('Ya hay otro cliente con ese teléfono', 409); }
    sets.push('telefono = ?'); vals.push(t);
  }
  if (d.email !== undefined) { sets.push('email = ?'); vals.push(d.email ? String(d.email).trim().slice(0, 160) : null); }
  if (d.notas !== undefined) { sets.push('notas = ?'); vals.push(d.notas ? String(d.notas).trim().slice(0, 500) : null); }
  if (d.no_volver !== undefined) { sets.push('no_volver = ?', 'no_volver_at = ?'); vals.push(d.no_volver ? 1 : 0, d.no_volver ? T.deMs(T.ahoraMs()) : null); }
  if (sets.length) await conn.execute(`UPDATE ag_clientes SET ${sets.join(', ')} WHERE id = ?`, [...vals, id]);
  return ficha(id, conn);
}

/** "No me escribas más": se guarda en el cliente (si existe). */
async function marcarNoVolver(telefono, conn = pool) {
  const c = await porTelefono(telefono, conn);
  if (!c || c.no_volver) return false;
  await conn.execute('UPDATE ag_clientes SET no_volver = 1, no_volver_at = ? WHERE id = ?', [T.deMs(T.ahoraMs()), c.id]);
  return true;
}

/** Borra un cliente (y sus turnos y lugares en la lista de espera): derecho de supresión de la Ley 25.326. */
async function borrar(id, conn = pool) {
  const [[c]] = await conn.execute('SELECT id FROM ag_clientes WHERE id = ?', [id]);
  if (!c) throw fail('Cliente inexistente', 404);
  await conn.execute('DELETE FROM ag_espera WHERE cliente_id = ?', [id]);
  await conn.execute('DELETE FROM ag_turnos WHERE cliente_id = ?', [id]);
  await conn.execute('DELETE FROM ag_clientes WHERE id = ?', [id]);
}

module.exports = { normalizarTel, porTelefono, asegurar, listar, ficha, actualizar, marcarNoVolver, borrar, clave };
