/**
 * ============================================
 * SCORING DE VENTAS (módulo "scoring")
 * ============================================
 * Mismo circuito que usan hoy ALRA, Pergamino y GoldPlan:
 *   vendedor carga la venta (con PDF)        -> pendiente_supervisor
 *   supervisor autoriza (PV + medio de pago) -> ingresada      | o la rechaza -> rechazada (lead: rechazado_supervisor)
 *   scoring la toma                          -> asignada -> en_proceso / observada / rechazada (lead: rechazado_scoring) / pendiente_pago
 *   pagos                                    -> seña -> finalizada -> cargada_concesionario
 *
 * Todo por permisos del rol (roles editables), nunca por el nombre del rol:
 *   scoring.ver        ver ventas (según alcance, ver visibilidad())
 *   scoring.crear      cargar una venta de un lead que ve
 *   scoring.aprobar    autorizar o rechazar ventas de su equipo (o de todos si su alcance es "todos")
 *   scoring.editar     tomar ventas y avanzarlas (las que tomó)
 *   scoring.reasignar  jefe de scoring: ve todas, cualquier cambio de estado, reactivar leads rechazados
 *   scoring.eliminar   borrar una venta
 *   scoring_pagos.ver/editar  seña, finalizada, cargada al concesionario y montos
 *
 * El PDF o la foto se guardan en la base del CRM (scoring_archivos) y se sirven con sesión;
 * los links viejos (Cloudinary) de las ventas migradas se siguen abriendo tal cual.
 */
const router = require('express').Router();
const crypto = require('crypto');
const multer = require('multer');
const pool = require('../db');
const roles = require('../services/roles');
const acceso = require('../services/acceso');
const { alCambiarEtapa } = require('../services/vendido');
const { emitTenant, emitTenantUser } = require('../tenancy/realtime');
const { rebindTenant } = require('../tenancy/middleware');

const ESTADOS = {
  PENDIENTE_SUPERVISOR: 'pendiente_supervisor', INGRESADA: 'ingresada', ASIGNADA: 'asignada', EN_PROCESO: 'en_proceso',
  OBSERVADA: 'observada', RECHAZADA: 'rechazada', PENDIENTE_PAGO: 'pendiente_pago', SENA: 'seña', FINALIZADA: 'finalizada',
  CARGADA: 'cargada_concesionario',
};
const LISTA_ESTADOS = Object.values(ESTADOS);
const LEAD_RECHAZADO_SUPERVISOR = 'rechazado_supervisor';
const LEAD_RECHAZADO_SCORING = 'rechazado_scoring';

const TRANSICIONES = {
  pendiente_supervisor: [],
  ingresada: ['asignada'],
  asignada: ['en_proceso', 'observada', 'rechazada', 'pendiente_pago'],
  en_proceso: ['observada', 'rechazada', 'pendiente_pago'],
  observada: ['en_proceso', 'rechazada', 'pendiente_pago'],
  rechazada: [],
  pendiente_pago: ['seña', 'finalizada'],
  'seña': ['finalizada'],
  finalizada: ['cargada_concesionario'],
  cargada_concesionario: [],
};
const ESTADOS_SCORING = ['asignada', 'en_proceso', 'observada', 'rechazada', 'pendiente_pago'];
const ESTADOS_PAGOS = ['pendiente_pago', 'seña', 'finalizada', 'cargada_concesionario'];

const MIMES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic'];
const MAX_ARCHIVO = 10 * 1024 * 1024;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ARCHIVO },
  fileFilter: (req, file, cb) => (MIMES.includes(file.mimetype) ? cb(null, true) : cb(Object.assign(new Error('Solo PDF o imágenes (JPG, PNG, WEBP)'), { status: 400 }))),
});
const subir = (req, res, next) => upload.single('pdf')(req, res, (err) => {
  // multer pierde el contexto del CRM cuando el archivo llega en partes: se vuelve a entrar
  if (!err) return rebindTenant(req, res, next);
  const msg = err.code === 'LIMIT_FILE_SIZE' ? 'El archivo pesa más de 10 MB: escanealo con menor resolución' : err.message;
  return res.status(400).json({ ok: false, error: msg });
});

const puede = (u, a, m = 'scoring') => roles.puede(u, m, a);
const esJefe = (u) => roles.esOwner(u) || puede(u, 'reasignar');
const fail = (res, status, error, extra = {}) => res.status(status).json({ ok: false, error, ...extra });

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────
async function crearAlerta(ventaId, userId, tipo, mensaje) {
  try {
    await pool.query('INSERT INTO scoring_alertas (venta_id, user_id, tipo, mensaje) VALUES (?, ?, ?, ?)', [ventaId, userId ?? null, tipo, String(mensaje).slice(0, 1000)]);
    if (userId) emitTenantUser(userId, 'scoring:alerta', { tipo, ventaId: Number(ventaId), mensaje });
  } catch (e) { console.error('[scoring] alerta:', e.message); }
}
async function crearNota(ventaId, userId, tipo, anterior, nuevo, mensaje, db = pool) {
  await db.query(
    'INSERT INTO scoring_notas (venta_id, user_id, tipo, estado_anterior, estado_nuevo, mensaje) VALUES (?, ?, ?, ?, ?, ?)',
    [ventaId, userId ?? null, tipo, anterior, nuevo, mensaje ? String(mensaje).slice(0, 5000) : null]);
}
async function crearMensaje(ventaId, de, para, mensaje, tipo) {
  const [r] = await pool.query(
    'INSERT INTO scoring_mensajes (venta_id, remitente_id, destinatario_id, mensaje, tipo) VALUES (?, ?, ?, ?, ?)',
    [ventaId, de ?? null, para ?? null, String(mensaje).slice(0, 5000), tipo]);
  return r.insertId;
}
const avisar = (ventaId, extra = {}) => emitTenant('scoring:actualizado', { ventaId: Number(ventaId), ...extra });

