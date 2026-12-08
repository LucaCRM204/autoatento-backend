/**
 * ¿Es spam lo que escribió un prospecto al número de PymeAtenta? Lo decide el CRM con reglas fijas,
 * no solo la IA: un cliente real que escribe "Hola" no se puede perder.
 *
 * Spam solo en casos claros:
 *   - links o promociones, estafas, cripto/inversiones, contenido sexual, publicidad masiva;
 *   - o 2 o más mensajes claramente fuera de tema (la IA los marca y no son cortos ni ambiguos).
 * Nunca es spam un primer mensaje corto o ambiguo ("Hola", "Buenas tardes", "Info", "Precio?",
 * un emoji, un audio, una foto, un sticker): se contesta con una bienvenida.
 */
const SPAM_CLARO = [
  // links (http, www, acortadores, dominios sueltos)
  /https?:\/\/|\bwww\.|\b(bit\.ly|t\.me|tinyurl\.com|wa\.link|linktr\.ee)\b|\b[a-z0-9-]{3,}\.(com|net|org|io|xyz|top|ru|info|biz|link|click|online|site|shop)(\.ar)?\b/i,
  // cripto, inversiones y estafas típicas
  /\b(cripto\w*|crypto\w*|bitcoin|btc|usdt|binance|forex|trading|airdrop|nft)\b/i,
  /\b(inversi[oó]n|ganancias?|rendimientos?)\b[^.\n]{0,40}\b(garantizad[ao]s?|diari[ao]s?|asegurad[ao]s?|sin riesgo)\b/i,
  /\b(ganaste|sos (el|la) ganador|premio|sorteo|herencia|transferencia pendiente|c[oó]digo de verificaci[oó]n|pr[eé]stamo (aprobado|inmediato|sin requisitos))\b/i,
  // contenido sexual
  /\b(sexo|sexual|porno\w*|xxx|nudes?|desnud[ao]s?|onlyfans|escorts?|hot ?pics?)\b/i,
  // publicidad masiva / venta de servicios a PymeAtenta
  /\b(seguidores|followers|likes|backlinks|posicionamiento seo|lista de emails|base de datos de (clientes|emails))\b/i,
  /\b(promo(ci[oó]n)?|oferta|descuento)\b[^.\n]{0,60}\b(link|click|clic|entr[aá]|registr[aá]te|c[oó]digo|cup[oó]n)\b/i,
];

const MEDIA = /^\[El cliente mandó (una foto|un video|un documento|un sticker|un audio|un archivo)\]$/i;

/** Señal clara de spam en un texto. */
const spamClaro = (texto) => SPAM_CLARO.some((r) => r.test(String(texto || '')));

/** Corto o ambiguo: saludos, "info", "precio?", un emoji, un adjunto sin texto. Nunca cuenta como fuera de tema. */
function ambiguo(texto) {
  const t = String(texto || '').trim();
  if (!t || MEDIA.test(t)) return true;
  const sinEmojis = t.replace(/[\p{Extended_Pictographic}‍️]/gu, '').trim();
  if (!sinEmojis) return true;
  return sinEmojis.length <= 30 || sinEmojis.split(/\s+/).length <= 4;
}

/**
 * La IA marcó spam: ¿lo es de verdad? fueraDeTemaPrevios = cuántos mensajes claramente fuera de tema
 * mandó antes (lo guarda el chat). Devuelve { spam, fuera_de_tema, respuesta } con respuesta =
 * 'spam' (frase fija y pausa) | 'bienvenida' (primer contacto) | 'redirigir' (fuera de tema, sin pausar).
 */
function evaluar({ ultimo, textos = [], fueraDeTemaPrevios = 0 }) {
  const claro = [ultimo, ...textos].some(spamClaro);
  const cuenta = !ambiguo(ultimo);
  const fuera = fueraDeTemaPrevios + (cuenta ? 1 : 0);
  if (claro) return { spam: true, fuera_de_tema: fuera, respuesta: 'spam', motivo: 'señal clara (link, promoción, cripto, estafa o contenido sexual)' };
  if (fuera >= 2) return { spam: true, fuera_de_tema: fuera, respuesta: 'spam', motivo: `${fuera} mensajes fuera de tema` };
  // Corto o ambiguo: bienvenida. Fuera de tema (todavía no spam): se reencauza, sin pausar.
  return { spam: false, fuera_de_tema: fuera, respuesta: cuenta ? 'redirigir' : 'bienvenida', motivo: null };
}

module.exports = { evaluar, spamClaro, ambiguo, SPAM_CLARO };
