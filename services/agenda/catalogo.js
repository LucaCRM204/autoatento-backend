/**
 * Profesionales (con sus horarios por día y bloqueos/vacaciones) y servicios de la agenda.
 */
const pool = require('../../db');
const { texto, minutos, FECHA_RE } = require('./tiempo');

const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });
const HORA_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const COLORES = ['#E63946', '#457B9D', '#2A9D8F', '#E9C46A', '#F4A261', '#8E7DBE', '#06B6D4', '#84CC16', '#F472B6', '#94A3B8'];
const num = (v) => (v === null || v === undefined ? null : Number(v));

// ---------- profesionales ----------
async function profesionales({ incluirInactivos = false } = {}, conn = pool) {
  const [rows] = await conn.query(`SELECT id, nombre, user_id, color, activo, orden, gcal_calendario FROM ag_profesionales
    ${incluirInactivos ? '' : 'WHERE activo = 1'} ORDER BY orden, id`);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [hor] = await conn.query('SELECT profesional_id, dia, desde, hasta FROM ag_horarios WHERE profesional_id IN (?) ORDER BY dia, desde', [ids]);
  const [sp] = await conn.query('SELECT servicio_id, profesional_id FROM ag_servicio_profesional WHERE profesional_id IN (?)', [ids]);
  return rows.map((p) => ({
    ...p, activo: !!p.activo,
    horarios: hor.filter((h) => h.profesional_id === p.id).map((h) => ({ dia: h.dia, desde: String(h.desde).slice(0, 5), hasta: String(h.hasta).slice(0, 5) })),
    servicios: sp.filter((x) => x.profesional_id === p.id).map((x) => x.servicio_id),
  }));
}

function validarHorarios(horarios) {
  if (!Array.isArray(horarios) || horarios.length > 70) throw fail('Horarios: una lista de { dia, desde, hasta }');
  const out = horarios.map((h) => {
    const dia = Number(h.dia);
    if (!Number.isInteger(dia) || dia < 0 || dia > 6) throw fail('Horarios: el día va de 0 (domingo) a 6 (sábado)');
    const desde = String(h.desde || '').slice(0, 5);
    const hasta = String(h.hasta || '').slice(0, 5);
    if (!HORA_RE.test(desde) || !HORA_RE.test(hasta)) throw fail('Horarios: las horas van como HH:MM');
    if (minutos(hasta) <= minutos(desde)) throw fail('Horarios: la hora de cierre tiene que ser después de la de apertura');
    return { dia, desde, hasta };
  });
  // Sin franjas encimadas en el mismo día
  for (let d = 0; d < 7; d++) {
    const del = out.filter((h) => h.dia === d).sort((a, b) => minutos(a.desde) - minutos(b.desde));
    for (let i = 1; i < del.length; i++) if (minutos(del[i].desde) < minutos(del[i - 1].hasta)) throw fail('Horarios: hay dos franjas encimadas el mismo día');
  }
  return out;
}

