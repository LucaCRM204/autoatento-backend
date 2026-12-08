/**
 * Pool de MySQL "seguro": el mismo pool de mysql2, con lo que la librería no trae.
 *
 *  - Tiempo máximo para conseguir una conexión (DB_ACQUIRE_TIMEOUT_MS, default 15 s). mysql2 deja
 *    el pedido en la cola para siempre (queueLimit 0, sin acquireTimeout): si las conexiones quedan
 *    tomadas, el pedido HTTP nunca responde. Acá tira un error claro (code POOL_TIMEOUT), con qué
 *    está ocupando las conexiones, y lo registra en Panel → Errores. Si la conexión llega tarde, se
 *    devuelve al pool al instante (no se pierde).
 *  - Tiempo máximo por consulta (DB_QUERY_TIMEOUT_MS, default 60 s): una consulta colgada (conexión
 *    muerta a mitad de camino) tira error y la conexión se descarta, en vez de esperar para siempre.
 *  - Conexiones retenidas: si alguien tiene una conexión más de DB_HOLD_WARN_MS (default 2 min),
 *    se registra en Errores con dónde se tomó (es una fuga: falta un release en un finally).
 *  - Cupo para tareas automáticas: lo que corre dentro de enTarea() (cobranzas, verificación de MP,
 *    cola de avisos, scanners) puede usar como mucho la mitad de las conexiones de cada pool; el
 *    resto queda siempre para el bot y el panel.
 *
 * Misma interfaz que el pool de mysql2/promise: query, execute, getConnection, end, escape, format.
 *
 * Regla para el código que toma una conexión (getConnection / transacción): mientras la tenga,
 * NO pedirle otra al mismo pool (pool.query, ajustes.get sin conn, etc.): pasarle la conexión a lo
 * que llame. Con pools chicos, N pedidos que esperan una segunda conexión se traban entre sí.
 */
const { AsyncLocalStorage } = require('async_hooks');
const mysql = require('mysql2/promise');

