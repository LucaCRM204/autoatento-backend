/**
 * Marca de la plataforma: Sando Call (antes se llamaba de otra forma; ese nombre ya no se muestra en ningún lado).
 *
 *   SITIO_URL   sitio público (hoy https://sando-call.vercel.app; con el dominio, https://sandocall.com.ar).
 *               Es la única fuente de los links al sitio: backend, bot (por la config de la casa) y frontend
 *               (por /api/public/tenant y /api/public/marca).
 *   APP_URL     frontend (para el logo de los mails).
 *
 * Atiendex conserva su marca propia ("Atiendex, de Sando Call") y las llamadas con IA son "Sando Call · Llamadas con IA".
 */
const NOMBRE = 'Sando Call';
const FRASE = 'Conectamos personas. Impulsamos negocios.';
const ATIENDEX = 'Atiendex, de Sando Call';
const LLAMADAS = 'Sando Call · Llamadas con IA';
const WHATSAPP = '+54 9 11 5457-7623';
const COLOR = '#0057FF';
const SITIO_DEFAULT = 'https://sando-call.vercel.app';

const sinBarra = (u) => String(u || '').trim().replace(/\/+$/, '');

function sitioUrl() {
  return sinBarra(process.env.SITIO_URL) || SITIO_DEFAULT;
}

/** Isotipo (auriculares) servido por el frontend, para los mails. */
function logoUrl() {
  const app = sinBarra(process.env.APP_URL) || 'https://pymeatenta-app.vercel.app';
  return `${app}/sando-mark.png`;
}

// El nombre anterior escrito de cualquier forma visible ("Pyme Atenta", "PYMEATENTA"…), pero no slugs,
// variables ni dominios en minúscula (pymeatenta, PYMEATENTA_BOT_URL, pymeatenta-app.vercel.app).
const VIEJA = /\bPyme\s?Atenta\b|\bPYME\s?ATENTA\b(?!_)/g;

/** Reemplaza el nombre anterior por Sando Call en un texto que va a ver alguien (entrenamiento, avisos). */
function sinMarcaVieja(texto) {
  return typeof texto === 'string' ? texto.replace(VIEJA, NOMBRE) : texto;
}

/** Lo que el frontend y el bot necesitan saber de la marca. */
function publica() {
  return { nombre: NOMBRE, frase: FRASE, atiendex: ATIENDEX, llamadas: LLAMADAS, whatsapp: WHATSAPP, color: COLOR, sitio_url: sitioUrl() };
}

module.exports = { NOMBRE, FRASE, ATIENDEX, LLAMADAS, WHATSAPP, COLOR, sitioUrl, logoUrl, sinMarcaVieja, publica, VIEJA };
