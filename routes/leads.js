/**
 * ============================================
 * ROUTES/LEADS.JS - PYMEATENTA (multi-rubro)
 * ============================================
 * FEATURES:
 * - Estados protegidos (rechazado_supervisor)
 * - Asignación directa por round-robin / distribución ponderada
 * - Sistema de aceptación en tiempo real (10 min, ver socket-server.js)
 * - Etapas, campos personalizados (leads.campos) y etiquetas según el rubro del tenant (rubros/)
 * - Marca: de tenants.config.marcas (default marca_default) | Fuente por defecto: la del rubro
 */

const router = require('express').Router();
const pool = require('../db');
const { authenticateToken } = require('../middleware/auth');

// ===== HISTORIAL DE LEADS =====
async function logLeadHistory(leadId, action, fieldName, oldValue, newValue, userId, userName) {
  try {
    await pool.execute(
      'INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [leadId, action, fieldName, String(oldValue ?? ''), String(newValue ?? ''), userId, userName]
    );
  } catch (e) { console.error('Error log history:', e.message); }
}

const FIELD_LABELS = {
  nombre: 'Nombre', telefono: 'Teléfono', modelo: 'Modelo', marca: 'Marca',
  formaPago: 'Forma de Pago', estado: 'Estado', fuente: 'Fuente', notas: 'Observaciones',
  assigned_to: 'Vendedor', equipo: 'Equipo', fecha: 'Fecha', etiqueta: 'Etiqueta', campos: 'Campos'
};
const { getAssignedVendorByBrand, getRoundRobinStatus, resetRoundRobinIndex } = require('../utils/assign');
const { marcaPermitida, marcaDefault, normMarca, crmTenant } = require('../tenancy/settings');
const { fuenteEntrada } = require('../rubros');
const camposLead = require('../utils/camposLead');
const acceso = require('../services/acceso');

// Importar funciones del socket server
let socketFunctions = null;
try {
  socketFunctions = require('../socket-server');
} catch (e) {
  console.log('Socket server not loaded yet');
}

// ============================================
// ESTADOS PROTEGIDOS
// ============================================
const ESTADOS_PROTEGIDOS = ['rechazado_supervisor'];

function validarCambioEstadoLead(estadoActual, nuevoEstado, role, esAutomatico = false) {
  const ROLES_SUPER = ['owner', 'gerente', 'director'];

  if (ESTADOS_PROTEGIDOS.includes(estadoActual)) {
    if (!ROLES_SUPER.includes(role)) {
      return {
        permitido: false,
        error: `El estado "${estadoActual}" es final y solo puede ser modificado por el Owner, Director o Gerente.`
      };
    }
  }

  if (ESTADOS_PROTEGIDOS.includes(nuevoEstado) && !esAutomatico) {
    return {
      permitido: false,
      error: `No se puede cambiar manualmente a "${nuevoEstado}". Este estado solo se asigna automáticamente.`
    };
  }

  return { permitido: true };
}

// Utilidad para mapear
const mapLead = (row) => ({
  ...row,
  vendedor: row.assigned_to ?? null,
});

/**
 * notas_count: notas internas guardadas; notas_sin_leer: notas de OTROS
 * posteriores a la última vez que este usuario abrió las notas del lead
 * (el botón 📝 muestra este número). Solo para los ids pedidos.
 */
async function contarNotas(ids, userId) {
  if (!ids.length) return new Map();
  const marcas = ids.map(() => '?').join(',');
  const [total] = await pool.query(
    `SELECT lead_id, COUNT(*) AS c FROM notas_internas WHERE lead_id IN (${marcas}) GROUP BY lead_id`, ids);
  const [sinLeer] = await pool.query(
    `SELECT ni.lead_id, COUNT(*) AS c
       FROM notas_internas ni
       LEFT JOIN notas_leidas nl ON nl.lead_id = ni.lead_id AND nl.user_id = ?
      WHERE ni.lead_id IN (${marcas}) AND ni.user_id <> ? AND (nl.leido_hasta IS NULL OR ni.timestamp > nl.leido_hasta)
      GROUP BY ni.lead_id`, [userId, ...ids, userId]);
  const out = new Map();
  for (const r of total) out.set(Number(r.lead_id), { notas_count: Number(r.c), notas_sin_leer: 0 });
  for (const r of sinLeer) {
    const x = out.get(Number(r.lead_id)) || { notas_count: 0, notas_sin_leer: 0 };
    x.notas_sin_leer = Number(r.c);
    out.set(Number(r.lead_id), x);
  }
  return out;
}

const leadsQuery = require('../services/leadsQuery');
const POR_PAGINA_MAX = 200;

/**
 * GET /api/leads
 * Sin `pagina`: la lista completa visible (compatibilidad con pantallas que
 * todavía filtran en el navegador). Con `pagina`: paginado y filtrado del lado
 * del servidor ({ leads, total, pagina, por_pagina }); ver services/leadsQuery.js.
 * Cada rol ve solo los leads de su equipo y los sin asignar (services/acceso.js).
 */
