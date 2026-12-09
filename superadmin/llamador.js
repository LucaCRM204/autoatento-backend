/**
 * Panel → Llamador IA (superadmin).
 *
 *   GET  /llamador                                   proveedores (configurados o no), tarifas y consumo del mes por cuenta
 *   GET  /tenants/:id/llamador                       alta, configuración, consumo, campañas y últimas llamadas de la cuenta
 *   PUT  /tenants/:id/llamador                       { activo, proveedor, numeros_salientes, voces, tope_usd_mes, modo_prueba, numeros_prueba, max_simultaneas }
 *   GET  /tenants/:id/llamador/llamadas/:llamada/grabacion   escuchar una grabación (queda en Auditoría)
 *   POST /tenants/:id/llamador/prueba               { campania_id, numero }  llamada real a un número de prueba
 * Las claves del proveedor son variables de entorno: acá solo se ve si están, nunca su valor.
 */
const router = require('express').Router();
const registry = require('../tenancy/registry');
const provision = require('../tenancy/provision');
const { runWithTenant } = require('../tenancy/context');
const { auditar } = require('./audit');
const cuentaLl = require('../services/llamador/cuenta');
const consumo = require('../services/llamador/consumo');
const proveedores = require('../services/llamador/proveedores');
const tel = require('../services/llamador/telefono');

const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status && e.status < 500) return res.status(e.status).json({ ok: false, error: e.message });
  console.error(`[superadmin/llamador] ${req.method} ${req.path}:`, e.message);
  res.status(500).json({ ok: false, error: 'Error interno' });
});

async function tenantDe(req) {
  registry.invalidate();
  const t = await registry.getById(Number(req.params.id));
  if (!t) throw Object.assign(new Error('No existe esa cuenta'), { status: 404 });
  return t;
}

router.get('/llamador', h(async (req, res) => {
  const mes = /^\d{4}-\d{2}$/.test(req.query.mes || '') ? req.query.mes : consumo.mesAR();
  const [todos, tenants] = await Promise.all([consumo.todos(mes), registry.listAll()]);
  const porId = new Map(todos.map((x) => [x.tenant_id, x]));
  const cuentas = tenants.filter((t) => t.modulos?.llamador || porId.has(t.id)).map((t) => {
    const c = cuentaLl.leer(t);
    return { id: t.id, slug: t.slug, nombre: t.nombre, activo: !!t.modulos?.llamador, modo_prueba: c.modo_prueba, tope_usd_mes: c.tope_usd_mes, consumo: porId.get(t.id) || null };
  });
  const tot = todos.reduce((a, x) => ({ minutos: a.minutos + x.minutos, costo_usd: a.costo_usd + x.costo_usd, llamadas: a.llamadas + x.llamadas }), { minutos: 0, costo_usd: 0, llamadas: 0 });
  const conReal = todos.filter((x) => x.usd_por_minuto_real != null);
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true, mes, proveedores: proveedores.estado(), tarifas: consumo.tarifas(), cuentas,
    totales: { ...tot, costo_usd: Math.round(tot.costo_usd * 100) / 100, usd_por_minuto: tot.minutos ? Math.round((tot.costo_usd / tot.minutos) * 10000) / 10000 : null },
    usd_por_minuto_real: conReal.length ? Math.round((conReal.reduce((a, x) => a + x.usd_por_minuto_real * x.minutos, 0) / conReal.reduce((a, x) => a + x.minutos, 0)) * 10000) / 10000 : null,
    variables: ['RETELL_API_KEY', 'LLAMADOR_PUBLIC_URL', 'LLAMADOR_TELEFONIA_USD_MIN', 'LLAMADOR_PLATAFORMA_USD_MIN', 'LLAMADOR_LLM_MODELO', 'LLAMADOR_VOZ_DEFAULT', 'LLAMADOR_IDIOMA']
      .map((v) => ({ nombre: v, cargada: !!process.env[v] })),
  });
}));

