/**
 * ============================================
 * PANEL SUPERADMIN — /api/superadmin/*
 * ============================================
 * Para el equipo de Alluma CRM (no para los clientes). Login propio
 * (tabla superadmins, SUPERADMIN_JWT_SECRET, scope 'superadmin').
 *
 *   POST  /login
 *   GET   /me
 *   GET   /config                       dominio base, slugs reservados, rubros y planes
 *   GET   /tenants                      lista (sin secretos)
 *   POST  /tenants                      alta: schema + migraciones + owner + registro
 *                                       (o "base existente" con db_url)
 *   GET   /tenants/:id                  detalle
 *   PATCH /tenants/:id                  nombre, plan, dominios, branding, modulos, config, db_url
 *   POST  /tenants/:id/suspender        estado suspendido + corta sus sockets
 *   POST  /tenants/:id/reactivar
 *   POST  /tenants/:id/baja             estado baja (404 para todo) + corta sus sockets
 *   GET   /tenants/:id/secretos/:clave  ver un secreto (queda auditado)
 *   POST  /tenants/:id/migrar           aplica migraciones pendientes a ese tenant
 *   GET   /tenants/:id/uso              uso por mes + estado del bot + consumo de IA del mes
 *   POST  /tenants/:id/invitar          { email, name, role } crea el usuario y le manda la invitación
 *                                       (sin envío de mails configurado devuelve el link para copiar)
 *   GET   /tenants/:id/usuarios         usuarios del CRM del tenant (rol, estado, último ingreso, teléfono)
 *   POST  /tenants/:id/usuarios/:uid/link            link para elegir contraseña (un solo uso, 24 h)
 *   POST  /tenants/:id/usuarios/:uid/link/whatsapp   { telefono? } el link por WhatsApp desde el número de la plataforma
 *   POST  /tenants/:id/usuarios/:uid/forzar-cambio   { activo } elegir otra contraseña en el próximo ingreso
 *   POST  /tenants/:id/usuarios/:uid/bloquear        { activo } bloquear / desbloquear (bloquear corta sus sesiones)
 *   POST  /tenants/:id/usuarios/:uid/cerrar-sesiones invalida todos sus ingresos
 *   PUT   /tenants/:id/usuarios/:uid/telefono        { telefono } para mandarle links por WhatsApp
 *   POST  /tenants/:id/whatsapp/vinculo   { telefono? } link de 1 h para que el cliente escanee el QR
 *   POST  /me/clave                     { actual, nueva } cambiar la contraseña propia del panel
 *   POST  /tenants/:id/impersonar       token de owner para soporte (auditado)
 *   GET   /uso?mes=YYYY-MM[&recalcular=1]   uso de todos los tenants (facturación)
 *   GET   /auditoria?tenant_id=&limit=
 *   IA (cupos, paquetes extra, avisos, reporte de costos): ver superadmin/ia.js
 *   Pase de equipos de los CRMs viejos: ver superadmin/pase.js
 * Todo lo que cambia algo queda en audit_log.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const { login, requireSuperadmin, cambiarClave } = require('./auth');
const { auditar } = require('./audit');
const uso = require('./uso');
const provision = require('../tenancy/provision');
const registry = require('../tenancy/registry');
const { getControlPool } = require('../tenancy/control');
const { decrypt, decryptJSON } = require('../tenancy/crypto');
const { runWithTenant } = require('../tenancy/context');
const { disconnectTenant } = require('../tenancy/realtime');
const { migrateDatabase } = require('../tenancy/migrate');
const { MODULOS, normalizarModulos } = require('../tenancy/modules');
const { nowInTz } = require('../tenancy/time');
const env = require('../tenancy/env');
const subdominios = require('../tenancy/subdominios');
const db = require('../db');
const rubros = require('../rubros');
const usoIa = require('../services/usoIa');
const metaLeads = require('../services/metaLeads');

const router = express.Router();

// Envuelve handlers async: errores con .status (validación) salen tal cual.
const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
  console.error(`[superadmin] ${req.method} ${req.path}:`, e);
  res.status(500).json({ ok: false, error: 'Error interno' });
});

const parseJSON = (v, def) => (v == null ? def : typeof v === 'object' ? v : JSON.parse(v));

/** Tenant para el panel: sin secretos, con qué secretos están cargados. */
function vistaTenant(row) {
  const config = parseJSON(row.config, {});
  const publica = {};
  const secretos = {};
  for (const [k, v] of Object.entries(config)) {
    if (!registry.SECRET_KEYS.includes(k)) publica[k] = v;
  }
  for (const k of registry.SECRET_KEYS) {
    if (k === 'lead_api_keys') {
      let proveedores = [];
      try { proveedores = Object.keys(decryptJSON(config[k]) || {}); } catch { proveedores = ['(no se pudo descifrar)']; }
      secretos[k] = proveedores;
    } else {
      secretos[k] = !!config[k];
    }
  }
  let base = null;
  try { base = provision.maskDbUrl(decrypt(row.db_url_cifrada)); } catch { base = '(no se pudo descifrar: revisar TENANT_DB_KEY)'; }
  return {
    id: row.id,
    slug: row.slug,
    nombre: row.nombre,
    estado: row.estado,
    plan: row.plan,
    producto: row.producto || 'crm',
    dominios: parseJSON(row.dominios, []),
    url: subdominios.urlDeSlug(row.slug),
    rubro: rubros.configCrm(config).rubro,
    modulos: normalizarModulos(parseJSON(row.modulos, {})),
    branding: parseJSON(row.branding, {}),
    config: publica,
    secretos,
    base,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function filaTenant(id) {
  const [[row]] = await getControlPool().execute('SELECT * FROM tenants WHERE id = ?', [Number(id)]);
  if (!row) {
    const e = new Error('Tenant inexistente');
    e.status = 404;
    throw e;
  }
  return row;
}

/** Tenant del registro (con secretos) para correr cosas en su contexto. */
async function tenantVivo(id) {
  registry.invalidate();
  const t = await registry.getById(Number(id));
  if (!t) {
    const e = new Error('Tenant inexistente');
    e.status = 404;
    throw e;
  }
  return t;
}

// ---------- auth ----------
router.post('/login', h(login));
router.use(requireSuperadmin);
router.get('/me', (req, res) => res.json({ ok: true, superadmin: req.superadmin, modulos: Object.keys(MODULOS) }));
router.post('/me/clave', h(cambiarClave));
router.get('/config', (_req, res) => res.json({
  ok: true,
  base_domain: env.BASE_DOMAIN || null,
  slugs_reservados: subdominios.RESERVADOS,
  rubros: rubros.listaRubros(),
  rubro_default: rubros.RUBRO_DEFAULT,
  planes: provision.PLANES,
  productos: provision.PRODUCTOS,
  rubros_agenda: require('../services/agenda/plantillas').lista(),
  modulos_por_rubro: Object.fromEntries(Object.keys(rubros.RUBROS).map((r) => [r, rubros.modulosRubro(r)])),
}));

// ---------- tenants ----------
router.get('/tenants', h(async (_req, res) => {
  const [rows] = await getControlPool().query('SELECT * FROM tenants ORDER BY nombre');
  const mes = nowInTz().monthKey;
  const [usos] = await getControlPool().execute('SELECT * FROM uso_mensual WHERE mes = ?', [mes]);
  const porTenant = new Map(usos.map((u) => [u.tenant_id, u]));
  res.json({
    ok: true,
    mes,
    tenants: rows.map((r) => ({ ...vistaTenant(r), uso_mes: porTenant.get(r.id) || null })),
  });
}));

router.post('/tenants', h(async (req, res) => {
  const b = req.body || {};
  // owner.invitar (sin contraseña): se crea con una contraseña aleatoria y le
  // llega un email para elegir la suya.
  const invitarOwner = !!(b.owner && b.owner.email && !b.owner.password && b.owner.invitar);
  const owner = b.owner && b.owner.email ? {
    email: String(b.owner.email).trim().toLowerCase(),
    password: invitarOwner ? require('crypto').randomBytes(24).toString('base64url') : b.owner.password,
    name: b.owner.name || b.owner.nombre,
  } : null;
  const r = await provision.crearTenant({
    slug: String(b.slug || '').trim().toLowerCase(),
    nombre: b.nombre,
    plan: b.plan,
    producto: b.producto || undefined,
    rubro: b.rubro || b.config?.rubro || null,
    dominios: b.dominios || [],
    modulos: b.modulos || {},
    branding: b.branding || {},
    config: b.config || {},
    dbUrl: b.db_url || null,
    migrar: b.migrar !== false,
    owner,
  });
  let invitacion = null;
  if (invitarOwner && r.owner?.creado) {
    const t = await tenantVivo(r.id);
    invitacion = await runWithTenant(t, () => require('../services/cuentas')
      .enviarInvitacion(t, { id: r.owner.id, email: owner.email, name: owner.name || 'Owner' }, { invitadoPor: { name: 'Alluma CRM' } }))
      .then((x) => require('../services/cuentas').paraPanel(x))
      .catch((e) => ({ enviada: false, error: e.message }));
  }
  // Atiendex: plantilla del rubro (servicios típicos) y prueba gratis del plan
  const nuevo = await tenantVivo(r.id);
  let prueba = null;
  if (nuevo.producto === 'atiendex') {
    await runWithTenant(nuevo, () => require('../services/agenda/alta').inicial(b.rubro_agenda || null))
      .catch((e) => console.error(`[superadmin] plantilla de agenda de ${r.slug}:`, e.message));
  }
  await auditar(req, 'crear_tenant', r.id, {
    slug: r.slug, producto: nuevo.producto, prueba_gratis: prueba, rubro: b.rubro || b.config?.rubro || null, base_existente: !!b.db_url, schema_creado: r.schemaCreado,
    migraciones: r.migraciones.aplicadas, owner: owner?.email || null, invitacion: !!invitacion,
  });
  res.status(201).json({ ok: true, ...r, invitacion, prueba_gratis: prueba, tenant: vistaTenant(await filaTenant(r.id)) });
}));

router.get('/tenants/:id', h(async (req, res) => {
  res.json({ ok: true, tenant: vistaTenant(await filaTenant(req.params.id)) });
}));

router.patch('/tenants/:id', h(async (req, res) => {
  const row = await filaTenant(req.params.id);
  const b = req.body || {};
  if ('estado' in b) return res.status(400).json({ ok: false, error: 'El estado se cambia con /suspender, /reactivar o /baja' });
  const tocados = await provision.actualizarTenant(row.id, {
    nombre: b.nombre, plan: b.plan, producto: b.producto, dominios: b.dominios, modulos: b.modulos,
    branding: b.branding, config: b.config, dbUrl: b.db_url,
  });
  if (tocados.length) await auditar(req, 'editar_tenant', row.id, { slug: row.slug, campos: tocados });
  res.json({ ok: true, cambios: tocados, tenant: vistaTenant(await filaTenant(row.id)) });
}));

async function cambiarEstado(req, res, estado, accion) {
  const row = await filaTenant(req.params.id);
  if (row.estado === estado) return res.json({ ok: true, sin_cambios: true, tenant: vistaTenant(row) });
  await provision.actualizarTenant(row.id, { estado });
  let sockets = 0;
  if (estado !== 'activo') sockets = await disconnectTenant(row.id, estado);
  await auditar(req, accion, row.id, { slug: row.slug, de: row.estado, a: estado, motivo: req.body?.motivo || null, sockets_cortados: sockets });
  res.json({ ok: true, sockets_cortados: sockets, tenant: vistaTenant(await filaTenant(row.id)) });
}
router.post('/tenants/:id/suspender', h((req, res) => cambiarEstado(req, res, 'suspendido', 'suspender_tenant')));
router.post('/tenants/:id/reactivar', h((req, res) => cambiarEstado(req, res, 'activo', 'reactivar_tenant')));
router.post('/tenants/:id/baja', h((req, res) => cambiarEstado(req, res, 'baja', 'baja_tenant')));

router.get('/tenants/:id/secretos/:clave', h(async (req, res) => {
  const row = await filaTenant(req.params.id);
  const clave = req.params.clave;
  if (!registry.SECRET_KEYS.includes(clave)) return res.status(400).json({ ok: false, error: 'Clave desconocida' });
  const config = parseJSON(row.config, {});
  if (!config[clave]) return res.status(404).json({ ok: false, error: 'No está cargada' });
  const valor = clave === 'lead_api_keys' ? decryptJSON(config[clave]) : decrypt(config[clave]);
  await auditar(req, 'ver_secreto', row.id, { slug: row.slug, clave });
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, clave, valor });
}));

