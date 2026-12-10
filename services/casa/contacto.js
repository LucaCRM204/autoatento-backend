/**
 * ¿Quién le escribe al número de Sando Call?
 *   'admin'   el número de avisos o el propio número del bot: no se le responde
 *   'cliente' el teléfono es el WhatsApp de facturación de un tenant tipo "cliente" (no dado de baja)
 *   'ventas'  cualquier otro (prospecto)
 * Los datos de una cuenta solo se arman para los teléfonos registrados en ESA cuenta
 * (facturacion_clientes.telefono_whatsapp, comparando los últimos 10 dígitos).
 */
const { getControlPool } = require('../../tenancy/control');
const { runWithTenant } = require('../../tenancy/context');
const registry = require('../../tenancy/registry');
const casa = require('./config');

const ABIERTO = ['pendiente', 'vencido'];
const pesos = (n) => `$${Math.round(Number(n) || 0).toLocaleString('es-AR')}`;
const dmy = (f) => (f ? String(f).slice(0, 10).split('-').reverse().join('/') : null);

/** Tenants cliente cuyo WhatsApp de facturación coincide con el teléfono. */
async function cuentasDelTelefono(telefono) {
  const k = casa.clave10(telefono);
  if (k.length < 8) return [];
  const [rows] = await getControlPool().query(
    `SELECT f.tenant_id, f.telefono_whatsapp FROM facturacion_clientes f JOIN tenants t ON t.id = f.tenant_id
      WHERE f.tipo_cuenta = 'cliente' AND t.estado <> 'baja' AND f.telefono_whatsapp IS NOT NULL`);
  return rows.filter((r) => casa.clave10(r.telefono_whatsapp) === k).map((r) => r.tenant_id);
}

/** Lo que el bot puede decirle a un cliente sobre SU cuenta (sin datos de otras cuentas). */
async function resumenCuenta(tenantId) {
  const t = await registry.getById(tenantId);
  if (!t) return null;
  const v = await runWithTenant(t, () => require('../../routes/facturacion').vista(t));
  const abiertos = v.cobros.filter((c) => ABIERTO.includes(c.estado));
  const deuda = abiertos.reduce((a, c) => a + (Number(c.total) || 0), 0);
  let link = null;
  try { link = require('../../tenancy/urls').linkTenant(t, '/'); } catch { link = null; }
  return {
    tenant_id: t.id,
    slug: t.slug,
    nombre: t.branding?.nombre || t.nombre,
    plan: v.plan?.nombre || null,
    estado_cobranza: v.cobranza?.estado || null,
    deuda,
    cobros_abiertos: abiertos.map((c) => ({ id: c.id, descripcion: c.descripcion, total: c.total, vence: c.vence, estado: c.estado, comprobante_pendiente: !!c.comprobante_pendiente })),
    proximo_cobro: v.proximo_cobro ? { fecha: v.proximo_cobro.fecha, total: v.proximo_cobro.total } : null,
    debito_activo: !!v.medio_pago?.debito_activo,
    debito_pendiente: !!v.medio_pago?.link_debito,
    mercadopago: !!v.medio_pago?.mercadopago,
    conversaciones: v.conversaciones ? { usadas: v.conversaciones.usadas ?? null, incluidas: v.conversaciones.cupo_plan ?? null } : null,
    whatsapp: t.config?.wa_estado ? { estado: t.config.wa_estado.estado, desde: t.config.wa_estado.desde } : null,
    link_crm: link,
  };
}

/** Texto para el prompt del bot con los datos de las cuentas del cliente. */
function textoCuentas(cuentas) {
  return cuentas.map((c) => {
    const l = [`Cuenta "${c.nombre}"${c.plan ? ` (plan ${c.plan})` : ''}:`];
    if (c.cobros_abiertos.length) {
      l.push(`- Debe ${pesos(c.deuda)} en total:`);
      for (const x of c.cobros_abiertos) l.push(`  · ${x.descripcion}: ${pesos(x.total)}, ${x.estado === 'vencido' ? 'VENCIDO' : 'vence'} el ${dmy(x.vence)}${x.comprobante_pendiente ? ' (mandó un comprobante de transferencia que estamos revisando)' : ''}`);
    } else l.push('- No debe nada: está al día.');
    if (c.proximo_cobro) l.push(`- Próximo cobro: ${pesos(c.proximo_cobro.total)} el ${dmy(c.proximo_cobro.fecha)}.`);
    l.push(c.debito_activo ? '- Tiene el débito automático activo (el abono se cobra solo de la tarjeta).'
      : `- No tiene débito automático activo${c.debito_pendiente ? ' (tiene un link de adhesión pendiente)' : ''}.`);
    if (c.estado_cobranza && c.estado_cobranza !== 'al_dia') l.push(`- Estado de la cuenta: ${c.estado_cobranza.replace(/_/g, ' ')}.`);
    if (c.whatsapp) l.push(`- El WhatsApp de su bot figura ${c.whatsapp.estado === 'conectado' ? 'CONECTADO' : `"${c.whatsapp.estado}" (no está atendiendo)`}.`);
    if (c.conversaciones?.incluidas) l.push(`- Conversaciones del bot este mes: ${c.conversaciones.usadas} de ${c.conversaciones.incluidas} incluidas.`);
    if (c.link_crm) l.push(`- Su CRM: ${c.link_crm}`);
    return l.join('\n');
  }).join('\n\n');
}

/** Último aviso de cobro que salió por este número a ese teléfono (para entender si responde a eso). */
async function ultimoAvisoCobro(pool, telefono) {
  const k = casa.clave10(telefono);
  const [[m]] = await pool.execute(
    `SELECT message, created_at FROM wa_messages WHERE sent_by = 'cobranza' AND phone LIKE ? AND created_at > NOW() - INTERVAL 30 DAY
      ORDER BY id DESC LIMIT 1`, [`%${k}`]);
  return m ? { texto: m.message, at: m.created_at } : null;
}

/**
 * @param {string} telefono
 * @param {{ pool, cfg, telefonoBot }} ctx  pool del tenant de la casa
 */
async function identificar(telefono, { pool, cfg, telefonoBot = null }) {
  const k = casa.clave10(telefono);
  if (cfg.aviso_whatsapp && casa.clave10(cfg.aviso_whatsapp) === k) return { modo: 'admin', motivo: 'numero_avisos' };
  if (telefonoBot && casa.clave10(telefonoBot) === k) return { modo: 'admin', motivo: 'numero_propio' };
  const ids = await cuentasDelTelefono(telefono);
  if (!ids.length) return { modo: 'ventas' };
  const cuentas = (await Promise.all(ids.map((id) => resumenCuenta(id).catch((e) => { console.error('[casa] resumen de cuenta:', e.message); return null; })))).filter(Boolean);
  if (!cuentas.length) return { modo: 'ventas' };
  return { modo: 'cliente', cuentas, texto: textoCuentas(cuentas), ultimo_aviso_cobro: await ultimoAvisoCobro(pool, telefono) };
}

module.exports = { identificar, cuentasDelTelefono, resumenCuenta, textoCuentas, pesos, dmy };
