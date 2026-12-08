/**
 * Panel → Bot de WhatsApp: el número de PymeAtenta (tenant COBRANZAS_WA_SLUG, default "pymeatenta").
 *
 *   GET    /bot                              conexión, ajustes, entrenamiento, avisos en cola
 *   PUT    /bot/config                       { aviso_whatsapp, reanudar_horas, horario, entrenamiento, origenes }
 *   GET    /bot/charlas                      últimos chats: modo (cliente/prospecto), si el bot está pausado y hasta cuándo
 *   GET    /bot/charlas/:phone               mensajes de un chat
 *   POST   /bot/charlas/:phone/bot           { activo }  reactivar (o pausar) el bot en ese chat
 *   POST   /bot/probar                       { texto, propio? }  prueba con un teléfono de prueba (no sale por WhatsApp)
 *   DELETE /bot/pruebas                      borra los chats, leads, tareas y avisos de prueba
 *   POST   /bot/aviso-prueba                 manda un aviso de prueba al destino de los avisos (por WhatsApp)
 */
const router = require('express').Router();
const registry = require('../tenancy/registry');
const provision = require('../tenancy/provision');
const { runWithTenant } = require('../tenancy/context');
const { getControlPool } = require('../tenancy/control');
const waBot = require('../services/waBot');
const casa = require('../services/casa/config');
const casaAvisos = require('../services/casa/avisos');
const { estadoHorario } = require('../services/casa/horario');
const { auditar } = require('./audit');

const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
  console.error(`[bot-casa] ${req.method} ${req.path}:`, e);
  res.status(500).json({ ok: false, error: 'Error interno' });
});

const TEL_PRUEBA = `${casa.PREFIJO_PRUEBA}9001`;

async function tenantCasa() {
  registry.invalidate();
  const t = await registry.getBySlug(casa.casaSlug());
  if (!t) throw Object.assign(new Error(`No existe el tenant ${casa.casaSlug()}`), { status: 404 });
  return t;
}

/** Conexión directa a la base del tenant de la casa (para listar chats sin pasar por el contexto). */
async function conDb(t, fn) {
  return runWithTenant(t, () => fn(require('../db')));
}

router.get('/bot', h(async (req, res) => {
  const t = await tenantCasa();
  const cfg = casa.leer(t);
  const conexion = await runWithTenant(t, () => waBot.estadoConexion(t));
  const cola = await casaAvisos.leerCola();
  const horario = cfg.horario || casa.HORARIO_DEFAULT;
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    tenant: { id: t.id, slug: t.slug, nombre: t.nombre },
    bot_configurado: !!(process.env.PYMEATENTA_BOT_URL && process.env.PYMEATENTA_BOT_SECRET),
    tiene_key: !!registry.secretsOf(t)?.lead_api_keys?.['whatsapp-bot'],
    modulo: !!t.modulos?.whatsapp_bot,
    conexion: { estado: conexion.estado, telefono: conexion.telefono, alcanzable: conexion.alcanzable, desde: conexion.desde || null },
    cobranzas_whatsapp: ['1', 'true', 'si', 'sí'].includes(String(process.env.COBRANZAS_WHATSAPP || '').toLowerCase()),
    config: {
      aviso_whatsapp: cfg.aviso_whatsapp, reanudar_horas: cfg.reanudar_horas, horario, horario_guardado: !!cfg.horario,
      entrenamiento: cfg.entrenamiento, origenes: cfg.origenes,
    },
    secciones: casa.SECCIONES,
    avisos: {
      destino: casaAvisos.destinoAvisos(t, cfg) ? `WhatsApp ${casaAvisos.telLegible(cfg.aviso_whatsapp)}` : 'Mensajes para mí (el chat con el propio número)',
      en_cola: cola.length,
      abierto: estadoHorario(horario, t.config?.timezone).abierto,
    },
  });
}));

router.put('/bot/config', h(async (req, res) => {
  const t = await tenantCasa();
  const b = req.body || {};
  const actual = (t.config?.casa_bot && typeof t.config.casa_bot === 'object') ? t.config.casa_bot : {};
  const nuevo = casa.validar(b, actual);
  const cambios = { casa_bot: nuevo };
  if (b.horario !== undefined) {
    const hh = b.horario;
    cambios.bot_horario = hh ? { dias: (Array.isArray(hh.dias) ? hh.dias : []).map(Number), desde: String(hh.desde || ''), hasta: String(hh.hasta || '') } : null;
    if (cambios.bot_horario && !cambios.bot_horario.dias.length) throw Object.assign(new Error('Elegí al menos un día de atención'), { status: 400 });
  }
  const tocados = await provision.actualizarTenant(t.id, { config: cambios });
  registry.invalidate();
  await auditar(req, 'bot_casa_config', t.id, { campos: Object.keys(b) });
  res.json({ ok: true, tocados });
}));

