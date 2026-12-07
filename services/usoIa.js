/**
 * Consumo de IA por tenant (tabla uso_ia de la base de control).
 *
 *   registrar({ origen, modelo, entrada, salida })  suma una respuesta, tokens y costo
 *   estado(tenant)        cupo de respuestas del mes, usadas, extra, motivo de bloqueo
 *   resumenMes(tenant)    lo anterior + tokens y costo en USD (solo superadmin)
 *   puedeGastar(tenant)   false si la IA no puede responder (ver motivos)
 *
 * "Respuesta de IA" = una llamada al modelo (del agente del CRM o del bot de
 * WhatsApp). Es lo que se cuenta contra el cupo; por dentro se mide además el
 * costo real en tokens y USD.
 *
 * Cupo del mes = respuestas del plan (tabla planes, editable en el panel; o
 * tenants.config.ia_respuestas_mes si el superadmin le puso uno propio)
 * + paquetes extra habilitados ese mes (tabla ia_paquetes). Se reinicia cada
 * mes (mes calendario en la zona horaria del tenant).
 *
 * La IA no responde (motivo) si:
 *   apagada      tenants.config.ia_activa === false (lo decide el superadmin)
 *   cupo         llegó al 100 % del cupo del mes
 *   tope_global  el gasto de todos los tenants del mes superó ajustes.ia_tope_global_usd
 *   tope_usd     tope en USD propio del tenant (config.ia_tope_usd o IA_TOPE_USD_DEFAULT;
 *                opcional, de seguridad)
 * En todos los casos el bot deriva a una persona (ver services/derivacion.js).
 *
 * Avisos: al 80 % y al 100 % del cupo, al dueño (CRM) y al superadmin (panel);
 * tope global superado, al superadmin.
 *
 * Precios (USD por millón de tokens): estimación para mostrar el costo; se
 * pueden pisar con IA_PRECIOS='{"gpt-4o-mini":[0.15,0.6]}'.
 */
const { getControlPool } = require('../tenancy/control');
const { currentTenant } = require('../tenancy/context');
const { nowInTz } = require('../tenancy/time');
const { auditarSistema } = require('../superadmin/audit');
const ajustes = require('./ajustes');
const avisos = require('./avisos');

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

const TZ_GLOBAL = 'America/Argentina/Buenos_Aires';
const mesGlobal = () => nowInTz(TZ_GLOBAL).monthKey;

/** Cupo de respuestas del plan (o el propio del tenant) sin los paquetes extra. */
async function cupoBase(tenant) {
  const propio = tenant?.config?.ia_respuestas_mes;
  if (propio !== undefined && propio !== null && propio !== '' && Number.isInteger(Number(propio)) && Number(propio) >= 0) {
    return { respuestas: Number(propio), origen: 'propio' };
  }
  const p = await ajustes.plan(tenant?.plan || 'esencial');
  return { respuestas: p.ia_respuestas_mes, origen: 'plan' };
}

async function extraMes(tenant, mes) {
  const [[r]] = await getControlPool().execute(
    'SELECT COALESCE(SUM(respuestas), 0) AS n FROM ia_paquetes WHERE tenant_id = ? AND mes = ?', [tenant.id, mes]);
  return Number(r.n) || 0;
}

/**
 * Respuestas del mes. En los planes que cobran por conversaciones (Bot, Pack)
 * el bot se rige por conversaciones (services/conversaciones.js): contra el
 * cupo de respuestas (tope interno del asistente) cuenta solo el agente.
 */
async function usoMes(tenant, mes, { soloAgente = false } = {}) {
  const [[r]] = await getControlPool().execute(
    `SELECT COALESCE(SUM(llamadas), 0) AS n, COALESCE(SUM(CASE WHEN origen <> 'bot' THEN llamadas ELSE 0 END), 0) AS agente,
            COALESCE(SUM(costo_usd), 0) AS usd FROM uso_ia WHERE tenant_id = ? AND mes = ?`,
    [tenant.id, mes]);
  return { respuestas: Number(soloAgente ? r.agente : r.n) || 0, usd: Number(r.usd) || 0 };
}

