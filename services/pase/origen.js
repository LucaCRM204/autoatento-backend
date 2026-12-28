/**
 * CRMs viejos como origen del pase de equipos. Se leen SIEMPRE con una sesión de solo lectura y un
 * snapshot consistente: MySQL rechaza cualquier escritura en esa conexión.
 */
const mysql = require('mysql2/promise');
const { getControlPool } = require('../../tenancy/control');
const { encrypt, decrypt } = require('../../tenancy/crypto');
const { PERFILES } = require('../../scripts/lib/perfiles-crm');

const err = (m, status = 400) => Object.assign(new Error(m), { status });
/** Estados que no son "en trabajo" (por defecto no pasan). */
const CERRADOS = ['perdido', 'numero_invalido', 'vendido', 'rechazado_supervisor', 'rechazado_scoring'];
const EN_TRABAJO = ['nuevo', 'contactado', 'interesado', 'negociacion'];
/** Los únicos estados que pasan por defecto, de los últimos MESES meses: por fecha de entrada, y los vendidos por fecha de VENTA. */
const PASAN = [...EN_TRABAJO, 'vendido'];
const MESES = 2;
const LIDERES = [3, 4];

async function conectar(url, { soloLectura = false } = {}) {
  const ssl = /localhost|127\.0\.0\.1|\.internal\b/.test(url) ? undefined : { rejectUnauthorized: false };
  const c = await mysql.createConnection({ uri: url, dateStrings: true, supportBigNumbers: true, charset: 'utf8mb4', ssl, connectTimeout: 15000, enableKeepAlive: true });
  try {
    await c.query("SET SESSION time_zone = '+00:00'");
    if (soloLectura) {
      await c.query('SET SESSION TRANSACTION READ ONLY');
      await c.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    }
    return c;
  } catch (e) {
    c.destroy();
    throw e;
  }
}

function perfil(clave) {
  const p = Object.prototype.hasOwnProperty.call(PERFILES, clave) ? PERFILES[clave] : null;
  if (!p || p.soloDestino) throw err('CRM de origen desconocido');
  return p;
}

async function guardar(clave, url) {
  perfil(clave);
  await getControlPool().execute(
    'INSERT INTO origenes_crm (clave, db_url_cifrada) VALUES (?, ?) ON DUPLICATE KEY UPDATE db_url_cifrada = VALUES(db_url_cifrada)', [clave, encrypt(url)]);
}

async function listar() {
  const [rows] = await getControlPool().query('SELECT clave FROM origenes_crm');
  const hay = new Set(rows.map((r) => r.clave));
  return Object.entries(PERFILES).filter(([, p]) => !p.soloDestino).map(([clave, p]) => ({ clave, nombre: p.nombre, conectado: hay.has(clave) }));
}

/** Corre fn(conexión) contra el CRM viejo, en solo lectura. */
async function leer(clave, fn) {
  const p = perfil(clave);
  const [[row]] = await getControlPool().execute('SELECT db_url_cifrada FROM origenes_crm WHERE clave = ?', [clave]);
  if (!row) throw err(`${p.nombre} todavía no está conectado: falta el acceso a su base`, 409);
  let c;
  try {
    c = await conectar(decrypt(row.db_url_cifrada), { soloLectura: true });
  } catch (e) {
    throw err(`No se pudo leer ${p.nombre} (${e.code || 'sin conexión'})`, 502);
  }
  try {
    return await fn(c, p);
  } finally {
    await c.query('COMMIT').catch(() => {});
    await c.end().catch(() => c.destroy());
  }
}

/**
 * Lo único que se escribe en un CRM viejo: cerrarle o devolverle el ingreso a alguien que ya pasó.
 * La clave guardada queda con un prefijo que la vuelve inválida; al abrir se le saca y vuelve a servir la misma.
 * No toca active (eso cambiaría el reparto) ni ningún lead.
 */
const CERRADO = '!pasado!';
async function ingreso(clave, ids, abrir = false) {
  perfil(clave);
  if (!ids.length) return 0;
  const [[row]] = await getControlPool().execute('SELECT db_url_cifrada FROM origenes_crm WHERE clave = ?', [clave]);
  const c = await conectar(decrypt(row.db_url_cifrada));
  try {
    const [r] = abrir
      ? await c.query('UPDATE users SET password = SUBSTRING(password, ?) WHERE id IN (?) AND password LIKE ?', [CERRADO.length + 1, ids, `${CERRADO}%`])
      : await c.query('UPDATE users SET password = CONCAT(?, password) WHERE id IN (?) AND password NOT LIKE ?', [CERRADO, ids, `${CERRADO}%`]);
    return r.affectedRows;
  } finally { await c.end().catch(() => c.destroy()); }
}

