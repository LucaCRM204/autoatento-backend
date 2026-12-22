/**
 * ¿Quién le escribe al número de Sando Call?
 *   'admin'   el número de avisos o el propio número del bot: no se le responde
 *   'cliente' el teléfono es el WhatsApp de contacto de un tenant tipo "cliente" (no dado de baja)
 *   'ventas'  cualquier otro (prospecto)
 * Los datos de una cuenta solo se arman para los teléfonos registrados en ESA cuenta
 * (facturacion_clientes.telefono_whatsapp, comparando los últimos 10 dígitos).
 */
const { getControlPool } = require('../../tenancy/control');
const registry = require('../../tenancy/registry');
const casa = require('./config');


/** Tenants cliente cuyo WhatsApp de contacto coincide con el teléfono. */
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
  let link = null;
  try { link = require('../../tenancy/urls').linkTenant(t, '/'); } catch { link = null; }
  return {
    tenant_id: t.id,
    slug: t.slug,
    nombre: t.branding?.nombre || t.nombre,
    whatsapp: t.config?.wa_estado ? { estado: t.config.wa_estado.estado, desde: t.config.wa_estado.desde } : null,
    link_crm: link,
  };
}

/** Texto para el prompt del bot con los datos de las cuentas del cliente. */
function textoCuentas(cuentas) {
  return cuentas.map((c) => {
    const l = [`Cuenta "${c.nombre}":`];
    if (c.whatsapp) l.push(`- El WhatsApp de su bot figura ${c.whatsapp.estado === 'conectado' ? 'CONECTADO' : `"${c.whatsapp.estado}" (no está atendiendo)`}.`);
    if (c.link_crm) l.push(`- Su CRM: ${c.link_crm}`);
    return l.join('\n');
  }).join('\n\n');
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
  return { modo: 'cliente', cuentas, texto: textoCuentas(cuentas) };
}

module.exports = { identificar, cuentasDelTelefono, resumenCuenta, textoCuentas };
