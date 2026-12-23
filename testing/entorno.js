/**
 * Entorno de los tests de aislamiento (Fase 4).
 *
 * Cada corrida usa su propio espacio en la base de desarrollo:
 *   schemas  crm_test_<run>_a, crm_test_<run>_b
 *   tenants  test-<run>-a, test-<run>-b   (dominio propio crm.test-<run>-a.test, ...)
 *   superadmin test-<run>@pymeatenta.test
 * y lo borra al terminar. Al arrancar también borra restos de corridas
 * anteriores que se hayan cortado (crm_test_* / test-*), pero SOLO si tienen
 * más de RESTOS_HORAS: el id de la corrida empieza con la hora en que arrancó.
 * Antes borraba todo crm_test_*, y si dos corridas se pisaban (una que quedó
 * en segundo plano, o los E2E mientras corren los tests) la segunda le borraba
 * las bases a la primera a mitad de camino: 503/404 "intermitentes".
 * Nunca toca otros schemas ni tenants (demo-norte / demo-sur de dev:seed quedan intactos).
 *
 * MySQL de los tests: TEST_MYSQL_URL (un MySQL local en Docker: `npm run db:test`), no la base de
 * desarrollo por el proxy público de Railway (ahí las conexiones a veces quedan medio abiertas y un
 * test se cuelga). Cada corrida usa además SU PROPIA base de control (ctl_test_<run>): los ajustes
 * globales (tope de IA, cola de avisos, planes…) no se pisan entre corridas, y se borra al terminar.
 * Para correr igual contra la base de desarrollo (no recomendado): TESTS_EN_DEV=1.
 *
 * No va dentro de test/ para que `node --test` no lo tome como archivo de tests.
 */
require('dotenv').config();
const crypto = require('crypto');

// <hora de arranque en base36, 8 caracteres><2 al azar>: así la limpieza sabe la edad de cada resto
const RUN = `${Date.now().toString(36).padStart(8, '0')}${crypto.randomBytes(1).toString('hex')}`;
const CONTROL_DB_TEST = `ctl_test_${RUN}`;

// Antes de cargar tenancy/env: el servidor de los tests y la base de control de esta corrida.
// El server de los tests (scripts/lib/test-server.js) hereda process.env, así usa lo mismo.
if (process.env.NODE_ENV === 'production') throw new Error('Los tests no corren con NODE_ENV=production');
if (process.env.TEST_MYSQL_URL) {
  process.env.DEV_MYSQL_URL = process.env.TEST_MYSQL_URL;
} else if (process.env.TESTS_EN_DEV !== '1') {
  throw new Error('Los tests corren contra un MySQL local: `npm run db:test` y TEST_MYSQL_URL=mysql://root:pymeatenta-test@127.0.0.1:3317/ en el .env (o TESTS_EN_DEV=1 para usar la base de desarrollo)');
}
delete process.env.CONTROL_DB_URL;
delete process.env.TENANT_DB_SERVER_URL;
process.env.CONTROL_DB_NAME = CONTROL_DB_TEST;

require('../tenancy/env');
const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');
const env = require('../tenancy/env');
const provision = require('../tenancy/provision');
const registry = require('../tenancy/registry');
const { getControlPool, closeControlPool, createControlDatabase, ensureControlSchema } = require('../tenancy/control');
const { closeAll } = require('../tenancy/pools');
const { nowInTz } = require('../tenancy/time');

if (!process.env.DEV_MYSQL_URL) throw new Error('Falta TEST_MYSQL_URL en el .env');

const RESTOS_HORAS = 3;

/** true si el id de corrida es de hace más de RESTOS_HORAS (o tiene el formato viejo). */
function esResto(run) {
  if (!/^[0-9a-z]{10}$/.test(run)) return true; // formato viejo (6 hex): de antes del cambio
  const ts = parseInt(run.slice(0, 8), 36);
  return !Number.isFinite(ts) || Date.now() - ts > RESTOS_HORAS * 3600 * 1000;
}
const PASSWORD = `Test-${crypto.randomBytes(8).toString('hex')}`;
const SA_EMAIL = `test-${RUN}@pymeatenta.test`;
const SA_PASSWORD = `Sa-${crypto.randomBytes(10).toString('hex')}`;
const PREFIJO = `test-${RUN}-`;

const schemaDe = (sufijo) => `crm_test_${RUN}_${sufijo}`;
const q = (n) => `\`${String(n).replace(/`/g, '')}\``;

async function servidor() {
  return mysql.createConnection({ uri: env.tenantServerUrl() });
}