// ─── Conectar Meta (formularios de Lead Ads) ───
// Guarda Page ID y token de la página (cifrado con TENANT_DB_KEY) y la bandera.
// Al activar, suscribe la página al webhook de leads de la app.
router.put('/tenants/:id/meta', h(async (req, res) => {
  const row = await filaTenant(req.params.id);
  const b = req.body || {};
  const config = parseJSON(row.config, {});
  const actual = config.meta || {};
  const pageId = String(b.page_id ?? actual.page_id ?? '').trim();
  const activo = b.activo === undefined ? !!actual.activo : !!b.activo;
  const token = typeof b.page_token === 'string' && b.page_token.trim() ? b.page_token.trim() : null;
  if (!pageId) return res.status(400).json({ ok: false, error: 'Falta el Page ID' });
  if (activo && !token && !config.meta_page_token) return res.status(400).json({ ok: false, error: 'Para activar hace falta el token de la página' });
  const meta = { ...actual, page_id: pageId, activo };
  if (activo) {
    const tk = token || registry.secretsOf(await registry.getById(row.id))?.meta_page_token;
    try {
      const p = await metaLeads.probarConexion(pageId, tk);
      meta.page_name = p.page_name;
      await metaLeads.suscribirPagina(pageId, tk);
      meta.conectado_at = new Date().toISOString();
    } catch (e) {
      return res.status(400).json({ ok: false, error: `Meta rechazó la conexión: ${e.message}` });
    }
  }
  await provision.actualizarTenant(row.id, { config: { meta, ...(token ? { meta_page_token: token } : {}) } });
  await auditar(req, 'conectar_meta', row.id, { slug: row.slug, page_id: pageId, activo, token_nuevo: !!token });
  res.json({ ok: true, tenant: vistaTenant(await filaTenant(row.id)) });
}));

