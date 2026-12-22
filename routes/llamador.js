/**
 * ============================================
 * LLAMADOR IA  (/api/llamador, módulo "llamador")
 * ============================================
 * Llamadas con IA para recuperar leads fríos. Lo usan el dueño, un admin o un gerente (las
 * grabaciones son datos personales: solo ellos y el superadmin las escuchan).
 *
 *   GET    /resumen                                 todo para arrancar (cuenta, cumplimiento, campañas, métricas)
 *   POST   /campanias   GET/PUT /campanias/:id      POST /campanias/:id/(activar|pausar|terminar)
 *   POST   /campanias/:id/importar {nombre, base64, mapeo?, confirmar?, propios?}
 *          sin mapeo: columnas y mapeo sugerido; con mapeo: resumen; con confirmar + propios: carga
 *   GET    /campanias/:id/contactos?estado&q   GET /campanias/:id/llamadas
 *   GET    /campanias/:id/exportar                  Excel de la campaña (contactos y llamadas)
 *   POST   /campanias/:id/prueba {numero}           llamada real SOLO a un número de prueba de la cuenta
 *   GET    /llamadas/:id   GET /llamadas/:id/grabacion (audio; no expone el link del proveedor)
 *   GET    /registro/exportar?desde&hasta           registro de todas las llamadas salientes (para la autoridad)
 *   GET/POST /no-llamar   DELETE /no-llamar/:tel    lista interna "no me llamen más"
 *   POST   /registro-no-llame?fecha_descarga&archivo   archivo del Registro Nacional No Llame (texto)
 *   PUT    /ajustes {horario, retencion_dias}
 *   POST   /simulador {campania_id, historial, contacto}   POST /simulador/analizar {campania_id, historial}
 */
const express = require('express');
const axios = require('axios');
const ExcelJS = require('exceljs');
const pool = require('../db');
const { auditarUsuario } = require('../superadmin/audit');
const tel = require('../services/llamador/telefono');
const horario = require('../services/llamador/horario');
const guion = require('../services/llamador/guion');
const cuentaLl = require('../services/llamador/cuenta');
const consumo = require('../services/llamador/consumo');
const cumplimiento = require('../services/llamador/cumplimiento');
const campanias = require('../services/llamador/campanias');
const importar = require('../services/llamador/importar');
const ajustes = require('../services/llamador/ajustes');
const simulador = require('../services/llamador/simulador');
const motor = require('../services/llamador/motor');
const { proveedor } = require('../services/llamador/proveedores');

const router = express.Router();
const { puede } = require('../services/roles');

