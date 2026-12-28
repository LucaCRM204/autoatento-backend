/**
 * Alta y edición de tenants. Lo usan el panel superadmin (superadmin/routes.js)
 * y los scripts (tenant-add, dev-seed).
 *
 * crearTenant() hace todo el circuito:
 *   1. schema crm_<slug> nuevo (o una base existente si viene dbUrl)
 *   2. migraciones
 *   3. owner
 *   4. registro en autoatento_control.tenants
 * Si falla y el schema lo creó esta misma llamada, se borra (rollback): era
 * un schema vacío recién creado. Nunca se borra una base existente.
 */
const fs = require('fs');
const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');
const env = require('./env');
const { getControlPool } = require('./control');
const { encrypt, encryptJSON } = require('./crypto');
const { SECRET_KEYS, normHost, invalidate } = require('./registry');
const { MODULOS } = require('./modules');
const { migrateDatabase } = require('./migrate');
const { problemaSlug, esDeBaseDomain } = require('./subdominios');
const rubros = require('../rubros');

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
const PLANES = ['bot', 'crm', 'pack', 'atx_solo', 'atx_equipo', 'atx_centro', 'esencial', 'pro', 'arm'];
/** Productos que se venden: define qué ve el cliente en la app. */
const PRODUCTOS = ['crm', 'bot', 'pack', 'atiendex'];
/** Atiendex: agenda + bot recepcionista, sin el embudo de ventas del CRM (salvo que lo contrate aparte). */
const MODULOS_ATIENDEX = {
  agenda: true, crm_ventas: false, whatsapp_bot: true, chat_whatsapp: true,
  agente_ia: false, presupuestos: false, metas: false, ranking: false, analytics: false, asignar_tareas: false, scoring: false,
};
/** Módulos que prende o apaga cada plan al crear el tenant (lo demás, según el rubro). */
const MODULOS_PLAN = {
  bot: { whatsapp_bot: true, chat_whatsapp: true }, crm: { whatsapp_bot: false }, pack: { whatsapp_bot: true, chat_whatsapp: true },
  atx_solo: MODULOS_ATIENDEX, atx_equipo: MODULOS_ATIENDEX, atx_centro: MODULOS_ATIENDEX,
};
/** Producto que corresponde a un plan (si no se dice otro). */
const productoDePlan = (plan) => (String(plan || '').startsWith('atx_') ? 'atiendex' : ['bot', 'pack'].includes(plan) ? plan : 'crm');
const ESTADOS = ['activo', 'suspendido', 'baja'];
const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Claves de config que se aceptan (las de SECRET_KEYS se guardan cifradas). */
const CONFIG_KEYS = [
  'timezone', 'pais', 'prefijo_telefonico', 'moneda', 'wa_bot_url',
  'vuelve_dias', 'sheet_fuentes', 'dist_excluidos', 'agent_provider', 'agent_model', 'marcas', 'marca_default',
  'marcas_categorias', // { chinos: ['chery', 'baic'], motos: ['cfmoto'] } para marcas por vendedor
  'rubro', 'crm', 'ia_tope_usd', 'ia_activa', 'ia_respuestas_mes', 'info_negocio', 'leads_publicos', 'meta',
  'bot_horario', 'wa_estado', 'conversaciones_mes', 'casa_bot', 'profesionales_max',
  'llamador', // Llamador IA: proveedor, números, voces, tope y modo prueba (services/llamador/cuenta.js)
  ...SECRET_KEYS,
];
const BRANDING_KEYS = ['nombre', 'logo_url', 'favicon_url', 'color_primario'];

const schemaName = (slug) => `crm_${slug}`;
const quoteId = (name) => `\`${String(name).replace(/`/g, '')}\``;

function fail(msg, status = 400) {
  const e = new Error(msg);
  e.status = status;
  throw e;
}

function validarSlug(slug) {
  if (!SLUG_RE.test(String(slug || ''))) {
    fail('Slug inválido: minúsculas, números y guiones (máx. 60), empezando con letra o número');
  }
}