async function guardarProfesional(datos, id = null, conn = pool) {
  const nombre = String(datos.nombre ?? '').trim();
  if (id === null || datos.nombre !== undefined) {
    if (!nombre || nombre.length > 100) throw fail('Nombre del profesional: entre 1 y 100 caracteres');
  }
  const color = datos.color === undefined ? undefined : (datos.color && /^#[0-9a-f]{6}$/i.test(datos.color) ? datos.color : null);
  const horarios = datos.horarios === undefined ? undefined : validarHorarios(datos.horarios);
  const userId = datos.user_id === undefined ? undefined : (datos.user_id ? Number(datos.user_id) : null);
  if (id === null) {
    const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM ag_profesionales');
    const [r] = await conn.execute('INSERT INTO ag_profesionales (nombre, user_id, color, orden) VALUES (?, ?, ?, ?)',
      [nombre, userId ?? null, color || COLORES[Number(n) % COLORES.length], Number(n)]);
    id = r.insertId;
  } else {
    const [[ya]] = await conn.execute('SELECT id FROM ag_profesionales WHERE id = ?', [id]);
    if (!ya) throw fail('Profesional inexistente', 404);
    const sets = []; const vals = [];
    if (datos.nombre !== undefined) { sets.push('nombre = ?'); vals.push(nombre); }
    if (color !== undefined) { sets.push('color = ?'); vals.push(color); }
    if (userId !== undefined) { sets.push('user_id = ?'); vals.push(userId); }
    if (datos.activo !== undefined) { sets.push('activo = ?'); vals.push(datos.activo ? 1 : 0); }
    if (datos.orden !== undefined) { sets.push('orden = ?'); vals.push(Number(datos.orden) || 0); }
    if (sets.length) await conn.execute(`UPDATE ag_profesionales SET ${sets.join(', ')} WHERE id = ?`, [...vals, id]);
  }
  if (horarios !== undefined) {
    await conn.execute('DELETE FROM ag_horarios WHERE profesional_id = ?', [id]);
    for (const h of horarios) await conn.execute('INSERT INTO ag_horarios (profesional_id, dia, desde, hasta) VALUES (?, ?, ?, ?)', [id, h.dia, h.desde, h.hasta]);
  }
  if (Array.isArray(datos.servicios)) {
    await conn.execute('DELETE FROM ag_servicio_profesional WHERE profesional_id = ?', [id]);
    for (const sid of [...new Set(datos.servicios.map(Number))].filter((x) => x > 0)) {
      await conn.execute('INSERT IGNORE INTO ag_servicio_profesional (servicio_id, profesional_id) SELECT id, ? FROM ag_servicios WHERE id = ?', [id, sid]);
    }
  }
  return (await profesionales({ incluirInactivos: true }, conn)).find((p) => p.id === id);
}

// ---------- servicios ----------
async function servicios({ incluirInactivos = false } = {}, conn = pool) {
  const [rows] = await conn.query(`SELECT * FROM ag_servicios ${incluirInactivos ? '' : 'WHERE activo = 1'} ORDER BY orden, id`);
  if (!rows.length) return [];
  const [sp] = await conn.query('SELECT servicio_id, profesional_id FROM ag_servicio_profesional WHERE servicio_id IN (?)', [rows.map((r) => r.id)]);
  return rows.map((r) => ({
    id: r.id, nombre: r.nombre, descripcion: r.descripcion, duracion_min: r.duracion_min, precio: num(r.precio), buffer_min: r.buffer_min,
    indicaciones: r.indicaciones, sena_monto: num(r.sena_monto), volver_dias: r.volver_dias, activo: !!r.activo, orden: r.orden,
    profesionales: sp.filter((x) => x.servicio_id === r.id).map((x) => x.profesional_id),
  }));
}

async function servicio(id, conn = pool) {
  return (await servicios({ incluirInactivos: true }, conn)).find((x) => x.id === Number(id)) || null;
}

function validarServicio(d, nuevo) {
  const out = {};
  if (nuevo || d.nombre !== undefined) {
    const n = String(d.nombre ?? '').trim();
    if (!n || n.length > 120) throw fail('Nombre del servicio: entre 1 y 120 caracteres');
    out.nombre = n;
  }
  const entero = (k, min, max, msg) => {
    if (d[k] === undefined) return;
    const v = Number(d[k]);
    if (!Number.isInteger(v) || v < min || v > max) throw fail(msg);
    out[k] = v;
  };
  entero('duracion_min', 5, 720, 'Duración: entre 5 y 720 minutos');
  if (nuevo && out.duracion_min === undefined) out.duracion_min = 30;
  entero('buffer_min', 0, 240, 'Tiempo entre turnos: entre 0 y 240 minutos');
  entero('orden', 0, 10000, 'Orden inválido');
  const plata = (k, msg) => {
    if (d[k] === undefined) return;
    if (d[k] === null || d[k] === '') { out[k] = null; return; }
    const v = Math.round(Number(d[k]) * 100) / 100;
    if (!Number.isFinite(v) || v < 0 || v > 1e9) throw fail(msg);
    out[k] = v;
  };
  plata('precio', 'Precio: un importe en pesos (vacío = a consultar)');
  plata('sena_monto', 'Seña: un importe en pesos (vacío = no pide seña)');
  if (out.sena_monto === 0) out.sena_monto = null;
  if (d.volver_dias !== undefined) {
    if (d.volver_dias === null || d.volver_dias === '' || Number(d.volver_dias) === 0) out.volver_dias = null;
    else entero('volver_dias', 1, 730, '"Volvé": entre 1 y 730 días');
  }
  for (const [k, max] of [['descripcion', 300], ['indicaciones', 500]]) {
    if (d[k] === undefined) continue;
    const v = d[k] === null ? '' : String(d[k]).trim();
    if (v.length > max) throw fail(`${k}: hasta ${max} caracteres`);
    out[k] = v || null;
  }
  if (d.activo !== undefined) out.activo = d.activo ? 1 : 0;
  return out;
}

async function guardarServicio(datos, id = null, conn = pool) {
  const v = validarServicio(datos || {}, id === null);
  if (id === null) {
    const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM ag_servicios');
    if (v.orden === undefined) v.orden = Number(n);
    const cols = Object.keys(v);
    const [r] = await conn.execute(`INSERT INTO ag_servicios (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => v[c]));
    id = r.insertId;
  } else {
    const [[ya]] = await conn.execute('SELECT id FROM ag_servicios WHERE id = ?', [id]);
    if (!ya) throw fail('Servicio inexistente', 404);
    const cols = Object.keys(v);
    if (cols.length) await conn.execute(`UPDATE ag_servicios SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => v[c]), id]);
  }
  if (Array.isArray(datos.profesionales)) {
    await conn.execute('DELETE FROM ag_servicio_profesional WHERE servicio_id = ?', [id]);
    for (const pid of [...new Set(datos.profesionales.map(Number))].filter((x) => x > 0)) {
      await conn.execute('INSERT IGNORE INTO ag_servicio_profesional (servicio_id, profesional_id) SELECT ?, id FROM ag_profesionales WHERE id = ?', [id, pid]);
    }
  }
  return servicio(id, conn);
}

