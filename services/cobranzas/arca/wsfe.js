/**
 * wsfev1 de ARCA (factura electrónica). Solo lo que usa un monotributista:
 * Factura C (11) y Nota de crédito C (13), concepto 2 (servicios), en pesos.
 * ARCA_WSFE_URL pisa la URL (tests).
 */
const axios = require('axios');
const { ticket, ambiente, tag } = require('./wsaa');

const URLS = {
  homologacion: 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx',
  produccion: 'https://servicios1.afip.gov.ar/wsfev1/service.asmx',
};
const urlWsfe = () => process.env.ARCA_WSFE_URL || URLS[ambiente()];
const NS = 'http://ar.gov.afip.dif.FEV1/';

const cuit = () => String(process.env.ARCA_CUIT || '').replace(/\D/g, '');

async function soap(metodo, cuerpo) {
  const ta = await ticket('wsfe');
  const auth = `<ar:Auth><ar:Token>${ta.token}</ar:Token><ar:Sign>${ta.sign}</ar:Sign><ar:Cuit>${cuit()}</ar:Cuit></ar:Auth>`;
  const sobre = `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="${NS}"><soapenv:Header/><soapenv:Body><ar:${metodo}>${auth}${cuerpo}</ar:${metodo}></soapenv:Body></soapenv:Envelope>`;
  try {
    const r = await axios.post(urlWsfe(), sobre, { headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `${NS}${metodo}` }, timeout: 30000, responseType: 'text' });
    return String(r.data);
  } catch (e) {
    throw new Error(`wsfev1 ${metodo}: ${tag(String(e.response?.data || ''), 'faultstring') || e.message}`);
  }
}

/** Errores y observaciones de una respuesta ("código: mensaje"). */
function mensajes(xml, bloque) {
  const b = tag(xml, bloque);
  if (!b) return [];
  return [...b.matchAll(/<Code>(\d+)<\/Code>\s*<Msg>([\s\S]*?)<\/Msg>/g)].map((m) => `${m[1]}: ${m[2]}`);
}

async function ultimoAutorizado(ptoVta, cbteTipo) {
  const xml = await soap('FECompUltimoAutorizado', `<ar:PtoVta>${ptoVta}</ar:PtoVta><ar:CbteTipo>${cbteTipo}</ar:CbteTipo>`);
  const errores = mensajes(xml, 'Errors');
  if (errores.length) throw new Error(`ARCA: ${errores.join(' | ')}`);
  return Number(tag(xml, 'CbteNro') || 0);
}

const aaaammdd = (f) => String(f).slice(0, 10).replace(/-/g, '');

/**
 * Pide el CAE. c: { ptoVta, cbteTipo, numero, fecha 'YYYY-MM-DD', importe, docTipo, docNro,
 *                   condIvaReceptor, servDesde, servHasta, vtoPago, asociado? { tipo, ptoVta, nro, fecha } }
 */
async function solicitarCAE(c) {
  const imp = Number(c.importe).toFixed(2);
  const asoc = c.asociado
    ? `<ar:CbtesAsoc><ar:CbteAsoc><ar:Tipo>${c.asociado.tipo}</ar:Tipo><ar:PtoVta>${c.asociado.ptoVta}</ar:PtoVta><ar:Nro>${c.asociado.nro}</ar:Nro><ar:Cuit>${cuit()}</ar:Cuit><ar:CbteFch>${aaaammdd(c.asociado.fecha)}</ar:CbteFch></ar:CbteAsoc></ar:CbtesAsoc>`
    : '';
  const cuerpo = `<ar:FeCAEReq><ar:FeCabReq><ar:CantReg>1</ar:CantReg><ar:PtoVta>${c.ptoVta}</ar:PtoVta><ar:CbteTipo>${c.cbteTipo}</ar:CbteTipo></ar:FeCabReq><ar:FeDetReq><ar:FECAEDetRequest>`
    + `<ar:Concepto>2</ar:Concepto><ar:DocTipo>${c.docTipo}</ar:DocTipo><ar:DocNro>${c.docNro}</ar:DocNro>`
    + `<ar:CbteDesde>${c.numero}</ar:CbteDesde><ar:CbteHasta>${c.numero}</ar:CbteHasta><ar:CbteFch>${aaaammdd(c.fecha)}</ar:CbteFch>`
    + `<ar:ImpTotal>${imp}</ar:ImpTotal><ar:ImpTotConc>0.00</ar:ImpTotConc><ar:ImpNeto>${imp}</ar:ImpNeto><ar:ImpOpEx>0.00</ar:ImpOpEx><ar:ImpTrib>0.00</ar:ImpTrib><ar:ImpIVA>0.00</ar:ImpIVA>`
    + `<ar:FchServDesde>${aaaammdd(c.servDesde)}</ar:FchServDesde><ar:FchServHasta>${aaaammdd(c.servHasta)}</ar:FchServHasta><ar:FchVtoPago>${aaaammdd(c.vtoPago)}</ar:FchVtoPago>`
    + `<ar:MonId>PES</ar:MonId><ar:MonCotiz>1</ar:MonCotiz><ar:CondicionIVAReceptorId>${c.condIvaReceptor}</ar:CondicionIVAReceptorId>${asoc}`
    + '</ar:FECAEDetRequest></ar:FeDetReq></ar:FeCAEReq>';
  const xml = await soap('FECAESolicitar', cuerpo);
  const resultado = tag(xml, 'Resultado');
  const cae = tag(xml, 'CAE');
  const errores = [...mensajes(xml, 'Errors'), ...mensajes(xml, 'Observaciones')];
  if (resultado !== 'A' || !cae) throw new Error(`ARCA rechazó el comprobante: ${errores.join(' | ') || resultado || 'sin detalle'}`);
  const vto = tag(xml, 'CAEFchVto');
  return { cae, cae_vto: vto ? `${vto.slice(0, 4)}-${vto.slice(4, 6)}-${vto.slice(6, 8)}` : null, observaciones: errores };
}

module.exports = { ultimoAutorizado, solicitarCAE, cuit, urlWsfe };
