/**
 * ============================================
 * SOCKET SERVER v2 - SISTEMA DE ACEPTACIÓN
 * ============================================
 * NUEVO FLUJO:
 * - Lead nuevo → Vendedor recibe oferta (no ve datos)
 * - 10 min para aceptar → Si no acepta, pasa al siguiente
 * - Solo en horario laboral (9:30 - 19:30)
 * - Si todos rechazan, vuelve al primero
 *
 * MULTI-TENANT:
 * - Handshake: auth = { token, tenant: <slug> }. El tid del token tiene que
 *   ser el del tenant. Cada socket entra a tenant:<id> y tenant:<id>:user:<uid>.
 * - Todos los handlers corren dentro del contexto del tenant del socket.
 * - Ningún evento sale a otro tenant (emitTenant / socket.to(room)).
 * - Presencia separada por tenant (los user ids se repiten entre bases).
 */

const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const {
  runWithTenant, currentTenant, requireTenant, emitTenant, emitTenantUser,
  tenantRoom, userRoom, setIO, everyTenant, nowInTz, registry,
} = require('./tenancy');
const { findTenant } = require('./tenancy/middleware');

// Almacenamiento en memoria
const connectedUsers = new Map(); // socket.id -> datos (incluye tenantId)
const userSessions = new Map();   // "<tenantId>:<userId>" -> Set(socket.id)
const activityLog = [];

/** Clave de sesión de un usuario dentro del tenant actual. */
const sessionKey = (userId, tenantId = requireTenant('presencia').id) => `${tenantId}:${userId}`;

/** Tenant del socket (versión más reciente del registro, si está en caché). */
const tenantOf = (socket) => registry.peekById(socket.data.tenant.id) || socket.data.tenant;

/** Envuelve un handler para que corra en el contexto del tenant del socket. */
const enTenant = (socket, fn) => (...args) => runWithTenant(tenantOf(socket), () => fn(...args));

// Configuración
const ACCEPTANCE_TIMEOUT_MINUTES = 10;
const WORK_HOURS = {
  start: { hour: 9, minute: 30 },
  end: { hour: 19, minute: 30 }
};

/**
 * Verifica si estamos en horario laboral, en la zona horaria del tenant
 * (antes usaba la hora del servidor: en Railway eso es UTC).
 */
function isWorkingHours() {
  const now = nowInTz();
  const currentMinutes = now.hour * 60 + now.minute;
  const startMinutes = WORK_HOURS.start.hour * 60 + WORK_HOURS.start.minute;
  const endMinutes = WORK_HOURS.end.hour * 60 + WORK_HOURS.end.minute;

  // También verificar que sea día de semana (1-5 = Lun-Vie)
  const dayOfWeek = now.weekday;
  const isWeekday = dayOfWeek >= 1 && dayOfWeek <= 5;
  
  return isWeekday && currentMinutes >= startMinutes && currentMinutes <= endMinutes;
}

/**
 * Inicializa el servidor de WebSockets
 */
