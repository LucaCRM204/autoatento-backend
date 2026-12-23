/**
 * Panel → Pase de equipos (services/pase): de los CRMs viejos a los de la plataforma.
 *
 *   GET    /pase/origenes                    CRMs viejos y si están conectados; CRMs de destino con sus usuarios
 *   GET    /pase/origenes/:clave/equipos     ?desde=  equipos activos con usuarios, leads en trabajo y marcas
 *   GET    /pase                             pases cargados (con su última vista previa y resultado)
 *   POST   /pase                             cargar uno (borrador)
 *   PATCH  /pase/:id                         cambiar un borrador
 *   DELETE /pase/:id                         sacar un borrador
 *   POST   /pase/:id/vista                   vista previa (no escribe en ningún CRM)
 *   POST   /pase/:id/ejecutar                { confirmacion: slug }  pasa o repite; corre en segundo plano
 *   POST   /pase/destino/:slug/ejecutar      { confirmacion: slug }  todos los de ese CRM, en orden
 *   POST   /pase/:id/deshacer                { confirmacion: slug, forzar? }
 *   GET    /pase/excel · POST /pase/excel    bajar la lista de equipos · leerla completa
 * El CRM viejo se abre siempre en solo lectura. Todo lo que cambia algo queda en Auditoría.
 */
const router = require('express').Router();
const multer = require('multer');
const { getControlPool } = require('../tenancy/control');
const registry = require('../tenancy/registry');
const origen = require('../services/pase/origen');
const pase = require('../services/pase/pase');
const excel = require('../services/pase/excel');
const { auditar } = require('./audit');

const { err } = origen;
const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ ok: false, error: e.message, ...(e.cambios ? { cambios: e.cambios } : {}) });
  console.error(`[pase] ${req.method} ${req.path}:`, e.code || '', e.message);
  res.status(500).json({ ok: false, error: 'Error interno' });
});
const subir = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } }).single('archivo');

async function destinos() {
  registry.invalidate();
  const out = [];
  for (const t of await registry.listAll()) {
    if (t.estado !== 'activo' || t.producto === 'atiendex') continue;
    if (process.env.TENANTS_SOLO_PREFIJO && !t.slug.startsWith(process.env.TENANTS_SOLO_PREFIJO)) continue;
    let usuarios = []; let roles = []; let error = null;
    try {
      const c = await origen.conectar(registry.dbUrlOf(t));
      try { [usuarios] = await c.query("SELECT u.id, u.name, u.email, r.nombre AS rol FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.active = 1 AND u.email NOT LIKE '%@sistema.local' ORDER BY r.orden, u.name"); [roles] = await c.query('SELECT id, nombre FROM roles WHERE activo = 1 AND id <> 1 ORDER BY orden'); } finally { await c.end(); }
    } catch (e) { error = e.code || 'no responde'; }
    out.push({ slug: t.slug, nombre: t.nombre, marcas: [...(t.config.marcas || []), ...Object.keys(t.config.marcas_categorias || {})], usuarios, roles, error });
  }
  return out;
}