const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status && e.status < 500) return res.status(e.status).json({ ok: false, error: e.message, ...(e.faltan ? { faltan: e.faltan } : {}) });
  console.error(`[llamador] ${req.method} ${req.path}:`, e.message);
  res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'No se pudo completar la operación' });
});
router.use((req, res, next) => {
  if (puede(req.user, 'reportes', 'ver') && puede(req.user, 'leads', 'reasignar')) return next();
  res.status(403).json({ ok: false, error: 'El Llamador IA lo usan el dueño, un admin o un gerente' });
});
const id = (req, k = 'id') => {
  const n = Number(req.params[k]);
  if (!Number.isInteger(n) || n <= 0) throw Object.assign(new Error('Id inválido'), { status: 400 });
  return n;
};
const auditar = (req, accion, detalle) => auditarUsuario(req, accion, detalle).catch(() => {});
const parse = (v, d = null) => { if (v == null) return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return d; } };
const fechaAR = (d) => (d ? new Date(new Date(d).getTime() - 3 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ') : '');

function vistaLlamada(l, { completa = false } = {}) {
  return {
    id: l.id, campania_id: l.campania_id, contacto_id: l.contacto_id, intento: l.intento, telefono: l.telefono, telefono_formato: tel.formato(l.telefono),
    nombre: l.nombre ?? null, estado: l.estado, inicio: l.inicio, fin: l.fin, duracion_seg: l.duracion_seg, resultado: l.resultado,
    resultado_texto: guion.RESULTADOS[l.resultado] || null, motivo_corte: l.motivo_corte, resumen: l.resumen, puntaje: l.puntaje, volver_at: l.volver_at,
    acepta_whatsapp: !!l.acepta_whatsapp, transferida: !!l.transferida, alertas: parse(l.alertas, []), tiene_grabacion: !!l.tiene_grabacion,
    grabacion_borrada_at: l.grabacion_borrada_at, costo_usd: l.costo_usd == null ? null : Number(l.costo_usd), es_prueba: !!l.es_prueba, lead_id: l.lead_id,
    created_at: l.created_at, ...(completa ? { transcripcion: l.transcripcion } : {}),
  };
}

// ---------- resumen ----------
router.get('/resumen', h(async (req, res) => {
  const t = req.tenant;
  const cuenta = cuentaLl.leer(t);
  const [lista, registro, retencion, hor, generales, mes, [usuarios], [[nl]]] = await Promise.all([
    campanias.lista(), cumplimiento.estadoRegistro(), ajustes.retencionDias(), ajustes.get('horario'), campanias.metricas(), consumo.delMes(t.id),
    pool.query("SELECT id, name, role_id FROM users WHERE active = 1 ORDER BY name"),
    pool.query('SELECT COUNT(*) AS n FROM ll_no_llamar'),
  ]);
  const p = proveedor(cuenta.proveedor);
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    cuenta: cuentaLl.vistaCliente(t),
    proveedor: { nombre: cuenta.proveedor, titulo: p.TITULO, configurado: p.configurado() },
    cumplimiento: { registro, no_llamar: nl.n, horario_legal: horario.texto(null), vigencia_dias: cumplimiento.VIGENCIA_DIAS },
    ajustes: { horario: horario.validar(hor), retencion_dias: retencion },
    gasto_mes: { minutos: mes.minutos, llamadas: mes.llamadas, costo_usd: mes.costo_usd, tope_alcanzado: !!mes.corte_at },
    objetivos: Object.entries(guion.OBJETIVOS).map(([k, v]) => ({ key: k, nombre: v.nombre })),
    resultados: guion.RESULTADOS,
    metricas: generales,
    campanias: lista,
    usuarios: usuarios.filter((u) => u.name),
    apertura: guion.apertura(guion.negocio(t).nombre),
    reglas: guion.reglas({ transferir: true }),
  });
}));

// ---------- campañas ----------
router.post('/campanias', h(async (req, res) => {
  const b = { ...req.body };
  if (b.horario === undefined) b.horario = await ajustes.get('horario');
  const c = await campanias.crear(b, req.user);
  await auditar(req, 'llamador_campania_crear', { campania: c.id, nombre: c.nombre, objetivo: c.objetivo });
  res.status(201).json({ ok: true, campania: campanias.vista(c) });
}));

router.get('/campanias/:id', h(async (req, res) => {
  const c = await campanias.obtener(id(req));
  const [metricas, faltan] = await Promise.all([campanias.metricas(c.id), c.estado === 'terminada' ? [] : campanias.requisitos(c)]);
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, campania: campanias.vista(c), metricas, faltan, modo_prueba: cuentaLl.leer(req.tenant).modo_prueba, prompt: guion.prompt({ tenant: req.tenant, campania: c }) });
}));

router.put('/campanias/:id', h(async (req, res) => {
  const c = await campanias.actualizar(id(req), req.body || {});
  await auditar(req, 'llamador_campania_editar', { campania: c.id, campos: Object.keys(req.body || {}) });
  res.json({ ok: true, campania: campanias.vista(c) });
}));

router.post('/campanias/:id/activar', h(async (req, res) => {
  const c = await campanias.activar(id(req));
  await auditar(req, 'llamador_campania_activar', { campania: c.id, nombre: c.nombre });
  res.json({ ok: true, campania: campanias.vista(c) });
}));
router.post('/campanias/:id/pausar', h(async (req, res) => {
  const c = await campanias.pausar(id(req), `Pausada por ${req.user.name || req.user.email}`);
  await auditar(req, 'llamador_campania_pausar', { campania: c.id });
  res.json({ ok: true, campania: campanias.vista(c) });
}));
router.post('/campanias/:id/terminar', h(async (req, res) => {
  const c = await campanias.terminar(id(req));
  await auditar(req, 'llamador_campania_terminar', { campania: c.id });
  res.json({ ok: true, campania: campanias.vista(c) });
}));

