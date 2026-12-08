/**
 * ============================================
 * FICHA DEL LEAD Y REPORTE DE PUBLICIDAD
 * ============================================
 *   GET /api/leads/reporte-publicidad   leads y ventas por canal, por campaña y por anuncio
 *                                       (?desde&hasta&canal=google-ads|sin)
 *   GET /api/leads/:id/ficha            todo lo del lead en una sola respuesta
 *   GET /api/leads/:id/origen/imagen    copia propia de la imagen del anuncio
 *
 * Va montado ANTES del router de leads (si no, "/reporte-publicidad" lo
 * tomaría GET /:id). Mismos permisos que el resto: cada uno ve los leads de
 * su equipo (services/acceso.js).
 */
const router = require('express').Router();
const pool = require('../db');
const { authenticateToken } = require('../middleware/auth');
const acceso = require('../services/acceso');
const origen = require('../services/origen');
const { crmTenant } = require('../tenancy/settings');
const camposLead = require('../utils/camposLead');

const corto = (s, n = 160) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const clave = (tel) => String(tel || '').replace(/\D/g, '').slice(-10);
const fechaIso = (d) => (d instanceof Date ? d.toISOString() : d ? new Date(d).toISOString() : null);

// ─────────────────────────────────────────────
// Reporte: leads y ventas por campaña y por anuncio
// ─────────────────────────────────────────────
router.get('/reporte-publicidad', authenticateToken, async (req, res) => {
  try {
    const crm = crmTenant();
    const ganadas = (crm.etapas || []).filter((e) => e.tipo === 'ganada').map((e) => e.key);
    if (!ganadas.length) ganadas.push('vendido');
    const desde = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.desde || '')) ? req.query.desde : null;
    const hasta = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.hasta || '')) ? req.query.hasta : null;
    const canal = String(req.query.canal || '').slice(0, 40);
    const f = await acceso.filtroSql(req.user, 'l');
    // Período y permisos (para todas las tablas); el canal filtra campañas y anuncios
    const wPeriodo = [f.where, 'l.es_prueba = 0']; // los leads de prueba no cuentan
    const pPeriodo = [...f.params];
    if (desde) { wPeriodo.push('l.created_at >= ?'); pPeriodo.push(`${desde} 00:00:00`); }
    if (hasta) { wPeriodo.push('l.created_at <= ?'); pPeriodo.push(`${hasta} 23:59:59`); }
    const where = [...wPeriodo, '(o.campaign_name IS NOT NULL OR o.utm_campaign IS NOT NULL OR o.ad_name IS NOT NULL OR o.ad_id IS NOT NULL)'];
    const params = [...pPeriodo];
    if (canal === 'sin') where.push('l.canal_ref IS NULL');
    else if (canal) { where.push('l.canal_ref = ?'); params.push(canal); }
    const ph = ganadas.map(() => '?').join(',');
    // Todos los leads del período por canal de marketing (tengan o no campaña)
    const [porCanal] = await pool.execute(
      `SELECT l.canal_ref AS canal, COUNT(*) AS leads, SUM(l.estado IN (${ph})) AS ventas
         FROM leads l WHERE ${wPeriodo.join(' AND ')}
        GROUP BY l.canal_ref ORDER BY leads DESC LIMIT 50`, [...ganadas, ...pPeriodo]);
    const base = `FROM leads l JOIN lead_origen o ON o.lead_id = l.id WHERE ${where.join(' AND ')}`;
    const [porCampania] = await pool.execute(
      `SELECT COALESCE(o.campaign_name, o.utm_campaign, 'Sin campaña') AS campania,
              COUNT(*) AS leads, SUM(l.estado IN (${ph})) AS ventas
         ${base}
        GROUP BY campania ORDER BY leads DESC LIMIT 50`, [...ganadas, ...params]);
    const [porAnuncio] = await pool.execute(
      `SELECT COALESCE(o.ad_name, o.titulo, o.utm_content, CONCAT('Anuncio ', o.ad_id), 'Sin nombre') AS anuncio,
              MAX(COALESCE(o.campaign_name, o.utm_campaign)) AS campania,
              MAX(o.ad_id) AS ad_id, MAX(o.canal) AS canal,
              COUNT(*) AS leads, SUM(l.estado IN (${ph})) AS ventas
         ${base} AND (o.ad_id IS NOT NULL OR o.ad_name IS NOT NULL OR o.titulo IS NOT NULL OR o.utm_content IS NOT NULL)
        GROUP BY anuncio ORDER BY leads DESC LIMIT 50`, [...ganadas, ...params]);
    const num = (r) => ({ ...r, leads: Number(r.leads) || 0, ventas: Number(r.ventas) || 0 });
    res.json({
      ok: true,
      por_canal: porCanal.map((r) => ({ ...num(r), canal: r.canal || null, canal_label: origen.etiquetaCanalRef(r.canal) || 'Sin dato' })),
      por_campania: porCampania.map(num), por_anuncio: porAnuncio.map(num),
    });
  } catch (e) {
    console.error('[reporte-publicidad]', e);
    res.status(500).json({ ok: false, error: 'No se pudo armar el reporte de publicidad' });
  }
});

