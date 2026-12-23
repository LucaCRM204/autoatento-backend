/**
 * Filtros de leads del lado del servidor (listado paginado y exportación).
 * Siempre parte del acceso del usuario (services/acceso.js) y suma lo que
 * venga en la query:
 *   q            texto: nombre, teléfono (solo dígitos), lo que consulta, notas
 *   estado       una o varias etapas separadas por coma
 *   fuente       clave de fuente
 *   canal        canal de marketing (leads.canal_ref: google-ads, meta-ads, ...), o "sin" para los que no tienen
 *   etiqueta     clave de etiqueta (caliente/tibio/frío...)
 *   vendedor     id de usuario, o "sin" para los sin asignar
 *   equipo       id de un líder: leads de todo su equipo
 *   para_atender 1 = derivados por el bot a una persona
 *   sin_atender  1 = en etapa Nuevo y sin contacto de una persona (ver SIN_ATENDER_SQL)
 *   desde/hasta  AAAA-MM-DD (inclusive) sobre fecha_tipo
 *   fecha_tipo   created (alta, por defecto) | status_change (último cambio de etapa)
 *   orden        recientes (default) | antiguos | nombre | cambio
 */
const pool = require('../db');
const acceso = require('./acceso');
const { AGENT_EMAIL } = require('../agent/schema');
const { medianocheUtc, tenantTimezone } = require('../tenancy/time');

const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;
const ORDENES = {
  recientes: 'l.created_at DESC, l.id DESC',
  antiguos: 'l.created_at ASC, l.id ASC',
  nombre: 'l.nombre ASC, l.id ASC',
  cambio: 'COALESCE(l.last_status_change, l.created_at) DESC, l.id DESC',
};

/**
 * Lead sin atender: sigue en "nuevo" y ninguna persona le dejó una nota, lo llamó
 * ni le escribió por WhatsApp. Lo que hacen el bot y el Agente IA no cuenta.
 */
const SIN_ATENDER_SQL = `l.estado = 'nuevo'
  AND NOT EXISTS (SELECT 1 FROM notas_internas n JOIN users nu ON nu.id = n.user_id WHERE n.lead_id = l.id AND nu.email <> '${AGENT_EMAIL}')
  AND NOT EXISTS (SELECT 1 FROM call_logs c WHERE c.lead_id = l.id)
  AND NOT EXISTS (SELECT 1 FROM wa_messages w WHERE w.lead_id = l.id AND w.direction = 'out' AND w.sent_by = 'vendedor')`;

/** De estos leads (filas), los ids que están sin atender. */
async function sinAtender(rows) {
  const ids = rows.filter((r) => r.estado === 'nuevo').map((r) => r.id);
  if (!ids.length) return new Set();
  const [r] = await pool.query(`SELECT l.id FROM leads l WHERE l.id IN (?) AND ${SIN_ATENDER_SQL}`, [ids]);
  return new Set(r.map((x) => Number(x.id)));
}

function errorFiltro(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

async function construir(user, q = {}) {
  const where = [];
  const params = [];
  const f = await acceso.filtroSql(user);
  where.push(f.where);
  params.push(...f.params);
  if (require('./roles').alcanceDe(user) === 'propios') where.push('l.pending_acceptance = FALSE');

  const texto = String(q.q || '').trim().slice(0, 100);
  if (texto) {
    const digitos = texto.replace(/\D/g, '');
    const partes = ['l.nombre LIKE ?', 'l.modelo LIKE ?', 'l.notas LIKE ?'];
    params.push(`%${texto}%`, `%${texto}%`, `%${texto}%`);
    // Teléfono: solo si lo que se buscó parece un número (no "Juan 2")
    if (digitos.length >= 3 && /^[\d\s+\-().]+$/.test(texto)) {
      partes.push("REPLACE(REPLACE(REPLACE(REPLACE(l.telefono, '+', ''), '-', ''), ' ', ''), '(', '') LIKE ?");
      params.push(`%${digitos}%`);
    }
    if (/^\d+$/.test(texto)) { partes.push('l.id = ?'); params.push(Number(texto)); }
    where.push(`(${partes.join(' OR ')})`);
  }
  if (q.estado) {
    const estados = String(q.estado).split(',').map((s) => s.trim()).filter(Boolean).slice(0, 30);
    if (estados.length) { where.push(`l.estado IN (${estados.map(() => '?').join(',')})`); params.push(...estados); }
  }
  if (q.fuente) { where.push('l.fuente = ?'); params.push(String(q.fuente)); }
  if (q.canal === 'sin') where.push('l.canal_ref IS NULL');
  else if (q.canal) { where.push('l.canal_ref = ?'); params.push(String(q.canal).slice(0, 40)); }
  if (q.etiqueta) { where.push('l.etiqueta = ?'); params.push(String(q.etiqueta)); }
  if (q.vendedor === 'sin') where.push('l.assigned_to IS NULL');
  else if (q.vendedor) { where.push('l.assigned_to = ?'); params.push(Number(q.vendedor)); }
  if (q.equipo) {
    const [usuarios] = await pool.query('SELECT id, reportsTo FROM users');
    const ids = [...acceso.equipoDe(usuarios, Number(q.equipo))];
    where.push(`l.assigned_to IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  if (String(q.para_atender) === '1') where.push('l.atender_humano = 1');
  if (String(q.sin_atender) === '1') where.push(`(${SIN_ATENDER_SQL})`);

  // Las fechas son días del tenant (su zona horaria), no de UTC: "hasta" es inclusive.
  const col = q.fecha_tipo === 'status_change' ? 'COALESCE(l.last_status_change, l.created_at)' : 'l.created_at';
  const tz = tenantTimezone();
  for (const k of ['desde', 'hasta']) {
    if (!q[k]) continue;
    if (!FECHA_RE.test(String(q[k]))) throw errorFiltro(`Fecha "${k}" inválida (AAAA-MM-DD)`);
    const [y, m, d] = String(q[k]).split('-').map(Number);
    const real = new Date(Date.UTC(y, m - 1, d));
    if (real.getUTCMonth() !== m - 1 || real.getUTCDate() !== d) throw errorFiltro(`Fecha "${k}" inválida (AAAA-MM-DD)`);
    const instante = k === 'desde' ? medianocheUtc(y, m, d, tz) : medianocheUtc(y, m, d + 1, tz);
    if (Number.isNaN(instante.getTime())) throw errorFiltro(`Fecha "${k}" inválida (AAAA-MM-DD)`);
    where.push(`${col} ${k === 'desde' ? '>=' : '<'} ?`);
    params.push(instante);
  }
  return { where: where.join(' AND '), params, orden: ORDENES[q.orden] || ORDENES.recientes };
}

module.exports = { construir, sinAtender, ORDENES };
