/**
 * "state" de los flujos OAuth (Mercado Pago y Google): un JWT corto firmado con JWT_SECRET que
 * dice a qué cuenta y profesional vuelve el callback. Vence en 15 minutos.
 */
const jwt = require('jsonwebtoken');

const secreto = () => {
  const s = process.env.JWT_SECRET;
  if (!s) throw Object.assign(new Error('Falta JWT_SECRET'), { status: 503 });
  return s;
};
const firmar = (datos) => jwt.sign({ ...datos, tipo: 'oauth_agenda' }, secreto(), { expiresIn: '15m' });
function leer(state) {
  try {
    const d = jwt.verify(String(state || ''), secreto());
    return d.tipo === 'oauth_agenda' ? d : null;
  } catch {
    return null;
  }
}

/** URL pública del backend (para los redirect_uri y las notificaciones). */
const apiPublica = () => String(process.env.PUBLIC_API_URL
  || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/api` : 'http://localhost:3001/api')).replace(/\/+$/, '');

module.exports = { firmar, leer, apiPublica };
