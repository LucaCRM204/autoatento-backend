/**
 * Configuración del tenant actual con fallback a variables de entorno.
 *
 *   tenantConfig('wa_bot_url', 'WA_BOT_URL')     -> config pública
 *   tenantSecret('wa_bot_key', 'WA_BOT_KEY')     -> secreto descifrado
 *
 * Ojo con el fallback a env en producción multi-tenant: un WA_BOT_KEY global
 * lo usarían TODOS los tenants que no tengan el suyo (ver MULTITENANT.md).
 */
const { currentTenant } = require('./context');
const registry = require('./registry');

const vacio = (v) => v === undefined || v === null || v === '';

function tenantConfig(key, envVar = null, def = undefined) {
  const t = currentTenant();
  const v = t?.config?.[key];
  if (!vacio(v)) return v;
  if (envVar && !vacio(process.env[envVar])) return process.env[envVar];
  return def;
}

function tenantSecret(key, envVar = null, def = undefined) {
  const t = currentTenant();
  const v = t ? registry.secretsOf(t)[key] : undefined;
  if (!vacio(v)) return v;
  if (envVar && !vacio(process.env[envVar])) return process.env[envVar];
  return def;
}

/**
 * Bot de WhatsApp del tenant: { url, key }. Sale de tenants.config
 * (wa_bot_url / wa_bot_key cifrada) con fallback a WA_BOT_URL / WA_BOT_KEY.
 * Sin default hardcodeado: antes caía al bot de Fiat.
 */
/**
 * ¿Este tenant puede usar el bot global (WA_BOT_URL / WA_BOT_KEY)?
 * Antes lo usaba cualquier tenant sin bot propio: un cliente nuevo terminaba
 * mandando WhatsApp por el bot de otro. Ahora solo:
 *   - los slugs de WA_BOT_FALLBACK_TENANTS (separados por coma), o
 *   - si esa variable no está, los tenants de antes del multi-rubro (sin
 *     config.rubro: el demo y la migración), para no romper lo que anda.
 * Los tenants que se crean desde el panel siempre tienen rubro: nunca caen acá.
 */
function puedeUsarBotGlobal(t = currentTenant()) {
  if (!t) return false;
  const lista = String(process.env.WA_BOT_FALLBACK_TENANTS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (lista.length) return lista.includes(t.slug);
  return !t.config?.rubro;
}

/**
 * Bot de WhatsApp del tenant, en este orden:
 *   1. bot propio del tenant (config.wa_bot_url / wa_bot_key)          tipo 'propio'
 *   2. bot global viejo (WA_BOT_URL / WA_BOT_KEY, ver puedeUsarBotGlobal) tipo 'propio'
 *   3. bot de la plataforma, multi-cliente (PYMEATENTA_BOT_URL + PYMEATENTA_BOT_SECRET):
 *      url = <PYMEATENTA_BOT_URL>/t/<slug>                              tipo 'pymeatenta'
 */
function waBot(t = currentTenant()) {
  const global = puedeUsarBotGlobal(t);
  const url = String(tenantConfig('wa_bot_url', global ? 'WA_BOT_URL' : null, '') || '').replace(/\/$/, '');
  if (url) return { url, key: tenantSecret('wa_bot_key', global ? 'WA_BOT_KEY' : null, '') || '', tipo: 'propio' };
  const base = String(process.env.PYMEATENTA_BOT_URL || '').replace(/\/$/, '');
  if (base && t) return { url: `${base}/t/${t.slug}`, key: process.env.PYMEATENTA_BOT_SECRET || '', tipo: 'pymeatenta', base };
  return { url: '', key: '', tipo: null };
}

// ---------- Marcas del tenant ----------
// tenants.config.marcas = ['fiat', 'jeep'] (habilitadas) y marca_default = 'fiat'.
// Nada hardcodeado: sin config, la marca queda en null salvo que venga una.
const normMarca = (m) => String(m ?? '').trim().toLowerCase().slice(0, 30);

function marcasTenant() {
  const l = tenantConfig('marcas');
  return Array.isArray(l) ? l.map(normMarca).filter(Boolean) : [];
}

function marcaDefault() {
  return normMarca(tenantConfig('marca_default')) || marcasTenant()[0] || null;
}

/** ¿Se puede usar esta marca? Con lista configurada, tiene que estar en la lista. */
function marcaPermitida(m) {
  const n = normMarca(m);
  if (!n) return false;
  const lista = marcasTenant();
  return lista.length ? lista.includes(n) : true;
}

/** Para webhooks/bot: la del payload si está habilitada; si no, la default. */
function resolverMarca(m) {
  const n = normMarca(m);
  if (n && marcasTenant().includes(n)) return n;
  return marcaDefault();
}

/** Nombre visible del tenant (branding), con fallback a Alluma CRM. */
function tenantNombre(tenant = currentTenant()) {
  return tenant?.branding?.nombre || tenant?.nombre || 'Alluma CRM';
}

/**
 * Config del CRM del tenant actual (plantilla del rubro + cambios del tenant):
 * etapas, campos, etiquetas, fuentes, vocabulario, plantillas y prompts.
 */
function crmTenant(tenant = currentTenant()) {
  return require('../rubros').configCrm(tenant?.config || {}, { scoring: !!tenant?.modulos?.scoring });
}

/** Claves de etapas del tenant, opcionalmente filtradas por tipo (abierta, ganada, perdida, invalida, bloqueada). */
function etapasTenant(...tipos) {
  const etapas = crmTenant().etapas || [];
  return (tipos.length ? etapas.filter((e) => tipos.includes(e.tipo)) : etapas).map((e) => e.key);
}

module.exports = {
  puedeUsarBotGlobal,
  tenantConfig, tenantSecret, tenantNombre, waBot, crmTenant, etapasTenant,
  normMarca, marcasTenant, marcaDefault, marcaPermitida, resolverMarca,
};
