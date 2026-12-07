/**
 * Simulacro de COBRANZAS_AUTOMATICAS: qué cobros generaría (a quién, por cuánto y en qué fecha)
 * y qué recargos aplicaría la mora en los próximos `dias`. SOLO LECTURA: no crea cobros, no
 * toca la base, no llama a Mercado Pago y no avisa a nadie. Usa las mismas reglas que
 * generarAbonos() y mora.vencerCobros(); los ítems de meses futuros se calculan con los
 * usuarios y bloques de hoy (pueden cambiar hasta esa fecha).
 */
const { getControlPool } = require('../../tenancy/control');
const registry = require('../../tenancy/registry');
const ajustes = require('../ajustes');
const cobros = require('./cobros');
const { r2, hoyAR, sumarDias, fecha, fechaCobroDelMes } = require('./util');

const siguienteMes = (mes) => { const [y, m] = mes.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };

function motivoExclusion(t, f) {
  if (t.estado === 'baja') return 'dado de baja';
  if (!f) return 'sin datos de facturación';
  if (f.tipo_cuenta && f.tipo_cuenta !== 'cliente') return `cuenta ${f.tipo_cuenta}`;
  if (f.no_facturar) return 'marcado "no facturar"';
  if (!f.fecha_alta || !f.dia_cobro) return 'sin fecha de alta';
  return null;
}

async function simular({ hoy = hoyAR(), dias = 31 } = {}) {
  const pool = getControlPool();
  const hasta = sumarDias(hoy, dias);
  const venceDias = Number(await ajustes.get('vencimiento_dias')) || 0;
  const pct = Number(await ajustes.get('mora_recargo_pct')) || 0;
  const [filas] = await pool.query(
    `SELECT t.id, t.slug, t.nombre, t.estado, f.tenant_id AS f_tenant FROM tenants t
       LEFT JOIN facturacion_clientes f ON f.tenant_id = t.id ORDER BY t.nombre`);
  const generaria = [];
  const recargos = [];
  const excluidos = [];
  for (const fila of filas) {
    const [[fact]] = await pool.execute('SELECT * FROM facturacion_clientes WHERE tenant_id = ?', [fila.id]);
    const motivo = motivoExclusion(fila, fact);
    if (motivo) { excluidos.push({ tenant_id: fila.id, slug: fila.slug, nombre: fila.nombre, motivo }); continue; }
    const tenant = await registry.getById(fila.id);
    if (!tenant) continue;
    const alta = fecha(fact.fecha_alta);
    const debito = !!(fact.mp_preapproval_id && fact.mp_preapproval_estado === 'authorized' && !fact.medio_caido);
    for (let periodo = hoy.slice(0, 7); periodo <= hasta.slice(0, 7); periodo = siguienteMes(periodo)) {
      if (periodo < alta.slice(0, 7)) continue;
      let f = fechaCobroDelMes(periodo, fact.dia_cobro);
      if (alta.slice(0, 7) === periodo && alta > f) f = alta;
      if (f > hasta) continue;
      const [[ya]] = await pool.execute("SELECT id FROM cobros WHERE tenant_id = ? AND tipo = 'abono' AND periodo = ?", [tenant.id, periodo]);
      if (ya) continue;
      if (f < hoy && periodo !== hoy.slice(0, 7)) continue; // generarAbonos solo alcanza los atrasados del mes en curso
      const items = await cobros.itemsAbono(pool, tenant, fact, periodo);
      const total = r2(items.reduce((a, i) => a + Number(i.importe), 0));
      const fechaCobro = f < hoy ? hoy : f;
      generaria.push({
        tenant_id: tenant.id, slug: tenant.slug, nombre: tenant.nombre, razon_social: fact.razon_social || null,
        email: fact.email_facturacion || null, periodo, fecha: fechaCobro, vence: sumarDias(fechaCobro, venceDias),
        total, items: items.map((i) => ({ concepto: i.concepto, cantidad: i.cantidad, importe: r2(i.importe) })),
        medio: debito ? 'débito automático' : 'link de pago / transferencia', atrasado: f < hoy,
      });
    }
    if (!fact.mora_pausada && pct > 0) {
      const [abiertos] = await pool.execute("SELECT * FROM cobros WHERE tenant_id = ? AND estado IN ('pendiente','vencido') ORDER BY vence", [tenant.id]);
      for (const c of abiertos) {
        if (c.recargo_aplicado || c.recargo_condonado) continue;
        const venceEf = sumarDias(fecha(c.vence), c.prorroga_dias || 0);
        const dia = sumarDias(venceEf, 1);
        if (dia > hasta) continue;
        const recargo = r2(Number(c.subtotal) * pct / 100);
        recargos.push({ tenant_id: tenant.id, slug: tenant.slug, nombre: tenant.nombre, cobro_id: c.id, descripcion: c.descripcion, fecha: dia < hoy ? hoy : dia, recargo, total: r2(Number(c.subtotal) + recargo) });
      }
    }
  }
  generaria.sort((a, b) => a.fecha.localeCompare(b.fecha) || a.nombre.localeCompare(b.nombre));
  return {
    simulacro: true, desde: hoy, hasta, generaria, recargos, excluidos,
    resumen: { cobros: generaria.length, total: r2(generaria.reduce((a, c) => a + c.total, 0)), recargos: recargos.length, total_recargos: r2(recargos.reduce((a, c) => a + c.recargo, 0)) },
  };
}

module.exports = { simular };