/** Slug de un tenant nuevo: además tiene que servir como subdominio <slug>.<BASE_DOMAIN>. */
function validarSlugNuevo(slug) {
  const problema = problemaSlug(slug);
  if (problema) fail(problema);
}

/** Connection string sin contraseña, para mostrar. */
function maskDbUrl(url) {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '(inválida)';
  }
}

async function serverConn() {
  return mysql.createConnection({ uri: env.tenantServerUrl() });
}

/** Cantidad de tablas del schema crm_<slug>, o null si no existe. */
async function schemaTableCount(slug) {
  const conn = await serverConn();
  try {
    const [[s]] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [schemaName(slug)]);
    if (!s.n) return null;
    const [[t]] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', [schemaName(slug)]);
    return t.n;
  } finally {
    await conn.end().catch(() => {});
  }
}

/** Crea crm_<slug> en TENANT_DB_SERVER_URL. Devuelve la connection string. */
async function createTenantSchema(slug) {
  validarSlug(slug);
  const conn = await serverConn();
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS ${quoteId(schemaName(slug))} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } finally {
    await conn.end().catch(() => {});
  }
  return env.withDatabase(env.tenantServerUrl(), schemaName(slug));
}

/** Borra crm_<slug>. Solo para rollback de un alta fallida y para dev-seed. */
async function dropTenantSchema(slug) {
  validarSlug(slug);
  const conn = await serverConn();
  try {
    await conn.query(`DROP DATABASE IF EXISTS ${quoteId(schemaName(slug))}`);
  } finally {
    await conn.end().catch(() => {});
  }
}

/** Corre un .sql entero contra una base (lo usan los tests para simular bases viejas). */
async function runSqlFile(dbUrl, file) {
  const conn = await mysql.createConnection({ uri: dbUrl, multipleStatements: true });
  try {
    await conn.query(fs.readFileSync(file, 'utf8'));
  } finally {
    await conn.end().catch(() => {});
  }
}

