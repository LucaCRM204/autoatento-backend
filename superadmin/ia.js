/**
 * ============================================
 * PANEL SUPERADMIN — CONTROL DE LA IA (/api/superadmin/...)
 * ============================================
 * Lo maneja solo el superadmin (va detrás de requireSuperadmin).
 *
 *   GET   /ia                         planes, ajustes globales, gasto global del mes,
 *                                     costo promedio real por respuesta, avisos nuevos
 *   PUT   /ia/planes/:plan            { nombre?, precio_mensual?, ia_respuestas_mes?, conversaciones_mes?, usuarios_incluidos?, precio_usuario_extra?,
 *                                       profesionales_incluidos?, precio_profesional_extra?, prueba_dias?,
 *                                       por_usuario?, precio_usuario_volumen?, usuarios_volumen_desde? }
 *   PUT   /ia/ajustes                 { ia_tope_global_usd?, ia_mensaje_derivacion?, ia_paquetes?, moneda?, cotizacion_usd? }
 *   GET   /ia/reporte?mes=YYYY-MM     consumo y costo por tenant contra lo que paga
 *   GET   /tenants/:id/ia             estado de la IA del tenant (con costo), paquetes del mes, prompts
 *   PATCH /tenants/:id/ia             { activa?, modelo?, proveedor?, cupo_mensual?, prompt_bot?, prompt_agente? }
 *   POST  /tenants/:id/ia/paquetes    { respuestas, precio, nota?, aviso_id? }  habilita un paquete extra
 *   GET   /avisos?estado=nuevo|resuelto|todos
 *   GET   /avisos/contador
 *   POST  /avisos/:id/resolver
 */
const express = require('express');
const { auditar } = require('./audit');
const provision = require('../tenancy/provision');
const registry = require('../tenancy/registry');
const { getControlPool } = require('../tenancy/control');
const { nowInTz } = require('../tenancy/time');
const rubros = require('../rubros');
const usoIa = require('../services/usoIa');
const ajustes = require('../services/ajustes');
const avisos = require('../services/avisos');

const router = express.Router();
const MES_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MODELO_RE = /^[a-z0-9][a-z0-9.:_-]{1,59}$/i;

const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
  console.error(`[superadmin/ia] ${req.method} ${req.path}:`, e);
  res.status(500).json({ ok: false, error: 'Error interno' });
});

function err(msg, status = 400) {
  const e = new Error(msg);
  e.status = status;
  return e;
}

async function tenant(id) {
  registry.invalidate();
  const t = await registry.getById(Number(id));
  if (!t) throw err('Tenant inexistente', 404);
  return t;
}

/** Costo promedio real por respuesta medido hasta ahora (todos los tenants y meses). */
async function promedioHistorico() {
  const [rows] = await getControlPool().query(
    `SELECT modelo, origen, SUM(llamadas) AS n, SUM(costo_usd) AS usd, SUM(tokens_entrada) AS ent, SUM(tokens_salida) AS sal
       FROM uso_ia GROUP BY modelo, origen ORDER BY n DESC`);
  const tot = rows.reduce((a, r) => ({ n: a.n + Number(r.n), usd: a.usd + Number(r.usd) }), { n: 0, usd: 0 });
  const prom = (usd, n) => (n > 0 ? Number((usd / n).toFixed(6)) : null);
  return {
    respuestas: tot.n,
    costo_usd: Number(tot.usd.toFixed(4)),
    costo_por_respuesta_usd: prom(tot.usd, tot.n),
    por_modelo: rows.map((r) => ({
      modelo: r.modelo, origen: r.origen, respuestas: Number(r.n), costo_usd: Number(Number(r.usd).toFixed(4)),
      tokens_entrada: Number(r.ent), tokens_salida: Number(r.sal), costo_por_respuesta_usd: prom(Number(r.usd), Number(r.n)),
    })),
  };
}

router.get('/ia', h(async (_req, res) => {
  const [planes, aj, global, promedio, nuevos] = await Promise.all([
    ajustes.planes(), ajustes.todos(), usoIa.global({ fresco: true }), promedioHistorico(), avisos.contarNuevos(),
  ]);
  res.json({ ok: true, planes, ajustes: aj, global, promedio, avisos_nuevos: nuevos, modelos: Object.keys(PRECIOS()) });
}));

