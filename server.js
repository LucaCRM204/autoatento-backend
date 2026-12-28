/**
 * ============================================
 * SERVER.JS — SANDO CALL (CRM multi-tenant)
 * Con WebSockets en tiempo real
 * + Agente IA (carpeta agent/): eventos, bandeja de aprobación y MCP
 *
 * Multi-tenant: una base por tenant. Cada request a /api resuelve su tenant
 * (header X-Tenant o /api/t/<slug>/...) y corre dentro de ese contexto; db.js
 * usa el pool de ese tenant. Ver MULTITENANT.md.
 * ============================================
 */
const express = require('express');
const http = require('http');
const helmet = require('helmet');
const morgan = require('morgan');
const cors = require('cors');
const compression = require('compression');
const cookieParser = require('cookie-parser');
require('dotenv').config();
// Errores de handlers async -> next(err) (Express 4 no lo hace solo)
require('./utils/asyncErrors');
const errores = require('./services/errores');
errores.instalarProceso();

// Importar socket server
const { initSocketServer } = require('./socket-server');

// Proxy multi-tenant con la misma interfaz que el pool de MySQL de antes
const pool = require('./db');

const { tenantPathRewrite, resolveTenant, publicTenantRouter, requireModulo } = require('./tenancy/middleware');
const { emitTenant, everyTenant, perTenant, nowInTz, startSuspensionWatcher } = require('./tenancy');
const { authenticateToken, requirePermiso, permisoPorMetodo } = require('./middleware/auth');

// Importar rutas
const authRouter = require('./routes/auth');
const leadsRouter = require('./routes/leads');
const activityRouter = require('./routes/activity');
const metasRouter = require('./routes/metas');

let usersRouter;
try {
  usersRouter = require('./routes/users');
} catch (_) {
  usersRouter = null;
}

const app = express();
const server = http.createServer(app);

// Guardar pool en app para usar en rutas (es el proxy: resuelve el tenant en cada query)
app.set('db', pool);

// Proxy (necesario para cookie Secure detrás de Railway/similares)
app.set('trust proxy', 1);

// /api/t/<slug>/... -> /api/... (webhooks externos y MCP). Tiene que ir primero.
app.use(tenantPathRewrite);

app.use(helmet());
// 15 MB: el chat de WhatsApp del CRM manda imágenes en base64
// rawBody solo para el webhook de Meta (la firma se calcula sobre los bytes crudos)
app.use(express.json({ limit: '15mb', verify: (req, _res, buf) => { if (req.originalUrl.startsWith('/api/meta/') || req.originalUrl.startsWith('/api/public/llamador/')) req.rawBody = buf; } }));
app.use(cookieParser());
app.use(compression());
app.use(morgan('dev'));

// CORS: orígenes de CORS_ORIGINS + APP_URL + subdominios y dominios de tenants
// (ver tenancy/urls.js). Sin CORS_ORIGINS se acepta cualquier origen, como antes.
const corsOpts = {
  origin: require('./tenancy/urls').corsOrigin,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-API-Key', 'Accept', 'X-Tenant'],
  exposedHeaders: ['Content-Disposition', 'X-Total-Leads'], // exportar a Excel (nombre del archivo y cantidad)
  optionsSuccessStatus: 200,
};
app.use(cors(corsOpts));
app.options('*', cors(corsOpts));

// Rutas sin tenant
app.get('/api/health', (_req, res) => res.json({ ok: true, ts: new Date().toISOString() }));
app.use('/api/public/leads', require('./routes/publicLeads')); // formulario web, sin login
app.use('/api/meta', require('./routes/metaWebhook')); // formularios de Meta (Lead Ads), firmado por Meta
app.use('/api/errores', require('./routes/errores')); // errores del front (sin login)
app.use('/api/public/agenda', require('./routes/agendaPublica')); // Atiendex: OAuth de Mercado Pago / Google y avisos de pago de señas
app.use('/api/public/llamador', require('./routes/llamadorPublico')); // Llamador IA: avisos firmados del proveedor de voz
app.use('/api/public', publicTenantRouter);

// Panel superadmin de Alluma CRM (login propio, sin tenant)
app.use('/api/superadmin', require('./superadmin/routes'));

// De acá en adelante todo /api corre dentro del contexto de un tenant
app.use('/api', resolveTenant);

// Rutas principales
app.use('/api/auth', authRouter);

