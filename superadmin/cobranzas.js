/**
 * Panel → Cobranzas y Panel → tenant → Facturación (superadmin). Todo queda auditado (quién).
 *
 *   GET  /cobranzas                         resumen de 12 meses, morosos, próximos cobros, monotributo,
 *                                           comprobantes por confirmar, ajustes, IPC y banderas
 *   GET  /cobranzas/exportar?desde&hasta    Excel de cobros
 *   PUT  /cobranzas/ajustes                 datos de transferencia, bloques, mora, setup, monotributo
 *   POST /cobranzas/ipc                     { porcentaje, aplica_desde } (aviso a clientes ≥ 10 días antes)
 *   POST /cobranzas/correr                  corre ahora las tareas del día (abonos, mora, IPC)
 *   GET  /tenants/:id/facturacion           datos, precios acordados (+ historial), cobros, comprobantes
 *   PUT  /tenants/:id/facturacion           datos de facturación, fecha de alta, no facturar
 *   PUT  /tenants/:id/precios               { abono, usuario_extra, bloque, setup, motivo } (null = el del plan)
 *   POST /tenants/:id/setup                 { monto?, modalidad: '50' | '100' } -> cobro de setup (con 50: solo la 1.ª mitad)
 *   POST /tenants/:id/setup/entregado       genera el cobro del 50 % a la entrega y avisa al cliente
 *   POST /tenants/:id/debito/link           link de débito automático (Mercado Pago) para pasarle al cliente
 *   POST /tenants/:id/mora                  { pausada: true | false }
 *   POST /cobros/:id/condonar               condona el recargo
 *   POST /cobros/:id/prorroga               { dias } unos días más
 *   POST /cobros/:id/confirmar              { comprobante_id?, monto? } confirma la transferencia
 *   POST /cobros/:id/anular                 { motivo } (con nota de crédito si estaba facturado)
 *   POST /cobros/:id/link                   link de pago de Mercado Pago
 *   POST /cobros/:id/verificar              busca el pago en Mercado Pago (external_reference) y lo aplica
 *   POST /cobros/:id/factura                reintenta la factura C
 *   GET  /comprobantes/:id                  archivo del comprobante
 *   POST /comprobantes/:id/rechazar
 *   GET  /facturas/:id/pdf
 */
const router = require('express').Router();
const { getControlPool } = require('../tenancy/control');
const registry = require('../tenancy/registry');
const ajustes = require('../services/ajustes');
const conversaciones = require('../services/conversaciones');
const cobros = require('../services/cobranzas/cobros');
const precios = require('../services/cobranzas/precios');
const mora = require('../services/cobranzas/mora');
const panel = require('../services/cobranzas/panel');
const job = require('../services/cobranzas/job');
const transferencias = require('../services/cobranzas/transferencias');
const mp = require('../services/cobranzas/mercadopago');
const verificar = require('../services/cobranzas/verificar');
const notificar = require('../services/cobranzas/notificar');
const arca = require('../services/cobranzas/arca/factura');
const estadoCobranza = require('../services/cobranzas/estado');
const { validarDatos } = require('../routes/facturacion');
const { auditar } = require('./audit');
const { r2, plata, hoyAR, fecha, flag, sumarDias } = require('../services/cobranzas/util');

const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
  console.error(`[cobranzas] ${req.method} ${req.path}:`, e);
  res.status(500).json({ ok: false, error: 'Error interno' });
});
const quien = (req) => req.superadmin?.email || 'superadmin';
const TIPOS_CUENTA = ['cliente', 'demo', 'interno', 'prueba'];
const AJUSTES = ['transferencia', 'bloque_conversaciones', 'bloque_precio', 'bloques_max_mes', 'vencimiento_dias', 'mora_recargo_pct',
  'mora_dias_sin_ia', 'mora_dias_solo_lectura', 'mora_dias_baja', 'setup_descuento_pct', 'monotributo_categoria', 'monotributo_topes', 'monotributo_topes_desde'];