/** Borra restos de corridas anteriores (crm_test_* y tenants test-*) que ya no pueden estar corriendo. */
async function limpiarRestos() {
  const c = await servidor();
  try {
    const [dbs] = await c.query("SHOW DATABASES LIKE 'crm\\_test\\_%'");
    for (const row of dbs) {
      const nombre = Object.values(row)[0];
      const run = /^crm_test_(.+)_[^_]+$/.exec(nombre)?.[1] || '';
      if (run !== RUN && esResto(run)) await c.query(`DROP DATABASE IF EXISTS ${q(nombre)}`);
    }
    // Bases de control de corridas viejas que se cortaron
    const [ctls] = await c.query('SHOW DATABASES LIKE ?', ['ctl\\_test\\_%']);
    for (const row of ctls) {
      const nombre = Object.values(row)[0];
      const run = nombre.slice('ctl_test_'.length);
      if (run !== RUN && esResto(run)) await c.query(`DROP DATABASE IF EXISTS ${q(nombre)}`);
    }
  } finally {
    await c.end();
  }
  const ctrl = getControlPool();
  const [ts] = await ctrl.query("SELECT id, slug FROM tenants WHERE slug LIKE 'test-%'");
  const viejos = ts.filter((t) => { const run = /^test-([^-]+)-/.exec(t.slug)?.[1] || ''; return run !== RUN && esResto(run); }).map((t) => t.id);
  if (viejos.length) {
    await ctrl.query('DELETE FROM audit_log WHERE tenant_id IN (?)', [viejos]);
    await ctrl.query('DELETE FROM tenants WHERE id IN (?)', [viejos]);
  }
  const [sas] = await ctrl.query("SELECT id, email FROM superadmins WHERE email LIKE 'test-%@pymeatenta.test'");
  const saViejos = sas.filter((x) => { const run = /^test-([^@]+)@/.exec(x.email)?.[1] || ''; return run !== RUN && esResto(run); }).map((x) => x.id);
  if (saViejos.length) await ctrl.query('DELETE FROM superadmins WHERE id IN (?)', [saViejos]);
}

/** Borra lo de ESTA corrida (al terminar). */
async function limpiarPropio() {
  const c = await servidor();
  try {
    const [dbs] = await c.query('SHOW DATABASES LIKE ?', [`crm\\_test\\_${RUN}\\_%`]);
    for (const row of dbs) await c.query(`DROP DATABASE IF EXISTS ${q(Object.values(row)[0])}`);
  } finally {
    await c.end();
  }
  const ctrl = getControlPool();
  const [ts] = await ctrl.query('SELECT id FROM tenants WHERE slug LIKE ?', [`test-${RUN}-%`]);
  if (ts.length) {
    await ctrl.query('DELETE FROM audit_log WHERE tenant_id IN (?)', [ts.map((t) => t.id)]);
    await ctrl.query('DELETE FROM tenants WHERE id IN (?)', [ts.map((t) => t.id)]);
  }
  await ctrl.query('DELETE FROM superadmins WHERE email = ?', [SA_EMAIL]);
}

function local(tz, minutos) {
  const n = nowInTz(tz, new Date(Date.now() + minutos * 60 * 1000));
  return { fecha: n.date, hora: `${n.time}:00`, dt: `${n.date} ${n.time}:00` };
}

/**
 * Crea un tenant de prueba con datos marcados con `marca` (texto único de la
 * corrida) en todas las tablas que se verifican: leads, notas, alertas,
 * recordatorios, tareas, wa_messages, agent_actions.
 */
