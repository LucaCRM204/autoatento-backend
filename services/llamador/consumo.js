/**
 * Minutos y gasto del Llamador IA por cuenta y por mes (autoatento_control.llamador_consumo).
 *
 * Costo de cada llamada = lo que informa el proveedor (plataforma + voz + IA) + la telefonía
 * (LLAMADOR_TELEFONIA_USD_MIN, default 0.3488 = Twilio SIP a celular de Argentina) por minuto.
 * Si el proveedor no informa costo, se estima con LLAMADOR_PLATAFORMA_USD_MIN (default 0.08).
 *
 * Tope: si el gasto del mes llega al tope de la cuenta (Superadmin → Llamador IA), se cortan las
 * campañas en el momento (no se disca ni una llamada más) y se avisa en el panel.
 */
const { getControlPool } = require('../../tenancy/control');

const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d);
const tarifas = () => ({
  telefonia: num(process.env.LLAMADOR_TELEFONIA_USD_MIN, 0.3488),
  plataforma: num(process.env.LLAMADOR_PLATAFORMA_USD_MIN, 0.08),
});
const mesAR = (d = new Date()) => new Date(d.getTime() - 3 * 3600 * 1000).toISOString().slice(0, 7);
const r4 = (n) => Math.round(Number(n || 0) * 10000) / 10000;

/**
 * Costo de una llamada en USD. proveedorUsd = lo que cobró la plataforma (null si no informó).
 * El proveedor factura por minuto o fracción: se redondea hacia arriba el minuto de telefonía.
 */
function costoLlamada({ segundos = 0, proveedorUsd = null } = {}) {
  const t = tarifas();
  if (!segundos) return { usd: r4(proveedorUsd || 0), real: proveedorUsd != null };
  const minutos = Math.ceil(segundos / 60);
  const plataforma = proveedorUsd != null ? Number(proveedorUsd) : (segundos / 60) * t.plataforma;
  return { usd: r4(plataforma + minutos * t.telefonia), real: proveedorUsd != null };
}

async function sumar(tenantId, { segundos = 0, usd = 0, real = false, atendida = false, mes = mesAR() } = {}) {
  await getControlPool().execute(
    `INSERT INTO llamador_consumo (tenant_id, mes, llamadas, atendidas, segundos, costo_usd, costo_real_usd, segundos_costo_real)
     VALUES (?, ?, 1, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE llamadas = llamadas + 1, atendidas = atendidas + VALUES(atendidas), segundos = segundos + VALUES(segundos),
       costo_usd = costo_usd + VALUES(costo_usd), costo_real_usd = costo_real_usd + VALUES(costo_real_usd),
       segundos_costo_real = segundos_costo_real + VALUES(segundos_costo_real)`,
    [tenantId, mes, atendida ? 1 : 0, Math.round(segundos), r4(usd), real ? r4(usd) : 0, real ? Math.round(segundos) : 0]);
}

async function delMes(tenantId, mes = mesAR()) {
  const [[r]] = await getControlPool().execute('SELECT * FROM llamador_consumo WHERE tenant_id = ? AND mes = ?', [tenantId, mes]);
  return {
    mes, llamadas: r?.llamadas || 0, atendidas: r?.atendidas || 0, segundos: r?.segundos || 0, minutos: Math.round((r?.segundos || 0) / 6) / 10,
    costo_usd: r4(r?.costo_usd), costo_real_usd: r4(r?.costo_real_usd), segundos_costo_real: r?.segundos_costo_real || 0, corte_at: r?.corte_at || null,
  };
}

/**
 * ¿La cuenta puede gastar? Sin tope cargado no se llama (lo define el superadmin).
 * Se deja margen de una llamada (la próxima podría pasarse).
 */
async function puedeGastar(tenant, { cuenta, proximaSeg = 0 } = {}) {
  const c = cuenta || require('./cuenta').leer(tenant);
  if (!(c.tope_usd_mes > 0)) return { ok: false, motivo: 'La cuenta no tiene tope de gasto cargado (Superadmin → Llamador IA)', sin_tope: true };
  const m = await delMes(tenant.id);
  const proxima = costoLlamada({ segundos: proximaSeg }).usd;
  if (m.costo_usd + proxima > c.tope_usd_mes) return { ok: false, motivo: `Se llegó al tope de gasto del mes (US$ ${c.tope_usd_mes})`, tope: true, gastado: m.costo_usd };
  return { ok: true, gastado: m.costo_usd, tope: c.tope_usd_mes };
}

async function marcarCorte(tenantId, mes = mesAR()) {
  await getControlPool().execute(
    'INSERT INTO llamador_consumo (tenant_id, mes, corte_at) VALUES (?, ?, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE corte_at = COALESCE(corte_at, UTC_TIMESTAMP())',
    [tenantId, mes]);
}

async function todos(mes = mesAR()) {
  const [rows] = await getControlPool().execute('SELECT * FROM llamador_consumo WHERE mes = ?', [mes]);
  return rows.map((r) => ({
    tenant_id: r.tenant_id, llamadas: r.llamadas, atendidas: r.atendidas, minutos: Math.round(r.segundos / 6) / 10, costo_usd: r4(r.costo_usd),
    costo_real_usd: r4(r.costo_real_usd), usd_por_minuto_real: r.segundos_costo_real ? r4(r.costo_real_usd / (r.segundos_costo_real / 60)) : null, corte_at: r.corte_at,
  }));
}

module.exports = { costoLlamada, sumar, delMes, puedeGastar, marcarCorte, todos, tarifas, mesAR };
