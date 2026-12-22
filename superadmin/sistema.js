/**
 * Panel → Estado del sistema (solo superadmin). Semáforo por área, sin mostrar secretos:
 *
 *   GET  /sistema    WhatsApp de cada CRM, mails, backups y errores
 *
 * Colores: verde (ok), amarillo (anda pero hay algo para mirar), rojo (roto) y gris (apagado a propósito).
 */
const router = require('express').Router();
const { getControlPool } = require('../tenancy/control');
const registry = require('../tenancy/registry');
const { runWithTenant } = require('../tenancy/context');
const estadoSistema = require('../services/estadoSistema');
const waBot = require('../services/waBot');

const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
  console.error(`[sistema] ${req.method} ${req.path}:`, e);
  res.status(500).json({ ok: false, error: 'Error interno' });
});
const ORDEN = { gris: 0, verde: 1, amarillo: 2, rojo: 3 };
const peor = (...c) => c.reduce((a, b) => (ORDEN[b] > ORDEN[a] ? b : a), 'verde');
const horasDesde = (iso) => (iso ? (Date.now() - new Date(iso).getTime()) / 3600000 : Infinity);

async function whatsapp() {
  const pool = getControlPool();
  const [filas] = await pool.query(
    `SELECT t.id, t.plan, t.config, COALESCE(f.tipo_cuenta, 'cliente') AS tipo_cuenta FROM tenants t
       LEFT JOIN facturacion_clientes f ON f.tenant_id = t.id WHERE t.estado <> 'baja' ORDER BY t.nombre`);
  const botConfigurado = !!(process.env.PYMEATENTA_BOT_URL && process.env.PYMEATENTA_BOT_SECRET);
  const tenants = await Promise.all(filas.map(async (f) => {
    const t = await registry.getById(f.id);
    const cfg = typeof f.config === 'string' ? JSON.parse(f.config || '{}') : (f.config || {});
    const usaBot = f.plan !== 'crm' && t?.modulos?.whatsapp_bot !== false;
    let conexion = null;
    let ultima = null;
    if (t) {
      if (botConfigurado && !cfg.wa_bot_url && usaBot) conexion = await runWithTenant(t, () => waBot.estadoConexion(t)).catch(() => null);
      ultima = await runWithTenant(t, async () => {
        const [[r]] = await require('../db').execute('SELECT MAX(created_at) AS ult FROM wa_messages');
        return r?.ult ? new Date(r.ult).toISOString() : null;
      }).catch(() => null);
    }
    const conectado = conexion?.estado === 'conectado';
    let color = 'gris';
    if (usaBot) color = conectado ? 'verde' : f.tipo_cuenta === 'cliente' ? 'rojo' : 'gris';
    return {
      tenant_id: f.id, slug: t?.slug, nombre: t?.nombre, tipo_cuenta: f.tipo_cuenta, plan: f.plan, usa_bot: usaBot, bot_propio: !!cfg.wa_bot_url,
      estado: conexion ? conexion.estado : (cfg.wa_estado?.estado || null), alcanzable: conexion?.alcanzable ?? null,
      telefono: conexion?.telefono ? `…${String(conexion.telefono).slice(-4)}` : null, ultima_actividad: ultima, color,
    };
  }));
  const clientes = tenants.filter((x) => x.tipo_cuenta === 'cliente' && x.usa_bot);
  const caidos = clientes.filter((x) => x.color === 'rojo').length;
  // El número de la plataforma (consultas, soporte y avisos)
  const casaCfg = require('../services/casa/config');
  const casaAvisos = require('../services/casa/avisos');
  const tc = tenants.find((x) => x.slug === casaCfg.casaSlug());
  const tCasa = tc ? await registry.getById(tc.tenant_id) : null;
  const notas = [];
  let casa = null;
  if (tCasa) {
    const cfg = casaCfg.leer(tCasa);
    const cola = (await casaAvisos.leerCola()).length;
    casa = {
      tenant_id: tCasa.id, estado: tc.estado, conectado: tc.estado === 'conectado',
      avisos: casaAvisos.destinoAvisos(tCasa, cfg) ? 'número de avisos' : 'Mensajes para mí', avisos_en_cola: cola,
    };
    if (!casa.conectado) notas.push('El número de la plataforma no está conectado: no atiende consultas ni manda avisos.');
    if (cola) notas.push(`${cola} aviso(s) para vos esperando el horario de atención o la conexión del número.`);
  }
  return {
    color: !botConfigurado ? 'rojo' : caidos ? 'rojo' : (casa && !casa.conectado) ? 'amarillo' : 'verde',
    resumen: !botConfigurado ? 'El bot de WhatsApp no está configurado (PYMEATENTA_BOT_URL)' : clientes.length ? `${clientes.length - caidos} de ${clientes.length} cliente(s) conectados` : 'Sin clientes con bot todavía',
    tenants, casa, notas,
  };
}

function mails() {
  const ok = !!process.env.RESEND_API_KEY;
  return {
    color: ok ? 'verde' : 'amarillo', proveedor: ok ? 'Resend' : null,
    resumen: ok ? 'Resend configurado' : 'Sin proveedor de mails',
    notas: ok ? [] : ['Invitaciones y recuperación de contraseña: con link copiable desde el panel.'],
  };
}

async function backups() {
  const b = await estadoSistema.leer('backup');
  if (!b) return { color: 'amarillo', resumen: 'Sin datos todavía', notas: ['El servicio pymeatenta-backups lo informa desde su próximo backup (todos los días a las 03:00).'] };
  const horas = horasDesde(b.ultimo_ok?.at);
  const color = !b.ultimo_ok ? 'rojo' : horas > 30 ? 'rojo' : b.ok ? 'verde' : 'amarillo';
  const notas = [];
  if (!b.ok && b.error) notas.push(`El último intento falló: ${b.error}`);
  if (horas > 30 && b.ultimo_ok) notas.push('Hace más de 30 horas que no hay un backup OK');
  if (b.ultimo_ok && b.ultimo_ok.r2 === false) notas.push('Solo en el volumen de Railway (sin copia en R2)');
  return { color, resumen: b.ultimo_ok ? `Último OK: ${b.ultimo_ok.fecha}` : 'Nunca terminó OK', ultimo_ok: b.ultimo_ok || null, ultimo_intento: { at: b.at, ok: b.ok }, notas };
}

async function erroresAbiertos() {
  const [[r]] = await getControlPool().query(
    'SELECT COUNT(*) AS abiertos, SUM(ultimo_at > NOW() - INTERVAL 1 DAY) AS ultimas_24h FROM errores WHERE resuelto = 0');
  const abiertos = Number(r.abiertos) || 0;
  const recientes = Number(r.ultimas_24h) || 0;
  return { color: !abiertos ? 'verde' : recientes ? 'rojo' : 'amarillo', abiertos, ultimas_24h: recientes, resumen: abiertos ? `${abiertos} sin resolver (${recientes} en las últimas 24 h)` : 'Ninguno sin resolver' };
}

router.get('/sistema', h(async (req, res) => {
  const seguro = (p, nombre) => Promise.resolve().then(p).catch((e) => ({ color: 'rojo', resumen: `No se pudo consultar ${nombre}: ${e.message}` }));
  const [w, b, e] = await Promise.all([
    seguro(whatsapp, 'WhatsApp'), seguro(backups, 'los backups'), seguro(erroresAbiertos, 'los errores')]);
  const ml = mails();
  const areas = { whatsapp: w, mails: ml, backups: b, errores: e };
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, at: new Date().toISOString(), color: peor(...Object.values(areas).map((x) => x.color)), ...areas });
}));

module.exports = router;
