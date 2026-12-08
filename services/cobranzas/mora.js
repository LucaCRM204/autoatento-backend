/**
 * Mora automática (términos de la landing):
 *   vencimiento (fecha + 5 días corridos, + prórroga si se dio): recargo del 5 %
 *       sobre lo adeudado, una sola vez por cobro;
 *   +10 días desde el vencimiento: el bot deja de usar IA y deriva todo (sin_ia);
 *   +20: el CRM queda en solo lectura (se puede ver y exportar);
 *   +45: baja, con exportación en Excel para el cliente.
 * Al pagar, recalcular() lo vuelve a "al_dia" y todo vuelve solo, sin perder datos.
 * Cada paso avisa al cliente (campana del CRM, email y WhatsApp si está activo)
 * y al superadmin. Mora pausada: no hay recargos ni restricciones nuevas.
 */
const { getControlPool } = require('../../tenancy/control');
const registry = require('../../tenancy/registry');
const ajustes = require('../ajustes');
const { auditarSistema } = require('../../superadmin/audit');
const estadoCobranza = require('./estado');
const notificar = require('./notificar');
const { r2, plata, hoyAR, sumarDias, diasEntre, fecha } = require('./util');

const ORDEN = ['al_dia', 'vencido', 'sin_ia', 'solo_lectura', 'baja'];

const TEXTOS = {
  vencido: { titulo: 'Pago vencido', nivel: 'alerta' },
  sin_ia: { titulo: 'Bot sin IA por falta de pago', nivel: 'alerta' },
  solo_lectura: { titulo: 'CRM en solo lectura por falta de pago', nivel: 'critico' },
  baja: { titulo: 'Cuenta dada de baja por falta de pago', nivel: 'critico' },
  al_dia: { titulo: 'Cuenta al día', nivel: 'info' },
};

/** Aplica vencimientos y recargos a los cobros abiertos de un cliente. Devuelve los recién vencidos. */
async function vencerCobros(conn, fact, hoy) {
  const pct = Number(await ajustes.get('mora_recargo_pct', conn)) || 0;
  const [abiertos] = await conn.execute("SELECT * FROM cobros WHERE tenant_id = ? AND estado IN ('pendiente','vencido') ORDER BY vence", [fact.tenant_id]);
  const nuevos = [];
  for (const c of abiertos) {
    const venceEf = sumarDias(fecha(c.vence), c.prorroga_dias || 0);
    if (hoy <= venceEf) {
      if (c.estado === 'vencido') await conn.execute("UPDATE cobros SET estado = 'pendiente' WHERE id = ?", [c.id]); // le dieron días
      continue;
    }
    if (c.estado === 'pendiente') {
      const sets = ["estado = 'vencido'"];
      const vals = [];
      let recargo = 0;
      if (!fact.mora_pausada && !c.recargo_aplicado && !c.recargo_condonado && pct > 0) {
        recargo = r2(Number(c.subtotal) * pct / 100);
        const total = r2(Number(c.subtotal) + recargo);
        const mt = await require('./cobros').montoTransferencia(conn, total, c.id);
        sets.push('recargo = ?', 'recargo_aplicado = 1', 'total = ?', 'monto_transferencia = ?');
        vals.push(recargo, total, mt);
      }
      await conn.execute(`UPDATE cobros SET ${sets.join(', ')} WHERE id = ?`, [...vals, c.id]);
      nuevos.push({ id: c.id, descripcion: c.descripcion, recargo, total: r2(Number(c.subtotal) + recargo) });
    }
  }
  return nuevos;
}

/** Días de atraso: desde el vencimiento efectivo del cobro vencido más viejo. */
async function diasAtraso(conn, tenantId, hoy) {
  const [rows] = await conn.execute("SELECT vence, prorroga_dias FROM cobros WHERE tenant_id = ? AND estado = 'vencido'", [tenantId]);
  let max = 0;
  for (const c of rows) max = Math.max(max, diasEntre(sumarDias(fecha(c.vence), c.prorroga_dias || 0), hoy));
  return { dias: max, hayVencidos: rows.length > 0 };
}

async function estadoPara(dias, hayVencidos, fact, conn = null) {
  if (!hayVencidos) return 'al_dia';
  if (fact.mora_pausada) return 'vencido';
  const aj = await ajustes.todos(conn);
  const [sinIa, lectura, baja] = [aj.mora_dias_sin_ia, aj.mora_dias_solo_lectura, aj.mora_dias_baja];
  if (dias >= baja) return 'baja';
  if (dias >= lectura) return 'solo_lectura';
  if (dias >= sinIa) return 'sin_ia';
  return 'vencido';
}

