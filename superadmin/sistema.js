/**
 * Panel → Estado del sistema (solo superadmin). Semáforo por área, sin mostrar secretos:
 *
 *   GET  /sistema                       Mercado Pago, cobranzas automáticas (con simulacro),
 *                                       ARCA, WhatsApp de cada tenant, mails, backups y errores
 *   GET  /cobranzas/simulacro?dias=31   simulacro de COBRANZAS_AUTOMATICAS (solo lectura)
 *
 * Colores: verde (ok), amarillo (anda pero hay algo para mirar), rojo (roto) y gris (apagado a propósito).
 */
const router = require('express').Router();
const forge = require('node-forge');
const { getControlPool } = require('../tenancy/control');
const registry = require('../tenancy/registry');
const { runWithTenant } = require('../tenancy/context');
const estadoSistema = require('../services/estadoSistema');
const waBot = require('../services/waBot');
const mp = require('../services/cobranzas/mercadopago');
const job = require('../services/cobranzas/job');
const simulacro = require('../services/cobranzas/simulacro');
const wsaa = require('../services/cobranzas/arca/wsaa');
const arca = require('../services/cobranzas/arca/factura');
const { flag } = require('../services/cobranzas/util');

const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
  console.error(`[sistema] ${req.method} ${req.path}:`, e);
  res.status(500).json({ ok: false, error: 'Error interno' });
});
const ORDEN = { gris: 0, verde: 1, amarillo: 2, rojo: 3 };
const peor = (...c) => c.reduce((a, b) => (ORDEN[b] > ORDEN[a] ? b : a), 'verde');
const horasDesde = (iso) => (iso ? (Date.now() - new Date(iso).getTime()) / 3600000 : Infinity);

async function mercadoPago() {
  if (!mp.habilitado()) return { color: 'gris', resumen: 'Apagado (MP_HABILITADO + MP_ACCESS_TOKEN)', habilitado: false };
  const [modo, webhook, verif] = await Promise.all([
    estadoSistema.leer('mp_modo'), estadoSistema.leer('mp_ultimo_webhook'), estadoSistema.leer('mp_ultima_verificacion')]);
  const ag = job.agenda().verificacion;
  const notas = [];
  let color = 'verde';
  if (!modo?.modo) { color = 'amarillo'; notas.push(modo?.motivo || 'Todavía no se chequearon las credenciales'); }
  else if (modo.coincide === false) { color = 'rojo'; notas.push(`Las credenciales son de ${modo.modo} pero MP_SANDBOX=${modo.sandbox ? '1' : '0'}`); }
  else if (modo.modo === 'prueba') { color = 'amarillo'; notas.push('Credenciales de prueba: los pagos no son reales'); }
  if (!process.env.MP_WEBHOOK_SECRET) { color = peor(color, 'amarillo'); notas.push('Sin MP_WEBHOOK_SECRET: los avisos se rechazan (queda la verificación)'); }
  if (verif && !verif.ok) { color = peor(color, 'amarillo'); notas.push(`La última verificación tuvo ${verif.fallas} falla(s): ver Errores`); }
  if (ag.cada && horasDesde(verif?.at) * 60 > (ag.cada / 60000) * 3 + 2) { color = peor(color, 'amarillo'); notas.push('La verificación automática no corre hace rato'); }
  if (webhook && webhook.status !== 200) notas.push(`El último aviso fue rechazado (${webhook.status}: ${webhook.resultado})`);
  return {
    color, notas, habilitado: true,
    modo: modo?.modo || null, sandbox: flag('MP_SANDBOX'), coincide: modo?.coincide ?? null,
    url_aviso: mp.urlWebhook(),
    ultimo_webhook: webhook ? { at: webhook.at, status: webhook.status, tipo: webhook.tipo, resultado: webhook.resultado } : null,
    ultima_verificacion: verif ? { at: verif.at, ok: verif.ok, revisados: verif.revisados, pagados: verif.pagados, fallas: verif.fallas } : null,
    proxima_verificacion: ag.proxima,
    resumen: !modo?.modo ? 'Prendido' : `Prendido con credenciales de ${modo.modo === 'prueba' ? 'prueba' : 'producción'}`,
  };
}

