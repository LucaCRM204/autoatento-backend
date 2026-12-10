/**
 * Mi cuenta → Facturación (CRM del cliente).
 *
 *   GET  /estado                      estado de cobranza para el banner (cualquier usuario)
 *   --- dueño / admin ---
 *   GET  /                            plan, conversaciones del mes, próximo cobro, medio de pago,
 *                                     cobros y facturas, datos para transferir
 *   PUT  /datos                       datos de facturación (razón social, CUIT/DNI, IVA, email, domicilio)
 *   POST /cobros/:id/pagar            link de Mercado Pago (Checkout Pro)
 *   POST /verificar                   al volver del checkout: busca en MP los pagos de los cobros abiertos
 *   POST /cobros/:id/comprobante      { base64, mime, nombre } comprobante de transferencia
 *   POST /bloques                     { cantidad } compra de bloques por adelantado
 *   POST /debito                      link para adherir o cambiar la tarjeta (débito automático)
 *   GET  /facturas/:id/pdf            factura C / nota de crédito en PDF
 */
const router = require('express').Router();
const { authenticateToken } = require('../middleware/auth');
const { getControlPool } = require('../tenancy/control');
const ajustes = require('../services/ajustes');
const conversaciones = require('../services/conversaciones');
const usoIa = require('../services/usoIa');
const cobros = require('../services/cobranzas/cobros');
const precios = require('../services/cobranzas/precios');
const estadoCobranza = require('../services/cobranzas/estado');
const transferencias = require('../services/cobranzas/transferencias');
const mp = require('../services/cobranzas/mercadopago');
const { auditarUsuario } = require('../superadmin/audit');
const { r2, fecha } = require('../services/cobranzas/util');

const ADMIN = ['owner', 'director'];
const r = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
  console.error(`[facturacion] ${req.method} ${req.path}:`, e.message);
  res.status(500).json({ ok: false, error: 'No se pudo completar la operación, probá de nuevo' });
});
const quien = (req) => req.user?.email || `usuario ${req.user?.id}`;

router.use(authenticateToken);

router.get('/estado', r(async (req, res) => {
  const e = await estadoCobranza.deTenant(req.tenant.id);
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, ...e, puede_pagar: ADMIN.includes(req.user.role) });
}));

router.use((req, res, next) => {
  if (!ADMIN.includes(req.user?.role)) return res.status(403).json({ ok: false, error: 'Solo el dueño o un admin pueden ver la facturación' });
  next();
});

const CONDICIONES = ['consumidor_final', 'monotributo', 'responsable_inscripto', 'exento'];
/** Valida los datos de facturación (los usa también el panel). */
function validarDatos(b) {
  const out = {};
  const txt = (k, max) => { if (b[k] !== undefined) out[k] = b[k] === null ? null : String(b[k]).trim().slice(0, max) || null; };
  txt('razon_social', 150);
  txt('domicilio', 250);
  if (b.doc_tipo !== undefined) {
    if (b.doc_tipo !== null && !['CUIT', 'DNI'].includes(b.doc_tipo)) throw Object.assign(new Error('Tipo de documento: CUIT o DNI'), { status: 400 });
    out.doc_tipo = b.doc_tipo;
  }
  if (b.doc_numero !== undefined) {
    const d = String(b.doc_numero || '').replace(/\D/g, '');
    const tipo = out.doc_tipo || b.doc_tipo;
    if (d && tipo === 'CUIT' && d.length !== 11) throw Object.assign(new Error('El CUIT tiene 11 números'), { status: 400 });
    if (d && tipo === 'DNI' && (d.length < 7 || d.length > 8)) throw Object.assign(new Error('El DNI tiene 7 u 8 números'), { status: 400 });
    out.doc_numero = d || null;
  }
  if (b.condicion_iva !== undefined) {
    if (b.condicion_iva !== null && !CONDICIONES.includes(b.condicion_iva)) throw Object.assign(new Error('Condición frente al IVA inválida'), { status: 400 });
    out.condicion_iva = b.condicion_iva;
  }
  if (b.email_facturacion !== undefined) {
    const e = String(b.email_facturacion || '').trim().toLowerCase();
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw Object.assign(new Error('Email de facturación inválido'), { status: 400 });
    out.email_facturacion = e || null;
  }
  if (b.telefono_whatsapp !== undefined) {
    const t = String(b.telefono_whatsapp || '').replace(/\D/g, '');
    if (t && (t.length < 10 || t.length > 15)) throw Object.assign(new Error('Teléfono de WhatsApp inválido'), { status: 400 });
    out.telefono_whatsapp = t || null;
  }
  return out;
}