router.get('/', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.id;
    const f = await leadsQuery.construir(req.user, req.query);
    const paginado = req.query.pagina !== undefined;
    let rows;
    let total = null;
    let pagina = 1;
    let porPagina = null;
    if (paginado) {
      pagina = Math.max(1, parseInt(req.query.pagina, 10) || 1);
      porPagina = Math.min(POR_PAGINA_MAX, Math.max(1, parseInt(req.query.por_pagina, 10) || 50));
      const [[c]] = await pool.query(`SELECT COUNT(*) AS total FROM leads l WHERE ${f.where}`, f.params);
      total = Number(c.total);
      [rows] = await pool.query(
        `SELECT l.* FROM leads l WHERE ${f.where} ORDER BY ${f.orden} LIMIT ? OFFSET ?`,
        [...f.params, porPagina, (pagina - 1) * porPagina]);
    } else {
      [rows] = await pool.query(`SELECT l.* FROM leads l WHERE ${f.where} ORDER BY ${f.orden}`, f.params);
    }
    const notas = await contarNotas(rows.map((r) => r.id), userId);
    const leads = rows.map((r) => ({ ...mapLead(r), notas_count: 0, notas_sin_leer: 0, ...(notas.get(Number(r.id)) || {}) }));
    if (!paginado) return res.json({ ok: true, leads });
    res.json({ ok: true, leads, total, pagina, por_pagina: porPagina, paginas: Math.max(1, Math.ceil(total / porPagina)) });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    console.error('Error GET /leads:', error);
    res.status(500).json({ error: 'Error al obtener leads' });
  }
});

/**
 * GET /api/leads/exportar → Excel (.xlsx) con los leads que el usuario ve y
 * los mismos filtros que el listado. Dueño, admin, gerente y supervisor
 * (cada uno su alcance). Tope de 50.000 filas por archivo.
 */
