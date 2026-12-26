/**
 * Vigía: avisa por mail cuando se cae el servidor de los bots o se desconecta un número de WhatsApp.
 * Corre acá (Railway), fuera del servidor que vigila. Cada minuto:
 *   servidor   VIGIA_URLS responde por https (dos fallas seguidas = caído)
 *   números    los de cada CRM con bot propio (config.wa_bot_url): los que alguna vez estuvieron conectados
 *              y ahora no (dos vueltas seguidas), y si el bot de ese CRM no contesta
 * Un mail al caer y otro al volver. Lo ya avisado queda en ajustes (estado_vigia): un deploy no repite avisos.
 *
 *   VIGIA_MAIL   a quién avisar. Sin esto, no corre.
 *   VIGIA_URLS   direcciones a mirar, separadas por coma
 */
const axios = require('axios');
const estado = require('./estadoSistema');
const { getControlPool } = require('../tenancy/control');
const registry = require('../tenancy/registry');
const { runWithTenant } = require('../tenancy/context');

const MIN = 60 * 1000;
const FALLAS = 2;
const urls = () => String(process.env.VIGIA_URLS || '').split(',').map((x) => x.trim()).filter(Boolean);
const cola = (t) => String(t || '').replace(/\D/g, '').slice(-4);

/** Contesta algo que no sea un error del servidor. 401, 403 o 404 cuentan como vivo. */
async function vive(url) {
  try {
    const r = await axios.get(url, { timeout: 10000, validateStatus: () => true, maxRedirects: 0, maxContentLength: 2e6 });
    return r.status < 500;
  } catch { return false; }
}

/** [{ clave, que, ok }] de todo lo que se vigila ahora. */
async function mirar() {
  const out = [];
  const web = await Promise.all(urls().map(async (u) => ({ clave: `web:${u}`, que: `Servidor (${new URL(u).host})`, ok: await vive(u) })));
  out.push(...web);
  const servidorCaido = web.length > 0 && web.every((w) => !w.ok);
  const [filas] = await getControlPool().query("SELECT id, nombre FROM tenants WHERE estado <> 'baja'");
  for (const f of filas) {
    const t = await registry.getById(f.id).catch(() => null);
    if (!t?.config?.wa_bot_url) continue;
    const bot = await vive(`${String(t.config.wa_bot_url).replace(/\/$/, '')}/`);
    // Con el servidor caído alcanza con un aviso: no uno por CRM
    if (!servidorCaido) out.push({ clave: `bot:${t.slug}`, que: `Bot de ${t.nombre}`, ok: bot });
    if (servidorCaido || !bot) continue;
    const nums = await runWithTenant(t, async () => {
      const db = require('../db');
      const leer = (sql) => db.query(sql).then((r) => r[0]).catch(() => []);
      return [
        ...await leer("SELECT CONCAT('user_', supervisor_id) id, supervisor_name n, phone, status FROM wa_instances"),
        ...await leer("SELECT CONCAT('ses_', id) id, supervisor_name n, phone, status FROM wa_sessions"),
      ];
    }).catch(() => []);
    for (const n of nums) out.push({ clave: `num:${t.slug}:${n.id}`, que: `WhatsApp de ${n.n || 'sin nombre'}${n.phone ? ` (termina en ${cola(n.phone)})` : ''}, ${t.nombre}`, ok: n.status === 'connected', numero: true });
  }
  return out;
}

/**
 * Compara con lo anterior y devuelve lo que hay que avisar. Un número que nunca se vio conectado no avisa.
 * previo / nuevo: { [clave]: { que, fallas, caido, desde, visto } }
 */
function comparar(previo, ahora, t = new Date().toISOString()) {
  const nuevo = {}; const cayeron = []; const volvieron = [];
  for (const x of ahora) {
    const p = previo[x.clave] || {};
    const e = { que: x.que, fallas: x.ok ? 0 : (p.fallas || 0) + 1, caido: !!p.caido, desde: p.desde || null, visto: !!p.visto || x.ok };
    if (!x.ok) e.desde = p.fallas ? p.desde : t;
    if (!x.ok && !e.caido && e.fallas >= FALLAS && (e.visto || !x.numero)) { e.caido = true; cayeron.push({ ...x, desde: e.desde }); }
    if (x.ok && e.caido) { e.caido = false; volvieron.push({ ...x, desde: e.desde }); }
    if (x.ok) e.desde = null;
    nuevo[x.clave] = e;
  }
  // Lo que no se pudo mirar en esta vuelta (servidor caído) queda como estaba
  for (const [k, v] of Object.entries(previo)) if (!nuevo[k]) nuevo[k] = v;
  return { nuevo, cayeron, volvieron };
}

const hora = (iso) => new Date(iso).toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const enviar = (asunto, titulo, parrafos) => require('./mailer').enviar({ para: process.env.VIGIA_MAIL, asunto, titulo, parrafos, pie: 'Aviso automático de Alluma CRM. No hace falta responder.' });

let corriendo = false;
async function vuelta() {
  if (corriendo || !process.env.VIGIA_MAIL) return null;
  corriendo = true;
  try {
    const previo = (await estado.leer('vigia'))?.items || {};
    const { nuevo, cayeron, volvieron } = comparar(previo, await mirar());
    let ok = true;
    if (cayeron.length) {
      ok = (await enviar(`Se cayó: ${cayeron.map((x) => x.que).join('; ').slice(0, 140)}`, 'Hay algo desconectado',
        [...cayeron.map((x) => `${x.que}: sin conexión desde ${hora(x.desde)}.`),
          cayeron.some((x) => x.numero) ? 'Si es un número, fijate que el teléfono esté prendido y con internet. Si sigue igual, hay que volver a escanear el QR.' : 'Entrá a DigitalOcean y fijate si el servidor está prendido.'])).ok;
    }
    if (volvieron.length) await enviar(`Volvió: ${volvieron.map((x) => x.que).join('; ').slice(0, 140)}`, 'Ya está conectado de nuevo', volvieron.map((x) => `${x.que}: estuvo sin conexión desde ${hora(x.desde)}.`));
    // Si el mail no salió, se vuelve a intentar en la próxima vuelta
    if (!ok) for (const x of cayeron) nuevo[x.clave].caido = false;
    await estado.guardar('vigia', { items: nuevo });
    return { cayeron, volvieron, mirados: Object.keys(nuevo).length };
  } catch (e) {
    console.error('[vigia]', e.message);
    return null;
  } finally { corriendo = false; }
}

function iniciar() {
  if (!process.env.VIGIA_MAIL) return;
  setTimeout(vuelta, 40 * 1000).unref();
  setInterval(vuelta, MIN).unref();
  console.log(`[vigia] avisos por mail activos (${urls().length} direcciones)`);
}

module.exports = { iniciar, vuelta, comparar, mirar, vive };
