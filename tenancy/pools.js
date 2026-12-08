/**
 * Pools de MySQL por tenant, creados recién cuando se usan (lazy).
 *
 * - connectionLimit TENANT_POOL_LIMIT (default 4): el bot, el panel y las
 *   tareas automáticas a la vez. Las tareas (enTarea) usan como mucho la
 *   mitad, así siempre quedan 2 para el bot y el panel. maxIdle 1: sin uso,
 *   queda una sola conexión abierta por tenant (con 30 tenants a pleno:
 *   30 × 4 + 10 de control = 130 de las 151 de MySQL; en reposo, ~30).
 *   Ojo: una transacción que tiene una conexión tomada no le pide otra al
 *   pool (pasarle la conexión a las funciones que llama), o se traba.
 * - Tiempo máximo para conseguir conexión y por consulta: tenancy/poolSeguro.js.
 * - Un pool sin uso por TENANT_POOL_IDLE_MS (default 30 min) se cierra.
 * - Si la db_url del tenant cambia (ej. se lo apunta a otra base), el pool
 *   viejo se cierra y se crea uno nuevo.
 */
const env = require('./env');
const registry = require('./registry');
const { crearPool } = require('./poolSeguro');

const pools = new Map(); // tenantId -> { pool, url, lastUsed }

function createPool(url, nombre) {
  return crearPool({
    uri: url,
    waitForConnections: true,
    connectionLimit: env.TENANT_POOL_LIMIT,
    maxIdle: 1,
    idleTimeout: 60000,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 30000, // una conexión muerta se detecta en minutos, no en ~2 h
    // Las bases guardan UTC (NOW() de MySQL en Railway). Con 'Z', mysql2 lee y
    // escribe las fechas de JS en UTC sin depender de la zona horaria del
    // proceso (antes: 'local', que solo coincidía si el proceso corría en UTC).
    timezone: 'Z',
  }, { nombre: `tenant ${nombre}` });
}

function closeEntry(id, entry, motivo) {
  pools.delete(id);
  entry.pool.end().catch((e) => console.error(`[pools] cerrando pool del tenant #${id}:`, e.message));
  if (process.env.TENANCY_DEBUG) console.log(`[pools] pool del tenant #${id} cerrado (${motivo})`);
}

function getPool(tenant) {
  const url = registry.dbUrlOf(tenant);
  if (!url) throw new Error(`El tenant "${tenant.slug}" no tiene connection string utilizable`);
  let entry = pools.get(tenant.id);
  if (entry && entry.url !== url) {
    closeEntry(tenant.id, entry, 'cambió la db_url');
    entry = null;
  }
  if (!entry) {
    entry = { pool: createPool(url, tenant.slug), url, lastUsed: Date.now() };
    pools.set(tenant.id, entry);
  }
  entry.lastUsed = Date.now();
  return entry.pool;
}

function sweepIdle(now = Date.now()) {
  for (const [id, entry] of pools) {
    if (now - entry.lastUsed > env.TENANT_POOL_IDLE_MS) closeEntry(id, entry, 'inactivo');
  }
}

const sweeper = setInterval(sweepIdle, Math.min(5 * 60 * 1000, env.TENANT_POOL_IDLE_MS));
sweeper.unref();

async function closeAll() {
  const all = [...pools.entries()];
  pools.clear();
  await Promise.allSettled(all.map(([, e]) => e.pool.end()));
}

const stats = () => [...pools.entries()].map(([id, e]) => ({ tenantId: id, lastUsed: new Date(e.lastUsed).toISOString() }));

module.exports = { getPool, closeAll, sweepIdle, stats };
