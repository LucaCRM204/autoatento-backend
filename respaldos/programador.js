/**
 * Servicio pymeatenta-backups (Railway): backup diario de todas las bases a las
 * HORA_BACKUP (hora de Argentina, default 03:00) en BACKUP_DIR (volumen), con
 * retención de RETENCION_DIAS (default 7). Al arrancar, si no hay backup de hoy, hace uno.
 * Con R2_* cargadas, además sube una copia a Cloudflare R2 (misma retención).
 * Variables: MYSQL_URL (referencia ${{MySQL.MYSQL_URL}}), BACKUP_DIR=/backups.
 * Cada resultado queda en autoatento_control.ajustes (clave estado_backup) para Panel → Estado
 * del sistema: último backup OK (fecha, bases, tamaño, si subió a R2) y último intento.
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

/** Informa el resultado al panel (base de control). Nunca tira: el backup ya está hecho o falló igual. */
async function informar(resultado) {
  let c;
  try {
    const mysql = require('mysql2/promise');
    c = await mysql.createConnection({ uri: URL_DB, database: process.env.CONTROL_DB_NAME || 'autoatento_control' });
    const [[prev]] = await c.query("SELECT valor FROM ajustes WHERE clave = 'estado_backup'");
    const anterior = prev?.valor ? JSON.parse(prev.valor) : {};
    const at = new Date().toISOString();
    const valor = resultado.ok
      ? { ok: true, at, ultimo_ok: { at: resultado.at || at, fecha: resultado.fecha, bases: resultado.bases, kb: resultado.kb, segundos: resultado.segundos, r2: resultado.r2 } }
      : { ok: false, at, error: String(resultado.error || '').slice(0, 200), ultimo_ok: anterior.ultimo_ok || null };
    await c.query("INSERT INTO ajustes (clave, valor) VALUES ('estado_backup', ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)", [JSON.stringify(valor)]);
  } catch (e) {
    log(`[backup] no se pudo informar el estado al panel: ${e.message}`);
  } finally {
    if (c) await c.end().catch(() => {});
  }
}

let corriendo = false;
async function correr(motivo) {
  if (corriendo) return;
  corriendo = true;
  const t0 = Date.now();
  try {
    log(`[backup] empieza (${motivo})`);
    const r = await respaldarTodo({ url: URL_DB, dir: DIR, log });
    podar(DIR, { dias: DIAS, log });
    const copia = await require('./r2').copiar(DIR, r.fecha, { dias: DIAS, log }); // copia fuera de Railway (opcional)
    const bytes = Object.values(r.bases).reduce((a, b) => a + b.bytes, 0);
    log(`[backup] OK ${r.fecha}: ${Object.keys(r.bases).length} bases, ${Math.round(bytes / 1024)} KB, ${Math.round((Date.now() - t0) / 1000)} s`);
    await informar({ ok: true, fecha: r.fecha, bases: Object.keys(r.bases).length, kb: Math.round(bytes / 1024), segundos: Math.round((Date.now() - t0) / 1000), r2: !!copia?.ok });
  } catch (e) {
    log(`[backup] ERROR: ${e.message}`);
    await informar({ ok: false, error: e.message });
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
else {
  // Ya había backup de hoy (reinicio o deploy): se informa ese, para que el panel no quede sin datos
  try {
    const archivo = path.join(DIR, hoyAR(), 'resumen.json');
    const res = JSON.parse(fs.readFileSync(archivo, 'utf8'));
    const bases = res.bases || {};
    const kb = Math.round(Object.values(bases).reduce((a, b) => a + (b.bytes || 0), 0) / 1024);
    // La hora real del backup (no la del reinicio)
    informar({ ok: true, at: fs.statSync(archivo).mtime.toISOString(), fecha: res.fecha || hoyAR(), bases: Object.keys(bases).length, kb, segundos: null, r2: null });
  } catch (e) {
    log(`[backup] no se pudo leer el resumen de hoy: ${e.message}`);
  }
}
programar();
process.on('SIGTERM', () => { log('SIGTERM'); process.exit(0); });
