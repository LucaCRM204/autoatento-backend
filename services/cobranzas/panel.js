/**
 * Panel → Cobranzas: resumen por mes, morosos, próximos cobros, export a Excel,
 * ingresos de 12 meses contra el tope de monotributo, y ajustes por IPC.
 */
const ExcelJS = require('exceljs');
const { getControlPool } = require('../../tenancy/control');
const registry = require('../../tenancy/registry');
const ajustes = require('../ajustes');
const { auditarSistema } = require('../../superadmin/audit');
const cobros = require('./cobros');
const notificar = require('./notificar');
const { r2, plata, hoyAR, sumarDias, diasEntre, fecha, mesAnterior, parseJSON } = require('./util');

const n = (v) => r2(v || 0);

/** Últimos `meses` meses: facturado (cobros emitidos), cobrado y pendiente. */
async function resumenMeses({ meses = 12, hoy = hoyAR() } = {}) {
  const lista = [];
  let m = hoy.slice(0, 7);
  for (let i = 0; i < meses; i++) { lista.unshift(m); m = mesAnterior(m); }
  const desde = `${lista[0]}-01`;
  const pool = getControlPool();
  const [fact] = await pool.execute(
    "SELECT DATE_FORMAT(c.fecha, '%Y-%m') AS mes, SUM(c.total) AS total, SUM(CASE WHEN c.estado IN ('pendiente','vencido') THEN c.total ELSE 0 END) AS pendiente FROM cobros c JOIN facturacion_clientes f ON f.tenant_id = c.tenant_id WHERE c.estado <> 'anulado' AND f.no_facturar = 0 AND c.fecha >= ? GROUP BY mes", [desde]);
  const [cob] = await pool.execute(
    "SELECT DATE_FORMAT(DATE_SUB(c.pagado_at, INTERVAL 3 HOUR), '%Y-%m') AS mes, SUM(c.pagado_monto) AS cobrado FROM cobros c JOIN facturacion_clientes f ON f.tenant_id = c.tenant_id WHERE c.estado = 'pagado' AND f.no_facturar = 0 AND c.pagado_at >= ? GROUP BY mes", [desde]);
  const F = new Map(fact.map((r) => [r.mes, r]));
  const C = new Map(cob.map((r) => [r.mes, r]));
  return lista.map((mes) => ({ mes, facturado: n(F.get(mes)?.total), cobrado: n(C.get(mes)?.cobrado), pendiente: n(F.get(mes)?.pendiente) }));
}

async function morosos({ hoy = hoyAR() } = {}) {
  const [rows] = await getControlPool().execute(
    `SELECT t.id, t.slug, t.nombre, f.cobranza_estado, f.dias_atraso, f.mora_pausada, f.razon_social,
            SUM(c.total) AS deuda, MIN(c.vence) AS vence_mas_viejo, COUNT(c.id) AS cobros
       FROM facturacion_clientes f JOIN tenants t ON t.id = f.tenant_id
       JOIN cobros c ON c.tenant_id = f.tenant_id AND c.estado = 'vencido'
      WHERE f.no_facturar = 0
      GROUP BY t.id ORDER BY f.dias_atraso DESC`);
  return rows.map((r) => ({ ...r, deuda: n(r.deuda), vence_mas_viejo: fecha(r.vence_mas_viejo), mora_pausada: !!r.mora_pausada, dias_atraso: Number(r.dias_atraso) || diasEntre(fecha(r.vence_mas_viejo), hoy) }));
}

async function proximos({ dias = 31, hoy = hoyAR() } = {}) {
  const [clientes] = await getControlPool().execute(
    "SELECT f.* FROM facturacion_clientes f JOIN tenants t ON t.id = f.tenant_id WHERE f.no_facturar = 0 AND f.fecha_alta IS NOT NULL AND t.estado <> 'baja'");
  const out = [];
  const hasta = sumarDias(hoy, dias);
  for (const fact of clientes) {
    const tenant = await registry.getById(fact.tenant_id);
    if (!tenant) continue;
    const p = await cobros.proximoAbono(tenant, fact, hoy).catch(() => null);
    if (p && p.fecha <= hasta) out.push({ tenant_id: tenant.id, slug: tenant.slug, nombre: tenant.nombre, fecha: p.fecha, periodo: p.periodo, total: p.total, debito: fact.mp_preapproval_estado === 'authorized' && !fact.medio_caido });
  }
  return out.sort((a, b) => a.fecha.localeCompare(b.fecha));
}

