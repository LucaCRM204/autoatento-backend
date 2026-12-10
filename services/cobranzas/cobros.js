/**
 * Cobros: abono mensual (en el día del alta de cada cliente), setup, bloques
 * comprados por adelantado y extras. Aplicación de pagos.
 *
 * Abono del mes = abono del plan (o el propio del cliente)
 *               + usuarios extra (activos por encima de los incluidos)
 *               + bloques de conversaciones automáticos de meses anteriores sin cobrar
 *               + recargos pendientes (saldo_recargos).
 * Vence a los ajustes.vencimiento_dias (5) días corridos de su fecha.
 * Cada cobro tiene un monto con centavos únicos para identificar transferencias.
 */
const { getControlPool } = require('../../tenancy/control');
const registry = require('../../tenancy/registry');
const pools = require('../../tenancy/pools');
const ajustes = require('../ajustes');
const conversaciones = require('../conversaciones');
const { auditarSistema } = require('../../superadmin/audit');
const estadoCobranza = require('./estado');
const notificar = require('./notificar');
const { r2, plata, hoyAR, sumarDias, fecha, mesAnterior, fechaCobroDelMes, parseJSON, flag } = require('./util');

const ABIERTOS = "('pendiente','vencido')";

/** Fila de facturación del tenant (o null). */
async function datosCliente(tenantId, conn = getControlPool()) {
  const [[f]] = await conn.execute('SELECT * FROM facturacion_clientes WHERE tenant_id = ?', [tenantId]);
  return f || null;
}

/** Centavos únicos: entero del total + ,01..,99 que ningún otro cobro abierto use. */
async function montoTransferencia(conn, total, excluirId = null) {
  const base = Math.floor(r2(total));
  const [rows] = await conn.execute(
    `SELECT monto_transferencia FROM cobros WHERE estado IN ${ABIERTOS} AND monto_transferencia >= ? AND monto_transferencia < ? ${excluirId ? 'AND id <> ?' : ''}`,
    excluirId ? [base, base + 1, excluirId] : [base, base + 1]);
  const usados = new Set(rows.map((r) => Math.round((Number(r.monto_transferencia) - base) * 100)));
  const libres = [];
  for (let c = 1; c <= 99; c++) if (!usados.has(c)) libres.push(c);
  if (!libres.length) return r2(base + 0.99); // más de 99 cobros abiertos del mismo importe: se concilia a mano
  const c = libres[Math.floor(Math.random() * libres.length)];
  return r2(base + c / 100);
}

/** Crea un cobro. items: [{ concepto, cantidad, unitario, importe }] */
async function crear(conn, { tenantId, tipo, periodo = null, descripcion, fecha: f, items, creadoPor = null }) {
  const subtotal = r2(items.reduce((a, i) => a + Number(i.importe), 0));
  const dias = await ajustes.get('vencimiento_dias', conn); // por la conexión de quien llama (no pedir otra al pool)
  const mt = await montoTransferencia(conn, subtotal);
  const [r] = await conn.execute(
    `INSERT INTO cobros (tenant_id, tipo, periodo, descripcion, fecha, vence, estado, subtotal, total, monto_transferencia, items, creado_por)
     VALUES (?, ?, ?, ?, ?, ?, 'pendiente', ?, ?, ?, ?, ?)`,
    [tenantId, tipo, periodo, String(descripcion).slice(0, 200), f, sumarDias(f, dias), subtotal, subtotal, mt, JSON.stringify(items), creadoPor]);
  return r.insertId;
}

async function usuariosActivos(tenant) {
  try {
    const [[r]] = await pools.getPool(tenant).query('SELECT COUNT(*) AS n FROM users WHERE active = 1');
    return Number(r.n) || 0;
  } catch (e) {
    console.error(`[cobranzas] usuarios de ${tenant.slug}:`, e.message);
    return null;
  }
}