/** true si el plan del tenant cobra por conversaciones del bot. */
async function porConversaciones(tenant) {
  if (tenant?.config?.conversaciones_mes !== undefined && tenant?.config?.conversaciones_mes !== null) return true;
  const p = await ajustes.plan(tenant?.plan || 'esencial');
  return p.conversaciones_mes !== null && p.conversaciones_mes !== undefined;
}

let globalCache = null;
let globalAt = 0;
/** Gasto de IA del mes sumando todos los tenants, contra el tope global. */
async function global({ fresco = false } = {}) {
  if (!fresco && globalCache && Date.now() - globalAt < 15_000) return globalCache;
  const mes = mesGlobal();
  const [[r]] = await getControlPool().execute(
    'SELECT COALESCE(SUM(costo_usd), 0) AS usd, COALESCE(SUM(llamadas), 0) AS n FROM uso_ia WHERE mes = ?', [mes]);
  const tope = await ajustes.get('ia_tope_global_usd');
  const usd = Number(r.usd) || 0;
  globalCache = {
    mes,
    gastado_usd: Number(usd.toFixed(4)),
    respuestas: Number(r.n) || 0,
    tope_usd: tope,
    porcentaje: tope ? Math.round((usd / tope) * 100) : null,
    superado: !!tope && usd >= tope,
  };
  globalAt = Date.now();
  return globalCache;
}

/**
 * Estado de la IA del tenant en el mes. Lo que ve el dueño en el CRM es
 * { activa, mes, cupo, usadas, extra, porcentaje, permitido, motivo };
 * gastado_usd es solo para el superadmin.
 */
async function estado(tenant = currentTenant(), { fresco = false } = {}) {
  const mes = mesDe(tenant);
  const activa = tenant?.config?.ia_activa !== false;
  const conv = await porConversaciones(tenant);
  const [base, extra, uso, g, cob] = await Promise.all([
    cupoBase(tenant), extraMes(tenant, mes), usoMes(tenant, mes, { soloAgente: conv }), global({ fresco }),
    require('./cobranzas/estado').deTenant(tenant.id),
  ]);
  const cupo = base.respuestas + extra;
  const topeT = topeUsd(tenant);
  let motivo = null;
  if (!activa) motivo = 'apagada';
  else if (require('./cobranzas/estado').iaCortada(cob.estado)) motivo = 'mora'; // +10 días de atraso: sin IA
  else if (uso.respuestas >= cupo) motivo = 'cupo';
  else if (g.superado) motivo = 'tope_global';
  else if (topeT && uso.usd >= topeT) motivo = 'tope_usd';
  if (g.superado) await avisarTopeGlobal(g).catch((err) => console.error('[uso-ia] aviso de tope global:', err.message));
  return {
    activa,
    mes,
    cupo,
    cupo_plan: base.respuestas,
    cupo_origen: base.origen,
    extra,
    usadas: uso.respuestas,
    restantes: Math.max(0, cupo - uso.respuestas),
    porcentaje: cupo > 0 ? Math.min(100, Math.round((uso.respuestas / cupo) * 100)) : (uso.respuestas > 0 ? 100 : 0),
    permitido: !motivo,
    motivo,
    por_conversaciones: conv,
    gastado_usd: Number(uso.usd.toFixed(4)),
    tope_usd: topeT,
  };
}

const MOTIVOS = {
  apagada: 'La IA está apagada para esta cuenta',
  cupo: 'Se agotaron las respuestas de IA del mes',
  tope_global: 'La IA está en pausa por el tope de gasto de la plataforma',
  tope_usd: 'Se alcanzó el tope de consumo de IA del mes',
  mora: 'La IA está en pausa por un pago vencido',
  tope_conversaciones: 'Se llegó al tope de conversaciones del mes',
};