async function crearTenant(sufijo, { modulos = {}, tz = 'America/Argentina/Buenos_Aires', rubro = null, config = {} } = {}) {
  const slug = `${PREFIJO}${sufijo}`;
  const marca = `Marca${sufijo.toUpperCase()}${RUN}`;
  const c = await servidor();
  try {
    await c.query(`CREATE DATABASE ${q(schemaDe(sufijo))} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } finally {
    await c.end();
  }
  const dbUrl = env.withDatabase(env.tenantServerUrl(), schemaDe(sufijo));
  const keys = { 'whatsapp-bot': crypto.randomBytes(16).toString('hex'), 'sheet-emanuel': crypto.randomBytes(16).toString('hex') };
  const r = await provision.crearTenant({
    slug, nombre: `Test ${marca}`, plan: 'pro', dbUrl, migrar: true, rubro,
    dominios: [`crm.${slug}.test`], // dominio propio simulado (<slug>.localhost resuelve solo)
    modulos,
    branding: { nombre: `Concesionaria ${marca}` },
    config: { timezone: tz, marcas: ['fiat'], marca_default: 'fiat', wa_bot_url: 'http://127.0.0.1:9/bot', lead_api_keys: keys, ...config },
    owner: { email: 'owner@test.local', password: PASSWORD, name: `Owner ${marca}` },
  });

  const db = await mysql.createConnection({ uri: dbUrl });
  try {
    const hash = await bcrypt.hash(PASSWORD, 8);
    const ins = async (sql, p) => (await db.execute(sql, p))[0].insertId;
    const owner = r.owner.id;
    const sup = await ins("INSERT INTO users (name, email, password, role, role_id, reportsTo) VALUES (?, 'super@test.local', ?, 'supervisor', 4, ?)", [`Super ${marca}`, hash, owner]);
    const v1 = await ins("INSERT INTO users (name, email, password, role, role_id, reportsTo) VALUES (?, 'vend1@test.local', ?, 'vendedor', 5, ?)", [`Vend1 ${marca}`, hash, sup]);
    const v2 = await ins("INSERT INTO users (name, email, password, role, role_id, reportsTo) VALUES (?, 'vend2@test.local', ?, 'vendedor', 5, ?)", [`Vend2 ${marca}`, hash, sup]);
    const lead = await ins(
      "INSERT INTO leads (nombre, telefono, modelo, marca, estado, fuente, assigned_to, created_by, assigned_at) VALUES (?, '1155550001', 'Modelo', 'fiat', 'contactado', 'community', ?, ?, NOW())",
      [`Lead ${marca}`, v1, owner]);
    const ofertado = await ins(
      "INSERT INTO leads (nombre, telefono, modelo, estado, fuente, pending_acceptance, current_offer_to, acceptance_expires_at) VALUES (?, '1100000000', 'Modelo', 'nuevo', 'community', 1, ?, NOW() - INTERVAL 5 MINUTE)",
      [`Ofertado ${marca}`, v1]);
    await db.execute('INSERT INTO notas_internas (lead_id, texto, usuario, user_id) VALUES (?, ?, ?, ?)', [lead, `Nota ${marca}`, `Super ${marca}`, sup]);
    await db.execute("INSERT INTO alertas (user_id, type, message, lead_id) VALUES (?, 'manual', ?, ?)", [owner, `Alerta ${marca}`, lead]);
    const fut = local(tz, 24 * 60);
    await db.execute('INSERT INTO recordatorios (lead_id, fecha, hora, descripcion, created_by) VALUES (?, ?, ?, ?, ?)', [lead, fut.fecha, fut.hora, `Recordatorio ${marca}`, sup]);
    const venc = local(tz, -5);
    await db.execute('INSERT INTO recordatorios (lead_id, fecha, hora, descripcion, created_by) VALUES (?, ?, ?, ?, ?)', [lead, venc.fecha, venc.hora, `Vencido ${marca}`, sup]);
    await db.execute("INSERT INTO tareas_asignadas (lead_id, asignado_a, created_by, fecha_limite, descripcion) VALUES (?, ?, ?, ?, ?)", [lead, v1, sup, fut.dt, `Tarea ${marca}`]);
    await db.execute("INSERT INTO wa_messages (session_id, lead_id, phone, direction, message) VALUES (?, ?, '5491155550001', 'in', ?)", [`user_${v1}`, lead, `WhatsApp ${marca}`]);
    await db.execute("INSERT INTO agent_actions (lead_id, tool, args, reason, status) VALUES (?, 'add_nota', '{}', ?, 'pending')", [lead, `Accion ${marca}`]);
    return { id: r.id, slug, sufijo, marca, rubro: rubro || 'concesionaria', dbUrl, keys, ids: { owner, sup, v1, v2, lead, ofertado }, migraciones: r.migraciones };
  } finally {
    await db.end();
  }
}

async function crearSuperadmin() {
  await getControlPool().execute(
    'INSERT INTO superadmins (email, password, nombre, activo) VALUES (?, ?, ?, 1)',
    [SA_EMAIL, await bcrypt.hash(SA_PASSWORD, 8), `Test ${RUN}`]);
}

/** Borra todo lo de esta corrida. */
async function limpiar() {
  try {
    await limpiarPropio();
  } finally {
    await closeAll();
    await closeControlPool();
    // La base de control de esta corrida
    const c = await servidor().catch(() => null);
    if (c) {
      await c.query(`DROP DATABASE IF EXISTS ${q(CONTROL_DB_TEST)}`).catch((e) => console.error('No se pudo borrar la base de control de la corrida:', e.message));
      await c.end().catch(() => {});
    }
  }
}

async function preparar() {
  await createControlDatabase();
  await ensureControlSchema();
  await limpiarRestos();
  registry.invalidate();
}

/** Consulta directa a la base de un tenant de prueba. */
async function enBase(tenant, sql, params = []) {
  const c = await mysql.createConnection({ uri: tenant.dbUrl });
  try {
    const [rows] = await c.query(sql, params);
    return rows;
  } finally {
    await c.end();
  }
}

/** Espera hasta que fn() devuelva algo truthy (o vence el plazo). */
async function esperar(fn, { ms = 30000, cada = 500 } = {}) {
  const hasta = Date.now() + ms;
  let ultimo;
  while (Date.now() < hasta) {
    ultimo = await fn();
    if (ultimo) return ultimo;
    await new Promise((r) => setTimeout(r, cada));
  }
  return ultimo;
}

module.exports = {
  RUN, PASSWORD, SA_EMAIL, SA_PASSWORD, PREFIJO, CONTROL_DB_TEST,
  preparar, crearTenant, crearSuperadmin, limpiar, enBase, esperar, schemaDe, esResto,
};
