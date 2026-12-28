/**
 * Quien vuelve a escribir (o a dejar sus datos) sigue con su mismo vendedor.
 *
 * Se prende por cuenta con config.vuelve_dias (30 en los CRMs de Alluma). Sin eso, todo sigue como antes.
 *   - Cuenta desde el último contacto: alta del lead, mensaje o cambio hecho por una persona.
 *   - Si el vendedor está inactivo, el lead pasa por reparto a otro de su equipo (y si no hay nadie, al de más arriba).
 *   - Un vendido no se reasigna nunca: si su vendedor está inactivo, el aviso le llega al jefe.
 *   - El vendedor recibe un aviso; no más de uno cada 30 minutos por lead.
 */
const pool = require('../db');
const acceso = require('./acceso');
const asignacion = require('./asignacion');
const prueba = require('./prueba');
const { esVendido } = require('./vendido');
const { tenantConfig } = require('../tenancy/settings');
const { currentTenant } = require('../tenancy/context');

const dias = () => Math.max(0, parseInt(tenantConfig('vuelve_dias'), 10) || 0);
const diez = (t) => String(t || '').replace(/\D/g, '').slice(-10);

/** De a uno por teléfono: dos mensajes seguidos no pueden crear dos leads. */
const filas = new Map();
function enFila(telefono, fn) {
  const k = `${currentTenant()?.slug}:${diez(telefono)}`;
  const p = (filas.get(k) || Promise.resolve()).catch(() => {}).then(fn);
  filas.set(k, p);
  const fin = () => { if (filas.get(k) === p) filas.delete(k); };
  p.then(fin, fin);
  return p;
}

/** Último lead de ese teléfono y si el contacto sigue vigente. */
async function previo(telefono) {
  const k = diez(telefono);
  if (k.length < 8) return null;
  const n = dias();
  // El mensaje que acaba de llegar ya está guardado: no cuenta como contacto anterior
  const [[lead]] = await pool.query(
    `SELECT l.*, (l.created_at >= NOW() - INTERVAL ? DAY
        OR EXISTS (SELECT 1 FROM wa_messages m WHERE m.lead_id = l.id AND m.created_at BETWEEN NOW() - INTERVAL ? DAY AND NOW() - INTERVAL 10 MINUTE)
        OR EXISTS (SELECT 1 FROM lead_history h WHERE h.lead_id = l.id AND h.user_id IS NOT NULL AND h.created_at >= NOW() - INTERVAL ? DAY)) AS vigente
       FROM leads l WHERE RIGHT(REGEXP_REPLACE(COALESCE(l.telefono, ''), '[^0-9]', ''), 10) = ? ORDER BY l.created_at DESC, l.id DESC LIMIT 1`, [n, n, n, k]);
  if (!lead) return null;
  const vigente = !!Number(lead.vigente);
  delete lead.vigente;
  return { lead, vigente };
}

/** Otro vendedor del mismo equipo; si no hay, se sube de a un jefe. */
async function otroDelEquipo(userId, marca) {
  const { enEquipo } = require('./entradas');
  let u = Number(userId) || null;
  for (let i = 0; u && i < 8; i += 1) {
    const [[f]] = await pool.query('SELECT reportsTo FROM users WHERE id = ?', [u]);
    u = Number(f?.reportsTo) || null;
    if (!u) break;
    const r = await enEquipo(u, marca, { fuente: 'vuelve' });
    if (r.userId && r.userId !== Number(userId)) return r.userId;
  }
  return (await asignacion.elegirConRespaldo({ fuente: 'vuelve', marca })).userId;
}

async function jefeActivo(userId) {
  let u = Number(userId) || null;
  for (let i = 0; u && i < 8; i += 1) {
    const [[f]] = await pool.query('SELECT j.id, j.active FROM users u JOIN users j ON j.id = u.reportsTo WHERE u.id = ?', [u]);
    if (!f) break;
    if (f.active) return Number(f.id);
    u = Number(f.id);
  }
  return null;
}

