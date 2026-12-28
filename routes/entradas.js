/**
 * ============================================
 * ENTRADAS DE LEADS (services/entradas.js)
 * ============================================
 * Recepción (sin sesión, con la clave de la entrada):
 *   POST /api/t/<cuenta>/webhooks/<entrada>     también /api/t/<cuenta>/entradas/<entrada>
 *        headers: x-api-key | x-sheet-key | x-zapier-key | x-bot-key (o ?key=)
 *        body: { nombre*, telefono*, modelo, marca, formaPago, notas, email, localidad, ... ,
 *                assigned_to / equipoId (si la entrada lo permite), prueba }
 *        -> { ok, leadId, assignedTo, duplicado? }
 *   POST /api/t/<cuenta>/webhooks/<entrada>/actualizar   { leadId*, nombre, modelo, marca, notas }
 *        (lo que en GoldPlan era bot-lead-update)
 *
 * Administración (configuracion.ver / configuracion.editar):
 *   GET    /api/entradas                  lista + URL de cada una (sin claves)
 *   POST   /api/entradas                  crea; devuelve la clave UNA sola vez
 *   PUT    /api/entradas/:id              edita
 *   POST   /api/entradas/:id/clave        clave nueva (la vieja deja de andar); devuelve la clave una vez
 *   DELETE /api/entradas/:id              si nunca recibió nada, se borra; si recibió, se desactiva
 *   GET    /api/entradas/:id/log          últimos 100 envíos
 */
const express = require('express');
const pool = require('../db');
const svc = require('../services/entradas');
const acceso = require('../services/acceso');
const { esVendido } = require('../services/vendido');
const asignacion = require('../services/asignacion');
const prueba = require('../services/prueba');
const vuelve = require('../services/vuelve');
const { crmTenant } = require('../tenancy/settings');
const { currentTenant } = require('../tenancy/context');
const { authenticateToken, requirePermiso } = require('../middleware/auth');
const { auditarUsuario } = require('../superadmin/audit');

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,58}$/;
const limpiarTel = (t) => String(t || '').replace(/[^\d+]/g, '').slice(0, 30);
const txt = (v, max) => (v === undefined || v === null || typeof v === 'object' ? '' : String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max));

// Rate limit en memoria por entrada+IP (1 réplica)
const hits = new Map();
setInterval(() => { const t = Date.now(); for (const [k, h] of hits) if (t - h.desde > 60_000) hits.delete(k); }, 60_000).unref();
function excedido(key, max) {
  const t = Date.now();
  let h = hits.get(key);
  if (!h || t - h.desde > 60_000) { h = { n: 0, desde: t }; hits.set(key, h); }
  h.n += 1;
  return h.n > max;
}

async function buscar(slug) {
  if (!SLUG_RE.test(slug)) return null;
  const [[e]] = await pool.query('SELECT * FROM entradas_leads WHERE slug = ? LIMIT 1', [slug]).catch((err) => {
    if (err.code === 'ER_NO_SUCH_TABLE') return [[null]];
    throw err;
  });
  return e || null;
}

// ---------- Recepción ----------
const intake = express.Router();

async function autenticar(req, res) {
  const e = await buscar(String(req.params.entrada || '').toLowerCase());
  if (!e || !e.activo) { res.status(404).json({ ok: false, error: 'Entrada inexistente o desactivada' }); return null; }
  if (excedido(`${currentTenant()?.slug}:${e.id}:${req.ip}`, e.clave_hash ? 300 : 20)) {
    res.set('Retry-After', '60').status(429).json({ ok: false, error: 'Demasiados envíos, probá en un minuto' });
    return null;
  }
  if (!svc.claveValida(e, svc.claveDelPedido(req))) {
    await svc.log(e.id, null, 'error', 'clave inválida', req.ip);
    res.status(401).json({ ok: false, error: 'API key inválida' });
    return null;
  }
  return e;
}

/** Campos extra que se suman a las notas (como hacían los webhooks de GoldPlan/Pergamino). */
const EXTRAS = ['email', 'correo', 'telefono2', 'localidad', 'provincia', 'campana', 'mensaje', 'tipo_entrega', 'tipo_anticipo', 'horario', 'captura_url', 'chat_url', 'destino', 'observaciones'];
const ETIQUETA = { email: 'Mail', correo: 'Mail', telefono2: 'Teléfono 2', localidad: 'Localidad', provincia: 'Provincia', campana: 'Campaña', mensaje: 'Mensaje', tipo_entrega: 'Entrega', tipo_anticipo: 'Anticipo', horario: 'Horario', captura_url: 'Captura', chat_url: 'Chat', destino: 'Destino', observaciones: 'Observaciones' };

