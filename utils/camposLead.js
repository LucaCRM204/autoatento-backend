/**
 * Campos personalizados y etiqueta de un lead, según la config del rubro del
 * tenant (ver rubros/index.js).
 *   - Los campos con `columna` usan una columna existente de leads (modelo,
 *     formaPago, infoUsado, entrega, marca).
 *   - El resto se guarda en leads.campos (JSON).
 */

const MAX_VALOR = 500;

function err(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

/** Normaliza un valor según el tipo del campo. Devuelve undefined si viene vacío. */
function normalizarValor(campo, v) {
  if (v === undefined || v === null || v === '') return undefined;
  switch (campo.tipo) {
    case 'numero':
    case 'moneda': {
      const n = Number(String(v).replace(/[^\d.,-]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'));
      if (!Number.isFinite(n)) throw err(`${campo.label}: tiene que ser un número`);
      return n;
    }
    case 'si_no':
      return v === true || v === 1 || ['1', 'true', 'si', 'sí', 'yes'].includes(String(v).toLowerCase());
    case 'fecha':
      if (!/^\d{4}-\d{2}-\d{2}/.test(String(v))) throw err(`${campo.label}: fecha inválida (AAAA-MM-DD)`);
      return String(v).slice(0, 16);
    case 'select':
      if (Array.isArray(campo.opciones) && campo.opciones.length && !campo.opciones.includes(String(v))) {
        throw err(`${campo.label}: opción inválida`);
      }
      return String(v);
    default:
      return String(v).slice(0, MAX_VALOR);
  }
}

/**
 * Valida el objeto `campos` que manda el front (solo claves de campos del
 * rubro sin columna propia) y lo mezcla con lo que ya tenía el lead.
 * Devuelve el objeto final (o null si quedó vacío).
 */
function mezclarCampos(crm, guardados, nuevos) {
  if (nuevos === undefined) return guardados || null;
  if (nuevos === null) return null;
  if (typeof nuevos !== 'object' || Array.isArray(nuevos)) throw err('campos tiene que ser un objeto');
  const defs = new Map((crm.campos || []).filter((c) => !c.columna).map((c) => [c.key, c]));
  const out = { ...(parseCampos(guardados) || {}) };
  for (const [k, v] of Object.entries(nuevos)) {
    const def = defs.get(k);
    if (!def) continue; // campo que el tenant ya no usa: se ignora
    const val = normalizarValor(def, v);
    if (val === undefined) delete out[k];
    else out[k] = val;
  }
  return Object.keys(out).length ? out : null;
}

/** Campos obligatorios que faltan (para el alta manual). */
function faltantes(crm, lead) {
  const campos = parseCampos(lead.campos) || {};
  return (crm.campos || []).filter((c) => c.requerido).filter((c) => {
    const v = c.columna ? lead[c.columna] : campos[c.key];
    return v === undefined || v === null || String(v).trim() === '';
  }).map((c) => c.label);
}

function validarEtiqueta(crm, etiqueta) {
  if (etiqueta === undefined) return undefined;
  if (etiqueta === null || etiqueta === '') return null;
  const keys = (crm.etiquetas || []).map((t) => t.key);
  if (!keys.includes(String(etiqueta))) throw err(`Etiqueta inválida (${keys.join(', ') || 'no hay etiquetas configuradas'})`);
  return String(etiqueta);
}

function parseCampos(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}

module.exports = { mezclarCampos, faltantes, validarEtiqueta, parseCampos, normalizarValor };