function initSocketServer(httpServer, pool) {
  const io = new Server(httpServer, {
    cors: {
      origin: true,
      methods: ['GET', 'POST'],
      credentials: true
    },
    pingTimeout: 60000,
    pingInterval: 25000
  });

  setIO(io);

  // Middleware de autenticación: token + tenant
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth.token;
      if (!token) {
        return next(new Error('Autenticación requerida'));
      }

      const slug = String(
        socket.handshake.auth.tenant || socket.handshake.auth.slug ||
        socket.handshake.query?.tenant || socket.handshake.headers['x-tenant'] || ''
      ).trim().toLowerCase();
      if (!slug) return next(new Error('Falta el tenant'));

      const tenant = await findTenant(slug);
      if (!tenant || tenant.estado === 'baja') return next(new Error('Tenant inexistente'));
      if (tenant.estado === 'suspendido') return next(new Error('Cuenta suspendida, contactá a Alluma CRM'));

      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      if (Number(decoded.tid) !== Number(tenant.id)) {
        return next(new Error('Token de otra cuenta: volvé a iniciar sesión'));
      }

      // Usuario desactivado (o borrado) después de recibir el token: no conecta
      const uid = decoded.id || decoded.uid;
      const [filas] = await new Promise((resolve, reject) =>
        runWithTenant(tenant, () => pool.query('SELECT active, name, role_id, bloqueado, UNIX_TIMESTAMP(sesiones_desde) AS sesiones_ts FROM users WHERE id = ? LIMIT 1', [uid]).then(resolve, reject)));
      if (!filas.length || !filas[0].active) return next(new Error('Usuario desactivado'));
      const problema = require('./services/accesos').problemaSesion(filas[0], decoded);
      if (problema) return next(new Error(problema.error));

      socket.data.tenant = tenant;
      // Sesión de soporte ("entrar como owner" desde el panel superadmin):
      // no se registra en user_sessions para no contar como uso del cliente.
      socket.data.impersonado = !!decoded.imp;
      socket.userId = decoded.id || decoded.userId;
      socket.userName = decoded.name || decoded.email || `usuario ${decoded.id}`;
      socket.userRole = filas[0].role_id; // id del rol (informativo; los permisos se validan en la API)
      
      next();
    } catch (err) {
      console.error('Socket auth error:', err.message);
      next(new Error('Token inválido'));
    }
  });

  io.on('connection', (socket) => runWithTenant(tenantOf(socket), () => {
    const { userId, userName, userRole } = socket;
    const tid = socket.data.tenant.id;
    const room = tenantRoom(tid);
    console.log(`✅ Usuario conectado: ${userName} (ID: ${userId}, rol ${userRole}, tenant: ${socket.data.tenant.slug})`);

    socket.join(room);
    socket.join(userRoom(tid, userId));

    handleUserConnect(socket, io, pool);

    // ===== EVENTOS DE LEADS =====
    // (los reenvíos van solo a los demás sockets del mismo tenant)

    // lead:created / lead:updated / lead:deleted los emite el servidor (solo a
    // quienes pueden ver el lead) después de guardar: no se reenvían eventos
    // mandados por un cliente, que podrían ser falsos.

    // ===== NUEVO: ACEPTAR LEAD =====
    socket.on('lead:accept', enTenant(socket, async ({ leadId } = {}) => {
      console.log(`✅ Usuario ${userId} aceptó lead ${leadId}`);
      await handleLeadAcceptance(io, pool, leadId, userId, 'accepted');
    }));

    // ===== NUEVO: RECHAZAR LEAD =====
    socket.on('lead:reject', enTenant(socket, async ({ leadId } = {}) => {
      console.log(`❌ Usuario ${userId} rechazó lead ${leadId}`);
      await handleLeadAcceptance(io, pool, leadId, userId, 'rejected');
    }));

    // ===== EVENTOS DE PRESENCIA =====

    socket.on('presence:heartbeat', enTenant(socket, () => {
      updateUserActivity(userId);
    }));

    socket.on('presence:active', enTenant(socket, () => {
      updateUserPresence(socket, io, 'active');
    }));

    socket.on('presence:idle', enTenant(socket, () => {
      updateUserPresence(socket, io, 'idle');
    }));

    // ===== EVENTOS DE ALERTAS =====

    // alert:send / alert:broadcast tampoco se reenvían: las alertas se crean con
    // POST /api/alertas, que valida quién manda a quién.

    // ===== DESCONEXIÓN =====

    socket.on('disconnect', enTenant(socket, (reason) => {
      console.log(`❌ Usuario desconectado: ${userName} (Razón: ${reason})`);
      handleUserDisconnect(socket, io, pool);
    }));
  }));

  // Iniciar el checker de timeouts de aceptación
  startAcceptanceChecker(io, pool);

  return io;
}

// ============================================
// SISTEMA DE ACEPTACIÓN DE LEADS
// ============================================

/**
 * Ofrece un lead a un vendedor específico
 */