const rolDe = (p, u) => p.rolesOrigen[String(u.role || '').toLowerCase()] ?? 5;

async function hayTabla(c, t) {
  const [r] = await c.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'", [t]);
  return r.length > 0;
}

async function usuarios(c, p) {
  const [rows] = await c.query('SELECT * FROM users');
  const marcas = new Map();
  if (await hayTabla(c, 'vendedor_marcas')) {
    const [m] = await c.query('SELECT usuario_id, marcas FROM vendedor_marcas');
    for (const x of m) {
      try { marcas.set(Number(x.usuario_id), (typeof x.marcas === 'string' ? JSON.parse(x.marcas) : x.marcas || []).map((s) => String(s).toLowerCase())); } catch { /* fila rota */ }
    }
  }
  return rows.map((u) => ({
    ...u, id: Number(u.id), // Hay CRMs con alguien que figura como jefe de sí mismo: es lo mismo que no tener jefe
    reportsTo: u.reportsTo == null || Number(u.reportsTo) === Number(u.id) ? null : Number(u.reportsTo), active: !!Number(u.active),
    rol_id: rolDe(p, u), sistema: /@sistema\.local$/i.test(u.email || ''), marcas: marcas.get(Number(u.id)) || null,
  }));
}

/**
 * Fecha de venta de los leads vendidos: la del scoring; si no, cuándo pasó a vendido según el historial;
 * si no, el último cambio de estado. leads: filas con id, last_status_change, updated_at y created_at -> Map id -> fecha
 */
async function fechasDeVenta(c, leads) {
  const out = new Map(leads.map((l) => [Number(l.id), l.last_status_change || l.updated_at || l.created_at]));
  const conScoring = await hayTabla(c, 'ventas_scoring');
  const ids = [...out.keys()];
  for (let i = 0; i < ids.length; i += 1000) {
    const g = ids.slice(i, i + 1000);
    const [h] = await c.query("SELECT lead_id, MAX(created_at) f FROM lead_history WHERE lead_id IN (?) AND field_name = 'Estado' AND new_value = 'vendido' GROUP BY lead_id", [g]);
    for (const x of h) out.set(Number(x.lead_id), String(x.f).slice(0, 19));
    if (!conScoring) continue;
    const [s] = await c.query('SELECT lead_id, MAX(fecha_venta) f FROM ventas_scoring WHERE lead_id IN (?) AND fecha_venta IS NOT NULL GROUP BY lead_id', [g]);
    for (const x of s) out.set(Number(x.lead_id), `${String(x.f).slice(0, 10)} 12:00:00`); // al mediodía: el mismo día en cualquier huso
  }
  return out;
}

/** Leads vendidos desde `desde` (por fecha de venta, sin importar cuándo entraron) -> Map id -> { a: vendedor, fecha } */
async function vendidosDesde(c, desde, duenos = null) {
  if (duenos && !duenos.length) return new Map();
  const [r] = await c.query(`SELECT id, assigned_to a, last_status_change, updated_at, created_at FROM leads WHERE estado = 'vendido' AND assigned_to IS NOT NULL${duenos ? ' AND assigned_to IN (?)' : ''}`, duenos ? [duenos] : []);
  const f = await fechasDeVenta(c, r);
  return new Map(r.filter((l) => String(f.get(Number(l.id))) >= desde).map((l) => [Number(l.id), { a: Number(l.a), fecha: f.get(Number(l.id)) }]));
}

/** Fecha por defecto: hace 2 meses (YYYY-MM-DD). */
function haceMeses(n = MESES, hoy = new Date()) {
  const d = new Date(Date.UTC(hoy.getUTCFullYear(), hoy.getUTCMonth() - n, 1));
  const ultimo = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(hoy.getUTCDate(), ultimo));
  return d.toISOString().slice(0, 10);
}

/**
 * Equipos del CRM viejo, uno por líder activo (gerente o supervisor) con los vendedores activos que
 * dependen directo de él. Los que no dependen de un líder activo van aparte, para que nadie se pierda.
 * -> [{ cabeza_id, tipo, gerente, supervisor, nombre, jefe_id, usuarios:[{id,name,login,rol,...,leads}], leads, marcas }]
 */
