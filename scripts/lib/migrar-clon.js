/**
 * Migración de un CRM clon (una base MySQL propia, como la de Fiat Auto del
 * Sol / crm5) a tenant de Sando Call, en tres pasos separados:
 *
 *   1. inspeccionar(dbUrl)  SOLO LECTURA: tablas, filas, estados y fuentes en
 *                           uso, migraciones pendientes. No crea nada (ni la
 *                           tabla schema_migrations).
 *   2. registrar(...)       da de alta el tenant como "base existente", SIN
 *                           migrar y SUSPENDIDO (no corre tareas en segundo
 *                           plano sobre la base hasta reactivarlo). Agrega a la
 *                           config del CRM las etapas y fuentes que la base usa
 *                           y la plantilla no tiene, así no "desaparece" nada.
 *   3. migrar(dbUrl)        aplica las migraciones pendientes y verifica que no
 *                           se perdió ninguna fila (cuenta antes y después).
 *
 * Nunca borra datos. Las guardas de producción están en el script que lo usa
 * (scripts/migrar-fiat.js).
 */
const fs = require('fs');
const mysql = require('mysql2/promise');
const rubros = require('../../rubros');
const provision = require('../../tenancy/provision');
const { listMigrations, migrateDatabase } = require('../../tenancy/migrate');

/** Tablas cuyo conteo de filas se compara antes y después de migrar. */
const TABLAS_CLAVE = [
  'users', 'leads', 'notas_internas', 'alertas', 'recordatorios', 'tareas_asignadas',
  'wa_messages', 'wa_conversations', 'cotizaciones', 'presupuestos', 'metas', 'call_logs',
  'agent_actions', 'agent_runs', 'agent_events',
];
const KEY_RE = /^[a-z0-9][a-z0-9_]{0,39}$/i;

const etiquetaDe = (key) => String(key).replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()).slice(0, 40);

async function conectar(dbUrl) {
  return mysql.createConnection({ uri: dbUrl, connectTimeout: 15000 });
}

async function tablasDe(c) {
  const [rows] = await c.query('SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()');
  return new Set(rows.map((r) => r.t));
}

async function contarFilas(c, tablas) {
  const out = {};
  for (const t of TABLAS_CLAVE) {
    if (!tablas.has(t)) continue;
    const [[r]] = await c.query(`SELECT COUNT(*) AS n FROM \`${t}\``);
    out[t] = Number(r.n);
  }
  return out;
}

/** Migraciones pendientes sin escribir nada (migrateDatabase con dryRun crea schema_migrations). */
async function pendientesSoloLectura(c, tablas) {
  const todas = listMigrations();
  if (!tablas.has('schema_migrations')) return { pendientes: todas.map((m) => m.version), modificadas: [] };
  const [rows] = await c.query('SELECT version, checksum FROM schema_migrations');
  const hechas = new Map(rows.map((r) => [r.version, r.checksum]));
  return {
    pendientes: todas.filter((m) => !hechas.has(m.version)).map((m) => m.version),
    modificadas: todas.filter((m) => hechas.has(m.version) && hechas.get(m.version) !== m.checksum).map((m) => m.version),
  };
}

async function inspeccionar(dbUrl, { rubro = 'concesionaria' } = {}) {
  const c = await conectar(dbUrl);
  try {
    const [[{ db, version }]] = await c.query('SELECT DATABASE() AS db, VERSION() AS version');
    if (!db) throw new Error('La connection string no indica la base (falta /<base> al final)');
    const tablas = await tablasDe(c);
    if (!tablas.has('users') || !tablas.has('leads')) throw new Error(`La base ${db} no parece un CRM (no tiene users y leads)`);
    const filas = await contarFilas(c, tablas);
    const [estados] = await c.query('SELECT estado AS k, COUNT(*) AS n FROM leads GROUP BY estado ORDER BY n DESC');
    const [fuentes] = await c.query('SELECT fuente AS k, COUNT(*) AS n FROM leads GROUP BY fuente ORDER BY n DESC');
    const [marcas] = await c.query('SELECT marca AS k, COUNT(*) AS n FROM leads GROUP BY marca ORDER BY n DESC');
    const [roles] = await c.query('SELECT role AS k, SUM(active = 1) AS activos, COUNT(*) AS n FROM users GROUP BY role');
    const [owners] = await c.query("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND active = 1");

    const p = rubros.plantilla(rubro);
    const etapasPlantilla = new Set(p.etapas.map((e) => e.key));
    const fuentesPlantilla = new Set(p.fuentes.map((f) => f.key));
    const estadosNuevos = estados.map((e) => e.k).filter((k) => k && !etapasPlantilla.has(k));
    const fuentesNuevas = fuentes.map((f) => f.k).filter((k) => k && !fuentesPlantilla.has(k));
    const migr = await pendientesSoloLectura(c, tablas);
    const esperadas = ['users', 'leads', 'notas_internas', 'recordatorios', 'wa_messages'];

    return {
      db, version, tablas: tablas.size, filas,
      faltan_tablas: esperadas.filter((t) => !tablas.has(t)),
      estados, fuentes, marcas, roles,
      owners_activos: Number(owners[0].n),
      estados_nuevos: estadosNuevos,
      fuentes_nuevas: fuentesNuevas,
      ...migr,
    };
  } finally {
    await c.end().catch(() => {});
  }
}

