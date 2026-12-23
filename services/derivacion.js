/**
 * Derivar un lead a una persona del equipo (bot de WhatsApp → humano).
 *
 * Se usa cuando la IA no puede responder (cupo agotado, IA apagada, tope
 * global) o cuando el bot decide pasar el cliente a una persona. Nunca deja
 * al cliente sin respuesta: devuelve el mensaje fijo que el bot tiene que
 * mandar (ajustes.ia_mensaje_derivacion).
 *
 * Qué hace, dentro del tenant del contexto:
 *   1. busca el lead por teléfono (últimos 10 dígitos); si no existe, lo crea
 *      con la fuente de WhatsApp del rubro;
 *   2. si no tiene vendedor activo asignado, lo asigna (round-robin de los
 *      webhooks; sin vendedores, al dueño);
 *   3. lo marca para atender (leads.atender_humano = 1, motivo y hora);
 *   4. deja una nota interna con el contexto de la charla (firmada por el
 *      usuario de sistema "Agente IA");
 *   5. avisa al asignado (campana + tiempo real).
 */
const pool = require('../db');
const ajustes = require('./ajustes');
const acceso = require('../services/acceso');
const { crmTenant, resolverMarca } = require('../tenancy/settings');
const { fuenteEntrada } = require('../rubros');
const { ensureSchema } = require('../agent/schema');

const digitos = (t) => String(t || '').replace(/\D/g, '');

const MOTIVOS = {
  cupo: 'Se agotaron las respuestas de IA del mes',
  apagada: 'La IA está apagada para esta cuenta',
  tope_global: 'La IA está en pausa (tope de la plataforma)',
  tope_usd: 'Se alcanzó el tope de consumo de IA',
  pedido_bot: 'El bot pidió que lo atienda una persona',
  pedido_cliente: 'El cliente pidió hablar con una persona',
  mora: 'El bot está sin IA por un pago vencido',
  tope_conversaciones: 'Se llegó al tope de conversaciones del mes',
  pidio_persona: 'El cliente pidió hablar con una persona',
  listo_para_comprar: 'El cliente está listo para comprar',
  no_sabe: 'El bot no tenía esa información',
};

async function asignar(lead) {
  if (lead?.assigned_to) {
    const [[u]] = await pool.execute('SELECT id FROM users WHERE id = ? AND active = 1', [lead.assigned_to]);
    if (u || require('./vendido').esVendido(lead)) return { id: lead.assigned_to, nuevo: false }; // un vendido no se reasigna solo
  }
  const { asignarVendedor } = require('../routes/webhooks');
  let id = await asignarVendedor(lead?.id || null, 'derivacion');
  if (!id) {
    const [[jefe]] = await pool.execute(
      `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE u.active = 1 AND (u.role_id = 1 OR r.alcance IN ('todos','equipo'))
        ORDER BY ${require('./roles').SQL_ORDEN_RESPONSABLE('u')} LIMIT 1`);
    id = jefe?.id || null;
  }
  return { id, nuevo: true };
}

/**
 * @param {{ telefono: string, nombre?: string, motivo?: string, contexto?: string, ultimo_mensaje?: string }} d
 * @returns {Promise<{ lead: object, creado: boolean, asignado_a: number|null, mensaje: string }>}
 */
async function derivarAHumano(d) {
  const tel = digitos(d.telefono);
  if (tel.length < 6) {
    const e = new Error('Mandá el teléfono del cliente');
    e.status = 400;
    throw e;
  }
  const motivoKey = MOTIVOS[d.motivo] ? d.motivo : 'pedido_bot';
  const motivoTxt = MOTIVOS[motivoKey];
  const crm = crmTenant();

  const [[existente]] = await pool.execute(
    `SELECT * FROM leads WHERE RIGHT(REGEXP_REPLACE(COALESCE(telefono, ''), '[^0-9]', ''), 10) = ? ORDER BY id DESC LIMIT 1`,
    [tel.slice(-10)]);

  let lead = existente;
  let creado = false;
  const { id: asignado, nuevo: asignadoNuevo } = await asignar(lead);

  if (!lead) {
    const nombre = String(d.nombre || '').trim().slice(0, 120) || `WhatsApp ${tel.slice(-10)}`;
    const [r] = await pool.execute(
      `INSERT INTO leads (nombre, telefono, modelo, marca, formaPago, estado, fuente, notas, assigned_to, created_at, assigned_at,
                          atender_humano, atender_motivo, atender_desde, es_prueba)
       VALUES (?, ?, 'Consultar', ?, ?, 'nuevo', ?, '', ?, NOW(), ${asignado ? 'NOW()' : 'NULL'}, 1, ?, NOW(), ?)`,
      [nombre, tel, resolverMarca(undefined), crm.rubro === 'concesionaria' ? 'Consultar' : null, fuenteEntrada(crm, 'bot'), asignado, motivoTxt,
        require('./prueba').flag(tel)]);
    creado = true;
    [[lead]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [r.insertId]);
  } else {
    await pool.execute(
      `UPDATE leads SET atender_humano = 1, atender_motivo = ?, atender_desde = NOW()
         ${asignadoNuevo && asignado ? ', assigned_to = ?, assigned_at = NOW()' : ''} WHERE id = ?`,
      asignadoNuevo && asignado ? [motivoTxt, asignado, lead.id] : [motivoTxt, lead.id]);
    [[lead]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [lead.id]);
  }

  // Nota con el contexto de la charla
  const partes = [`🙋 Derivado a una persona: ${motivoTxt}.`];
  if (d.ultimo_mensaje) partes.push(`Último mensaje del cliente: "${String(d.ultimo_mensaje).trim().slice(0, 1000)}"`);
  if (d.contexto) partes.push(`Contexto de la charla:\n${String(d.contexto).trim().slice(0, 4000)}`);
  const agente = await ensureSchema(pool);
  await pool.execute('INSERT INTO notas_internas (lead_id, texto, usuario, user_id) VALUES (?, ?, ?, ?)',
    [lead.id, partes.join('\n'), agente.name, agente.id]);

  acceso.emitLead(creado ? 'lead:created' : 'lead:updated', lead);
  if (lead.assigned_to) {
    const mensaje = `${lead.nombre} necesita que lo atienda una persona (${motivoTxt.toLowerCase()}).`;
    const [a] = await pool.execute("INSERT INTO alertas (user_id, type, message, lead_id) VALUES (?, 'atender_humano', ?, ?)",
      [lead.assigned_to, mensaje, lead.id]);
    acceso.emitNotificacion({
      id: `alerta-${a.insertId}`,
      type: 'atender_humano',
      title: 'Lead para atender',
      message: mensaje,
      timestamp: new Date().toISOString(),
      read: false,
      severity: 'warning',
      leadId: lead.id,
      targetUserId: lead.assigned_to,
    });
  }

  return { lead, creado, asignado_a: lead.assigned_to || null, mensaje: await ajustes.get('ia_mensaje_derivacion') };
}

module.exports = { derivarAHumano, MOTIVOS };