/** Verifica que la connection string conecte y apunte a una base. */
async function testConnection(dbUrl) {
  let conn;
  try {
    conn = await mysql.createConnection({ uri: dbUrl, connectTimeout: 10000 });
    const [[r]] = await conn.query('SELECT DATABASE() AS db, VERSION() AS version');
    if (!r.db) fail('La connection string no indica la base (falta /<base> al final)');
    const [[t]] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()');
    return { db: r.db, version: r.version, tablas: t.n };
  } catch (e) {
    if (e.status) throw e;
    fail(`No se pudo conectar a la base: ${e.code || e.message}`);
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
}

/** Crea el owner si no existe (no pisa la contraseña de uno existente). */
async function ensureOwner(dbUrl, { email, password, name }) {
  const conn = await mysql.createConnection({ uri: dbUrl });
  try {
    const [rows] = await conn.execute('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
    if (rows.length) return { id: rows[0].id, creado: false };
    if (!password) fail('Falta la contraseña del owner');
    if (String(password).length < 8) fail('La contraseña del owner tiene que tener al menos 8 caracteres');
    const hash = await bcrypt.hash(password, 10);
    const [r] = await conn.execute(
      "INSERT INTO users (name, email, password, role, role_id, active) VALUES (?, ?, ?, 'owner', 1, 1)",
      [name || 'Owner', email, hash]);
    return { id: r.insertId, creado: true };
  } finally {
    await conn.end().catch(() => {});
  }
}

// ---------- validación de los JSON ----------

function normalizarDominios(dominios) {
  if (dominios === undefined) return undefined;
  if (!Array.isArray(dominios)) fail('dominios tiene que ser una lista');
  const out = [...new Set(dominios.map(normHost).filter(Boolean))];
  for (const d of out) {
    if (!HOST_RE.test(d)) fail(`Dominio inválido: ${d}`);
    if (esDeBaseDomain(d)) {
      fail(`${d} no se carga como dominio: los subdominios de ${env.BASE_DOMAIN} son automáticos (<slug>.${env.BASE_DOMAIN})`);
    }
  }
  return out;
}

function normalizarModulos(modulos) {
  if (modulos === undefined) return undefined;
  if (!modulos || typeof modulos !== 'object' || Array.isArray(modulos)) fail('modulos tiene que ser un objeto');
  const out = {};
  for (const [k, v] of Object.entries(modulos)) {
    if (!(k in MODULOS)) fail(`Módulo desconocido: ${k}`);
    out[k] = !!v;
  }
  return out;
}

function normalizarBranding(branding) {
  if (branding === undefined) return undefined;
  if (!branding || typeof branding !== 'object' || Array.isArray(branding)) fail('branding tiene que ser un objeto');
  const out = {};
  for (const [k, v] of Object.entries(branding)) {
    if (!BRANDING_KEYS.includes(k)) fail(`Clave de branding desconocida: ${k}`);
    if (v === null || v === '') continue;
    // logo y favicon pueden venir como imagen subida (data:image/...;base64), hasta ~300 KB
    const esImagen = ['logo_url', 'favicon_url'].includes(k);
    const max = esImagen && String(v).startsWith('data:') ? 400 * 1024 : 500;
    if (typeof v !== 'string' || v.length > max) fail(`branding.${k} inválido (o la imagen pesa más de 300 KB)`);
    if (esImagen && !/^(https?:\/\/\S+|\/\S*|data:image\/(png|jpe?g|svg\+xml|webp|gif);base64,[a-z0-9+/=]+)$/i.test(v)) {
      fail(`branding.${k}: tiene que ser una URL http(s) o una imagen PNG, JPG, SVG o WebP`);
    }
    if (k === 'color_primario' && !/^#[0-9a-f]{3,8}$/i.test(v)) fail('color_primario tiene que ser un color hex (#rrggbb)');
    out[k] = v;
  }
  return out;
}

function validarValorConfig(k, v) {
  if (v === null) return;
  switch (k) {
    case 'timezone':
      try { new Intl.DateTimeFormat('en-US', { timeZone: v }); } catch { fail(`Zona horaria inválida: ${v}`); }
      break;
    case 'lead_api_keys':
      if (typeof v !== 'object' || Array.isArray(v)) fail('lead_api_keys tiene que ser { proveedor: clave }');
      for (const [p, key] of Object.entries(v)) {
        if (!/^[a-z0-9-]{1,40}$/.test(p)) fail(`Proveedor inválido en lead_api_keys: ${p}`);
        if (typeof key !== 'string' || key.length < 16) fail(`La clave de ${p} tiene que tener al menos 16 caracteres`);
      }
      break;
    case 'meta': // Formularios de Meta (Lead Ads): { activo, page_id, page_name, conectado_at }
      if (typeof v !== 'object' || Array.isArray(v)) fail('meta tiene que ser { activo, page_id }');
      if (v.page_id !== undefined && v.page_id !== null && !/^\d{5,25}$/.test(String(v.page_id))) fail('El Page ID son solo números (lo ves en la página de Facebook > Información)');
      for (const k2 of Object.keys(v)) if (!['activo', 'page_id', 'page_name', 'conectado_at'].includes(k2)) fail(`meta: clave desconocida ${k2}`);
      break;
    case 'bot_horario': // Horario de atención del bot: { dias: [0..6], desde: 'HH:MM', hasta: 'HH:MM' }
      if (typeof v !== 'object' || Array.isArray(v)) fail('bot_horario tiene que ser { dias, desde, hasta }');
      if (!Array.isArray(v.dias) || v.dias.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) fail('Días de atención inválidos');
      for (const h of [v.desde, v.hasta]) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(h))) fail('El horario va como HH:MM (por ejemplo 09:00)');
      if (v.desde >= v.hasta) fail('La hora de cierre tiene que ser después de la de apertura');
      break;
    case 'casa_bot': // Bot del número de la plataforma (services/casa/config.js): se valida entero ahí
      if (typeof v !== 'object' || Array.isArray(v)) fail('casa_bot tiene que ser un objeto');
      require('../services/casa/config').validar(v, {});
      break;
    case 'wa_estado': // Último estado que informó el bot de la plataforma: { estado, telefono, desde }
      if (typeof v !== 'object' || Array.isArray(v)) fail('wa_estado tiene que ser un objeto');
      break;
    case 'meta_page_token':
      if (typeof v !== 'string' || v.trim().length < 20 || /\s/.test(v.trim())) fail('El token de la página no parece válido');
      break;
    case 'sheet_fuentes':
      if (typeof v !== 'object' || Array.isArray(v)) fail('sheet_fuentes tiene que ser { proveedor: fuente }');
      break;
    case 'dist_excluidos':
      if (!Array.isArray(v) && typeof v !== 'string') fail('dist_excluidos tiene que ser una lista de ids');
      break;
    case 'marcas':
      if (!Array.isArray(v) || !v.length) fail('marcas tiene que ser una lista con al menos una marca');
      for (const m of v) {
        if (typeof m !== 'string' || !/^[a-z0-9][a-z0-9 -]{0,29}$/.test(m)) fail(`Marca inválida: ${m} (minúsculas, máx. 30)`);
      }
      break;
    case 'marcas_categorias':
      if (!v || typeof v !== 'object' || Array.isArray(v)) fail('marcas_categorias: { categoría: [marcas] }');
      for (const [k, l] of Object.entries(v)) {
        if (!/^[a-z0-9][a-z0-9 -]{0,29}$/.test(k) || !Array.isArray(l) || l.some((m) => typeof m !== 'string' || m.length > 30)) fail(`marcas_categorias: categoría inválida ${k}`);
      }
      break;
    case 'marca_default':
      if (typeof v !== 'string' || !/^[a-z0-9][a-z0-9 -]{0,29}$/.test(v)) fail('marca_default inválida (minúsculas, máx. 30)');
      break;
    case 'agent_provider':
      if (!['openai', 'anthropic'].includes(v)) fail('agent_provider: openai o anthropic');
      break;
    case 'rubro':
      if (!rubros.RUBROS[v]) fail(`Rubro inválido (${Object.keys(rubros.RUBROS).join(', ')})`);
      break;
    case 'crm':
      rubros.mergeCrm({}, v); // valida (tira 400 si algo está mal)
      break;
    case 'ia_tope_usd':
      if (typeof v !== 'number' || !(v >= 0) || v > 100000) fail('ia_tope_usd tiene que ser un monto en dólares (0 = sin IA de la plataforma)');
      break;
    case 'ia_activa':
    case 'leads_publicos':
      if (typeof v !== 'boolean') fail(`${k} tiene que ser true o false`);
      break;
    case 'vuelve_dias':
      if (!Number.isInteger(v) || v < 0 || v > 365) fail('vuelve_dias: días en los que quien vuelve a escribir sigue con su vendedor (0 = apagado)');
      break;
    case 'conversaciones_mes':
      if (!Number.isInteger(v) || v < 0 || v > 1e7) fail('conversaciones_mes: un número entero (vacío = sin límite)');
      break;
    case 'ia_respuestas_mes':
      if (!Number.isInteger(v) || v < 0 || v > 1e7) fail('ia_respuestas_mes: un número entero entre 0 y 10.000.000 (vacío = el general)');
      break;
    case 'profesionales_max':
      if (!Number.isInteger(v) || v < 1 || v > 10000) fail('profesionales_max: un número entero (vacío = sin límite)');
      break;
    case 'info_negocio': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) fail('info_negocio tiene que ser un objeto');
      for (const [ik, iv] of Object.entries(v)) {
        if (!require('../rubros/entrenamiento').CAMPOS.includes(ik)) fail(`info_negocio.${ik}: campo desconocido`);
        if (typeof iv !== 'string' || iv.length > 4000) fail(`info_negocio.${ik}: texto de hasta 4000 caracteres`);
      }
      break;
    }
    case 'wa_bot_url':
      if (!/^https?:\/\/\S+$/.test(v)) fail('wa_bot_url tiene que ser una URL http(s)');
      break;
    case 'llamador': // ya validado por services/llamador/cuenta.validar (superadmin)
      if (!v || typeof v !== 'object' || Array.isArray(v) || JSON.stringify(v).length > 20000) fail('config.llamador inválido');
      break;
    default:
      if (typeof v !== 'string' || v.length > 500) fail(`config.${k} inválido`);
  }
}