const EXPORTAN = ['owner', 'director', 'gerente', 'supervisor'];
const { nowInTz } = require('../tenancy/time');
/** Excel no tiene zona horaria: se escribe la hora local del tenant. */
function horaLocal(v) {
  if (!v) return null;
  const p = nowInTz(undefined, new Date(v));
  const [y, m, d] = p.date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, p.hour, p.minute));
}
const EXPORT_MAX = 50000;
router.get('/exportar', authenticateToken, async (req, res) => {
  if (!EXPORTAN.includes(req.user.role)) {
    return res.status(403).json({ error: 'Solo dueño, admin, gerente o supervisor pueden exportar' });
  }
  let f;
  try {
    f = await leadsQuery.construir(req.user, req.query);
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ error: e.message });
    throw e;
  }
  const [[c]] = await pool.query(`SELECT COUNT(*) AS total FROM leads l WHERE ${f.where}`, f.params);
  if (Number(c.total) > EXPORT_MAX) {
    return res.status(400).json({ error: `Son ${c.total} leads: filtrá por fecha para exportar de a ${EXPORT_MAX.toLocaleString('es-AR')} como máximo` });
  }
  const [rows] = await pool.query(
    `SELECT l.*, u.name AS vendedor_nombre FROM leads l LEFT JOIN users u ON u.id = l.assigned_to
      WHERE ${f.where} ORDER BY ${f.orden}`, f.params);

  const crm = crmTenant();
  const etapas = new Map((crm.etapas || []).map((e) => [e.key, e.label]));
  const etiquetas = new Map((crm.etiquetas || []).map((e) => [e.key, e.label]));
  const fuentes = new Map((crm.fuentes || []).map((e) => [e.key, e.label]));
  const camposExtra = (crm.campos || []).filter((cp) => !cp.columna);
  const item = crm.vocabulario?.item || 'Item';

  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'PymeAtenta';
  const ws = wb.addWorksheet(crm.vocabulario?.leads || 'Leads');
  ws.columns = [
    { header: 'ID', key: 'id', width: 8 },
    { header: 'Alta', key: 'alta', width: 18 },
    { header: 'Nombre', key: 'nombre', width: 28 },
    { header: 'Teléfono', key: 'telefono', width: 18 },
    { header: item, key: 'modelo', width: 26 },
    { header: 'Etapa', key: 'etapa', width: 18 },
    { header: 'Calificación', key: 'etiqueta', width: 14 },
    { header: 'Fuente', key: 'fuente', width: 18 },
    { header: 'Vendedor', key: 'vendedor', width: 22 },
    { header: 'Último cambio de etapa', key: 'cambio', width: 20 },
    { header: 'Para atender', key: 'atender', width: 12 },
    ...camposExtra.map((cp) => ({ header: cp.label, key: `c_${cp.key}`, width: 20 })),
    { header: 'Observaciones', key: 'notas', width: 40 },
  ];
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  for (const l of rows) {
    let campos = l.campos;
    if (typeof campos === 'string') { try { campos = JSON.parse(campos); } catch { campos = {}; } }
    campos = campos || {};
    ws.addRow({
      id: l.id,
      alta: horaLocal(l.created_at),
      nombre: l.nombre,
      telefono: l.telefono,
      modelo: l.modelo,
      etapa: etapas.get(l.estado) || l.estado,
      etiqueta: etiquetas.get(l.etiqueta) || l.etiqueta || '',
      fuente: fuentes.get(l.fuente) || l.fuente,
      vendedor: l.vendedor_nombre || 'Sin asignar',
      cambio: horaLocal(l.last_status_change),
      atender: Number(l.atender_humano) === 1 ? 'Sí' : '',
      ...Object.fromEntries(camposExtra.map((cp) => [`c_${cp.key}`, Array.isArray(campos[cp.key]) ? campos[cp.key].join(', ') : (campos[cp.key] ?? '')])),
      notas: l.notas || '',
    });
  }
  ws.getColumn('alta').numFmt = 'dd/mm/yyyy hh:mm';
  ws.getColumn('cambio').numFmt = 'dd/mm/yyyy hh:mm';
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columns.length } };

  const hoy = nowInTz().date;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="leads-${hoy}.xlsx"`);
  res.setHeader('X-Total-Leads', String(rows.length));
  await wb.xlsx.write(res);
  res.end();
});

// GET estado del round-robin
router.get('/round-robin/status', authenticateToken, async (req, res) => {
  try {
    if (!['owner', 'director', 'gerente'].includes(req.user.role)) {
      return res.status(403).json({ error: 'No autorizado' });
    }

    const status = await getRoundRobinStatus();
    res.json({ ok: true, ...status });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ error: 'Error al obtener estado' });
  }
});

// POST resetear round-robin
router.post('/round-robin/reset', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'owner') {
      return res.status(403).json({ error: 'Solo el owner puede resetear' });
    }

    resetRoundRobinIndex();
    res.json({ ok: true, message: 'Índice round-robin reseteado a 0' });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ error: 'Error al resetear' });
  }
});

// GET distribución de leads
router.get('/distribution', authenticateToken, async (req, res) => {
  try {
    if (!['owner', 'director', 'gerente'].includes(req.user.role)) {
      return res.status(403).json({ error: 'No autorizado' });
    }

    const [distribution] = await pool.execute(`
      SELECT 
        u.id,
        u.name as nombre,
        u.active,
        COUNT(l.id) as total_leads,
        SUM(CASE WHEN l.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY) THEN 1 ELSE 0 END) as leads_30d,
        SUM(CASE WHEN l.created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY) THEN 1 ELSE 0 END) as leads_7d,
        SUM(CASE WHEN l.created_at >= DATE_SUB(NOW(), INTERVAL 1 DAY) THEN 1 ELSE 0 END) as leads_hoy,
        MAX(l.created_at) as ultimo_lead
      FROM users u
      LEFT JOIN leads l ON l.assigned_to = u.id
      WHERE u.role = 'vendedor'
      GROUP BY u.id, u.name, u.active
      ORDER BY u.active DESC, total_leads DESC
    `);

    res.json({ ok: true, distribution });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ error: 'Error al obtener distribución' });
  }
});

// GET leads sin asignar
router.get('/unassigned', authenticateToken, async (req, res) => {
  try {
    if (!['owner', 'director', 'gerente'].includes(req.user.role)) {
      return res.status(403).json({ error: 'No autorizado' });
    }

    const [rows] = await pool.execute(`
      SELECT * FROM leads 
      WHERE marca IS NULL OR assigned_to IS NULL
      ORDER BY created_at DESC
    `);

    const leads = rows.map(mapLead);

    res.json({
      ok: true,
      leads,
      count: leads.length,
      message: `${leads.length} leads sin asignar encontrados`
    });
  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ error: 'Error al obtener leads sin asignar' });
  }
});

// GET un lead (va después de /distribution y /unassigned: si no, /:id las tapa)
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const lead = await acceso.leadAccesible(req, res, req.params.id);
    if (!lead) return;
    const { role, id: userId } = req.user;

    // Si es vendedor y el lead está pendiente de aceptación para ÉL, no mostrar datos
    if (role === 'vendedor' && lead.pending_acceptance && lead.current_offer_to === userId) {
      return res.json({
        ok: true,
        lead: {
          id: lead.id,
          pending_acceptance: true,
          message: 'Debés aceptar este lead para ver los datos'
        }
      });
    }

    // Si es vendedor y el lead no es suyo, no mostrar
    if (role === 'vendedor' && lead.assigned_to !== userId && lead.pending_acceptance) {
      return res.status(403).json({ error: 'No tenés acceso a este lead' });
    }

    res.json({ ok: true, lead: mapLead(lead) });
  } catch (error) {
    console.error('Error GET /leads/:id:', error);
    res.status(500).json({ error: 'Error al obtener lead' });
  }
});

// ============================================
// POST crear lead - CON SISTEMA DE ACEPTACIÓN
// ============================================
router.post('/', authenticateToken, async (req, res) => {
  try {
    const io = req.app.get('io');

    // Etapas, campos, etiquetas y fuentes salen del rubro del tenant (rubros/index.js)
    const crm = crmTenant();
    const esConcesionaria = crm.rubro === 'concesionaria';
    const {
      nombre,
      telefono,
      modelo = null,
      formaPago = esConcesionaria ? 'Contado' : null,
      infoUsado = '',
      entrega = false,
      fecha = new Date().toISOString().split('T')[0],
      estado = 'nuevo',
      fuente = fuenteEntrada(crm, 'formulario'),
      notas = '',
      vendedor = null,
      assigned_to = null
    } = req.body;

    let campos;
    let etiqueta;
    try {
      campos = camposLead.mezclarCampos(crm, null, req.body.campos);
      etiqueta = camposLead.validarEtiqueta(crm, req.body.etiqueta) ?? null;
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    // Obligatorios: nombre, teléfono y los campos marcados como requeridos en
    // el rubro (en concesionaria, el modelo)
    const faltanCampos = camposLead.faltantes(crm, { modelo, formaPago, infoUsado, entrega, campos });
    if (!nombre || !telefono || faltanCampos.length) {
      const faltan = [!nombre && 'nombre', !telefono && 'teléfono', ...faltanCampos].filter(Boolean);
      return res.status(400).json({
        error: `Faltan datos obligatorios: ${faltan.join(', ')}`,
        details: Object.fromEntries(faltan.map((f) => [f, 'requerido'])),
      });
    }
    if (!crm.etapas.some((e) => e.key === estado)) {
      return res.status(400).json({ error: `Etapa inválida: "${estado}"` });
    }

    // Sin marca -> la default del tenant; con marca, tiene que estar habilitada
    const marca = req.body.marca ? normMarca(req.body.marca) : marcaDefault();
    if (req.body.marca && !marcaPermitida(req.body.marca)) {
      return res.status(400).json({ error: 'Marca inválida' });
    }

    if (ESTADOS_PROTEGIDOS.includes(estado)) {
      return res.status(400).json({
        error: `No se puede crear un lead con estado "${estado}".`
      });
    }

    // Determinar vendedor asignado
    // sin_asignar: true → queda sin vendedor a propósito (no se reparte)
    let finalAssignedTo = assigned_to || vendedor;
    // (los leads del bot entran por /webhooks; acá siempre se valida a quién se asigna)
    if (finalAssignedTo) {
      const ids = await acceso.idsVisibles(req.user);
      if (ids !== null && !ids.has(Number(finalAssignedTo))) {
        return res.status(403).json({ error: 'No tenés permisos para asignar a este vendedor' });
      }
      const [[destino]] = await pool.execute('SELECT id, active FROM users WHERE id = ?', [finalAssignedTo]);
      if (!destino || !destino.active) {
        return res.status(400).json({ error: 'El vendedor elegido no existe o está dado de baja' });
      }
    } else if (req.body.sin_asignar === true && req.user.role !== 'vendedor') {
      finalAssignedTo = null;
    } else {
      if (req.user.role === 'vendedor') {
        finalAssignedTo = req.user.id;
      } else {
        // Mismo reparto que los leads que entran solos (services/asignacion.js)
        try {
          const r = await require('../services/asignacion').elegirVendedor({ fuente });
          finalAssignedTo = r.userId;
          console.log(`📊 Alta manual sin vendedor -> ${finalAssignedTo ?? 'sin asignar'} (${r.motivo})`);
        } catch (assignError) {
          console.error('Error en asignación:', assignError);
          return res.status(500).json({ error: 'No se pudo elegir un vendedor, probá de nuevo o elegilo a mano' });
        }
      }
    }

    // Asignación directa (sin sistema de aceptación)
    const assignedTo = finalAssignedTo;
    console.log(`📅 Lead asignado directamente a vendedor ${assignedTo || 'ninguno'}`);

    // Anti-duplicado: verificar si ya existe un lead con este teléfono en los últimos 5 minutos
    const cleanTel = telefono.replace(/\D/g, '').slice(-10);
    const [recentDuplicates] = await pool.execute(
      `SELECT id, nombre, created_at FROM leads 
       WHERE REPLACE(REPLACE(REPLACE(telefono, '+', ''), '-', ''), ' ', '') LIKE ? 
       AND created_at >= DATE_SUB(NOW(), INTERVAL 5 MINUTE)
       LIMIT 1`,
      [`%${cleanTel}`]
    );

    if (recentDuplicates.length > 0) {
      console.log(`⚠️ Lead duplicado detectado: tel ${telefono} ya existe como lead #${recentDuplicates[0].id} (creado ${recentDuplicates[0].created_at})`);
      return res.status(409).json({
        error: 'Lead duplicado',
        message: `Ya existe un lead con este teléfono creado hace menos de 5 minutos (Lead #${recentDuplicates[0].id}: ${recentDuplicates[0].nombre})`,
        existingLeadId: recentDuplicates[0].id
      });
    }

    // Crear el lead con asignación directa
    const [result] = await pool.execute(`
      INSERT INTO leads (
        nombre, telefono, modelo, marca, formaPago, estado, etiqueta, fuente, notas, campos,
        assigned_to, infoUsado, entrega, fecha, created_at, created_by,
        pending_acceptance, assigned_at
      ) 
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, FALSE, ${assignedTo ? 'NOW()' : 'NULL'})
    `, [
      nombre, telefono, modelo, marca, formaPago, estado, etiqueta, fuente, notas,
      campos ? JSON.stringify(campos) : null,
      assignedTo, infoUsado, !!entrega, fecha, req.user.id
    ]);

    const leadId = result.insertId;
    const [rows] = await pool.execute('SELECT * FROM leads WHERE id = ?', [leadId]);
    const lead = rows[0];

    // Notificar al vendedor asignado
    if (assignedTo && io) {
      const sockets = require('../socket-server');
      if (sockets && sockets.emitToUser) {
        sockets.emitToUser(io, assignedTo, 'notification', {
          type: 'lead_assigned',
          title: '🔔 NUEVO LEAD ASIGNADO',
          message: `Se te asignó un nuevo lead: ${nombre}`,
          leadId: lead.id,
          sound: true,
          timestamp: new Date().toISOString()
        });

      }
    }

    console.log('✅ Lead creado:', leadId, assignedTo ? `(asignado a ${assignedTo})` : '(sin asignar)');
    await logLeadHistory(leadId, 'creacion', null, null, 'Lead creado', req.user?.id, req.user?.name || 'Sistema');

    res.json({ ok: true, lead: mapLead(lead) });
  } catch (error) {
    console.error('❌ Error POST /leads:', error);
    res.status(500).json({ error: 'Error al crear lead', message: error.message });
  }
});

