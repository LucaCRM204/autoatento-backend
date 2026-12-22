/**
 * Ajustes globales de la plataforma (tabla `ajustes` de la base de control).
 * Los edita el superadmin desde el panel (IA). Control de consumo, sin precios.
 *
 *   ia_tope_global_usd        tope de gasto de IA por mes sumando todos los CRMs (vacío = sin tope)
 *   ia_mensaje_derivacion     lo que manda el bot cuando la IA no puede responder
 *   ia_respuestas_mes_default respuestas de IA por mes de cada CRM que no tiene un límite propio
 *   ia_paquetes               cantidades sugeridas para habilitar respuestas extra [{ respuestas }]
 */
const { getControlPool } = require('../tenancy/control');

const DEFAULTS = {
  ia_tope_global_usd: null,
  ia_mensaje_derivacion: 'Gracias, en breve te escribe una persona del equipo.',
  ia_respuestas_mes_default: 1000,
  ia_paquetes: [{ respuestas: 500 }, { respuestas: 1000 }, { respuestas: 2500 }],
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

const entero = (v, nombre, min, max) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw err(`${nombre}: un número entero entre ${min} y ${max}`);
  return n;
};

const VALIDAR = {
  ia_tope_global_usd: (v) => numeroONull(v, 'Tope global de IA (USD)', 1e6),
  ia_respuestas_mes_default: (v) => entero(v, 'Respuestas de IA por mes', 0, 1e7),
  ia_mensaje_derivacion: (v) => {
    const s = String(v ?? '').trim();
    if (s.length < 5 || s.length > 500) throw err('El mensaje de derivación tiene que tener entre 5 y 500 caracteres');
    return s;
  },
  ia_paquetes: (v) => {
    if (!Array.isArray(v) || v.length > 10) throw err('Paquetes: una lista de hasta 10');
    return v.map((p, i) => {
      const respuestas = Number(p?.respuestas);
      if (!Number.isInteger(respuestas) || respuestas < 1 || respuestas > 1e6) throw err(`Paquete ${i + 1}: cantidad de respuestas inválida`);
      return { respuestas };
    });
  },
};

let cache = null;
let cacheAt = 0;
const TTL = 15_000;

/** conn: la conexión que ya tiene tomada quien llama (transacción), para no pedirle otra al pool. */
async function todos(conn = null) {
  if (cache && Date.now() - cacheAt < TTL) return cache;
  const [rows] = await (conn || getControlPool()).query('SELECT clave, valor FROM ajustes');
  const out = { ...DEFAULTS };
  for (const r of rows) {
    if (!(r.clave in DEFAULTS)) continue;
    try { out[r.clave] = r.valor === null ? null : JSON.parse(r.valor); } catch { /* valor roto: queda el default */ }
  }
  cache = out;
  cacheAt = Date.now();
  return out;
}

async function get(clave, conn = null) {
  return (await todos(conn))[clave];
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

function invalidar() {
  cache = null;
}

module.exports = { todos, get, guardar, invalidar, DEFAULTS, RESPUESTAS_DEFAULT };