const FECHA = /^\d{4}-\d{2}-\d{2}$/;
function validar(b, previo = {}) {
  const x = { ...previo, ...b };
  origen.perfil(x.origen);
  const usuarios = [...new Set((Array.isArray(x.usuarios) ? x.usuarios : []).map(Number))];
  if (!usuarios.length || usuarios.length > 500 || usuarios.some((n) => !Number.isInteger(n) || n < 1)) throw err('Elegí al menos un usuario para pasar');
  if (!/^[a-z0-9-]{1,60}$/.test(String(x.destino_slug || ''))) throw err('Elegí el CRM de destino');
  if (!Number.isInteger(Number(x.cabeza_id)) || Number(x.cabeza_id) < 1) throw err('Elegí el equipo');
  const o = x.opciones || {};
  if (o.desde && (!FECHA.test(o.desde) || Number.isNaN(Date.parse(o.desde)))) throw err('Fecha inválida');
  if (o.estados != null && (!Array.isArray(o.estados) || o.estados.length > 60 || o.estados.some((e) => typeof e !== 'string' || e.length > 60))) throw err('Estados inválidos');
  if (o.roles != null && (typeof o.roles !== 'object' || Object.values(o.roles).some((v) => !Number.isInteger(Number(v)) || Number(v) < 1))) throw err('Rol inválido');
  const d = x.depende_de || { tipo: 'dueno' };
  if (!['dueno', 'destino', 'origen'].includes(d.tipo) || (d.tipo !== 'dueno' && !(Number(d.id) > 0))) throw err('Elegí de quién va a depender');
  if (d.tipo === 'origen') origen.perfil(d.origen || x.origen);
  const nombres = {};
  for (const [k, v] of Object.entries(x.nombres || {})) if (usuarios.includes(Number(k)) && String(v || '').trim()) nombres[k] = String(v).trim().slice(0, 100);
  return {
    origen: x.origen, cabeza_id: Number(x.cabeza_id), nombre: String(x.nombre || `Equipo #${x.cabeza_id}`).slice(0, 200), destino_slug: x.destino_slug,
    depende_de: d.tipo === 'dueno' ? { tipo: 'dueno' } : { tipo: d.tipo, id: Number(d.id), ...(d.tipo === 'origen' ? { origen: d.origen || x.origen } : {}), nombre: d.nombre ? String(d.nombre).slice(0, 100) : undefined },
    usuarios, nombres, opciones: pase.opcionesDe({ opciones: o, usuarios }), nota: x.nota ? String(x.nota).slice(0, 500) : null,
  };
}
const J = JSON.stringify;
async function crear(p, req) {
  const [r] = await getControlPool().execute(
    'INSERT INTO pases (origen, cabeza_id, nombre, destino_slug, depende_de, usuarios, nombres, opciones, nota, creado_por) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [p.origen, p.cabeza_id, p.nombre, p.destino_slug, J(p.depende_de), J(p.usuarios), J(p.nombres), J(p.opciones), p.nota, req.superadmin.email]);
  return r.insertId;
}
const guardar = (id, p) => getControlPool().execute(
  'UPDATE pases SET cabeza_id = ?, nombre = ?, destino_slug = ?, depende_de = ?, usuarios = ?, nombres = ?, opciones = ?, nota = ?, vista = NULL, vista_at = NULL WHERE id = ?',
  [p.cabeza_id, p.nombre, p.destino_slug, J(p.depende_de), J(p.usuarios), J(p.nombres), J(p.opciones), p.nota, id]);
const confirmar = (req, slug) => {
  if (String(req.body?.confirmacion || '').trim().toLowerCase() !== slug) throw err(`Para confirmar, escribí el nombre del CRM de destino: ${slug}`);
};

router.get('/pase/origenes', h(async (_req, res) => res.json({ ok: true, origenes: await origen.listar(), destinos: await destinos(), desde: origen.haceMeses(), cerrados: origen.CERRADOS, en_trabajo: origen.EN_TRABAJO })));

router.get('/pase/origenes/:clave/equipos', h(async (req, res) => {
  const desde = req.query.desde ? String(req.query.desde) : origen.haceMeses();
  if (!FECHA.test(desde)) throw err('Fecha inválida');
  const r = await origen.leer(req.params.clave, async (c, p) => {
    const equipos = await origen.equipos(c, p, { desde });
    const [e] = await c.query('SELECT estado, COUNT(*) n FROM leads WHERE created_at >= ? AND estado IS NOT NULL GROUP BY 1 ORDER BY n DESC', [desde]);
    return { equipos, estados: e.map((x) => ({ estado: x.estado, n: Number(x.n) })) };
  });
  res.json({ ok: true, desde, ...r });
}));

router.get('/pase', h(async (_req, res) => res.json({ ok: true, pases: await pase.lista() })));

router.post('/pase', h(async (req, res) => {
  const p = validar(req.body || {});
  await pase.tenantDestino(p.destino_slug);
  const id = await crear(p, req);
  await auditar(req, 'pase_cargar', null, { pase: id, origen: p.origen, equipo: p.nombre, destino: p.destino_slug, usuarios: p.usuarios.length });
  res.status(201).json({ ok: true, pase: await pase.obtener(id) });
}));

// ---------- Excel ----------
async function conEquipos() {
  const out = [];
  for (const o of await origen.listar()) if (o.conectado) out.push({ ...o, equipos: await origen.leer(o.clave, (c, p) => origen.equipos(c, p)) });
  return out;
}
router.get('/pase/excel', h(async (req, res) => {
  const [ors, ds, ps] = [await conEquipos(), await destinos(), await pase.lista("estado <> 'deshecho'")];
  const buf = await excel.armar(ors, {
    destinos: ds.map((d) => d.slug),
    completar: (_f, e, o) => ps.filter((p) => p.origen === o.clave && p.cabeza_id === e.cabeza_id).map((p) => ({
      pasa: 'Sí', destino: p.destino_slug, depende: p.depende_de.tipo === 'dueno' ? 'Dueño' : p.depende_de.nombre || '', nota: p.nota || '',
      quienes: e.usuarios.filter((u) => p.usuarios.includes(u.id)).map((u) => excel.etiqueta(e, u)).join('; '),
      nombre_nuevo: Object.entries(p.nombres).map(([id, n]) => `${e.usuarios.find((u) => String(u.id) === id)?.name} = ${n}`).join('; '),
    })).concat(ps.some((p) => p.origen === o.clave && p.cabeza_id === e.cabeza_id) ? [] : [{}]),
  });
  await auditar(req, 'pase_excel_bajar', null, {});
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', 'attachment; filename="equipos-pase.xlsx"');
  res.send(buf);
}));

router.post('/pase/excel', (req, res, next) => subir(req, res, (e) => (e ? res.status(400).json({ ok: false, error: e.code === 'LIMIT_FILE_SIZE' ? 'El archivo pesa más de 5 MB' : 'No se pudo leer el archivo' }) : next())),
  h(async (req, res) => {
    if (!req.file) throw err('Elegí el Excel');
    const r = await excel.leer(req.file.buffer, { origenes: await conEquipos(), destinos: await destinos() });
    const ps = await pase.lista("estado IN ('borrador','error','deshecho')");
    const hechos = await pase.lista("estado IN ('pasado','corriendo')");
    const usado = new Set();
    const igual = (a, b) => a.origen === b.origen && a.cabeza_id === b.cabeza_id && a.destino_slug === b.destino_slug;
    let creados = 0; let actualizados = 0; let quitados = 0; let ya = 0;
    for (const x of r.pases) {
      if (hechos.some((p) => igual(p, x) && x.usuarios.every((u) => p.usuarios.includes(u)))) { ya++; continue; }
      const previo = ps.find((p) => !usado.has(p.id) && igual(p, x));
      const v = validar({ ...x, opciones: previo?.opciones || {} });
      if (previo) { usado.add(previo.id); await guardar(previo.id, v); await getControlPool().execute("UPDATE pases SET estado = 'borrador' WHERE id = ?", [previo.id]); actualizados++; } else { await crear(v, req); creados++; }
    }
    // Lo que ahora dice "No" (o cambió de CRM) sale de los borradores
    const filaDe = new Set([...r.no_pasan, ...r.pases].map((x) => `${x.origen}:${x.cabeza_id}`));
    for (const p of ps) {
      if (p.estado === 'borrador' && !usado.has(p.id) && filaDe.has(`${p.origen}:${p.cabeza_id}`)) { await getControlPool().execute('DELETE FROM pases WHERE id = ?', [p.id]); quitados++; }
    }
    await auditar(req, 'pase_excel_leer', null, { creados, actualizados, quitados, errores: r.errores.length });
    res.json({ ok: true, creados, actualizados, quitados, ya_pasados: ya, no_pasan: r.no_pasan.length, sin_completar: r.sin_completar.length, errores: r.errores });
  }));

// ---------- un CRM entero, en orden ----------
const enCurso = new Set();
router.post('/pase/destino/:slug/ejecutar', h(async (req, res) => {
  const slug = req.params.slug;
  confirmar(req, slug);
  await pase.tenantDestino(slug);
  const ps = pase.ordenar(await pase.lista("destino_slug = ? AND estado IN ('borrador','error','pasado','deshecho')", [slug]));
  if (!ps.length) throw err('No hay equipos cargados para ese CRM', 409);
  if (enCurso.has(slug)) throw err('Ya hay un pase corriendo para ese CRM', 409);
  enCurso.add(slug);
  await auditar(req, 'pase_ejecutar_crm', (await registry.getBySlug(slug)).id, { destino: slug, pases: ps.map((p) => p.id) });
  res.status(202).json({ ok: true, pases: ps.map((p) => p.id) });
  (async () => {
    for (const p of ps) {
      try { await correr(req, p); } catch { break; } // los que siguen pueden depender de este
    }
  })().finally(() => enCurso.delete(slug));
}));

async function correr(req, p) {
  const t = await registry.getBySlug(p.destino_slug);
  try {
    const r = await pase.ejecutar(p);
    await auditar(req, 'pase_hecho', t?.id, { pase: p.id, origen: p.origen, equipo: p.nombre, usuarios: r.usuarios, leads: r.leads });
    return r;
  } catch (e) {
    if (!e.status) console.error(`[pase] #${p.id}:`, e.code || '', e.message);
    await auditar(req, 'pase_error', t?.id, { pase: p.id, equipo: p.nombre, error: e.status ? e.message : e.code || 'interno' });
    throw e;
  }
}

// ---------- uno ----------
router.patch('/pase/:id(\\d+)', h(async (req, res) => {
  const p = await pase.obtener(req.params.id);
  if (!['borrador', 'error', 'deshecho'].includes(p.estado)) throw err('Ese equipo ya pasó: para cambiarlo, primero deshacelo', 409);
  const v = validar({ ...(req.body || {}), origen: p.origen }, p);
  await pase.tenantDestino(v.destino_slug);
  await guardar(p.id, v);
  await auditar(req, 'pase_editar', null, { pase: p.id, equipo: v.nombre, destino: v.destino_slug });
  res.json({ ok: true, pase: await pase.obtener(p.id) });
}));
router.delete('/pase/:id(\\d+)', h(async (req, res) => {
  const p = await pase.obtener(req.params.id);
  if (!['borrador', 'error', 'deshecho'].includes(p.estado)) throw err('Ese equipo ya pasó: primero deshacelo', 409);
  await getControlPool().execute('DELETE FROM pases WHERE id = ?', [p.id]);
  await auditar(req, 'pase_sacar', null, { pase: p.id, equipo: p.nombre, destino: p.destino_slug });
  res.json({ ok: true });
}));
router.post('/pase/:id(\\d+)/vista', h(async (req, res) => {
  const p = await pase.obtener(req.params.id);
  res.json({ ok: true, vista: await pase.analizar(p) });
}));
router.post('/pase/:id(\\d+)/ejecutar', h(async (req, res) => {
  const p = await pase.obtener(req.params.id);
  confirmar(req, p.destino_slug);
  if (enCurso.has(p.destino_slug)) throw err('Ya hay un pase corriendo para ese CRM', 409);
  await pase.tenantDestino(p.destino_slug);
  enCurso.add(p.destino_slug);
  res.status(202).json({ ok: true, pases: [p.id] });
  correr(req, p).catch(() => {}).finally(() => enCurso.delete(p.destino_slug));
}));
router.post('/pase/:id(\\d+)/deshacer', h(async (req, res) => {
  const p = await pase.obtener(req.params.id);
  confirmar(req, p.destino_slug);
  const r = await pase.deshacer(p, { forzar: req.body?.forzar === true });
  await auditar(req, 'pase_deshacer', (await registry.getBySlug(p.destino_slug))?.id, { pase: p.id, equipo: p.nombre, forzado: req.body?.forzar === true, borrados: r.borrados });
  res.json({ ok: true, ...r });
}));

module.exports = router;