router.post('/tenants/:id/meta/probar', h(async (req, res) => {
  const row = await filaTenant(req.params.id);
  const config = parseJSON(row.config, {});
  const pageId = String(req.body?.page_id || config.meta?.page_id || '').trim();
  const token = (typeof req.body?.page_token === 'string' && req.body.page_token.trim())
    || registry.secretsOf(await registry.getById(row.id))?.meta_page_token;
  if (!pageId || !token) return res.status(400).json({ ok: false, error: 'Cargá el Page ID y el token de la página' });
  try {
    const p = await metaLeads.probarConexion(pageId, token);
    res.json({ ok: true, ...p });
  } catch (e) {
    res.status(400).json({ ok: false, error: `Meta rechazó la conexión: ${e.message}` });
  }
}));

// ─── WhatsApp del bot de la plataforma (un número por tenant) ───
//   GET  /tenants/:id/whatsapp              estado (conectado, esperando_qr con el QR, desconectado)
//   POST /tenants/:id/whatsapp/key          genera la key whatsapp-bot si no tiene (no pisa la que hay)
//   POST /tenants/:id/whatsapp/conectar     genera la key si falta, registra el tenant en el bot y pide el QR
//   POST /tenants/:id/whatsapp/desconectar  cierra la sesión de WhatsApp (hay que volver a escanear)
const waBotSrv = require('../services/waBot');