// ---------- bloqueos (vacaciones, ausencias, cierres) ----------
async function bloqueos({ desde = null, hasta = null, profesionalId = null } = {}, conn = pool) {
  const where = []; const vals = [];
  if (desde) { where.push('hasta > ?'); vals.push(desde); }
  if (hasta) { where.push('desde < ?'); vals.push(hasta); }
  if (profesionalId) { where.push('(profesional_id = ? OR profesional_id IS NULL)'); vals.push(profesionalId); }
  const [rows] = await conn.execute(`SELECT * FROM ag_bloqueos ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY desde LIMIT 1000`, vals);
  return rows.map((b) => ({ ...b, desde: texto(b.desde), hasta: texto(b.hasta) }));
}

async function crearBloqueo(d, conn = pool) {
  const tipo = ['vacaciones', 'bloqueo', 'cierre'].includes(d.tipo) ? d.tipo : 'bloqueo';
  // Vacaciones y cierres por día completo: 'YYYY-MM-DD' -> desde 00:00 hasta el día siguiente 00:00
  const desde = FECHA_RE.test(String(d.desde || '')) ? `${d.desde} 00:00:00` : texto(d.desde);
  const hasta = FECHA_RE.test(String(d.hasta || '')) ? `${require('./tiempo').sumarDias(d.hasta, 1)} 00:00:00` : texto(d.hasta);
  if (!desde || !hasta) throw fail('Bloqueo: desde y hasta (fecha o fecha y hora)');
  if (hasta <= desde) throw fail('Bloqueo: "hasta" tiene que ser después de "desde"');
  if (Date.parse(hasta.replace(' ', 'T') + 'Z') - Date.parse(desde.replace(' ', 'T') + 'Z') > 400 * 86400000) throw fail('Bloqueo: como mucho 400 días');
  const profesionalId = d.profesional_id ? Number(d.profesional_id) : null;
  const motivo = d.motivo ? String(d.motivo).trim().slice(0, 150) : null;
  const [r] = await conn.execute('INSERT INTO ag_bloqueos (profesional_id, tipo, desde, hasta, motivo) VALUES (?, ?, ?, ?, ?)',
    [profesionalId, tipo, desde, hasta, motivo]);
  return { id: r.insertId, profesional_id: profesionalId, tipo, desde, hasta, motivo };
}

async function borrarBloqueo(id, conn = pool) {
  const [r] = await conn.execute('DELETE FROM ag_bloqueos WHERE id = ?', [id]);
  if (!r.affectedRows) throw fail('Bloqueo inexistente', 404);
}

module.exports = {
  profesionales, guardarProfesional, servicios, servicio, guardarServicio, bloqueos, crearBloqueo, borrarBloqueo, validarHorarios, COLORES,
};