const banderas = () => ({
  cobranzas_automaticas: flag('COBRANZAS_AUTOMATICAS'),
  mercadopago: mp.habilitado(),
  mp_webhook: !!process.env.MP_WEBHOOK_SECRET,
  mp_sandbox: flag('MP_SANDBOX'),
  conciliar_transferencias: mp.habilitado() && flag('MP_CONCILIAR_TRANSFERENCIAS'),
  arca: arca.habilitado(),
  arca_produccion: flag('ARCA_PRODUCCION'),
  whatsapp: flag('COBRANZAS_WHATSAPP'),
});

router.get('/cobranzas', h(async (req, res) => {
  const pool = getControlPool();
  const [meses, morosos, proximos, monotributo, ipc, todos] = await Promise.all([
    panel.resumenMeses(), panel.morosos(), panel.proximos(), panel.monotributo(), panel.listarIPC(), ajustes.todos(),
  ]);
  const [comprobantes] = await pool.query(
    `SELECT ct.id, ct.cobro_id, ct.tenant_id, t.nombre AS tenant, ct.nombre, ct.mime, ct.bytes, ct.subido_por, ct.created_at, c.total, c.monto_transferencia, c.descripcion
       FROM comprobantes_transferencia ct JOIN tenants t ON t.id = ct.tenant_id JOIN cobros c ON c.id = ct.cobro_id
      WHERE ct.estado = 'pendiente' ORDER BY ct.id`);
  const [clientes] = await pool.query(
    `SELECT t.id, t.slug, t.nombre, t.plan, f.no_facturar, f.tipo_cuenta, f.cobranza_estado, f.dias_atraso, f.fecha_alta, f.mp_preapproval_estado, f.medio_caido
       FROM facturacion_clientes f JOIN tenants t ON t.id = f.tenant_id ORDER BY t.nombre`);
  res.json({
    ok: true, meses, morosos, proximos, monotributo, ipc, banderas: banderas(),
    comprobantes: comprobantes.map((c) => ({ ...c, total: r2(c.total), monto_transferencia: c.monto_transferencia === null ? null : r2(c.monto_transferencia) })),
    clientes: clientes.map((c) => ({ ...c, no_facturar: !!c.no_facturar, medio_caido: !!c.medio_caido, fecha_alta: fecha(c.fecha_alta) })),
    ajustes: Object.fromEntries(AJUSTES.map((k) => [k, todos[k]])),
  });
}));