const waVinculo = require('../services/waVinculo');
/** Key whatsapp-bot del tenant; si no tiene, la crea (sin tocar las otras keys). */
const asegurarKeyBot = (row) => waVinculo.asegurarKeyBot(row.id);

const botDe = async (row) => {
  const t = await tenantVivo(row.id);
  return { t, llamar: (m, ruta, body, op = {}) => runWithTenant(t, () => waBotSrv.llamarBot(m, ruta, body, { tenant: t, ...op })) };
};

router.get('/tenants/:id/whatsapp', h(async (req, res) => {
  const row = await filaTenant(req.params.id);
  const { t } = await botDe(row);
  const configurado = !!(process.env.PYMEATENTA_BOT_URL && process.env.PYMEATENTA_BOT_SECRET);
  const propio = !!parseJSON(row.config, {}).wa_bot_url;
  const estado = configurado && !propio ? await runWithTenant(t, () => waBotSrv.estadoConexion(t)) : null;
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true, configurado, bot_propio: propio,
    tiene_key: !!registry.secretsOf(t)?.lead_api_keys?.['whatsapp-bot'],
    estado, ultimo: parseJSON(row.config, {}).wa_estado || null,
  });
}));

router.post('/tenants/:id/whatsapp/key', h(async (req, res) => {
  const row = await filaTenant(req.params.id);
  const r = await asegurarKeyBot(row);
  if (r.creada) await auditar(req, 'generar_key_bot', row.id, { slug: row.slug });
  res.json({ ok: true, creada: r.creada, tenant: vistaTenant(await filaTenant(row.id)) });
}));

