/**
 * Configuración del Llamador IA de una cuenta (la carga el superadmin; tenants.config.llamador):
 *   proveedor          'retell' (detrás de services/llamador/proveedores)
 *   numeros_salientes  números de la cuenta habilitados como caller ID (549..., 54...)
 *   voces              [{ id, nombre }] voces que puede elegir la cuenta (id del proveedor)
 *   tope_usd_mes       tope de gasto mensual: al llegar, se cortan las campañas (0/null = sin llamadas)
 *   modo_prueba        true = solo se llama a los números de prueba (default: true)
 *   numeros_prueba     números a los que se puede llamar en modo prueba
 *   max_simultaneas    techo de llamadas simultáneas para la cuenta
 * Ninguna clave va acá: las del proveedor son variables de entorno (ver proveedores/).
 */
const tel = require('./telefono');

const DEFAULT = Object.freeze({
  proveedor: 'retell', numeros_salientes: [], voces: [], tope_usd_mes: 0, modo_prueba: true, numeros_prueba: [], max_simultaneas: 3,
});

function leer(tenant) {
  const c = tenant?.config?.llamador || {};
  return {
    ...DEFAULT,
    ...c,
    numeros_salientes: Array.isArray(c.numeros_salientes) ? c.numeros_salientes : [],
    voces: Array.isArray(c.voces) ? c.voces : [],
    numeros_prueba: Array.isArray(c.numeros_prueba) ? c.numeros_prueba : [],
    modo_prueba: c.modo_prueba !== false,
    tope_usd_mes: Number(c.tope_usd_mes) || 0,
    max_simultaneas: Math.min(Math.max(Number(c.max_simultaneas) || DEFAULT.max_simultaneas, 1), 20),
  };
}

const err = (m) => Object.assign(new Error(m), { status: 400 });

/** Valida lo que manda el superadmin y devuelve el objeto a guardar. */
function validar(b, actual = DEFAULT) {
  const out = { ...actual };
  if (b.proveedor !== undefined) {
    if (!require('./proveedores').NOMBRES.includes(b.proveedor)) throw err('Proveedor desconocido');
    out.proveedor = b.proveedor;
  }
  const numeros = (lista, que) => {
    if (!Array.isArray(lista)) throw err(`Mandá una lista de ${que}`);
    return [...new Set(lista.map((x) => {
      const n = tel.numeroLinea(x);
      if (!n) throw err(`Número inválido en ${que}: ${x}`);
      return n;
    }))].slice(0, 20);
  };
  if (b.numeros_salientes !== undefined) out.numeros_salientes = numeros(b.numeros_salientes, 'números salientes');
  if (b.numeros_prueba !== undefined) out.numeros_prueba = numeros(b.numeros_prueba, 'números de prueba');
  if (b.voces !== undefined) {
    if (!Array.isArray(b.voces)) throw err('Mandá una lista de voces');
    out.voces = b.voces.map((v) => ({ id: String(v.id || '').trim().slice(0, 80), nombre: String(v.nombre || v.id || '').trim().slice(0, 60) })).filter((v) => v.id).slice(0, 20);
  }
  if (b.tope_usd_mes !== undefined) {
    const t = Number(b.tope_usd_mes);
    if (!Number.isFinite(t) || t < 0 || t > 100000) throw err('Tope de gasto inválido');
    out.tope_usd_mes = Math.round(t * 100) / 100;
  }
  if (b.modo_prueba !== undefined) out.modo_prueba = !!b.modo_prueba;
  if (b.max_simultaneas !== undefined) {
    const m = Number(b.max_simultaneas);
    if (!Number.isInteger(m) || m < 1 || m > 20) throw err('Llamadas simultáneas: de 1 a 20');
    out.max_simultaneas = m;
  }
  return out;
}

/** Lo que ve el cliente (sin datos internos). */
function vistaCliente(tenant) {
  const c = leer(tenant);
  return {
    proveedor: c.proveedor, numeros_salientes: c.numeros_salientes.map((n) => ({ numero: n, formato: tel.formato(n) })), voces: c.voces,
    modo_prueba: c.modo_prueba, numeros_prueba: c.numeros_prueba.map((n) => ({ numero: n, formato: tel.formato(n) })),
    max_simultaneas: c.max_simultaneas, tiene_tope: c.tope_usd_mes > 0,
  };
}

module.exports = { leer, validar, vistaCliente, DEFAULT };
