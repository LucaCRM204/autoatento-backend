/**
 * Backup manual ahora: node respaldar.js  (usa MYSQL_URL y BACKUP_DIR).
 * Igual que el diario: volumen + retención + copia en R2 (si está cargado) y lo
 * informa a Panel → Estado del sistema.
 */
const { respaldarTodo, podar } = require('./lib');
const { informar } = require('./informe');

const dir = process.env.BACKUP_DIR || '/backups';
const dias = Number(process.env.RETENCION_DIAS || 7);
const t0 = Date.now();
respaldarTodo({ url: process.env.MYSQL_URL, dir })
  .then(async (r) => {
    podar(dir, { dias });
    const copia = await require('./r2').copiar(dir, r.fecha, { dias });
    const kb = Math.round(Object.values(r.bases).reduce((a, b) => a + b.bytes, 0) / 1024);
    await informar({ ok: true, fecha: r.fecha, bases: Object.keys(r.bases).length, kb, segundos: Math.round((Date.now() - t0) / 1000), r2: !!copia?.ok, manual: true });
    console.log(`OK ${r.fecha}: ${Object.keys(r.bases).length} bases, ${kb} KB${copia?.ok ? `, R2: ${copia.subidos} archivos subidos` : ', sin copia en R2'}`);
  })
  .catch(async (e) => {
    console.error('ERROR', e.message);
    await informar({ ok: false, error: e.message });
    process.exitCode = 1;
  });