intake.post('/:entrada([a-z0-9][a-z0-9-]{1,58})', (req, res) => {
  const b = req.body || {};
  return vuelve.dias() ? vuelve.enFila(b.telefono ?? b.phone, () => recibir(req, res)) : recibir(req, res);
});

async function recibir(req, res) {
  try {
    const e = await autenticar(req, res);
    if (!e) return;
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const nombre = txt(b.nombre ?? b.name, 120);
    const telefono = limpiarTel(b.telefono ?? b.phone);
    if (!nombre || !telefono) {
      await svc.log(e.id, null, 'error', 'faltan nombre o teléfono', req.ip);
      return res.status(400).json({ ok: false, error: 'Nombre y telefono son requeridos' });
    }

    if (vuelve.dias()) {
      // Volvió dentro del plazo: sigue con su vendedor (si está inactivo, otro de su equipo) y no se carga dos veces
      const nota = [txt(b.modelo, 100), txt(b.notas, 500), `(${(e.permite_asignado && txt(b.fuente, 60)) || e.nombre})`].filter(Boolean).join(' | ');
      const v = await vuelve.volvio({ telefono, nota });
      if (v.mismo) {
        await svc.log(e.id, v.lead.id, 'duplicado', `volvió antes de ${vuelve.dias()} días${v.reasignado ? ' (vendedor inactivo: pasó a otro del equipo)' : ''}`, req.ip);
        return res.json({ ok: true, duplicado: true, leadId: v.lead.id, assignedTo: v.lead.assigned_to });
      }
    } else if (Number(e.dedupe_dias) > 0) {
      const clave = telefono.replace(/\D/g, '').slice(-10);
      const [dup] = await pool.query(
        `SELECT id, assigned_to FROM leads WHERE telefono LIKE ? AND created_at >= NOW() - INTERVAL ? DAY ORDER BY id DESC LIMIT 1`,
        [`%${clave}`, Number(e.dedupe_dias)]);
      if (dup.length) {
        await svc.log(e.id, dup[0].id, 'duplicado', `teléfono ya cargado en los últimos ${e.dedupe_dias} días`, req.ip);
        return res.json({ ok: true, duplicado: true, leadId: dup[0].id, assignedTo: dup[0].assigned_to });
      }
    }

    const marca = svc.marcaDelLead(e, b);
    // Bots y ruleta (entradas que aceptan vendedor/equipo) pueden mandar también la fuente
    const fuente = (e.permite_asignado && txt(b.fuente, 60)) || e.fuente;
    const destino = await svc.elegirDestino(e, b, marca);
    if (!destino.userId) {
      await svc.log(e.id, null, 'error', 'sin usuarios para recibir', req.ip);
      return res.status(503).json({ ok: false, error: 'La cuenta no tiene usuarios activos para recibir el lead' });
    }

    let extrasNombres = EXTRAS;
    try { const n = typeof e.notas_extra === 'string' ? JSON.parse(e.notas_extra) : e.notas_extra; if (Array.isArray(n) && n.length) extrasNombres = n; } catch { /* default */ }
    const extras = extrasNombres.map((k) => (txt(b[k], 500) ? `${ETIQUETA[k] || k}: ${txt(b[k], 500)}` : null)).filter(Boolean);
    const notas = [txt(b.notas, 2000), ...extras].filter(Boolean).join('\n');
    const crm = crmTenant();
    const formaPago = txt(b.formaPago, 60) || e.forma_pago || (crm.rubro === 'concesionaria' ? 'Consultar' : null);

    const [r] = await pool.execute(
      `INSERT INTO leads (nombre, telefono, modelo, marca, formaPago, estado, fuente, notas, assigned_to, campana, observaciones, created_at, assigned_at, es_prueba)
       VALUES (?, ?, ?, ?, ?, 'nuevo', ?, ?, ?, ?, ?, NOW(), NOW(), ?)`,
      [nombre, telefono, txt(b.modelo, 100) || 'Consultar', marca || null, formaPago, fuente, notas, destino.userId,
        txt(b.campana, 100) || null, txt(b.observaciones, 2000) || null, prueba.flag(telefono)]);
    const [[lead]] = await pool.query('SELECT * FROM leads WHERE id = ?', [r.insertId]);
    await svc.log(e.id, r.insertId, 'creado', destino.motivo, req.ip, destino.miembroId || null);
    console.log(`[entrada:${e.slug}] Lead #${r.insertId} -> ${destino.userId} (${destino.motivo})`);
    if (lead) {
      acceso.emitLead('lead:created', lead);
      await asignacion.notificarAsignado(lead, e.nombre);
    }
    res.json({ ok: true, leadId: r.insertId, assignedTo: destino.userId, fuente, marca });
  } catch (err) {
    console.error('[entradas] recepción:', err);
    res.status(500).json({ ok: false, error: 'Error al procesar lead' });
  }
}