// ============================================
// POST Aceptar lead
// ============================================
router.post('/:id/accept', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    const io = req.app.get('io');

    // "vencida" se calcula en MySQL contra NOW(), no en Node (zona horaria)
    const [rows] = await pool.execute(
      'SELECT *, (acceptance_expires_at IS NOT NULL AND acceptance_expires_at < NOW()) AS oferta_vencida FROM leads WHERE id = ?', [id]);

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Lead no encontrado' });
    }

    const lead = rows[0];

    // Verificar que el lead está ofrecido a este usuario
    if (lead.current_offer_to !== userId) {
      return res.status(403).json({ error: 'Este lead no está disponible para vos' });
    }

    // Verificar que no expiró
    if (Number(lead.oferta_vencida)) {
      return res.status(400).json({ error: 'La oferta expiró' });
    }

    // Aceptar el lead
    await pool.execute(`
      UPDATE leads 
      SET pending_acceptance = FALSE,
          current_offer_to = NULL,
          acceptance_expires_at = NULL,
          assigned_to = ?,
          accepted_at = NOW()
      WHERE id = ?
    `, [userId, id]);

    // Registrar en log
    try {
      await pool.execute(`
        INSERT INTO lead_acceptance_log (lead_id, user_id, action)
        VALUES (?, ?, 'accepted')
      `, [id, userId]);
    } catch (e) {
      // Ignorar si la tabla no existe
    }

    const [updatedRows] = await pool.execute('SELECT * FROM leads WHERE id = ?', [id]);
    const updatedLead = updatedRows[0];

    // Avisar a quienes pueden ver el lead (el vendedor, su supervisor, gerente y admins)
    if (io) await acceso.emitLead('lead:updated', mapLead(updatedLead));

    console.log(`✅ Lead ${id} aceptado por vendedor ${userId}`);

    res.json({
      ok: true,
      lead: mapLead(updatedLead),
      message: '✅ Lead aceptado! Ya podés ver los datos del cliente.'
    });

  } catch (error) {
    console.error('Error aceptando lead:', error);
    res.status(500).json({ error: 'Error al aceptar lead' });
  }
});