/** Profesionales activos de la agenda (Atiendex). null si no se pudo contar. */
async function profesionalesActivos(tenant) {
  try {
    const [[r]] = await pools.getPool(tenant).query('SELECT COUNT(*) AS n FROM ag_profesionales WHERE activo = 1');
    return Number(r.n) || 0;
  } catch (e) {
    if (e.code !== 'ER_NO_SUCH_TABLE') console.error(`[cobranzas] profesionales de ${tenant.slug}:`, e.message);
    return null;
  }
}

/** Ítems del abono de `periodo` (sin guardar nada). */
/** Lo del abono que no necesita la transacción (plan, precio acordado, usuarios activos): se calcula ANTES de tomar la conexión. */
async function baseAbono(tenant, fact) {
  const plan = await ajustes.plan(tenant.plan);
  // Precio acordado del cliente o, si no tiene, el del plan
  const pr = await require('./precios').efectivos(tenant, fact);
  const cuentaUsuarios = plan.por_usuario || (plan.usuarios_incluidos !== null && plan.usuarios_incluidos !== undefined);
  const cuentaProfesionales = plan.profesionales_incluidos !== null && plan.profesionales_incluidos !== undefined && plan.precio_profesional_extra > 0;
  return {
    plan, pr, activos: cuentaUsuarios ? await usuariosActivos(tenant) : null,
    profesionales: cuentaProfesionales ? await profesionalesActivos(tenant) : null,
  };
}

async function itemsAbono(conn, tenant, fact, periodo, base = null) {
  const { plan, pr, activos, profesionales = null } = base || await baseAbono(tenant, fact);
  const precio = pr.abono.valor;
  const precioUsuario = pr.usuario_extra.valor;
  const items = [];
  if (plan.por_usuario) {
    // Abono por usuario: usuarios activos × precio por usuario (con precio por volumen desde N usuarios)
    if (activos === null) throw Object.assign(new Error(`No se pudieron contar los usuarios activos de ${tenant.slug}`), { reintentar: true });
    const a = ajustes.abonoPorUsuario(plan, activos, pr.abono.origen === 'acordado' ? pr.abono.valor : null);
    const detalle = `${a.usuarios} ${a.usuarios === 1 ? 'usuario activo' : 'usuarios activos'} × ${plata(a.unitario).replace(/,00$/, '')}${a.volumen ? ` (precio desde ${plan.usuarios_volumen_desde} usuarios)` : ''}`;
    items.push({ concepto: `Abono ${plan.nombre} ${periodo}: ${detalle}`, cantidad: a.usuarios, unitario: r2(a.unitario), importe: r2(a.usuarios * a.unitario), por_usuario: true });
  } else {
    items.push({ concepto: `Abono ${plan.nombre} ${periodo}`, cantidad: 1, unitario: r2(precio), importe: r2(precio) });
  }
  if (!plan.por_usuario && plan.usuarios_incluidos !== null && plan.usuarios_incluidos !== undefined) {
    const extra = activos === null ? 0 : Math.max(0, activos - plan.usuarios_incluidos);
    if (extra > 0 && precioUsuario > 0) {
      items.push({ concepto: `Usuarios extra (${activos} activos, ${plan.usuarios_incluidos} incluidos)`, cantidad: extra, unitario: r2(precioUsuario), importe: r2(extra * precioUsuario) });
    }
  }
  // Atiendex: profesionales por encima de los que trae el plan (si el plan les pone precio)
  if (profesionales !== null && plan.profesionales_incluidos !== null && plan.precio_profesional_extra > 0) {
    const extra = Math.max(0, profesionales - plan.profesionales_incluidos);
    if (extra > 0) {
      items.push({ concepto: `Profesionales extra (${profesionales} activos, ${plan.profesionales_incluidos} incluidos)`, cantidad: extra, unitario: r2(plan.precio_profesional_extra), importe: r2(extra * plan.precio_profesional_extra) });
    }
  }
  const bloques = await conversaciones.bloquesSinCobrar(conn, tenant.id, periodo);
  const porMes = new Map();
  for (const b of bloques) { const x = porMes.get(b.mes) || { n: 0, conv: 0, precio: 0, ids: [] }; x.n++; x.conv += b.conversaciones; x.precio += b.precio; x.ids.push(b.id); porMes.set(b.mes, x); }
  for (const [mes, x] of porMes) {
    items.push({ concepto: `Bloques de conversaciones de ${mes} (+${x.conv})`, cantidad: x.n, unitario: r2(x.precio / x.n), importe: r2(x.precio), bloques: x.ids });
  }
  if (Number(fact.saldo_recargos) > 0) items.push({ concepto: 'Recargos por mora pendientes', cantidad: 1, unitario: r2(fact.saldo_recargos), importe: r2(fact.saldo_recargos), recargos: true });
  return items;
}