async function avisar(lead, userId, { mensaje, pausa, atiende, reasignado }) {
  if (!userId || prueba.esLeadPrueba(lead)) return false;
  if (!reasignado) {
    const [ya] = await pool.query('SELECT 1 FROM alertas WHERE lead_id = ? AND user_id = ? AND timestamp >= NOW() - INTERVAL 30 MINUTE LIMIT 1', [lead.id, userId]);
    if (ya.length) return false;
    if (atiende) { // lo está atendiendo el bot: solo se avisa cuando vuelve después de un rato largo
      const [r] = await pool.query("SELECT 1 FROM wa_messages WHERE lead_id = ? AND direction = 'in' AND created_at BETWEEN NOW() - INTERVAL 12 HOUR AND NOW() - INTERVAL 1 MINUTE LIMIT 1", [lead.id]);
      if (r.length) return false;
    }
  }
  const texto = `Volvió a escribir: ${lead.nombre || 'cliente'}${lead.modelo && !/^consult/i.test(lead.modelo) ? ` - ${lead.modelo}` : ''}${mensaje ? `: "${String(mensaje).slice(0, 120)}"` : ''}${pausa ? '. El bot no contesta: respondele desde la ficha' : ''}`.slice(0, 500);
  await pool.execute("INSERT INTO alertas (user_id, type, message, lead_id, timestamp) VALUES (?, 'lead_assigned', ?, ?, NOW())", [userId, texto, lead.id]);
  acceso.emitNotificacion({
    id: `vuelve-${lead.id}-${Date.now()}`, type: 'lead_assigned', title: '🔔 Volvió a escribir', message: texto,
    timestamp: new Date().toISOString(), read: false, severity: 'info', leadId: lead.id, targetUserId: userId, sound: true,
  });
  return true;
}

/**
 * Llegó algo de ese teléfono. Devuelve:
 *   { mismo: true, lead }        sigue en su lead: no hay que crear otro
 *   { mismo: false, viejo }      hay que cargarlo (viejo = lead anterior ya vencido, o null si es la primera vez)
 * d = { telefono, mensaje?, nota?, noLeido?, atiende?, pausa? }
 */
async function volvio(d) {
  const p = await previo(d.telefono);
  if (!p) return { mismo: false, viejo: null };
  let { lead } = p;
  const vendido = esVendido(lead);
  if (!vendido && !p.vigente) return { mismo: false, viejo: lead.id };

  let para = lead.assigned_to;
  let reasignado = false;
  const [[u]] = para ? await pool.query('SELECT name, active FROM users WHERE id = ?', [para]) : [[]];
  if (!u?.active) {
    if (vendido) para = await jefeActivo(para);
    else {
      const nuevo = await otroDelEquipo(para, lead.marca);
      if (nuevo) {
        const [r] = await pool.query('UPDATE leads SET assigned_to = ?, assigned_at = NOW() WHERE id = ? AND assigned_to <=> ?', [nuevo, lead.id, para]);
        if (r.affectedRows) {
          const [[n]] = await pool.query('SELECT name FROM users WHERE id = ?', [nuevo]);
          await pool.query("INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name) VALUES (?, 'update', 'assigned_to', ?, ?, NULL, 'Volvió a escribir (vendedor inactivo)')", [lead.id, u?.name || null, n?.name || null]);
          reasignado = true; para = nuevo;
        }
      }
    }
  }
  if (d.noLeido) await pool.query('UPDATE leads SET wa_unread = wa_unread + 1 WHERE id = ?', [lead.id]);
  if (d.nota && !vendido) {
    await pool.query("UPDATE leads SET notas = RIGHT(CONCAT_WS('\n', NULLIF(notas, ''), ?), 8000) WHERE id = ?",
      [`[${new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}] Volvió a consultar: ${d.nota}`.slice(0, 2000), lead.id]);
  }
  const antes = lead;
  [[lead]] = await pool.query('SELECT * FROM leads WHERE id = ?', [lead.id]);
  acceso.emitLead('lead:updated', lead, { antes });
  await avisar(lead, para, { ...d, reasignado }).catch((e) => console.error('[vuelve] aviso:', e.message));
  return { mismo: true, lead, reasignado, vendido };
}

module.exports = { dias, volvio, enFila };