// ============================================
// POST Rechazar lead
// ============================================
router.post('/:id/reject', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    const io = req.app.get('io');

    const [rows] = await pool.execute('SELECT * FROM leads WHERE id = ?', [id]);

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Lead no encontrado' });
    }

    const lead = rows[0];

    if (lead.current_offer_to !== userId) {
      return res.status(403).json({ error: 'Este lead no está disponible para vos' });
    }

    // Registrar rechazo
    try {
      await pool.execute(`
        INSERT INTO lead_acceptance_log (lead_id, user_id, action)
        VALUES (?, ?, 'rejected')
      `, [id, userId]);
    } catch (e) {
      // Ignorar
    }

    // Obtener intentos anteriores
    let attempts = [];
    try {
      attempts = lead.acceptance_attempts ? JSON.parse(lead.acceptance_attempts) : [];
    } catch (e) {
      attempts = [];
    }

    if (!attempts.includes(userId)) {
      attempts.push(userId);
    }

    // Buscar siguiente vendedor del equipo
    const [[currentUser]] = await pool.execute(
      'SELECT reportsTo FROM users WHERE id = ?',
      [userId]
    );

    const supervisorId = currentUser?.reportsTo;

    let teamVendors = [];
    if (supervisorId) {
      const [vendors] = await pool.execute(`
        SELECT id, name FROM users 
        WHERE role = 'vendedor' AND active = TRUE AND reportsTo = ?
        ORDER BY id
      `, [supervisorId]);
      teamVendors = vendors;
    }

    if (teamVendors.length === 0) {
      const [vendors] = await pool.execute(`
        SELECT id, name FROM users 
        WHERE role = 'vendedor' AND active = TRUE
        ORDER BY id
      `);
      teamVendors = vendors;
    }

    const availableVendors = teamVendors.filter(v => !attempts.includes(v.id));

    let nextVendor = null;
    if (availableVendors.length > 0) {
      nextVendor = availableVendors[0];
    } else if (teamVendors.length > 0) {
      // Todos rechazaron, volver al primero
      attempts = [];
      nextVendor = teamVendors[0];
    }

    if (nextVendor) {
      const newExpires = new Date(Date.now() + 10 * 60 * 1000); // solo para el aviso al vendedor

      await pool.execute(`
        UPDATE leads
        SET acceptance_attempts = ?,
            current_offer_to = ?,
            acceptance_expires_at = NOW() + INTERVAL 10 MINUTE
        WHERE id = ?
      `, [JSON.stringify(attempts), nextVendor.id, id]);

      // Notificar al siguiente vendedor
      if (io) {
        const sockets = require('../socket-server');
        if (sockets && sockets.emitToUser) {
          sockets.emitToUser(io, nextVendor.id, 'lead:offer', {
            leadId: lead.id,
            expiresAt: newExpires.toISOString(),
            timeoutMinutes: 10,
            message: '🔔 NUEVO LEAD DISPONIBLE',
            timestamp: new Date().toISOString()
          });

          sockets.emitToUser(io, nextVendor.id, 'notification', {
            type: 'lead_offer',
            title: '🔔 NUEVO LEAD DISPONIBLE',
            message: 'Tenés 10 minutos para aceptar',
            leadId: lead.id,
            requiresAction: true,
            sound: true,
            timestamp: new Date().toISOString()
          });
        }
      }

      console.log(`➡️ Lead ${id} pasado a vendedor ${nextVendor.id}`);
    }

    res.json({ ok: true, message: 'Lead rechazado, pasando al siguiente vendedor' });

  } catch (error) {
    console.error('Error rechazando lead:', error);
    res.status(500).json({ error: 'Error al rechazar lead' });
  }
});

