/**
 * Ajustes globales de Sando Call (tabla `ajustes` de la base de control) y
 * planes (tabla `planes`). Los edita el superadmin desde el panel.
 *
 *   ia_tope_global_usd     tope de gasto de IA por mes sumando todos los tenants (vacío = sin tope)
 *   ia_mensaje_derivacion  lo que manda el bot cuando la IA no puede responder
 *   ia_paquetes            catálogo de paquetes extra [{ respuestas, precio }]
 *   moneda                 moneda en la que cobra Sando Call (para el reporte)
 *   cotizacion_usd         cuántas unidades de esa moneda vale 1 USD (para comparar costo y precio)
 */
const { getControlPool } = require('../tenancy/control');

const DEFAULTS = {
  ia_tope_global_usd: null,
  ia_mensaje_derivacion: 'Gracias, en breve te escribe una persona del equipo.',
  ia_paquetes: [{ respuestas: 500, precio: 0 }, { respuestas: 1000, precio: 0 }, { respuestas: 2500, precio: 0 }],
  moneda: 'ARS',
  cotizacion_usd: null,
  // ---- cobranzas ----
  bloque_conversaciones: 200, // conversaciones por bloque de excedente
  bloque_precio: 20000, // precio del bloque (se cobra en el próximo abono)
  bloques_max_mes: 3, // tope de seguridad: después de estos bloques, el bot deriva las conversaciones nuevas
  vencimiento_dias: 5, // días corridos desde la fecha del cobro
  mora_recargo_pct: 5, // recargo por mora, una sola vez por cobro
  mora_dias_sin_ia: 10, // desde el vencimiento: el bot deja de usar IA
  mora_dias_solo_lectura: 20, // el CRM queda en solo lectura
  mora_dias_baja: 45, // baja (con exportación)
  setup_descuento_pct: 25, // descuento por pagar el 100 % del setup (oferta vigente)
  transferencia: { titular: '', cuit: '', banco: '', cbu: '', cvu: '', alias: '' },
  monotributo_categoria: 'H',
  monotributo_topes: { F: 45151659, G: 53995798, H: 81924660 }, // ingresos brutos anuales, desde agosto 2026
  monotributo_topes_desde: '2026-08',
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
const plata = (v, nombre) => {
  const n = Math.round(Number(v) * 100) / 100;
  if (!Number.isFinite(n) || n < 0 || n > 1e10) throw err(`${nombre}: un importe en pesos`);
  return n;
};

const VALIDAR = {
  bloque_conversaciones: (v) => entero(v, 'Conversaciones por bloque', 1, 100000),
  bloque_precio: (v) => plata(v, 'Precio del bloque'),
  bloques_max_mes: (v) => entero(v, 'Bloques por mes', 0, 50),
  vencimiento_dias: (v) => entero(v, 'Días para el vencimiento', 0, 60),
  mora_recargo_pct: (v) => { const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > 50) throw err('Recargo por mora: entre 0 y 50 %'); return n; },
  mora_dias_sin_ia: (v) => entero(v, 'Días hasta cortar la IA', 1, 365),
  mora_dias_solo_lectura: (v) => entero(v, 'Días hasta solo lectura', 1, 365),
  mora_dias_baja: (v) => entero(v, 'Días hasta la baja', 1, 730),
  setup_descuento_pct: (v) => { const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > 90) throw err('Descuento del setup: entre 0 y 90 %'); return n; },
  transferencia: (v) => {
    if (!v || typeof v !== 'object') throw err('Datos de transferencia: mandá un objeto');
    const out = {};
    for (const k of ['titular', 'cuit', 'banco', 'cbu', 'cvu', 'alias']) out[k] = String(v[k] ?? '').trim().slice(0, 100);
    for (const k of ['cbu', 'cvu']) if (out[k] && !/^\d{22}$/.test(out[k])) throw err(`${k.toUpperCase()}: 22 números`);
    if (out.alias && !/^[A-Za-z0-9.-]{6,20}$/.test(out.alias)) throw err('Alias: de 6 a 20 letras, números, puntos o guiones');
    return out;
  },
  monotributo_categoria: (v) => {
    const s = String(v ?? '').trim().toUpperCase();
    if (!/^[A-K]$/.test(s)) throw err('Categoría de monotributo: una letra de la A a la K');
    return s;
  },
  monotributo_topes: (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw err('Topes de monotributo: { categoría: importe }');
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (!/^[A-K]$/.test(k)) throw err(`Categoría inválida: ${k}`);
      out[k] = plata(x, `Tope de la categoría ${k}`);
    }
    return out;
  },
  monotributo_topes_desde: (v) => {
    const s = String(v ?? '').trim();
    if (!/^\d{4}-\d{2}$/.test(s)) throw err('Vigencia de los topes: YYYY-MM');
    return s;
  },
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

