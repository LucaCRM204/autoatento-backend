/**
 * Avisos de cobranzas.
 *   cliente(): campana del CRM (dueños y admins) + email de facturación
 *              + WhatsApp si COBRANZAS_WHATSAPP=1 y el cliente cargó su número.
 *   admin():   aviso en el panel (Avisos) + email a COBRANZAS_EMAIL_ADMIN si está.
 * Nunca tiran: un aviso que no sale no corta la cobranza.
 */
const axios = require('axios');
const avisos = require('../avisos');
const mailer = require('../mailer');
const { flag } = require('./util');

async function whatsapp(telefono, texto) {
  const base = String(process.env.PYMEATENTA_BOT_URL || '').replace(/\/+$/, '');
  const slug = process.env.COBRANZAS_WA_SLUG || 'pymeatenta';
  if (!flag('COBRANZAS_WHATSAPP') || !base || !telefono) return { ok: false, motivo: 'apagado' };
  const tel = String(telefono).replace(/\D/g, '');
  if (require('../prueba').esTelefonoPrueba(tel)) return { ok: false, motivo: 'prueba' };
  try {
    const r = await axios.post(`${base}/t/${slug}/enviar`, { telefono: tel, texto },
      { headers: { 'x-agent-key': process.env.PYMEATENTA_BOT_SECRET || '' }, timeout: 15000 });
    await guardarEnElChat(slug, tel, texto, r.data?.wa_id);
    return { ok: true };
  } catch (e) {
    console.error('[cobranzas] WhatsApp no salió:', e.response?.data?.error || e.message);
    return { ok: false, motivo: 'error' };
  }
}

/**
 * El aviso queda en el chat del número de Sando Call (sent_by 'cobranza'): si el cliente
 * responde, el bot sabe de qué cobro le hablan. No pausa el bot.
 */
async function guardarEnElChat(slug, telefono, texto, waId) {
  try {
    const t = await require('../../tenancy/registry').getBySlug(slug);
    if (!t) return;
    const waBot = require('../waBot');
    await require('../../tenancy/context').runWithTenant(t, () => waBot.guardarMensaje({
      telefono, direccion: 'out', enviadoPor: 'cobranza', texto, waId: waId || undefined, timestamp: Date.now(),
    }));
  } catch (e) {
    console.error('[cobranzas] no se pudo guardar el aviso en el chat:', e.message);
  }
}

/** { tenant, fact, tipo, titulo, mensaje, link?, boton?, adjuntos? } */
async function cliente({ tenant, fact, tipo = 'cobranza', titulo, mensaje, link = null, boton = null, adjuntos = null }) {
  const r = { crm: 0, email: false, whatsapp: false };
  try { r.crm = await avisos.avisarDuenos(tenant, { tipo, titulo, mensaje }); } catch (e) { console.error(`[cobranzas] aviso CRM ${tenant.slug}:`, e.message); }
  if (fact?.email_facturacion) {
    const m = await mailer.enviar({
      para: fact.email_facturacion, asunto: `${titulo} · ${tenant.nombre}`, titulo, parrafos: [mensaje],
      ...(link ? { link, boton: boton || 'Ver y pagar' } : {}), adjuntos,
      pie: 'Sando Call · Este email es automático. Ante cualquier duda respondé por WhatsApp.',
    }).catch(() => ({ ok: false }));
    r.email = !!m.ok;
  }
  if (fact?.telefono_whatsapp) r.whatsapp = (await whatsapp(fact.telefono_whatsapp, `${titulo}\n${mensaje}${link ? `\n${link}` : ''}`)).ok;
  return r;
}

/** { tenantId, tipo, nivel, titulo, clave, detalle } */
async function admin({ tenantId = null, tipo, nivel = 'info', titulo, clave = null, detalle = null }) {
  let nuevo = false;
  try { nuevo = (await avisos.crear({ tenantId, tipo, nivel, titulo, clave, detalle })).nuevo; } catch (e) { console.error('[cobranzas] aviso panel:', e.message); }
  if (nuevo && process.env.COBRANZAS_EMAIL_ADMIN) {
    await mailer.enviar({ para: process.env.COBRANZAS_EMAIL_ADMIN, asunto: `[Cobranzas] ${titulo}`.slice(0, 180), titulo, parrafos: [titulo] }).catch(() => {});
  }
  return nuevo;
}

module.exports = { cliente, admin, whatsapp, guardarEnElChat };