/** Teléfonos (últimos 10 dígitos) de los clientes → nombre de la cuenta. */
async function telefonosClientes() {
  const [rows] = await getControlPool().query(
    `SELECT f.telefono_whatsapp, t.nombre FROM facturacion_clientes f JOIN tenants t ON t.id = f.tenant_id
      WHERE f.tipo_cuenta = 'cliente' AND t.estado <> 'baja' AND f.telefono_whatsapp IS NOT NULL`);
  const m = new Map();
  for (const r of rows) {
    const k = casa.clave10(r.telefono_whatsapp);
    m.set(k, [...(m.get(k) || []), r.nombre]);
  }
  return m;
}

router.get('/bot/charlas', h(async (req, res) => {
  const t = await tenantCasa();
  const cfg = casa.leer(t);
  const clientes = await telefonosClientes();
  const lista = await conDb(t, async (pool) => {
    const [rows] = await pool.query(
      `SELECT c.phone, c.nombre, c.vendor_takeover, c.pausa_motivo, c.baja, c.step, c.data, c.updated_at,
              (SELECT m.message FROM wa_messages m WHERE m.phone = c.phone ORDER BY m.id DESC LIMIT 1) AS ultimo,
              (SELECT m.direction FROM wa_messages m WHERE m.phone = c.phone ORDER BY m.id DESC LIMIT 1) AS ultimo_dir,
              (SELECT MAX(m.created_at) FROM wa_messages m WHERE m.phone = c.phone) AS ultimo_at,
              (SELECT MAX(m.created_at) FROM wa_messages m WHERE m.phone = c.phone AND m.direction = 'out' AND m.sent_by IN ('vendedor','agente')) AS humano_at,
              (SELECT l.id FROM leads l WHERE l.telefono LIKE CONCAT('%', RIGHT(c.phone, 10)) ORDER BY l.id DESC LIMIT 1) AS lead_id
         FROM wa_conversations c
        ORDER BY COALESCE((SELECT MAX(m.created_at) FROM wa_messages m WHERE m.phone = c.phone), c.updated_at) DESC
        LIMIT ?`, [Math.min(200, Number(req.query.limite) || 60)]);
    return rows;
  });
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    charlas: lista.map((c) => {
      const d = waBot.datosDe(c);
      const cuentas = clientes.get(casa.clave10(c.phone)) || null;
      const marcas = [d.pausa_at, c.humano_at].filter(Boolean).map((x) => new Date(x).getTime()).filter(Number.isFinite);
      const reanuda = c.vendor_takeover && !c.baja && cfg.reanudar_horas > 0 && ['vendedor', 'derivado', 'spam'].includes(c.pausa_motivo) && marcas.length
        ? new Date(Math.max(...marcas) + cfg.reanudar_horas * 3600 * 1000).toISOString() : null;
      return {
        telefono: c.phone, nombre: c.nombre, prueba: casa.esPrueba(c.phone),
        modo: cuentas ? 'cliente' : 'ventas', cuentas,
        bot: c.baja ? 'baja' : c.vendor_takeover ? 'pausado' : 'activo', pausa_motivo: c.pausa_motivo || null, pausa_at: d.pausa_at || null, reanuda_at: reanuda,
        demo: String(c.step || '').startsWith('demo:') ? String(c.step).slice(5) : null,
        origen: d.origen || null,
        ultimo: c.ultimo ? String(c.ultimo).slice(0, 160) : null, ultimo_dir: c.ultimo_dir || null, ultimo_at: c.ultimo_at || c.updated_at, lead_id: c.lead_id || null,
      };
    }),
  });
}));

const telParam = (req) => {
  const d = casa.digitos(req.params.phone);
  if (d.length < 8 || d.length > 20) throw Object.assign(new Error('Teléfono inválido'), { status: 400 });
  return d;
};

router.get('/bot/charlas/:phone', h(async (req, res) => {
  const t = await tenantCasa();
  const tel = telParam(req);
  const mensajes = await conDb(t, async (pool) => {
    const [rows] = await pool.execute(
      'SELECT id, direction, sent_by, message, media_type, created_at FROM wa_messages WHERE phone = ? ORDER BY id DESC LIMIT 200', [tel]);
    return rows.reverse();
  });
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, mensajes });
}));