// Modelos con precio conocido (para el selector del panel)
function PRECIOS() {
  const base = ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4.1', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5', 'claude-haiku-5-5', 'claude-sonnet-5-5'];
  return Object.fromEntries(base.map((m) => [m, usoIa.precioModelo(m)]));
}

router.put('/ia/planes/:plan', h(async (req, res) => {
  const p = await ajustes.guardarPlan(String(req.params.plan), req.body || {});
  await auditar(req, 'ia_plan', null, p);
  res.json({ ok: true, plan: p, planes: await ajustes.planes() });
}));

router.put('/ia/ajustes', h(async (req, res) => {
  const aj = await ajustes.guardar(req.body || {});
  await auditar(req, 'ia_ajustes', null, { claves: Object.keys(req.body || {}) });
  const g = await usoIa.global({ fresco: true });
  if (g.superado) await usoIa.avisarTopeGlobal(g);
  res.json({ ok: true, ajustes: aj, global: g });
}));

router.get('/ia/reporte', h(async (req, res) => {
  const mes = String(req.query.mes || nowInTz('America/Argentina/Buenos_Aires').monthKey);
  if (!MES_RE.test(mes)) throw err('mes tiene que ser YYYY-MM');
  const pool = getControlPool();
  const [tenants] = await pool.query("SELECT id, slug, nombre, plan, estado FROM tenants WHERE estado <> 'baja' ORDER BY nombre");
  const [uso] = await pool.execute(
    `SELECT tenant_id, SUM(llamadas) AS n, SUM(tokens_entrada) AS ent, SUM(tokens_salida) AS sal, SUM(costo_usd) AS usd
       FROM uso_ia WHERE mes = ? GROUP BY tenant_id`, [mes]);
  const [paq] = await pool.execute(
    'SELECT tenant_id, SUM(respuestas) AS respuestas, SUM(precio) AS precio FROM ia_paquetes WHERE mes = ? GROUP BY tenant_id', [mes]);
  const usoDe = new Map(uso.map((r) => [r.tenant_id, r]));
  const paqDe = new Map(paq.map((r) => [r.tenant_id, r]));
  const aj = await ajustes.todos();
  const cot = aj.cotizacion_usd ? Number(aj.cotizacion_usd) : null;
  const filas = [];
  for (const t of tenants) {
    const u = usoDe.get(t.id);
    const p = paqDe.get(t.id);
    const plan = await ajustes.plan(t.plan);
    const vivo = await registry.getById(t.id).catch(() => null);
    const cupoPlan = vivo?.config?.ia_respuestas_mes ?? plan.ia_respuestas_mes;
    const respuestas = Number(u?.n || 0);
    const costoUsd = Number(u?.usd || 0);
    const extraResp = Number(p?.respuestas || 0);
    // Usuarios del CRM por encima de los que incluye el plan: se cobran aparte
    let usuarios = null;
    if (vivo && (plan.por_usuario || plan.usuarios_incluidos !== null)) {
      try { [[{ n: usuarios }]] = await require('../tenancy/pools').getPool(vivo).query('SELECT COUNT(*) n FROM users WHERE active = 1'); usuarios = Number(usuarios); } catch { usuarios = null; }
    }
    const usuariosExtra = !plan.por_usuario && usuarios !== null && plan.usuarios_incluidos !== null ? Math.max(0, usuarios - plan.usuarios_incluidos) : 0;
    const pagaUsuarios = usuariosExtra * Number(plan.precio_usuario_extra || 0);
    // Abono por usuario: usuarios activos × precio por usuario (con volumen)
    const abonoPlan = plan.por_usuario ? (() => { const a = ajustes.abonoPorUsuario(plan, usuarios); return a.usuarios * a.unitario; })() : Number(plan.precio_mensual);
    const paga = abonoPlan + Number(p?.precio || 0) + pagaUsuarios;
    const cupo = Number(cupoPlan) + extraResp;
    filas.push({
      id: t.id, slug: t.slug, nombre: t.nombre, plan: t.plan, plan_nombre: plan.nombre, estado: t.estado,
      ia_activa: vivo?.config?.ia_activa !== false,
      respuestas, cupo, extra: extraResp, porcentaje: cupo > 0 ? Math.round((respuestas / cupo) * 100) : null,
      tokens_entrada: Number(u?.ent || 0), tokens_salida: Number(u?.sal || 0),
      costo_usd: Number(costoUsd.toFixed(4)),
      costo_por_respuesta_usd: respuestas ? Number((costoUsd / respuestas).toFixed(6)) : null,
      paga, paga_plan: abonoPlan, paga_extra: Number(p?.precio || 0),
      usuarios, usuarios_incluidos: plan.usuarios_incluidos, usuarios_extra: usuariosExtra, paga_usuarios: pagaUsuarios,
      costo_en_moneda: cot ? Number((costoUsd * cot).toFixed(2)) : null,
      margen: cot ? Number((paga - costoUsd * cot).toFixed(2)) : null,
    });
  }
  const totales = filas.reduce((a, f) => ({
    respuestas: a.respuestas + f.respuestas, costo_usd: a.costo_usd + f.costo_usd, paga: a.paga + f.paga,
  }), { respuestas: 0, costo_usd: 0, paga: 0 });
  totales.costo_usd = Number(totales.costo_usd.toFixed(4));
  totales.costo_por_respuesta_usd = totales.respuestas ? Number((totales.costo_usd / totales.respuestas).toFixed(6)) : null;
  totales.costo_en_moneda = cot ? Number((totales.costo_usd * cot).toFixed(2)) : null;
  totales.margen = cot ? Number((totales.paga - totales.costo_usd * cot).toFixed(2)) : null;
  res.json({ ok: true, mes, moneda: aj.moneda, cotizacion_usd: cot, tenants: filas, totales, promedio: await promedioHistorico() });
}));