async function cobranzas() {
  const automaticas = flag('COBRANZAS_AUTOMATICAS');
  const ag = job.agenda().cobranzas;
  const s = await simulacro.simular({ dias: 31 });
  return {
    color: automaticas ? 'verde' : 'amarillo',
    resumen: automaticas ? `Prendidas, cada ${Math.round(ag.cada / 60000)} min` : 'Apagadas: los abonos y la mora no corren solos',
    automaticas, proxima_corrida: automaticas ? ag.proxima : null,
    proximos_31_dias: { cobros: s.resumen.cobros, total: s.resumen.total, recargos: s.resumen.recargos, total_recargos: s.resumen.total_recargos },
    notas: automaticas ? [] : ['Se prenden con COBRANZAS_AUTOMATICAS=1. Mientras tanto, "Correr cobros y mora ahora" en Cobranzas.'],
  };
}

function arcaEstado() {
  const cargado = !!(process.env.ARCA_CERT && process.env.ARCA_KEY);
  const out = { habilitado: arca.habilitado(), ambiente: flag('ARCA_PRODUCCION') ? 'produccion' : 'homologacion', certificado: null, notas: [] };
  if (cargado) {
    try {
      const cert = forge.pki.certificateFromPem(wsaa.pem(process.env.ARCA_CERT));
      const vence = cert.validity.notAfter.toISOString();
      out.certificado = { vence, dias: Math.floor((cert.validity.notAfter.getTime() - Date.now()) / 86400000) };
    } catch {
      out.notas.push('ARCA_CERT no se pudo leer (¿está en base64 o PEM?)');
    }
  }
  let color = 'gris';
  if (out.habilitado) {
    color = out.ambiente === 'produccion' ? 'verde' : 'amarillo';
    if (out.ambiente !== 'produccion') out.notas.push('Homologación: las facturas son de prueba');
    if (!out.certificado) color = 'rojo';
    else if (out.certificado.dias < 0) { color = 'rojo'; out.notas.push('El certificado está vencido'); }
    else if (out.certificado.dias < 30) { color = peor(color, 'amarillo'); out.notas.push(`El certificado vence en ${out.certificado.dias} días`); }
  }
  return { ...out, color, resumen: !out.habilitado ? 'Apagado: no se emiten facturas' : out.ambiente === 'produccion' ? 'Producción' : 'Homologación (prueba)' };
}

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
  // El número de Sando Call (ventas, clientes, avisos de cobro y soporte)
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
      cobranzas_whatsapp: flag('COBRANZAS_WHATSAPP'),
    };
    if (!casa.conectado) notas.push('El número de Sando Call no está conectado: no atiende prospectos ni clientes y los avisos de cobro por WhatsApp no salen.');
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
    notas: ok ? [] : ['Invitaciones y recuperación de contraseña: con link copiable desde el panel. Avisos de cobro: en el CRM del cliente (campana y Mi cuenta → Facturación).'],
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
  const [m, c, w, b, e] = await Promise.all([
    seguro(mercadoPago, 'Mercado Pago'), seguro(cobranzas, 'las cobranzas'), seguro(whatsapp, 'WhatsApp'), seguro(backups, 'los backups'), seguro(erroresAbiertos, 'los errores')]);
  const a = arcaEstado();
  const ml = mails();
  const areas = { mercadopago: m, cobranzas: c, arca: a, whatsapp: w, mails: ml, backups: b, errores: e };
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, at: new Date().toISOString(), color: peor(...Object.values(areas).map((x) => x.color)), ...areas });
}));

router.get('/cobranzas/simulacro', h(async (req, res) => {
  const dias = Math.min(92, Math.max(1, Number(req.query.dias) || 31));
  res.json({ ok: true, ...(await simulacro.simular({ dias })) });
}));

module.exports = router;
