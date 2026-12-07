/**
 * Servicio pymeatenta-backups (Railway): backup diario de todas las bases a las
 * HORA_BACKUP (hora de Argentina, default 03:00) en BACKUP_DIR (volumen), con
 * retención de RETENCION_DIAS (default 7). Al arrancar, si no hay backup de hoy, hace uno.
 * Con R2_* cargadas, además sube una copia a Cloudflare R2 (misma retención).
 * Variables: MYSQL_URL (referencia ${{MySQL.MYSQL_URL}}), BACKUP_DIR=/backups.
 */
const fs = require('fs');
const path = require('path');
const { respaldarTodo, podar, hoyAR } = require('./lib');

const URL_DB = process.env.MYSQL_URL;
const DIR = process.env.BACKUP_DIR || '/backups';
const HORA = process.env.HORA_BACKUP || '03:00';
const DIAS = Number(process.env.RETENCION_DIAS || 7);
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
if (!URL_DB) { log('Falta MYSQL_URL'); process.exit(1); }

let corriendo = false;
async function correr(motivo) {
  if (corriendo) return;
  corriendo = true;
  const t0 = Date.now();
  try {
    log(`[backup] empieza (${motivo})`);
    const r = await respaldarTodo({ url: URL_DB, dir: DIR, log });
    podar(DIR, { dias: DIAS, log });
    await require('./r2').copiar(DIR, r.fecha, { dias: DIAS, log }); // copia fuera de Railway (opcional)
    const bytes = Object.values(r.bases).reduce((a, b) => a + b.bytes, 0);
    log(`[backup] OK ${r.fecha}: ${Object.keys(r.bases).length} bases, ${Math.round(bytes / 1024)} KB, ${Math.round((Date.now() - t0) / 1000)} s`);
  } catch (e) {
    log(`[backup] ERROR: ${e.message}`);
  } finally {
    corriendo = false;
  }
}

/** Milisegundos hasta la próxima HORA en Argentina (UTC-3, sin horario de verano). */
function hastaProxima(ahora = new Date()) {
  const [h, m] = HORA.split(':').map(Number);
  const objetivo = new Date(ahora);
  objetivo.setUTCHours(h + 3, m, 0, 0);
  if (objetivo <= ahora) objetivo.setUTCDate(objetivo.getUTCDate() + 1);
  return objetivo - ahora;
}
function programar() {
  const ms = hastaProxima();
  log(`[backup] próximo backup en ${Math.round(ms / 60000)} min (${HORA} hora de Argentina)`);
  setTimeout(async () => { await correr('diario'); programar(); }, ms);
}

fs.mkdirSync(DIR, { recursive: true });
const hayHoy = fs.existsSync(path.join(DIR, hoyAR(), 'resumen.json'));
if (!hayHoy) correr('arranque: no había backup de hoy');
programar();
process.on('SIGTERM', () => { log('SIGTERM'); process.exit(0); });
