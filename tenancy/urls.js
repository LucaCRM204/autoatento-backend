/**
 * URLs públicas y CORS: todo sale de variables de entorno, así el día que
 * exista app.pymeatenta.com.ar solo cambia la variable.
 *
 *   APP_URL        URL del frontend compartido (hoy https://pymeatenta-app.vercel.app).
 *                  Links de invitación y de recuperación de contraseña.
 *   CORS_ORIGINS   orígenes permitidos, separados por coma. Además se permiten
 *                  siempre: APP_URL, autoatento.vercel.app (hasta terminar la
 *                  migración), <slug>.BASE_DOMAIN, los dominios propios de los
 *                  tenants y, fuera de producción, localhost.
 *                  Si CORS_ORIGINS está vacía se mantiene el comportamiento
 *                  anterior (cualquier origen), para no romper un deploy que
 *                  todavía no la tiene cargada.
 */
const env = require('./env');
const registry = require('./registry');
const { slugDeHost } = require('./subdominios');

const sinBarra = (u) => String(u || '').trim().replace(/\/+$/, '');

/** Se mantiene mientras dure la migración desde AutoAtento (el demo sigue andando ahí). */
const ORIGENES_LEGADO = ['https://autoatento.vercel.app'];

function appUrl() {
  return sinBarra(process.env.APP_URL) || (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:5173');
}

/**
 * URL del CRM de un tenant: dominio propio > subdominio de BASE_DOMAIN >
 * APP_URL/t/<slug> (frontend compartido, el tenant va en el path).
 */
function urlTenant(tenant) {
  if (!tenant) return appUrl();
  const propio = (tenant.dominios || [])[0];
  if (propio) return `https://${propio}`;
  if (env.BASE_DOMAIN) return `https://${tenant.slug}.${env.BASE_DOMAIN}`;
  const base = appUrl();
  if (/^http:\/\/localhost(:\d+)?$/.test(base)) return `${base}/?tenant=${encodeURIComponent(tenant.slug)}`;
  return `${base}/t/${encodeURIComponent(tenant.slug)}`;
}

/** Arma un link dentro del CRM del tenant: linkTenant(t, 'restablecer', { token }) */
function linkTenant(tenant, ruta, params = {}) {
  const base = urlTenant(tenant);
  const u = new URL(base);
  const extra = String(ruta || '').replace(/^\/+/, '');
  if (extra) u.pathname = `${u.pathname.replace(/\/+$/, '')}/${extra}`;
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

function origenesConfigurados() {
  return String(process.env.CORS_ORIGINS || '').split(',').map(sinBarra).filter(Boolean);
}

/** ¿Se permite este Origin? (callback del paquete cors) */
function origenPermitido(origin) {
  if (!origin) return true; // curl, server-to-server, mismo origen
  const lista = origenesConfigurados();
  if (!lista.length) return true; // sin CORS_ORIGINS: comportamiento anterior
  const o = sinBarra(origin).toLowerCase();
  if (lista.map((x) => x.toLowerCase()).includes(o)) return true;
  if (appUrl() && o === appUrl().toLowerCase()) return true;
  if (ORIGENES_LEGADO.includes(o)) return true;
  let host;
  try { host = new URL(o).hostname; } catch { return false; }
  if (process.env.NODE_ENV !== 'production' && /(^|\.)localhost$|^127\.0\.0\.1$/.test(host)) return true;
  if (env.BASE_DOMAIN && slugDeHost(host)) return true;
  // Dominio propio de un tenant (caché del registro, sin ir a la base)
  return registry.tieneDominio(host);
}

function corsOrigin(origin, cb) {
  cb(null, origenPermitido(origin));
}

module.exports = { appUrl, urlTenant, linkTenant, origenPermitido, corsOrigin, ORIGENES_LEGADO };
