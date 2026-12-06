/**
 * Dar de baja un usuario sin dejar leads ni gente colgando:
 *   - users.active = 0 (no entra más, el socket se corta, sale del reparto)
 *   - sus leads abiertos (etapas de tipo "abierta") se reparten entre los
 *     vendedores disponibles con el reparto automático (services/asignacion.js);
 *     los cerrados (ganados/perdidos) quedan a su nombre para los reportes
 *   - los que le reportaban pasan a reportarle a su jefe
 *   - queda en el historial de cada lead y se avisa a quienes reciben
 */
const pool = require('../db');
const dist = require('./distribucion.service');
const asignacion = require('./asignacion');
const acceso = require('./acceso');
const { crmTenant } = require('../tenancy/settings');

function etapasAbiertas() {
  return crmTenant().etapas.filter((e) => e.tipo === 'abierta').map((e) => e.key);
}

/** Lo que pasaría si se da de baja (para el cartel de confirmación). */
async function previsualizar(userId) {
  const abiertas = etapasAbiertas();
  const [[{ leads }]] = abiertas.length
    ? await pool.query(
      `SELECT COUNT(*) AS leads FROM leads WHERE assigned_to = ? AND estado IN (${abiertas.map(() => '?').join(',')})`,
      [userId, ...abiertas])
    : [[{ leads: 0 }]];
  const [[{ subordinados }]] = await pool.query('SELECT COUNT(*) AS subordinados FROM users WHERE reportsTo = ? AND active = 1', [userId]);
  const [[{ cerrados }]] = await pool.query('SELECT COUNT(*) AS cerrados FROM leads WHERE assigned_to = ?', [userId]);
  return { leads_abiertos: Number(leads), leads_cerrados: Number(cerrados) - Number(leads), subordinados: Number(subordinados) };
}

/**
 * @param {object} usuario fila de users (id, name, reportsTo, role)
 * @param {{ id: number, name: string }} quien el que da la baja
 */
async function darDeBaja(usuario, quien) {
  const id = Number(usuario.id);
  await pool.query('UPDATE users SET active = 0 WHERE id = ?', [id]);
  try { await dist.invalidarPorUsuario(id); } catch (e) { console.error('[bajas] distribución:', e.message); }

  // Su equipo pasa a su jefe
  const [subs] = await pool.query('SELECT id FROM users WHERE reportsTo = ?', [id]);
  if (subs.length) {
    await pool.query('UPDATE users SET reportsTo = ? WHERE reportsTo = ?', [usuario.reportsTo || null, id]);
    if (usuario.reportsTo) {
      try { await dist.sincronizarEquipo(usuario.reportsTo); } catch (e) { console.error('[bajas] equipo del jefe:', e.message); }
    }
  }

  // Sus leads abiertos, uno por uno con el reparto automático
  const abiertas = etapasAbiertas();
  const [leads] = abiertas.length
    ? await pool.query(
      `SELECT * FROM leads WHERE assigned_to = ? AND estado IN (${abiertas.map(() => '?').join(',')}) ORDER BY created_at`,
      [id, ...abiertas])
    : [[]];
  const porUsuario = {};
  let sinDestino = 0;
  for (const lead of leads) {
    const { userId } = await asignacion.elegirConRespaldo({ fuente: 'baja', leadId: lead.id });
    if (!userId || Number(userId) === id) { sinDestino++; continue; }
    await pool.query('UPDATE leads SET assigned_to = ?, assigned_at = NOW() WHERE id = ?', [userId, lead.id]);
    await pool.execute(
      'INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [lead.id, 'reasignacion', 'Vendedor', usuario.name, `#${userId} (baja de ${usuario.name})`, quien?.id || null, quien?.name || 'Sistema'],
    ).catch((e) => console.error('[bajas] historial:', e.message));
    porUsuario[userId] = (porUsuario[userId] || 0) + 1;
    const nuevo = { ...lead, assigned_to: userId, vendedor: userId };
    acceso.emitLead('lead:updated', nuevo, { antes: lead });
  }
  // Un aviso por persona que recibió leads (no uno por lead)
  for (const [userId, n] of Object.entries(porUsuario)) {
    await pool.execute(
      "INSERT INTO alertas (user_id, type, message, timestamp) VALUES (?, 'lead_assigned', ?, NOW())",
      [userId, `Te pasaron ${n} lead${n === 1 ? '' : 's'} de ${usuario.name}, que fue dado de baja.`],
    ).catch(() => {});
    acceso.emitNotificacion({
      id: `baja-${id}-${userId}-${Date.now()}`, type: 'lead_assigned', title: 'Leads reasignados',
      message: `Te pasaron ${n} lead${n === 1 ? '' : 's'} de ${usuario.name}.`, timestamp: new Date().toISOString(),
      read: false, severity: 'info', targetUserId: Number(userId),
    });
  }
  return { reasignados: leads.length - sinDestino, sin_destino: sinDestino, por_usuario: porUsuario, subordinados_movidos: subs.length };
}

module.exports = { previsualizar, darDeBaja, etapasAbiertas };