/** Ingresos cobrados en los últimos 12 meses contra el tope de la categoría de monotributo. */
async function monotributo({ hoy = hoyAR(), avisar = false } = {}) {
  const desde = sumarDias(hoy, -365);
  const [[r]] = await getControlPool().execute(
    "SELECT COALESCE(SUM(c.pagado_monto), 0) AS ingresos FROM cobros c JOIN facturacion_clientes f ON f.tenant_id = c.tenant_id WHERE c.estado = 'pagado' AND f.no_facturar = 0 AND c.pagado_at >= ?", [desde]);
  const [cat, topes, vigencia] = await Promise.all([ajustes.get('monotributo_categoria'), ajustes.get('monotributo_topes'), ajustes.get('monotributo_topes_desde')]);
  const tope = topes?.[cat] ? n(topes[cat]) : null;
  const ingresos = n(r.ingresos);
  const porcentaje = tope ? Math.round((ingresos / tope) * 1000) / 10 : null;
  const out = { categoria: cat, tope, topes, vigencia, ingresos_12_meses: ingresos, porcentaje, alerta: porcentaje !== null && porcentaje >= 80 };
  if (avisar && out.alerta) {
    await notificar.admin({ tipo: 'monotributo', nivel: porcentaje >= 100 ? 'critico' : 'alerta', clave: `monotributo:${cat}:${hoy.slice(0, 7)}:${porcentaje >= 100 ? 100 : 80}`,
      titulo: `Monotributo: llevás ${plata(ingresos)} cobrados en 12 meses, el ${porcentaje} % del tope de la categoría ${cat} (${plata(tope)}). Revisá la recategorización.` });
  }
  return out;
}

/** Excel con los cobros (desde/hasta por fecha del cobro). */
async function exportar({ desde, hasta }) {
  const [rows] = await getControlPool().execute(
    `SELECT c.*, t.slug, t.nombre AS tenant, f.razon_social, f.doc_tipo, f.doc_numero, fa.numero AS factura_nro, fa.cae
       FROM cobros c JOIN tenants t ON t.id = c.tenant_id LEFT JOIN facturacion_clientes f ON f.tenant_id = c.tenant_id
       LEFT JOIN facturas fa ON fa.cobro_id = c.id AND fa.tipo = 'factura_c' AND fa.estado = 'emitida'
      WHERE c.fecha BETWEEN ? AND ? AND COALESCE(f.no_facturar, 0) = 0 ORDER BY c.fecha, c.id`, [desde, hasta]);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Cobros');
  ws.columns = [
    { header: 'Cobro', key: 'id', width: 8 }, { header: 'Cliente', key: 'tenant', width: 28 }, { header: 'Razón social', key: 'razon_social', width: 28 },
    { header: 'CUIT/DNI', key: 'doc', width: 16 }, { header: 'Tipo', key: 'tipo', width: 10 }, { header: 'Descripción', key: 'descripcion', width: 40 },
    { header: 'Fecha', key: 'fecha', width: 12 }, { header: 'Vence', key: 'vence', width: 12 }, { header: 'Estado', key: 'estado', width: 11 },
    { header: 'Subtotal', key: 'subtotal', width: 14 }, { header: 'Recargo', key: 'recargo', width: 12 }, { header: 'Total', key: 'total', width: 14 },
    { header: 'Pagado', key: 'pagado_monto', width: 14 }, { header: 'Pagado el', key: 'pagado_at', width: 18 }, { header: 'Medio', key: 'medio_pago', width: 16 },
    { header: 'Factura C', key: 'factura', width: 14 }, { header: 'CAE', key: 'cae', width: 16 },
  ];
  for (const c of rows) {
    ws.addRow({
      ...c, doc: c.doc_numero ? `${c.doc_tipo} ${c.doc_numero}` : '', fecha: fecha(c.fecha), vence: fecha(c.vence),
      subtotal: n(c.subtotal), recargo: n(c.recargo), total: n(c.total), pagado_monto: c.pagado_monto === null ? null : n(c.pagado_monto),
      pagado_at: c.pagado_at ? new Date(c.pagado_at).toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' }) : '',
      factura: c.factura_nro ? String(c.factura_nro).padStart(8, '0') : '',
    });
  }
  for (const k of ['subtotal', 'recargo', 'total', 'pagado_monto']) ws.getColumn(k).numFmt = '"$" #,##0.00';
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  return wb.xlsx.writeBuffer();
}

// ---------- IPC ----------

