/**
 * tenancy/poolSeguro.js contra un MySQL real (el de los tests): tiempo máximo para conseguir
 * conexión, tiempo máximo por consulta (incluida una conexión "medio abierta", como la que colgó
 * aislamiento.test.js por el proxy público de Railway), cupo de las tareas automáticas y registro
 * en Panel → Errores.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const E = require('../testing/entorno');
const env = require('../tenancy/env');
const { crearPool, enTarea } = require('../tenancy/poolSeguro');
const { getControlPool } = require('../tenancy/control');

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

/** Proxy TCP hacia MySQL que se puede "congelar": deja de pasar datos sin cerrar la conexión. */
function proxyCongelable(destino) {
  const u = new URL(destino);
  const estado = { congelado: false, sockets: new Set() };
  const server = net.createServer((cli) => {
    const srv = net.connect(Number(u.port || 3306), u.hostname);
    estado.sockets.add(cli); estado.sockets.add(srv);
    cli.on('data', (d) => { if (!estado.congelado) srv.write(d); });
    srv.on('data', (d) => { if (!estado.congelado) cli.write(d); });
    const fin = () => { cli.destroy(); srv.destroy(); };
    cli.on('error', fin); srv.on('error', fin); cli.on('close', fin); srv.on('close', fin);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const p = new URL(destino);
    p.hostname = '127.0.0.1';
    p.port = String(server.address().port);
    resolve({ url: p.toString(), estado, cerrar: () => { estado.sockets.forEach((s) => s.destroy()); return new Promise((r) => server.close(r)); } });
  }));
}

const conEnv = async (vars, fn) => {
  const antes = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(antes)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

describe('pool seguro: nunca espera para siempre', () => {
  const url = () => env.withDatabase(env.tenantServerUrl(), null);
  before(() => E.preparar());
  after(() => E.limpiar());

  it('sin conexiones libres tira POOL_TIMEOUT a tiempo, con qué la está ocupando, y lo registra en Errores', async () => {
    const pool = crearPool({ uri: url(), connectionLimit: 1 }, { nombre: 'prueba-adquirir' });
    try {
      await conEnv({ DB_ACQUIRE_TIMEOUT_MS: '400' }, async () => {
        const tomada = await pool.getConnection();
        const t0 = Date.now();
        await assert.rejects(pool.query('SELECT 1'), (e) => {
          assert.equal(e.code, 'POOL_TIMEOUT');
          assert.match(e.message, /pool "prueba-adquirir".*1 de 1 en uso/);
          return true;
        });
        assert.ok(Date.now() - t0 < 2000, 'no esperó de más');
        tomada.release();
        tomada.release(); // release dos veces no rompe nada
        // La conexión que llegó tarde volvió al pool: sigue andando
        const [[r]] = await pool.query('SELECT 2 AS n');
        assert.equal(r.n, 2);
      });
      let fila;
      for (let i = 0; i < 20 && !fila; i++) {
        await espera(100);
        [[fila]] = await getControlPool().query("SELECT mensaje, extra FROM errores WHERE ruta = 'pool:prueba-adquirir'");
      }
      assert.ok(fila, 'quedó en Panel → Errores');
      assert.match(fila.mensaje, /Base de datos ocupada/);
      assert.match(JSON.stringify(fila.extra), /poolSeguro\.test\.js/, 'dice dónde se tomó la conexión');
    } finally {
      await pool.end();
    }
  });

  it('una consulta que no vuelve (conexión medio abierta) tira QUERY_TIMEOUT y la conexión se descarta', async () => {
    const proxy = await proxyCongelable(url());
    const pool = crearPool({ uri: proxy.url, connectionLimit: 2 }, { nombre: 'prueba-congelada' });
    try {
      await conEnv({ DB_QUERY_TIMEOUT_MS: '600' }, async () => {
        const [[ok]] = await pool.query('SELECT 1 AS n');
        assert.equal(ok.n, 1);
        proxy.estado.congelado = true; // como el proxy de Railway: el socket sigue "abierto" y no contesta nadie
        const t0 = Date.now();
        await assert.rejects(pool.query('SELECT 3 AS n'), (e) => e.code === 'QUERY_TIMEOUT' && /prueba-congelada/.test(e.message));
        assert.ok(Date.now() - t0 < 3000, 'se cortó a tiempo');
        proxy.estado.congelado = false;
        const [[r]] = await pool.query('SELECT 4 AS n'); // conexión nueva: la colgada se descartó
        assert.equal(r.n, 4);
        assert.equal(pool.ocupacion().en_uso, 0, 'no quedó ninguna conexión tomada');
      });
    } finally {
      await pool.end().catch(() => {});
      await proxy.cerrar();
    }
  });

  it('una consulta lenta de verdad también se corta (y no deja la conexión tomada)', async () => {
    const pool = crearPool({ uri: url(), connectionLimit: 1 }, { nombre: 'prueba-lenta' });
    try {
      await conEnv({ DB_QUERY_TIMEOUT_MS: '300' }, async () => {
        await assert.rejects(pool.query('SELECT SLEEP(3)'), (e) => e.code === 'QUERY_TIMEOUT');
        const [[r]] = await pool.query('SELECT 5 AS n');
        assert.equal(r.n, 5);
      });
    } finally {
      await pool.end();
    }
  });

  it('las tareas automáticas usan como mucho la mitad: siempre queda conexión para el bot y el panel', async () => {
    const pool = crearPool({ uri: url(), connectionLimit: 4 }, { nombre: 'prueba-tareas' });
    try {
      await conEnv({ DB_ACQUIRE_TIMEOUT_MS: '400' }, async () => {
        // Dos tareas toman su cupo (2 de 4) y lo retienen
        const t1 = await enTarea('cobranzas', () => pool.getConnection());
        const t2 = await enTarea('verificar-mp', () => pool.getConnection());
        assert.equal(pool.ocupacion().tareas, '2/2');
        // Una tercera tarea espera y, si no se libera, tira error claro
        await assert.rejects(enTarea('cola-avisos', () => pool.query('SELECT 1')), (e) => e.code === 'POOL_TIMEOUT');
        // El bot y el panel siguen teniendo conexiones
        const [[a], [b]] = await Promise.all([pool.query('SELECT 1 AS n'), pool.query('SELECT 2 AS n')]);
        assert.deepEqual([a[0].n, b[0].n], [1, 2]);
        // Al soltar una tarea, la siguiente pasa
        const esperando = enTarea('cola-avisos', () => pool.query('SELECT 6 AS n'));
        await espera(50);
        t1.release();
        const [[r]] = await esperando;
        assert.equal(r.n, 6);
        t2.release();
        assert.equal(pool.ocupacion().en_uso, 0);
      });
    } finally {
      await pool.end();
    }
  });

  it('el pool del tenant y el de control usan el pool seguro (con límites nuevos)', async () => {
    assert.equal(typeof getControlPool().ocupacion, 'function');
    assert.equal(getControlPool().ocupacion().limite, Number(process.env.CONTROL_POOL_LIMIT) || 10);
    assert.equal(env.TENANT_POOL_LIMIT, Number(process.env.TENANT_POOL_LIMIT) || 4);
  });
});