router.post('/tenants/:id/whatsapp/conectar', h(async (req, res) => {
  const row = await filaTenant(req.params.id);
  if (row.estado !== 'activo') return res.status(409).json({ ok: false, error: 'El tenant no está activo' });
  const k = await asegurarKeyBot(row);
  const { llamar } = await botDe(row);
  const soloRegistrar = req.body?.solo_registrar === true; // para pruebas: el bot conoce al tenant pero no abre WhatsApp
  const r = await llamar('post', soloRegistrar ? '/registrar' : '/conectar', { crm_key: k.key }, { timeout: 20000 });
  await auditar(req, soloRegistrar ? 'registrar_bot' : 'conectar_whatsapp', row.id, { slug: row.slug, key_nueva: k.creada });
  res.json({ ok: true, key_nueva: k.creada, estado: r });
}));

router.post('/tenants/:id/whatsapp/desconectar', h(async (req, res) => {
  const row = await filaTenant(req.params.id);
  const { llamar } = await botDe(row);
  const r = await llamar('post', '/desconectar', {}, { timeout: 20000 });
  await provision.actualizarTenant(row.id, { config: { wa_estado: { estado: 'desconectado', telefono: null, desde: new Date().toISOString() } } });
  await auditar(req, 'desconectar_whatsapp', row.id, { slug: row.slug });
  res.json({ ok: true, estado: r });
}));