/** Programa un ajuste por IPC (al menos 10 días antes) y avisa a todos los clientes. */
async function programarIPC({ porcentaje, aplicaDesde, por, hoy = hoyAR() }) {
  const p = Number(porcentaje);
  if (!Number.isFinite(p) || p <= 0 || p > 100) throw Object.assign(new Error('Porcentaje del IPC: entre 0 y 100'), { status: 400 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(aplicaDesde || ''))) throw Object.assign(new Error('Fecha de aplicación: YYYY-MM-DD'), { status: 400 });
  if (diasEntre(hoy, aplicaDesde) < 10) throw Object.assign(new Error('El ajuste se avisa con al menos 10 días de anticipación: elegí una fecha posterior'), { status: 400 });
  const pool = getControlPool();
  const [r] = await pool.execute('INSERT INTO ajustes_ipc (porcentaje, aplica_desde, creado_por) VALUES (?, ?, ?)', [p, aplicaDesde, por]);
  const [clientes] = await pool.execute('SELECT * FROM facturacion_clientes WHERE no_facturar = 0 AND fecha_alta IS NOT NULL');
  let avisados = 0;
  for (const fact of clientes) {
    const tenant = await registry.getById(fact.tenant_id);
    if (!tenant || tenant.estado === 'baja') continue;
    const prox = await cobros.proximoAbono(tenant, fact, hoy).catch(() => null);
    const nuevo = prox ? r2(prox.items[0].importe * (1 + p / 100)) : null;
    await notificar.cliente({
      tenant, fact, tipo: 'cobranza', titulo: `Ajuste del abono por IPC: ${p} %`,
      mensaje: `Como dicen los términos, el abono se actualiza cada trimestre por IPC. Desde el ${aplicaDesde.split('-').reverse().join('/')} el abono sube un ${p} %${nuevo ? ` (queda en ${plata(nuevo)} por mes)` : ''}.`,
    });
    avisados++;
  }
  await pool.execute('UPDATE ajustes_ipc SET avisado_at = NOW() WHERE id = ?', [r.insertId]);
  auditarSistema('ipc_programado', null, { porcentaje: p, aplica_desde: aplicaDesde, por, avisados }).catch(() => {});
  return { id: r.insertId, avisados };
}

/** Aplica los ajustes de IPC que llegaron a su fecha: planes y precios acordados. */
async function aplicarIPC({ hoy = hoyAR() } = {}) {
  const pool = getControlPool();
  const [pend] = await pool.execute("SELECT * FROM ajustes_ipc WHERE estado = 'programado' AND aplica_desde <= ? ORDER BY aplica_desde", [hoy]);
  const out = [];
  for (const a of pend) {
    const f = 1 + Number(a.porcentaje) / 100;
    const planes = await ajustes.planes();
    const antes = { planes: planes.map((x) => ({ plan: x.plan, precio_mensual: x.precio_mensual })) };
    await pool.execute('UPDATE planes SET precio_mensual = ROUND(precio_mensual * ?, 2)', [f]);
    const [acordados] = await pool.execute('SELECT tenant_id, precio_mensual FROM facturacion_clientes WHERE precio_mensual IS NOT NULL AND no_facturar = 0');
    antes.acordados = acordados.map((x) => ({ tenant_id: x.tenant_id, precio_mensual: n(x.precio_mensual) }));
    await pool.execute('UPDATE facturacion_clientes SET precio_mensual = ROUND(precio_mensual * ?, 2) WHERE precio_mensual IS NOT NULL AND no_facturar = 0', [f]);
    for (const x of acordados) {
      await pool.execute(
        "INSERT INTO precios_cliente_historial (tenant_id, desde_periodo, abono, motivo, por) SELECT tenant_id, ?, precio_mensual, ?, 'sistema' FROM facturacion_clientes WHERE tenant_id = ?",
        [hoy.slice(0, 7), `Ajuste por IPC ${a.porcentaje} %`, x.tenant_id]);
    }
    ajustes.invalidar();
    await pool.execute("UPDATE ajustes_ipc SET estado = 'aplicado', aplicado_at = NOW(), detalle = ? WHERE id = ?", [JSON.stringify(antes), a.id]);
    auditarSistema('ipc_aplicado', null, { id: a.id, porcentaje: Number(a.porcentaje) }).catch(() => {});
    await notificar.admin({ tipo: 'ipc', nivel: 'info', clave: `ipc:${a.id}`, titulo: `Se aplicó el ajuste por IPC del ${a.porcentaje} % a todos los abonos` });
    out.push(a.id);
  }
  return out;
}

async function listarIPC() {
  const [rows] = await getControlPool().query('SELECT id, porcentaje, aplica_desde, estado, avisado_at, aplicado_at, creado_por FROM ajustes_ipc ORDER BY id DESC LIMIT 20');
  return rows.map((r) => ({ ...r, porcentaje: Number(r.porcentaje), aplica_desde: fecha(r.aplica_desde) }));
}

module.exports = { resumenMeses, morosos, proximos, monotributo, exportar, programarIPC, aplicarIPC, listarIPC, parseJSON };
