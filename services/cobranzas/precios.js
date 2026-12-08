/**
 * Precio acordado de cada cliente, distinto del precio del plan:
 *   abono mensual, usuario extra, bloque de conversaciones y setup.
 * NULL = toma el del plan (o el ajuste global del bloque).
 *
 * guardar(): actualiza, deja la fila en precios_cliente_historial (qué precio
 * tenía desde qué mes), actualiza el monto de la suscripción de Mercado Pago
 * con el próximo abono y le avisa al cliente.
 */
const { getControlPool } = require('../../tenancy/control');
const registry = require('../../tenancy/registry');
const ajustes = require('../ajustes');
const { auditarSistema } = require('../../superadmin/audit');
const notificar = require('./notificar');
const { r2, plata, hoyAR, parseJSON } = require('./util');

const CAMPOS = { abono: 'precio_mensual', usuario_extra: 'precio_usuario_extra', bloque: 'precio_bloque', setup: 'precio_setup' };
const NOMBRES = { abono: 'Abono mensual', usuario_extra: 'Usuario extra', bloque: 'Bloque de conversaciones', setup: 'Setup' };

const num = (v) => (v === null || v === undefined ? null : r2(v));

/** Precios que se le cobran al cliente, con su origen ('acordado' o 'plan'). */
async function efectivos(tenant, fact) {
  const plan = await ajustes.plan(tenant.plan);
  const bloqueGlobal = await ajustes.get('bloque_precio');
  const de = (campo, base) => (fact && fact[campo] !== null && fact[campo] !== undefined ? { valor: num(fact[campo]), origen: 'acordado' } : { valor: num(base), origen: 'plan' });
  return {
    plan: { clave: plan.plan, nombre: plan.nombre },
    abono: de('precio_mensual', plan.precio_mensual),
    usuario_extra: de('precio_usuario_extra', plan.precio_usuario_extra),
    bloque: de('precio_bloque', bloqueGlobal),
    setup: fact?.precio_setup !== null && fact?.precio_setup !== undefined ? { valor: num(fact.precio_setup), origen: 'acordado' } : { valor: null, origen: 'sin_definir' },
  };
}

/** Precio del bloque para un tenant (lo usa el conteo de conversaciones). */
async function precioBloque(tenantId, conn = null) {
  try {
    const [[f]] = await (conn || getControlPool()).execute('SELECT precio_bloque FROM facturacion_clientes WHERE tenant_id = ?', [tenantId]);
    if (f && f.precio_bloque !== null) return r2(f.precio_bloque);
  } catch { /* sin tablas de cobranzas */ }
  return r2(await ajustes.get('bloque_precio', conn));
}

function validar(cambios) {
  const out = {};
  for (const k of Object.keys(CAMPOS)) {
    if (!(k in cambios)) continue;
    const v = cambios[k];
    if (v === null || v === '') { out[k] = null; continue; }
    const n = r2(v);
    if (!Number.isFinite(n) || n < 0 || n > 1e9) throw Object.assign(new Error(`${NOMBRES[k]}: un importe en pesos (vacío = el del plan)`), { status: 400 });
    out[k] = n;
  }
  if (!Object.keys(out).length) throw Object.assign(new Error('Mandá al menos un precio'), { status: 400 });
  return out;
}

