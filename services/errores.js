/**
 * Registro de errores del backend y del front en autoatento_control.errores
 * (panel superadmin > Errores). Nunca tira: si no puede guardar, lo deja en
 * la consola. Un mismo error (origen + ruta + mensaje) repetido dentro de
 * 10 minutos suma "veces" en la misma fila, para que un bucle no llene la tabla.
 */
const { getControlPool } = require('../tenancy/control');
const { currentTenant } = require('../tenancy/context');

const VENTANA_MS = 10 * 60 * 1000;
const recientes = new Map(); // clave -> { id, at }

const corto = (v, n) => (v === null || v === undefined ? null : String(v).slice(0, n));

/** Saca de la ruta lo que no conviene guardar (tokens en la query). */
function limpiarRuta(ruta) {
  if (!ruta) return null;
  return String(ruta).replace(/([?&](token|key|api_key|password)=)[^&]*/gi, '$1***').slice(0, 500);
}

async function registrar({ origen = 'back', tenant, user, metodo, ruta, status, mensaje, stack, userAgent, extra } = {}) {
  try {
    const t = tenant === undefined ? currentTenant() : tenant;
    const msg = corto(mensaje || 'Error sin mensaje', 1000);
    const r = limpiarRuta(ruta);
    const clave = `${origen}|${t?.id || 0}|${metodo || ''}|${r}|${msg}`;
    const prev = recientes.get(clave);
    const pool = getControlPool();
    if (prev && Date.now() - prev.at < VENTANA_MS) {
      await pool.execute('UPDATE errores SET veces = veces + 1, ultimo_at = NOW(), resuelto = 0 WHERE id = ?', [prev.id]);
      return prev.id;
    }
    const [res] = await pool.execute(
      `INSERT INTO errores (origen, tenant_id, tenant_slug, user_id, user_email, metodo, ruta, status, mensaje, stack, user_agent, extra)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [origen, t?.id || null, corto(t?.slug, 64), user?.id || null, corto(user?.email, 190), corto(metodo, 10), r,
        status || null, msg, corto(stack, 8000), corto(userAgent, 300), extra ? JSON.stringify(extra).slice(0, 4000) : null]);
    recientes.set(clave, { id: res.insertId, at: Date.now() });
    if (recientes.size > 500) {
      for (const [k, v] of recientes) if (Date.now() - v.at > VENTANA_MS) recientes.delete(k);
    }
    return res.insertId;
  } catch (e) {
    console.error('[errores] no se pudo registrar:', e.message, '| error original:', mensaje);
    return null;
  }
}

/** Middleware final de Express: registra y responde 500 en castellano. */
function middleware(err, req, res, _next) {
  const status = Number(err.status || err.statusCode) || 500;
  if (status < 500) {
    // Errores esperables (JSON mal formado, body muy grande, etc.)
    const msg = err.type === 'entity.too.large' ? 'El archivo o los datos son demasiado grandes'
      : err.type === 'entity.parse.failed' ? 'Los datos enviados no son válidos' : (err.expose && err.message) || 'Pedido inválido';
    if (!res.headersSent) res.status(status).json({ ok: false, error: msg });
    return;
  }
  console.error(`[error] ${req.method} ${req.originalUrl}:`, err.stack || err.message);
  registrar({
    origen: 'back', user: req.user, metodo: req.method, ruta: req.originalUrl, status,
    mensaje: err.message, stack: err.stack, userAgent: req.get('user-agent'),
  });
  if (!res.headersSent) res.status(500).json({ ok: false, error: 'Algo salió mal en el servidor. Ya quedó registrado; probá de nuevo en un rato.' });
}

async function listar({ origen, tenantId, resuelto, q, limite = 50, pagina = 1 } = {}) {
  const where = [];
  const params = [];
  if (origen === 'back' || origen === 'front') { where.push('origen = ?'); params.push(origen); }
  if (tenantId) { where.push('tenant_id = ?'); params.push(Number(tenantId)); }
  if (resuelto === '0' || resuelto === '1') { where.push('resuelto = ?'); params.push(Number(resuelto)); }
  if (q) { where.push('(mensaje LIKE ? OR ruta LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const lim = Math.min(200, Math.max(1, Number(limite) || 50));
  const off = (Math.max(1, Number(pagina) || 1) - 1) * lim;
  const pool = getControlPool();
  const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM errores ${w}`, params);
  const [rows] = await pool.query(`SELECT * FROM errores ${w} ORDER BY ultimo_at DESC LIMIT ? OFFSET ?`, [...params, lim, off]);
  return { total: Number(total), errores: rows.map((r) => ({ ...r, extra: typeof r.extra === 'string' ? JSON.parse(r.extra) : r.extra })) };
}

/** Borra los resueltos de más de 30 días y todo lo de más de 90. */
async function purgar() {
  const [r] = await getControlPool().execute(
    'DELETE FROM errores WHERE (resuelto = 1 AND ultimo_at < NOW() - INTERVAL 30 DAY) OR ultimo_at < NOW() - INTERVAL 90 DAY');
  return r.affectedRows;
}

let instalado = false;
/** Errores fuera de una request: se registran y el proceso sigue (unhandledRejection) o se reinicia (uncaughtException). */
function instalarProceso() {
  if (instalado) return;
  instalado = true;
  process.on('unhandledRejection', (reason) => {
    const e = reason instanceof Error ? reason : new Error(String(reason));
    console.error('[unhandledRejection]', e.stack || e.message);
    registrar({ origen: 'back', mensaje: `unhandledRejection: ${e.message}`, stack: e.stack });
  });
  process.on('uncaughtException', (e) => {
    console.error('[uncaughtException]', e.stack || e.message);
    Promise.race([
      registrar({ origen: 'back', mensaje: `uncaughtException: ${e.message}`, stack: e.stack }),
      new Promise((r) => setTimeout(r, 1500)),
    ]).finally(() => process.exit(1));
  });
}

module.exports = { registrar, middleware, listar, purgar, instalarProceso, limpiarRuta };