async function offerLeadToVendor(io, pool, lead, vendorId) {
  // Para avisarle al vendedor (instante absoluto, no depende de zonas horarias)
  const expiresAt = new Date(Date.now() + ACCEPTANCE_TIMEOUT_MINUTES * 60 * 1000);

  // El vencimiento se calcula en MySQL (NOW() + INTERVAL) porque el checker
  // lo compara con NOW(): así no depende de la zona horaria del proceso.
  await pool.execute(`
    UPDATE leads
    SET pending_acceptance = TRUE,
        current_offer_to = ?,
        acceptance_expires_at = NOW() + INTERVAL ? MINUTE
    WHERE id = ?
  `, [vendorId, ACCEPTANCE_TIMEOUT_MINUTES, lead.id]);

  // Registrar en log
  try {
    await pool.execute(`
      INSERT INTO lead_acceptance_log (lead_id, user_id, action)
      VALUES (?, ?, 'offered')
    `, [lead.id, vendorId]);
  } catch (e) {
    console.log('lead_acceptance_log table might not exist yet');
  }

  // Enviar notificación al vendedor
  emitToUser(io, vendorId, 'lead:offer', {
    leadId: lead.id,
    expiresAt: expiresAt.toISOString(),
    timeoutMinutes: ACCEPTANCE_TIMEOUT_MINUTES,
    message: '🔔 NUEVO LEAD DISPONIBLE',
    timestamp: new Date().toISOString()
  });

  // También enviar notificación push
  emitToUser(io, vendorId, 'notification', {
    type: 'lead_offer',
    title: '🔔 NUEVO LEAD DISPONIBLE',
    message: `Tenés ${ACCEPTANCE_TIMEOUT_MINUTES} minutos para aceptar`,
    leadId: lead.id,
    expiresAt: expiresAt.toISOString(),
    requiresAction: true,
    sound: true,
    timestamp: new Date().toISOString()
  });

  console.log(`📨 Lead ${lead.id} ofrecido a vendedor ${vendorId}, expira en ${ACCEPTANCE_TIMEOUT_MINUTES} min`);
}

/**
 * Maneja la aceptación o rechazo de un lead
 */
async function handleLeadAcceptance(io, pool, leadId, userId, action) {
  try {
    // Obtener el lead
    const [[lead]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [leadId]);
    
    if (!lead) {
      console.log(`Lead ${leadId} no encontrado`);
      return;
    }

    // Verificar que el lead estaba ofrecido a este usuario
    if (lead.current_offer_to !== userId) {
      console.log(`Lead ${leadId} no estaba ofrecido al usuario ${userId}`);
      emitToUser(io, userId, 'lead:offer_expired', {
        leadId,
        message: 'Esta oferta ya no está disponible'
      });
      return;
    }

    // Registrar la acción
    try {
      await pool.execute(`
        INSERT INTO lead_acceptance_log (lead_id, user_id, action)
        VALUES (?, ?, ?)
      `, [leadId, userId, action]);
    } catch (e) {
      // Ignorar si la tabla no existe
    }

    if (action === 'accepted') {
      // ✅ Lead aceptado - asignar al vendedor
      await pool.execute(`
        UPDATE leads 
        SET pending_acceptance = FALSE,
            current_offer_to = NULL,
            acceptance_expires_at = NULL,
            assigned_to = ?,
            accepted_at = NOW(),
            estado = 'nuevo'
        WHERE id = ?
      `, [userId, leadId]);

      // Notificar al vendedor que ahora puede ver el lead
      emitToUser(io, userId, 'lead:accepted_success', {
        leadId,
        message: '✅ Lead aceptado! Ya podés ver los datos del cliente.'
      });

      // Notificar a todos que el lead fue asignado
      const [[updatedLead]] = await pool.execute(`
        SELECT l.*, u.name as vendedor_nombre
        FROM leads l
        LEFT JOIN users u ON l.assigned_to = u.id
        WHERE l.id = ?
      `, [leadId]);

      await require('./services/acceso').emitLead('lead:updated', { ...updatedLead, vendedor: updatedLead.assigned_to ?? null });

      console.log(`✅ Lead ${leadId} aceptado por vendedor ${userId}`);

    } else {
      // ❌ Lead rechazado - pasar al siguiente vendedor
      await passLeadToNextVendor(io, pool, lead, userId);
    }

  } catch (error) {
    console.error('Error en handleLeadAcceptance:', error);
  }
}

/**
 * Pasa el lead al siguiente vendedor del equipo
 * FIX: Asegurar que attempts siempre sea un array
 */