/** Recalcula un cliente: vencimientos, recargos y estado. Avisa cada cambio. */
async function recalcular(tenantId, { hoy = hoyAR(), motivo = 'diario' } = {}) {
  const pool = getControlPool();
  const conn = await pool.getConnection();
  let antes;
  let despues;
  let vencidos = [];
  let fact;
  let dias = 0;
  try {
    await conn.beginTransaction();
    [[fact]] = await conn.execute('SELECT * FROM facturacion_clientes WHERE tenant_id = ? FOR UPDATE', [tenantId]);
    if (!fact) { await conn.rollback(); return null; }
    antes = fact.cobranza_estado;
    if (fact.no_facturar) {
      despues = 'al_dia';
    } else {
      vencidos = await vencerCobros(conn, fact, hoy);
      const a = await diasAtraso(conn, tenantId, hoy);
      dias = a.dias;
      despues = await estadoPara(a.dias, a.hayVencidos, fact, conn);
    }
    await conn.execute(
      `UPDATE facturacion_clientes SET cobranza_estado = ?, dias_atraso = ?${despues !== antes ? ', cobranza_estado_desde = NOW()' : ''} WHERE tenant_id = ?`,
      [despues, dias, tenantId]);
    await conn.commit();
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
  estadoCobranza.invalidar(tenantId);
  const tenant = await registry.getById(tenantId);
  if (!tenant) return { antes, despues, dias };
  for (const v of vencidos) {
    await notificar.cliente({
      tenant, fact, tipo: 'cobranza', titulo: 'Pago vencido',
      mensaje: `Venció ${v.descripcion}.${v.recargo ? ` Se aplicó el recargo por mora (${plata(v.recargo)}): total ${plata(v.total)}.` : ''} Podés pagarlo desde Mi cuenta → Facturación.`,
      link: require('./cobros').linkFacturacion(tenant),
    });
    await notificar.admin({ tenantId, tipo: 'cobranza_vencido', nivel: 'alerta', clave: `vencido:${v.id}`, titulo: `${tenant.nombre}: venció el cobro #${v.id} (${plata(v.total)}${v.recargo ? `, con recargo de ${plata(v.recargo)}` : ''})` });
  }
  if (despues !== antes) {
    auditarSistema('cobranza_estado', tenantId, { antes, despues, dias, motivo }).catch(() => {});
    const t = TEXTOS[despues];
    if (despues === 'al_dia' || ORDEN.indexOf(despues) < ORDEN.indexOf(antes)) {
      if (antes !== 'vencido' || despues === 'al_dia') {
        await notificar.cliente({ tenant, fact, tipo: 'cobranza', titulo: despues === 'al_dia' ? 'Cuenta al día' : 'Cuenta reactivada', mensaje: despues === 'al_dia' ? 'Recibimos el pago: todo volvió a la normalidad (bot con IA y CRM completo). ¡Gracias!' : estadoCobranza.MENSAJES[despues] });
      }
      await notificar.admin({ tenantId, tipo: 'cobranza_reactivada', nivel: 'info', clave: `estado:${tenantId}:${despues}:${Date.now()}`, titulo: `${tenant.nombre}: ${antes} → ${despues} (${motivo})` });
    } else if (despues !== 'vencido') { // el aviso de "vencido" ya salió con el cobro
      await notificar.cliente({ tenant, fact, tipo: 'cobranza', titulo: t.titulo, mensaje: estadoCobranza.MENSAJES[despues], link: require('./cobros').linkFacturacion(tenant) });
      await notificar.admin({ tenantId, tipo: `cobranza_${despues}`, nivel: t.nivel, clave: `estado:${tenantId}:${despues}:${hoy}`, titulo: `${tenant.nombre}: ${t.titulo.toLowerCase()} (${dias} días de atraso)` });
    }
  }
  return { antes, despues, dias, vencidos: vencidos.map((v) => v.id) };
}

/** Corre la mora para todos los clientes facturados. */
async function procesar({ hoy = hoyAR() } = {}) {
  const [rows] = await getControlPool().execute('SELECT tenant_id FROM facturacion_clientes WHERE no_facturar = 0');
  const out = [];
  for (const r of rows) {
    try { out.push({ tenant_id: r.tenant_id, ...(await recalcular(r.tenant_id, { hoy })) }); } catch (e) { console.error(`[cobranzas] mora del tenant ${r.tenant_id}:`, e.message); }
  }
  return out;
}

module.exports = { recalcular, procesar, estadoPara, ORDEN };