/**
 * Overrides de config.crm para no perder etapas ni fuentes que la base usa.
 * Las claves que no son válidas (ej. con guiones) se informan y no se agregan:
 * los leads con esos valores se siguen viendo con el texto crudo.
 */
function crmParaClon(rubro, insp) {
  const p = rubros.plantilla(rubro);
  const crm = {};
  const invalidas = [];
  const etapasExtra = [];
  for (const k of insp.estados_nuevos) {
    if (KEY_RE.test(k)) etapasExtra.push({ key: k, label: etiquetaDe(k), color: 'gris', tipo: 'abierta' });
    else invalidas.push(`estado "${k}"`);
  }
  const fuentesExtra = [];
  for (const k of insp.fuentes_nuevas) {
    if (KEY_RE.test(k)) fuentesExtra.push({ key: k, label: etiquetaDe(k), icono: '📥', color: 'gris' });
    else invalidas.push(`fuente "${k}"`);
  }
  if (etapasExtra.length) crm.etapas = [...p.etapas, ...etapasExtra];
  if (fuentesExtra.length) crm.fuentes = [...p.fuentes, ...fuentesExtra];
  if (Object.keys(crm).length) rubros.mergeCrm({}, crm); // valida
  return { crm, invalidas, etapasExtra: etapasExtra.map((e) => e.key), fuentesExtra: fuentesExtra.map((f) => f.key) };
}

/**
 * Registra el clon como tenant: base existente, sin migrar, suspendido.
 * opts: { slug, nombre, plan, rubro, dominios, marcas, timezone, waBotUrl, sheetFuentes, branding }
 */
async function registrar(dbUrl, opts, insp) {
  const rubro = opts.rubro || 'concesionaria';
  const { crm, invalidas, etapasExtra, fuentesExtra } = crmParaClon(rubro, insp);
  const marcas = opts.marcas?.length ? opts.marcas : ['fiat'];
  const r = await provision.crearTenant({
    slug: opts.slug,
    nombre: opts.nombre,
    plan: opts.plan || 'pro',
    rubro,
    estado: 'suspendido',
    dominios: opts.dominios || [],
    branding: { nombre: opts.nombre, ...(opts.branding || {}) },
    config: {
      timezone: opts.timezone || 'America/Argentina/Buenos_Aires',
      pais: 'Argentina', prefijo_telefonico: '54', moneda: 'ARS',
      marcas, marca_default: marcas[0],
      ...(opts.waBotUrl ? { wa_bot_url: opts.waBotUrl } : {}),
      ...(opts.sheetFuentes ? { sheet_fuentes: opts.sheetFuentes } : {}),
      ...(Object.keys(crm).length ? { crm } : {}),
    },
    dbUrl,
    migrar: false,
  });
  return { id: r.id, slug: r.slug, base: r.base, etapasExtra, fuentesExtra, invalidas };
}

/** Verifica que el archivo de backup exista y tenga datos de leads. */
function verificarBackup(ruta) {
  if (!ruta) throw new Error('Falta --backup <archivo .sql>: hacé el backup antes de migrar (MULTITENANT.md 14.4)');
  if (!fs.existsSync(ruta)) throw new Error(`No existe el backup ${ruta}`);
  const st = fs.statSync(ruta);
  if (st.size < 1024) throw new Error(`El backup ${ruta} pesa ${st.size} bytes: parece vacío`);
  // Busca el INSERT de leads leyendo por partes (el dump puede ser grande)
  const fd = fs.openSync(ruta, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let pos = 0;
    let cola = '';
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (!n) break;
      const txt = cola + buf.toString('utf8', 0, n);
      if (txt.includes('INSERT INTO `leads`')) return { ok: true, bytes: st.size };
      cola = txt.slice(-64);
      pos += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  throw new Error(`El backup ${ruta} no tiene INSERT INTO \`leads\`: ¿es de la base correcta? (en PowerShell usá --result-file, no >)`);
}

/** Aplica las migraciones pendientes y compara filas antes/después. */
async function migrar(dbUrl) {
  const c = await conectar(dbUrl);
  let antes;
  try {
    antes = await contarFilas(c, await tablasDe(c));
  } finally {
    await c.end().catch(() => {});
  }
  const r = await migrateDatabase(dbUrl);
  const c2 = await conectar(dbUrl);
  let despues;
  try {
    despues = await contarFilas(c2, await tablasDe(c2));
  } finally {
    await c2.end().catch(() => {});
  }
  const perdidas = Object.entries(antes).filter(([t, n]) => (despues[t] ?? 0) < n).map(([t, n]) => `${t}: ${n} -> ${despues[t] ?? 0}`);
  return { aplicadas: r.aplicadas, modificadas: r.modificadas, antes, despues, perdidas };
}

module.exports = { inspeccionar, registrar, migrar, verificarBackup, crmParaClon, TABLAS_CLAVE };
