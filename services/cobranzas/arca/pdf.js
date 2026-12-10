/**
 * PDF de la Factura C / Nota de crédito C con el QR de ARCA (RG 4291).
 * Datos del emisor: ARCA_RAZON_SOCIAL, ARCA_DOMICILIO, ARCA_INICIO_ACTIVIDADES, ARCA_CUIT.
 */
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const { plata } = require('../util');

const NOMBRE_TIPO = { 11: 'FACTURA', 13: 'NOTA DE CRÉDITO' };
const COND_IVA = { consumidor_final: 'Consumidor Final', monotributo: 'Responsable Monotributo', responsable_inscripto: 'IVA Responsable Inscripto', exento: 'IVA Sujeto Exento' };
const DOC = { 80: 'CUIT', 96: 'DNI', 99: 'Sin identificar' };
const dmy = (f) => String(f || '').slice(0, 10).split('-').reverse().join('/');

/** URL del QR: https://www.afip.gob.ar/fe/qr/?p=<base64 del JSON> */
function urlQR(f, cuitEmisor) {
  const datos = {
    ver: 1, fecha: String(f.fecha).slice(0, 10), cuit: Number(cuitEmisor), ptoVta: Number(f.punto_venta), tipoCmp: Number(f.cbte_tipo),
    nroCmp: Number(f.numero), importe: Number(f.importe), moneda: 'PES', ctz: 1, tipoDocRec: Number(f.doc_tipo),
    nroDocRec: Number(f.doc_numero) || 0, tipoCodAut: 'E', codAut: Number(f.cae),
  };
  return `https://www.afip.gob.ar/fe/qr/?p=${Buffer.from(JSON.stringify(datos)).toString('base64')}`;
}

async function generar(f, { items = [], receptor = {} } = {}) {
  const cuitEmisor = String(process.env.ARCA_CUIT || '').replace(/\D/g, '');
  const qr = await QRCode.toBuffer(urlQR(f, cuitEmisor), { margin: 1, width: 220 });
  const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `${NOMBRE_TIPO[f.cbte_tipo]} C ${String(f.punto_venta).padStart(5, '0')}-${String(f.numero).padStart(8, '0')}` } });
  const partes = [];
  doc.on('data', (b) => partes.push(b));
  const fin = new Promise((r) => doc.on('end', r));

  const W = doc.page.width - 80;
  doc.rect(40, 40, W, 110).stroke();
  doc.rect(40 + W / 2 - 25, 40, 50, 45).stroke();
  doc.fontSize(28).font('Helvetica-Bold').text('C', 40 + W / 2 - 25, 48, { width: 50, align: 'center' });
  doc.fontSize(7).font('Helvetica').text(`Cod. ${String(f.cbte_tipo).padStart(3, '0')}`, 40 + W / 2 - 25, 76, { width: 50, align: 'center' });
  doc.fontSize(13).font('Helvetica-Bold').text(process.env.ARCA_RAZON_SOCIAL || 'Sando Call', 50, 52, { width: W / 2 - 40 });
  doc.fontSize(8).font('Helvetica')
    .text(process.env.ARCA_DOMICILIO || '', 50, 72, { width: W / 2 - 40 })
    .text('Responsable Monotributo', 50, 96);
  const xd = 40 + W / 2 + 35;
  doc.fontSize(14).font('Helvetica-Bold').text(NOMBRE_TIPO[f.cbte_tipo], xd, 50);
  doc.fontSize(9).font('Helvetica')
    .text(`Punto de venta: ${String(f.punto_venta).padStart(5, '0')}   Comp. Nro: ${String(f.numero).padStart(8, '0')}`, xd, 72)
    .text(`Fecha de emisión: ${dmy(f.fecha)}`, xd, 86)
    .text(`CUIT: ${cuitEmisor}`, xd, 100)
    .text(`Inicio de actividades: ${process.env.ARCA_INICIO_ACTIVIDADES || '-'}`, xd, 114);
  if (f.homologacion) doc.fillColor('#b91c1c').fontSize(9).font('Helvetica-Bold').text('HOMOLOGACIÓN: comprobante de prueba, sin validez fiscal', 50, 132).fillColor('black');

  doc.rect(40, 158, W, 58).stroke();
  doc.fontSize(9).font('Helvetica')
    .text(`${DOC[f.doc_tipo] || 'Doc.'}: ${f.doc_tipo === 99 ? '-' : f.doc_numero}`, 50, 166)
    .text(`Apellido y nombre / Razón social: ${receptor.razon_social || 'Consumidor final'}`, 200, 166, { width: W - 170 })
    .text(`Condición frente al IVA: ${COND_IVA[receptor.condicion_iva] || 'Consumidor Final'}`, 50, 182)
    .text(`Domicilio: ${receptor.domicilio || '-'}`, 50, 198, { width: W - 20 });

  let y = 230;
  doc.rect(40, y, W, 18).fillAndStroke('#e5e7eb', 'black').fillColor('black');
  doc.font('Helvetica-Bold').fontSize(9).text('Descripción', 46, y + 5).text('Cant.', 330, y + 5, { width: 40, align: 'right' })
    .text('Precio unit.', 375, y + 5, { width: 80, align: 'right' }).text('Subtotal', 460, y + 5, { width: 90, align: 'right' });
  y += 24;
  doc.font('Helvetica').fontSize(9);
  for (const i of items) {
    doc.text(String(i.concepto), 46, y, { width: 280 }).text(String(i.cantidad), 330, y, { width: 40, align: 'right' })
      .text(plata(i.unitario), 375, y, { width: 80, align: 'right' }).text(plata(i.importe), 460, y, { width: 90, align: 'right' });
    y += Math.max(16, doc.heightOfString(String(i.concepto), { width: 280 }) + 4);
  }
  y += 10;
  doc.moveTo(40, y).lineTo(40 + W, y).stroke();
  doc.font('Helvetica-Bold').fontSize(12).text(`Importe total: ${plata(f.importe)}`, 300, y + 10, { width: 250, align: 'right' });

  const yq = doc.page.height - 190;
  doc.image(qr, 40, yq, { width: 110 });
  doc.font('Helvetica-Bold').fontSize(10).text(`CAE N°: ${f.cae}`, 170, yq + 20).text(`Vencimiento del CAE: ${dmy(f.cae_vto)}`, 170, yq + 38);
  doc.font('Helvetica').fontSize(8).text('Comprobante autorizado por ARCA. Esta Administración Federal no se responsabiliza por los datos ingresados en el detalle de la operación.', 170, yq + 60, { width: W - 140 });
  // Marca comercial (la razón social del emisor es ARCA_RAZON_SOCIAL)
  const marca = require('../../../marca');
  doc.fillColor(marca.COLOR).font('Helvetica-Bold').fontSize(9).text(marca.NOMBRE, 40, doc.page.height - 75, { lineBreak: false, continued: true })
    .fillColor('#4C5466').font('Helvetica').text(` · ${marca.FRASE}`, { lineBreak: false }).fillColor('black');
  doc.end();
  await fin;
  return Buffer.concat(partes);
}

module.exports = { generar, urlQR };