/** Vista previa del próximo abono (panel y Mi cuenta). */
async function proximoAbono(tenant, fact, hoy = hoyAR()) {
  if (!fact?.dia_cobro || !fact.fecha_alta) return null;
  const alta = fecha(fact.fecha_alta);
  let mes = hoy.slice(0, 7);
  let f = fechaCobroDelMes(mes, fact.dia_cobro);
  const [[ya]] = await getControlPool().execute("SELECT id FROM cobros WHERE tenant_id = ? AND tipo = 'abono' AND periodo = ?", [tenant.id, mes]);
  if (ya || f < hoy) { mes = siguienteMes(mes); f = fechaCobroDelMes(mes, fact.dia_cobro); }
  if (f < alta) { mes = alta.slice(0, 7); f = alta; }
  const items = await itemsAbono(getControlPool(), tenant, fact, mes);
  return { fecha: f, periodo: mes, items, total: r2(items.reduce((a, i) => a + i.importe, 0)) };
}
const siguienteMes = (mes) => { const [y, m] = mes.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };

/**
 * Genera los abonos del día (idempotente: uno por cliente y período).
 * Corre todos los días; también alcanza los atrasados del mes (si el server estuvo caído).
 */
async function generarAbonos({ hoy = hoyAR(), soloTenantId = null } = {}) {
  const pool = getControlPool();
  const [clientes] = await pool.execute(
    `SELECT f.* FROM facturacion_clientes f JOIN tenants t ON t.id = f.tenant_id
      WHERE f.no_facturar = 0 AND f.fecha_alta IS NOT NULL AND f.dia_cobro IS NOT NULL AND f.fecha_alta <= ?
        AND t.estado <> 'baja' ${soloTenantId ? 'AND f.tenant_id = ?' : ''}`,
    soloTenantId ? [hoy, soloTenantId] : [hoy]);
  const creados = [];
  for (const fact of clientes) {
    const periodo = hoy.slice(0, 7);
    const alta = fecha(fact.fecha_alta);
    let f = fechaCobroDelMes(periodo, fact.dia_cobro);
    if (alta.slice(0, 7) === periodo && alta > f) f = alta; // primer mes: el día del alta
    if (f > hoy) continue;
    const tenant = await registry.getById(fact.tenant_id);
    if (!tenant) continue;
    // Plan, precios y usuarios antes de tomar la conexión: adentro de la transacción no se le pide otra al pool
    const base = await baseAbono(tenant, fact);
    const conn = await pool.getConnection();
    let id = null;
    try {
      await conn.beginTransaction();
      const [[ya]] = await conn.execute("SELECT id FROM cobros WHERE tenant_id = ? AND tipo = 'abono' AND periodo = ? FOR UPDATE", [tenant.id, periodo]);
      if (ya) { await conn.rollback(); continue; }
      const items = await itemsAbono(conn, tenant, fact, periodo, base);
      id = await crear(conn, { tenantId: tenant.id, tipo: 'abono', periodo, descripcion: `Abono ${periodo} · ${tenant.nombre}`, fecha: f, items, creadoPor: 'sistema' });
      const ids = items.flatMap((i) => i.bloques || []);
      if (ids.length) await conn.query('UPDATE bloques_conversaciones SET cobro_id = ? WHERE id IN (?)', [id, ids]);
      if (items.some((i) => i.recargos)) await conn.execute('UPDATE facturacion_clientes SET saldo_recargos = 0 WHERE tenant_id = ?', [tenant.id]);
      await conn.commit();
      creados.push(id);
    } catch (e) {
      id = null;
      await conn.rollback().catch(() => {});
      if (e.code !== 'ER_DUP_ENTRY') console.error(`[cobranzas] abono de ${tenant.slug}:`, e.message);
    } finally {
      conn.release();
    }
    // Avisos y link de pago (llamadas externas) con la conexión ya devuelta
    if (id) {
      const c = await obtener(id);
      auditarSistema('cobro_generado', tenant.id, { cobro: id, periodo, total: c.total }).catch(() => {});
      await alCrearAbono(tenant, fact, c).catch((e) => console.error(`[cobranzas] después del cobro ${id}:`, e.message));
    }
  }
  return creados;
}

