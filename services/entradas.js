/**
 * ============================================
 * ENTRADAS DE LEADS CONFIGURABLES
 * ============================================
 * Cada entrada (tabla entradas_leads) es un webhook con su propia clave y su propio destino:
 * lo que en GoldPlan eran ~35 rutas escritas en el código (sheets-ares, fastleads-nigro,
 * planes-oficiales-brian, zap-trench, bot-caseres-favier, lacomer...) acá es una fila que el
 * owner/admin arma en Configuración > Entradas de leads.
 *
 * Destinos:
 *   reparto  el reparto general de la cuenta (Distribución, porcentajes, pausas)
 *   usuario  siempre a un vendedor (si está pausado o dado de baja: al equipo de su jefe)
 *   equipo   al equipo de un líder (por % de Distribución si el equipo lo tiene; si no, parejo)
 *   lista    a una lista fija de usuarios con pesos (ej. 800/300/250)
 * En todos: respeta pausas y marcas por vendedor; si nadie puede recibir, va al usuario de
 * respaldo (o al líder / reparto general). Un lead nunca se pierde.
 */
const crypto = require('crypto');
const pool = require('../db');
const dist = require('./distribucion.service');
const asignacion = require('./asignacion');
const marcasVendedor = require('./marcasVendedor');
const roles = require('./roles');
const { marcasTenant, resolverMarca } = require('../tenancy/settings');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const nuevaClave = () => crypto.randomBytes(24).toString('base64url');