// ---------- planes ----------
let planesCache = null;
let planesAt = 0;

async function planes(conn = null) {
  if (planesCache && Date.now() - planesAt < TTL) return planesCache;
  const [rows] = await (conn || getControlPool()).query(
    `SELECT plan, nombre, producto, precio_mensual, ia_respuestas_mes, conversaciones_mes, usuarios_incluidos, precio_usuario_extra,
            profesionales_incluidos, precio_profesional_extra, prueba_dias, por_usuario, precio_usuario_volumen, usuarios_volumen_desde
       FROM planes ORDER BY FIELD(plan, 'bot', 'crm', 'pack', 'atx_solo', 'atx_equipo', 'atx_centro', 'esencial', 'pro', 'arm'), plan`);
  planesCache = rows.map((r) => ({
    ...r, precio_mensual: Number(r.precio_mensual), ia_respuestas_mes: Number(r.ia_respuestas_mes),
    conversaciones_mes: r.conversaciones_mes === null || r.conversaciones_mes === undefined ? null : Number(r.conversaciones_mes),
    usuarios_incluidos: r.usuarios_incluidos === null ? null : Number(r.usuarios_incluidos), precio_usuario_extra: Number(r.precio_usuario_extra || 0),
    producto: r.producto || 'crm',
    profesionales_incluidos: r.profesionales_incluidos === null || r.profesionales_incluidos === undefined ? null : Number(r.profesionales_incluidos),
    precio_profesional_extra: Number(r.precio_profesional_extra || 0),
    prueba_dias: Number(r.prueba_dias || 0),
    // Abono por usuario: precio_mensual es el precio por usuario activo; desde usuarios_volumen_desde, todos a precio_usuario_volumen
    por_usuario: !!Number(r.por_usuario || 0),
    precio_usuario_volumen: r.precio_usuario_volumen === null || r.precio_usuario_volumen === undefined ? null : Number(r.precio_usuario_volumen),
    usuarios_volumen_desde: r.usuarios_volumen_desde === null || r.usuarios_volumen_desde === undefined ? null : Number(r.usuarios_volumen_desde),
  }));
  planesAt = Date.now();
  return planesCache;
}

