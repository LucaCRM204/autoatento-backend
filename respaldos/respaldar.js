/** Backup manual ahora: node respaldar.js  (usa MYSQL_URL y BACKUP_DIR). */
const { respaldarTodo, podar } = require('./lib');
const dir = process.env.BACKUP_DIR || '/backups';
respaldarTodo({ url: process.env.MYSQL_URL, dir })
  .then(async (r) => {
    podar(dir, { dias: Number(process.env.RETENCION_DIAS || 7) });
    await require('./r2').copiar(dir, r.fecha, { dias: Number(process.env.RETENCION_DIAS || 7) });
    console.log(`OK ${r.fecha}: ${Object.keys(r.bases).join(', ')}`);
  })
  .catch((e) => { console.error('ERROR', e.message); process.exitCode = 1; });