// ---------- base de leads ----------
router.post('/campanias/:id/importar', h(async (req, res) => {
  const c = await campanias.obtener(id(req));
  if (c.estado === 'activa') return res.status(409).json({ ok: false, error: 'Pausá la campaña para cargar más contactos' });
  const b = req.body || {};
  const archivo = await importar.leer({ nombre: b.nombre, base64: b.base64 });
  if (!b.mapeo) return res.json({ ok: true, columnas: archivo.columnas, mapeo: archivo.mapeo, ejemplo: archivo.ejemplo, filas: archivo.filas.length });
  const r = await importar.procesar(archivo.filas, b.mapeo, { campaniaId: c.id, columnas: archivo.columnas });
  if (!b.confirmar) return res.json({ ok: true, resumen: r.resumen, invalidos: r.invalidos, ejemplo: r.ejemplo });
  const cargados = await importar.confirmar(c.id, r.cargar, { propios: b.propios === true, userId: req.user.id });
  await auditar(req, 'llamador_importar', { campania: c.id, archivo: String(b.nombre || '').slice(0, 120), ...r.resumen, cargados, confirmo_leads_propios: true });
  res.json({ ok: true, resumen: r.resumen, cargados });
}));

router.get('/campanias/:id/contactos', h(async (req, res) => {
  const cid = id(req);
  const where = ['campania_id = ?'];
  const p = [cid];
  if (['pendiente', 'llamando', 'terminado', 'excluido'].includes(req.query.estado)) { where.push('estado = ?'); p.push(req.query.estado); }
  const q = String(req.query.q || '').trim();
  if (q) { where.push('(nombre LIKE ? OR telefono LIKE ?)'); p.push(`%${q}%`, `%${q.replace(/\D/g, '') || q}%`); }
  const [rows] = await pool.query(`SELECT * FROM ll_contactos WHERE ${where.join(' AND ')} ORDER BY id LIMIT 500`, p);
  res.json({ ok: true, contactos: rows.map((c) => ({ ...c, contexto: parse(c.contexto, {}), franjas: parse(c.franjas, []), telefono_formato: tel.formato(c.telefono), resultado_texto: guion.RESULTADOS[c.resultado] || null })) });
}));

router.get('/campanias/:id/llamadas', h(async (req, res) => {
  const [rows] = await pool.query(
    'SELECT l.*, c.nombre FROM ll_llamadas l LEFT JOIN ll_contactos c ON c.id = l.contacto_id WHERE l.campania_id = ? ORDER BY l.id DESC LIMIT 300', [id(req)]);
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, llamadas: rows.map((l) => vistaLlamada(l)) });
}));

router.post('/campanias/:id/prueba', h(async (req, res) => {
  const r = await motor.llamadaPrueba(id(req), req.body?.numero);
  await auditar(req, 'llamador_llamada_prueba', { campania: id(req), llamada: r.id });
  res.status(201).json({ ok: true, llamada_id: r.id, mensaje: 'Llamando al número de prueba…' });
}));

// ---------- llamadas ----------
router.get('/llamadas/:id', h(async (req, res) => {
  const [[l]] = await pool.query('SELECT l.*, c.nombre FROM ll_llamadas l LEFT JOIN ll_contactos c ON c.id = l.contacto_id WHERE l.id = ?', [id(req)]);
  if (!l) return res.status(404).json({ ok: false, error: 'No existe esa llamada' });
  res.json({ ok: true, llamada: vistaLlamada(l, { completa: true }) });
}));

/** Audio de la grabación: el backend la trae del proveedor (el link del proveedor nunca llega al navegador). */
async function enviarGrabacion(l, res) {
  if (!l || !l.tiene_grabacion || !l.proveedor_id) return res.status(404).json({ ok: false, error: l?.grabacion_borrada_at ? 'La grabación se borró (vencida)' : 'Esta llamada no tiene grabación' });
  const g = await proveedor(l.proveedor).grabacion(l.proveedor_id);
  if (!g?.url) return res.status(404).json({ ok: false, error: 'El proveedor ya no tiene la grabación' });
  const r = await axios.get(g.url, { responseType: 'stream', timeout: 30000 });
  res.set('Content-Type', r.headers['content-type'] || 'audio/wav');
  if (r.headers['content-length']) res.set('Content-Length', r.headers['content-length']);
  res.set('Cache-Control', 'private, no-store');
  r.data.pipe(res);
}
router.get('/llamadas/:id/grabacion', h(async (req, res) => {
  const [[l]] = await pool.query('SELECT * FROM ll_llamadas WHERE id = ?', [id(req)]);
  await auditar(req, 'llamador_escuchar_grabacion', { llamada: l?.id || null });
  await enviarGrabacion(l, res);
}));