async function vista(tenant) {
  const pool = getControlPool();
  const fact = await cobros.datosCliente(tenant.id);
  const plan = await ajustes.plan(tenant.plan);
  const [conv, ia, est, transferencia, pr] = await Promise.all([
    conversaciones.estado(tenant), usoIa.estado(tenant), estadoCobranza.deTenant(tenant.id, { fresco: true }), ajustes.get('transferencia'), precios.efectivos(tenant, fact),
  ]);
  const [lista] = await pool.execute(
    `SELECT c.*, (SELECT COUNT(*) FROM comprobantes_transferencia ct WHERE ct.cobro_id = c.id AND ct.estado = 'pendiente') AS comprobantes_pendientes
       FROM cobros c WHERE c.tenant_id = ? ORDER BY c.fecha DESC, c.id DESC LIMIT 60`, [tenant.id]);
  const [facts] = await pool.execute("SELECT id, cobro_id, tipo, punto_venta, numero, fecha, importe, cae, estado, homologacion FROM facturas WHERE tenant_id = ? AND estado = 'emitida' ORDER BY id DESC", [tenant.id]);
  const prox = fact ? await cobros.proximoAbono(tenant, fact).catch(() => null) : null;
  const [tam] = await Promise.all([ajustes.get('bloque_conversaciones')]);
  return {
    plan: {
      clave: plan.plan, nombre: plan.nombre, precio_mensual: pr.abono.valor, conversaciones_mes: plan.conversaciones_mes, usuarios_incluidos: plan.usuarios_incluidos, precio_usuario_extra: pr.usuario_extra.valor,
      // Abono por usuario: precio_mensual es por usuario activo; precio por volumen desde N usuarios (si no hay precio acordado)
      por_usuario: plan.por_usuario, precio_usuario_volumen: pr.abono.origen === 'acordado' ? null : plan.precio_usuario_volumen, usuarios_volumen_desde: pr.abono.origen === 'acordado' ? null : plan.usuarios_volumen_desde,
    },
    conversaciones: conv,
    asistente: { usadas: ia.usadas, cupo: ia.cupo },
    bloque: { conversaciones: tam, precio: pr.bloque.valor },
    cobranza: est,
    proximo_cobro: prox ? { fecha: prox.fecha, total: prox.total, items: prox.items.map(({ bloques, ...i }) => i) } : null,
    medio_pago: {
      mercadopago: mp.habilitado(),
      debito: fact?.mp_preapproval_estado || null,
      debito_activo: fact?.mp_preapproval_estado === 'authorized' && !fact?.medio_caido,
      medio_caido: !!fact?.medio_caido,
      link_debito: fact?.mp_preapproval_estado === 'pending' ? fact?.mp_init_point : null,
    },
    transferencia,
    datos: fact ? {
      razon_social: fact.razon_social, doc_tipo: fact.doc_tipo, doc_numero: fact.doc_numero, condicion_iva: fact.condicion_iva,
      email_facturacion: fact.email_facturacion, domicilio: fact.domicilio, telefono_whatsapp: fact.telefono_whatsapp,
    } : null,
    cobros: lista.map((c) => {
      const v = cobros.vista(c);
      return {
        id: v.id, tipo: v.tipo, periodo: v.periodo, descripcion: v.descripcion, fecha: v.fecha, vence: v.vence_efectivo, estado: v.estado,
        subtotal: v.subtotal, recargo: v.recargo, total: v.total, monto_transferencia: v.monto_transferencia, items: v.items.map(({ bloques, ...i }) => i),
        pagado_at: v.pagado_at, pagado_monto: v.pagado_monto, medio_pago: v.medio_pago, comprobante_pendiente: Number(c.comprobantes_pendientes) > 0,
        facturas: facts.filter((f) => f.cobro_id === v.id).map((f) => ({ id: f.id, tipo: f.tipo, numero: `${String(f.punto_venta).padStart(5, '0')}-${String(f.numero).padStart(8, '0')}`, fecha: fecha(f.fecha), importe: r2(f.importe), homologacion: !!f.homologacion })),
      };
    }),
  };
}

router.get('/', r(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, ...(await vista(req.tenant)) });
}));

router.put('/datos', r(async (req, res) => {
  const d = validarDatos(req.body || {});
  if (!Object.keys(d).length) return res.status(400).json({ ok: false, error: 'No mandaste datos' });
  const pool = getControlPool();
  await pool.execute('INSERT IGNORE INTO facturacion_clientes (tenant_id) VALUES (?)', [req.tenant.id]);
  await pool.execute(`UPDATE facturacion_clientes SET ${Object.keys(d).map((k) => `${k} = ?`).join(', ')} WHERE tenant_id = ?`, [...Object.values(d), req.tenant.id]);
  await auditarUsuario(req, 'datos_facturacion', { campos: Object.keys(d) });
  res.json({ ok: true, ...(await vista(req.tenant)) });
}));