async function plan(clave) {
  return (await planes()).find((p) => p.plan === clave) || {
    plan: clave, nombre: clave, producto: 'crm', precio_mensual: 0, ia_respuestas_mes: RESPUESTAS_DEFAULT, conversaciones_mes: null, usuarios_incluidos: null,
    precio_usuario_extra: 0, profesionales_incluidos: null, precio_profesional_extra: 0, prueba_dias: 0,
    por_usuario: false, precio_usuario_volumen: null, usuarios_volumen_desde: null,
  };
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
  const conv = cambios.conversaciones_mes === undefined ? actual.conversaciones_mes
    : (cambios.conversaciones_mes === null || cambios.conversaciones_mes === '' ? null : Number(cambios.conversaciones_mes));
  if (conv !== null && (!Number.isInteger(conv) || conv < 0 || conv > 1e7)) throw err('Conversaciones por mes: un número entero (vacío = el plan no trae bot)');
  const cupo = cambios.ia_respuestas_mes === undefined ? actual.ia_respuestas_mes : Number(cambios.ia_respuestas_mes);
  if (!Number.isInteger(cupo) || cupo < 0 || cupo > 1e7) throw err('Respuestas de IA por mes: un número entero entre 0 y 10.000.000');
  const incl = cambios.usuarios_incluidos === undefined ? actual.usuarios_incluidos
    : (cambios.usuarios_incluidos === null || cambios.usuarios_incluidos === '' ? null : Number(cambios.usuarios_incluidos));
  if (incl !== null && (!Number.isInteger(incl) || incl < 0 || incl > 10000)) throw err('Usuarios incluidos: un número entero (vacío = sin límite)');
  const extra = cambios.precio_usuario_extra === undefined ? actual.precio_usuario_extra : Number(cambios.precio_usuario_extra);
  if (!Number.isFinite(extra) || extra < 0 || extra > 1e9) throw err('Precio por usuario extra inválido');
  const prof = cambios.profesionales_incluidos === undefined ? actual.profesionales_incluidos
    : (cambios.profesionales_incluidos === null || cambios.profesionales_incluidos === '' ? null : Number(cambios.profesionales_incluidos));
  if (prof !== null && (!Number.isInteger(prof) || prof < 0 || prof > 10000)) throw err('Profesionales incluidos: un número entero (vacío = sin límite)');
  const profExtra = cambios.precio_profesional_extra === undefined ? actual.precio_profesional_extra : Number(cambios.precio_profesional_extra);
  if (!Number.isFinite(profExtra) || profExtra < 0 || profExtra > 1e9) throw err('Precio por profesional extra inválido');
  const prueba = cambios.prueba_dias === undefined ? actual.prueba_dias : Number(cambios.prueba_dias || 0);
  if (!Number.isInteger(prueba) || prueba < 0 || prueba > 365) throw err('Días de prueba gratis: un número entero entre 0 y 365');
  const porUsuario = cambios.por_usuario === undefined ? actual.por_usuario : !!cambios.por_usuario;
  const vacio = (v) => v === null || v === '';
  const vol = cambios.precio_usuario_volumen === undefined ? actual.precio_usuario_volumen
    : (vacio(cambios.precio_usuario_volumen) ? null : Number(cambios.precio_usuario_volumen));
  if (vol !== null && (!Number.isFinite(vol) || vol < 0 || vol > 1e9)) throw err('Precio por usuario por volumen inválido (vacío = sin precio por volumen)');
  const desde = cambios.usuarios_volumen_desde === undefined ? actual.usuarios_volumen_desde
    : (vacio(cambios.usuarios_volumen_desde) ? null : Number(cambios.usuarios_volumen_desde));
  if (desde !== null && (!Number.isInteger(desde) || desde < 2 || desde > 10000)) throw err('Precio por volumen desde: un número entero de usuarios (2 o más)');
  if (porUsuario && (vol === null) !== (desde === null)) throw err('Para el precio por volumen cargá el precio y desde cuántos usuarios (o dejá los dos vacíos)');
  await getControlPool().execute(
    `UPDATE planes SET nombre = ?, precio_mensual = ?, ia_respuestas_mes = ?, conversaciones_mes = ?, usuarios_incluidos = ?, precio_usuario_extra = ?,
            profesionales_incluidos = ?, precio_profesional_extra = ?, prueba_dias = ?, por_usuario = ?, precio_usuario_volumen = ?, usuarios_volumen_desde = ?
      WHERE plan = ?`,
    [nombre, precio, cupo, conv, porUsuario ? null : incl, porUsuario ? 0 : extra, prof, profExtra, prueba, porUsuario ? 1 : 0, vol, desde, clave]);
  invalidar();
  return plan(clave);
}

function invalidar() {
  cache = null;
  planesCache = null;
}

/**
 * Abono de un plan por usuario: cuánto paga cada usuario activo este mes.
 *   precioAcordado: el abono acordado con el cliente (si tiene), que pisa el precio por usuario (y el de volumen).
 * -> { usuarios, unitario, volumen } (usuarios mínimo 1: la cuenta siempre tiene al dueño)
 */
function abonoPorUsuario(plan, activos, precioAcordado = null) {
  const usuarios = Math.max(1, Number(activos) || 0);
  if (precioAcordado !== null && precioAcordado !== undefined) return { usuarios, unitario: Number(precioAcordado), volumen: false };
  const volumen = plan.precio_usuario_volumen !== null && plan.usuarios_volumen_desde !== null && usuarios >= plan.usuarios_volumen_desde;
  return { usuarios, unitario: volumen ? Number(plan.precio_usuario_volumen) : Number(plan.precio_mensual), volumen };
}

module.exports = { todos, get, guardar, planes, plan, guardarPlan, invalidar, abonoPorUsuario, DEFAULTS, RESPUESTAS_DEFAULT };