// Middleware: avisa en tiempo real los cambios de leads, solo a quienes pueden
// ver cada lead (services/acceso.js). Va después de responder.
const acceso = require('./services/acceso');
// Embudo de ventas (leads, metas, ranking, cotizaciones...): no lo ven las cuentas solo-Atiendex
const ventas = requireModulo('crm_ventas');
for (const r of ['/api/leads', '/api/distribution', '/api/cotizaciones', '/api/notas', '/api/recordatorios', '/api/metas', '/api/ranking']) app.use(r, ventas);
app.use('/api/leads', (req, res, next) => {
  if (req.method === 'GET') return next();
  const originalJson = res.json.bind(res);
  res.json = function (data) {
    const out = originalJson(data);
    if (!req.app.get('io') || res.statusCode >= 400) return out;
    (async () => {
      if (req.method === 'POST' && req.path === '/' && data?.lead && !data?.leads) {
        await acceso.emitLead('lead:created', data.lead);
        // La notificación al asignado la manda POST /leads (solo a ese usuario)
      } else if ((req.method === 'PUT' || req.method === 'PATCH') && data?.lead) {
        await acceso.emitLead('lead:updated', data.lead, { antes: res.locals.leadAntes });
      } else if (req.method === 'DELETE' && /^\/\d+$/.test(req.path)) {
        emitTenant('lead:deleted', parseInt(req.path.slice(1), 10));
      }
    })().catch((err) => console.error('Socket emit error:', err.message));
    return out;
  };
  next();
});

// Ficha del lead y reporte de publicidad: antes del router de leads (si no, GET /:id se come /reporte-publicidad)
app.use('/api/leads', require('./routes/fichaLead'));
// Importar leads desde Excel / CSV (antes del router de leads)
app.use('/api/leads/importar', authenticateToken, require('./routes/importarLeads'));
app.use('/api/leads', leadsRouter);
// Rutas de módulos activables: 403 si el módulo está apagado para el tenant
app.use('/api/presupuestos', requireModulo('presupuestos'), require('./routes/presupuestos'));
// Scoring de ventas (venta -> autorización -> scoring -> pagos), por permisos del rol
app.use('/api/scoring', ventas, requireModulo('scoring'), authenticateToken, require('./routes/scoring'));
app.use('/api/webhooks', require('./routes/webhooks')); // whatsapp-bot y zapier-formularios (emiten sockets internamente)
// Entradas de leads configurables (cada una con su clave y su destino): /api/t/<cuenta>/webhooks/<entrada>
const entradasLeads = require('./routes/entradas');
app.use('/api/webhooks', ventas, entradasLeads.intake);
app.use('/api/entradas', ventas, entradasLeads.admin);
app.use('/api/activity', activityRouter);
// metas y users no tenían auth: ahora piden token (el front ya lo manda)
app.use('/api/metas', requireModulo('metas'), authenticateToken, requirePermiso('metas', 'ver'), metasRouter(pool));
app.use('/api/ranking', requireModulo('ranking'), authenticateToken, require('./routes/ranking'));
app.use('/api/distribution', require('./routes/distribution'));
// Pausar leads de un vendedor y marcas por vendedor
app.use('/api/reparto', ventas, authenticateToken, require('./routes/repartoVendedores'));
app.use('/api/notas', authenticateToken, permisoPorMetodo('seguimiento'), require('./routes/notas'));
app.use('/api/recordatorios', authenticateToken, permisoPorMetodo('seguimiento'), require('./routes/recordatorios'));
app.use('/api/cotizaciones', authenticateToken, permisoPorMetodo('presupuestos'), require('./routes/cotizaciones'));
// Roles y permisos editables por CRM, y la auditoría de la cuenta
app.use('/api/roles', authenticateToken, require('./routes/roles'));
app.use('/api/auditoria', authenticateToken, require('./routes/auditoria'));
app.use('/api/alertas', require('./routes/alertas'));
if (usersRouter) app.use('/api/users', authenticateToken, usersRouter);

// Configuración del CRM del tenant (rubro, etapas, campos, etiquetas, prompts, marca)
app.use('/api/configuracion', require('./routes/configuracion'));
app.use('/api/ia', require('./routes/ia')); // consumo de IA y pedidos de más respuestas (dueño/admin)

// Tareas que supervisores/gerentes asignan a vendedores
app.use('/api/tareas', requireModulo('asignar_tareas'), authenticateToken, permisoPorMetodo('seguimiento', { PUT: 'editar' }), require('./routes/tareas'));

// Chat de WhatsApp de cada lead (lee la base y manda por el bot)
// El indicador de estado lo ven los tenants con el bot o con el chat
const whatsappRouter = require('./routes/whatsapp');
app.get('/api/whatsapp/estado', requireModulo(['chat_whatsapp', 'whatsapp_bot']), (req, res, next) => {
  req.url = '/estado';
  whatsappRouter(req, res, next);
});
app.use('/api/whatsapp', requireModulo('chat_whatsapp'), whatsappRouter);
// Conectar el WhatsApp de la cuenta desde el CRM (por rol, sin contraseña aparte) y link de vinculación
app.use('/api/whatsapp-conexion', requireModulo('whatsapp_bot'), authenticateToken, require('./routes/whatsappConexion'));
app.use('/api/vincular', requireModulo('whatsapp_bot'), require('./routes/vincular'));
// Atiendex: agenda de turnos, clientes, mensajes, métricas y alta
app.use('/api/agenda', requireModulo('agenda'), authenticateToken, require('./routes/agenda'));
// Llamador IA: campañas de llamadas con IA para recuperar leads fríos
app.use('/api/llamador', requireModulo('llamador'), authenticateToken, require('./routes/llamador'));

