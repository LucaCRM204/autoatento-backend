/**
 * Chequeo de las credenciales de Mercado Pago al arrancar (sin mostrar valores):
 *   1. ¿Son de prueba o de producción? ¿Coinciden con MP_SANDBOX? Si no, queda en Panel → Errores.
 *   2. Si cambió el modo respecto del que se usó para crear los links y suscripciones
 *      existentes (estado_mp_links_modo), esos links no sirven más (una preferencia de prueba no
 *      se paga con la cuenta real y viceversa): se invalidan y se regeneran con las credenciales
 *      actuales. Las suscripciones (débito automático) se recrean pendientes y, para los clientes
 *      reales, se les avisa que vuelvan a adherir la tarjeta.
 */
const { getControlPool } = require('../../tenancy/control');
const registry = require('../../tenancy/registry');
const errores = require('../errores');
const estadoSistema = require('../estadoSistema');
const { auditarSistema } = require('../../superadmin/audit');
const mp = require('./mercadopago');
const notificar = require('./notificar');
const { flag } = require('./util');

/** Devuelve { modo, motivo, sandbox, coincide, regenerados? }. Nunca tira. */
async function chequear() {
  if (!mp.habilitado()) return { modo: null, motivo: 'Mercado Pago apagado' };
  const d = await mp.detectarModo();
  const sandbox = flag('MP_SANDBOX');
  const esperado = sandbox ? 'prueba' : 'produccion';
  const coincide = d.modo === null ? null : d.modo === esperado;
  const out = { ...d, sandbox, coincide };
  if (d.modo === null) {
    console.warn(`[mp] no se pudo saber si las credenciales son de prueba o de producción: ${d.motivo}`);
  } else {
    console.log(`💳 Mercado Pago: credenciales de ${d.modo === 'prueba' ? 'PRUEBA' : 'PRODUCCIÓN'} · MP_SANDBOX=${sandbox ? '1' : '0'} · ${coincide ? 'coinciden' : 'NO COINCIDEN'}`);
  }
  if (coincide === false) {
    await errores.registrar({
      origen: 'back', tenant: null, metodo: 'BOOT', ruta: 'mercadopago/credenciales', status: 500,
      mensaje: `Mercado Pago: las credenciales son de ${d.modo === 'prueba' ? 'prueba' : 'producción'} pero MP_SANDBOX=${sandbox ? '1' : '0'}. Revisá MP_ACCESS_TOKEN y MP_SANDBOX en Railway.`,
      extra: { modo: d.modo, motivo: d.motivo, mp_sandbox: sandbox },
    });
  }
  await estadoSistema.guardar('mp_modo', { modo: d.modo, motivo: d.motivo, sandbox, coincide });
  if (d.modo) {
    const previo = await estadoSistema.leer('mp_links_modo');
    if (previo?.modo && previo.modo !== d.modo) out.regenerados = await regenerar({ de: previo.modo, a: d.modo });
    if (!previo?.modo || previo.modo !== d.modo) await estadoSistema.guardar('mp_links_modo', { modo: d.modo });
  }
  return out;
}

/** Invalida y regenera links de cobros abiertos y suscripciones creados con el modo anterior. */
async function regenerar({ de, a }) {
  const cobros = require('./cobros');
  const pool = getControlPool();
  const out = { links: 0, links_error: 0, suscripciones: 0, suscripciones_error: 0 };
  const [abiertos] = await pool.query("SELECT id, tenant_id FROM cobros WHERE estado IN ('pendiente','vencido') AND (mp_preference_id IS NOT NULL OR mp_init_point IS NOT NULL)");
  if (abiertos.length) await pool.query('UPDATE cobros SET mp_preference_id = NULL, mp_init_point = NULL WHERE id IN (?)', [abiertos.map((c) => c.id)]);
  for (const { id, tenant_id: tid } of abiertos) {
    try {
      const c = await cobros.obtener(id);
      const t = await registry.getById(tid);
      if (!t || t.estado === 'baja') continue;
      await cobros.linkPago(c, t, await cobros.datosCliente(tid));
      out.links++;
    } catch (e) {
      out.links_error++;
      console.error(`[mp] no se pudo regenerar el link del cobro ${id}:`, e.message);
    }
  }
  const [subs] = await pool.query('SELECT * FROM facturacion_clientes WHERE mp_preapproval_id IS NOT NULL OR mp_init_point IS NOT NULL');
  for (const fact of subs) {
    await pool.execute(
      'UPDATE facturacion_clientes SET mp_preapproval_id = NULL, mp_preapproval_estado = NULL, mp_preapproval_monto = NULL, mp_init_point = NULL, medio_caido = 0 WHERE tenant_id = ?',
      [fact.tenant_id]);
    const t = await registry.getById(fact.tenant_id);
    if (!t || t.estado === 'baja' || fact.no_facturar || !fact.email_facturacion) continue;
    try {
      const prox = await cobros.proximoAbono(t, fact);
      const s = await mp.crearSuscripcion({ tenant: t, fact, monto: prox?.total || 0 });
      if (!s.ok) throw new Error(s.error);
      await pool.execute("UPDATE facturacion_clientes SET mp_preapproval_id = ?, mp_preapproval_estado = 'pending', mp_init_point = ? WHERE tenant_id = ?", [String(s.id), s.init_point, t.id]);
      out.suscripciones++;
      await notificar.cliente({
        tenant: t, fact, tipo: 'cobranza', titulo: 'Volvé a adherir el débito automático',
        mensaje: 'Actualizamos el sistema de cobro y hace falta que vuelvas a adherir la tarjeta para el débito automático del abono. Es un minuto.',
        link: s.init_point, boton: 'Adherir la tarjeta',
      });
    } catch (e) {
      out.suscripciones_error++;
      console.error(`[mp] no se pudo recrear la suscripción de ${t.slug}:`, e.message);
    }
  }
  console.log(`[mp] credenciales de ${de} → ${a}: ${out.links} link(s) y ${out.suscripciones} suscripción(es) regenerados`);
  await auditarSistema('mp_cambio_de_credenciales', null, { de, a, ...out }).catch(() => {});
  await notificar.admin({
    tipo: 'cobranza_mp', nivel: 'info', clave: `mp_modo:${de}:${a}:${new Date().toISOString().slice(0, 10)}`,
    titulo: `Mercado Pago pasó de ${de} a ${a}: se regeneraron ${out.links} link(s) de pago y ${out.suscripciones} suscripción(es)${out.links_error + out.suscripciones_error ? ` (${out.links_error + out.suscripciones_error} con error, ver logs)` : ''}`,
  }).catch(() => {});
  return out;
}

module.exports = { chequear, regenerar };