/** Después de generar el abono: actualizar el débito automático y avisar. */
async function alCrearAbono(tenant, fact, cobro) {
  const mp = require('./mercadopago');
  let debito = false;
  if (mp.habilitado() && fact.mp_preapproval_id && fact.mp_preapproval_estado === 'authorized' && !fact.medio_caido) {
    debito = true;
    if (Number(fact.mp_preapproval_monto) !== cobro.total) {
      const r = await mp.actualizarSuscripcion(fact.mp_preapproval_id, cobro.total);
      if (r.ok) await getControlPool().execute('UPDATE facturacion_clientes SET mp_preapproval_monto = ? WHERE tenant_id = ?', [cobro.total, tenant.id]);
      else console.warn(`[cobranzas] no se pudo actualizar el débito de ${tenant.slug} (${r.error}): la diferencia se cobra con un link aparte`);
    }
  }
  await notificar.cliente({
    tenant, fact, tipo: 'cobranza', titulo: `Nuevo cobro: ${cobro.descripcion}`,
    mensaje: `Total ${plata(cobro.total)}, vence el ${cobro.vence.split('-').reverse().join('/')}. ${debito ? 'Se debita de tu tarjeta adherida.' : 'Podés pagarlo desde Mi cuenta → Facturación (Mercado Pago o transferencia).'}`,
    link: linkFacturacion(tenant),
  });
}

function linkFacturacion(tenant) {
  try { return require('../../tenancy/urls').linkTenant(tenant, '/facturacion'); } catch { return null; }
}

async function obtener(id, conn = getControlPool()) {
  const [[c]] = await conn.execute('SELECT * FROM cobros WHERE id = ?', [id]);
  return c ? vista(c) : null;
}

/** Cobro listo para JSON: montos como número, fechas 'YYYY-MM-DD', items parseados. */
function vista(c) {
  return {
    ...c,
    fecha: fecha(c.fecha),
    vence: fecha(c.vence),
    vence_efectivo: sumarDias(fecha(c.vence), c.prorroga_dias || 0),
    subtotal: r2(c.subtotal), recargo: r2(c.recargo), total: r2(c.total),
    monto_transferencia: c.monto_transferencia === null ? null : r2(c.monto_transferencia),
    pagado_monto: c.pagado_monto === null ? null : r2(c.pagado_monto),
    items: parseJSON(c.items, []),
    recargo_aplicado: !!c.recargo_aplicado, recargo_condonado: !!c.recargo_condonado,
  };
}

/**
 * Aplica un pago a un cobro (idempotente por proveedor + ref).
 * Si el pago cubre menos que el total: el recargo que faltó va a saldo_recargos
 * (próximo abono) y, si faltó parte del importe base, se genera un cobro "extra"
 * con link aparte. Después recalcula el estado de cobranza (todo vuelve solo).
 */