async function passLeadToNextVendor(io, pool, lead, currentUserId) {
  try {
    // Obtener intentos anteriores - FIX: asegurar que sea un array
    let attempts = [];
    try {
      if (lead.acceptance_attempts) {
        const parsed = JSON.parse(lead.acceptance_attempts);
        // Asegurar que sea un array
        attempts = Array.isArray(parsed) ? parsed : [];
      }
    } catch (e) {
      console.log('Error parseando acceptance_attempts, usando array vacío');
      attempts = [];
    }
    
    // Agregar el usuario actual a los intentos (si existe y no está ya)
    if (currentUserId && !attempts.includes(currentUserId)) {
      attempts.push(currentUserId);
    }

    // Obtener el supervisor del vendedor actual
    let supervisorId = null;
    if (currentUserId) {
      const [[currentUser]] = await pool.execute(
        'SELECT reportsTo FROM users WHERE id = ?',
        [currentUserId]
      );
      supervisorId = currentUser?.reportsTo;
    }

    // Buscar el siguiente vendedor del mismo equipo
    let teamVendors = [];
    if (supervisorId) {
      const [vendors] = await pool.execute(`
        SELECT u.id, u.name
        FROM users u
        WHERE ${require('./services/roles').SQL_RECIBE('u')}
          AND u.active = TRUE
          AND u.reportsTo = ?
        ORDER BY u.id
      `, [supervisorId]);
      teamVendors = vendors;
    }

    // Si no hay vendedores en el equipo, buscar cualquier vendedor activo
    if (teamVendors.length === 0) {
      const [vendors] = await pool.execute(`
        SELECT u.id, u.name
        FROM users u
        WHERE ${require('./services/roles').SQL_RECIBE('u')}
          AND u.active = TRUE
        ORDER BY id
      `);
      teamVendors = vendors;
    }

    // Filtrar vendedores que ya rechazaron
    const availableVendors = teamVendors.filter(v => !attempts.includes(v.id));

    let nextVendor = null;

    if (availableVendors.length > 0) {
      // Hay vendedores que aún no recibieron la oferta
      nextVendor = availableVendors[0];
    } else if (teamVendors.length > 0) {
      // Todos rechazaron, volver al primero
      console.log(`🔄 Todos los vendedores rechazaron lead ${lead.id}, volviendo al primero`);
      attempts = []; // Reset attempts
      nextVendor = teamVendors[0];
    }

    if (nextVendor) {
      // Actualizar attempts en el lead
      await pool.execute(`
        UPDATE leads 
        SET acceptance_attempts = ?,
            current_offer_to = NULL,
            acceptance_expires_at = NULL
        WHERE id = ?
      `, [JSON.stringify(attempts), lead.id]);

      // Ofrecer al siguiente vendedor
      const [[updatedLead]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [lead.id]);
      await offerLeadToVendor(io, pool, updatedLead, nextVendor.id);

      console.log(`➡️ Lead ${lead.id} pasado a vendedor ${nextVendor.id} (${nextVendor.name})`);
    } else {
      // No hay vendedores disponibles
      console.log(`⚠️ No hay vendedores disponibles para lead ${lead.id}`);
      
      // Asignar directo al primero que se encuentre
      const [[anyVendor]] = await pool.execute(`
        SELECT u.id FROM users u WHERE ${require('./services/roles').SQL_RECIBE('u')} AND u.active = TRUE LIMIT 1
      `);
      
      if (anyVendor) {
        await pool.execute(`
          UPDATE leads 
          SET pending_acceptance = FALSE,
              current_offer_to = NULL,
              acceptance_expires_at = NULL,
              assigned_to = ?
          WHERE id = ?
        `, [anyVendor.id, lead.id]);
      }
    }

  } catch (error) {
    console.error('Error en passLeadToNextVendor:', error);
  }
}

/**
 * Checker que corre cada 30 segundos para verificar timeouts (en cada tenant activo)
 */