// ============================================
// GET Ofertas pendientes para el usuario actual
// ============================================
router.get('/pending-offers/me', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.id;

    const [rows] = await pool.execute(`
      SELECT id, acceptance_expires_at 
      FROM leads 
      WHERE current_offer_to = ? 
        AND pending_acceptance = TRUE
        AND acceptance_expires_at > NOW()
    `, [userId]);

    res.json({
      ok: true,
      offers: rows.map(r => ({
        leadId: r.id,
        expiresAt: r.acceptance_expires_at
      }))
    });

  } catch (error) {
    console.error('Error:', error);
    res.status(500).json({ error: 'Error al obtener ofertas' });
  }
});

// PUT actualizar lead
router.put('/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const updates = { ...(req.body || {}) };

    // Algunas pantallas mandan "observaciones" en vez de "notas"
    if (updates.observaciones !== undefined && updates.notas === undefined) {
      updates.notas = updates.observaciones;
    }
    delete updates.observaciones;
    if (updates.notas !== undefined && updates.notas !== null) {
      updates.notas = String(updates.notas);
    }

    console.log(`📝 PUT /leads/${id} - Usuario: ${req.user.id} (${req.user.role})`);
    console.log(`📝 Updates recibidos:`, JSON.stringify(updates));

    const [currentLead] = await pool.execute('SELECT * FROM leads WHERE id = ?', [id]);

    if (currentLead.length === 0) {
      console.log(`❌ Lead ${id} no encontrado`);
      return res.status(404).json({ error: 'Lead no encontrado' });
    }

    const leadActual = currentLead[0];
    if (!(await acceso.puedeVer(req.user, leadActual))) {
      return res.status(403).json({ error: 'No tenés acceso a este lead' });
    }

    // Validar estados protegidos
    if (updates.estado && updates.estado !== leadActual.estado) {
      const validacion = validarCambioEstadoLead(
        leadActual.estado,
        updates.estado,
        req.user.role,
        false
      );

      if (!validacion.permitido) {
        return res.status(403).json({ error: validacion.error });
      }
    }

    if (ESTADOS_PROTEGIDOS.includes(leadActual.estado) && !['owner', 'gerente', 'director'].includes(req.user.role)) {
      return res.status(403).json({
        error: `Este lead está en estado "${leadActual.estado}" y no puede ser modificado.`
      });
    }

    const allowedFields = [
      'nombre', 'telefono', 'modelo', 'marca', 'formaPago', 'estado', 'etiqueta',
      'fuente', 'notas', 'assigned_to', 'vendedor', 'infoUsado', 'entrega', 'fecha'
    ];

    // Multi-rubro: etapa válida para el tenant, etiqueta y campos personalizados
    const crm = crmTenant();
    if (updates.estado && updates.estado !== leadActual.estado && !crm.etapas.some((e) => e.key === updates.estado)) {
      return res.status(400).json({ error: `Etapa inválida: "${updates.estado}"` });
    }
    let camposNuevos;
    try {
      if (updates.etiqueta !== undefined) updates.etiqueta = camposLead.validarEtiqueta(crm, updates.etiqueta);
      if (updates.campos !== undefined) {
        camposNuevos = camposLead.mezclarCampos(crm, leadActual.campos, updates.campos);
      }
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    // Cambiar la marca solo asigna vendedor si el lead no tenía (antes lo reasignaba siempre)
    if (updates.marca && !updates.vendedor && !updates.assigned_to && !leadActual.assigned_to) {
      try {
        const autoVendor = await getAssignedVendorByBrand(updates.marca);
        if (autoVendor) {
          updates.assigned_to = autoVendor;
        }
      } catch (error) {
        console.error('Error en auto-asignación:', error);
      }
    }

    if (Object.prototype.hasOwnProperty.call(updates, 'vendedor') ||
      Object.prototype.hasOwnProperty.call(updates, 'assigned_to')) {

      const newVendorId = updates.vendedor || updates.assigned_to;

      if (newVendorId !== null && newVendorId !== undefined &&
          Number(newVendorId) !== Number(leadActual.assigned_to)) {
        const ids = await acceso.idsVisibles(req.user);
        if (ids !== null && !ids.has(Number(newVendorId))) {
          return res.status(403).json({ error: 'No tenés permisos para asignar a este vendedor' });
        }
        const [[destino]] = await pool.execute('SELECT id, active FROM users WHERE id = ?', [newVendorId]);
        if (!destino || !destino.active) {
          return res.status(400).json({ error: 'El vendedor elegido no existe o está dado de baja' });
        }
      }
    }

    const setClause = [];
    const values = [];

    for (const [key, value] of Object.entries(updates)) {
      if (!allowedFields.includes(key)) continue;

      // Si el front manda el lead completo, ignorar lo que no cambió
      const col = key === 'vendedor' ? 'assigned_to' : key;
      if (key !== 'notas' && String(leadActual[col] ?? '') === String(value ?? '')) continue;

      if (key === 'marca' && !marcaPermitida(value)) {
        return res.status(400).json({ error: 'Marca inválida' });
      }

      const fieldName = key === 'vendedor' ? 'assigned_to' : key;
      setClause.push(`${fieldName} = ?`);
      values.push(value === undefined ? null : value);
    }

    if (camposNuevos !== undefined &&
        JSON.stringify(camposNuevos) !== JSON.stringify(camposLead.parseCampos(leadActual.campos))) {
      setClause.push('campos = ?');
      values.push(camposNuevos ? JSON.stringify(camposNuevos) : null);
    }

    // Fecha del último cambio de etapa (filtros por fecha, metas y reportes)
    if (updates.estado && updates.estado !== leadActual.estado) setClause.push('last_status_change = NOW()');

    // "Para atender" (derivado por el bot): se limpia al marcarlo atendido o al moverlo de etapa
    const atendido = updates.atender_humano === false || updates.atender_humano === 0 ||
      (updates.estado && updates.estado !== leadActual.estado);
    if (Number(leadActual.atender_humano) === 1 && atendido) {
      setClause.push('atender_humano = 0', 'atender_motivo = NULL', 'atender_desde = NULL');
    }

    if (setClause.length === 0) {
      // Nada cambió: no es un error
      return res.json({ ok: true, lead: mapLead(leadActual) });
    }

    values.push(id);

    // Log changes to history
    const [beforeRows] = await pool.execute('SELECT * FROM leads WHERE id = ?', [id]);
    const beforeLead = beforeRows[0];

    try {
      await pool.execute(
        `UPDATE leads SET ${setClause.join(', ')}, updated_at = NOW() WHERE id = ?`,
        values
      );
    } catch (e) {
      // Base clonada sin columna updated_at: guardar igual
      if (e.code === 'ER_BAD_FIELD_ERROR' && /updated_at/.test(e.message)) {
        console.warn('⚠️ leads.updated_at no existe — guardando sin esa columna');
        await pool.execute(`UPDATE leads SET ${setClause.join(', ')} WHERE id = ?`, values);
      } else {
        throw e;
      }
    }

    const [rows] = await pool.execute('SELECT * FROM leads WHERE id = ?', [id]);
    const afterLead = rows[0];

    let userName = req.user?.name;
    if (!userName && req.user?.id) {
      try { const [u] = await pool.execute('SELECT name FROM users WHERE id = ?', [req.user.id]); userName = u[0]?.name; } catch (e) { }
    }

    const trackFields = ['nombre', 'telefono', 'modelo', 'marca', 'formaPago', 'estado', 'etiqueta', 'fuente', 'notas', 'assigned_to'];
    for (const field of trackFields) {
      if (String(beforeLead[field] || '') !== String(afterLead[field] || '')) {
        let oldVal = beforeLead[field];
        let newVal = afterLead[field];
        if (field === 'assigned_to' && (oldVal || newVal)) {
          try {
            if (oldVal) { const [u] = await pool.execute('SELECT name FROM users WHERE id = ?', [oldVal]); oldVal = u[0]?.name || oldVal; }
            if (newVal) { const [u] = await pool.execute('SELECT name FROM users WHERE id = ?', [newVal]); newVal = u[0]?.name || newVal; }
          } catch (e) { }
        }
        const etiquetaCampo = crm.campos.find((c) => c.columna === field)?.label || FIELD_LABELS[field] || field;
        await logLeadHistory(id, 'cambio', etiquetaCampo, oldVal, newVal, req.user?.id || null, userName || 'Sistema');
      }
    }

    if (camposNuevos !== undefined) {
      const antes = camposLead.parseCampos(beforeLead.campos) || {};
      const despues = camposLead.parseCampos(afterLead.campos) || {};
      for (const c of crm.campos.filter((x) => !x.columna)) {
        if (String(antes[c.key] ?? '') !== String(despues[c.key] ?? '')) {
          await logLeadHistory(id, 'cambio', c.label, antes[c.key], despues[c.key], req.user?.id || null, userName || 'Sistema');
        }
      }
    }

    // El aviso en tiempo real (lead:updated) lo manda el middleware de server.js
    // solo a quienes pueden ver el lead; `res.locals.leadAntes` avisa al asignado anterior.
    res.locals.leadAntes = beforeLead;
    res.json({ ok: true, lead: mapLead(afterLead) });
  } catch (error) {
    console.error('❌ Error PUT /leads/:id:', error);
    res.status(500).json({ error: 'Error al actualizar lead', detalle: error.code || error.message });
  }
});