// Agente IA: bandeja/aprobaciones en /api/agent y servidor MCP en /api/mcp
// (externos: /api/t/<slug>/mcp)
const agent = require('./agent');
agent.mount(app);

// /api inexistente: JSON en castellano (no el HTML de Express)
app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Ruta inexistente' }));
// Errores no atrapados de cualquier ruta: se registran (panel > Errores) y se responde 500
app.use(errores.middleware);

// Ruta raíz
app.get('/', (_req, res) => res.json({
  message: 'Alluma CRM Backend API',
  version: '2.0.0',
  features: ['multi-tenant', 'realtime', 'presence', 'activity-tracking', 'auto-reassignment', 'metas', 'distribucion-ponderada']
}));

// Inicializar WebSockets
const io = initSocketServer(server, pool);
app.set('io', io);

// ============================================
// TAREAS PROGRAMADAS: distribución de leads (por tenant)
// ============================================
const dist = require('./services/distribucion.service');

const MIN = 60 * 1000;

// Cada 15 min: realinea los equipos por si algún cambio de jerarquía
// se escapó (edición directa en la base, deploy a mitad de camino, etc).
// Primer realineado 30s después de arrancar, ya con todo levantado.
everyTenant('distribucion', 15 * MIN, async (t) => {
  const n = await dist.sincronizarTodos();
  if (n) console.log(`⚖️  [${t.slug}] Distribución: ${n} equipos realineados`);
  return n;
}, { firstRunMs: 30 * 1000 });

// Reset del contador "recibidos este mes".
// Se chequea cada hora; corre el día 1 en la zona horaria de cada tenant.
const resetMensual = perTenant('distribucion.resetMensual', () => ({ ultimo: null }));
everyTenant('reset-mensual', 60 * MIN, async (t) => {
  const ahora = nowInTz();
  const estado = resetMensual();
  if (ahora.day !== 1 || estado.ultimo === ahora.monthKey) return;

  estado.ultimo = ahora.monthKey;
  try {
    await dist.resetMensual();
    console.log(`⚖️  [${t.slug}] Distribución: contadores mensuales reseteados`);
  } catch (e) {
    estado.ultimo = null; // que reintente en la próxima hora
    throw e;
  }
});

// Atiendex: mensajes escalonados de la agenda (cada minuto) y recordatorios, señas vencidas,
// lista de espera y "volvé" (cada 5 minutos). Solo las cuentas con el módulo agenda.
if (process.env.NODE_ENV !== 'test' && process.env.AGENDA_JOBS !== '0') {
  const conAgenda = (t) => !!t.modulos?.agenda;
  everyTenant('agenda-cola', MIN, () => require('./services/agenda/cola').procesar(), { filter: conAgenda, concurrency: 4, firstRunMs: 45 * 1000 });
  everyTenant('agenda-ciclo', 5 * MIN, () => require('./services/agenda/recordatorios').ciclo(), { filter: conAgenda, firstRunMs: 60 * 1000 });
}

// Llamador IA: cada minuto disca, reconcilia llamadas y borra grabaciones vencidas (solo cuentas con el módulo)
if (process.env.NODE_ENV !== 'test' && process.env.LLAMADOR_JOBS !== '0') {
  everyTenant('llamador', MIN, () => require('./services/llamador/motor').ciclo(), { filter: (t) => !!t.modulos?.llamador, concurrency: 4, firstRunMs: 50 * 1000 });
}

// Uso mensual por CRM (usuarios activos y leads, para el panel): cada hora
require('./superadmin/uso').startUsoJob();

// Bot de la plataforma: avisos al dueño que quedaron en cola (fuera de horario o con el WhatsApp caído)
if (process.env.NODE_ENV !== 'test') require('./services/casa/avisos').iniciar();

// Aviso por mail si se cae el servidor de los bots o se desconecta un número (VIGIA_MAIL)
if (process.env.NODE_ENV !== 'test') require('./services/vigia').iniciar();

// Guardia de los seis CRMs: rescata lo que entra a los viejos y corre las tareas con hora fija
if (process.env.NODE_ENV !== 'test') require('./services/guardia').iniciar();

// Corta los sockets de tenants suspendidos o de baja (el panel además los
// corta en el momento; esto cubre cambios hechos en otra instancia o en la base)
startSuspensionWatcher(Number(process.env.SUSPENSION_WATCH_MS) || 30 * 1000);

const PORT = process.env.PORT || 3001;

require('./bootstrap')()
  .finally(() => agent.start({ pool, io }))
  .finally(() => server.listen(PORT, () => {
    console.log(`\n🚀 Alluma CRM backend escuchando en puerto ${PORT}`);
    console.log(`🏢 Multi-tenant: header X-Tenant o /api/t/<slug>/...`);
    console.log(`⚡ WebSockets habilitados (rooms por tenant)`);
    console.log(`⚖️  Distribución ponderada activa`);
    console.log(`📥 Webhooks: /api/t/<slug>/webhooks/whatsapp-bot | zapier-formularios | sheets\n`);
  }));

module.exports = { app, server };