// ---------- exportes ----------
async function excel(res, nombre, hojas) {
  const wb = new ExcelJS.Workbook();
  for (const { titulo, columnas, filas } of hojas) {
    const ws = wb.addWorksheet(titulo);
    ws.columns = columnas.map(([header, key, width = 18]) => ({ header, key, width }));
    filas.forEach((f) => ws.addRow(f));
    ws.getRow(1).font = { bold: true };
  }
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="${nombre}"`);
  await wb.xlsx.write(res);
  res.end();
}
const COLS_LLAMADAS = [['Fecha y hora (AR)', 'fecha', 20], ['Número', 'numero', 20], ['Nombre', 'nombre', 22], ['Campaña', 'campania', 22], ['Intento', 'intento', 8],
  ['Duración (seg)', 'duracion', 12], ['Resultado', 'resultado', 18], ['Puntaje', 'puntaje', 9], ['Resumen', 'resumen', 60], ['Volver a llamar', 'volver', 18],
  ['Número saliente', 'desde', 18], ['Prueba', 'prueba', 8]];
const filaLlamada = (l) => ({
  fecha: fechaAR(l.inicio || l.created_at), numero: tel.formato(l.telefono), nombre: l.nombre || '', campania: l.campania || '', intento: l.intento,
  duracion: l.duracion_seg || 0, resultado: guion.RESULTADOS[l.resultado] || l.estado, puntaje: l.puntaje ?? '', resumen: l.resumen || '', volver: fechaAR(l.volver_at),
  desde: l.desde_numero ? tel.formato(l.desde_numero) : '', prueba: l.es_prueba ? 'sí' : '',
});

router.get('/campanias/:id/exportar', h(async (req, res) => {
  const c = await campanias.obtener(id(req));
  const [ll] = await pool.query('SELECT l.*, k.nombre, ? AS campania FROM ll_llamadas l LEFT JOIN ll_contactos k ON k.id = l.contacto_id WHERE l.campania_id = ? ORDER BY l.id', [c.nombre, c.id]);
  const [cs] = await pool.query('SELECT * FROM ll_contactos WHERE campania_id = ? ORDER BY id', [c.id]);
  await auditar(req, 'llamador_exportar', { campania: c.id });
  await excel(res, `llamador-${c.id}.xlsx`, [
    { titulo: 'Llamadas', columnas: COLS_LLAMADAS, filas: ll.map(filaLlamada) },
    {
      titulo: 'Contactos',
      columnas: [['Nombre', 'nombre', 22], ['Número', 'numero', 20], ['Estado', 'estado', 12], ['Resultado', 'resultado', 18], ['Intentos', 'intentos', 9], ['Próximo intento (AR)', 'proximo', 20], ['Qué consultó', 'consulta', 30], ['Excluido por', 'excluido', 14]],
      filas: cs.map((k) => ({ nombre: k.nombre || '', numero: tel.formato(k.telefono), estado: k.estado, resultado: guion.RESULTADOS[k.resultado] || '', intentos: k.intentos, proximo: fechaAR(k.proximo_at), consulta: parse(k.contexto, {})?.consulta || '', excluido: k.excluido_motivo || '' })),
    },
  ]);
}));

/** Registro de TODAS las llamadas salientes (número, fecha, hora, duración y resultado): para la autoridad. */
router.get('/registro/exportar', h(async (req, res) => {
  const desde = /^\d{4}-\d{2}-\d{2}$/.test(req.query.desde || '') ? req.query.desde : '2000-01-01';
  const hasta = /^\d{4}-\d{2}-\d{2}$/.test(req.query.hasta || '') ? req.query.hasta : '2999-12-31';
  const [ll] = await pool.query(
    `SELECT l.*, k.nombre, c.nombre AS campania FROM ll_llamadas l LEFT JOIN ll_contactos k ON k.id = l.contacto_id LEFT JOIN ll_campanias c ON c.id = l.campania_id
      WHERE l.created_at >= ? AND l.created_at < ? ORDER BY l.id`,
    [new Date(`${desde}T00:00:00-03:00`), new Date(new Date(`${hasta}T00:00:00-03:00`).getTime() + 86400000)]);
  await auditar(req, 'llamador_exportar_registro', { desde, hasta, llamadas: ll.length });
  await excel(res, `registro-llamadas-${desde}-${hasta}.xlsx`.replace(/2000-01-01-|-2999-12-31/g, ''), [{ titulo: 'Registro de llamadas', columnas: COLS_LLAMADAS, filas: ll.map(filaLlamada) }]);
}));

// ---------- cumplimiento ----------
router.get('/no-llamar', h(async (req, res) => {
  res.json({ ok: true, ...(await cumplimiento.listaNoLlamar({ q: req.query.q })) });
}));
router.post('/no-llamar', h(async (req, res) => {
  const r = await cumplimiento.agregarNoLlamar(req.body?.telefono, { origen: 'manual', nota: req.body?.nota, por: req.user.id });
  await auditar(req, 'llamador_no_llamar_agregar', { telefono: r.telefono.slice(0, -4) + 'xxxx' });
  res.status(201).json({ ok: true, ...r });
}));
router.delete('/no-llamar/:tel', h(async (req, res) => {
  const r = await cumplimiento.quitarNoLlamar(req.params.tel);
  await auditar(req, 'llamador_no_llamar_quitar', { quitado: r.quitado });
  res.json({ ok: true, ...r });
}));
router.post('/registro-no-llame', express.text({ type: () => true, limit: '120mb' }), h(async (req, res) => {
  const texto = typeof req.body === 'string' ? req.body : '';
  const info = await cumplimiento.cargarRegistro(texto, { fechaDescarga: req.query.fecha_descarga, archivo: String(req.query.archivo || '').slice(0, 120) || null, por: req.user.id });
  await auditar(req, 'llamador_registro_no_llame', { fecha_descarga: info.fecha_descarga, numeros: info.numeros });
  res.json({ ok: true, registro: await cumplimiento.estadoRegistro() });
}));

router.put('/ajustes', h(async (req, res) => {
  const b = req.body || {};
  if (b.horario !== undefined) await ajustes.set('horario', horario.validar(b.horario));
  if (b.retencion_dias !== undefined) {
    const d = Number(b.retencion_dias);
    if (!Number.isInteger(d) || d < 1 || d > 730) return res.status(400).json({ ok: false, error: 'Retención de grabaciones: de 1 a 730 días' });
    await ajustes.set('retencion', { dias: d });
  }
  await auditar(req, 'llamador_ajustes', { campos: Object.keys(b) });
  res.json({ ok: true, ajustes: { horario: horario.validar(await ajustes.get('horario')), retencion_dias: await ajustes.retencionDias() } });
}));

// ---------- simulador (sin discar) ----------
async function campaniaSimulada(b) {
  if (b.campania_id) return campanias.obtener(Number(b.campania_id));
  return { id: null, nombre: 'Simulación', objetivo: guion.OBJETIVOS[b.objetivo] ? b.objetivo : 'reactivar', detalle_objetivo: b.detalle_objetivo || null, guion: b.guion || null, transferir_a: b.transferir_a || null };
}
router.post('/simulador', h(async (req, res) => {
  const b = req.body || {};
  const r = await simulador.turno({ campania: await campaniaSimulada(b), historial: b.historial, contacto: b.contacto });
  res.json({ ok: true, ...r });
}));
router.post('/simulador/analizar', h(async (req, res) => {
  const b = req.body || {};
  res.json({ ok: true, analisis: await simulador.analizar({ campania: await campaniaSimulada(b), historial: b.historial }) });
}));

module.exports = router;
module.exports.enviarGrabacion = enviarGrabacion;
module.exports.vistaLlamada = vistaLlamada;
