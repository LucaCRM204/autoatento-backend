/**
 * Asistente de alta de Atiendex (15 minutos): rubro -> servicios de la plantilla (editables) ->
 * profesionales y horarios -> conectar WhatsApp con QR -> probar el bot -> listo.
 * Acá: lo que guarda cada paso. El paso en el que quedó vive en ag_ajustes.alta.
 */
const pool = require('../../db');
const config = require('./config');
const catalogo = require('./catalogo');
const plantillas = require('./plantillas');

const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** Al crear la cuenta desde el panel: deja elegido el rubro (si vino) y el nombre del recepcionista. */
async function inicial(rubro = null) {
  const p = rubro ? plantillas.de(rubro) : null;
  if (p) {
    await config.guardar('negocio', { rubro: p.key, es_salud: p.es_salud });
    await config.guardar('bot', { nombre: p.bot });
    await config.guardar('alta', { paso: 'servicios' });
  }
  return estado();
}

async function estado() {
  const [alta, negocio, servs, profs] = await Promise.all([config.get('alta'), config.get('negocio'), catalogo.servicios(), catalogo.profesionales()]);
  return { ...alta, rubro: negocio.rubro, servicios: servs.length, profesionales: profs.length };
}

/** Paso 1: rubro. Devuelve la plantilla para que el dueño la edite. */
async function elegirRubro(rubro) {
  const p = plantillas.de(rubro);
  if (!p) throw fail('Rubro desconocido');
  await config.guardar('negocio', { rubro: p.key, es_salud: p.es_salud });
  const bot = await config.get('bot');
  if (!bot.nombre || bot.nombre === config.DEFAULTS.bot.nombre) await config.guardar('bot', { nombre: p.bot });
  await config.guardar('alta', { paso: 'servicios' });
  return p;
}

/**
 * Paso 2: servicios (la plantilla editada). servicios: [{ nombre, duracion_min, precio, buffer_min, indicaciones, sena_monto, volver_dias }]
 * Reemplaza los servicios que no tienen turnos y agrega los nuevos.
 */
async function guardarServicios(servicios) {
  if (!Array.isArray(servicios) || !servicios.length || servicios.length > 60) throw fail('Cargá entre 1 y 60 servicios');
  const actuales = await catalogo.servicios({ incluirInactivos: true });
  const creados = [];
  for (const [i, s] of servicios.entries()) {
    const datos = { ...s, orden: i, activo: true };
    const existente = s.id ? actuales.find((x) => x.id === Number(s.id)) : actuales.find((x) => x.nombre.toLowerCase() === String(s.nombre || '').trim().toLowerCase());
    creados.push(await catalogo.guardarServicio(datos, existente ? existente.id : null));
  }
  // Los que ya no están: se desactivan (no se borran, por los turnos viejos)
  const ids = new Set(creados.map((x) => x.id));
  for (const s of actuales) if (!ids.has(s.id) && s.activo) await catalogo.guardarServicio({ activo: false }, s.id);
  // Profesionales que ya existían: hacen todos los servicios nuevos
  for (const p of await catalogo.profesionales()) {
    await catalogo.guardarProfesional({ servicios: [...new Set([...p.servicios, ...creados.map((x) => x.id)])] }, p.id);
  }
  await config.guardar('alta', { paso: 'equipo' });
  return creados;
}

/**
 * Paso 3: profesionales con su horario. profesionales: [{ id?, nombre, horarios: [{dia, desde, hasta}], servicios?: [ids] }]
 * Sin servicios explícitos, cada profesional hace todos los servicios activos.
 */
async function guardarEquipo(profesionales, { maxProfesionales = null } = {}) {
  if (!Array.isArray(profesionales) || !profesionales.length) throw fail('Cargá al menos un profesional');
  if (maxProfesionales !== null && profesionales.length > maxProfesionales) throw fail(`Tu plan incluye hasta ${maxProfesionales} profesional${maxProfesionales === 1 ? '' : 'es'}`);
  const servs = await catalogo.servicios();
  const out = [];
  for (const p of profesionales) {
    out.push(await catalogo.guardarProfesional({
      nombre: p.nombre, horarios: p.horarios || [], servicios: Array.isArray(p.servicios) && p.servicios.length ? p.servicios : servs.map((s) => s.id),
      ...(p.color ? { color: p.color } : {}),
    }, p.id ? Number(p.id) : null));
  }
  await config.guardar('alta', { paso: 'whatsapp' });
  return out;
}

async function marcarPaso(paso) {
  return config.guardar('alta', { paso, ...(paso === 'listo' ? { completa: true } : {}) });
}

/**
 * Borra los turnos, clientes y charlas de prueba (teléfonos 549110000…) que dejó "Probar el bot".
 * telefono: solo las pruebas de ese teléfono (cada usuario prueba con el suyo); sin él, todas.
 * Las charlas se borran aunque no haya cliente (por ejemplo, si solo se preguntaron precios).
 */
async function borrarPruebas({ telefono = null } = {}) {
  const pref = require('../casa/config').PREFIJO_PRUEBA;
  const [cl] = telefono
    ? await pool.query('SELECT id FROM ag_clientes WHERE es_prueba = 1 AND telefono = ?', [telefono])
    : await pool.query('SELECT id FROM ag_clientes WHERE es_prueba = 1');
  const ids = cl.map((c) => c.id);
  if (ids.length) {
    await pool.query('DELETE FROM ag_espera WHERE cliente_id IN (?)', [ids]);
    await pool.query('DELETE FROM ag_turnos WHERE cliente_id IN (?)', [ids]);
    await pool.query('DELETE FROM ag_clientes WHERE id IN (?)', [ids]);
  }
  const [w, p] = telefono ? ['phone = ?', telefono] : ['phone LIKE ?', `${pref}%`];
  await pool.query(`DELETE FROM ag_cola WHERE ${w.replace('phone', 'telefono')}`, [p]);
  const [m] = await pool.query(`DELETE FROM wa_messages WHERE ${w}`, [p]);
  await pool.query(`DELETE FROM wa_conversations WHERE ${w}`, [p]);
  return { clientes: ids.length, mensajes: m.affectedRows || 0 };
}

module.exports = { inicial, estado, elegirRubro, guardarServicios, guardarEquipo, marcarPaso, borrarPruebas };