/** Pasa el lead a una etapa protegida del scoring (queda en el historial y avisa en tiempo real). */
async function rechazarLead(leadId, etapa, motivo, user) {
  const [[lead]] = await pool.query('SELECT * FROM leads WHERE id = ?', [leadId]);
  if (!lead || lead.estado === etapa) return;
  await pool.query(`UPDATE leads SET ${['estado = ?', 'last_status_change = NOW()', ...alCambiarEtapa(lead.estado, etapa)].join(', ')} WHERE id = ?`, [etapa, leadId]);
  await pool.query(
    'INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [leadId, 'cambio', 'Estado', lead.estado, etapa, user.id, user.name || 'Scoring']);
  await pool.query(
    'INSERT INTO notas_internas (lead_id, texto, usuario, user_id, timestamp) VALUES (?, ?, ?, ?, NOW())',
    [leadId, `Scoring: ${String(motivo).slice(0, 900)}`, user.name || 'Scoring', user.id]);
  const [[nuevo]] = await pool.query('SELECT * FROM leads WHERE id = ?', [leadId]);
  await acceso.emitLead('lead:updated', nuevo);
}

async function guardarArchivo(file, userId, ventaId = null, db = pool) {
  const token = crypto.randomBytes(16).toString('hex');
  await db.query(
    'INSERT INTO scoring_archivos (venta_id, token, nombre, mime, tamano, datos, subido_por) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [ventaId, token, String(file.originalname || 'archivo').slice(0, 200), file.mimetype, file.size, file.buffer, userId]);
  return `/api/scoring/archivo/${token}`;
}

/** Equipo del usuario (él + los que dependen de él, recursivo). */
async function equipo(user) {
  if (roles.alcanceDe(user) === 'todos') return null;
  return acceso.idsVisibles(user);
}

/**
 * Qué ventas ve el usuario (condición SQL sobre ventas_scoring `v`):
 *   dueño / jefe de scoring (scoring.reasignar) -> todas
 *   quien toma ventas (scoring.editar)          -> las que tomó + las autorizadas sin tomar
 *   pagos (scoring_pagos.ver)                   -> las que están en pagos
 *   quien carga o autoriza (crear / aprobar)    -> según su alcance de leads: todas, su equipo o las propias
 */
async function visibilidad(user, a = 'v') {
  if (esJefe(user)) return { where: '1=1', params: [] };
  const conds = [];
  const params = [];
  if (puede(user, 'editar')) {
    conds.push(`${a}.scoring_user_id = ? OR (${a}.estado NOT IN ('pendiente_supervisor', 'rechazada') AND ${a}.scoring_user_id IS NULL)`);
    params.push(user.id);
  }
  if (puede(user, 'ver', 'scoring_pagos')) conds.push(`${a}.estado IN (${ESTADOS_PAGOS.map(() => '?').join(',')})`), params.push(...ESTADOS_PAGOS);
  if (puede(user, 'crear') || puede(user, 'aprobar') || !conds.length) {
    const ids = await equipo(user);
    if (ids === null) conds.push('1=1');
    else {
      const lista = [...ids];
      conds.push(`${a}.vendedor_id IN (${lista.map(() => '?').join(',')}) OR ${a}.supervisor_id = ?`);
      params.push(...lista, user.id);
    }
  }
  return { where: `(${conds.map((c) => `(${c})`).join(' OR ')})`, params };
}

async function ventaVisible(user, id) {
  const vis = await visibilidad(user);
  const [rows] = await pool.query(`SELECT v.* FROM ventas_scoring v WHERE v.id = ? AND ${vis.where}`, [id, ...vis.params]);
  return rows[0] || null;
}

/** ¿Puede autorizar o rechazar esta venta? scoring.aprobar y la venta es de su equipo (o alcance todos). */
async function puedeAutorizar(user, venta) {
  if (roles.esOwner(user)) return true;
  if (!puede(user, 'aprobar')) return false;
  if (Number(venta.supervisor_id) === Number(user.id)) return true;
  const ids = await equipo(user);
  return ids === null || ids.has(Number(venta.vendedor_id));
}

const SELECT_VENTA = `
  SELECT v.*, l.nombre AS cliente, l.telefono, l.modelo, l.marca, l.estado AS lead_estado,
         vend.name AS vendedor, sup.name AS supervisor, sco.name AS scoring_user, cob.name AS cobranza_user
    FROM ventas_scoring v
    LEFT JOIN leads l ON l.id = v.lead_id
    LEFT JOIN users vend ON vend.id = v.vendedor_id
    LEFT JOIN users sup ON sup.id = v.supervisor_id
    LEFT JOIN users sco ON sco.id = v.scoring_user_id
    LEFT JOIN users cob ON cob.id = v.cobranza_user_id`;

const fechaOk = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

// ─────────────────────────────────────────────────────────────
// Lectura
// ─────────────────────────────────────────────────────────────
router.use((req, res, next) => (puede(req.user, 'ver') || puede(req.user, 'ver', 'scoring_pagos')
  ? next() : fail(res, 403, 'No tenés permiso para ver el scoring', { permiso: 'scoring.ver' })));

/** Qué puede hacer el usuario (el front arma los botones con esto; el backend igual valida todo). */
router.get('/permisos', (req, res) => {
  const u = req.user;
  res.json({
    ok: true,
    puede: {
      cargar: puede(u, 'crear'), autorizar: puede(u, 'aprobar'), tomar: puede(u, 'editar'), jefe: esJefe(u),
      eliminar: puede(u, 'eliminar'), pagos: puede(u, 'editar', 'scoring_pagos'),
    },
    estados: LISTA_ESTADOS,
    transiciones: TRANSICIONES,
  });
});

router.get('/', async (req, res) => {
  try {
    const vis = await visibilidad(req.user);
    const where = [vis.where];
    const params = [...vis.params];
    const { estado, vendedor_id, fecha_desde, fecha_hasta, q, lead_id } = req.query;
    if (estado && LISTA_ESTADOS.includes(estado)) { where.push('v.estado = ?'); params.push(estado); }
    if (vendedor_id && Number(vendedor_id)) { where.push('v.vendedor_id = ?'); params.push(Number(vendedor_id)); }
    if (lead_id && Number(lead_id)) { where.push('v.lead_id = ?'); params.push(Number(lead_id)); }
    if (fechaOk(fecha_desde)) { where.push('v.fecha_venta >= ?'); params.push(fecha_desde); }
    if (fechaOk(fecha_hasta)) { where.push('v.fecha_venta <= ?'); params.push(fecha_hasta); }
    if (q && String(q).trim()) {
      const t = `%${String(q).trim().slice(0, 60)}%`;
      where.push('(l.nombre LIKE ? OR l.telefono LIKE ? OR v.pv LIKE ? OR CAST(v.id AS CHAR) = ?)');
      params.push(t, t, t, String(q).trim());
    }
    const [ventas] = await pool.query(`${SELECT_VENTA} WHERE ${where.join(' AND ')} ORDER BY v.created_at DESC LIMIT 1000`, params);
    const [[noLeidos]] = await pool.query('SELECT COUNT(*) AS n FROM scoring_mensajes WHERE destinatario_id = ? AND leido = 0', [req.user.id]);
    res.json({ ok: true, ventas, mensajes_no_leidos: Number(noLeidos.n) });
  } catch (e) {
    console.error('[scoring] listar:', e.message);
    fail(res, 500, 'No se pudieron traer las ventas');
  }
});

router.get('/alertas/mis-alertas', async (req, res) => {
  try {
    const general = puede(req.user, 'editar') ? ' OR sa.user_id IS NULL' : '';
    const [alertas] = await pool.query(
      `SELECT sa.*, vs.lead_id, l.nombre AS lead_nombre
         FROM scoring_alertas sa
         LEFT JOIN ventas_scoring vs ON vs.id = sa.venta_id
         LEFT JOIN leads l ON l.id = vs.lead_id
        WHERE (sa.user_id = ?${general}) AND sa.leida = 0
        ORDER BY sa.created_at DESC LIMIT 50`, [req.user.id]);
    res.json({ ok: true, alertas });
  } catch (e) {
    console.error('[scoring] alertas:', e.message);
    fail(res, 500, 'No se pudieron traer las alertas');
  }
});

router.post('/alertas/:alertaId/leer', async (req, res) => {
  const general = puede(req.user, 'editar') ? ' OR user_id IS NULL' : '';
  await pool.query(`UPDATE scoring_alertas SET leida = 1, leida_at = NOW() WHERE id = ? AND (user_id = ?${general})`, [req.params.alertaId, req.user.id]);
  res.json({ ok: true });
});

router.get('/mensajes/no-leidos', async (req, res) => {
  const [[r]] = await pool.query('SELECT COUNT(*) AS count FROM scoring_mensajes WHERE destinatario_id = ? AND leido = 0', [req.user.id]);
  res.json({ ok: true, count: Number(r.count) });
});

router.get('/stats/dashboard', async (req, res) => {
  try {
    const vis = await visibilidad(req.user);
    const where = [vis.where];
    const params = [...vis.params];
    if (fechaOk(req.query.fecha_desde)) { where.push('v.fecha_venta >= ?'); params.push(req.query.fecha_desde); }
    if (fechaOk(req.query.fecha_hasta)) { where.push('v.fecha_venta <= ?'); params.push(req.query.fecha_hasta); }
    const w = where.join(' AND ');
    const [porEstado] = await pool.query(`SELECT v.estado, COUNT(*) AS cantidad FROM ventas_scoring v WHERE ${w} GROUP BY v.estado`, params);
    const [[tiempos]] = await pool.query(`
      SELECT AVG(TIMESTAMPDIFF(MINUTE, v.created_at, v.autorizado_at)) AS avg_tiempo_autorizacion,
             AVG(TIMESTAMPDIFF(MINUTE, v.autorizado_at, v.tomada_scoring_at)) AS avg_tiempo_tomar,
             AVG(TIMESTAMPDIFF(MINUTE, v.tomada_scoring_at, v.scoring_completado_at)) AS avg_tiempo_scoring,
             AVG(TIMESTAMPDIFF(MINUTE, v.scoring_completado_at, v.cobranza_completada_at)) AS avg_tiempo_cobranza
        FROM ventas_scoring v WHERE ${w}`, params);
    const [porVendedor] = await pool.query(`
      SELECT u.id, u.name, COUNT(v.id) AS total_ventas,
             SUM(v.estado IN ('finalizada','cargada_concesionario')) AS ventas_finalizadas,
             SUM(v.estado = 'rechazada') AS ventas_rechazadas
        FROM ventas_scoring v JOIN users u ON u.id = v.vendedor_id
       WHERE ${w} GROUP BY u.id, u.name ORDER BY ventas_finalizadas DESC, total_ventas DESC LIMIT 20`, params);
    res.json({ ok: true, estadisticas: { por_estado: porEstado, tiempos_promedio: tiempos, top_vendedores: porVendedor } });
  } catch (e) {
    console.error('[scoring] stats:', e.message);
    fail(res, 500, 'No se pudieron calcular las estadísticas');
  }
});

/** Archivo de una venta (PDF o foto). Solo con sesión y si ve la venta. */
router.get('/archivo/:token', async (req, res) => {
  if (!/^[a-f0-9]{32}$/.test(req.params.token)) return fail(res, 404, 'Archivo no encontrado');
  const [[a]] = await pool.query('SELECT venta_id, nombre, mime, datos FROM scoring_archivos WHERE token = ?', [req.params.token]);
  if (!a) return fail(res, 404, 'Archivo no encontrado');
  if (a.venta_id && !(await ventaVisible(req.user, a.venta_id))) return fail(res, 403, 'No tenés acceso a esta venta');
  res.set('Content-Type', a.mime);
  res.set('Content-Disposition', `inline; filename="${String(a.nombre || 'archivo').replace(/[^\w.\- ]/g, '_')}"`);
  res.set('Cache-Control', 'private, max-age=300');
  res.send(a.datos);
});

router.get('/:id(\\d+)', async (req, res) => {
  try {
    const venta = await ventaVisible(req.user, req.params.id);
    if (!venta) return fail(res, 404, 'Venta no encontrada');
    const [[detalle]] = await pool.query(`${SELECT_VENTA} WHERE v.id = ?`, [venta.id]);
    const [notas] = await pool.query(
      `SELECT sn.*, u.name AS usuario_nombre FROM scoring_notas sn LEFT JOIN users u ON u.id = sn.user_id
        WHERE sn.venta_id = ? ORDER BY sn.created_at DESC, sn.id DESC`, [venta.id]);
    const [mensajes] = await pool.query(
      `SELECT sm.*, u.name AS remitente_nombre, r.nombre AS remitente_rol
         FROM scoring_mensajes sm LEFT JOIN users u ON u.id = sm.remitente_id LEFT JOIN roles r ON r.id = u.role_id
        WHERE sm.venta_id = ? ORDER BY sm.created_at ASC, sm.id ASC`, [venta.id]);
    await pool.query('UPDATE scoring_mensajes SET leido = 1, leido_at = NOW() WHERE venta_id = ? AND destinatario_id = ? AND leido = 0', [venta.id, req.user.id]);
    res.json({ ok: true, venta: detalle, notas, mensajes });
  } catch (e) {
    console.error('[scoring] detalle:', e.message);
    fail(res, 500, 'No se pudo traer la venta');
  }
});

router.get('/:id(\\d+)/mensajes', async (req, res) => {
  const venta = await ventaVisible(req.user, req.params.id);
  if (!venta) return fail(res, 404, 'Venta no encontrada');
  const [mensajes] = await pool.query(
    `SELECT sm.*, u.name AS remitente_nombre, r.nombre AS remitente_rol
       FROM scoring_mensajes sm LEFT JOIN users u ON u.id = sm.remitente_id LEFT JOIN roles r ON r.id = u.role_id
      WHERE sm.venta_id = ? ORDER BY sm.created_at ASC, sm.id ASC`, [venta.id]);
  await pool.query('UPDATE scoring_mensajes SET leido = 1, leido_at = NOW() WHERE venta_id = ? AND destinatario_id = ? AND leido = 0', [venta.id, req.user.id]);
  res.json({ ok: true, mensajes });
});

// ─────────────────────────────────────────────────────────────
// 1. Cargar venta (scoring.crear)
// ─────────────────────────────────────────────────────────────
router.post('/', subir, async (req, res) => {
  const u = req.user;
  if (!puede(u, 'crear')) return fail(res, 403, 'No tenés permiso para cargar ventas', { permiso: 'scoring.crear' });
  try {
    const { lead_id, fecha_venta, notas_vendedor, tipo_venta } = req.body;
    if (!Number(lead_id) || !fechaOk(fecha_venta)) return fail(res, 400, 'Elegí el lead y la fecha de la venta');
    const [[lead]] = await pool.query('SELECT l.*, u.reportsTo AS supervisor_id FROM leads l LEFT JOIN users u ON u.id = l.assigned_to WHERE l.id = ?', [Number(lead_id)]);
    if (!lead) return fail(res, 404, 'Lead no encontrado');
    // Solo leads asignados a él o a su equipo (con alcance "todos", cualquiera)
    const ids = await equipo(u);
    if (ids !== null && !(lead.assigned_to && ids.has(Number(lead.assigned_to)))) {
      return fail(res, 403, 'Solo podés cargar ventas de leads tuyos o de tu equipo');
    }
    if ([LEAD_RECHAZADO_SUPERVISOR, LEAD_RECHAZADO_SCORING].includes(lead.estado)) {
      return fail(res, 400, 'Este lead fue rechazado antes. Pedile a quien maneja el scoring que lo reactive');
    }
    const [existe] = await pool.query('SELECT id, estado FROM ventas_scoring WHERE lead_id = ? LIMIT 1', [lead.id]);
    if (existe.length) return fail(res, 400, `Este lead ya tiene una venta (#${existe[0].id}, ${existe[0].estado})`);

    const vendedorId = lead.assigned_to || u.id;
    let supervisorId = lead.supervisor_id || null;
    if (!lead.assigned_to) {
      const [[yo]] = await pool.query('SELECT reportsTo FROM users WHERE id = ?', [u.id]);
      supervisorId = yo?.reportsTo || null;
    }
    // Venta, archivo y nota van juntos: si algo falla no queda una venta a medias que bloquee el reintento
    let ventaId;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [r] = await conn.query(
        `INSERT INTO ventas_scoring (lead_id, vendedor_id, supervisor_id, estado, fecha_venta, notas_vendedor, tipo_venta)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [lead.id, vendedorId, supervisorId, ESTADOS.PENDIENTE_SUPERVISOR, fecha_venta,
          notas_vendedor ? String(notas_vendedor).slice(0, 5000) : null, tipo_venta ? String(tipo_venta).slice(0, 60) : null]);
      ventaId = r.insertId;
      if (req.file) {
        const url = await guardarArchivo(req.file, u.id, ventaId, conn);
        await conn.query('UPDATE ventas_scoring SET pdf_url = ? WHERE id = ?', [url, ventaId]);
      }
      await crearNota(ventaId, u.id, 'creacion', null, ESTADOS.PENDIENTE_SUPERVISOR, `Venta cargada por ${u.name}`, conn);
      await conn.commit();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
    if (supervisorId) await crearAlerta(ventaId, supervisorId, 'nueva_venta', `Nueva venta para autorizar: ${lead.nombre}`);
    avisar(ventaId, { estado: ESTADOS.PENDIENTE_SUPERVISOR });
    res.status(201).json({ ok: true, ventaId, mensaje: 'Venta cargada. Queda esperando la autorización del supervisor.' });
  } catch (e) {
    console.error('[scoring] crear:', e.message);
    fail(res, 500, 'No se pudo cargar la venta');
  }
});

// ─────────────────────────────────────────────────────────────
// 2. Autorizar / rechazar (scoring.aprobar)
// ─────────────────────────────────────────────────────────────
router.post('/:id(\\d+)/autorizar', async (req, res) => {
  const u = req.user;
  if (!puede(u, 'aprobar') && !roles.esOwner(u)) return fail(res, 403, 'No tenés permiso para autorizar ventas', { permiso: 'scoring.aprobar' });
  const [[venta]] = await pool.query('SELECT * FROM ventas_scoring WHERE id = ?', [req.params.id]);
  if (!venta) return fail(res, 404, 'Venta no encontrada');
  if (venta.estado !== ESTADOS.PENDIENTE_SUPERVISOR) return fail(res, 400, 'Esta venta ya fue procesada');
  if (!(await puedeAutorizar(u, venta))) return fail(res, 403, 'Solo podés autorizar ventas de tu equipo');
  const { pv, medio_pago } = req.body || {};
  if (!pv || !String(pv).trim() || !medio_pago || !String(medio_pago).trim()) return fail(res, 400, 'PV y medio de pago son obligatorios');
  await pool.query(
    'UPDATE ventas_scoring SET estado = ?, pv = ?, medio_pago = ?, autorizado_por = ?, autorizado_at = NOW() WHERE id = ?',
    [ESTADOS.INGRESADA, String(pv).trim().slice(0, 100), String(medio_pago).trim().slice(0, 60), u.id, venta.id]);
  await crearNota(venta.id, u.id, 'autorizacion', ESTADOS.PENDIENTE_SUPERVISOR, ESTADOS.INGRESADA, `Autorizada por ${u.name}`);
  await crearAlerta(venta.id, null, 'venta_autorizada', `Venta #${venta.id} lista para tomar`);
  avisar(venta.id, { estado: ESTADOS.INGRESADA });
  res.json({ ok: true, mensaje: 'Venta autorizada' });
});

router.post('/:id(\\d+)/rechazar-supervisor', async (req, res) => {
  const u = req.user;
  if (!puede(u, 'aprobar') && !roles.esOwner(u)) return fail(res, 403, 'No tenés permiso para rechazar ventas', { permiso: 'scoring.aprobar' });
  const motivo = String(req.body?.motivo || '').trim();
  if (!motivo) return fail(res, 400, 'El motivo del rechazo es obligatorio');
  const [[venta]] = await pool.query('SELECT * FROM ventas_scoring WHERE id = ?', [req.params.id]);
  if (!venta) return fail(res, 404, 'Venta no encontrada');
  if (venta.estado !== ESTADOS.PENDIENTE_SUPERVISOR) return fail(res, 400, 'Esta venta ya fue procesada');
  if (!(await puedeAutorizar(u, venta))) return fail(res, 403, 'Solo podés rechazar ventas de tu equipo');
  await pool.query('UPDATE ventas_scoring SET estado = ?, motivo_rechazo = ?, rechazado_por = ?, rechazado_at = NOW() WHERE id = ?',
    [ESTADOS.RECHAZADA, motivo.slice(0, 2000), u.id, venta.id]);
  await rechazarLead(venta.lead_id, LEAD_RECHAZADO_SUPERVISOR, `rechazada por supervisor: ${motivo}`, u);
  await crearNota(venta.id, u.id, 'rechazo_supervisor', ESTADOS.PENDIENTE_SUPERVISOR, ESTADOS.RECHAZADA, `Rechazada por ${u.name}: ${motivo}`);
  if (venta.vendedor_id) await crearAlerta(venta.id, venta.vendedor_id, 'venta_rechazada_supervisor', `Tu venta fue rechazada: ${motivo}`);
  avisar(venta.id, { estado: ESTADOS.RECHAZADA });
  res.json({ ok: true, mensaje: 'Venta rechazada' });
});

// ─────────────────────────────────────────────────────────────
// 3. Tomar (scoring.editar) y cambiar estado
// ─────────────────────────────────────────────────────────────
router.post('/:id(\\d+)/tomar', async (req, res) => {
  const u = req.user;
  if (!puede(u, 'editar') && !esJefe(u)) return fail(res, 403, 'No tenés permiso para tomar ventas', { permiso: 'scoring.editar' });
  // Toma atómica: si dos la toman a la vez, gana uno solo
  const [r] = await pool.query(
    `UPDATE ventas_scoring SET estado = ?, scoring_user_id = ?, tomada_scoring_at = NOW(), asignada_at = NOW()
      WHERE id = ? AND estado = ? AND (scoring_user_id IS NULL OR scoring_user_id = ?)`,
    [ESTADOS.ASIGNADA, u.id, req.params.id, ESTADOS.INGRESADA, u.id]);
  if (!r.affectedRows) {
    const [[v]] = await pool.query('SELECT estado, scoring_user_id FROM ventas_scoring WHERE id = ?', [req.params.id]);
    if (!v) return fail(res, 404, 'Venta no encontrada');
    return fail(res, 400, v.scoring_user_id && Number(v.scoring_user_id) !== Number(u.id) ? 'Otra persona ya tomó esta venta' : 'Esta venta no está disponible para tomar');
  }
  await crearNota(req.params.id, u.id, 'asignacion', ESTADOS.INGRESADA, ESTADOS.ASIGNADA, `Tomada por ${u.name}`);
  avisar(req.params.id, { estado: ESTADOS.ASIGNADA, scoringUserId: u.id });
  res.json({ ok: true, mensaje: 'Venta tomada' });
});

router.put('/:id(\\d+)/estado', async (req, res) => {
  const u = req.user;
  const { nuevo_estado, notas, motivo_rechazo } = req.body || {};
  if (!LISTA_ESTADOS.includes(nuevo_estado)) return fail(res, 400, 'Estado inválido');
  const [[venta]] = await pool.query('SELECT * FROM ventas_scoring WHERE id = ?', [req.params.id]);
  if (!venta) return fail(res, 404, 'Venta no encontrada');
  const actual = venta.estado;
  if (actual === nuevo_estado) return res.json({ ok: true, sin_cambios: true });
  const jefe = esJefe(u);
  const permitidas = TRANSICIONES[actual] || [];
  if (!jefe && !permitidas.includes(nuevo_estado)) {
    return fail(res, 400, `No se puede pasar de "${actual}" a "${nuevo_estado}"`, { transiciones_permitidas: permitidas });
  }
  let ok = jefe;
  if (!ok && ESTADOS_SCORING.includes(nuevo_estado)) {
    // Sin nadie a cargo (la tomó alguien que no está en este CRM): la sigue quien la mueva
    ok = puede(u, 'editar') && (!venta.scoring_user_id || Number(venta.scoring_user_id) === Number(u.id));
  }
  if (!ok && ['seña', 'finalizada', 'cargada_concesionario'].includes(nuevo_estado)) ok = puede(u, 'editar', 'scoring_pagos');
  if (!ok) return fail(res, 403, 'No tenés permiso para este cambio de estado');

  const motivo = String(motivo_rechazo || '').trim();
  const nota = String(notas || '').trim();
  if (nuevo_estado === ESTADOS.RECHAZADA && !motivo) return fail(res, 400, 'El motivo del rechazo es obligatorio');
  if (nuevo_estado === ESTADOS.OBSERVADA && !nota) return fail(res, 400, 'Escribí qué hay que corregir');

  const sets = ['estado = ?'];
  const params = [nuevo_estado];
  if (nota) {
    const sello = new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
    sets.push("notas_scoring = CONCAT(IFNULL(notas_scoring, ''), '\\n', ?)");
    params.push(`[${sello}] ${u.name}: ${nota.slice(0, 2000)}`);
  }
  if (motivo) { sets.push('motivo_rechazo = ?', 'rechazado_por = ?', 'rechazado_at = NOW()'); params.push(motivo.slice(0, 2000), u.id); }
  if (nuevo_estado === ESTADOS.OBSERVADA) { sets.push('observada_at = NOW()', 'observada_por = ?'); params.push(u.id); }
  if (nuevo_estado === ESTADOS.PENDIENTE_PAGO) sets.push('scoring_completado_at = NOW()', 'scoring_resuelto_at = NOW()');
  if (nuevo_estado === ESTADOS.SENA) sets.push('cobrado_at = IFNULL(cobrado_at, NOW())');
  if (nuevo_estado === ESTADOS.FINALIZADA) sets.push('cobranza_completada_at = NOW()', 'finalizado_at = NOW()');
  if (nuevo_estado === ESTADOS.CARGADA) sets.push('cargada_concesionario_at = NOW()', 'cargado_concesionario_at = NOW()');
  if (['seña', 'finalizada', 'cargada_concesionario'].includes(nuevo_estado) && !venta.cobranza_user_id) { sets.push('cobranza_user_id = ?'); params.push(u.id); }
  if (!venta.scoring_user_id && (nuevo_estado === ESTADOS.ASIGNADA ? jefe : !jefe && ESTADOS_SCORING.includes(nuevo_estado))) { sets.push('scoring_user_id = ?', 'tomada_scoring_at = NOW()'); params.push(u.id); }
  await pool.query(`UPDATE ventas_scoring SET ${sets.join(', ')} WHERE id = ?`, [...params, venta.id]);

  if (nuevo_estado === ESTADOS.OBSERVADA) {
    const destinos = [...new Set([venta.supervisor_id, venta.vendedor_id].filter(Boolean).map(Number))];
    for (const d of destinos) await crearMensaje(venta.id, u.id, d, nota, 'observacion');
  }
  if (nuevo_estado === ESTADOS.RECHAZADA) await rechazarLead(venta.lead_id, LEAD_RECHAZADO_SCORING, `rechazada por scoring: ${motivo}`, u);
  await crearNota(venta.id, u.id, 'cambio_estado', actual, nuevo_estado, nota || motivo || null);
  if ([ESTADOS.RECHAZADA, ESTADOS.OBSERVADA].includes(nuevo_estado)) {
    const tipo = nuevo_estado === ESTADOS.RECHAZADA ? 'venta_rechazada_scoring' : 'venta_observada';
    for (const d of [...new Set([venta.vendedor_id, venta.supervisor_id].filter(Boolean).map(Number))]) {
      await crearAlerta(venta.id, d, tipo, `Venta #${venta.id} ${nuevo_estado === ESTADOS.RECHAZADA ? 'rechazada' : 'observada'}: ${motivo || nota}`);
    }
  }
  avisar(venta.id, { estado: nuevo_estado, anterior: actual });
  res.json({ ok: true, mensaje: `Estado cambiado a "${nuevo_estado}"` });
});

// ─────────────────────────────────────────────────────────────
// 4. Corregir documentación (el vendedor o su supervisor)
// ─────────────────────────────────────────────────────────────
router.post('/:id(\\d+)/resubir-pdf', subir, async (req, res) => {
  const u = req.user;
  const [[venta]] = await pool.query('SELECT * FROM ventas_scoring WHERE id = ?', [req.params.id]);
  if (!venta) return fail(res, 404, 'Venta no encontrada');
  const propio = [venta.vendedor_id, venta.supervisor_id].map(Number).includes(Number(u.id));
  if (!propio && !esJefe(u) && !(await puedeAutorizar(u, venta))) return fail(res, 403, 'No podés modificar esta venta');
  if (![ESTADOS.OBSERVADA, ESTADOS.RECHAZADA, ESTADOS.PENDIENTE_SUPERVISOR].includes(venta.estado)) {
    return fail(res, 400, 'Solo se puede corregir la documentación con la venta observada, rechazada o sin autorizar');
  }
  if (!req.file) return fail(res, 400, 'Adjuntá un PDF o una foto');
  const url = await guardarArchivo(req.file, u.id, venta.id);
  let nuevo = venta.estado;
  if (venta.estado === ESTADOS.RECHAZADA && !venta.scoring_user_id) nuevo = ESTADOS.PENDIENTE_SUPERVISOR;
  else if (venta.estado === ESTADOS.OBSERVADA) nuevo = ESTADOS.EN_PROCESO;
  await pool.query(
    `UPDATE ventas_scoring SET pdf_url = ?, estado = ?${venta.estado === ESTADOS.OBSERVADA ? ', resuelta_at = NOW(), resuelta_por = ?' : ''} WHERE id = ?`,
    venta.estado === ESTADOS.OBSERVADA ? [url, nuevo, u.id, venta.id] : [url, nuevo, venta.id]);
  await crearNota(venta.id, u.id, 'resubir_pdf', venta.estado, nuevo, `Documentación corregida por ${u.name}`);
  const para = venta.scoring_user_id || venta.supervisor_id;
  if (para) {
    await crearMensaje(venta.id, u.id, para, 'Se volvió a subir la documentación. Revisala de nuevo.', 'correccion');
    await crearAlerta(venta.id, para, nuevo === ESTADOS.PENDIENTE_SUPERVISOR ? 'venta_corregida' : 'pdf_resubido', `Venta #${venta.id}: documentación corregida`);
  }
  avisar(venta.id, { estado: nuevo, anterior: venta.estado });
  res.json({ ok: true, mensaje: 'Documentación actualizada', nuevoEstado: nuevo, pdfUrl: url });
});

// ─────────────────────────────────────────────────────────────
// 5. Mensajes internos de la venta
// ─────────────────────────────────────────────────────────────
router.post('/:id(\\d+)/mensaje(s)?', async (req, res) => {
  const u = req.user;
  const texto = String(req.body?.mensaje || '').trim();
  if (!texto) return fail(res, 400, 'Escribí el mensaje');
  const venta = await ventaVisible(u, req.params.id);
  if (!venta) return fail(res, 404, 'Venta no encontrada');
  const esScoring = Number(venta.scoring_user_id) === Number(u.id) || (esJefe(u) && ![venta.vendedor_id, venta.supervisor_id].map(Number).includes(Number(u.id)));
  let tipo;
  let destino;
  if (esScoring) { tipo = 'observacion'; destino = venta.supervisor_id || venta.vendedor_id; }
  else {
    const t = req.body?.tipo;
    tipo = t === 'resuelto' ? 'resuelto' : t === 'correccion' ? 'correccion' : (Number(venta.vendedor_id) === Number(u.id) ? 'respuesta_vendedor' : 'respuesta_supervisor');
    destino = venta.scoring_user_id;
  }
  const mensajeId = await crearMensaje(venta.id, u.id, destino, texto, tipo);
  await crearNota(venta.id, u.id, 'mensaje_interno', null, null, `${u.name}: ${texto}`);
  if ((tipo === 'resuelto' || tipo === 'correccion') && venta.estado === ESTADOS.OBSERVADA) {
    await pool.query('UPDATE ventas_scoring SET estado = ?, resuelta_at = NOW(), resuelta_por = ? WHERE id = ?', [ESTADOS.EN_PROCESO, u.id, venta.id]);
    await crearNota(venta.id, u.id, 'observacion_resuelta', ESTADOS.OBSERVADA, ESTADOS.EN_PROCESO, `Corrección enviada: ${texto}`);
    if (venta.scoring_user_id) await crearAlerta(venta.id, venta.scoring_user_id, 'observacion_resuelta', `Venta #${venta.id}: ${u.name} respondió la observación`);
  } else if (destino) {
    await crearAlerta(venta.id, destino, 'mensaje_nuevo', `Mensaje en la venta #${venta.id}: ${texto.slice(0, 80)}`);
    emitTenantUser(destino, 'scoring:mensaje_nuevo', { ventaId: venta.id, remitente: u.name, tipo });
  }
  avisar(venta.id);
  res.json({ ok: true, mensajeId, mensaje: 'Mensaje enviado' });
});

// ─────────────────────────────────────────────────────────────
// 6. Montos (scoring_pagos.editar)
// ─────────────────────────────────────────────────────────────
router.put('/:id(\\d+)/montos', async (req, res) => {
  const u = req.user;
  if (!puede(u, 'editar', 'scoring_pagos') && !roles.esOwner(u)) return fail(res, 403, 'No tenés permiso para cargar montos', { permiso: 'scoring_pagos.editar' });
  const [[venta]] = await pool.query('SELECT * FROM ventas_scoring WHERE id = ?', [req.params.id]);
  if (!venta) return fail(res, 404, 'Venta no encontrada');
  if (!['pendiente_pago', 'seña', 'finalizada'].includes(venta.estado)) return fail(res, 400, 'Los montos se cargan con la venta en pagos');
  const { monto_total, monto_seña, notas_cobranza } = req.body || {};
  const sets = [];
  const params = [];
  const num = (v) => (v === null || v === '' ? null : Number(v));
  if (monto_total !== undefined) {
    if (monto_total !== null && monto_total !== '' && !(Number(monto_total) >= 0)) return fail(res, 400, 'Monto total inválido');
    sets.push('monto_total = ?'); params.push(num(monto_total));
  }
  if (monto_seña !== undefined) {
    if (monto_seña !== null && monto_seña !== '' && !(Number(monto_seña) >= 0)) return fail(res, 400, 'Monto de seña inválido');
    sets.push('monto_seña = ?'); params.push(num(monto_seña));
  }
  if (notas_cobranza && String(notas_cobranza).trim()) {
    const sello = new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
    sets.push("notas_cobranza = CONCAT(IFNULL(notas_cobranza, ''), '\\n', ?)");
    params.push(`[${sello}] ${u.name}: ${String(notas_cobranza).trim().slice(0, 2000)}`);
  }
  if (!sets.length) return fail(res, 400, 'No hay nada para guardar');
  await pool.query(`UPDATE ventas_scoring SET ${sets.join(', ')} WHERE id = ?`, [...params, venta.id]);
  await crearNota(venta.id, u.id, 'actualizacion', null, null, `Montos: total ${monto_total ?? venta.monto_total ?? '-'}, seña ${monto_seña ?? venta.monto_seña ?? '-'}`);
  avisar(venta.id);
  res.json({ ok: true, mensaje: 'Montos guardados' });
});

// ─────────────────────────────────────────────────────────────
// 7. Eliminar (scoring.eliminar)
// ─────────────────────────────────────────────────────────────
router.delete('/:id(\\d+)', async (req, res) => {
  const u = req.user;
  if (!puede(u, 'eliminar')) return fail(res, 403, 'No tenés permiso para eliminar ventas', { permiso: 'scoring.eliminar' });
  const conn = await pool.getConnection();
  try {
    const [[venta]] = await conn.query('SELECT id, lead_id FROM ventas_scoring WHERE id = ?', [req.params.id]);
    if (!venta) { conn.release(); return fail(res, 404, 'Venta no encontrada'); }
    await conn.beginTransaction();
    await conn.query('DELETE FROM scoring_mensajes WHERE venta_id = ?', [venta.id]);
    await conn.query('DELETE FROM scoring_notas WHERE venta_id = ?', [venta.id]);
    await conn.query('DELETE FROM scoring_alertas WHERE venta_id = ?', [venta.id]);
    await conn.query('DELETE FROM scoring_archivos WHERE venta_id = ?', [venta.id]);
    await conn.query('DELETE FROM ventas_scoring WHERE id = ?', [venta.id]);
    await conn.commit();
    conn.release();
    avisar(venta.id, { eliminada: true });
    res.json({ ok: true, mensaje: 'Venta eliminada' });
  } catch (e) {
    await conn.rollback().catch(() => {});
    conn.release();
    console.error('[scoring] eliminar:', e.message);
    fail(res, 500, 'No se pudo eliminar la venta');
  }
});

module.exports = router;
module.exports.TRANSICIONES = TRANSICIONES;
