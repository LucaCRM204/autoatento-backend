/**
 * Restaura UNA base desde el backup de un día.
 *
 *   node restaurar.js --listar                         días y bases disponibles
 *   node restaurar.js <fecha> <base>                   restaura en una base NUEVA <base>_restaurada_<fecha>
 *   node restaurar.js <fecha> <base> --en <destino>    restaura en otra base (que no exista o esté vacía)
 *   node restaurar.js <fecha> <base> --pisar --confirmo   restaura ENCIMA de la base original (¡reemplaza sus tablas!)
 *
 * En Railway: railway ssh --service pymeatenta-backups -- node restaurar.js ...
 * Usa MYSQL_URL (servidor) y BACKUP_DIR. Con --url <mysql://...> restaura en otro servidor.
 */
const fs = require('fs');
const path = require('path');
const { restaurarBase, conectar } = require('./lib');

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const valor = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : null);
const DIR = process.env.BACKUP_DIR || '/backups';
const URL_DB = valor('--url') || process.env.MYSQL_URL;

(async () => {
  if (flag('--listar') || !args.length) {
    if (!fs.existsSync(DIR)) return console.log('No hay backups');
    for (const d of fs.readdirSync(DIR).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)).sort()) {
      const bases = fs.readdirSync(path.join(DIR, d)).filter((f) => f.endsWith('.sql.gz')).map((f) => f.replace(/\.sql\.gz$/, ''));
      console.log(`${d}: ${bases.join(', ')}`);
    }
    return;
  }
  const [fecha, base] = args;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha || '') || !base) throw new Error('Uso: node restaurar.js <YYYY-MM-DD> <base> [--en <destino> | --pisar --confirmo]');
  const archivo = path.join(DIR, fecha, `${base}.sql.gz`);
  if (!fs.existsSync(archivo)) throw new Error(`No existe ${archivo}`);
  let destino = valor('--en') || `${base}_restaurada_${fecha.replace(/-/g, '')}`;
  if (flag('--pisar')) {
    if (!flag('--confirmo')) throw new Error('--pisar reemplaza las tablas de la base original: agregá --confirmo si es lo que querés');
    destino = base;
  }
  if (destino !== base) {
    const c = await conectar(URL_DB);
    const [[{ n }]] = await c.query('SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', [destino]);
    await c.end();
    if (n > 0) throw new Error(`La base ${destino} ya tiene tablas: elegí otro nombre con --en`);
  }
  const r = await restaurarBase({ url: URL_DB, archivo, destino });
  const resumen = path.join(DIR, fecha, 'resumen.json');
  if (fs.existsSync(resumen)) {
    const esperado = JSON.parse(fs.readFileSync(resumen, 'utf8')).bases?.[base]?.detalle || {};
    const distintas = Object.entries(esperado).filter(([t, k]) => r.detalle[t] !== k);
    console.log(distintas.length ? `OJO: filas distintas en ${distintas.map(([t]) => t).join(', ')}` : 'Filas por tabla: iguales al backup');
  }
  console.log(`Listo: ${base} (${fecha}) restaurada en ${destino}`);
})().catch((e) => { console.error('ERROR', e.message); process.exitCode = 1; });