// Link para que el cliente vincule su WhatsApp escaneando el QR él mismo (un solo uso, 1 h).
// Con { telefono } (o enviar: true, al dueño de la cuenta) se lo manda por WhatsApp desde el número de la plataforma.
router.post('/tenants/:id/whatsapp/vinculo', h(async (req, res) => {
  const t = await tenantVivo(req.params.id);
  if (t.estado !== 'activo') return res.status(409).json({ ok: false, error: 'El tenant no está activo' });
  const r = await runWithTenant(t, async () => {
    const l = await waVinculo.crearLink(t, { creadoPor: `superadmin:${req.superadmin.email}` });
    let envio = null;
    if (req.body?.telefono) {
      const waCasa = require('../services/waCasa');
      const s = await waCasa.enviar(req.body.telefono, waVinculo.textoLink(t, l.link));
      envio = s.ok ? { enviado: true, telefono: s.telefono, simulado: !!s.simulado } : { enviado: false, error: waCasa.MOTIVOS[s.motivo] || 'El WhatsApp no salió' };
    }
    return { ...l, envio };
  });
  await auditar(req, 'link_vinculo_whatsapp', t.id, { slug: t.slug, enviado_a: r.envio?.enviado ? r.envio.telefono : null });
  res.json({ ok: true, ...r });
}));

router.post('/tenants/:id/migrar', h(async (req, res) => {
  const t = await tenantVivo(req.params.id);
  try {
    const r = await migrateDatabase(registry.dbUrlOf(t), { dryRun: !!req.body?.dry_run });
    if (!req.body?.dry_run) await auditar(req, 'migrar_tenant', t.id, { slug: t.slug, aplicadas: r.aplicadas });
    res.json({ ok: true, slug: t.slug, ...r });
  } catch (e) {
    await auditar(req, 'migrar_tenant_error', t.id, { slug: t.slug, error: e.message });
    res.status(500).json({ ok: false, slug: t.slug, error: e.message, aplicadas: e.aplicadas || [] });
  }
}));

router.get('/tenants/:id/uso', h(async (req, res) => {
  const t = await tenantVivo(req.params.id);
  const meses = Math.min(Math.max(parseInt(req.query.meses, 10) || 6, 1), 24);
  const [historial] = await getControlPool().execute(
    `SELECT mes, usuarios_activos, leads_ingresados, updated_at FROM uso_mensual
      WHERE tenant_id = ? ORDER BY mes DESC LIMIT ${meses}`, [t.id]);
  let actual = null;
  let bot = null;
  let error = null;
  try {
    await runWithTenant(t, async () => {
      [actual] = await uso.actualizarUsoTenant(t);
      bot = await uso.estadoBot();
    });
  } catch (e) {
    error = `No se pudo leer la base del tenant: ${e.code || e.message}`;
  }
  const ia = await usoIa.resumenMes(t).catch(() => null);
  res.json({ ok: true, slug: t.slug, actual, historial, bot, ia, error });
}));

// Invitar un usuario a un tenant (ej. el dueño, al dar de alta un cliente)
// Usuarios del CRM de la cuenta: rol, estado y último ingreso. Las contraseñas no se ven nunca
// (solo hay hash): se manda un link para que el usuario elija una nueva.
const accesos = require('../services/accesos');
router.get('/tenants/:id/usuarios', h(async (req, res) => {
  const t = await tenantVivo(req.params.id);
  const usuarios = await runWithTenant(t, () => accesos.listar());
  res.json({ ok: true, usuarios });
}));

/** Acción sobre un usuario del tenant, auditada con quién, a qué cuenta y a qué usuario. */
const accionUsuario = (accion, fn) => h(async (req, res) => {
  const t = await tenantVivo(req.params.id);
  const r = await runWithTenant(t, async () => {
    const u = await accesos.usuario(req.params.uid);
    const out = await fn(t, u, req);
    return { u, out, usuario: await accesos.usuario(u.id) };
  });
  const nombre = typeof accion === 'function' ? accion(req, r.out) : accion;
  await auditar(req, nombre, t.id, { slug: t.slug, user_id: r.u.id, email: r.u.email, ...(r.out?.audit || {}) });
  const { audit, ...out } = r.out || {};
  res.json({ ok: true, ...out, usuario: r.usuario });
});