function iguales(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Clave del pedido: los headers que usaban los CRMs viejos, o ?key=. */
function claveDelPedido(req) {
  return String(req.headers['x-api-key'] || req.headers['x-sheet-key'] || req.headers['x-zapier-key']
    || req.headers['x-bot-key'] || req.query?.key || '');
}

function claveValida(entrada, clave) {
  if (!entrada.clave_hash) return true; // entrada pública (landing)
  return !!clave && iguales(sha(clave), entrada.clave_hash);
}

// Detección de marca por el modelo (por defecto, solo marcas que la cuenta tiene)
const MODELOS = {
  vw: ['gol', 'polo', 'virtus', 't-cross', 'tcross', 'nivus', 'amarok', 'taos', 'vento', 'saveiro', 'tiguan', 'up!', 'fox', 'suran', 'tera', 'volkswagen', 'vw'],
  fiat: ['cronos', 'argo', 'mobi', 'pulse', 'fastback', 'toro', 'strada', 'fiorino', 'titano', 'uno', 'ducato', '600', 'fiat'],
  peugeot: ['208', '2008', '3008', '5008', 'partner', 'expert', '308', '408', 'boxer', 'peugeot'],
  renault: ['kwid', 'sandero', 'logan', 'duster', 'oroch', 'kangoo', 'alaskan', 'stepway', 'koleos', 'kardian', 'arkana', 'renault'],
  jeep: ['renegade', 'compass', 'commander', 'gladiator', 'wrangler', 'jeep'],
  citroen: ['c3', 'c4', 'berlingo', 'basalt', 'aircross', 'citroen'],
  chinos: ['chery', 'tiggo', 'baic', 'arcfox', 'jac', 'haval', 'gwm', 'byd', 'jetour', 'dfsk', 'changan', 'geely', 'dongfeng'],
  motos: ['cfmoto', 'cf moto'],
};
function detectarMarca(modelo, { ajenas = false } = {}) {
  const m = marcasVendedor.limpio(modelo);
  if (!m) return null;
  const propias = new Set([...marcasTenant(), ...marcasVendedor.marcas().map((x) => x.id)]);
  for (const [marca, claves] of Object.entries(MODELOS)) {
    if (!ajenas && !propias.has(marca)) continue;
    if (claves.some((k) => new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\!]/g, '\\$&')}([^a-z0-9]|$)`).test(m))) return marca;
  }
  return null;
}

/** Marca del lead: la del envío (si la cuenta la tiene o es de una categoría) > la de la entrada > por el modelo > la default.
 * Si el modelo es de una marca que la cuenta no trabaja, queda esa marca: nunca un Polo cargado como Fiat. */
function marcaDelLead(entrada, body) {
  const pedida = marcasVendedor.limpio(body.marca);
  if (pedida) {
    if (marcasTenant().includes(pedida)) return pedida;
    if (marcasVendedor.normalizar(pedida)) return marcasVendedor.normalizar(pedida);
  }
  if (entrada.marca) return entrada.marca;
  return detectarMarca(body.modelo) || detectarMarca(body.modelo, { ajenas: true }) || resolverMarca(body.marca);
}

/** Usuarios que hoy pueden recibir (activos, no pausados, no excluidos, rol que recibe). */
async function disponibles() {
  return new Set((await asignacion.vendedoresDisponibles()).map((v) => Number(v.id)));
}

async function enEquipo(liderId, marca, { leadId = null, fuente = null } = {}) {
  try {
    const r = await dist.siguienteVendedor(liderId, leadId, fuente, { marca });
    if (r.gestionado && r.userId) return { userId: Number(r.userId), motivo: 'equipo (Distribución por %)' };
  } catch (e) {
    console.error('[entradas] distribución del equipo', liderId, e.message);
  }
  const disp = await disponibles();
  let ids = (await dist.getVendedoresDeEquipo(liderId)).map((v) => Number(v.id)).filter((id) => disp.has(id));
  if (!ids.length) return { userId: null };
  if (marca) {
    const f = await marcasVendedor.filtrar(ids, marca);
    if (!f.length) return { userId: null, motivo: 'nadie del equipo recibe esa marca' };
    ids = f;
  }
  return { userId: await asignacion.menosReciente(ids), motivo: 'equipo (parejo)' };
}

/**
 * Lista con pesos: al que más lejos está de su parte (envíos de esta entrada, últimos 30 días).
 * Un miembro puede ser un líder (no recibe leads): en ese caso el lead se reparte en su equipo
 * (así se arma, por ejemplo, el pool 9:5:5 entre tres gerencias de GoldPlan).
 */
async function enLista(entrada, marca) {
  let lista = [];
  try { lista = typeof entrada.destino_lista === 'string' ? JSON.parse(entrada.destino_lista) : (entrada.destino_lista || []); } catch { lista = []; }
  const ids = lista.map((x) => Number(x.user_id)).filter(Boolean);
  if (!ids.length) return { userId: null };
  const [us] = await pool.query(
    `SELECT u.id, u.active, COALESCE(u.pausado_reparto,0) AS pausado, (${roles.SQL_RECIBE('u')}) AS recibe FROM users u WHERE u.id IN (${ids.map(() => '?').join(',')})`, ids);
  const info = new Map(us.map((u) => [Number(u.id), u]));
  const disp = await disponibles();
  let cand = lista.map((x) => ({ id: Number(x.user_id), peso: Math.max(0, Number(x.peso) || 1) }))
    .filter((x) => {
      const u = info.get(x.id);
      if (!u) return false;
      return Number(u.recibe) ? disp.has(x.id) : (u.active && !Number(u.pausado));
    });
  if (marca && cand.length) {
    const vend = cand.filter((c) => Number(info.get(c.id).recibe)).map((c) => c.id);
    const ok = new Set((await marcasVendedor.filtrar(vend, marca)).map(Number));
    cand = cand.filter((c) => !Number(info.get(c.id).recibe) || ok.has(c.id));
  }
  if (!cand.length) return { userId: null };
  const [rows] = await pool.query(
    `SELECT COALESCE(g.miembro_id, l.assigned_to) AS id, COUNT(*) AS n FROM entradas_leads_log g JOIN leads l ON l.id = g.lead_id
      WHERE g.entrada_id = ? AND g.resultado = 'creado' AND g.created_at >= NOW() - INTERVAL 30 DAY GROUP BY 1`, [entrada.id]);
  const rec = new Map(rows.map((r) => [Number(r.id), Number(r.n)]));
  const totalPeso = cand.reduce((s, c) => s + c.peso, 0) || 1;
  const totalRec = cand.reduce((s, c) => s + (rec.get(c.id) || 0), 0) + 1;
  let mejor = null;
  let max = -Infinity;
  for (const c of cand) {
    const deficit = c.peso / totalPeso - (rec.get(c.id) || 0) / totalRec;
    if (deficit > max) { max = deficit; mejor = c; }
  }
  if (Number(info.get(mejor.id).recibe)) return { userId: mejor.id, miembroId: mejor.id, motivo: 'lista con pesos' };
  const r = await enEquipo(mejor.id, marca, { fuente: entrada.fuente });
  return r.userId ? { ...r, miembroId: mejor.id, motivo: `lista con pesos: ${r.motivo}` } : { userId: mejor.id, miembroId: mejor.id, motivo: 'lista con pesos (líder sin vendedores disponibles)' };
}

async function usuarioRecibe(id, marca) {
  const [[u]] = await pool.query(
    `SELECT u.id, u.active, COALESCE(u.pausado_reparto,0) AS pausado, u.reportsTo, (${roles.SQL_RECIBE('u')}) AS recibe FROM users u WHERE u.id = ?`, [id]);
  if (!u) return { u: null, ok: false };
  const okMarca = !marca || !Number(u.recibe) || (await marcasVendedor.filtrar([Number(u.id)], marca)).length > 0;
  return { u, ok: !!u.active && !Number(u.pausado) && okMarca };
}

/**
 * A quién va el lead. Devuelve { userId, motivo }.
 * body.assigned_to / body.equipoId solo se aceptan si la entrada lo permite (bots, ruleta).
 */
async function elegirDestino(entrada, body, marca) {
  const fuente = entrada.fuente;
  if (entrada.permite_asignado) {
    const pedido = parseInt(body.assigned_to ?? body.assignedTo, 10);
    if (pedido) {
      const { u, ok } = await usuarioRecibe(pedido, marca);
      if (u && ok) return { userId: u.id, motivo: 'asignado por quien envió' };
      if (u?.reportsTo) {
        const r = await enEquipo(u.reportsTo, marca, { fuente });
        if (r.userId) return { ...r, motivo: `pedido para ${pedido} (no disponible): ${r.motivo}` };
      }
    }
    const equipo = parseInt(body.equipoId ?? body.teamId ?? body.equipo_id ?? body.supervisor_id ?? body.equipo, 10);
    if (equipo) {
      const r = await enEquipo(equipo, marca, { fuente });
      if (r.userId) return r;
    }
  }
  let r = { userId: null };
  if (entrada.destino_tipo === 'usuario' && entrada.destino_usuario_id) {
    const { u, ok } = await usuarioRecibe(entrada.destino_usuario_id, marca);
    if (u && ok) r = { userId: u.id, motivo: 'usuario fijo' };
    else if (u?.reportsTo) r = await enEquipo(u.reportsTo, marca, { fuente });
  } else if (entrada.destino_tipo === 'equipo' && entrada.destino_usuario_id) {
    r = await enEquipo(entrada.destino_usuario_id, marca, { fuente });
    if (!r.userId) r = { userId: Number(entrada.respaldo_usuario_id || entrada.destino_usuario_id), motivo: 'respaldo del equipo' };
  } else if (entrada.destino_tipo === 'lista') {
    r = await enLista(entrada, marca);
  }
  if (r.userId) return r;
  if (entrada.respaldo_usuario_id) return { userId: Number(entrada.respaldo_usuario_id), motivo: 'usuario de respaldo' };
  return asignacion.elegirConRespaldo({ fuente, marca });
}

async function log(entradaId, leadId, resultado, detalle, ip, miembroId = null) {
  await pool.query('INSERT INTO entradas_leads_log (entrada_id, lead_id, miembro_id, resultado, detalle, ip) VALUES (?, ?, ?, ?, ?, ?)',
    [entradaId, leadId, miembroId, resultado, detalle ? String(detalle).slice(0, 255) : null, ip ? String(ip).slice(0, 45) : null]).catch((e) => console.error('[entradas] log:', e.message));
}

module.exports = { sha, nuevaClave, claveDelPedido, claveValida, detectarMarca, marcaDelLead, elegirDestino, enEquipo, log };