async function equipos(c, p, { desde = haceMeses() } = {}) {
  const us = await usuarios(c, p);
  const por = new Map(us.map((u) => [u.id, u]));
  const conMarca = (await c.query("SHOW COLUMNS FROM leads LIKE 'marca'"))[0].length > 0;
  const [ls] = await c.query(
    `SELECT assigned_to a, estado e, ${conMarca ? 'marca' : 'NULL AS marca'}, modelo, COUNT(*) n FROM leads WHERE created_at >= ? AND assigned_to IS NOT NULL GROUP BY 1, 2, 3, 4`, [desde]);
  const { real } = require('./marcas');
  const cuenta = new Map();
  const de = (id) => { if (!cuenta.has(id)) cuenta.set(id, { trabajo: 0, vendidos: 0, marcas: {} }); return cuenta.get(id); };
  for (const { a } of (await vendidosDesde(c, desde)).values()) de(a).vendidos++;
  for (const r of ls) {
    const id = Number(r.a);
    const x = de(id); const n = Number(r.n);
    if (!EN_TRABAJO.includes(r.e || 'nuevo')) continue;
    x.trabajo += n;
    const m = real(r, { perfil: p, marcasVendedor: por.get(id)?.marcas });
    const k = m.como === 'dudosa' ? 'sin definir' : m.marca || 'sin definir';
    x.marcas[k] = (x.marcas[k] || 0) + n;
  }
  const activo = (u) => u && u.active && !u.sistema;
  const subir = (u, cond) => {
    const vistos = new Set();
    for (let j = por.get(u.reportsTo); j && !vistos.has(j.id); j = por.get(j.reportsTo)) { if (cond(j)) return j; vistos.add(j.id); }
    return null;
  };
  const grupos = new Map();
  const grupo = (cabeza, tipo) => {
    const k = `${tipo}:${cabeza.id}`;
    if (!grupos.has(k)) grupos.set(k, { cabeza, tipo, usuarios: [] });
    return grupos.get(k);
  };
  for (const u of us.filter(activo)) {
    if (LIDERES.includes(u.rol_id)) grupo(u, 'equipo').usuarios.unshift(u);
    else if (u.rol_id === 5) {
      const jefe = por.get(u.reportsTo);
      if (activo(jefe) && LIDERES.includes(jefe.rol_id)) grupo(jefe, 'equipo').usuarios.push(u);
      else if (jefe && LIDERES.includes(jefe.rol_id)) grupo(jefe, 'sin_lider').usuarios.push(u);
      else grupo(u, 'suelto').usuarios.push(u);
    } else grupo(u, 'suelto').usuarios.push(u);
  }
  const vista = (u) => ({
    id: u.id, name: u.name, login: u.email, rol: u.role, rol_id: u.rol_id, jefe_id: u.reportsTo, marcas: u.marcas,
    leads: cuenta.get(u.id)?.trabajo || 0, vendidos: cuenta.get(u.id)?.vendidos || 0,
  });
  return [...grupos.values()].map(({ cabeza, tipo, usuarios: lista }) => {
    const gerente = cabeza.rol_id === 3 ? cabeza : subir(cabeza, (j) => j.rol_id === 3);
    const marcas = {};
    for (const u of lista) for (const [m, n] of Object.entries(cuenta.get(u.id)?.marcas || {})) marcas[m] = (marcas[m] || 0) + n;
    const inactivos = tipo === 'suelto' ? [] : us.filter((u) => !u.active && u.reportsTo === cabeza.id && (cuenta.get(u.id)?.trabajo || cuenta.get(u.id)?.vendidos))
      .map((u) => ({ id: u.id, name: u.name, leads: cuenta.get(u.id).trabajo, vendidos: cuenta.get(u.id).vendidos }));
    const inac = (x) => (x ? `${x.name}${x.active ? '' : ' (inactivo)'}` : '');
    const usuariosV = lista.map(vista);
    return {
      cabeza_id: cabeza.id, tipo, nombre: tipo === 'sin_lider' ? `Vendedores de ${cabeza.name} (inactivo)` : cabeza.name, rol: cabeza.role,
      gerente: inac(gerente), gerente_id: gerente?.id ?? null, supervisor: cabeza.rol_id === 4 ? inac(cabeza) : '',
      jefe_id: tipo === 'sin_lider' ? null : cabeza.reportsTo, jefe: cabeza.reportsTo ? por.get(cabeza.reportsTo)?.name || null : null,
      usuarios: usuariosV, leads: usuariosV.reduce((a, u) => a + u.leads, 0), vendidos: usuariosV.reduce((a, u) => a + u.vendidos, 0), marcas, inactivos,
    };
  }).sort((a, b) => String(a.gerente).localeCompare(b.gerente) || (a.supervisor ? 1 : 0) - (b.supervisor ? 1 : 0) || a.nombre.localeCompare(b.nombre));
}

module.exports = { ingreso, CERRADO, conectar, perfil, guardar, listar, leer, usuarios, equipos, fechasDeVenta, vendidosDesde, haceMeses, hayTabla, CERRADOS, EN_TRABAJO, PASAN, MESES, err };