const avisadosGlobal = new Set();
/** Si el tope global está superado, avisa al superadmin una vez por mes y por tope. */
async function avisarTopeGlobal(g) {
  const clave = `ia_tope_global:${g.mes}:${g.tope_usd}`;
  if (!g.superado || avisadosGlobal.has(clave)) return;
  avisadosGlobal.add(clave);
  const r = await avisos.crear({
    tipo: 'ia_tope_global', nivel: 'critico', clave,
    titulo: `Tope global de IA superado: ${g.gastado_usd.toFixed(2)} de ${g.tope_usd} USD en ${g.mes}. La IA quedó en pausa para todos los tenants.`,
    detalle: g,
  });
  if (r.nuevo) {
    console.warn(`[uso-ia] tope global superado (${g.gastado_usd} / ${g.tope_usd} USD)`);
    auditarSistema('tope_ia_global', null, g).catch(() => {});
  }
}

/** Avisos al 80 % y 100 % del cupo (una vez por umbral, mes y cupo). */
async function revisarUmbrales(tenant, e) {
  for (const umbral of [80, 100]) {
    if (e.cupo <= 0 || e.usadas < Math.ceil((e.cupo * umbral) / 100)) continue;
    const r = await avisos.crear({
      tenantId: tenant.id,
      tipo: `ia_${umbral}`,
      nivel: umbral === 100 ? 'critico' : 'alerta',
      clave: `ia_${umbral}:${tenant.id}:${e.mes}:${e.cupo}`,
      titulo: `${tenant.nombre} (${tenant.slug}) usó el ${umbral} % de las respuestas de IA de ${e.mes}: ${e.usadas} de ${e.cupo}`,
      detalle: { mes: e.mes, usadas: e.usadas, cupo: e.cupo, gastado_usd: e.gastado_usd },
    });
    if (!r.nuevo) continue;
    const mensaje = umbral === 100
      ? `Se agotaron las ${e.cupo} respuestas de IA de este mes. El bot deriva los mensajes nuevos a una persona del equipo. Podés pedir más respuestas desde Configuración > IA.`
      : `Ya usaste el 80 % de las respuestas de IA de este mes (${e.usadas} de ${e.cupo}). Si necesitás más, pedilas desde Configuración > IA.`;
    await avisos.avisarDuenos(tenant, { tipo: 'ia_cupo', titulo: umbral === 100 ? 'Respuestas de IA agotadas' : 'Respuestas de IA al 80 %', mensaje })
      .catch((err) => console.error(`[uso-ia] aviso a los dueños de ${tenant.slug}:`, err.message));
    auditarSistema(umbral === 100 ? 'tope_ia_alcanzado' : 'ia_80', tenant.id, { mes: e.mes, usadas: e.usadas, cupo: e.cupo }).catch(() => {});
  }
}

/** ¿Puede hacer otra llamada a la IA? */
async function puedeGastar(tenant = currentTenant()) {
  if (!tenant) return true;
  return (await motivoBloqueo(tenant)) === null;
}

/** null si puede responder; si no, el motivo (apagada | cupo | tope_global | tope_usd). */
async function motivoBloqueo(tenant = currentTenant()) {
  if (!tenant) return null;
  try {
    const e = await estado(tenant);
    return e.motivo;
  } catch (err) {
    // Si no se puede medir, no se corta la atención
    console.error(`[uso-ia] no se pudo calcular el cupo de ${tenant.slug}:`, err.message);
    return null;
  }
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
    return;
  }
  try {
    const e = await estado(tenant, { fresco: true });
    await revisarUmbrales(tenant, e);
    await avisarTopeGlobal(await global());
  } catch (e) {
    console.error(`[uso-ia] avisos de ${tenant.slug}:`, e.message);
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
  const e = mes === mesDe(tenant) ? await estado(tenant) : null;
  return {
    ...(e || {}),
    mes,
    gastado_usd: Number(total.usd.toFixed(4)),
    tope_usd: tope,
    porcentaje: e ? e.porcentaje : null, // del cupo de respuestas
    porcentaje_usd: tope ? Math.min(100, Math.round((total.usd / tope) * 100)) : null,
    bloqueado: e ? !e.permitido : (!!tope && total.usd >= tope),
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

module.exports = {
  registrar, resumenMes, usoTodos, porConversaciones, puedeGastar, motivoBloqueo, estado, global, avisarTopeGlobal, topeUsd, costo, precioModelo, mesDe, MOTIVOS,
};