const num = (v, d) => (Number.isFinite(Number(v)) && String(v).trim() !== '' ? Number(v) : d);
const seg = (ms) => (ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`);
const opciones = () => ({
  adquirirMs: num(process.env.DB_ACQUIRE_TIMEOUT_MS, 15000),
  consultaMs: num(process.env.DB_QUERY_TIMEOUT_MS, 60000),
  retenidaMs: num(process.env.DB_HOLD_WARN_MS, 120000),
});

const tareaCtx = new AsyncLocalStorage();
/** Corre fn como tarea automática: sus conexiones cuentan en el cupo de tareas de cada pool. */
function enTarea(nombre, fn) {
  return tareaCtx.run({ nombre }, fn);
}
const tareaActual = () => tareaCtx.getStore()?.nombre || null;

/** Errores a Panel → Errores sin trabar nada (es asincrónico y no espera). Uno por minuto y por clave. */
const ultimoAviso = new Map();
function registrarError(clave, mensaje, extra) {
  const ahora = Date.now();
  if (ahora - (ultimoAviso.get(clave) || 0) < 60000) return;
  ultimoAviso.set(clave, ahora);
  console.error(`[db] ${mensaje}`);
  setImmediate(() => {
    try {
      require('../services/errores').registrar({ origen: 'back', tenant: null, metodo: 'DB', ruta: clave, status: 503, mensaje, extra })
        .catch(() => {});
    } catch { /* el registro de errores no puede romper la base */ }
  });
}

/** Línea del stack que no es de este archivo ni de node_modules: dónde se pidió la conexión. */
function dondeSePidio(stack) {
  const l = String(stack || '').split('\n').slice(1).map((x) => x.trim())
    .find((x) => !x.includes('poolSeguro.js') && !x.includes('node_modules') && !x.includes('node:internal') && !/\bdb\.js:/.test(x));
  return (l || '').replace(/^at\s+/, '').replace(/\(?[A-Z]:[\\/].*?autoatento-backend[\\/]/i, '(').slice(0, 200);
}

/**
 * @param {object} config        opciones de mysql2.createPool (uri, connectionLimit, ...)
 * @param {{ nombre: string }} o  nombre para los mensajes (ej. "control", "tenant demo")
 */
function crearPool(config, { nombre }) {
  const crudo = mysql.createPool(config);
  const limite = Math.max(1, Number(config.connectionLimit) || 10);
  const maxTareas = Math.max(1, Math.floor(limite / 2));
  const tomadas = new Map(); // id -> { at, donde, tarea }
  let siguienteId = 0;
  let tareasEnUso = 0;
  const colaTareas = []; // resolvers esperando cupo de tareas

  const ocupacion = () => {
    const p = crudo.pool;
    return {
      pool: nombre, limite, en_uso: tomadas.size, esperando: p?._connectionQueue?.length ?? null,
      tareas: `${tareasEnUso}/${maxTareas}`,
      tomadas: [...tomadas.values()].map((t) => `${t.donde || '?'}${t.tarea ? ` [tarea ${t.tarea}]` : ''} hace ${Math.round((Date.now() - t.at) / 1000)} s`),
    };
  };

  function errorOcupado(ms) {
    const o = ocupacion();
    const e = new Error(`Base de datos ocupada: no hubo una conexión libre en el pool "${nombre}" en ${seg(ms)} (${o.en_uso} de ${limite} en uso${o.esperando ? `, ${o.esperando} esperando` : ''})`);
    e.code = 'POOL_TIMEOUT';
    e.status = 503;
    registrarError(`pool:${nombre}`, e.message, o);
    return e;
  }

  /** Espera cupo de tareas hasta `hasta` (timestamp). */
  function cupoTarea(hasta) {
    if (tareasEnUso < maxTareas) { tareasEnUso++; return Promise.resolve(); }
    return new Promise((resolve, reject) => {
      const w = { resolve: () => { clearTimeout(t); tareasEnUso++; resolve(); } };
      const t = setTimeout(() => {
        const i = colaTareas.indexOf(w);
        if (i >= 0) colaTareas.splice(i, 1);
        reject(errorOcupado(opciones().adquirirMs));
      }, Math.max(0, hasta - Date.now()));
      colaTareas.push(w);
    });
  }
  function soltarCupoTarea() {
    tareasEnUso = Math.max(0, tareasEnUso - 1);
    const w = colaTareas.shift();
    if (w) w.resolve();
  }

  /** Consulta con tiempo máximo: si vence, la conexión se descarta (puede haber quedado colgada). */
  function conTimeoutConsulta(conn, metodo, args, alVencer) {
    const ms = opciones().consultaMs;
    let timer;
    const vence = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const sql = typeof args[0] === 'string' ? args[0] : args[0]?.sql;
        const e = new Error(`Consulta sin respuesta en ${seg(ms)} en el pool "${nombre}": ${String(sql || '').replace(/\s+/g, ' ').slice(0, 120)}`);
        e.code = 'QUERY_TIMEOUT';
        e.status = 503;
        registrarError(`consulta:${nombre}`, e.message, { pool: nombre });
        alVencer();
        reject(e);
      }, ms);
    });
    return Promise.race([conn[metodo](...args), vence]).finally(() => clearTimeout(timer));
  }

  async function getConnection() {
    const { adquirirMs } = opciones();
    const hasta = Date.now() + adquirirMs;
    const tarea = tareaActual();
    const donde = dondeSePidio(new Error().stack);
    if (tarea) await cupoTarea(hasta);
    let conn;
    try {
      const pedido = crudo.getConnection();
      let timer;
      const vence = new Promise((_, reject) => { timer = setTimeout(() => reject(errorOcupado(adquirirMs)), Math.max(0, hasta - Date.now())); });
      try {
        conn = await Promise.race([pedido, vence]);
      } catch (e) {
        pedido.then((c) => c.release()).catch(() => {}); // si llega tarde, vuelve al pool
        throw e;
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      if (tarea) soltarCupoTarea();
      throw e;
    }

    const id = ++siguienteId;
    tomadas.set(id, { at: Date.now(), donde, tarea });
    let suelta = false;
    const soltar = (destruir) => {
      if (suelta) return;
      suelta = true;
      tomadas.delete(id);
      if (tarea) soltarCupoTarea();
      try { if (destruir) conn.destroy(); else conn.release(); } catch { /* ya estaba cerrada */ }
    };
    // Proxy: query/execute con tiempo máximo y release idempotente; el resto pasa igual
    return new Proxy(conn, {
      get(target, prop) {
        if (prop === 'release') return () => soltar(false);
        if (prop === 'destroy') return () => soltar(true);
        if (prop === 'query' || prop === 'execute') return (...args) => conTimeoutConsulta(target, prop, args, () => soltar(true));
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  }

  async function conConexion(metodo, args) {
    const c = await getConnection();
    try {
      return await c[metodo](...args);
    } finally {
      c.release(); // si la consulta venció, ya se descartó y esto no hace nada
    }
  }

  // Conexiones retenidas demasiado tiempo: casi siempre falta un release en un finally
  const vigia = setInterval(() => {
    const { retenidaMs } = opciones();
    for (const t of tomadas.values()) {
      if (Date.now() - t.at > retenidaMs) {
        registrarError(`retenida:${nombre}:${t.donde}`, `Conexión del pool "${nombre}" tomada hace ${Math.round((Date.now() - t.at) / 1000)} s sin devolver (${t.donde || 'origen desconocido'})`, ocupacion());
      }
    }
  }, 30000);
  vigia.unref();

  return {
    query: (...args) => conConexion('query', args),
    execute: (...args) => conConexion('execute', args),
    getConnection,
    end: () => { clearInterval(vigia); return crudo.end(); },
    escape: (v) => crudo.escape(v),
    escapeId: (v) => crudo.escapeId(v),
    format: (sql, values) => crudo.format(sql, values),
    on: (...a) => crudo.on(...a),
    get pool() { return crudo.pool; },
    ocupacion,
  };
}

module.exports = { crearPool, enTarea, tareaActual };
