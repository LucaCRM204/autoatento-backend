/**
 * Consumo de IA por tenant (tabla uso_ia de la base de control).
 *
 *   registrar({ origen, modelo, entrada, salida })  suma tokens y costo estimado
 *   resumenMes(tenant)    { mes, gastado_usd, tope_usd, tokens, por_origen }
 *   puedeGastar(tenant)   false si el tenant llegó a su tope del mes
 *
 * Tope: tenants.config.ia_tope_usd (USD por mes). Si no tiene, IA_TOPE_USD_DEFAULT.
 * 0 o vacío = sin tope.
 *
 * Precios (USD por millón de tokens): estimación para mostrar el costo; se
 * pueden pisar con IA_PRECIOS='{"gpt-4o-mini":[0.15,0.6]}'.
 */
const { getControlPool } = require('../tenancy/control');
const { currentTenant } = require('../tenancy/context');
const { nowInTz } = require('../tenancy/time');
const { auditarSistema } = require('../superadmin/audit');

const PRECIOS_BASE = {
  'gpt-4o-mini': [0.15, 0.6],
  'gpt-4o': [2.5, 10],
  'gpt-4.1-mini': [0.4, 1.6],
  'gpt-4.1-nano': [0.1, 0.4],
  'gpt-4.1': [2, 8],
  'gpt-5-mini': [0.25, 2],
  'gpt-5-nano': [0.05, 0.4],
  'gpt-5': [1.25, 10],
  'claude-haiku-5-5': [1, 5],
  'claude-sonnet-5-5': [3, 15],
};
const PRECIO_DESCONOCIDO = [2.5, 10]; // conservador: mejor sobreestimar

function precios() {
  try { return { ...PRECIOS_BASE, ...(JSON.parse(process.env.IA_PRECIOS || '{}') || {}) }; } catch { return PRECIOS_BASE; }
}

function precioModelo(modelo) {
  const p = precios();
  const m = String(modelo || '').toLowerCase();
  if (p[m]) return p[m];
  // gpt-4o-mini-2024-07-18 -> gpt-4o-mini (el prefijo más largo que coincida)
  const k = Object.keys(p).sort((a, b) => b.length - a.length).find((x) => m.startsWith(x));
  return k ? p[k] : PRECIO_DESCONOCIDO;
}

function costo(modelo, entrada, salida) {
  const [pi, po] = precioModelo(modelo);
  return (Number(entrada || 0) * pi + Number(salida || 0) * po) / 1e6;
}

const mesDe = (tenant) => nowInTz(tenant?.config?.timezone).monthKey;

function topeUsd(tenant) {
  const v = tenant?.config?.ia_tope_usd;
  const n = Number(v !== undefined && v !== null && v !== '' ? v : process.env.IA_TOPE_USD_DEFAULT || 0);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function gastadoMes(tenant) {
  const [[r]] = await getControlPool().execute(
    'SELECT COALESCE(SUM(costo_usd), 0) AS usd FROM uso_ia WHERE tenant_id = ? AND mes = ?', [tenant.id, mesDe(tenant)]);
  return Number(r.usd) || 0;
}

const avisados = new Set(); // "<tenantId>:<mes>": auditar el tope una sola vez por mes

/** ¿Puede hacer otra llamada a la IA este mes? */
async function puedeGastar(tenant = currentTenant()) {
  if (!tenant) return true;
  const tope = topeUsd(tenant);
  if (!tope) return true;
  const gastado = await gastadoMes(tenant);
  if (gastado < tope) return true;
  const clave = `${tenant.id}:${mesDe(tenant)}`;
  if (!avisados.has(clave)) {
    avisados.add(clave);
    console.warn(`[uso-ia] ${tenant.slug} llegó al tope de IA del mes (${gastado.toFixed(2)} / ${tope} USD)`);
    auditarSistema('tope_ia_alcanzado', tenant.id, { gastado_usd: Number(gastado.toFixed(4)), tope_usd: tope }).catch(() => {});
  }
  return false;
}

/** Suma una llamada. Nunca tira: medir no puede romper al agente ni al bot. */
async function registrar({ tenant = currentTenant(), origen = 'agente', modelo, entrada = 0, salida = 0 }) {
  if (!tenant) return;
  try {
    const usd = costo(modelo, entrada, salida);
    await getControlPool().execute(
      `INSERT INTO uso_ia (tenant_id, mes, origen, modelo, llamadas, tokens_entrada, tokens_salida, costo_usd)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?)
       ON DUPLICATE KEY UPDATE llamadas = llamadas + 1, tokens_entrada = tokens_entrada + VALUES(tokens_entrada),
         tokens_salida = tokens_salida + VALUES(tokens_salida), costo_usd = costo_usd + VALUES(costo_usd)`,
      [tenant.id, mesDe(tenant), String(origen).slice(0, 20), String(modelo || 'desconocido').slice(0, 60),
        Math.max(0, Math.round(entrada)), Math.max(0, Math.round(salida)), usd]);
  } catch (e) {
    console.error(`[uso-ia] no se pudo registrar (${tenant.slug}):`, e.message);
  }
}

async function resumenMes(tenant, mes = mesDe(tenant)) {
  const [rows] = await getControlPool().execute(
    'SELECT origen, modelo, llamadas, tokens_entrada, tokens_salida, costo_usd FROM uso_ia WHERE tenant_id = ? AND mes = ? ORDER BY origen, modelo',
    [tenant.id, mes]);
  const total = rows.reduce((a, r) => ({
    llamadas: a.llamadas + r.llamadas,
    entrada: a.entrada + Number(r.tokens_entrada),
    salida: a.salida + Number(r.tokens_salida),
    usd: a.usd + Number(r.costo_usd),
  }), { llamadas: 0, entrada: 0, salida: 0, usd: 0 });
  const tope = topeUsd(tenant);
  return {
    mes,
    gastado_usd: Number(total.usd.toFixed(4)),
    tope_usd: tope,
    porcentaje: tope ? Math.min(100, Math.round((total.usd / tope) * 100)) : null,
    bloqueado: !!tope && total.usd >= tope,
    llamadas: total.llamadas,
    tokens_entrada: total.entrada,
    tokens_salida: total.salida,
    detalle: rows.map((r) => ({ ...r, tokens_entrada: Number(r.tokens_entrada), tokens_salida: Number(r.tokens_salida), costo_usd: Number(r.costo_usd) })),
  };
}

/** Uso de IA de todos los tenants en un mes (panel superadmin / facturación). */
async function usoTodos(mes) {
  const [rows] = await getControlPool().execute(
    `SELECT tenant_id, SUM(llamadas) AS llamadas, SUM(tokens_entrada) AS tokens_entrada, SUM(tokens_salida) AS tokens_salida,
            SUM(costo_usd) AS costo_usd
       FROM uso_ia WHERE mes = ? GROUP BY tenant_id`, [mes]);
  return new Map(rows.map((r) => [r.tenant_id, {
    llamadas: Number(r.llamadas), tokens_entrada: Number(r.tokens_entrada), tokens_salida: Number(r.tokens_salida),
    costo_usd: Number(Number(r.costo_usd).toFixed(4)),
  }]));
}

module.exports = { registrar, resumenMes, usoTodos, puedeGastar, topeUsd, costo, precioModelo, mesDe };