async function aplicarPago(cobroId, { monto, medio, proveedor, ref, por = 'sistema', detalle = null, hoy = hoyAR() }) {
  const pool = getControlPool();
  const conn = await pool.getConnection();
  let c;
  let resultado;
  let sobrante = false;
  try {
    await conn.beginTransaction();
    const [[fila]] = await conn.execute('SELECT * FROM cobros WHERE id = ? FOR UPDATE', [cobroId]);
    if (!fila) throw Object.assign(new Error('Cobro inexistente'), { status: 404 });
    c = vista(fila);
    const [ins] = await conn.execute(
      "INSERT IGNORE INTO pagos (cobro_id, tenant_id, proveedor, ref, estado, monto, detalle) VALUES (?, ?, ?, ?, 'approved', ?, ?)",
      [c.id, c.tenant_id, proveedor, String(ref), r2(monto), detalle ? JSON.stringify(detalle) : null]);
    if (ins.affectedRows === 0) { await conn.rollback(); return { ok: true, duplicado: true, cobro: c }; }
    if (c.estado === 'pagado' || c.estado === 'anulado') {
      await conn.commit();
      sobrante = true; // el aviso sale después de devolver la conexión
    } else {
      await conn.execute(
        "UPDATE cobros SET estado = 'pagado', pagado_at = NOW(), pagado_monto = ?, medio_pago = ?, confirmado_por = ? WHERE id = ?",
        [r2(monto), medio, por, c.id]);
      const falta = r2(c.total - r2(monto));
      let extraId = null;
      if (falta > 0.01) {
        const faltaRecargo = r2(Math.min(falta, c.recargo));
        const faltaBase = r2(falta - faltaRecargo);
        if (faltaRecargo > 0) await conn.execute('UPDATE facturacion_clientes SET saldo_recargos = saldo_recargos + ? WHERE tenant_id = ?', [faltaRecargo, c.tenant_id]);
        if (faltaBase > 0.01) {
          extraId = await crear(conn, {
            tenantId: c.tenant_id, tipo: 'extra', descripcion: `Diferencia del cobro #${c.id}`, fecha: hoy, creadoPor: 'sistema',
            items: [{ concepto: `Diferencia de ${c.descripcion} (se pagó ${plata(monto)} de ${plata(c.total)})`, cantidad: 1, unitario: faltaBase, importe: faltaBase }],
          });
        }
      }
      if (c.tipo === 'bloques') {
        const cant = c.items.reduce((a, i) => a + (i.bloques_adelantados || 0), 0);
        if (cant > 0) await conversaciones.sumarAdelantados(conn, { tenantId: c.tenant_id, mes: c.periodo || hoy.slice(0, 7), cantidad: cant, cobroId: c.id });
      }
      await conn.commit();
      resultado = { ok: true, cobro: await obtener(c.id, conn), extra_id: extraId };
    }
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
  if (sobrante) {
    await notificar.admin({ tenantId: c.tenant_id, tipo: 'cobranza_pago_doble', nivel: 'alerta', clave: `pago_doble:${proveedor}:${ref}`,
      titulo: `Pago de ${plata(monto)} (${medio}) a un cobro ya ${c.estado} (#${c.id}): revisar y devolver o imputar`, detalle: { cobro: c.id, ref } });
    return { ok: true, sobrante: true, cobro: c };
  }
  auditarSistema('cobro_pagado', c.tenant_id, { cobro: c.id, monto: r2(monto), medio, ref: String(ref), por }).catch(() => {});
  const tenant = await registry.getById(c.tenant_id);
  const fact = await datosCliente(c.tenant_id);
  await require('./mora').recalcular(c.tenant_id, { hoy, motivo: 'pago' }).catch((e) => console.error('[cobranzas] recalcular:', e.message));
  if (tenant) {
    await notificar.cliente({ tenant, fact, tipo: 'cobranza', titulo: 'Pago acreditado', mensaje: `Recibimos ${plata(monto)} por ${c.descripcion}. ¡Gracias!` });
    if (resultado.extra_id) {
      const extra = await obtener(resultado.extra_id);
      const link = await linkPago(extra, tenant, fact).catch(() => null);
      await notificar.cliente({ tenant, fact, tipo: 'cobranza', titulo: 'Diferencia a pagar', mensaje: `El débito cubrió ${plata(monto)} de ${plata(c.total)}. La diferencia de ${plata(extra.total)} se paga con este link.`, link: link || linkFacturacion(tenant) });
    }
  }
  await notificar.admin({ tenantId: c.tenant_id, tipo: 'cobranza_pago', nivel: 'info', clave: `pago:${proveedor}:${ref}`,
    titulo: `${tenant?.nombre || c.tenant_id}: pago de ${plata(monto)} por ${c.descripcion} (${medio})` });
  // Factura C (si ARCA está habilitado)
  const arca = require('./arca/factura');
  if (arca.habilitado()) await arca.emitirParaCobro(c.id).catch((e) => console.error(`[cobranzas] factura del cobro ${c.id}:`, e.message));
  return resultado;
}

/** Link de Mercado Pago (Checkout Pro) para pagar un cobro. null si MP está apagado. */
async function linkPago(cobro, tenant, fact) {
  const mp = require('./mercadopago');
  if (!mp.habilitado()) return null;
  const r = await mp.crearPreferencia({ cobro, tenant, fact });
  if (!r.ok) throw Object.assign(new Error(`Mercado Pago: ${r.error}`), { status: 502 });
  await getControlPool().execute('UPDATE cobros SET mp_preference_id = ?, mp_init_point = ? WHERE id = ?', [r.id, r.init_point, cobro.id]);
  return r.init_point;
}

/** Anula un cobro (y emite la nota de crédito si tenía factura). */
async function anular(cobroId, { por, motivo }) {
  const c = await obtener(cobroId);
  if (!c) throw Object.assign(new Error('Cobro inexistente'), { status: 404 });
  if (c.estado === 'anulado') return c;
  await getControlPool().execute("UPDATE cobros SET estado = 'anulado', anulado_por = ?, anulado_motivo = ? WHERE id = ?", [por, String(motivo || '').slice(0, 300), c.id]);
  // Los bloques que estaban en este cobro vuelven a quedar para el próximo abono
  await getControlPool().execute("UPDATE bloques_conversaciones SET cobro_id = NULL WHERE cobro_id = ? AND origen = 'auto'", [c.id]);
  auditarSistema('cobro_anulado', c.tenant_id, { cobro: c.id, por, motivo }).catch(() => {});
  const arca = require('./arca/factura');
  if (c.estado === 'pagado' && arca.habilitado()) await arca.notaCredito(c.id).catch((e) => console.error(`[cobranzas] nota de crédito ${c.id}:`, e.message));
  await require('./mora').recalcular(c.tenant_id, { motivo: 'anulado' }).catch(() => {});
  return obtener(c.id);
}

/**
 * Cobro de setup: 100 % con el descuento vigente, o 50 % + 50 %: la primera mitad ahora y la
 * segunda queda pendiente (facturacion_clientes.setup_entrega_monto) hasta marcarEntregado().
 */
async function cobrarSetup(tenantId, { monto, modalidad, por, hoy = hoyAR() }) {
  // Sin monto: el setup acordado del cliente
  if (monto === undefined || monto === null || monto === '') {
    const [[f]] = await getControlPool().execute('SELECT precio_setup FROM facturacion_clientes WHERE tenant_id = ?', [tenantId]);
    monto = f?.precio_setup;
  }
  const total = r2(monto);
  if (!(total > 0)) throw Object.assign(new Error('Poné el precio del setup'), { status: 400 });
  const conn = await getControlPool().getConnection();
  try {
    if (modalidad === '100') {
      const desc = Number(await ajustes.get('setup_descuento_pct', conn)) || 0;
      const items = [{ concepto: 'Setup (pago total)', cantidad: 1, unitario: total, importe: total }];
      if (desc > 0) items.push({ concepto: `Descuento por pago total (${desc} %)`, cantidad: 1, unitario: -r2(total * desc / 100), importe: -r2(total * desc / 100) });
      return [await crear(conn, { tenantId, tipo: 'setup', descripcion: 'Setup (pago total)', fecha: hoy, items, creadoPor: por })];
    }
    if (modalidad !== '50') throw Object.assign(new Error('Modalidad: 50 (50 % + 50 %) o 100 (pago total con descuento)'), { status: 400 });
    const mitad = r2(total / 2);
    const a = await crear(conn, { tenantId, tipo: 'setup', descripcion: 'Setup: 50 % al inicio', fecha: hoy, items: [{ concepto: 'Setup: 50 % al inicio', cantidad: 1, unitario: mitad, importe: mitad }], creadoPor: por });
    await conn.execute('UPDATE facturacion_clientes SET setup_entrega_monto = ?, setup_entregado_at = NULL, setup_entregado_por = NULL WHERE tenant_id = ?', [r2(total - mitad), tenantId]);
    return [a];
  } finally {
    conn.release();
  }
}

/** "Entregado": genera el cobro del 50 % a la entrega del setup. Una sola vez. */
async function marcarEntregado(tenantId, { por, hoy = hoyAR() }) {
  const conn = await getControlPool().getConnection();
  try {
    await conn.beginTransaction();
    const [[f]] = await conn.execute('SELECT setup_entrega_monto FROM facturacion_clientes WHERE tenant_id = ? FOR UPDATE', [tenantId]);
    const monto = r2(f?.setup_entrega_monto || 0);
    if (!(monto > 0)) {
      await conn.rollback();
      throw Object.assign(new Error('No hay un 50 % de setup pendiente de entrega para este cliente'), { status: 409 });
    }
    await conn.execute('UPDATE facturacion_clientes SET setup_entrega_monto = NULL, setup_entregado_at = NOW(), setup_entregado_por = ? WHERE tenant_id = ?', [por, tenantId]);
    await conn.commit();
    try {
      return await crear(conn, { tenantId, tipo: 'setup', descripcion: 'Setup: 50 % a la entrega', fecha: hoy, items: [{ concepto: 'Setup: 50 % a la entrega', cantidad: 1, unitario: monto, importe: monto }], creadoPor: por });
    } catch (e) {
      // Si no se pudo crear el cobro, la mitad vuelve a quedar pendiente
      await conn.execute('UPDATE facturacion_clientes SET setup_entrega_monto = ?, setup_entregado_at = NULL, setup_entregado_por = NULL WHERE tenant_id = ?', [monto, tenantId]);
      throw e;
    }
  } finally {
    conn.release();
  }
}

/** Compra de bloques por adelantado (se suman al cupo del mes al acreditarse el pago). */
async function comprarBloques(tenantId, { cantidad, por, hoy = hoyAR() }) {
  const n = Number(cantidad);
  if (!Number.isInteger(n) || n < 1 || n > 10) throw Object.assign(new Error('Elegí entre 1 y 10 bloques'), { status: 400 });
  const [tam, precio] = await Promise.all([ajustes.get('bloque_conversaciones'), require('./precios').precioBloque(tenantId)]);
  const conn = await getControlPool().getConnection();
  try {
    return await crear(conn, {
      tenantId, tipo: 'bloques', periodo: null, descripcion: `${n} bloque${n > 1 ? 's' : ''} de +${tam} conversaciones (${hoy.slice(0, 7)})`, fecha: hoy, creadoPor: por,
      items: [{ concepto: `Bloque de +${tam} conversaciones`, cantidad: n, unitario: r2(precio), importe: r2(n * precio), bloques_adelantados: n }],
    });
  } finally {
    conn.release();
  }
}

module.exports = {
  datosCliente, crear, itemsAbono, proximoAbono, generarAbonos, obtener, vista, aplicarPago, linkPago, anular,
  cobrarSetup, marcarEntregado, comprarBloques, montoTransferencia, linkFacturacion, ABIERTOS, mesAnterior, flag,
};
