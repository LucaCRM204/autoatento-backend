/**
 * Ajustes globales de PymeAtenta (tabla `ajustes` de la base de control) y
 * planes (tabla `planes`). Los edita el superadmin desde el panel.
 *
 *   ia_tope_global_usd     tope de gasto de IA por mes sumando todos los tenants (vacío = sin tope)
 *   ia_mensaje_derivacion  lo que manda el bot cuando la IA no puede responder
 *   ia_paquetes            catálogo de paquetes extra [{ respuestas, precio }]
 *   moneda                 moneda en la que cobra PymeAtenta (para el reporte)
 *   cotizacion_usd         cuántas unidades de esa moneda vale 1 USD (para comparar costo y precio)
 */
const { getControlPool } = require('../tenancy/control');

const DEFAULTS = {
  ia_tope_global_usd: null,
  ia_mensaje_derivacion: 'Gracias, en breve te escribe una persona del equipo.',
  ia_paquetes: [{ respuestas: 500, precio: 0 }, { respuestas: 1000, precio: 0 }, { respuestas: 2500, precio: 0 }],
  moneda: 'ARS',
  cotizacion_usd: null,
};
const RESPUESTAS_DEFAULT = 1000;

function err(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

const numeroONull = (v, nombre, max) => {
  if (v === null || v === '' || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > max) throw err(`${nombre}: tiene que ser un número entre 0 y ${max}`);
  return n;
};

const VALIDAR = {
  ia_tope_global_usd: (v) => numeroONull(v, 'Tope global de IA (USD)', 1e6),
  cotizacion_usd: (v) => numeroONull(v, 'Cotización del dólar', 1e7),
  ia_mensaje_derivacion: (v) => {
    const s = String(v ?? '').trim();
    if (s.length < 5 || s.length > 500) throw err('El mensaje de derivación tiene que tener entre 5 y 500 caracteres');
    return s;
  },
  moneda: (v) => {
    const s = String(v ?? '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(s)) throw err('Moneda: código de 3 letras (ARS, USD, UYU...)');
    return s;
  },
  ia_paquetes: (v) => {
    if (!Array.isArray(v) || v.length > 10) throw err('Paquetes: una lista de hasta 10');
    return v.map((p, i) => {
      const respuestas = Number(p?.respuestas);
      const precio = Number(p?.precio);
      if (!Number.isInteger(respuestas) || respuestas < 1 || respuestas > 1e6) throw err(`Paquete ${i + 1}: cantidad de respuestas inválida`);
      if (!Number.isFinite(precio) || precio < 0 || precio > 1e9) throw err(`Paquete ${i + 1}: precio inválido`);
      return { respuestas, precio };
    });
  },
};

let cache = null;
let cacheAt = 0;
const TTL = 15_000;

async function todos() {
  if (cache && Date.now() - cacheAt < TTL) return cache;
  const [rows] = await getControlPool().query('SELECT clave, valor FROM ajustes');
  const out = { ...DEFAULTS };
  for (const r of rows) {
    if (!(r.clave in DEFAULTS)) continue;
    try { out[r.clave] = r.valor === null ? null : JSON.parse(r.valor); } catch { /* valor roto: queda el default */ }
  }
  cache = out;
  cacheAt = Date.now();
  return out;
}

async function get(clave) {
  return (await todos())[clave];
}

/** Guarda solo las claves conocidas, validadas. Devuelve todos los ajustes. */
async function guardar(cambios) {
  if (!cambios || typeof cambios !== 'object' || Array.isArray(cambios)) throw err('Mandá los ajustes como objeto');
  const filas = [];
  for (const [k, v] of Object.entries(cambios)) {
    if (!VALIDAR[k]) throw err(`Ajuste desconocido: ${k}`);
    filas.push([k, JSON.stringify(VALIDAR[k](v))]);
  }
  for (const [k, v] of filas) {
    await getControlPool().execute(
      'INSERT INTO ajustes (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', [k, v]);
  }
  invalidar();
  return todos();
}

// ---------- planes ----------
let planesCache = null;
let planesAt = 0;

async function planes() {
  if (planesCache && Date.now() - planesAt < TTL) return planesCache;
  const [rows] = await getControlPool().query(
    "SELECT plan, nombre, precio_mensual, ia_respuestas_mes, usuarios_incluidos, precio_usuario_extra FROM planes ORDER BY FIELD(plan, 'bot', 'crm', 'pack', 'esencial', 'pro', 'arm'), plan");
  planesCache = rows.map((r) => ({
    ...r, precio_mensual: Number(r.precio_mensual), ia_respuestas_mes: Number(r.ia_respuestas_mes),
    usuarios_incluidos: r.usuarios_incluidos === null ? null : Number(r.usuarios_incluidos), precio_usuario_extra: Number(r.precio_usuario_extra || 0),
  }));
  planesAt = Date.now();
  return planesCache;
}

async function plan(clave) {
  return (await planes()).find((p) => p.plan === clave) || { plan: clave, nombre: clave, precio_mensual: 0, ia_respuestas_mes: RESPUESTAS_DEFAULT, usuarios_incluidos: null, precio_usuario_extra: 0 };
}

async function guardarPlan(clave, cambios) {
  const actual = (await planes()).find((p) => p.plan === clave);
  if (!actual) {
    const e = err('Plan inexistente');
    e.status = 404;
    throw e;
  }
  const nombre = cambios.nombre === undefined ? actual.nombre : String(cambios.nombre).trim();
  if (!nombre || nombre.length > 60) throw err('Nombre del plan: entre 1 y 60 caracteres');
  const precio = cambios.precio_mensual === undefined ? actual.precio_mensual : Number(cambios.precio_mensual);
  if (!Number.isFinite(precio) || precio < 0 || precio > 1e9) throw err('Precio mensual inválido');
  const cupo = cambios.ia_respuestas_mes === undefined ? actual.ia_respuestas_mes : Number(cambios.ia_respuestas_mes);
  if (!Number.isInteger(cupo) || cupo < 0 || cupo > 1e7) throw err('Respuestas de IA por mes: un número entero entre 0 y 10.000.000');
  const incl = cambios.usuarios_incluidos === undefined ? actual.usuarios_incluidos
    : (cambios.usuarios_incluidos === null || cambios.usuarios_incluidos === '' ? null : Number(cambios.usuarios_incluidos));
  if (incl !== null && (!Number.isInteger(incl) || incl < 0 || incl > 10000)) throw err('Usuarios incluidos: un número entero (vacío = sin límite)');
  const extra = cambios.precio_usuario_extra === undefined ? actual.precio_usuario_extra : Number(cambios.precio_usuario_extra);
  if (!Number.isFinite(extra) || extra < 0 || extra > 1e9) throw err('Precio por usuario extra inválido');
  await getControlPool().execute('UPDATE planes SET nombre = ?, precio_mensual = ?, ia_respuestas_mes = ?, usuarios_incluidos = ?, precio_usuario_extra = ? WHERE plan = ?',
    [nombre, precio, cupo, incl, extra, clave]);
  invalidar();
  return plan(clave);
}

function invalidar() {
  cache = null;
  planesCache = null;
}

module.exports = { todos, get, guardar, planes, plan, guardarPlan, invalidar, DEFAULTS, RESPUESTAS_DEFAULT };
