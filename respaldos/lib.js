/**
 * Backups lógicos de MySQL (estructura + datos), una base por archivo .sql.gz,
 * y restauración de una base. Sin mysqldump: usa mysql2.
 *
 *   BACKUP_DIR/<YYYY-MM-DD>/<base>.sql.gz   + resumen.json (filas por tabla)
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const mysql = require('mysql2/promise');

const q = (s) => '`' + String(s).replace(/`/g, '``') + '`';
/** Bases a respaldar: la de control y todas las de tenants (crm_*). */
const ES_NUESTRA = (b) => b === 'autoatento_control' || /^crm_/.test(b);

function conectar(url, extra = {}) {
  const u = new URL(url);
  u.pathname = '/';
  return mysql.createConnection({ uri: u.toString(), dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, charset: 'utf8mb4', ...extra });
}

async function listarBases(c) {
  const [r] = await c.query('SHOW DATABASES');
  return r.map((x) => x.Database).filter(ES_NUESTRA).sort();
}

/** Vuelca una base a un .sql.gz. Devuelve { tablas, filas, bytes, detalle }. */
async function volcarBase(c, db, archivo) {
  const val = (v) => {
    if (v === null || v === undefined) return 'NULL';
    if (Buffer.isBuffer(v)) return v.length ? "X'" + v.toString('hex') + "'" : "''";
    if (typeof v === 'object') return c.escape(JSON.stringify(v));
    return c.escape(v);
  };
  const tmp = `${archivo}.parcial`;
  const gz = zlib.createGzip({ level: 6 });
  const salida = fs.createWriteStream(tmp);
  gz.pipe(salida);
  const w = (s) => new Promise((r) => (gz.write(s) ? r() : gz.once('drain', r)));
  const [[{ v }]] = await c.query('SELECT VERSION() v');
  await w(`-- PymeAtenta backup ${new Date().toISOString()} · MySQL ${v}\n-- Base: ${db}\nSET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS=0;\nSET UNIQUE_CHECKS=0;\nSET SQL_MODE='NO_AUTO_VALUE_ON_ZERO';\n\n`);
  const [tabs] = await c.query('SELECT TABLE_NAME n, TABLE_TYPE t FROM information_schema.TABLES WHERE TABLE_SCHEMA=? ORDER BY TABLE_TYPE, TABLE_NAME', [db]);
  const detalle = {};
  let filasTot = 0;
  for (const { n, t } of tabs) {
    if (t === 'VIEW') {
      const [[r]] = await c.query(`SHOW CREATE VIEW ${q(db)}.${q(n)}`);
      await w(`DROP VIEW IF EXISTS ${q(n)};\n${r['Create View'].replace(new RegExp(`${q(db).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`, 'g'), '')};\n\n`);
      continue;
    }
    const [[r]] = await c.query(`SHOW CREATE TABLE ${q(db)}.${q(n)}`);
    await w(`DROP TABLE IF EXISTS ${q(n)};\n${r['Create Table']};\n\n`);
    const [cols] = await c.query('SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND EXTRA NOT LIKE ? ORDER BY ORDINAL_POSITION', [db, n, '%GENERATED%']);
    const lista = cols.map((x) => q(x.c)).join(',');
    let filas = 0;
    let lote = [];
    const flush = async () => { if (lote.length) { await w(`INSERT INTO ${q(n)} (${lista}) VALUES\n${lote.join(',\n')};\n`); lote = []; } };
    await new Promise((resolve, reject) => {
      const st = c.connection.query({ sql: `SELECT ${lista} FROM ${q(db)}.${q(n)}`, rowsAsArray: true }).stream();
      st.on('data', async (row) => { st.pause(); lote.push('(' + row.map(val).join(',') + ')'); filas++; if (lote.length >= 200) await flush(); st.resume(); });
      st.on('end', resolve);
      st.on('error', reject);
    });
    await flush();
    await w('\n');
    detalle[n] = filas;
    filasTot += filas;
  }
  await w('SET FOREIGN_KEY_CHECKS=1;\nSET UNIQUE_CHECKS=1;\n-- Fin del backup\n');
  await new Promise((r) => { salida.on('finish', r); gz.end(); });
  fs.renameSync(tmp, archivo);
  return { tablas: Object.keys(detalle).length, filas: filasTot, bytes: fs.statSync(archivo).size, detalle };
}

/** Backup de todas las bases en BACKUP_DIR/<fecha>/. */
async function respaldarTodo({ url, dir, fecha = hoyAR(), log = console.log }) {
  const c = await conectar(url);
  const carpeta = path.join(dir, fecha);
  fs.mkdirSync(carpeta, { recursive: true });
  const resumen = { fecha, inicio: new Date().toISOString(), bases: {} };
  try {
    for (const db of await listarBases(c)) {
      const r = await volcarBase(c, db, path.join(carpeta, `${db}.sql.gz`));
      resumen.bases[db] = r;
      log(`[backup] ${db}: ${r.tablas} tablas, ${r.filas} filas, ${Math.round(r.bytes / 1024)} KB`);
    }
  } finally {
    await c.end().catch(() => {});
  }
  resumen.fin = new Date().toISOString();
  fs.writeFileSync(path.join(carpeta, 'resumen.json'), JSON.stringify(resumen, null, 1));
  return resumen;
}

/** Deja solo los `dias` backups más nuevos (uno por día) y borra el resto. */
function podar(dir, { dias = 7, log = console.log } = {}) {
  if (!fs.existsSync(dir)) return [];
  const carpetas = fs.readdirSync(dir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse();
  const borrar = carpetas.slice(Math.max(1, dias));
  for (const d of borrar) { fs.rmSync(path.join(dir, d), { recursive: true, force: true }); log(`[backup] borrado el backup viejo ${d}`); }
  return borrar;
}

/** Fecha de hoy en Argentina (YYYY-MM-DD). */
function hoyAR(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(d);
}

/**
 * Restaura una base desde un .sql.gz en la base `destino` (se crea si no existe).
 * Ejecuta sentencia por sentencia (cada una termina en ";\n" en nuestros archivos).
 */
async function restaurarBase({ url, archivo, destino, log = console.log }) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(destino)) throw new Error('Nombre de base destino inválido');
  const c = await conectar(url);
  try {
    await c.query(`CREATE DATABASE IF NOT EXISTS ${q(destino)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await c.query(`USE ${q(destino)}`);
    const rl = readline.createInterface({ input: fs.createReadStream(archivo).pipe(zlib.createGunzip()), crlfDelay: Infinity });
    let buf = '';
    let n = 0;
    for await (const linea of rl) {
      if (!buf && (linea.startsWith('-- ') || linea === '--' || linea === '')) continue;
      buf += (buf ? '\n' : '') + linea;
      if (linea.endsWith(';')) {
        if (/^(CREATE DATABASE|USE) /i.test(buf)) { buf = ''; continue; } // nunca cambia de base
        await c.query(buf);
        buf = '';
        n++;
      }
    }
    if (buf.trim()) throw new Error('El archivo terminó con una sentencia incompleta');
    const [t] = await c.query('SELECT TABLE_NAME n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = ?', [destino, 'BASE TABLE']);
    const detalle = {};
    for (const x of t) { const [[{ k }]] = await c.query(`SELECT COUNT(*) k FROM ${q(destino)}.${q(x.n)}`); detalle[x.n] = Number(k); }
    log(`[restore] ${destino}: ${n} sentencias, ${t.length} tablas`);
    return { sentencias: n, tablas: t.length, detalle };
  } finally {
    await c.end().catch(() => {});
  }
}

module.exports = { conectar, listarBases, volcarBase, respaldarTodo, podar, hoyAR, restaurarBase, ES_NUESTRA };
