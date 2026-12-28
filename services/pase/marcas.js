/**
 * Marca real de un lead de un CRM viejo.
 * GoldPlan (perfil.deducirMarca = 'vw') guardaba "vw" cuando el envío no traía marca: ahí manda el
 * modelo consultado; si el modelo no dice nada, lo que vende el vendedor; y si tampoco alcanza, es dudosa.
 */
const { limpio } = require('../marcasVendedor');

const MODELOS = [
  ['motos', /cf ?-?moto|\bcf ?250\b|\b\d{3} ?(nk|sr|mt|dual|cl-?x?|gt|rs)\b|\b(nk|sr|mt|dual|lite) ?\d{3}\b|\bcl-x\b|\bdual\b|\bnk\b|\bmotos?\b|zanella|zontes|rouser|scooter/],
  ['chery', /tigg?o|arri[sz]+o|arizzo|chery|\bqq\b/],
  ['baic', /\bbj ?\d{2}\b|\bu5\b|\bx ?(35|36|55)\b|\beu5\b|baic/],
  ['arcfox', /arcfox/],
  ['jetour', /jetour/], ['haval', /haval|jolion/], ['gwm', /\bgwm\b|great wall|\bpoer\b/], ['byd', /\bbyd\b/], ['jac', /\bjac\b/],
  ['peugeot', /peugeot|peugeor|\b(208|2008|308|3008|408|5008)\b|partner|\bexpert\b|boxer/],
  ['fiat', /\bfiat\b|cronos?\b|\btoro\b|titano|\bmo[bv]i\b|\bargo\b|\bpulse\b|fasta?back|strada|fiorino|\bpalio\b|\bsiena\b/],
  ['mg', /\bmg\b/], ['kia', /\basia\b|\bkia\b/],
  ['renault', /renault|kwid|sandero|\blogan\b|duster|kangoo|alaskan|\boroch\b|boreal|stepway/],
  ['vw', /\bvw\b|volks|amarok|\btera\b|t[ -]?cr?oss|t-croos|nivus|\bpolo\b|virtus|taos|sa[vb]eiro|\bgol\b|vento|suran|tiguan|\bup!?\b|\bbora\b|\bfox\b/],
];

const DE = new Map(MODELOS);
/** primero: marca que gana si el modelo la nombra (en ALRA "amarok 2008" es una Amarok, no un Peugeot 2008). */
function porModelo(modelo, primero = null) {
  const m = limpio(modelo).replace(/_/g, ' ');
  if (!m) return null;
  if (primero && DE.get(primero)?.test(m)) return primero;
  for (const [marca, re] of MODELOS) if (re.test(m)) return marca;
  return null;
}

/**
 * -> { marca, como }  como: 'forzada' | 'modelo' | 'declarada' | 'vendedor' | 'dudosa'
 * marcasVendedor: lista de vendedor_marcas del CRM viejo, o null si no tiene fila.
 */
function real(lead, { perfil = {}, marcasVendedor = null } = {}) {
  if (perfil.marca?.forzada) return { marca: perfil.marca.forzada, como: 'forzada' };
  const declarada = limpio(lead.marca) || perfil.marca?.default || null;
  if (!perfil.deducirMarca) return { marca: declarada, como: 'declarada' };
  const m = porModelo(lead.modelo, perfil.marcaPrimero);
  if (m) return { marca: m, como: 'modelo' };
  if (declarada && declarada !== perfil.deducirMarca) return { marca: declarada, como: 'declarada' };
  if (!marcasVendedor || !marcasVendedor.length || marcasVendedor.includes(perfil.deducirMarca)) return { marca: declarada, como: 'declarada' };
  if (marcasVendedor.length === 1) return { marca: marcasVendedor[0], como: 'vendedor' };
  return { marca: declarada, como: 'dudosa' };
}

/** ¿El CRM de destino trabaja esa marca? Mira config.marcas y config.marcas_categorias. */
function trabaja(config, marca) {
  const lista = Array.isArray(config?.marcas) ? config.marcas.map(limpio) : [];
  const cats = config?.marcas_categorias && typeof config.marcas_categorias === 'object' ? config.marcas_categorias : {};
  if (!lista.length && !Object.keys(cats).length) return true; // sin marcas configuradas, no filtra
  const m = limpio(marca);
  return lista.includes(m) || Object.entries(cats).some(([k, l]) => limpio(k) === m || (Array.isArray(l) && l.map(limpio).includes(m)));
}

module.exports = { MODELOS, real, trabaja, porModelo };