// Link para elegir contraseña: un solo uso, vence en 24 h; uno nuevo invalida los anteriores.
router.post('/tenants/:id/usuarios/:uid/link', accionUsuario('link_contrasena', async (t, u, req) => ({
  ...(await accesos.link(t, u, { creadoPor: null, ip: req.ip })), user: { id: u.id, name: u.name, email: u.email },
})));

// El mismo link por WhatsApp desde el número de la plataforma (al teléfono indicado o al cargado)
router.post('/tenants/:id/usuarios/:uid/link/whatsapp', accionUsuario('link_contrasena_whatsapp', async (t, u, req) => {
  const r = await accesos.mandarLink(t, u, { telefono: req.body?.telefono || null, ip: req.ip });
  return { ...r, audit: { enviado: r.enviado, telefono: r.telefono || null } };
}));

router.post('/tenants/:id/usuarios/:uid/forzar-cambio', accionUsuario(
  (req) => (req.body?.activo === false ? 'quitar_cambio_clave' : 'forzar_cambio_clave'),
  async (_t, u, req) => { await accesos.forzarCambio(u, req.body?.activo !== false); return {}; }));

router.post('/tenants/:id/usuarios/:uid/bloquear', accionUsuario(
  (req) => (req.body?.activo === false ? 'desbloquear_usuario' : 'bloquear_usuario'),
  async (_t, u, req) => { await accesos.bloquear(u, req.body?.activo !== false); return {}; }));

router.post('/tenants/:id/usuarios/:uid/cerrar-sesiones', accionUsuario('cerrar_sesiones', async (_t, u) => {
  await accesos.cerrarSesiones(u);
  return {};
}));

router.put('/tenants/:id/usuarios/:uid/telefono', accionUsuario('telefono_usuario', async (_t, u, req) => {
  const tel = await accesos.setTelefono(u, req.body?.telefono);
  return { telefono: tel, audit: { telefono: tel } };
}));

router.post('/tenants/:id/invitar', h(async (req, res) => {
  const t = await tenantVivo(req.params.id);
  const email = String(req.body?.email || '').trim().toLowerCase();
  const name = String(req.body?.name || req.body?.nombre || '').trim() || email.split('@')[0];
  // Rol por id fijo (role_id) o por la clave técnica vieja (role); por defecto, dueño
  const CLAVES = { owner: 1, director: 2, admin: 2, gerente: 3, supervisor: 4, vendedor: 5, scoring: 6, administracion: 7 };
  const roleId = Number(req.body?.role_id) || CLAVES[req.body?.role || 'owner'] || null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ ok: false, error: 'Email inválido' });
  if (!roleId) return res.status(400).json({ ok: false, error: 'Rol inválido' });
  const role = roleId;
  const r = await runWithTenant(t, async () => {
    const [[existe]] = await db.execute('SELECT id, name, email, active FROM users WHERE LOWER(email) = ?', [email]);
    let user = existe;
    if (!user) {
      const hash = await require('bcrypt').hash(require('crypto').randomBytes(24).toString('base64url'), 10);
      const rolesSvc = require('../services/roles');
      const rol = await rolesSvc.porId(db, roleId);
      if (!rol) throw Object.assign(new Error('Rol inválido'), { status: 400 });
      const [ins] = await db.execute('INSERT INTO users (name, email, password, role, role_id, reportsTo, active) VALUES (?, ?, ?, ?, ?, NULL, 1)', [name, email, hash, rolesSvc.legacyDe(rol), rol.id]);
      user = { id: ins.insertId, name, email, active: 1 };
    } else if (!user.active) {
      const e = new Error('Ese usuario existe y está desactivado: reactivalo desde el CRM');
      e.status = 409;
      throw e;
    }
    const inv = await require('../services/cuentas').enviarInvitacion(t, user, { invitadoPor: { name: 'Alluma CRM' } });
    return { user, creado: !existe, ...require('../services/cuentas').paraPanel(inv) };
  });
  await auditar(req, 'invitar_usuario', t.id, { slug: t.slug, email, role, creado: r.creado });
  res.json({ ok: true, ...r });
}));