router.get('/tenants/:id/ia', h(async (req, res) => {
  const t = await tenant(req.params.id);
  const e = await usoIa.estado(t, { fresco: true });
  const [paquetes] = await getControlPool().execute(
    'SELECT id, mes, respuestas, precio, nota, aviso_id, creado_por, created_at FROM ia_paquetes WHERE tenant_id = ? ORDER BY id DESC LIMIT 24',
    [t.id]);
  const crm = rubros.configCrm(t.config);
  const plantilla = rubros.configCrm({ rubro: crm.rubro });
  res.json({
    ok: true,
    estado: e,
    plan: await ajustes.plan(t.plan),
    config: {
      activa: t.config?.ia_activa !== false,
      modelo: t.config?.agent_model || null,
      proveedor: t.config?.agent_provider || null,
      cupo_mensual: t.config?.ia_respuestas_mes ?? null,
    },
    prompts: {
      prompt_bot: crm.prompt_bot || '',
      prompt_agente: crm.prompt_agente || '',
      propio_bot: (crm.prompt_bot || '') !== (plantilla.prompt_bot || ''),
      propio_agente: (crm.prompt_agente || '') !== (plantilla.prompt_agente || ''),
    },
    info_negocio: t.config?.info_negocio || {},
    paquetes: paquetes.map((p) => ({ ...p, precio: Number(p.precio) })),
    modelos: Object.keys(PRECIOS()),
  });
}));