/**
 * Mezcla cambios de config sobre la config guardada (ya cifrada).
 *   valor     -> se guarda (cifrado si es secreto)
 *   null / '' -> se borra la clave
 *   ausente   -> queda como estaba
 */
function mergeConfig(guardada = {}, cambios = {}) {
  if (!cambios || typeof cambios !== 'object' || Array.isArray(cambios)) fail('config tiene que ser un objeto');
  const out = { ...guardada };
  for (const [k, v] of Object.entries(cambios)) {
    if (!CONFIG_KEYS.includes(k)) fail(`Clave de config desconocida: ${k}`);
    if (v === undefined) continue;
    if (v === null || v === '') { delete out[k]; continue; }
    if (k === 'crm') { // se mezcla por sección sobre lo guardado (null en una sección = volver a la plantilla)
      out.crm = rubros.mergeCrm(out.crm, v);
      if (!Object.keys(out.crm).length) delete out.crm;
      continue;
    }
    validarValorConfig(k, v);
    out[k] = SECRET_KEYS.includes(k) ? (k === 'lead_api_keys' ? encryptJSON(v) : encrypt(v)) : v;
  }
  if (out.marca_default && Array.isArray(out.marcas) && !out.marcas.includes(out.marca_default)) {
    fail(`marca_default (${out.marca_default}) tiene que estar en marcas`);
  }
  return out;
}

