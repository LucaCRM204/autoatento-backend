/**
 * Marca de la plataforma: Alluma CRM (crmalluma.com.ar). Antes se llamó Sando Call (y antes de otra forma).
 * Cada concesionaria ve su propia marca y logo (branding del tenant); esto es lo de la plataforma:
 * login sin tenant, panel, mails y "con tecnología de".
 *
 *   APP_URL   frontend (para el logo de los mails).
 *
 * El número de WhatsApp propio de la plataforma (services/casa) sigue siendo la línea de ventas de
 * Sando Call (sitio SITIO_URL, hoy https://sando-call.vercel.app): esa marca va aparte, en CASA.
 */
const NOMBRE = 'Alluma CRM';
const FRASE = 'Leads, seguimiento y WhatsApp para equipos de venta.';
const COLOR = '#1E6BFF';
// Atiendex y Llamadas con IA: ocultos y apagados para las concesionarias (tenancy/modules.js)
const ATIENDEX = 'Atiendex';
const LLAMADAS = 'Llamadas con IA';

// Línea de ventas de Sando Call (bot del número propio, services/casa): no cambia de marca.
const CASA = { nombre: 'Sando Call', frase: 'Conectamos personas. Impulsamos negocios.', whatsapp: '+54 9 11 5457-7623', color: '#0057FF' };
const SITIO_DEFAULT = 'https://sando-call.vercel.app';

const sinBarra = (u) => String(u || '').trim().replace(/\/+$/, '');

function sitioUrl() {
  return sinBarra(process.env.SITIO_URL) || SITIO_DEFAULT;
}

/** Isotipo de Alluma CRM servido por el frontend, para los mails. */
function logoUrl() {
  const app = sinBarra(process.env.APP_URL) || 'https://pymeatenta-app.vercel.app';
  return `${app}/alluma-mark.png`;
}

// El nombre más viejo escrito de cualquier forma visible ("Pyme Atenta", "PYMEATENTA"…), pero no slugs,
// variables ni dominios en minúscula (pymeatenta, PYMEATENTA_BOT_URL, pymeatenta-app.vercel.app).
const VIEJA = /\bPyme\s?Atenta\b|\bPYME\s?ATENTA\b(?!_)/g;

/** Reemplaza el nombre más viejo por Sando Call en un texto del bot de ventas (entrenamiento, avisos). */
function sinMarcaVieja(texto) {
  return typeof texto === 'string' ? texto.replace(VIEJA, CASA.nombre) : texto;
}

/** Lo que el frontend necesita saber de la marca de la plataforma. */
function publica() {
  return { nombre: NOMBRE, frase: FRASE, color: COLOR, atiendex: ATIENDEX, llamadas: LLAMADAS };
}

/** Marca del bot de ventas del número propio (Sando Call). */
function casaPublica() {
  return { ...CASA, sitio_url: sitioUrl() };
}

module.exports = { NOMBRE, FRASE, ATIENDEX, LLAMADAS, COLOR, CASA, sitioUrl, logoUrl, sinMarcaVieja, publica, casaPublica, VIEJA };