/** Guarda precios acordados. cambios: { abono?, usuario_extra?, bloque?, setup? } (null = volver al del plan). */
async function guardar(tenantId, cambios, { por, motivo = null, hoy = hoyAR() }) {
  const v = validar(cambios || {});
  const tenant = await registry.getById(tenantId);
  if (!tenant) throw Object.assign(new Error('Tenant inexistente'), { status: 404 });
  const pool = getControlPool();
  await pool.execute('INSERT IGNORE INTO facturacion_clientes (tenant_id) VALUES (?)', [tenantId]);
  const [[antesF]] = await pool.execute('SELECT * FROM facturacion_clientes WHERE tenant_id = ?', [tenantId]);
  const antes = await efectivos(tenant, antesF);
  const sets = Object.keys(v).map((k) => `${CAMPOS[k]} = ?`);
  await pool.execute(`UPDATE facturacion_clientes SET ${sets.join(', ')} WHERE tenant_id = ?`, [...Object.keys(v).map((k) => v[k]), tenantId]);
  const [[fact]] = await pool.execute('SELECT * FROM facturacion_clientes WHERE tenant_id = ?', [tenantId]);
  const despues = await efectivos(tenant, fact);

  // Desde qué abono rige: el próximo que se genere
  const cobros = require('./cobros');
  const prox = await cobros.proximoAbono(tenant, fact, hoy).catch(() => null);
  const desde = prox?.periodo || hoy.slice(0, 7);
  await pool.execute(
    'INSERT INTO precios_cliente_historial (tenant_id, desde_periodo, abono, usuario_extra, bloque, setup, efectivos, motivo, por) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [tenantId, desde, num(fact.precio_mensual), num(fact.precio_usuario_extra), num(fact.precio_bloque), num(fact.precio_setup),
      JSON.stringify({ abono: despues.abono.valor, usuario_extra: despues.usuario_extra.valor, bloque: despues.bloque.valor, setup: despues.setup.valor }),
      motivo ? String(motivo).slice(0, 300) : null, por]);
  auditarSistema('precios_cliente', tenantId, { cambios: v, desde, por }).catch(() => {});

  // Débito automático: el monto del próximo abono
  const mp = require('./mercadopago');
  let suscripcion = null;
  if (prox && mp.habilitado() && fact.mp_preapproval_id && fact.mp_preapproval_estado === 'authorized') {
    const r = await mp.actualizarSuscripcion(fact.mp_preapproval_id, prox.total);
    suscripcion = r.ok ? { ok: true, monto: prox.total } : { ok: false, error: r.error };
    if (r.ok) await pool.execute('UPDATE facturacion_clientes SET mp_preapproval_monto = ? WHERE tenant_id = ?', [prox.total, tenantId]);
  }

  // Aviso al cliente con lo que cambió
  const cambiosTxt = Object.keys(v)
    .filter((k) => antes[k].valor !== despues[k].valor)
    .map((k) => `${NOMBRES[k]}: ${despues[k].valor === null ? 'a definir' : plata(despues[k].valor)}${antes[k].valor !== null ? ` (antes ${plata(antes[k].valor)})` : ''}`);
  if (cambiosTxt.length && !fact.no_facturar) {
    await notificar.cliente({
      tenant, fact, tipo: 'cobranza', titulo: 'Actualizamos los precios de tu cuenta',
      mensaje: `${cambiosTxt.join('. ')}. Rige desde el abono de ${desde}${prox ? ` (próximo cobro: ${plata(prox.total)} el ${prox.fecha.split('-').reverse().join('/')})` : ''}.`,
      link: cobros.linkFacturacion(tenant),
    });
  }
  return { precios: despues, desde, suscripcion, proximo: prox };
}

async function historial(tenantId) {
  const [rows] = await getControlPool().execute(
    'SELECT id, desde_periodo, abono, usuario_extra, bloque, setup, efectivos, motivo, por, created_at FROM precios_cliente_historial WHERE tenant_id = ? ORDER BY id DESC LIMIT 100',
    [tenantId]);
  return rows.map((r) => ({ ...r, abono: num(r.abono), usuario_extra: num(r.usuario_extra), bloque: num(r.bloque), setup: num(r.setup), efectivos: parseJSON(r.efectivos, null) }));
}

/** Precio de cada mes facturado, según los abonos generados (lo que efectivamente se cobró). */
async function porMes(tenantId) {
  const [rows] = await getControlPool().execute("SELECT periodo, items, estado FROM cobros WHERE tenant_id = ? AND tipo = 'abono' ORDER BY periodo DESC LIMIT 24", [tenantId]);
  return rows.map((c) => {
    const items = parseJSON(c.items, []);
    const abono = items.find((i) => /^Abono /.test(i.concepto));
    const usuarios = items.find((i) => /^Usuarios extra/.test(i.concepto));
    const bloques = items.filter((i) => /^Bloques de conversaciones/.test(i.concepto));
    return {
      periodo: c.periodo, estado: c.estado,
      abono: abono ? r2(abono.unitario) : null,
      usuario_extra: usuarios ? r2(usuarios.unitario) : null,
      bloque: bloques.length ? r2(bloques[0].unitario) : null,
    };
  });
}

module.exports = { efectivos, precioBloque, guardar, historial, porMes, CAMPOS, NOMBRES };