function startAcceptanceChecker(io, pool) {
  console.log(`⏰ Checker de aceptación iniciado (timeout: ${ACCEPTANCE_TIMEOUT_MINUTES} min)`);

  // ACCEPTANCE_CHECK_MS: solo para acortarlo en los tests
  everyTenant('aceptacion', Number(process.env.ACCEPTANCE_CHECK_MS) || 30000, async () => {
    if (!pool) return;
    
    try {
      // Buscar leads con ofertas expiradas
      const [expiredOffers] = await pool.execute(`
        SELECT l.*, u.name as current_vendor_name
        FROM leads l
        LEFT JOIN users u ON l.current_offer_to = u.id
        WHERE l.pending_acceptance = TRUE
          AND l.acceptance_expires_at IS NOT NULL
          AND l.acceptance_expires_at < NOW()
      `);

      for (const lead of expiredOffers) {
        console.log(`⏰ Timeout para lead ${lead.id} (ofrecido a ${lead.current_vendor_name})`);
        
        // Registrar timeout
        try {
          await pool.execute(`
            INSERT INTO lead_acceptance_log (lead_id, user_id, action)
            VALUES (?, ?, 'timeout')
          `, [lead.id, lead.current_offer_to]);
        } catch (e) {
          // Ignorar
        }

        // Notificar al vendedor que perdió la oportunidad
        if (lead.current_offer_to) {
          emitToUser(io, lead.current_offer_to, 'lead:offer_expired', {
            leadId: lead.id,
            message: '⏰ Se acabó el tiempo para aceptar este lead'
          });
        }

        // Pasar al siguiente vendedor
        await passLeadToNextVendor(io, pool, lead, lead.current_offer_to);
      }
    } catch (err) {
      // Silenciar errores si las columnas no existen aún
      if (!err.message.includes('Unknown column')) {
        console.error(`Error en acceptance checker [${currentTenant()?.slug}]:`, err);
      }
    }
  }); // Cada 30 segundos
}

// ============================================
// FUNCIÓN PARA INICIAR OFERTA DE LEAD
// ============================================

/**
 * Inicia el proceso de oferta para un lead nuevo
 * Llamar desde leads.js cuando se crea un lead
 */
async function initiateLeadOffer(io, pool, lead, vendorId) {
  // Solo en horario laboral
  if (!isWorkingHours()) {
    console.log(`📅 Fuera de horario laboral, lead ${lead.id} asignado directamente`);
    return false; // Indica que se debe asignar directo
  }

  // Iniciar oferta
  await offerLeadToVendor(io, pool, lead, vendorId);
  return true; // Indica que se inició el proceso de aceptación
}

// ============================================
// FUNCIONES DE PRESENCIA
// ============================================

async function handleUserConnect(socket, io, pool) {
  const { userId, userName, userRole } = socket;
  const now = new Date();

  const tenantId = socket.data.tenant.id;
  const key = sessionKey(userId, tenantId);

  connectedUsers.set(socket.id, {
    tenantId,
    odUserId: userId,
    odUserName: userName,
    role: userRole,
    connectedAt: now,
    lastActivity: now,
    status: 'active'
  });

  if (!userSessions.has(key)) {
    userSessions.set(key, new Set());
  }
  userSessions.get(key).add(socket.id);

  if (!socket.data.impersonado) await logSessionStart(pool, userId);

  logActivity(userId, 'connected', { socketId: socket.id });

  socket.to(tenantRoom(tenantId)).emit('presence:user_online', {
    odUserId: userId,
    odUserName: userName,
    role: userRole,
    status: 'active',
    connectedAt: now.toISOString()
  });

  socket.emit('presence:users_list', getOnlineUsers());

  // Emit users:online for useRealtime compatibility
  emitTenant('users:online', onlineUserIds());

  // Verificar si hay leads pendientes de aceptación para este usuario
  if (pool) {
    try {
      const [[pendingOffer]] = await pool.execute(`
        SELECT id, acceptance_expires_at 
        FROM leads 
        WHERE current_offer_to = ? 
          AND pending_acceptance = TRUE
          AND acceptance_expires_at > NOW()
        LIMIT 1
      `, [userId]);

      if (pendingOffer) {
        socket.emit('lead:offer', {
          leadId: pendingOffer.id,
          expiresAt: pendingOffer.acceptance_expires_at,
          message: '🔔 NUEVO LEAD DISPONIBLE',
          timeoutMinutes: ACCEPTANCE_TIMEOUT_MINUTES,
          timestamp: new Date().toISOString()
        });
      }
    } catch (err) {
      // Silenciar si las columnas no existen
    }
  }
}