// ─────────────────────────────────────────────
// Ficha completa
// ─────────────────────────────────────────────
router.get('/:id/ficha', authenticateToken, async (req, res) => {
  try {
    const lead = await acceso.leadAccesible(req, res, req.params.id);
    if (!lead) return;
    const crm = crmTenant();
    const etapa = (k) => crm.etapas.find((e) => e.key === k)?.label || k;

    // Todo en paralelo: es una sola pantalla y cada consulta es independiente
    const k = clave(lead.telefono);
    const [[[vend]], [[creador]], [historial], [notas], [recordatorios], [mensajes], datosOrigen] = await Promise.all([
      lead.assigned_to ? pool.execute('SELECT id, name, role, active FROM users WHERE id = ?', [lead.assigned_to]) : [[null]],
      lead.created_by ? pool.execute('SELECT name FROM users WHERE id = ?', [lead.created_by]) : [[null]],
      pool.execute(
        'SELECT id, action, field_name, old_value, new_value, user_name, created_at FROM lead_history WHERE lead_id = ? ORDER BY id DESC LIMIT 300', [lead.id]),
      pool.execute(
        'SELECT id, texto, usuario, user_id, timestamp FROM notas_internas WHERE lead_id = ? ORDER BY id DESC LIMIT 200', [lead.id]),
      pool.execute(
        `SELECT r.id, DATE_FORMAT(r.fecha, '%Y-%m-%d') AS fecha, TIME_FORMAT(r.hora, '%H:%i') AS hora, r.descripcion,
                r.completado, r.created_at, u.name AS creado_por
           FROM recordatorios r LEFT JOIN users u ON u.id = r.created_by
          WHERE r.lead_id = ? ORDER BY r.fecha DESC, r.hora DESC LIMIT 100`, [lead.id]),
      pool.execute(
        `SELECT id, direction, sent_by, message, media_type, media_url, timestamp, created_at
           FROM wa_messages WHERE lead_id = ? ${k.length >= 8 ? 'OR phone LIKE ?' : ''}
          ORDER BY id DESC LIMIT 500`, k.length >= 8 ? [lead.id, `%${k}`] : [lead.id]),
      origen.deLead(lead),
    ]);
    mensajes.reverse();

    // Línea de tiempo: cambios de etapa, reasignaciones, notas, recordatorios y mensajes
    const eventos = [];
    for (const h of historial) {
      const campo = String(h.field_name || '');
      if (h.action === 'creacion') {
        eventos.push({ tipo: 'creacion', cuando: fechaIso(h.created_at), quien: h.user_name, texto: 'Entró el lead' });
      } else if (/^estado$/i.test(campo)) {
        eventos.push({ tipo: 'etapa', cuando: fechaIso(h.created_at), quien: h.user_name, texto: `Etapa: ${etapa(h.old_value) || '—'} → ${etapa(h.new_value)}` });
      } else if (/^vendedor$/i.test(campo) || h.action === 'reasignacion') {
        eventos.push({ tipo: 'reasignacion', cuando: fechaIso(h.created_at), quien: h.user_name, texto: `Reasignado: ${h.old_value || 'sin asignar'} → ${h.new_value || 'sin asignar'}` });
      } else {
        eventos.push({ tipo: 'cambio', cuando: fechaIso(h.created_at), quien: h.user_name, texto: `${campo || 'Dato'}: ${corto(h.old_value, 60) || '—'} → ${corto(h.new_value, 60) || '—'}` });
      }
    }
    if (!historial.some((h) => h.action === 'creacion')) {
      eventos.push({ tipo: 'creacion', cuando: fechaIso(lead.created_at), quien: creador?.name || null, texto: 'Entró el lead' });
    }
    for (const n of notas) eventos.push({ tipo: 'nota', cuando: fechaIso(n.timestamp), quien: n.usuario, texto: corto(n.texto, 400) });
    for (const r of recordatorios) {
      eventos.push({ tipo: 'recordatorio', cuando: fechaIso(r.created_at), quien: r.creado_por, texto: `Recordatorio para el ${r.fecha.split('-').reverse().join('/')} ${r.hora}: ${corto(r.descripcion, 200)}${r.completado ? ' (hecho)' : ''}` });
    }
    const QUIEN_MSG = { bot: 'Bot', vendedor: 'Vendedor', agente: 'Agente IA', cliente: 'Cliente' };
    for (const m of mensajes) {
      const entrante = m.direction === 'in';
      const cuando = m.timestamp ? new Date(Number(m.timestamp)).toISOString() : fechaIso(m.created_at);
      eventos.push({
        tipo: 'mensaje', cuando,
        quien: entrante ? (lead.nombre || 'Cliente') : QUIEN_MSG[m.sent_by] || 'Enviado',
        texto: `${entrante ? 'Escribió' : 'Respondió'}: ${corto(m.message, 140) || (m.media_type ? `(${m.media_type})` : '(mensaje)')}`,
      });
    }
    eventos.sort((a, b) => String(b.cuando || '').localeCompare(String(a.cuando || '')));
    const ultimaActividad = eventos.find((e) => e.cuando)?.cuando || fechaIso(lead.updated_at || lead.created_at);

    res.json({
      ok: true,
      lead: {
        ...lead,
        vendedor: lead.assigned_to,
        campos: camposLead.parseCampos(lead.campos),
        vendedor_nombre: vend?.name || null,
        vendedor_activo: vend ? !!vend.active : null,
        creado_por_nombre: creador?.name || null,
      },
      origen: datosOrigen,
      ultima_actividad: ultimaActividad,
      eventos,
      notas,
      recordatorios: recordatorios.map((r) => ({ ...r, completado: !!r.completado })),
      mensajes: require('../services/waBot').conLinks(req, mensajes),
    });
  } catch (e) {
    console.error('[ficha]', e);
    res.status(500).json({ ok: false, error: 'No se pudo cargar la ficha del lead' });
  }
});

// Imagen del anuncio (copia propia: las URLs de Meta vencen)
router.get('/:id/origen/imagen', authenticateToken, async (req, res) => {
  try {
    const lead = await acceso.leadAccesible(req, res, req.params.id);
    if (!lead) return;
    const [[m]] = await pool.execute('SELECT mime, datos FROM lead_origen_media WHERE lead_id = ?', [lead.id]);
    if (!m) return res.status(404).json({ ok: false, error: 'Este lead no tiene imagen de anuncio' });
    res.set('Content-Type', m.mime);
    res.set('Cache-Control', 'private, max-age=86400');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(m.datos);
  } catch (e) {
    console.error('[origen/imagen]', e);
    res.status(500).json({ ok: false, error: 'No se pudo cargar la imagen del anuncio' });
  }
});

module.exports = router;