router.get('/cobranzas/exportar', h(async (req, res) => {
  const hoy = hoyAR();
  const desde = /^\d{4}-\d{2}-\d{2}$/.test(req.query.desde || '') ? req.query.desde : `${hoy.slice(0, 4)}-01-01`;
  const hasta = /^\d{4}-\d{2}-\d{2}$/.test(req.query.hasta || '') ? req.query.hasta : hoy;
  const buf = await panel.exportar({ desde, hasta });
  await auditar(req, 'cobranzas_exportar', null, { desde, hasta });
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="cobranzas-${desde}-a-${hasta}.xlsx"`);
  res.send(Buffer.from(buf));
}));

router.put('/cobranzas/ajustes', h(async (req, res) => {
  const b = req.body || {};
  const cambios = Object.fromEntries(Object.entries(b).filter(([k]) => AJUSTES.includes(k)));
  if (!Object.keys(cambios).length) return res.status(400).json({ ok: false, error: 'No hay ajustes de cobranzas para guardar' });
  const todos = await ajustes.guardar(cambios);
  await auditar(req, 'cobranzas_ajustes', null, { claves: Object.keys(cambios) });
  res.json({ ok: true, ajustes: Object.fromEntries(AJUSTES.map((k) => [k, todos[k]])) });
}));

router.post('/cobranzas/ipc', h(async (req, res) => {
  const r = await panel.programarIPC({ porcentaje: req.body?.porcentaje, aplicaDesde: req.body?.aplica_desde, por: quien(req) });
  await auditar(req, 'ipc_programado', null, { porcentaje: req.body?.porcentaje, aplica_desde: req.body?.aplica_desde });
  res.json({ ok: true, ...r, ipc: await panel.listarIPC() });
}));

router.post('/cobranzas/correr', h(async (req, res) => {
  // `hoy` simulado solo fuera de producción (tests y demos)
  const hoy = process.env.NODE_ENV !== 'production' && /^\d{4}-\d{2}-\d{2}$/.test(req.body?.hoy || '') ? req.body.hoy : hoyAR();
  const r = await job.diario({ hoy });
  await auditar(req, 'cobranzas_correr', null, { hoy, abonos: r.abonos?.length || 0 });
  res.json({ ok: true, hoy, abonos: r.abonos, mora: r.mora, ipc: r.ipc });
}));

// ---------- por tenant ----------

async function tenantDe(req) {
  const t = await registry.getById(Number(req.params.id));
  if (!t) throw Object.assign(new Error('Tenant inexistente'), { status: 404 });
  return t;
}

router.get('/tenants/:id/facturacion', h(async (req, res) => {
  const t = await tenantDe(req);
  const pool = getControlPool();
  const fact = await cobros.datosCliente(t.id);
  const [lista] = await pool.execute('SELECT * FROM cobros WHERE tenant_id = ? ORDER BY fecha DESC, id DESC LIMIT 100', [t.id]);
  const [comp] = await pool.execute('SELECT id, cobro_id, nombre, mime, bytes, estado, subido_por, revisado_por, revisado_at, created_at FROM comprobantes_transferencia WHERE tenant_id = ? ORDER BY id DESC LIMIT 50', [t.id]);
  const [facts] = await pool.execute('SELECT id, cobro_id, tipo, punto_venta, numero, fecha, importe, cae, cae_vto, estado, error, homologacion FROM facturas WHERE tenant_id = ? ORDER BY id DESC', [t.id]);
  const [pagos] = await pool.execute('SELECT id, cobro_id, proveedor, ref, estado, monto, created_at FROM pagos WHERE tenant_id = ? ORDER BY id DESC LIMIT 50', [t.id]);
  res.json({
    ok: true,
    tenant: { id: t.id, slug: t.slug, nombre: t.nombre, plan: t.plan },
    datos: fact ? {
      ...fact, fecha_alta: fecha(fact.fecha_alta), no_facturar: !!fact.no_facturar, mora_pausada: !!fact.mora_pausada, medio_caido: !!fact.medio_caido,
      saldo_recargos: r2(fact.saldo_recargos), setup_entrega_monto: fact.setup_entrega_monto === null || fact.setup_entrega_monto === undefined ? null : r2(fact.setup_entrega_monto),
    } : null,
    precios: await precios.efectivos(t, fact),
    precios_historial: await precios.historial(t.id),
    precios_por_mes: await precios.porMes(t.id),
    conversaciones: await conversaciones.estado(t),
    proximo: fact ? await cobros.proximoAbono(t, fact).catch(() => null) : null,
    cobros: lista.map(cobros.vista),
    comprobantes: comp,
    facturas: facts.map((f) => ({ ...f, fecha: fecha(f.fecha), cae_vto: fecha(f.cae_vto), importe: r2(f.importe), homologacion: !!f.homologacion })),
    pagos: pagos.map((p) => ({ ...p, monto: r2(p.monto) })),
    banderas: banderas(),
  });
}));

router.put('/tenants/:id/facturacion', h(async (req, res) => {
  const t = await tenantDe(req);
  const b = req.body || {};
  const d = validarDatos(b);
  if (b.fecha_alta !== undefined) {
    if (b.fecha_alta !== null && !/^\d{4}-\d{2}-\d{2}$/.test(b.fecha_alta)) return res.status(400).json({ ok: false, error: 'Fecha de alta: YYYY-MM-DD' });
    d.fecha_alta = b.fecha_alta;
    d.dia_cobro = b.fecha_alta ? Math.min(28, Number(b.fecha_alta.slice(8))) : null; // los meses cortos cobran el 28
  }
  if (b.no_facturar !== undefined) d.no_facturar = b.no_facturar ? 1 : 0;
  if (b.tipo_cuenta !== undefined) {
    if (!TIPOS_CUENTA.includes(b.tipo_cuenta)) return res.status(400).json({ ok: false, error: `Tipo de cuenta: ${TIPOS_CUENTA.join(', ')}` });
    d.tipo_cuenta = b.tipo_cuenta;
    if (b.tipo_cuenta !== 'cliente') d.no_facturar = 1; // demo, interno y prueba nunca se facturan
  }
  if (d.no_facturar === 0) {
    const tipo = b.tipo_cuenta ?? (await cobros.datosCliente(t.id))?.tipo_cuenta ?? 'cliente';
    if (tipo !== 'cliente') return res.status(400).json({ ok: false, error: `Una cuenta ${tipo} no se factura: para cobrarle, cambiá el tipo de cuenta a "cliente"` });
  }
  if (!Object.keys(d).length) return res.status(400).json({ ok: false, error: 'No mandaste datos' });
  const pool = getControlPool();
  await pool.execute('INSERT IGNORE INTO facturacion_clientes (tenant_id) VALUES (?)', [t.id]);
  await pool.execute(`UPDATE facturacion_clientes SET ${Object.keys(d).map((k) => `${k} = ?`).join(', ')} WHERE tenant_id = ?`, [...Object.values(d), t.id]);
  if (d.no_facturar !== undefined) await mora.recalcular(t.id, { motivo: 'no_facturar' }).catch(() => {});
  estadoCobranza.invalidar(t.id);
  await auditar(req, 'facturacion_datos', t.id, { campos: Object.keys(d) });
  res.json({ ok: true });
}));

router.put('/tenants/:id/precios', h(async (req, res) => {
  const t = await tenantDe(req);
  const { motivo, ...cambios } = req.body || {};
  const r = await precios.guardar(t.id, cambios, { por: quien(req), motivo });
  await auditar(req, 'precios_cliente', t.id, { cambios, desde: r.desde, suscripcion: r.suscripcion });
  res.json({ ok: true, ...r, historial: await precios.historial(t.id) });
}));

router.post('/tenants/:id/setup', h(async (req, res) => {
  const t = await tenantDe(req);
  await getControlPool().execute('INSERT IGNORE INTO facturacion_clientes (tenant_id) VALUES (?)', [t.id]);
  const ids = await cobros.cobrarSetup(t.id, { monto: req.body?.monto, modalidad: String(req.body?.modalidad || ''), por: quien(req) });
  const lista = await conLink(t, ids);
  await auditar(req, 'cobrar_setup', t.id, { modalidad: req.body?.modalidad, monto: req.body?.monto, cobros: ids });
  const fact = await cobros.datosCliente(t.id);
  // Aviso en la campana del CRM (y mail/WhatsApp cuando estén): el cobro queda siempre a la vista del cliente
  for (const c of lista) {
    await notificar.cliente({
      tenant: t, fact, tipo: 'cobranza', titulo: c.descripcion || 'Setup',
      mensaje: `Generamos el cobro de ${plata(c.total)} (${c.descripcion || 'setup'}). Lo podés pagar desde Mi cuenta → Facturación.`,
      link: c.link || cobros.linkFacturacion(t), boton: 'Pagar',
    }).catch((e) => console.error('[cobranzas] aviso de setup:', e.message));
  }
  res.json({ ok: true, cobros: lista, setup_entrega_monto: fact?.setup_entrega_monto === null || fact?.setup_entrega_monto === undefined ? null : r2(fact.setup_entrega_monto) });
}));

async function conLink(t, ids) {
  const fact = await cobros.datosCliente(t.id);
  const lista = [];
  for (const id of ids) {
    const c = await cobros.obtener(id);
    let link = null;
    if (mp.habilitado()) link = await cobros.linkPago(c, t, fact).catch((e) => { console.error('[cobranzas] link de setup:', e.message); return null; });
    lista.push({ id, descripcion: c.descripcion, total: c.total, monto_transferencia: c.monto_transferencia, link });
  }
  return lista;
}

// Link de débito automático para pasarle al cliente (ej. en la llamada del alta). El mismo que genera él desde Mi cuenta.
router.post('/tenants/:id/debito/link', h(async (req, res) => {
  const t = await tenantDe(req);
  const d = await require('../routes/facturacion').crearLinkDebito(t);
  if (!d.ok) return res.status(d.status).json({ ok: false, error: d.error });
  await auditar(req, 'debito_link', t.id, { slug: t.slug, preapproval: d.id, monto: d.monto });
  res.json({ ok: true, link: d.link, monto: d.monto });
}));

router.post('/tenants/:id/setup/entregado', h(async (req, res) => {
  const t = await tenantDe(req);
  const id = await cobros.marcarEntregado(t.id, { por: quien(req) });
  const [c] = await conLink(t, [id]);
  const fact = await cobros.datosCliente(t.id);
  await notificar.cliente({
    tenant: t, fact, tipo: 'cobranza', titulo: 'Tu bot está entregado',
    mensaje: `Terminamos la puesta en marcha. Queda el 50 % del setup a la entrega: ${plata(c.total)}. Lo podés pagar desde Mi cuenta → Facturación.`,
    link: c.link || cobros.linkFacturacion(t), boton: 'Pagar',
  }).catch((e) => console.error('[cobranzas] aviso de entrega:', e.message));
  await auditar(req, 'setup_entregado', t.id, { cobro: id, total: c.total });
  res.json({ ok: true, cobro: c });
}));

router.post('/tenants/:id/mora', h(async (req, res) => {
  const t = await tenantDe(req);
  const pausada = !!req.body?.pausada;
  await getControlPool().execute('INSERT IGNORE INTO facturacion_clientes (tenant_id) VALUES (?)', [t.id]);
  await getControlPool().execute('UPDATE facturacion_clientes SET mora_pausada = ?, mora_pausada_por = ? WHERE tenant_id = ?', [pausada ? 1 : 0, pausada ? quien(req) : null, t.id]);
  const r = await mora.recalcular(t.id, { motivo: pausada ? 'mora_pausada' : 'mora_reanudada' });
  await auditar(req, pausada ? 'mora_pausada' : 'mora_reanudada', t.id, null);
  res.json({ ok: true, estado: r?.despues });
}));

async function cobroDe(req) {
  const c = await cobros.obtener(Number(req.params.id));
  if (!c) throw Object.assign(new Error('Cobro inexistente'), { status: 404 });
  return c;
}

router.post('/cobros/:id/condonar', h(async (req, res) => {
  const c = await cobroDe(req);
  if (!c.recargo_aplicado || c.recargo_condonado) return res.status(409).json({ ok: false, error: 'Ese cobro no tiene recargo para condonar' });
  if (c.estado === 'pagado' || c.estado === 'anulado') return res.status(409).json({ ok: false, error: `El cobro ya está ${c.estado}` });
  const pool = getControlPool();
  const conn = await pool.getConnection();
  try {
    const mt = await cobros.montoTransferencia(conn, c.subtotal, c.id);
    await conn.execute('UPDATE cobros SET recargo = 0, recargo_condonado = 1, total = subtotal, monto_transferencia = ? WHERE id = ?', [mt, c.id]);
  } finally { conn.release(); }
  await auditar(req, 'recargo_condonado', c.tenant_id, { cobro: c.id, recargo: c.recargo });
  res.json({ ok: true, cobro: await cobros.obtener(c.id) });
}));

router.post('/cobros/:id/prorroga', h(async (req, res) => {
  const c = await cobroDe(req);
  const dias = Number(req.body?.dias);
  if (!Number.isInteger(dias) || dias < 1 || dias > 60) return res.status(400).json({ ok: false, error: 'Días de prórroga: entre 1 y 60' });
  if (c.estado === 'pagado' || c.estado === 'anulado') return res.status(409).json({ ok: false, error: `El cobro ya está ${c.estado}` });
  await getControlPool().execute('UPDATE cobros SET prorroga_dias = prorroga_dias + ? WHERE id = ?', [dias, c.id]);
  const r = await mora.recalcular(c.tenant_id, { motivo: 'prorroga' });
  await auditar(req, 'prorroga', c.tenant_id, { cobro: c.id, dias, vence: sumarDias(c.vence_efectivo, dias) });
  res.json({ ok: true, cobro: await cobros.obtener(c.id), estado: r?.despues });
}));

router.post('/cobros/:id/confirmar', h(async (req, res) => {
  const c = await cobroDe(req);
  const r = await transferencias.confirmar({ cobroId: c.id, comprobanteId: req.body?.comprobante_id ? Number(req.body.comprobante_id) : null, monto: req.body?.monto, por: quien(req) });
  await auditar(req, 'transferencia_confirmada', c.tenant_id, { cobro: c.id, comprobante: req.body?.comprobante_id || null });
  res.json({ ok: true, ...r });
}));

router.post('/cobros/:id/anular', h(async (req, res) => {
  const c = await cobroDe(req);
  if (!String(req.body?.motivo || '').trim()) return res.status(400).json({ ok: false, error: 'Contá por qué se anula' });
  const out = await cobros.anular(c.id, { por: quien(req), motivo: req.body.motivo });
  await auditar(req, 'cobro_anulado', c.tenant_id, { cobro: c.id, motivo: req.body.motivo });
  res.json({ ok: true, cobro: out });
}));

router.post('/cobros/:id/link', h(async (req, res) => {
  const c = await cobroDe(req);
  if (!mp.habilitado()) return res.status(409).json({ ok: false, error: 'Mercado Pago no está habilitado (MP_HABILITADO + MP_ACCESS_TOKEN)' });
  const t = await registry.getById(c.tenant_id);
  res.json({ ok: true, link: await cobros.linkPago(c, t, await cobros.datosCliente(c.tenant_id)) });
}));

router.post('/cobros/:id/verificar', h(async (req, res) => {
  const c = await cobroDe(req);
  const r = await verificar.verificarCobro(c.id);
  await auditar(req, 'pago_verificado', c.tenant_id, { cobro: c.id, pagado: r.pagado, pagos: r.pagos.map((p) => `${p.id}:${p.estado}`) });
  res.json({ ok: true, ...r });
}));

router.post('/cobros/:id/factura', h(async (req, res) => {
  const c = await cobroDe(req);
  if (!arca.habilitado()) return res.status(409).json({ ok: false, error: 'La facturación con ARCA no está habilitada (ver ARCA-FACTURACION.md)' });
  const f = await arca.emitirParaCobro(c.id);
  await auditar(req, 'factura_emitida', c.tenant_id, { cobro: c.id, numero: f?.numero });
  res.json({ ok: true, factura: f });
}));

router.get('/comprobantes/:id', h(async (req, res) => {
  const [[c]] = await getControlPool().execute('SELECT nombre, mime, datos FROM comprobantes_transferencia WHERE id = ?', [Number(req.params.id)]);
  if (!c) return res.status(404).json({ ok: false, error: 'Comprobante inexistente' });
  res.set('Content-Type', c.mime);
  res.set('Content-Disposition', `inline; filename="${String(c.nombre || 'comprobante').replace(/"/g, '')}"`);
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(c.datos);
}));

router.post('/comprobantes/:id/rechazar', h(async (req, res) => {
  const ok = await transferencias.rechazarComprobante({ comprobanteId: Number(req.params.id), por: quien(req) });
  await auditar(req, 'comprobante_rechazado', null, { comprobante: Number(req.params.id) });
  res.json({ ok });
}));

router.get('/facturas/:id/pdf', h(async (req, res) => {
  const [[f]] = await getControlPool().execute('SELECT tipo, punto_venta, numero, pdf FROM facturas WHERE id = ?', [Number(req.params.id)]);
  if (!f?.pdf) return res.status(404).json({ ok: false, error: 'Factura inexistente' });
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `attachment; filename="${f.tipo === 'factura_c' ? 'Factura-C' : 'Nota-de-credito-C'}-${String(f.punto_venta).padStart(5, '0')}-${String(f.numero).padStart(8, '0')}.pdf"`);
  res.send(f.pdf);
}));

module.exports = router;
