/**
 * Mensajes de sistema por el número de WhatsApp de PymeAtenta (tenant "casa", COBRANZAS_WA_SLUG):
 * links para elegir contraseña, link para vincular el WhatsApp de una cuenta, avisos de caída.
 *
 * - El texto puede llevar un link de un solo uso: NO se guarda en el chat (wa_messages) ni se loguea.
 * - A teléfonos de prueba (549110000…) no se manda nada: se simula ({ simulado: true }).
 * - Nunca tira: devuelve { ok, motivo? }.
 */
const registry = require('../tenancy/registry');
const { runWithTenant } = require('../tenancy/context');
const casa = require('./casa/config');

const digitos = (s) => String(s || '').replace(/\D/g, '');
/** Teléfono argentino a formato de WhatsApp (549 + área + número). Acepta 11..., 15..., +54 9 ... */
function normalizar(tel) {
  let d = digitos(tel);
  if (!d) return null;
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) d = `549${d}`; // 11 2345-6789
  else if (d.startsWith('54') && !d.startsWith('549') && d.length === 12) d = `549${d.slice(2)}`;
  return d.length >= 11 && d.length <= 15 ? d : null;
}

async function tenantCasa() {
  return registry.getBySlug(casa.casaSlug());
}

/** Manda un texto a un teléfono desde el número de PymeAtenta. */
async function enviar(telefono, texto) {
  const tel = normalizar(telefono);
  if (!tel) return { ok: false, motivo: 'telefono_invalido' };
  if (casa.esPrueba(tel)) return { ok: true, simulado: true, telefono: tel };
  if (!process.env.PYMEATENTA_BOT_URL || !process.env.PYMEATENTA_BOT_SECRET) return { ok: false, motivo: 'bot_sin_configurar' };
  const t = await tenantCasa().catch(() => null);
  if (!t) return { ok: false, motivo: 'sin_numero_pymeatenta' };
  if (t.config?.wa_estado?.estado && t.config.wa_estado.estado !== 'conectado') return { ok: false, motivo: 'numero_desconectado' };
  try {
    const waBot = require('./waBot');
    await runWithTenant(t, () => waBot.llamarBot('post', '/enviar', { telefono: tel, texto: String(texto).slice(0, 4000) }, { tenant: t, timeout: 30000 }));
    return { ok: true, telefono: tel };
  } catch (e) {
    console.error('[waCasa] no salió el WhatsApp:', e.status || '', e.message.replace(/https?:\/\/\S+/g, '[link]'));
    return { ok: false, motivo: 'error_bot' };
  }
}

/** Aviso al dueño de PymeAtenta (número configurado en Panel → Bot de WhatsApp, o "Mensajes para mí"). */
async function avisarAlDueno(texto) {
  const t = await tenantCasa().catch(() => null);
  if (!t || !process.env.PYMEATENTA_BOT_URL) return { ok: false, motivo: 'bot_sin_configurar' };
  if (t.config?.wa_estado?.estado && t.config.wa_estado.estado !== 'conectado') return { ok: false, motivo: 'numero_desconectado' };
  try {
    const { destinoAvisos, } = require('./casa/avisos');
    const waBot = require('./waBot');
    const destino = destinoAvisos(t);
    await runWithTenant(t, () => waBot.llamarBot('post', '/avisar', { telefono: destino || null, texto }, { tenant: t, timeout: 30000 }));
    return { ok: true };
  } catch (e) {
    console.error('[waCasa] aviso al dueño:', e.message);
    return { ok: false, motivo: 'error_bot' };
  }
}

const MOTIVOS = {
  telefono_invalido: 'El teléfono no es válido (cargalo con código de área, ej. 11 2345 6789)',
  bot_sin_configurar: 'El número de WhatsApp de PymeAtenta no está configurado',
  sin_numero_pymeatenta: 'No se encontró el número de WhatsApp de PymeAtenta',
  numero_desconectado: 'El WhatsApp de PymeAtenta está desconectado: copiá el link y mandalo a mano',
  error_bot: 'El WhatsApp no salió: copiá el link y mandalo a mano',
};

module.exports = { enviar, avisarAlDueno, normalizar, MOTIVOS, tenantCasa };