async function handleUserDisconnect(socket, io, pool) {
  const { userId, userName } = socket;
  const userData = connectedUsers.get(socket.id);

  connectedUsers.delete(socket.id);
  const key = sessionKey(userId, socket.data.tenant.id);

  if (userSessions.has(key)) {
    userSessions.get(key).delete(socket.id);

    if (userSessions.get(key).size === 0) {
      userSessions.delete(key);

      if (userData && !socket.data.impersonado) {
        await logSessionEnd(pool, userId, userData.connectedAt);
      }

      emitTenant('presence:user_offline', {
        odUserId: userId,
        odUserName: userName,
        disconnectedAt: new Date().toISOString()
      });

      // Emit users:online for useRealtime compatibility
      emitTenant('users:online', onlineUserIds());

      logActivity(userId, 'disconnected', {});
    }
  }
}

function updateUserPresence(socket, io, status) {
  const userData = connectedUsers.get(socket.id);
  if (userData) {
    userData.status = status;
    userData.lastActivity = new Date();
    
    emitTenant('presence:user_status_changed', {
      odUserId: socket.userId,
      status: status,
      lastActivity: userData.lastActivity.toISOString()
    });
  }
}

function updateUserActivity(userId) {
  userSessions.get(sessionKey(userId))?.forEach(socketId => {
    const userData = connectedUsers.get(socketId);
    if (userData) {
      userData.lastActivity = new Date();
    }
  });
}

/** Ids de usuarios conectados del tenant actual. */
function onlineUserIds() {
  const prefix = `${requireTenant('presencia').id}:`;
  return Array.from(userSessions.keys())
    .filter((k) => k.startsWith(prefix))
    .map((k) => Number(k.slice(prefix.length)));
}

/** Usuarios conectados del tenant actual. */
function getOnlineUsers() {
  const tenantId = requireTenant('getOnlineUsers').id;
  const users = new Map();

  connectedUsers.forEach((data, socketId) => {
    if (data.tenantId !== tenantId) return;
    if (!users.has(data.odUserId) || users.get(data.odUserId).lastActivity < data.lastActivity) {
      users.set(data.odUserId, {
        odUserId: data.odUserId,
        odUserName: data.odUserName,
        role: data.role,
        status: data.status,
        connectedAt: data.connectedAt.toISOString(),
        lastActivity: data.lastActivity.toISOString(),
        sessionsCount: userSessions.get(sessionKey(data.odUserId, tenantId))?.size || 1
      });
    }
  });

  return Array.from(users.values());
}

// ============================================
// FUNCIONES DE ACTIVIDAD Y REPORTES
// ============================================

function logActivity(userId, action, data) {
  activityLog.push({
    tenantId: currentTenant()?.id || null,
    userId,
    action,
    data,
    timestamp: new Date()
  });

  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  while (activityLog.length > 0 && activityLog[0].timestamp < oneDayAgo) {
    activityLog.shift();
  }
}

async function logSessionStart(pool, userId) {
  if (!pool) return;
  
  try {
    await pool.execute(`
      INSERT INTO user_sessions (user_id, session_start, date)
      VALUES (?, NOW(), CURDATE())
    `, [userId]);
  } catch (err) {
    // Ignorar si la tabla no existe
  }
}

async function logSessionEnd(pool, userId, connectedAt) {
  if (!pool) return;
  
  try {
    const durationMinutes = Math.round((Date.now() - connectedAt.getTime()) / 60000);
    
    await pool.execute(`
      UPDATE user_sessions 
      SET session_end = NOW(),
          duration_minutes = ?
      WHERE user_id = ? 
        AND session_end IS NULL
        AND date = CURDATE()
      ORDER BY session_start DESC
      LIMIT 1
    `, [durationMinutes, userId]);
  } catch (err) {
    // Ignorar
  }
}

// ============================================
// UTILIDADES
// ============================================

/** Emite a un usuario del tenant actual (firma vieja: el io se ignora). */
function emitToUser(_io, userId, event, data) {
  emitTenantUser(userId, event, data);
}

// ============================================
// EXPORTS
// ============================================

module.exports = {
  initSocketServer,
  getOnlineUsers,
  emitToUser,
  initiateLeadOffer,
  isWorkingHours,
  ACCEPTANCE_TIMEOUT_MINUTES
};