router.patch('/tenants/:id/ia', h(async (req, res) => {
  const t = await tenant(req.params.id);
  const b = req.body || {};
  const config = {};
  const crm = {};
  if (b.activa !== undefined) {
    if (typeof b.activa !== 'boolean') throw err('activa: true o false');
    config.ia_activa = b.activa;
  }
  if (b.modelo !== undefined) {
    if (b.modelo === null || b.modelo === '') config.agent_model = null;
    else if (!MODELO_RE.test(String(b.modelo))) throw err('Modelo inválido');
    else config.agent_model = String(b.modelo);
  }
  if (b.proveedor !== undefined) {
    if (b.proveedor === null || b.proveedor === '') config.agent_provider = null;
    else if (!['openai', 'anthropic'].includes(b.proveedor)) throw err('Proveedor: openai o anthropic');
    else config.agent_provider = b.proveedor;
  }
  if (b.cupo_mensual !== undefined) {
    if (b.cupo_mensual === null || b.cupo_mensual === '') config.ia_respuestas_mes = null;
    else {
      const n = Number(b.cupo_mensual);
      if (!Number.isInteger(n) || n < 0 || n > 1e7) throw err('Cupo mensual: un número entero de respuestas (vacío = el del plan)');
      config.ia_respuestas_mes = n;
    }
  }
  for (const k of ['prompt_bot', 'prompt_agente']) {
    if (b[k] === undefined) continue;
    if (b[k] === null) { crm[k] = null; continue; } // vuelve a la plantilla del rubro
    if (typeof b[k] !== 'string' || b[k].length > 12000) throw err(`${k}: texto de hasta 12.000 caracteres`);
    crm[k] = b[k];
  }
  if (Object.keys(crm).length) config.crm = crm;
  if (!Object.keys(config).length) throw err('Nada para guardar');
  await provision.actualizarTenant(t.id, { config });
  registry.invalidate();
  await auditar(req, 'ia_tenant', t.id, { ...Object.fromEntries(Object.entries(config).filter(([k]) => k !== 'crm')), prompts: Object.keys(crm) });
  const fresco = await tenant(t.id);
  res.json({ ok: true, estado: await usoIa.estado(fresco, { fresco: true }) });
}));

router.post('/tenants/:id/ia/paquetes', h(async (req, res) => {
  const t = await tenant(req.params.id);
  const b = req.body || {};
  const respuestas = Number(b.respuestas);
  const precio = Number(b.precio ?? 0);
  if (!Number.isInteger(respuestas) || respuestas < 1 || respuestas > 1e6) throw err('Cantidad de respuestas inválida');
  if (!Number.isFinite(precio) || precio < 0 || precio > 1e9) throw err('Precio inválido');
  const nota = b.nota ? String(b.nota).trim().slice(0, 300) : null;
  const avisoId = b.aviso_id ? Number(b.aviso_id) : null;
  const mes = usoIa.mesDe(t);
  const [r] = await getControlPool().execute(
    'INSERT INTO ia_paquetes (tenant_id, mes, respuestas, precio, nota, aviso_id, creado_por) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [t.id, mes, respuestas, precio, nota, avisoId, req.superadmin?.email || null]);
  if (avisoId) await avisos.resolver(avisoId, req.superadmin?.email || 'superadmin');
  // Habilitar un paquete atiende los pedidos de "más respuestas" pendientes de ese tenant
  await getControlPool().execute(
    "UPDATE avisos SET estado = 'resuelto', resuelto_por = ?, resuelto_at = NOW() WHERE tenant_id = ? AND tipo = 'ia_solicitud' AND estado = 'nuevo'",
    [req.superadmin?.email || 'superadmin', t.id]);
  await auditar(req, 'ia_paquete', t.id, { id: r.insertId, mes, respuestas, precio, aviso_id: avisoId });
  const e = await usoIa.estado(t, { fresco: true });
  await avisos.avisarDuenos(t, {
    tipo: 'ia_paquete',
    titulo: 'Respuestas de IA habilitadas',
    mensaje: `Sando Call te habilitó ${respuestas} respuestas de IA más para ${mes}. Ahora tenés ${e.restantes} disponibles.`,
  }).catch((x) => console.error('[superadmin/ia] aviso paquete:', x.message));
  res.status(201).json({ ok: true, id: r.insertId, estado: e });
}));

// ---------- avisos ----------
router.get('/avisos', h(async (req, res) => {
  const estado = ['nuevo', 'resuelto'].includes(req.query.estado) ? req.query.estado : null;
  res.json({ ok: true, avisos: await avisos.listar({ estado, limite: req.query.limit }), nuevos: await avisos.contarNuevos() });
}));

router.get('/avisos/contador', h(async (_req, res) => {
  res.json({ ok: true, nuevos: await avisos.contarNuevos() });
}));

router.post('/avisos/:id/resolver', h(async (req, res) => {
  const ok = await avisos.resolver(Number(req.params.id), req.superadmin?.email || 'superadmin');
  if (!ok) throw err('El aviso no existe o ya estaba resuelto', 404);
  await auditar(req, 'aviso_resuelto', null, { id: Number(req.params.id) });
  res.json({ ok: true, nuevos: await avisos.contarNuevos() });
}));

module.exports = router;
