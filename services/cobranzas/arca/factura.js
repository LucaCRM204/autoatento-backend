/**
 * Factura C por cada pago acreditado y Nota de crédito C por cada anulación.
 * Banderas: ARCA_HABILITADO=1 (emite), ARCA_PRODUCCION=1 (producción; si no, homologación).
 * Variables: ARCA_CUIT, ARCA_PUNTO_VENTA, ARCA_CERT, ARCA_KEY (+ datos del emisor para el PDF).
 * Los clientes "no facturar" no se facturan.
 */
const { getControlPool } = require('../../../tenancy/control');
const registry = require('../../../tenancy/registry');
const wsfe = require('./wsfe');
const pdf = require('./pdf');
const notificar = require('../notificar');
const { r2, hoyAR, fecha, parseJSON, flag, finDeMes } = require('../util');

const habilitado = () => flag('ARCA_HABILITADO') && !!process.env.ARCA_CUIT && !!process.env.ARCA_PUNTO_VENTA && !!process.env.ARCA_CERT && !!process.env.ARCA_KEY;
const COND_IVA_ID = { responsable_inscripto: 1, exento: 4, consumidor_final: 5, monotributo: 6 };

/** Receptor según los datos de facturación (sin datos: consumidor final). */
function receptor(fact) {
  const doc = String(fact?.doc_numero || '').replace(/\D/g, '');
  if (fact?.doc_tipo === 'CUIT' && doc.length === 11) return { docTipo: 80, docNro: doc };
  if (fact?.doc_tipo === 'DNI' && doc.length >= 7) return { docTipo: 96, docNro: doc };
  return { docTipo: 99, docNro: '0' };
}

/** Período del servicio facturado: el mes del abono, o el día del cobro. */
function servicio(c) {
  if (c.periodo) return { desde: `${c.periodo}-01`, hasta: finDeMes(c.periodo) };
  return { desde: c.fecha, hasta: c.fecha };
}

/** Renglones del PDF: los ítems del cobro + el recargo o la diferencia, para que sumen lo facturado. */
function lineas(c, tipo, importe, asociada) {
  if (tipo !== 'factura_c') {
    return [{ concepto: `Anulación de la factura C ${String(asociada.punto_venta).padStart(5, '0')}-${String(asociada.numero).padStart(8, '0')}`, cantidad: 1, unitario: importe, importe }];
  }
  const items = c.items.filter((i) => Number(i.importe) !== 0);
  const ajuste = r2(importe - items.reduce((a, i) => a + Number(i.importe), 0));
  if (Math.abs(ajuste) > 0.01) items.push({ concepto: ajuste > 0 ? 'Recargo por mora' : 'Diferencia no cobrada', cantidad: 1, unitario: ajuste, importe: ajuste });
  return items;
}