async function cobroPropio(req) {
  const c = await cobros.obtener(Number(req.params.id));
  if (!c || c.tenant_id !== req.tenant.id) throw Object.assign(new Error('Cobro inexistente'), { status: 404 });
  return c;
}

router.post('/cobros/:id/pagar', r(async (req, res) => {
  const c = await cobroPropio(req);
  if (!['pendiente', 'vencido'].includes(c.estado)) return res.status(409).json({ ok: false, error: 'Ese cobro no está pendiente' });
  if (!mp.habilitado()) return res.status(409).json({ ok: false, error: 'El pago con Mercado Pago todavía no está habilitado: pagalo por transferencia con los datos de abajo', transferencia: true });
  const link = await cobros.linkPago(c, req.tenant, await cobros.datosCliente(req.tenant.id));
  res.json({ ok: true, link });
}));

router.post('/verificar', r(async (req, res) => {
  if (!mp.habilitado()) return res.json({ ok: true, pagados: [] });
  const out = await require('../services/cobranzas/verificar').verificarTenant(req.tenant.id);
  res.json({ ok: true, pagados: out.filter((x) => x.pagado).map((x) => x.cobro.id) });
}));

router.post('/cobros/:id/comprobante', r(async (req, res) => {
  const c = await cobroPropio(req);
  const b = req.body || {};
  const out = await transferencias.subirComprobante({ tenantId: req.tenant.id, cobroId: c.id, base64: b.base64, mime: b.mime, nombre: b.nombre, por: quien(req) });
  await auditarUsuario(req, 'comprobante_transferencia', { cobro: c.id });
  res.json({ ok: true, ...out, mensaje: 'Recibimos el comprobante. Te avisamos cuando lo confirmemos.' });
}));

router.post('/bloques', r(async (req, res) => {
  const id = await cobros.comprarBloques(req.tenant.id, { cantidad: req.body?.cantidad, por: quien(req) });
  const c = await cobros.obtener(id);
  let link = null;
  if (mp.habilitado()) link = await cobros.linkPago(c, req.tenant, await cobros.datosCliente(req.tenant.id));
  await auditarUsuario(req, 'compra_bloques', { cobro: id, cantidad: req.body?.cantidad });
  res.json({ ok: true, cobro: { id: c.id, total: c.total, monto_transferencia: c.monto_transferencia }, link });
}));

/**
 * Crea la suscripción de Mercado Pago (débito automático) por el monto del próximo abono y
 * devuelve el link para adherir la tarjeta. La usan el cliente (Mi cuenta) y el superadmin
 * (link copiable para pasárselo en la llamada del alta). { ok, link, id, monto } | { ok:false, status, error }
 */
async function crearLinkDebito(tenant) {
  if (!mp.habilitado()) return { ok: false, status: 409, error: 'El débito automático todavía no está habilitado' };
  const pool = getControlPool();
  await pool.execute('INSERT IGNORE INTO facturacion_clientes (tenant_id) VALUES (?)', [tenant.id]);
  const fact = await cobros.datosCliente(tenant.id);
  const prox = await cobros.proximoAbono(tenant, fact).catch(() => null);
  const monto = prox?.total || (await precios.efectivos(tenant, fact)).abono.valor;
  const s = await mp.crearSuscripcion({ tenant, fact, monto });
  if (!s.ok) return { ok: false, status: 400, error: s.error };
  await pool.execute("UPDATE facturacion_clientes SET mp_preapproval_id = ?, mp_preapproval_estado = 'pending', mp_preapproval_monto = ?, mp_init_point = ? WHERE tenant_id = ?",
    [String(s.id), monto, s.init_point, tenant.id]);
  return { ok: true, link: s.init_point, id: s.id, monto };
}

router.post('/debito', r(async (req, res) => {
  const d = await crearLinkDebito(req.tenant);
  if (!d.ok) return res.status(d.status).json({ ok: false, error: d.error });
  await auditarUsuario(req, 'debito_automatico', { preapproval: d.id });
  res.json({ ok: true, link: d.link });
}));

router.get('/facturas/:id/pdf', r(async (req, res) => {
  const [[f]] = await getControlPool().execute('SELECT tipo, punto_venta, numero, pdf FROM facturas WHERE id = ? AND tenant_id = ? AND estado = \'emitida\'', [Number(req.params.id), req.tenant.id]);
  if (!f?.pdf) return res.status(404).json({ ok: false, error: 'Factura inexistente' });
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `attachment; filename="${f.tipo === 'factura_c' ? 'Factura-C' : 'Nota-de-credito-C'}-${String(f.punto_venta).padStart(5, '0')}-${String(f.numero).padStart(8, '0')}.pdf"`);
  res.send(f.pdf);
}));

module.exports = router;
module.exports.validarDatos = validarDatos;
module.exports.vista = vista;
module.exports.crearLinkDebito = crearLinkDebito;