router.post('/tenants/:id/impersonar', h(async (req, res) => {
  const t = await tenantVivo(req.params.id);
  if (t.estado !== 'activo') return res.status(409).json({ ok: false, error: `El tenant está ${t.estado}: reactivalo para entrar` });
  const userId = req.body?.user_id ? Number(req.body.user_id) : null;
  const user = await runWithTenant(t, async () => {
    const [rows] = userId
      ? await db.execute('SELECT id, name, email, role, active, reportsTo FROM users WHERE id = ? AND active = 1', [userId])
      : await db.query('SELECT id, name, email, role, role_id, active, reportsTo FROM users WHERE role_id = 1 AND active = 1 ORDER BY id LIMIT 1');
    return rows[0] || null;
  });
  if (!user) return res.status(404).json({ ok: false, error: userId ? 'Usuario inexistente o inactivo' : 'El tenant no tiene un owner activo' });

  // Mismo formato que el login del CRM + imp (quién entró) y vencimiento corto.
  const token = jwt.sign(
    { uid: user.id, id: user.id, email: user.email, active: user.active, tid: t.id, imp: { sid: req.superadmin.id, email: req.superadmin.email } },
    process.env.JWT_SECRET,
    { expiresIn: '1h' });
  await auditar(req, 'impersonar', t.id, { slug: t.slug, user_id: user.id, user_email: user.email, motivo: req.body?.motivo || null });
  res.json({ ok: true, slug: t.slug, dominios: t.dominios, url: subdominios.urlDeSlug(t.slug), token, expira_en: '1h', user });
}));

// ---------- uso de todos (facturación) ----------
router.get('/uso', h(async (req, res) => {
  const mes = String(req.query.mes || nowInTz().monthKey);
  if (!uso.MES_RE.test(mes)) return res.status(400).json({ ok: false, error: 'mes tiene que ser YYYY-MM' });
  const errores = [];
  if (req.query.recalcular === '1') {
    registry.invalidate();
    for (const t of await registry.listAll()) {
      if (t.estado === 'baja') continue;
      try {
        await runWithTenant(t, async () => uso.guardarUso(t.id, await uso.calcularUso(mes)));
      } catch (e) {
        errores.push({ slug: t.slug, error: e.code || e.message });
      }
    }
  }
  const [rows] = await getControlPool().execute(
    `SELECT t.id, t.slug, t.nombre, t.plan, t.estado, u.usuarios_activos, u.leads_ingresados, u.updated_at
       FROM tenants t LEFT JOIN uso_mensual u ON u.tenant_id = t.id AND u.mes = ?
      WHERE t.estado <> 'baja' ORDER BY t.nombre`, [mes]);
  const ia = await usoIa.usoTodos(mes);
  res.json({ ok: true, mes, tenants: rows.map((r) => ({ ...r, ia: ia.get(r.id) || null })), errores });
}));

router.get('/auditoria', h(async (req, res) => {
  const lim = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
  const params = [];
  let where = '';
  if (req.query.tenant_id) { where = 'WHERE a.tenant_id = ?'; params.push(Number(req.query.tenant_id)); }
  const [rows] = await getControlPool().execute(
    `SELECT a.*, t.slug FROM audit_log a LEFT JOIN tenants t ON t.id = a.tenant_id ${where}
      ORDER BY a.id DESC LIMIT ${lim}`, params);
  res.json({ ok: true, eventos: rows.map((r) => ({ ...r, detalle: parseJSON(r.detalle, null) })) });
}));

// Control de la IA (cupos, paquetes, avisos, reporte): superadmin/ia.js
router.use(require('./ia'));
router.use(require('./errores'));
router.use(require('./sistema'));
router.use(require('./casa'));
router.use(require('./llamador'));
router.use(require('./pase'));

module.exports = router;
