/**
 * Conversaciones del bot: lo que se cobra en los planes Bot y Pack.
 *
 * Una conversación = cada contacto distinto que el bot atiende en el mes
 * calendario (hora de Argentina), sin importar cuántos mensajes intercambien.
 * Se cuenta la primera vez que el bot va a responder con IA a ese contacto en
 * el mes (GET /webhooks/uso-ia?telefono=...).
 *
 * Cupo del mes = conversaciones del plan + bloques del mes.
 * Al pasar el cupo el bot NO se corta: se suma solo un bloque de
 * ajustes.bloque_conversaciones (200) por ajustes.bloque_precio ($20.000) que
 * se cobra en el próximo abono. Avisos al 80 % y al 100 % del plan y en cada
 * bloque. Tope de seguridad: con ajustes.bloques_max_mes (3) bloques
 * automáticos en el mes, las conversaciones NUEVAS se derivan a una persona
 * (las que ya estaban siguen) y se avisa al superadmin.
 */
const crypto = require('crypto');
const { getControlPool } = require('../tenancy/control');
const { nowInTz } = require('../tenancy/time');
const ajustes = require('./ajustes');
const avisos = require('./avisos');
const { auditarSistema } = require('../superadmin/audit');

const TZ = 'America/Argentina/Buenos_Aires';
const mesAR = (d = new Date()) => nowInTz(TZ, d).monthKey;
const plata = (n) => `$${Number(n).toLocaleString('es-AR', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

/** Identificador del contacto: hash de tenant + últimos 10 dígitos (no se guarda el número). */
function contactoDe(tenantId, telefono) {
  const d = String(telefono || '').replace(/\D/g, '').slice(-10);
  if (d.length < 6) return null;
  return crypto.createHash('sha256').update(`${tenantId}:${d}`).digest('hex');
}

/** Cupo de conversaciones del plan del tenant (null = el plan no trae bot: sin límite). */
async function cupoPlan(tenant) {
  const propio = tenant?.config?.conversaciones_mes;
  if (propio !== undefined && propio !== null && propio !== '' && Number.isInteger(Number(propio))) return Number(propio);
  const p = await ajustes.plan(tenant?.plan || 'esencial');
  return p.conversaciones_mes ?? null;
}

async function datosMes(conn, tenantId, mes) {
  const [[c]] = await conn.execute('SELECT COUNT(*) AS n FROM conversaciones_mes WHERE tenant_id = ? AND mes = ?', [tenantId, mes]);
  const [bl] = await conn.execute(
    'SELECT origen, COUNT(*) AS n, COALESCE(SUM(conversaciones), 0) AS conv, COALESCE(SUM(precio), 0) AS precio FROM bloques_conversaciones WHERE tenant_id = ? AND mes = ? GROUP BY origen',
    [tenantId, mes]);
  const auto = bl.find((b) => b.origen === 'auto') || { n: 0, conv: 0, precio: 0 };
  const adel = bl.find((b) => b.origen === 'adelantado') || { n: 0, conv: 0, precio: 0 };
  return {
    usadas: Number(c.n),
    bloques_auto: Number(auto.n),
    bloques_adelantados: Number(adel.n),
    conversaciones_bloques: Number(auto.conv) + Number(adel.conv),
    precio_bloques_auto: Number(auto.precio),
  };
}

/** Estado del mes para mostrar (dueño y panel). */
async function estado(tenant, mes = mesAR()) {
  const [cupo, d, maxB] = await Promise.all([cupoPlan(tenant), datosMes(getControlPool(), tenant.id, mes), ajustes.get('bloques_max_mes')]);
  const capacidad = cupo === null ? null : cupo + d.conversaciones_bloques;
  return {
    mes,
    cupo_plan: cupo,
    usadas: d.usadas,
    bloques: d.bloques_auto + d.bloques_adelantados,
    bloques_auto: d.bloques_auto,
    bloques_adelantados: d.bloques_adelantados,
    bloques_max: maxB,
    capacidad,
    restantes: capacidad === null ? null : Math.max(0, capacidad - d.usadas),
    porcentaje_plan: cupo ? Math.round((d.usadas / cupo) * 100) : null,
    tope_alcanzado: capacidad !== null && d.usadas >= capacidad && d.bloques_auto >= maxB,
    a_cobrar_bloques: d.precio_bloques_auto,
  };
}

/**
 * El bot va a atender a `telefono`: lo cuenta si es nuevo en el mes y decide.
 * Devuelve { permitido, nueva, motivo?, bloque? , estado }.
 */
async function atender(tenant, telefono, { ahora = new Date() } = {}) {
  const contacto = contactoDe(tenant.id, telefono);
  if (!contacto) return { permitido: true, nueva: false, sin_telefono: true };
  const mes = mesAR(ahora);
  const pool = getControlPool();
  const [[ya]] = await pool.execute('SELECT 1 AS x FROM conversaciones_mes WHERE tenant_id = ? AND mes = ? AND contacto = ?', [tenant.id, mes, contacto]);
  if (ya) return { permitido: true, nueva: false };

  const cupo = await cupoPlan(tenant);
  const conn = await pool.getConnection();
  const lock = `conv:${tenant.id}`;
  let r;
  try {
    const [[l]] = await conn.query('SELECT GET_LOCK(?, 10) AS ok', [lock]);
    if (!l.ok) throw new Error('No se pudo tomar el lock de conversaciones');
    const [[ya2]] = await conn.execute('SELECT 1 AS x FROM conversaciones_mes WHERE tenant_id = ? AND mes = ? AND contacto = ?', [tenant.id, mes, contacto]);
    if (ya2) return { permitido: true, nueva: false };
    const d = await datosMes(conn, tenant.id, mes);
    const capacidad = cupo === null ? Infinity : cupo + d.conversaciones_bloques;
    let bloque = null;
    if (d.usadas >= capacidad) {
      const maxB = await ajustes.get('bloques_max_mes', conn);
      const tam = await ajustes.get('bloque_conversaciones', conn);
      const precio = await require('./cobranzas/precios').precioBloque(tenant.id, conn);
      if (d.bloques_auto >= maxB) {
        r = { permitido: false, nueva: true, motivo: 'tope_conversaciones', mes, usadas: d.usadas, capacidad, bloques_auto: d.bloques_auto };
      } else {
        const [ins] = await conn.execute(
          "INSERT INTO bloques_conversaciones (tenant_id, mes, conversaciones, precio, origen) VALUES (?, ?, ?, ?, 'auto')", [tenant.id, mes, tam, precio]);
        bloque = { id: ins.insertId, numero: d.bloques_auto + 1, conversaciones: tam, precio };
      }
    }
    if (!r) {
      await conn.execute('INSERT IGNORE INTO conversaciones_mes (tenant_id, mes, contacto) VALUES (?, ?, ?)', [tenant.id, mes, contacto]);
      r = { permitido: true, nueva: true, mes, usadas: d.usadas + 1, bloque };
    }
  } finally {
    await conn.query('SELECT RELEASE_LOCK(?)', [lock]).catch(() => {});
    conn.release();
  }
  await avisar(tenant, cupo, r).catch((e) => console.error(`[conversaciones] avisos de ${tenant.slug}:`, e.message));
  return r;
}

async function avisar(tenant, cupo, r) {
  const mes = r.mes;
  if (r.bloque) {
    const b = r.bloque;
    const maxB = await ajustes.get('bloques_max_mes');
    const titulo = `Se sumó un bloque de +${b.conversaciones} conversaciones`;
    const mensaje = `Pasaste el cupo de conversaciones del mes: el bot sigue atendiendo y se sumó el bloque ${b.numero} de ${maxB} (+${b.conversaciones} conversaciones por ${plata(b.precio)}, se cobra en el próximo abono).`;
    const a = await avisos.crear({
      tenantId: tenant.id, tipo: 'conversaciones_bloque', nivel: 'alerta', clave: `conv_bloque:${tenant.id}:${mes}:${b.numero}`,
      titulo: `${tenant.nombre} (${tenant.slug}): bloque ${b.numero} de conversaciones en ${mes} (+${b.conversaciones}, ${plata(b.precio)})`,
      detalle: { mes, bloque: b },
    });
    if (a.nuevo) {
      await avisos.avisarDuenos(tenant, { tipo: 'conversaciones', titulo, mensaje });
      auditarSistema('bloque_conversaciones', tenant.id, { mes, ...b }).catch(() => {});
    }
    return;
  }
  if (!r.permitido && r.motivo === 'tope_conversaciones') {
    const a = await avisos.crear({
      tenantId: tenant.id, tipo: 'conversaciones_tope', nivel: 'critico', clave: `conv_tope:${tenant.id}:${mes}`,
      titulo: `${tenant.nombre} (${tenant.slug}) llegó al tope de seguridad de conversaciones en ${mes} (${r.usadas}, ${r.bloques_auto} bloques): el bot deriva las conversaciones nuevas a una persona`,
      detalle: { mes, usadas: r.usadas, bloques: r.bloques_auto },
    });
    if (a.nuevo) {
      await avisos.avisarDuenos(tenant, {
        tipo: 'conversaciones',
        titulo: 'Tope de conversaciones del mes',
        mensaje: 'Llegaste al máximo de bloques de conversaciones del mes. El bot sigue con las charlas que ya tenía, y las conversaciones nuevas las deriva a una persona del equipo. Escribinos si necesitás más.',
      });
      auditarSistema('tope_conversaciones', tenant.id, { mes, usadas: r.usadas }).catch(() => {});
    }
    return;
  }
  if (!r.nueva || !cupo) return;
  for (const umbral of [80, 100]) {
    if (r.usadas !== Math.ceil((cupo * umbral) / 100)) continue;
    const a = await avisos.crear({
      tenantId: tenant.id, tipo: `conversaciones_${umbral}`, nivel: umbral === 100 ? 'alerta' : 'info', clave: `conv_${umbral}:${tenant.id}:${mes}:${cupo}`,
      titulo: `${tenant.nombre} (${tenant.slug}) usó el ${umbral} % de las conversaciones del plan en ${mes}: ${r.usadas} de ${cupo}`,
      detalle: { mes, usadas: r.usadas, cupo },
    });
    if (!a.nuevo) continue;
    const [tam, precio] = await Promise.all([ajustes.get('bloque_conversaciones'), require('./cobranzas/precios').precioBloque(tenant.id)]);
    await avisos.avisarDuenos(tenant, {
      tipo: 'conversaciones',
      titulo: umbral === 100 ? 'Conversaciones del plan completas' : 'Conversaciones al 80 %',
      mensaje: umbral === 100
        ? `Llegaste a las ${cupo} conversaciones del plan este mes. El bot no se corta: si entran más, se suma solo un bloque de +${tam} por ${plata(precio)}.`
        : `Ya usaste el 80 % de las conversaciones del plan (${r.usadas} de ${cupo}). Si pasás el cupo, el bot sigue y se suma un bloque de +${tam} por ${plata(precio)}.`,
    });
  }
}

/** Bloques automáticos todavía sin cobrar de meses anteriores a `mes` (van al próximo abono). */
async function bloquesSinCobrar(conn, tenantId, mes) {
  const [rows] = await conn.execute(
    "SELECT id, mes, conversaciones, precio FROM bloques_conversaciones WHERE tenant_id = ? AND origen = 'auto' AND cobro_id IS NULL AND mes < ? ORDER BY mes, id",
    [tenantId, mes]);
  return rows.map((b) => ({ ...b, precio: Number(b.precio) }));
}

/** Compra adelantada de bloques (se suman a la capacidad del mes al pagarse). */
async function sumarAdelantados(conn, { tenantId, mes, cantidad, cobroId }) {
  // conn es la transacción de quien llama: todo por esa conexión (no pedirle otra al pool)
  const tam = await ajustes.get('bloque_conversaciones', conn);
  const precio = await require('./cobranzas/precios').precioBloque(tenantId, conn);
  for (let i = 0; i < cantidad; i++) {
    await conn.execute(
      "INSERT INTO bloques_conversaciones (tenant_id, mes, conversaciones, precio, origen, cobro_id) VALUES (?, ?, ?, ?, 'adelantado', ?)",
      [tenantId, mes, tam, precio, cobroId]);
  }
}

module.exports = { contactoDe, cupoPlan, estado, atender, bloquesSinCobrar, sumarAdelantados, mesAR };