/** Escribió alguien: suma no leído y avisa a su vendedor. nuevo = no hay lead vigente, el bot lo tiene que cargar. */
async function avisoMensaje(b, telefono) {
  const v = await vuelve.enFila(telefono, () => vuelve.volvio({ telefono, mensaje: txt(b.message ?? b.mensaje, 300), noLeido: true, atiende: b.atiende === true, pausa: b.pausa === true }));
  return v.mismo ? { ok: true, leadId: v.lead.id, assignedTo: v.lead.assigned_to } : { ok: true, nuevo: true, viejo: v.viejo };
}

// Aviso de mensaje nuevo del bot (lo que en Pergamino era /api/wa-notification): suma no leídos al lead.
// El chat de la ficha lee los mensajes de la base, así que esto solo marca el lead.
intake.post('/:entrada([a-z0-9][a-z0-9-]{1,58})/notificacion', async (req, res) => {
  try {
    const e = await autenticar(req, res);
    if (!e) return;
    const b = req.body || {};
    const telefono = b.telefono ?? b.phone;
    if (vuelve.dias() && telefono) return res.json(await avisoMensaje(b, telefono));
    const leadId = parseInt(b.leadId ?? b.lead_id, 10);
    if (leadId) {
      await pool.query('UPDATE leads SET wa_unread = wa_unread + 1 WHERE id = ?', [leadId]);
      const [[lead]] = await pool.query('SELECT * FROM leads WHERE id = ?', [leadId]);
      if (lead) acceso.emitLead('lead:updated', lead);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[entradas] notificación:', err);
    res.status(500).json({ ok: false, error: 'No se pudo registrar el aviso' });
  }
});

intake.post('/:entrada([a-z0-9][a-z0-9-]{1,58})/actualizar', async (req, res) => {
  try {
    const e = await autenticar(req, res);
    if (!e) return;
    const b = req.body || {};
    const leadId = parseInt(b.leadId ?? b.lead_id, 10);
    if (!leadId) return res.status(400).json({ ok: false, error: 'Falta leadId' });
    const [[lead]] = await pool.query('SELECT * FROM leads WHERE id = ?', [leadId]);
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead inexistente' });
    if (esVendido(lead)) return res.json({ ok: true, leadId, sinCambios: true, vendido: true }); // el bot no toca un vendido
    const cambios = {};
    if (txt(b.nombre, 120)) cambios.nombre = txt(b.nombre, 120);
    if (txt(b.modelo, 100)) cambios.modelo = txt(b.modelo, 100);
    if (txt(b.marca, 30)) cambios.marca = svc.marcaDelLead({ marca: null }, b);
    if (txt(b.notas, 2000)) cambios.notas = [lead.notas, txt(b.notas, 2000)].filter(Boolean).join('\n');
    if (!Object.keys(cambios).length) return res.json({ ok: true, sinCambios: true });
    await pool.query(`UPDATE leads SET ${Object.keys(cambios).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(cambios), leadId]);
    await svc.log(e.id, leadId, 'actualizado', Object.keys(cambios).join(', '), req.ip);
    const [[nuevo]] = await pool.query('SELECT * FROM leads WHERE id = ?', [leadId]);
    acceso.emitLead('lead:updated', nuevo);
    res.json({ ok: true, leadId });
  } catch (err) {
    console.error('[entradas] actualizar:', err);
    res.status(500).json({ ok: false, error: 'Error al actualizar el lead' });
  }
});

// ---------- Administración ----------
const admin = express.Router();
admin.use(authenticateToken);
const err = (status, msg) => Object.assign(new Error(msg), { status });
const responder = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (!e.status) console.error('[entradas] admin:', e);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'No se pudo completar la operación' });
});

const TIPOS = ['reparto', 'usuario', 'equipo', 'lista'];
const publica = (e) => ({
  id: e.id, slug: e.slug, nombre: e.nombre, activo: !!e.activo, conClave: !!e.clave_hash, clavePista: e.clave_pista || null,
  fuente: e.fuente, marca: e.marca, forma_pago: e.forma_pago, destino_tipo: e.destino_tipo,
  destino_usuario_id: e.destino_usuario_id, destino_lista: typeof e.destino_lista === 'string' ? JSON.parse(e.destino_lista) : e.destino_lista,
  respaldo_usuario_id: e.respaldo_usuario_id, permite_asignado: !!e.permite_asignado, dedupe_dias: Number(e.dedupe_dias) || 0,
  path: `/api/t/${currentTenant()?.slug}/webhooks/${e.slug}`,
  recibidos30: Number(e.recibidos30 || 0), ultimo: e.ultimo || null,
});

async function validar(b, actual = null) {
  const out = {};
  if (b.slug !== undefined || !actual) {
    const slug = txt(b.slug, 60).toLowerCase();
    if (!SLUG_RE.test(slug)) throw err(400, 'El identificador va en minúsculas, números y guiones (ej. sheets-ares)');
    const RESERVADOS = ['whatsapp-bot', 'zapier-formularios', 'sheets', 'bot-config', 'health', 'wa-lead', 'wa-mensaje', 'meta', 'derivar'];
    if (RESERVADOS.includes(slug)) throw err(400, 'Ese identificador lo usa la plataforma, elegí otro');
    out.slug = slug;
  }
  if (b.nombre !== undefined || !actual) { out.nombre = txt(b.nombre, 100); if (!out.nombre) throw err(400, 'Poné un nombre'); }
  if (b.fuente !== undefined || !actual) { out.fuente = txt(b.fuente, 60); if (!out.fuente) throw err(400, 'Elegí la fuente de los leads'); }
  if (b.marca !== undefined) out.marca = txt(b.marca, 30).toLowerCase() || null;
  if (b.forma_pago !== undefined) out.forma_pago = txt(b.forma_pago, 60) || null;
  if (b.activo !== undefined) out.activo = b.activo ? 1 : 0;
  if (b.permite_asignado !== undefined) out.permite_asignado = b.permite_asignado ? 1 : 0;
  if (b.dedupe_dias !== undefined) out.dedupe_dias = Math.min(365, Math.max(0, parseInt(b.dedupe_dias, 10) || 0));
  if (b.destino_tipo !== undefined || !actual) {
    out.destino_tipo = TIPOS.includes(b.destino_tipo) ? b.destino_tipo : 'reparto';
  }
  const tipo = out.destino_tipo || actual?.destino_tipo;
  const usuarioValido = async (id) => {
    if (id == null || id === '') return null;
    const [[u]] = await pool.query('SELECT id FROM users WHERE id = ?', [parseInt(id, 10)]);
    if (!u) throw err(400, `El usuario ${id} no existe`);
    return u.id;
  };
  if (b.destino_usuario_id !== undefined) out.destino_usuario_id = await usuarioValido(b.destino_usuario_id);
  if (b.respaldo_usuario_id !== undefined) out.respaldo_usuario_id = await usuarioValido(b.respaldo_usuario_id);
  if (b.destino_lista !== undefined) {
    if (b.destino_lista !== null && !Array.isArray(b.destino_lista)) throw err(400, 'Lista inválida');
    const lista = [];
    for (const x of b.destino_lista || []) lista.push({ user_id: await usuarioValido(x.user_id), peso: Math.max(1, Math.min(10000, parseInt(x.peso, 10) || 1)) });
    out.destino_lista = JSON.stringify(lista.filter((x) => x.user_id));
  }
  const destUsr = out.destino_usuario_id !== undefined ? out.destino_usuario_id : actual?.destino_usuario_id;
  if ((tipo === 'usuario' || tipo === 'equipo') && !destUsr) throw err(400, tipo === 'usuario' ? 'Elegí el usuario que recibe' : 'Elegí el líder del equipo');
  const lista = out.destino_lista !== undefined ? JSON.parse(out.destino_lista) : (actual?.destino_lista ? (typeof actual.destino_lista === 'string' ? JSON.parse(actual.destino_lista) : actual.destino_lista) : []);
  if (tipo === 'lista' && !(lista || []).length) throw err(400, 'Agregá al menos un usuario a la lista');
  return out;
}

admin.get('/', requirePermiso('configuracion', 'ver'), responder(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT e.*, (SELECT COUNT(*) FROM entradas_leads_log g WHERE g.entrada_id = e.id AND g.resultado = 'creado' AND g.created_at >= NOW() - INTERVAL 30 DAY) AS recibidos30,
            (SELECT MAX(created_at) FROM entradas_leads_log g WHERE g.entrada_id = e.id) AS ultimo
       FROM entradas_leads e ORDER BY e.activo DESC, e.nombre`);
  res.json({ entradas: rows.map(publica), puedeEditar: require('../services/roles').puede(req.user, 'configuracion', 'editar') });
}));

admin.post('/', requirePermiso('configuracion', 'editar'), responder(async (req, res) => {
  const d = await validar(req.body || {});
  const sinClave = req.body?.sin_clave === true;
  const clave = sinClave ? null : svc.nuevaClave();
  try {
    const [r] = await pool.query(
      `INSERT INTO entradas_leads (slug, nombre, activo, clave_hash, clave_pista, fuente, marca, forma_pago, destino_tipo, destino_usuario_id, destino_lista, respaldo_usuario_id, permite_asignado, dedupe_dias)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [d.slug, d.nombre, clave ? svc.sha(clave) : null, clave ? clave.slice(-4) : null, d.fuente, d.marca ?? null, d.forma_pago ?? null,
        d.destino_tipo, d.destino_usuario_id ?? null, d.destino_lista ?? null, d.respaldo_usuario_id ?? null, d.permite_asignado ?? 0, d.dedupe_dias ?? 0]);
    await auditarUsuario(req, 'crear_entrada_leads', { id: r.insertId, slug: d.slug, destino: d.destino_tipo });
    const [[e]] = await pool.query('SELECT * FROM entradas_leads WHERE id = ?', [r.insertId]);
    res.status(201).json({ ok: true, entrada: publica(e), clave });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') throw err(409, 'Ya hay una entrada con ese identificador');
    throw e;
  }
}));

admin.put('/:id(\\d+)', requirePermiso('configuracion', 'editar'), responder(async (req, res) => {
  const [[actual]] = await pool.query('SELECT * FROM entradas_leads WHERE id = ?', [req.params.id]);
  if (!actual) throw err(404, 'Entrada inexistente');
  const d = await validar(req.body || {}, actual);
  if (req.body?.sin_clave === true) { d.clave_hash = null; d.clave_pista = null; }
  if (Object.keys(d).length) {
    try {
      await pool.query(`UPDATE entradas_leads SET ${Object.keys(d).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(d), actual.id]);
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') throw err(409, 'Ya hay una entrada con ese identificador');
      throw e;
    }
  }
  await auditarUsuario(req, 'editar_entrada_leads', { id: actual.id, slug: actual.slug, cambios: Object.keys(d).filter((k) => k !== 'clave_hash') });
  const [[e]] = await pool.query('SELECT * FROM entradas_leads WHERE id = ?', [actual.id]);
  res.json({ ok: true, entrada: publica(e) });
}));

