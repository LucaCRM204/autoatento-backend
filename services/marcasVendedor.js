/**
 * ============================================
 * MARCAS POR VENDEDOR (módulo "multi_marca")
 * ============================================
 * Con fila en vendedor_marcas, el vendedor solo recibe del reparto automático leads de esas
 * marcas; sin fila, recibe todas. Mismo modelo que GoldPlan (vendedor_marcas.marcas = JSON).
 *
 * Las marcas que se pueden elegir salen de la cuenta: tenants.config.marcas (más las categorías
 * de config.marcas_categorias, ej. { "chinos": ["chery","baic",...], "motos": ["cfmoto"] }).
 * La marca del lead se normaliza (sin acentos, alias conocidos) a una de esas.
 * Si por marca no queda nadie para recibir, el reparto sigue sin el filtro: un lead nunca se pierde.
 */
const pool = require('../db');
const { tenantConfig } = require('../tenancy/settings');

const ETIQUETAS = {
  vw: 'Volkswagen', fiat: 'Fiat', peugeot: 'Peugeot', renault: 'Renault', chinos: 'Autos chinos', motos: 'Motos',
  jeep: 'Jeep', citroen: 'Citroën', ford: 'Ford', chevrolet: 'Chevrolet', toyota: 'Toyota',
};
const ALIAS_BASE = {
  volkswagen: 'vw', 'volks wagen': 'vw', peugot: 'peugeot', chino: 'chinos', 'autos chinos': 'chinos',
  moto: 'motos', 'cf moto': 'motos', 'cf-moto': 'motos',
};

const limpio = (s) => String(s ?? '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');

/** Marcas (y categorías) de la cuenta: [{ id, label }]. */
function marcas() {
  const lista = Array.isArray(tenantConfig('marcas')) ? tenantConfig('marcas') : [];
  const cats = tenantConfig('marcas_categorias');
  const ids = [...new Set([...lista.map(limpio), ...(cats && typeof cats === 'object' ? Object.keys(cats).map(limpio) : [])])].filter(Boolean);
  return ids.map((id) => ({ id, label: ETIQUETAS[id] || id.charAt(0).toUpperCase() + id.slice(1) }));
}

/** Marca del lead -> id de marca/categoría de la cuenta, o null si no corresponde a ninguna. */
function normalizar(marca) {
  const k = limpio(marca);
  if (!k) return null;
  const ids = new Set(marcas().map((m) => m.id));
  // Primero las categorías: "chery" cuenta como "chinos" aunque la cuenta también tenga la marca suelta
  const cats = tenantConfig('marcas_categorias');
  if (cats && typeof cats === 'object') {
    for (const [cat, lista] of Object.entries(cats)) if (Array.isArray(lista) && lista.map(limpio).includes(k)) return limpio(cat);
  }
  if (ids.has(k)) return k;
  const alias = ALIAS_BASE[k];
  return alias && ids.has(alias) ? alias : null;
}

const parse = (v) => {
  if (v == null) return null;
  try { const a = typeof v === 'string' ? JSON.parse(v) : v; return Array.isArray(a) ? a.map(limpio) : null; } catch { return null; }
};

/** Map<usuario_id, string[]> de los que tienen marcas configuradas. */
async function config(ids = null) {
  if (Array.isArray(ids) && !ids.length) return new Map();
  const [rows] = await pool.query(
    `SELECT usuario_id, marcas FROM vendedor_marcas${Array.isArray(ids) ? ` WHERE usuario_id IN (${ids.map(() => '?').join(',')})` : ''}`,
    Array.isArray(ids) ? ids : []).catch((e) => {
    if (e.code === 'ER_NO_SUCH_TABLE') return [[]];
    throw e;
  });
  return new Map(rows.map((r) => [Number(r.usuario_id), parse(r.marcas) || []]));
}

/** Deja los ids que reciben esa marca (sin marca o marca desconocida: todos). */
async function filtrar(ids, marcaLead) {
  const m = normalizar(marcaLead);
  if (!m || !ids.length) return ids;
  const cfg = await config(ids.map(Number));
  return ids.filter((id) => !cfg.has(Number(id)) || cfg.get(Number(id)).includes(m));
}

module.exports = { marcas, normalizar, config, filtrar, limpio };