router.post('/bot/charlas/:phone/bot', h(async (req, res) => {
  const t = await tenantCasa();
  const tel = telParam(req);
  const activo = req.body?.activo !== false;
  const r = await conDb(t, async (pool) => {
    const [[c]] = await pool.execute('SELECT phone, baja FROM wa_conversations WHERE phone = ?', [tel]);
    if (!c) throw Object.assign(new Error('Ese chat no existe'), { status: 404 });
    if (activo && c.baja) throw Object.assign(new Error('Pidió que no le escriban más: el bot no lo va a atender'), { status: 409 });
    await waBot.pausar(tel, activo ? null : 'vendedor');
    return { activo };
  });
  await auditar(req, activo ? 'bot_casa_reactivar' : 'bot_casa_pausar', t.id, { telefono: `***${tel.slice(-4)}` });
  res.json({ ok: true, ...r });
}));

router.post('/bot/probar', h(async (req, res) => {
  const t = await tenantCasa();
  const texto = String(req.body?.texto || '').trim().slice(0, 1000);
  if (!texto) return res.status(400).json({ ok: false, error: 'Escribí un mensaje' });
  const r = await runWithTenant(t, () => waBot.llamarBot('post', '/simular', {
    telefono: TEL_PRUEBA, texto, nombre: 'Prueba del panel', ...(req.body?.propio ? { propio: true } : {}),
  }, { tenant: t, timeout: 90000 }));
  res.json({ ok: true, resultado: r.resultado, respuestas: r.respuestas || [] });
}));

/**
 * Borra todo lo de las pruebas: leads marcados es_prueba o con teléfono de prueba (549110000…),
 * sus chats, tareas, notas, recordatorios, avisos y lo que el Agente IA haya registrado sobre ellos.
 */
async function borrarPruebas(t) {
  const like = `${casa.PREFIJO_PRUEBA}%`;
  const n = await conDb(t, async (pool) => {
    const [leads] = await pool.execute('SELECT id FROM leads WHERE telefono LIKE ? OR es_prueba = 1', [like]);
    const ids = leads.map((l) => l.id);
    if (ids.length) {
      const enIds = ids.map(() => '?').join(',');
      for (const tb of ['tareas_asignadas', 'notas_internas', 'recordatorios', 'lead_history', 'lead_origen', 'lead_origen_media', 'alertas', 'agent_actions', 'agent_events', 'agent_runs']) {
        await pool.execute(`DELETE FROM ${tb} WHERE lead_id IN (${enIds})`, ids).catch(() => {});
      }
      await pool.execute(`DELETE FROM leads WHERE id IN (${enIds})`, ids);
    }
    const [m] = await pool.execute('DELETE FROM wa_messages WHERE phone LIKE ?', [like]);
    await pool.execute('DELETE FROM wa_media WHERE phone LIKE ?', [like]).catch(() => {});
    const [c] = await pool.execute('DELETE FROM wa_conversations WHERE phone LIKE ?', [like]);
    await pool.execute("DELETE FROM alertas WHERE type LIKE 'bot\\_%' AND message LIKE ?", ['%[Prueba]%']).catch(() => {});
    return { leads: ids.length, mensajes: m.affectedRows, chats: c.affectedRows };
  });
  const [a] = await getControlPool().execute("DELETE FROM avisos WHERE tipo LIKE 'bot\\_%' AND titulo LIKE '[Prueba]%'");
  return { ...n, avisos: a.affectedRows };
}

router.delete('/bot/pruebas', h(async (req, res) => {
  const t = await tenantCasa();
  const r = await borrarPruebas(t);
  // El bot olvida la simulación (anuncios y lotes en memoria) al volver a registrarse
  await auditar(req, 'bot_casa_borrar_pruebas', t.id, r);
  res.json({ ok: true, ...r });
}));

router.post('/bot/aviso-prueba', h(async (req, res) => {
  const t = await tenantCasa();
  const destino = casaAvisos.destinoAvisos(t);
  try {
    await runWithTenant(t, () => waBot.llamarBot('post', '/avisar', { telefono: destino, texto: '✅ Aviso de prueba del bot de PymeAtenta: acá te van a llegar los leads calientes, los pedidos de una persona, el soporte y los reclamos.' }, { tenant: t, timeout: 30000 }));
  } catch (e) {
    return res.status(e.status === 409 ? 409 : 502).json({ ok: false, error: e.status === 409 ? 'El WhatsApp de PymeAtenta no está conectado' : e.message });
  }
  await auditar(req, 'bot_casa_aviso_prueba', t.id, null);
  res.json({ ok: true, destino: destino ? `WhatsApp ${casaAvisos.telLegible(destino)}` : 'Mensajes para mí' });
}));

module.exports = router;
module.exports.borrarPruebas = borrarPruebas;
module.exports.TEL_PRUEBA = TEL_PRUEBA;
