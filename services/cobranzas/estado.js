/**
 * Estado de cobranza de un tenant (facturacion_clientes.cobranza_estado),
 * con caché corta: lo consultan el bot (IA cortada por mora), el CRM (banner,
 * solo lectura) y cada request de escritura.
 *
 *   al_dia        sin deuda vencida
 *   vencido       hay un cobro vencido (recargo del 5 %)
 *   sin_ia        +10 días: el bot no usa IA y deriva todo a personas
 *   solo_lectura  +20 días: el CRM se puede ver y exportar, no modificar
 *   baja          +45 días: baja (el cliente puede pagar y exportar; al pagar vuelve todo)
 */
const { getControlPool } = require('../../tenancy/control');
const { r2 } = require('./util');

const TTL = Number(process.env.COBRANZA_CACHE_MS || 15000);
const cache = new Map();

const MENSAJES = {
  vencido: 'Tenés un pago vencido. Se aplicó el recargo por mora. Pagalo desde Mi cuenta → Facturación para evitar restricciones.',
  sin_ia: 'Tu cuenta tiene un pago vencido hace más de 10 días: el bot dejó de responder con IA y deriva los mensajes a tu equipo. Al pagar, vuelve solo.',
  solo_lectura: 'Tu cuenta tiene un pago vencido hace más de 20 días: el CRM quedó en solo lectura (podés ver y exportar). Al pagar, vuelve todo solo.',
  baja: 'Tu cuenta está dada de baja por falta de pago. Tus datos siguen guardados: podés exportarlos o pagar la deuda y todo vuelve solo.',
};

async function deTenant(tenantId, { fresco = false } = {}) {
  const c = cache.get(tenantId);
  if (!fresco && c && Date.now() - c.at < TTL) return c.v;
  let v = { estado: 'al_dia', dias_atraso: 0, deuda: 0, no_facturar: false, mensaje: null };
  try {
    const [[f]] = await getControlPool().execute(
      'SELECT cobranza_estado, dias_atraso, no_facturar, mora_pausada FROM facturacion_clientes WHERE tenant_id = ?', [tenantId]);
    if (f) {
      const [[d]] = await getControlPool().execute(
        "SELECT COALESCE(SUM(total), 0) AS deuda FROM cobros WHERE tenant_id = ? AND estado IN ('pendiente','vencido')", [tenantId]);
      v = {
        estado: f.no_facturar ? 'al_dia' : f.cobranza_estado,
        dias_atraso: Number(f.dias_atraso) || 0,
        deuda: r2(d.deuda),
        no_facturar: !!f.no_facturar,
        mora_pausada: !!f.mora_pausada,
      };
      v.mensaje = MENSAJES[v.estado] || null;
    }
  } catch (e) {
    // Sin tablas de cobranzas (COBRANZAS_SCHEMA=0) o la base no responde: no se restringe nada
    if (e.code !== 'ER_NO_SUCH_TABLE') console.error('[cobranzas] estado:', e.message);
  }
  cache.set(tenantId, { v, at: Date.now() });
  return v;
}

function invalidar(tenantId) {
  if (tenantId === undefined) cache.clear();
  else cache.delete(tenantId);
}

const iaCortada = (estado) => ['sin_ia', 'solo_lectura', 'baja'].includes(estado);
const soloLectura = (estado) => ['solo_lectura', 'baja'].includes(estado);

module.exports = { deTenant, invalidar, iaCortada, soloLectura, MENSAJES };