async function emitir({ c, fact, tipo, asociada = null, hoy = hoyAR() }) {
  const pool = getControlPool();
  const cbteTipo = tipo === 'factura_c' ? 11 : 13;
  const ptoVta = Number(process.env.ARCA_PUNTO_VENTA);
  const rec = receptor(fact);
  const importe = r2(c.pagado_monto ?? c.total);
  // Reserva la fila (cobro + tipo únicos): un mismo pago no se factura dos veces
  const [ins] = await pool.execute(
    `INSERT IGNORE INTO facturas (cobro_id, tenant_id, tipo, cbte_tipo, punto_venta, fecha, importe, doc_tipo, doc_numero, receptor, estado, homologacion, asociada_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pendiente', ?, ?)`,
    [c.id, c.tenant_id, tipo, cbteTipo, ptoVta, hoy, importe, rec.docTipo, rec.docNro,
      JSON.stringify({ razon_social: fact?.razon_social || null, condicion_iva: fact?.condicion_iva || 'consumidor_final', domicilio: fact?.domicilio || null, email: fact?.email_facturacion || null }),
      flag('ARCA_PRODUCCION') ? 0 : 1, asociada?.id || null]);
  let [[f]] = await pool.execute('SELECT * FROM facturas WHERE cobro_id = ? AND tipo = ?', [c.id, tipo]);
  if (!ins.affectedRows && f.estado === 'emitida') return f; // ya estaba
  try {
    // El número se pide bajo lock: dos emisiones a la vez no pueden tomar el mismo
    const conn = await pool.getConnection();
    let cae;
    let numero;
    try {
      const [[l]] = await conn.query('SELECT GET_LOCK(?, 30) AS ok', [`arca:${ptoVta}:${cbteTipo}`]);
      if (!l.ok) throw new Error('No se pudo tomar el turno para numerar');
      numero = (await wsfe.ultimoAutorizado(ptoVta, cbteTipo)) + 1;
      const serv = servicio(c);
      cae = await wsfe.solicitarCAE({
        ptoVta, cbteTipo, numero, fecha: hoy, importe, docTipo: rec.docTipo, docNro: rec.docNro,
        condIvaReceptor: COND_IVA_ID[fact?.condicion_iva] || 5, servDesde: serv.desde, servHasta: serv.hasta, vtoPago: hoy,
        asociado: asociada ? { tipo: 11, ptoVta: asociada.punto_venta, nro: asociada.numero, fecha: fecha(asociada.fecha) } : null,
      });
    } finally {
      await conn.query('SELECT RELEASE_LOCK(?)', [`arca:${ptoVta}:${cbteTipo}`]).catch(() => {});
      conn.release();
    }
    await pool.execute("UPDATE facturas SET numero = ?, cae = ?, cae_vto = ?, fecha = ?, estado = 'emitida', error = NULL WHERE id = ?", [numero, cae.cae, cae.cae_vto, hoy, f.id]);
    [[f]] = await pool.execute('SELECT * FROM facturas WHERE id = ?', [f.id]);
    const archivo = await pdf.generar({ ...f, fecha: hoy, cae_vto: cae.cae_vto }, { items: lineas(c, tipo, importe, asociada), receptor: parseJSON(f.receptor, {}) });
    await pool.execute('UPDATE facturas SET pdf = ? WHERE id = ?', [archivo, f.id]);
    // Envío al cliente
    const tenant = await registry.getById(c.tenant_id);
    if (tenant && fact?.email_facturacion) {
      const nombre = `${tipo === 'factura_c' ? 'Factura-C' : 'Nota-de-credito-C'}-${String(ptoVta).padStart(5, '0')}-${String(numero).padStart(8, '0')}.pdf`;
      const r = await notificar.cliente({
        tenant, fact: { ...fact, telefono_whatsapp: null }, tipo: 'cobranza',
        titulo: tipo === 'factura_c' ? 'Tu factura' : 'Nota de crédito',
        mensaje: tipo === 'factura_c' ? `Adjuntamos la factura C por ${c.descripcion}.` : `Adjuntamos la nota de crédito por la anulación de ${c.descripcion}.`,
        adjuntos: [{ nombre, contenido: archivo }],
      });
      if (r.email) await pool.execute('UPDATE facturas SET enviada_at = NOW() WHERE id = ?', [f.id]);
    }
    return (await pool.execute('SELECT id, cobro_id, tipo, numero, cae, cae_vto, estado, importe FROM facturas WHERE id = ?', [f.id]))[0][0];
  } catch (e) {
    await pool.execute("UPDATE facturas SET estado = 'error', error = ? WHERE id = ?", [String(e.message).slice(0, 1000), f.id]);
    await notificar.admin({ tenantId: c.tenant_id, tipo: 'cobranza_factura_error', nivel: 'alerta', clave: `factura_error:${f.id}:${Date.now()}`, titulo: `No se pudo emitir la ${tipo === 'factura_c' ? 'factura' : 'nota de crédito'} del cobro #${c.id}: ${String(e.message).slice(0, 150)}` });
    throw e;
  }
}

async function emitirParaCobro(cobroId) {
  const c = await require('../cobros').obtener(cobroId);
  if (!c || c.estado !== 'pagado') throw new Error('Solo se factura un cobro pagado');
  const [[fact]] = await getControlPool().execute('SELECT * FROM facturacion_clientes WHERE tenant_id = ?', [c.tenant_id]);
  if (fact?.no_facturar) return null;
  return emitir({ c, fact, tipo: 'factura_c' });
}

async function notaCredito(cobroId) {
  const c = await require('../cobros').obtener(cobroId);
  if (!c) throw new Error('Cobro inexistente');
  const [[orig]] = await getControlPool().execute("SELECT * FROM facturas WHERE cobro_id = ? AND tipo = 'factura_c' AND estado = 'emitida'", [cobroId]);
  if (!orig) return null; // no se había facturado: no hace falta nota de crédito
  const [[fact]] = await getControlPool().execute('SELECT * FROM facturacion_clientes WHERE tenant_id = ?', [c.tenant_id]);
  return emitir({ c: { ...c, pagado_monto: Number(orig.importe) }, fact, tipo: 'nota_credito_c', asociada: orig });
}

module.exports = { habilitado, emitirParaCobro, notaCredito, receptor, COND_IVA_ID };
