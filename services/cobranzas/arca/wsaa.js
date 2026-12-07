/**
 * WSAA de ARCA: login con el certificado digital para obtener el Ticket de
 * Acceso (token + sign) de un servicio (wsfe). El TA dura 12 h y ARCA no da
 * otro mientras haya uno vigente: se guarda cifrado en la base de control
 * (ajustes.arca_ta_<ambiente>) para sobrevivir reinicios.
 *
 * Variables: ARCA_CERT y ARCA_KEY (PEM, o PEM en base64), ARCA_PRODUCCION=1 para producción.
 * ARCA_WSAA_URL pisa la URL (tests).
 */
const forge = require('node-forge');
const axios = require('axios');
const { getControlPool } = require('../../../tenancy/control');
const crypto = require('../../../tenancy/crypto');
const { flag } = require('../util');

const URLS = {
  homologacion: 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms',
  produccion: 'https://wsaa.afip.gov.ar/ws/services/LoginCms',
};
const ambiente = () => (flag('ARCA_PRODUCCION') ? 'produccion' : 'homologacion');
const urlWsaa = () => process.env.ARCA_WSAA_URL || URLS[ambiente()];

/** PEM directo o en base64 (más cómodo para cargar en Railway). */
function pem(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (s.includes('-----BEGIN')) return s.replace(/\\n/g, '\n');
  return Buffer.from(s, 'base64').toString('utf8');
}

function tra(servicio, ahora = new Date()) {
  const desde = new Date(ahora.getTime() - 10 * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const hasta = new Date(ahora.getTime() + 10 * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `<?xml version="1.0" encoding="UTF-8"?><loginTicketRequest version="1.0"><header><uniqueId>${Math.floor(ahora.getTime() / 1000)}</uniqueId><generationTime>${desde}</generationTime><expirationTime>${hasta}</expirationTime></header><service>${servicio}</service></loginTicketRequest>`;
}

/** CMS (PKCS#7 SignedData con el contenido incluido) en base64. */
function firmar(contenido, certPem, keyPem) {
  const cert = forge.pki.certificateFromPem(certPem);
  const key = forge.pki.privateKeyFromPem(keyPem);
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(contenido, 'utf8');
  p7.addCertificate(cert);
  p7.addSigner({
    key, certificate: cert, digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() },
    ],
  });
  p7.sign();
  return forge.util.encode64(forge.asn1.toDer(p7.toAsn1()).getBytes());
}

const desescapar = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const tag = (xml, nombre) => { const m = new RegExp(`<(?:\\w+:)?${nombre}[^>]*>([\\s\\S]*?)</(?:\\w+:)?${nombre}>`).exec(xml); return m ? m[1].trim() : null; };

async function pedirTA(servicio) {
  const certPem = pem(process.env.ARCA_CERT);
  const keyPem = pem(process.env.ARCA_KEY);
  if (!certPem || !keyPem) throw new Error('Faltan ARCA_CERT y ARCA_KEY');
  const cms = firmar(tra(servicio), certPem, keyPem);
  const sobre = `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov"><soapenv:Header/><soapenv:Body><wsaa:loginCms><wsaa:in0>${cms}</wsaa:in0></wsaa:loginCms></soapenv:Body></soapenv:Envelope>`;
  let xml;
  try {
    const r = await axios.post(urlWsaa(), sobre, { headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '' }, timeout: 30000, responseType: 'text' });
    xml = String(r.data);
  } catch (e) {
    const cuerpo = String(e.response?.data || '');
    throw new Error(`WSAA: ${tag(cuerpo, 'faultstring') || e.message}`);
  }
  const ret = desescapar(tag(xml, 'loginCmsReturn') || '');
  const token = tag(ret, 'token');
  const sign = tag(ret, 'sign');
  const vence = tag(ret, 'expirationTime');
  if (!token || !sign) throw new Error('WSAA: respuesta sin token');
  return { token, sign, vence };
}

const memoria = new Map();

/** Ticket de acceso vigente para el servicio (memoria -> base -> WSAA). */
async function ticket(servicio = 'wsfe') {
  const clave = `arca_ta_${ambiente()}_${servicio}`;
  const vigente = (t) => t && new Date(t.vence).getTime() - Date.now() > 5 * 60000;
  const m = memoria.get(clave);
  if (vigente(m)) return m;
  try {
    const [[r]] = await getControlPool().execute('SELECT valor FROM ajustes WHERE clave = ?', [clave]);
    if (r?.valor) {
      const t = crypto.decryptJSON(JSON.parse(r.valor));
      if (vigente(t)) { memoria.set(clave, t); return t; }
    }
  } catch { /* sin TA guardado o no se puede descifrar: se pide uno nuevo */ }
  const t = await pedirTA(servicio);
  memoria.set(clave, t);
  await getControlPool().execute('INSERT INTO ajustes (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', [clave, JSON.stringify(crypto.encryptJSON(t))]).catch(() => {});
  return t;
}

module.exports = { ticket, firmar, tra, pem, ambiente, tag, desescapar };