// POST reactivar lead (solo owner)
router.post('/:id/reactivar', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const { role } = req.user;
  const { nuevo_estado, motivo } = req.body;

  if (role !== 'owner') {
    return res.status(403).json({ error: 'Solo el Owner puede reactivar leads rechazados' });
  }

  try {
    const [leads] = await pool.execute('SELECT * FROM leads WHERE id = ?', [id]);

    if (leads.length === 0) {
      return res.status(404).json({ error: 'Lead no encontrado' });
    }

    const lead = leads[0];

    if (!ESTADOS_PROTEGIDOS.includes(lead.estado)) {
      return res.status(400).json({ error: 'Este lead no está en estado rechazado' });
    }

    if (!nuevo_estado) {
      return res.status(400).json({ error: 'Debe especificar el nuevo estado' });
    }

    if (ESTADOS_PROTEGIDOS.includes(nuevo_estado)) {
      return res.status(400).json({ error: 'No se puede reactivar a un estado de rechazo' });
    }

    const timestamp = new Date().toISOString();
    const notaReactivacion = `\n[${timestamp}] REACTIVADO por Owner desde "${lead.estado}": ${motivo || 'Sin motivo'}`;

    await pool.execute(`
      UPDATE leads 
      SET estado = ?, last_status_change = NOW(),
          notas = CONCAT(IFNULL(notas, ''), ?),
          updated_at = NOW()
      WHERE id = ?
    `, [nuevo_estado, notaReactivacion, id]);

    const [leadActualizado] = await pool.execute('SELECT * FROM leads WHERE id = ?', [id]);

    res.json({
      ok: true,
      mensaje: `Lead reactivado a "${nuevo_estado}"`,
      lead: mapLead(leadActualizado[0])
    });

  } catch (error) {
    console.error('Error al reactivar lead:', error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// DELETE eliminar lead
router.delete('/:id', authenticateToken, async (req, res) => {
  try {
    if (!acceso.BORRAN.includes(req.user.role)) {
      return res.status(403).json({ error: 'Solo el dueño o un admin pueden eliminar leads' });
    }
    const lead = await acceso.leadAccesible(req, res, req.params.id);
    if (!lead) return;

    if (ESTADOS_PROTEGIDOS.includes(lead.estado) && req.user.role !== 'owner') {
      return res.status(403).json({ error: `No se puede eliminar un lead en estado "${lead.estado}".` });
    }

    await pool.execute('DELETE FROM leads WHERE id = ?', [lead.id]);
    console.log(`🗑️ Lead #${lead.id} eliminado por ${req.user.email} (${req.user.role})`);
    res.json({ ok: true, message: 'Lead eliminado' });
  } catch (error) {
    console.error('Error DELETE /leads/:id:', error);
    res.status(500).json({ error: 'Error al eliminar lead' });
  }
});

// GET historial de un lead
router.get('/:id/history', authenticateToken, async (req, res) => {
  try {
    if (!(await acceso.leadAccesible(req, res, req.params.id))) return;
    const [rows] = await pool.execute(
      'SELECT * FROM lead_history WHERE lead_id = ? ORDER BY created_at DESC',
      [req.params.id]
    );
    res.json({ ok: true, history: rows });
  } catch (error) {
    console.error('Error GET history:', error);
    res.status(500).json({ error: 'Error al obtener historial' });
  }
});

module.exports = router;