router.get('/tenants/:id/llamador', h(async (req, res) => {
  const t = await tenantDe(req);
  const c = cuentaLl.leer(t);
  const mes = await consumo.delMes(t.id);
  let detalle = { campanias: [], llamadas: [], registro: null, tablas: false };
  if (t.modulos?.llamador) {
    detalle = await runWithTenant(t, async () => {
      const pool = require('../db');
      try {
        const [campanias] = await pool.query('SELECT id, nombre, estado, pausa_motivo, objetivo, created_at FROM ll_campanias ORDER BY id DESC LIMIT 50');
        const [llamadas] = await pool.query(
          `SELECT l.id, l.campania_id, l.telefono, l.estado, l.resultado, l.duracion_seg, l.costo_usd, l.costo_real, l.tiene_grabacion, l.es_prueba, l.created_at, l.resumen
             FROM ll_llamadas l ORDER BY l.id DESC LIMIT 50`);
        const registro = await require('../services/llamador/cumplimiento').estadoRegistro();
        return { campanias, llamadas: llamadas.map((l) => ({ ...l, telefono_formato: tel.formato(l.telefono) })), registro, tablas: true };
      } catch (e) {
        if (/doesn't exist/i.test(e.message)) return { campanias: [], llamadas: [], registro: null, tablas: false };
        throw e;
      }
    });
  }
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true, activo: !!t.modulos?.llamador, config: c, consumo: mes,
    numeros_salientes: c.numeros_salientes.map((n) => ({ numero: n, formato: tel.formato(n) })),
    numeros_prueba: c.numeros_prueba.map((n) => ({ numero: n, formato: tel.formato(n) })),
    proveedores: proveedores.estado(), ...detalle,
  });
}));

router.put('/tenants/:id/llamador', h(async (req, res) => {
  const t = await tenantDe(req);
  const b = req.body || {};
  const antes = cuentaLl.leer(t);
  const nueva = cuentaLl.validar(b, t.config?.llamador || cuentaLl.DEFAULT);
  const cambios = { config: { llamador: nueva } };
  // modulos se manda completo (el resto de los módulos queda como está)
  if (b.activo !== undefined) cambios.modulos = { ...t.modulos, llamador: !!b.activo };
  await provision.actualizarTenant(t.id, cambios);
  registry.invalidate();
  const despues = cuentaLl.leer({ config: { llamador: nueva } });
  const dif = Object.keys(despues).filter((k) => JSON.stringify(despues[k]) !== JSON.stringify(antes[k]));
  await auditar(req, 'llamador_config', t.id, { slug: t.slug, ...(b.activo !== undefined ? { activo: !!b.activo } : {}), campos: dif, modo_prueba: despues.modo_prueba, tope_usd_mes: despues.tope_usd_mes });
  // Al prender el módulo: las tablas (migración 017) tienen que existir en la base de la cuenta
  let tablas = null;
  if (b.activo) {
    tablas = await runWithTenant(await registry.getById(t.id), async () => {
      const [[r]] = await require('../db').query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'll_campanias'");
      return r.n > 0;
    }).catch(() => false);
  }
  res.json({ ok: true, config: despues, activo: b.activo !== undefined ? !!b.activo : !!t.modulos?.llamador, ...(tablas === false ? { aviso: 'Falta aplicar la migración 017_llamador en la base de esta cuenta (npm run migrate)' } : {}) });
}));

router.get('/tenants/:id/llamador/llamadas/:llamada/grabacion', h(async (req, res) => {
  const t = await tenantDe(req);
  await auditar(req, 'llamador_escuchar_grabacion', t.id, { llamada: Number(req.params.llamada) });
  await runWithTenant(t, async () => {
    const [[l]] = await require('../db').query('SELECT * FROM ll_llamadas WHERE id = ?', [Number(req.params.llamada)]);
    await require('../routes/llamador').enviarGrabacion(l, res);
  });
}));

router.post('/tenants/:id/llamador/prueba', h(async (req, res) => {
  const t = await tenantDe(req);
  if (!t.modulos?.llamador) return res.status(409).json({ ok: false, error: 'La cuenta no tiene el Llamador IA' });
  const r = await runWithTenant(t, () => require('../services/llamador/motor').llamadaPrueba(Number(req.body?.campania_id), req.body?.numero));
  await auditar(req, 'llamador_llamada_prueba', t.id, { campania: Number(req.body?.campania_id), llamada: r.id });
  res.status(201).json({ ok: true, llamada_id: r.id });
}));

module.exports = router;