admin.post('/:id(\\d+)/clave', requirePermiso('configuracion', 'editar'), responder(async (req, res) => {
  const [[actual]] = await pool.query('SELECT id, slug FROM entradas_leads WHERE id = ?', [req.params.id]);
  if (!actual) throw err(404, 'Entrada inexistente');
  const clave = svc.nuevaClave();
  await pool.query('UPDATE entradas_leads SET clave_hash = ?, clave_pista = ? WHERE id = ?', [svc.sha(clave), clave.slice(-4), actual.id]);
  await auditarUsuario(req, 'clave_entrada_leads', { id: actual.id, slug: actual.slug });
  res.json({ ok: true, clave });
}));

admin.delete('/:id(\\d+)', requirePermiso('configuracion', 'editar'), responder(async (req, res) => {
  const [[actual]] = await pool.query('SELECT id, slug FROM entradas_leads WHERE id = ?', [req.params.id]);
  if (!actual) throw err(404, 'Entrada inexistente');
  const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM entradas_leads_log WHERE entrada_id = ?', [actual.id]);
  if (Number(n)) {
    await pool.query('UPDATE entradas_leads SET activo = 0 WHERE id = ?', [actual.id]);
    await auditarUsuario(req, 'desactivar_entrada_leads', { id: actual.id, slug: actual.slug });
    return res.json({ ok: true, desactivada: true });
  }
  await pool.query('DELETE FROM entradas_leads WHERE id = ?', [actual.id]);
  await auditarUsuario(req, 'borrar_entrada_leads', { id: actual.id, slug: actual.slug });
  res.json({ ok: true, borrada: true });
}));

admin.get('/:id(\\d+)/log', requirePermiso('configuracion', 'ver'), responder(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT g.id, g.lead_id, g.resultado, g.detalle, g.created_at, l.nombre AS lead_nombre, u.name AS asignado
       FROM entradas_leads_log g LEFT JOIN leads l ON l.id = g.lead_id LEFT JOIN users u ON u.id = l.assigned_to
      WHERE g.entrada_id = ? ORDER BY g.id DESC LIMIT 100`, [req.params.id]);
  res.json({ envios: rows });
}));

module.exports = { intake, admin, avisoMensaje };
