/**
 * ============================================
 * IA DEL TENANT, VISTA DEL DUEÑO (/api/ia)
 * ============================================
 * El superadmin decide si la IA está prendida, el modelo y el cupo (panel
 * superadmin). Acá el dueño y los admins (director) solo:
 *
 *   GET  /            consumo del mes: respuestas usadas, cupo, extra, estado
 *   POST /pedir-mas   { respuestas?, mensaje? } -> aviso para el superadmin
 *   GET  /negocio     información del negocio que usan el bot y el agente
 *   PUT  /negocio     { productos?, precios?, horarios?, zona?, faq?, tono?, otros? }  (Entrenamiento del bot)
 *   GET  /negocio/plantilla?rubro=  plantilla del rubro para empezar
 *   PUT  /horario     { dias, desde, hasta } | { activo: false }  horario de atención del bot
 */
const router = require('express').Router();
const { authenticateToken } = require('../middleware/auth');
const usoIa = require('../services/usoIa');
const ajustes = require('../services/ajustes');
const avisos = require('../services/avisos');
const registry = require('../tenancy/registry');
const { actualizarTenant } = require('../tenancy/provision');
const { auditarUsuario } = require('../superadmin/audit');
const { getControlPool } = require('../tenancy/control');

const ADMIN = ['owner', 'director'];
const entrenamiento = require('../rubros/entrenamiento');
const rubros = require('../rubros');
const CAMPOS_NEGOCIO = entrenamiento.CAMPOS;
const MAX_NEGOCIO = 4000;

router.use(authenticateToken, (req, res, next) => {
  if (!ADMIN.includes(req.user?.role)) return res.status(403).json({ ok: false, error: 'Solo el dueño o un admin pueden ver esto' });
  next();
});

const responder = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
  console.error(`[ia] ${req.method} ${req.path}:`, e.message);
  res.status(500).json({ ok: false, error: 'No se pudo completar la operación, probá de nuevo' });
});

async function pedidoPendiente(tenantId) {
  const [[r]] = await getControlPool().execute(
    "SELECT id, detalle, created_at FROM avisos WHERE tenant_id = ? AND tipo = 'ia_solicitud' AND estado = 'nuevo' ORDER BY id DESC LIMIT 1",
    [tenantId]);
  if (!r) return null;
  const d = typeof r.detalle === 'string' ? JSON.parse(r.detalle) : r.detalle;
  return { id: r.id, respuestas: d?.respuestas || null, mensaje: d?.mensaje || '', creado: r.created_at };
}

router.get('/', responder(async (req, res) => {
  const e = await usoIa.estado(req.tenant);
  const aj = await ajustes.todos();
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    activa: e.activa,
    mes: e.mes,
    cupo: e.cupo,
    cupo_plan: e.cupo_plan,
    extra: e.extra,
    usadas: e.usadas,
    restantes: e.restantes,
    porcentaje: e.porcentaje,
    permitido: e.permitido,
    motivo: e.motivo,
    motivo_texto: e.motivo ? usoIa.MOTIVOS[e.motivo] : null,
    paquetes: aj.ia_paquetes,
    moneda: aj.moneda,
    pedido_pendiente: await pedidoPendiente(req.tenant.id),
  });
}));

router.post('/pedir-mas', responder(async (req, res) => {
  const b = req.body || {};
  const respuestas = b.respuestas === undefined || b.respuestas === null || b.respuestas === '' ? null : Number(b.respuestas);
  if (respuestas !== null && (!Number.isInteger(respuestas) || respuestas < 1 || respuestas > 1e6)) {
    return res.status(400).json({ ok: false, error: 'Elegí cuántas respuestas necesitás' });
  }
  const mensaje = String(b.mensaje || '').trim().slice(0, 1000);
  if (await pedidoPendiente(req.tenant.id)) {
    return res.status(409).json({ ok: false, error: 'Ya tenés un pedido pendiente. Te avisamos cuando esté habilitado.' });
  }
  const e = await usoIa.estado(req.tenant);
  const t = req.tenant;
  const r = await avisos.crear({
    tenantId: t.id,
    tipo: 'ia_solicitud',
    nivel: 'alerta',
    titulo: `${t.nombre} (${t.slug}) pide ${respuestas ? `${respuestas} respuestas de IA más` : 'más respuestas de IA'}`,
    detalle: { respuestas, mensaje, pedido_por: req.user.email, mes: e.mes, usadas: e.usadas, cupo: e.cupo },
  });
  await auditarUsuario(req, 'ia_pedir_mas', { respuestas, aviso_id: r.id });
  res.status(201).json({ ok: true, mensaje: 'Listo: le avisamos a Sando Call. Te contactamos para habilitarte el paquete.' });
}));

router.get('/negocio', responder(async (req, res) => {
  res.json({
    ok: true, info: req.tenant.config?.info_negocio || {}, max: MAX_NEGOCIO,
    horario: req.tenant.config?.bot_horario || null, rubro: rubros.configCrm(req.tenant.config || {}).rubro,
  });
}));

router.get('/negocio/plantilla', responder(async (req, res) => {
  const rubro = String(req.query.rubro || rubros.configCrm(req.tenant.config || {}).rubro || 'comercio');
  res.json({ ok: true, rubro, plantilla: entrenamiento.plantilla(rubro) });
}));

router.put('/horario', responder(async (req, res) => {
  const b = req.body || {};
  const horario = b.activo === false ? null : { dias: (Array.isArray(b.dias) ? b.dias : []).map(Number), desde: String(b.desde || ''), hasta: String(b.hasta || '') };
  if (horario && !horario.dias.length) return res.status(400).json({ ok: false, error: 'Elegí al menos un día de atención' });
  await actualizarTenant(req.tenant.id, { config: { bot_horario: horario } });
  registry.invalidate();
  await auditarUsuario(req, 'bot_horario', { horario });
  res.json({ ok: true, horario, mensaje: horario ? 'Horario de atención guardado' : 'El bot atiende sin horario' });
}));

router.put('/negocio', responder(async (req, res) => {
  const b = req.body || {};
  const info = {};
  for (const k of CAMPOS_NEGOCIO) {
    if (b[k] === undefined) continue;
    if (typeof b[k] !== 'string') return res.status(400).json({ ok: false, error: 'Mandá texto en cada campo' });
    const v = b[k].trim();
    if (v.length > MAX_NEGOCIO) return res.status(400).json({ ok: false, error: `Cada campo puede tener hasta ${MAX_NEGOCIO} caracteres` });
    info[k] = v;
  }
  const actual = req.tenant.config?.info_negocio || {};
  const nuevo = { ...actual, ...info };
  for (const k of Object.keys(nuevo)) if (!nuevo[k]) delete nuevo[k];
  await actualizarTenant(req.tenant.id, { config: { info_negocio: Object.keys(nuevo).length ? nuevo : null } });
  registry.invalidate();
  await auditarUsuario(req, 'info_negocio', { campos: Object.keys(info) });
  res.json({ ok: true, info: nuevo, mensaje: 'Información del negocio guardada' });
}));

module.exports = router;