const parseJSON = (v, def) => (v == null ? def : typeof v === 'object' ? v : JSON.parse(v));

async function verificarDominiosLibres(dominios, exceptoId = null) {
  if (!dominios?.length) return;
  const [rows] = await getControlPool().query('SELECT id, slug, dominios FROM tenants');
  for (const r of rows) {
    if (exceptoId && r.id === exceptoId) continue;
    const suyos = (parseJSON(r.dominios, []) || []).map(normHost);
    const choque = dominios.find((d) => suyos.includes(d));
    if (choque) fail(`El dominio ${choque} ya es del tenant "${r.slug}"`, 409);
  }
}

/** Inserta la fila en tenants. config puede traer secretos en claro: se cifran acá. */
async function registerTenant(t) {
  validarSlug(t.slug);
  if (!t.nombre) fail('Falta el nombre del tenant');
  if (!t.dbUrl) fail('Falta la connection string del tenant');
  const plan = t.plan || 'esencial';
  if (!PLANES.includes(plan)) fail(`Plan inválido (${PLANES.join(', ')})`);
  const producto = t.producto || productoDePlan(plan);
  if (!PRODUCTOS.includes(producto)) fail(`Producto inválido (${PRODUCTOS.join(', ')})`);
  const dominios = normalizarDominios(t.dominios || []);
  await verificarDominiosLibres(dominios);
  const [r] = await getControlPool().execute(
    `INSERT INTO tenants (slug, nombre, estado, plan, producto, db_url_cifrada, dominios, modulos, branding, config)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [t.slug, t.nombre, t.estado || 'activo', plan, producto, encrypt(t.dbUrl),
      JSON.stringify(dominios), JSON.stringify(normalizarModulos(t.modulos || {})),
      JSON.stringify(normalizarBranding(t.branding || {})), JSON.stringify(mergeConfig({}, t.config || {}))]);
  invalidate();
  return r.insertId;
}

async function slugOcupado(slug) {
  const [rows] = await getControlPool().execute('SELECT id FROM tenants WHERE slug = ?', [slug]);
  return rows[0]?.id || null;
}

/**
 * Alta completa. opts:
 *   { slug, nombre, plan, dominios, modulos, branding, config,
 *     dbUrl?            (usar base existente; si no, se crea crm_<slug>)
 *     migrar?           (default true; con base existente se puede dejar en
 *                        false para registrarla y migrar después)
 *     owner?: { email, password, name }  (obligatorio con schema nuevo) }
 * Devuelve { id, slug, schemaCreado, migraciones, owner, base }.
 */
async function crearTenant(opts) {
  validarSlugNuevo(opts.slug);
  if (opts.producto !== undefined && opts.producto !== null && !PRODUCTOS.includes(opts.producto)) fail(`Producto inválido (${PRODUCTOS.join(', ')})`);
  // Atiendex: módulos propios (agenda y bot, sin embudo de ventas) aunque el plan sea otro
  if ((opts.producto || productoDePlan(opts.plan)) === 'atiendex') {
    opts = { ...opts, producto: 'atiendex', modulos: { ...MODULOS_ATIENDEX, ...(opts.modulos || {}) } };
  }
  // Rubro: carga la plantilla (etapas, campos, etiquetas, prompts) y apaga
  // los módulos que no le corresponden, salvo que vengan explícitos.
  const rubro = opts.rubro || opts.config?.rubro;
  if (rubro) {
    if (!rubros.RUBROS[rubro]) fail(`Rubro inválido (${Object.keys(rubros.RUBROS).join(', ')})`);
    // Entrenamiento del bot: arranca con la plantilla del rubro (el dueño la completa)
    const infoNegocio = opts.config?.info_negocio || require('../rubros/entrenamiento').plantilla(rubro);
    opts = { ...opts, config: { ...(opts.config || {}), rubro, info_negocio: infoNegocio }, modulos: { ...rubros.modulosRubro(rubro), ...(MODULOS_PLAN[opts.plan] || {}), ...(opts.modulos || {}) } };
  }
  else if (MODULOS_PLAN[opts.plan]) opts = { ...opts, modulos: { ...MODULOS_PLAN[opts.plan], ...(opts.modulos || {}) } };
  if (!opts.nombre) fail('Falta el nombre');
  if (opts.plan && !PLANES.includes(opts.plan)) fail(`Plan inválido (${PLANES.join(', ')})`);
  // Validar todo lo validable antes de tocar ninguna base
  normalizarDominios(opts.dominios || []);
  normalizarModulos(opts.modulos || {});
  normalizarBranding(opts.branding || {});
  mergeConfig({}, opts.config || {});
  if (await slugOcupado(opts.slug)) fail(`Ya existe un tenant con slug "${opts.slug}"`, 409);
  await verificarDominiosLibres(normalizarDominios(opts.dominios || []));

  const existente = !!opts.dbUrl;
  if (!existente) {
    if (!opts.owner?.email || !opts.owner?.password) fail('Con schema nuevo hacen falta email y contraseña del owner');
    const tablas = await schemaTableCount(opts.slug);
    if (tablas !== null && tablas > 0) {
      fail(`Ya existe el schema ${schemaName(opts.slug)} con ${tablas} tablas: usá "base existente" o revisalo a mano`, 409);
    }
  }

  let schemaCreado = false;
  let dbUrl = opts.dbUrl;
  try {
    let base;
    if (existente) {
      base = await testConnection(dbUrl);
    } else {
      const previo = await schemaTableCount(opts.slug);
      dbUrl = await createTenantSchema(opts.slug);
      schemaCreado = previo === null;
      base = { db: schemaName(opts.slug), tablas: 0 };
    }

    const migrar = !existente || opts.migrar !== false;
    const migraciones = migrar ? await migrateDatabase(dbUrl) : { aplicadas: [], omitidas: true };
    let owner = null;
    if (opts.owner?.email) owner = await ensureOwner(dbUrl, opts.owner);

    const id = await registerTenant({ ...opts, dbUrl });
    return { id, slug: opts.slug, schemaCreado, base, migraciones, owner };
  } catch (e) {
    if (schemaCreado) {
      await dropTenantSchema(opts.slug).catch((err) => console.error(`[provision] rollback de ${schemaName(opts.slug)}:`, err.message));
    }
    throw e;
  }
}

/**
 * Edición. cambios: { nombre, plan, estado, dominios, modulos, branding, config, dbUrl }
 * modulos y branding se mezclan con lo guardado; config usa mergeConfig.
 * Devuelve la lista de campos tocados (para auditoría, sin valores secretos).
 */
async function actualizarTenant(id, cambios = {}) {
  const [[row]] = await getControlPool().execute('SELECT * FROM tenants WHERE id = ?', [id]);
  if (!row) fail('Tenant inexistente', 404);

  const sets = [];
  const vals = [];
  const tocados = [];
  const set = (col, val, nombre = col) => { sets.push(`${col} = ?`); vals.push(val); tocados.push(nombre); };

  if (cambios.nombre !== undefined) {
    if (!cambios.nombre || String(cambios.nombre).length > 150) fail('Nombre inválido');
    set('nombre', String(cambios.nombre));
  }
  if (cambios.plan !== undefined) {
    if (!PLANES.includes(cambios.plan)) fail(`Plan inválido (${PLANES.join(', ')})`);
    set('plan', cambios.plan);
  }
  if (cambios.producto !== undefined && cambios.producto !== row.producto) {
    if (!PRODUCTOS.includes(cambios.producto)) fail(`Producto inválido (${PRODUCTOS.join(', ')})`);
    set('producto', cambios.producto);
    // Pasar a Atiendex prende la agenda; salir de Atiendex vuelve a mostrar el CRM
    if (cambios.modulos === undefined) {
      cambios = { ...cambios, modulos: cambios.producto === 'atiendex' ? MODULOS_ATIENDEX : { crm_ventas: true } };
    }
  }
  if (cambios.estado !== undefined) {
    if (!ESTADOS.includes(cambios.estado)) fail(`Estado inválido (${ESTADOS.join(', ')})`);
    set('estado', cambios.estado);
  }
  if (cambios.dominios !== undefined) {
    const d = normalizarDominios(cambios.dominios);
    await verificarDominiosLibres(d, row.id);
    set('dominios', JSON.stringify(d));
  }
  if (cambios.modulos !== undefined) {
    set('modulos', JSON.stringify({ ...parseJSON(row.modulos, {}), ...normalizarModulos(cambios.modulos) }));
  }
  if (cambios.branding !== undefined) {
    const actual = parseJSON(row.branding, {});
    const nuevo = normalizarBranding(cambios.branding);
    for (const [k, v] of Object.entries(cambios.branding)) if (v === null || v === '') delete actual[k];
    set('branding', JSON.stringify({ ...actual, ...nuevo }));
  }
  if (cambios.config !== undefined) {
    set('config', JSON.stringify(mergeConfig(parseJSON(row.config, {}), cambios.config)));
    tocados.pop();
    tocados.push(...Object.keys(cambios.config).map((k) => `config.${k}`));
  }
  if (cambios.dbUrl !== undefined) {
    await testConnection(cambios.dbUrl);
    set('db_url_cifrada', encrypt(cambios.dbUrl), 'db_url');
  }
  if (!sets.length) return [];
  vals.push(id);
  await getControlPool().execute(`UPDATE tenants SET ${sets.join(', ')} WHERE id = ?`, vals);
  invalidate();
  return tocados;
}

module.exports = {
  crearTenant, actualizarTenant, registerTenant, ensureOwner, testConnection,
  createTenantSchema, dropTenantSchema, schemaTableCount, runSqlFile, mergeConfig,
  validarSlug, validarSlugNuevo, schemaName, quoteId, maskDbUrl, PLANES, PRODUCTOS, MODULOS_PLAN, MODULOS_ATIENDEX, productoDePlan, ESTADOS, CONFIG_KEYS, BRANDING_KEYS,
};
