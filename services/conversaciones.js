/**
 * Conversaciones del bot: control de consumo (sin precios).
 *
 * Una conversación = cada contacto distinto que el bot atiende en el mes
 * calendario (hora de Argentina), sin importar cuántos mensajes intercambien.
 * Se cuenta la primera vez que el bot va a responder con IA a ese contacto en
 * el mes (GET /webhooks/uso-ia?telefono=...).
 *
 * Límite: config.conversaciones_mes del tenant (lo pone el superadmin en la
 * pestaña IA de la cuenta). Sin límite cargado, el bot atiende a todos.
 * Al llegar al límite, las conversaciones NUEVAS se derivan a una persona (las
 * que ya estaban siguen) y se avisa al superadmin y a los dueños. Avisos al 80 %
 * y al 100 %.
 */
const crypto = require('crypto');
const { getControlPool } = require('../tenancy/control');
const { nowInTz } = require('../tenancy/time');
const avisos = require('./avisos');
const { auditarSistema } = require('../superadmin/audit');

const TZ = 'America/Argentina/Buenos_Aires';
const mesAR = (d = new Date()) => nowInTz(TZ, d).monthKey;

/** Identificador del contacto: hash de tenant + últimos 10 dígitos (no se guarda el número). */
function contactoDe(tenantId, telefono) {
  const d = String(telefono || '').replace(/\D/g, '').slice(-10);
  if (d.length < 6) return null;
  return crypto.createHash('sha256').update(`${tenantId}:${d}`).digest('hex');
}

/** Límite de conversaciones del mes de la cuenta (null = sin límite). */
async function cupoPlan(tenant) {
  const propio = tenant?.config?.conversaciones_mes;
  if (propio !== undefined && propio !== null && propio !== '' && Number.isInteger(Number(propio))) return Number(propio);
  return null;
}

async function usadasMes(conn, tenantId, mes) {
  const [[c]] = await conn.execute('SELECT COUNT(*) AS n FROM conversaciones_mes WHERE tenant_id = ? AND mes = ?', [tenantId, mes]);
  return Number(c.n);
}

/** Estado del mes para mostrar (dueño y panel). */
async function estado(tenant, mes = mesAR()) {
  const [cupo, usadas] = await Promise.all([cupoPlan(tenant), usadasMes(getControlPool(), tenant.id, mes)]);
  return {
    mes,
    cupo_plan: cupo,
    usadas,
    capacidad: cupo,
    restantes: cupo === null ? null : Math.max(0, cupo - usadas),
    porcentaje_plan: cupo ? Math.round((usadas / cupo) * 100) : null,
    tope_alcanzado: cupo !== null && usadas >= cupo,
  };
}

/**
 * El bot va a atender a `telefono`: lo cuenta si es nuevo en el mes y decide.
 * Devuelve { permitido, nueva, motivo? }.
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
    const usadas = await usadasMes(conn, tenant.id, mes);
    if (cupo !== null && usadas >= cupo) {
      r = { permitido: false, nueva: true, motivo: 'tope_conversaciones', mes, usadas, capacidad: cupo };
    } else {
      await conn.execute('INSERT IGNORE INTO conversaciones_mes (tenant_id, mes, contacto) VALUES (?, ?, ?)', [tenant.id, mes, contacto]);
      r = { permitido: true, nueva: true, mes, usadas: usadas + 1 };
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
  if (!r.permitido && r.motivo === 'tope_conversaciones') {
    const a = await avisos.crear({
      tenantId: tenant.id, tipo: 'conversaciones_tope', nivel: 'critico', clave: `conv_tope:${tenant.id}:${mes}`,
      titulo: `${tenant.nombre} (${tenant.slug}) llegó al límite de conversaciones de ${mes} (${r.usadas}): el bot deriva las conversaciones nuevas a una persona`,
      detalle: { mes, usadas: r.usadas, cupo },
    });
    if (a.nuevo) {
      await avisos.avisarDuenos(tenant, {
        tipo: 'conversaciones',
        titulo: 'Límite de conversaciones del mes',
        mensaje: 'El bot llegó al límite de conversaciones del mes. Sigue con las charlas que ya tenía, y las conversaciones nuevas quedan para una persona del equipo.',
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
      titulo: `${tenant.nombre} (${tenant.slug}) usó el ${umbral} % de las conversaciones del mes: ${r.usadas} de ${cupo}`,
      detalle: { mes, usadas: r.usadas, cupo },
    });
    if (!a.nuevo) continue;
    await avisos.avisarDuenos(tenant, {
      tipo: 'conversaciones',
      titulo: umbral === 100 ? 'Conversaciones del mes completas' : 'Conversaciones al 80 %',
      mensaje: umbral === 100
        ? `El bot llegó a las ${cupo} conversaciones del mes. Las conversaciones nuevas quedan para una persona del equipo.`
        : `El bot ya atendió el 80 % de las conversaciones del mes (${r.usadas} de ${cupo}).`,
    });
  }
}

module.exports = { contactoDe, cupoPlan, estado, atender, mesAR };
