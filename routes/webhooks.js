/**
 * ============================================
 * WEBHOOKS DE ENTRADA DE LEADS
 *
 * Marca del lead: si el payload trae "marca" y está en tenants.config.marcas,
 * se usa; si no, tenants.config.marca_default.
 * ============================================
 * Endpoints:
 *   POST /api/webhooks/whatsapp-bot   -> leads que entran por el bot de WhatsApp
 *   POST /api/webhooks/zapier-formularios -> leads de formularios via Zapier
 *   POST /api/webhooks/sheets         -> leads desde Google Sheets (Emanuel, Fast Lead)
 *   POST /api/webhooks/whatsapp-anuncio -> datos del anuncio de Click-to-WhatsApp (referral / externalAdReply)
 *
 * Ambos usan la MISMA lógica de asignación: primero intentan la
 * distribución ponderada (services/distribucion.service.js) si hay un
 * equipo/líder configurado para recibir estos leads; si no, caen a un
 * round-robin parejo entre todos los vendedores activos.
 *
 * El bot de WhatsApp manda `ownerId` = el usuario dueño del número
 * que recibió el mensaje (ver asignarLeadBot):
 *   - número de un VENDEDOR      -> el lead es de ese vendedor
 *   - número de GERENCIA/SUPERV. -> se reparte entre su equipo
 *     (distribución ponderada si el equipo está configurado en
 *      distribucion_equipos; si no, round-robin dentro del equipo)
 *   - sin ownerId                -> round-robin general, como antes
 *
 * URL multi-tenant: /api/t/<slug>/webhooks/<ruta> (o header X-Tenant).
 *
 * Autenticación: header `x-api-key`, validado contra las keys del tenant
 * (tenants.config.lead_api_keys, cifradas; ver middleware/intakeAuth.js):
 *   { "whatsapp-bot": "clave123", "zapier-formularios": "clave456" }
 *
 * Para agregar más fuentes en el futuro, el patrón es: duplicar uno de
 * estos dos bloques, cambiar la ruta y el nombre del provider en
 * LEAD_API_KEYS. La lógica de asignación (asignarVendedor) es
 * reutilizable tal cual.
 */

const express = require('express');
const pool = require('../db');
const intakeAuth = require('../middleware/intakeAuth');
const dist = require('../services/distribucion.service');
const acceso = require('../services/acceso');
const { requireModulo } = require('../tenancy/middleware');
const { tenantConfig, resolverMarca, crmTenant } = require('../tenancy/settings');
const { fuenteEntrada, completar } = require('../rubros');
const camposLead = require('../utils/camposLead');
const usoIa = require('../services/usoIa');
const ajustes = require('../services/ajustes');
const derivacion = require('../services/derivacion');
const asignacion = require('../services/asignacion');
const origen = require('../services/origen');
const waBot = require('../services/waBot');
const avisos = require('../services/avisos');
const provision = require('../tenancy/provision');
const casa = require('../services/casa/config');
const prueba = require('../services/prueba');
const router = express.Router();
/** Cuenta solo Atiendex (agenda sin el embudo de ventas del CRM). */
const esAtiendex = (t) => !!t?.modulos?.agenda && !t?.modulos?.crm_ventas;

// El reparto general (porcentajes, pausas, equipos) está en services/asignacion.js.
// Si no hay vendedores, el lead lo recibe el dueño: nunca se pierde.

async function asignarVendedor(leadId, fuente) {
  const r = await asignacion.elegirConRespaldo({ fuente, leadId });
  console.log(`[${fuente}] Lead #${leadId || '?'} -> usuario ${r.userId ?? 'ninguno'} (${r.motivo})`);
  return r.userId;
}


/**
 * Asignación de un lead del bot según de quién es el número de WhatsApp.
 * Devuelve { userId, motivo } o { userId: null }.
 */
async function asignarLeadBot(ownerId) {
  const id = parseInt(ownerId, 10);
  if (!id) return { userId: await asignarVendedor(null, 'whatsapp-bot'), motivo: 'round-robin general (sin dueño)' };

  const [[owner]] = await pool.execute('SELECT id, name, role, active FROM users WHERE id = ?', [id]);
  if (!owner) {
    console.warn(`[whatsapp-bot] ownerId ${id} no existe — round-robin general`);
    return { userId: await asignarVendedor(null, 'whatsapp-bot'), motivo: 'round-robin general (dueño inexistente)' };
  }

  // Número de un vendedor: el lead es suyo (si está dado de baja, se reparte)
  if (owner.role === 'vendedor') {
    if (owner.active) return { userId: owner.id, motivo: `número propio de ${owner.name}` };
    console.warn(`[whatsapp-bot] ${owner.name} (${owner.id}) está inactivo — round-robin general`);
    return { userId: await asignarVendedor(null, 'whatsapp-bot'), motivo: 'round-robin general (vendedor inactivo)' };
  }

  // Número de gerencia/supervisión: se reparte en su equipo
  try {
    const r = await dist.siguienteVendedor(owner.id, null, 'whatsapp-bot');
    if (r.gestionado && r.userId) return { userId: r.userId, motivo: `distribución ponderada del equipo de ${owner.name}` };
  } catch (e) {
    console.error(`[whatsapp-bot] distribución ${owner.id}:`, e.message);
  }

  const disponibles = new Set((await asignacion.vendedoresDisponibles()).map((v) => Number(v.id)));
  const equipo = (await dist.getVendedoresDeEquipo(owner.id)).filter((v) => disponibles.has(Number(v.id)));
  if (equipo.length) {
    const id = await asignacion.menosReciente(equipo.map((v) => v.id));
    return { userId: id, motivo: `reparto parejo del equipo de ${owner.name}` };
  }

  console.warn(`[whatsapp-bot] ${owner.name} (${owner.id}) no tiene vendedores activos debajo — round-robin general`);
  return { userId: await asignarVendedor(null, 'whatsapp-bot'), motivo: 'round-robin general (equipo vacío)' };
}

/** De dónde vino: nunca hace fallar el alta del lead. */
async function registrarOrigen(leadId, telefono, datos) {
  try {
    if (datos && origen.hayDatos(datos)) await origen.guardar(leadId, datos);
    await origen.aplicarPendiente(leadId, telefono);
  } catch (e) {
    console.warn(`[origen] lead #${leadId}: ${e.message}`);
  }
}

/** Formulario de Meta si trae datos de Meta (anuncio, campaña o formulario) o la fuente es facebook/instagram. */
function datosFormulario(b, fuente) {
  const camp = origen.datosCampania(b);
  const utm = origen.datosUtm(b);
  const deMeta = Object.values(camp).some(Boolean) || ['facebook', 'instagram'].includes(String(fuente || '').toLowerCase());
  const formulario = b.formulario && typeof b.formulario === 'object' ? b.formulario : Array.isArray(b.field_data) ? b.field_data : null;
  return { canal: deMeta ? 'formulario_meta' : 'web', ...camp, ...utm, formulario };
}

/**
 * Multi-rubro: fuente según el rubro del tenant (concesionaria sigue en
 * "community"), campos personalizados y etiqueta si el bot/formulario los
 * manda ({ campos: { operacion: "Alquiler" }, etiqueta: "caliente" }).
 * Lo inválido se ignora: un lead nunca se pierde por un campo mal cargado.
 */
function extrasLead(body, canal) {
  const crm = crmTenant();
  let campos = null;
  try { campos = camposLead.mezclarCampos(crm, null, body.campos || undefined); } catch { campos = null; }
  let etiqueta = null;
  try { etiqueta = camposLead.validarEtiqueta(crm, body.etiqueta) ?? null; } catch { etiqueta = null; }
  // Si el que manda (Zapier/Make con Meta Lead Ads, por ejemplo) indica una
  // fuente que existe en el rubro del tenant ("facebook", "instagram"), se usa.
  const fuentePedida = String(body.fuente || '').trim().toLowerCase();
  const fuenteValida = (crm.fuentes || []).some((f) => f.key === fuentePedida);
  return {
    fuente: fuenteValida ? fuentePedida : fuenteEntrada(crm, canal),
    campos: campos ? JSON.stringify(campos) : null,
    etiqueta,
    formaPago: body.formaPago || (crm.rubro === 'concesionaria' ? 'Consultar' : null),
  };
}

// ========================================
// POST /api/webhooks/whatsapp-bot
// Leads que entran por el bot de WhatsApp
// ========================================
router.post('/whatsapp-bot', requireModulo('whatsapp_bot'), intakeAuth, async (req, res) => {
  try {
    const { nombre, telefono, modelo, notas, formaPago, ownerId, marca } = req.body;


    if (!nombre || !telefono) {
      return res.status(400).json({
        error: 'Nombre y telefono son requeridos',
        received: { nombre, telefono }
      });
    }

    const { userId: assigned_to, motivo } = await asignarLeadBot(ownerId);
    if (!assigned_to) {
      return res.status(503).json({ error: 'La cuenta no tiene usuarios activos para recibir el lead' });
    }
    console.log(`[whatsapp-bot] ${nombre} (${telefono}) -> usuario ${assigned_to} | ${motivo}`);

    const extra = extrasLead(req.body, 'bot');
    const [result] = await pool.execute(
      `INSERT INTO leads
        (nombre, telefono, modelo, marca, formaPago, estado, etiqueta, fuente, notas, campos, assigned_to, created_at, assigned_at, es_prueba)
       VALUES
        (?, ?, ?, ?, ?, 'nuevo', ?, ?, ?, ?, ?, NOW(), NOW(), ?)`,
      [
        nombre,
        telefono,
        modelo || 'Consultar',
        resolverMarca(marca),
        extra.formaPago,
        extra.etiqueta,
        extra.fuente,
        notas || '',
        extra.campos,
        assigned_to,
        prueba.flag(telefono)
      ]
    );

    const [leadRows] = await pool.execute('SELECT * FROM leads WHERE id = ?', [result.insertId]);
    const lead = leadRows[0] || null;

    // Emitir en tiempo real, igual que hace el middleware de server.js para /api/leads
    const io = req.app.get('io');
    if (io && lead) {
      acceso.emitLead('lead:created', lead);
    }
    await asignacion.notificarAsignado(lead, 'WhatsApp');
    // Si el cliente escribió desde un anuncio (referral de la API oficial o externalAdReply de Baileys)
    await registrarOrigen(result.insertId, telefono, origen.anuncioWhatsApp(req.body));

    res.json({
      ok: true,
      lead,
      leadId: result.insertId,
      assignedTo: assigned_to,
      motivo,
      fuente: 'whatsapp-bot'
    });
  } catch (error) {
    console.error('[whatsapp-bot] Error:', error);
    res.status(500).json({ error: 'Error al procesar lead' });
  }
});

// ========================================
// POST /api/webhooks/zapier-formularios
// Leads de formularios (landing, redes, etc.) vía Zapier
// ========================================
router.post('/zapier-formularios', intakeAuth, async (req, res) => {
  try {
    // Acepta también los nombres de campo de Meta Lead Ads (full_name, phone_number)
    const b = req.body || {};
    const nombre = b.nombre || b.full_name || [b.first_name, b.last_name].filter(Boolean).join(' ') || null;
    const telefono = b.telefono || b.phone_number || b.phone || null;
    const { modelo, notas, email, marca } = b;

    if (!nombre || !telefono) {
      return res.status(400).json({
        error: 'Nombre y telefono son requeridos',
        received: { nombre, telefono }
      });
    }

    // Antiduplicado: el mismo teléfono por la misma fuente en las últimas 24 h
    // (Zapier reintenta, Meta a veces manda dos veces el mismo formulario)
    const extra = extrasLead(req.body, 'formulario');
    const [dup] = await pool.execute(
      `SELECT * FROM leads WHERE fuente = ? AND telefono = ? AND created_at >= NOW() - INTERVAL 1 DAY ORDER BY id DESC LIMIT 1`,
      [extra.fuente, telefono]);
    if (dup.length) return res.json({ ok: true, duplicado: true, lead: dup[0], leadId: dup[0].id, fuente: 'zapier-formularios' });

    const assigned_to = await asignarVendedor(null, 'zapier-formularios');
    if (!assigned_to) {
      return res.status(503).json({ error: 'La cuenta no tiene usuarios activos para recibir el lead' });
    }

    const notasFinal = email ? `Mail: ${email}${notas ? ' | ' + notas : ''}` : (notas || '');

    const [result] = await pool.execute(
      `INSERT INTO leads
        (nombre, telefono, modelo, marca, formaPago, estado, etiqueta, fuente, notas, campos, assigned_to, created_at, assigned_at, es_prueba)
       VALUES
        (?, ?, ?, ?, ?, 'nuevo', ?, ?, ?, ?, ?, NOW(), NOW(), ?)`,
      [
        nombre,
        telefono,
        modelo || 'Consultar',
        resolverMarca(marca),
        extra.formaPago,
        extra.etiqueta,
        extra.fuente,
        notasFinal,
        extra.campos,
        assigned_to,
        prueba.flag(telefono)
      ]
    );

    const [leadRows] = await pool.execute('SELECT * FROM leads WHERE id = ?', [result.insertId]);
    const lead = leadRows[0] || null;

    const io = req.app.get('io');
    if (io && lead) {
      acceso.emitLead('lead:created', lead);
    }
    await asignacion.notificarAsignado(lead, 'formulario');
    // Campaña, conjunto, anuncio y ad_id (Zapier/Make con Meta Lead Ads) y UTM
    await registrarOrigen(result.insertId, telefono, datosFormulario(b, extra.fuente));

    res.json({
      ok: true,
      lead,
      leadId: result.insertId,
      assignedTo: assigned_to,
      fuente: 'zapier-formularios'
    });
  } catch (error) {
    console.error('[zapier-formularios] Error:', error);
    res.status(500).json({ error: 'Error al procesar lead' });
  }
});

// ========================================
// POST /api/webhooks/sheets
// Leads que llegan desde Google Sheets (Apps Script).
// Cada sheet tiene su propia API key en las lead_api_keys del tenant y el
// nombre del proveedor define la fuente del lead (cada tenant puede sumar
// o pisar proveedores con tenants.config.sheet_fuentes):
//   sheet-emanuel:CLAVE   -> fuente 'Emanuel'
//   sheet-fastlead:CLAVE  -> fuente 'fast_lead'
// Antiduplicado: si el mismo teléfono ya entró por la misma fuente en las
// últimas 24 h, no se crea de nuevo (devuelve ok + duplicado: true).
// ========================================
const FUENTE_POR_PROVIDER = {
  'sheet-emanuel': 'Emanuel',
  'sheet-fastlead': 'fast_lead',
};

const limpiarTelefono = (t) => String(t || '').replace(/[^\d+]/g, '');

router.post('/sheets', intakeAuth, async (req, res) => {
  try {
    const fuente = { ...FUENTE_POR_PROVIDER, ...(tenantConfig('sheet_fuentes') || {}) }[req.provider];
    if (!fuente) {
      return res.status(403).json({ error: `La key de "${req.provider}" no es de un sheet` });
    }

    const { nombre, modelo, notas, formaPago, email, marca } = req.body;
    const telefono = limpiarTelefono(req.body.telefono);


    if (!nombre || !telefono) {
      return res.status(400).json({
        error: 'Nombre y telefono son requeridos',
        received: { nombre, telefono }
      });
    }

    const [dup] = await pool.execute(
      `SELECT id FROM leads
        WHERE fuente = ? AND telefono = ? AND created_at >= NOW() - INTERVAL 1 DAY
        LIMIT 1`,
      [fuente, telefono]
    );
    if (dup.length) {
      console.log(`[sheets:${fuente}] Duplicado ${telefono} -> lead #${dup[0].id}`);
      return res.json({ ok: true, duplicado: true, leadId: dup[0].id, fuente });
    }

    const assigned_to = await asignarVendedor(null, `sheets:${fuente}`);
    if (!assigned_to) {
      return res.status(503).json({ error: 'La cuenta no tiene usuarios activos para recibir el lead' });
    }

    const notasFinal = [email ? `Mail: ${email}` : '', notas || ''].filter(Boolean).join(' | ');

    const [result] = await pool.execute(
      `INSERT INTO leads
        (nombre, telefono, modelo, marca, formaPago, estado, fuente, notas, assigned_to, created_at, assigned_at, es_prueba)
       VALUES
        (?, ?, ?, ?, ?, 'nuevo', ?, ?, ?, NOW(), NOW(), ?)`,
      [
        String(nombre).trim(),
        telefono,
        modelo || 'Consultar',
        resolverMarca(marca),
        formaPago || 'Consultar',
        fuente,
        notasFinal,
        assigned_to,
        prueba.flag(telefono)
      ]
    );

    const [leadRows] = await pool.execute('SELECT * FROM leads WHERE id = ?', [result.insertId]);
    const lead = leadRows[0] || null;

    const io = req.app.get('io');
    if (io && lead) acceso.emitLead('lead:created', lead);
    await asignacion.notificarAsignado(lead, fuente);

    res.json({ ok: true, leadId: result.insertId, assignedTo: assigned_to, fuente });
  } catch (error) {
    console.error('[sheets] Error:', error);
    res.status(500).json({ error: 'Error al procesar lead' });
  }
});

// ========================================
// GET /api/webhooks/health
// ========================================
// ========================================
// GET /api/webhooks/bot-config
// Lo consulta el bot de WhatsApp del tenant (con su API key) para armar su
// prompt según el rubro: prompt base ya completado, campos a pedir, etapas,
// etiquetas y fuentes. El dueño lo edita en Configuración > Prompts.
// ========================================
router.get('/bot-config', intakeAuth, async (req, res) => {
  const tenant = req.tenant;
  const cfgCasa = casa.esCasa(tenant) ? await casaBotConfig(tenant).catch(() => null) : null;
  const crm = crmTenant(tenant);
  const empresa = tenant.branding?.nombre || tenant.nombre;
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    empresa,
    rubro: crm.rubro,
    negocio: crm.negocio,
    vocabulario: crm.vocabulario,
    prompt: completar(crm.prompt_bot || '', { empresa, item: crm.vocabulario?.item || '', pais: tenantConfig('pais', null, 'Argentina') }),
    campos: (crm.campos || []).map(({ key, label, tipo, opciones, requerido, columna }) => ({ key, label, tipo, opciones, requerido: !!requerido, columna: columna || null })),
    etiquetas: crm.etiquetas,
    fuente: fuenteEntrada(crm, 'bot'),
    marcas: tenantConfig('marcas', null, null),
    // Lo que carga el dueño en Configuración > Información del negocio (precios, horarios, productos)
    info_negocio: tenantConfig('info_negocio', null, null),
    // Lo decide el superadmin: si la IA está prendida y con qué modelo (null = el default del bot)
    ia: { activa: tenant.config?.ia_activa !== false, modelo: tenant.config?.agent_model || null },
    // Entrenamiento del bot (Configuración > Entrenamiento del bot) y horario de atención
    entrenamiento: tenantConfig('info_negocio', null, null) || {},
    horario: tenant.config?.bot_horario || (casa.esCasa(tenant) ? casa.HORARIO_DEFAULT : null),
    zona_horaria: tenant.config?.timezone || 'America/Argentina/Buenos_Aires',
    // Solo el número de Sando Call: modo ventas / cliente (ver services/casa)
    ...(cfgCasa ? { casa: cfgCasa } : {}),
    // Atiendex: el bot es recepcionista de turnos (pide el contexto de la agenda en cada mensaje)
    ...(tenant.modulos?.agenda && !casa.esCasa(tenant) ? { atiendex: { activo: true } } : {}),
  });
});

/**
 * Precios de Atiendex tal como están en Superadmin → IA → Planes. Si todavía no tienen precio,
 * el bot no inventa: dice que el precio lo pasa una persona del equipo.
 */
async function preciosAtiendex() {
  const planes = (await ajustes.planes()).filter((p) => p.producto === 'atiendex');
  const conPrecio = planes.filter((p) => Number(p.precio_mensual) > 0);
  const fmt = (n) => `$${Number(n).toLocaleString('es-AR', { maximumFractionDigits: 0 })}`;
  if (!conPrecio.length) return 'Precios de Atiendex: todavía no están publicados; si los pide, una persona del equipo se los pasa (accion "humano").';
  const prueba = Math.max(0, ...planes.map((p) => Number(p.prueba_dias) || 0));
  const filas = conPrecio.map((p) => {
    const n = Number(p.profesionales_incluidos) || 0;
    const prof = n ? ` (${n === 1 ? '1 profesional' : `hasta ${n} profesionales`})` : '';
    const extra = Number(p.precio_profesional_extra) > 0 ? ` Cada profesional extra: ${fmt(p.precio_profesional_extra)} por mes.` : '';
    return `- ${p.nombre}${prof}: ${fmt(p.precio_mensual)} por mes.${extra}`;
  });
  filas.push(`- Sin costo de setup${prueba ? ` y con ${prueba} días gratis` : ''}.`);
  return `Precios vigentes de Atiendex (Superadmin → Planes; abono mensual, precio final: Sando Call factura como monotributo, con Factura C, y no se suma nada; si otro texto no coincide, valen estos):\n${filas.join('\n')}`;
}

/** Abono del CRM por usuario (Superadmin → IA → Planes, plan "crm"), en datos. null si el plan no es por usuario o no tiene precio. */
async function planCrm() {
  const p = await ajustes.plan('crm');
  if (!p.por_usuario || !(Number(p.precio_mensual) > 0)) return null;
  const vol = p.precio_usuario_volumen !== null && p.usuarios_volumen_desde ? { precio_usuario_volumen: Math.round(Number(p.precio_usuario_volumen)), usuarios_volumen_desde: Number(p.usuarios_volumen_desde) } : {};
  return { nombre: p.nombre, precio_usuario: Math.round(Number(p.precio_mensual)), ...vol };
}

/** El abono del CRM en texto para el entrenamiento: así el bot dice este precio y no otro. */
function textoPlanCrm(p) {
  if (!p) return '';
  const fmt = (n) => `$${Number(n).toLocaleString('es-AR', { maximumFractionDigits: 0 })}`;
  const vol = p.precio_usuario_volumen ? ` Desde ${p.usuarios_volumen_desde} usuarios activos, ${fmt(p.precio_usuario_volumen)} por usuario por mes (para todos los usuarios).` : '';
  return `Abono vigente del CRM (Superadmin → Planes; manda sobre cualquier otro texto): ${fmt(p.precio_usuario)} por usuario activo por mes.${vol} El setup del CRM no cambia. Precio final: Sando Call factura como monotributo, con Factura C, y no se suma nada.`;
}

/** Los planes de Atiendex con precio, en datos: con esto el bot arma la respuesta de precio si la IA no la da. */
async function planesAtiendex() {
  return (await ajustes.planes())
    .filter((p) => p.producto === 'atiendex' && Number(p.precio_mensual) > 0)
    .map((p) => ({
      nombre: p.nombre, precio_mensual: Math.round(Number(p.precio_mensual)), profesionales_incluidos: Number(p.profesionales_incluidos) || 0,
      precio_profesional_extra: Math.round(Number(p.precio_profesional_extra) || 0), prueba_dias: Number(p.prueba_dias) || 0,
    }))
    .sort((a, b) => a.precio_mensual - b.precio_mensual);
}

/** Lo que el bot de Sando Call necesita para atender: entrenamiento y rubros para la demo en vivo. */
async function casaBotConfig(tenant) {
  const cfg = casa.leer(tenant);
  const rubros = require('../rubros');
  const EJEMPLOS = { concesionaria: 'Autos del Oeste', inmobiliaria: 'Inmobiliaria del Centro', consultorio: 'Consultorio Salud Integral', comercio: 'Distribuidora Norte', servicios: 'Estudio Contable Pérez' };
  const demos = rubros.listaRubros().map((r) => {
    const empresa = EJEMPLOS[r.key] || `${r.nombre} Ejemplo`;
    const p = rubros.plantilla(r.key) || {};
    return { key: r.key, nombre: r.nombre, descripcion: r.descripcion, empresa, prompt: completar(p.prompt_bot || '', { empresa, item: p.vocabulario?.item || '', pais: 'Argentina' }) };
  });
  // Demo de Atiendex: recepcionista de una barbería de ejemplo (para negocios con turnos)
  const barb = require('../services/agenda/plantillas').de('barberia');
  demos.push({
    key: 'turnos', nombre: 'Atiendex (negocio con turnos)', descripcion: 'Recepcionista de turnos 24/7', empresa: 'Barbería Don Nico',
    prompt: `Sos ${barb.bot}, el recepcionista de WhatsApp de "Barbería Don Nico". Das turnos: preguntás qué servicio quiere (${barb.servicios.map((s) => `${s.nombre} ${s.duracion_min} min`).join(', ')}), con quién (Nico o Fede, o el primero libre) y para cuándo; y ofrecés 2 o 3 horarios concretos libres (día y hora) para que elija uno. Cuando elige, confirmás el turno con día, hora, servicio y profesional, y avisás que el día anterior le llega un recordatorio para confirmar con 1, cambiar con 2 o cancelar con 3. También reprogramás, cancelás y anotás en lista de espera si no hay lugar. Horario: martes a viernes de 10 a 20 y sábados de 10 a 18. Mensajes cortos, de vos.`,
  });
  const marca = require('../marca');
  // El nombre anterior nunca llega al bot, aunque quede en algún texto guardado
  const entrenamiento = Object.fromEntries(Object.entries(cfg.entrenamiento || {}).map(([k, v]) => [k, marca.sinMarcaVieja(v)]));
  entrenamiento.atiendex = [entrenamiento.atiendex, await preciosAtiendex().catch(() => '')].filter(Boolean).join('\n');
  const crm = await planCrm().catch(() => null);
  entrenamiento.precios = [entrenamiento.precios, textoPlanCrm(crm)].filter(Boolean).join('\n');
  return {
    activo: true, entrenamiento, secciones: casa.SECCIONES, reanudar_horas: cfg.reanudar_horas, demos,
    atiendex_planes: await planesAtiendex().catch(() => []), crm_plan: crm, marca: marca.publica(),
  };
}

// ========================================
// Consumo de IA del bot de WhatsApp (la key de OpenAI es una sola)
//   GET  /api/webhooks/uso-ia   -> { permitido, motivo, mensaje_derivacion, cupo, usadas, ... }
//                                  El bot lo consulta ANTES de responder con IA.
//                                  Si permitido = false: manda mensaje_derivacion al
//                                  cliente y llama a POST /derivar (nunca lo deja sin respuesta).
//   POST /api/webhooks/uso-ia   { modelo, tokens_entrada, tokens_salida }  después de cada respuesta
//   POST /api/webhooks/derivar  { telefono, nombre?, motivo?, contexto?, ultimo_mensaje? }
// ========================================
//
// Con ?telefono= (pymeatenta-bot): se cuenta la CONVERSACIÓN de ese contacto en el
// mes (services/conversaciones.js). En los planes por conversaciones el bot no se
// corta por respuestas: al pasar el cupo se suma un bloque; con el tope de bloques,
// las conversaciones nuevas se derivan.
async function estadoBot(tenant, telefono = null) {
  const e = await usoIa.estado(tenant);
  let motivo = e.motivo;
  // El número de Sando Call no tiene cupo propio: solo lo cortan la IA apagada o el tope de la plataforma
  if (casa.esCasa(tenant)) {
    motivo = ['apagada', 'tope_global'].includes(motivo) ? motivo : null;
    telefono = null;
  }
  let conv = null;
  if (telefono) {
    if (motivo === 'cupo' && e.por_conversaciones) motivo = null; // el cupo de respuestas es del asistente
    if (!motivo) {
      const r = await require('../services/conversaciones').atender(tenant, telefono);
      if (!r.permitido) motivo = r.motivo;
      conv = { nueva: r.nueva, bloque: r.bloque || null };
    }
  }
  const permitido = !motivo;
  return {
    permitido,
    motivo,
    ...(conv ? { conversacion: conv } : {}),
    mensaje_derivacion: permitido ? null : await ajustes.get('ia_mensaje_derivacion'),
    cupo: e.cupo,
    usadas: e.usadas,
    restantes: e.restantes,
    gastado_usd: e.gastado_usd,
    tope_usd: e.tope_usd,
    mes: e.mes,
  };
}

router.get('/uso-ia', intakeAuth, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    res.json({ ok: true, ...(await estadoBot(req.tenant, req.query.telefono ? String(req.query.telefono) : null)) });
  } catch (e) {
    console.error('[webhooks] uso-ia GET:', e.message);
    // Si no se puede medir, no se corta la atención al cliente
    res.json({ ok: false, permitido: true });
  }
});

router.post('/uso-ia', intakeAuth, async (req, res) => {
  const { modelo, tokens_entrada, tokens_salida } = req.body || {};
  const ent = Number(tokens_entrada);
  const sal = Number(tokens_salida);
  if (!modelo || !Number.isFinite(ent) || !Number.isFinite(sal) || ent < 0 || sal < 0 || ent > 5e6 || sal > 5e6) {
    return res.status(400).json({ ok: false, error: 'Mandá modelo, tokens_entrada y tokens_salida' });
  }
  await usoIa.registrar({ tenant: req.tenant, origen: 'bot', modelo: String(modelo), entrada: ent, salida: sal });
  const r = await estadoBot(req.tenant).catch(() => null);
  res.json({ ok: true, ...(r || { permitido: true }) });
});

router.post('/derivar', intakeAuth, async (req, res) => {
  try {
    const b = req.body || {};
    // Atiendex sin embudo de ventas: no se crean leads; se pausa la charla y se avisa al dueño
    if (esAtiendex(req.tenant)) {
      const r = await require('../services/agenda/derivar').derivar({ telefono: b.telefono, nombre: b.nombre, motivo: b.motivo, ultimo_mensaje: b.ultimo_mensaje });
      return res.json({ ok: true, lead_id: null, ...r });
    }
    const r = await derivacion.derivarAHumano({
      telefono: b.telefono, nombre: b.nombre, motivo: b.motivo, contexto: b.contexto, ultimo_mensaje: b.ultimo_mensaje,
    });
    console.log(`[derivar] ${req.tenant.slug}: lead #${r.lead.id} -> usuario ${r.asignado_a ?? 'sin asignar'} (${b.motivo || 'pedido_bot'})`);
    if (r.creado) await registrarOrigen(r.lead.id, b.telefono, origen.anuncioWhatsApp(b));
    // Derivado: el bot se calla en esa charla hasta que alguien lo vuelva a activar desde la ficha
    await waBot.pausarPorClave(b.telefono, 'derivado').catch(() => {});
    res.json({ ok: true, lead_id: r.lead.id, creado: r.creado, asignado_a: r.asignado_a, mensaje: r.mensaje });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
    console.error('[webhooks] derivar:', e.message);
    res.status(500).json({ ok: false, error: 'No se pudo derivar el lead', mensaje: await ajustes.get('ia_mensaje_derivacion').catch(() => null) });
  }
});

// ========================================
// POST /api/webhooks/whatsapp-anuncio
// El bot avisa que un cliente escribió desde un anuncio (Click-to-WhatsApp).
// Body: { telefono, referral } (API oficial: el objeto `referral` del mensaje)
//    o  { telefono, externalAdReply } (Baileys: message.*.contextInfo.externalAdReply)
// Si el lead ya existe, se le guarda el origen (solo la primera vez); si
// todavía no, queda pendiente y se aplica cuando el bot lo cree.
// ========================================
router.post('/whatsapp-anuncio', requireModulo('whatsapp_bot'), intakeAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const telefono = b.telefono || b.from || b.phone;
    if (!telefono || origen.claveTel(telefono).length < 8) return res.status(400).json({ ok: false, error: 'Falta el teléfono' });
    const datos = origen.anuncioWhatsApp(b);
    if (!datos || !origen.hayDatos(datos)) return res.status(400).json({ ok: false, error: 'No vinieron datos del anuncio (referral o externalAdReply)' });
    const lead = await origen.leadPorTelefono(telefono);
    if (lead) {
      const nuevo = await origen.guardar(lead.id, datos);
      return res.json({ ok: true, lead_id: lead.id, guardado: nuevo, ya_tenia_origen: !nuevo });
    }
    const pendiente = await origen.guardarPendiente(telefono, datos);
    res.json({ ok: true, lead_id: null, pendiente: true, ya_estaba_pendiente: !pendiente });
  } catch (e) {
    console.error('[webhooks] whatsapp-anuncio:', e.message);
    res.status(500).json({ ok: false, error: 'No se pudo guardar el anuncio' });
  }
});

// ========================================
// Bot de WhatsApp de Sando Call (pymeatenta-bot): el bot no toca la base,
// guarda todo por acá. Ver services/waBot.js.
//   POST /wa-mensaje { telefono, direccion: 'in'|'out', enviado_por, texto, media?, wa_id, timestamp, nombre, ref_canal? }
//        ref_canal: el "(ref: canal)" que agrega la página al mensaje (el bot ya lo sacó del texto)
//        -> { lead_id, pausado, pausa_motivo, baja, historial }  (lo que el bot necesita para responder)
//   POST /wa-lead    { telefono, nombre?, etiqueta?, necesidad?, notas? }  actualiza el lead (no lo crea)
//   POST /wa-baja    { telefono }  el cliente pidió que no le escriban más
//   POST /wa-estado  { estado, telefono }  conexión del número (avisa al dueño si se desconecta)
// ========================================
const TEL_OK = (t) => String(t || '').replace(/\D/g, '').length >= 8;

router.post('/wa-mensaje', requireModulo('whatsapp_bot'), intakeAuth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!TEL_OK(b.telefono)) return res.status(400).json({ ok: false, error: 'Falta el teléfono' });
    const direccion = b.direccion === 'out' ? 'out' : 'in';
    const enviadoPor = direccion === 'in' ? 'cliente' : (['bot', 'vendedor'].includes(b.enviado_por) ? b.enviado_por : 'bot');
    const media = b.media && typeof b.media === 'object' ? b.media : null;
    const g = await waBot.guardarMensaje({
      telefono: b.telefono, direccion, enviadoPor, texto: b.texto, media, waId: b.wa_id, timestamp: b.timestamp, nombre: b.nombre,
    });
    // Un vendedor contestó desde el teléfono (no desde el bot): el bot se calla en esa charla
    if (!g.duplicado && direccion === 'out' && enviadoPor === 'vendedor') await waBot.pausar(b.telefono, 'vendedor');
    const esCasa = casa.esCasa(req.tenant);
    // Canal de marketing que mandó la página: al chat (número de Sando Call) y al lead si ya existe sin canal
    const refCanal = direccion === 'in' && !g.duplicado ? origen.normalizarCanal(b.ref_canal) : null;
    if (refCanal) {
      await (esCasa ? require('../services/casa/turno').registrarRef(b.telefono, refCanal) : origen.ponerCanalRef(g.lead_id, refCanal))
        .catch((e) => console.warn(`[wa-mensaje] ${req.tenant.slug}: canal ${refCanal}: ${e.message}`));
    }
    const cfgCasa = esCasa ? casa.leer(req.tenant) : null;
    // Atiendex: si alguien del equipo tomó la charla, el bot vuelve solo después de X horas sin mensajes del equipo.
    // Y si un cliente que había pedido la baja vuelve a escribir, se lo atiende (él inició la charla); el
    // "no me escribas más" sigue valiendo para los mensajes que manda la agenda por su cuenta ("volvé").
    let reanudarHoras = esCasa ? cfgCasa.reanudar_horas : 0;
    if (esAtiendex(req.tenant)) {
      reanudarHoras = (await require('../services/agenda/config').get('reglas').catch(() => ({}))).reanudar_bot_horas || 0;
      if (direccion === 'in' && !g.duplicado) {
        await pool.execute("UPDATE wa_conversations SET baja = 0, vendor_takeover = 0, pausa_motivo = NULL WHERE phone = ? AND baja = 1", [String(b.telefono).replace(/\D/g, '')]);
      }
    }
    const estado = await waBot.estadoCharla(b.telefono, { reanudarHoras });
    if (estado.reanudado) console.log(`[wa-mensaje] ${req.tenant.slug}: el bot volvió a atender un chat pausado (pasaron ${cfgCasa.reanudar_horas} h sin respuesta)`);
    // Número de Sando Call: quién escribe (cliente con sus cuentas, prospecto o el dueño)
    const contacto = esCasa && direccion === 'in' && !g.duplicado
      ? await require('../services/casa/contacto').identificar(b.telefono, { pool, cfg: cfgCasa, telefonoBot: req.tenant.config?.wa_estado?.telefono })
        .catch((e) => { console.error('[wa-mensaje] identificar contacto:', e.message); return { modo: 'ventas' }; })
      : undefined;
    res.json({ ok: true, mensaje_id: g.id, duplicado: g.duplicado, ...estado, ...(contacto ? { contacto } : {}), historial: direccion === 'in' ? await waBot.historial(b.telefono, 20) : undefined });
  } catch (e) {
    console.error('[webhooks] wa-mensaje:', e.message);
    res.status(500).json({ ok: false, error: 'No se pudo guardar el mensaje' });
  }
});

router.post('/wa-lead', requireModulo('whatsapp_bot'), intakeAuth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!TEL_OK(b.telefono)) return res.status(400).json({ ok: false, error: 'Falta el teléfono' });
    const lead = await waBot.leadDe(b.telefono);
    if (!lead) return res.status(404).json({ ok: false, lead_id: null, error: 'Todavía no hay lead con ese teléfono' });
    const [[actual]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [lead.id]);
    const cambios = {};
    const etiquetas = (crmTenant(req.tenant).etiquetas || []).map((e) => e.key);
    if (b.etiqueta && etiquetas.includes(b.etiqueta) && b.etiqueta !== actual.etiqueta) cambios.etiqueta = b.etiqueta;
    const nombre = String(b.nombre || '').trim().slice(0, 100);
    if (nombre && (!actual.nombre || /^\+?\d[\d\s-]*$/.test(actual.nombre) || /^cliente/i.test(actual.nombre))) cambios.nombre = nombre;
    const necesidad = String(b.necesidad || '').trim().slice(0, 100);
    if (necesidad && (!actual.modelo || actual.modelo === 'Consultar')) cambios.modelo = necesidad;
    const notas = String(b.notas || '').trim().slice(0, 1000);
    if (notas) cambios.notas = actual.notas ? `${actual.notas}\n${notas}`.slice(-4000) : notas;
    if (Object.keys(cambios).length) {
      const cols = Object.keys(cambios);
      await pool.execute(`UPDATE leads SET ${cols.map((c) => `\`${c}\` = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => cambios[c]), lead.id]);
      for (const c of cols.filter((x) => x !== 'notas')) {
        await pool.execute(
          'INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [lead.id, 'update', c, actual[c] ?? null, cambios[c], null, 'Bot de WhatsApp']).catch(() => {});
      }
      const [[nuevo]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [lead.id]);
      acceso.emitLead('lead:updated', nuevo, { antes: actual });
    }
    res.json({ ok: true, lead_id: lead.id, cambios: Object.keys(cambios) });
  } catch (e) {
    console.error('[webhooks] wa-lead:', e.message);
    res.status(500).json({ ok: false, error: 'No se pudo actualizar el lead' });
  }
});

// POST /casa-turno { telefono, datos, nombre_wa?, ultimo? }  solo el número de Sando Call (services/casa/turno.js):
// lead del prospecto, verificación de pagos, links, tareas de soporte, pausa y avisos al dueño.
// Devuelve { mensajes } para que el bot los mande después de su respuesta.
router.post('/casa-turno', requireModulo('whatsapp_bot'), intakeAuth, async (req, res) => {
  try {
    if (!casa.esCasa(req.tenant)) return res.status(404).json({ ok: false, error: 'Solo para el número de Sando Call' });
    const b = req.body || {};
    if (!TEL_OK(b.telefono)) return res.status(400).json({ ok: false, error: 'Falta el teléfono' });
    const r = await require('../services/casa/turno').procesar(b);
    res.json({ ok: true, ...r });
  } catch (e) {
    if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
    console.error('[webhooks] casa-turno:', e.message);
    res.status(500).json({ ok: false, error: 'No se pudo procesar el turno' });
  }
});

// ========================================
// Atiendex (bot recepcionista). Ver services/agenda/recepcion.js
//   POST /agenda-contexto { telefono, texto }            -> { manejado, mensajes? , agenda? }
//   POST /agenda-accion   { telefono, nombre_wa?, datos } -> { mensajes, derivar? }
// ========================================
router.post('/agenda-contexto', requireModulo(['agenda']), intakeAuth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!TEL_OK(b.telefono)) return res.status(400).json({ ok: false, error: 'Falta el teléfono' });
    res.json({ ok: true, ...(await require('../services/agenda/recepcion').contexto({ telefono: b.telefono, texto: b.texto || '' })) });
  } catch (e) {
    console.error(`[webhooks] agenda-contexto ${req.tenant.slug}:`, e.message);
    res.status(500).json({ ok: false, error: 'No se pudo leer la agenda' });
  }
});
router.post('/agenda-accion', requireModulo(['agenda']), intakeAuth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!TEL_OK(b.telefono)) return res.status(400).json({ ok: false, error: 'Falta el teléfono' });
    const r = await require('../services/agenda/recepcion').accion({ telefono: b.telefono, nombre_wa: b.nombre_wa || null, datos: b.datos || {} });
    if (r.accion && r.accion !== 'ninguna') console.log(`[agenda] ${req.tenant.slug}: bot -> ${r.accion}${r.turno_id ? ` (turno #${r.turno_id})` : ''}`);
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error(`[webhooks] agenda-accion ${req.tenant.slug}:`, e.message);
    res.status(500).json({ ok: false, error: 'No se pudo hacer el cambio en la agenda' });
  }
});

router.post('/wa-baja', requireModulo('whatsapp_bot'), intakeAuth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!TEL_OK(b.telefono)) return res.status(400).json({ ok: false, error: 'Falta el teléfono' });
    const r = await waBot.marcarBaja(b.telefono);
    if (req.tenant.modulos?.agenda) await require('../services/agenda/clientes').marcarNoVolver(b.telefono).catch(() => {});
    if (r.nuevo) console.log(`[wa-baja] ${req.tenant.slug}: un cliente pidió no recibir más mensajes${r.lead_id ? ` (lead #${r.lead_id})` : ''}`);
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('[webhooks] wa-baja:', e.message);
    res.status(500).json({ ok: false, error: 'No se pudo marcar la baja' });
  }
});

const ESTADOS_WA = ['conectado', 'desconectado', 'esperando_qr', 'conectando', 'cerrada'];
// Aviso por WhatsApp de una caída: como mucho uno cada 30 min por cuenta y estado (si el número titila)
const ultimoAvisoWa = new Map();
function avisoWaPermitido(tenantId, estado) {
  const k = `${tenantId}:${estado}`;
  const antes = ultimoAvisoWa.get(k) || 0;
  if (Date.now() - antes < 30 * 60 * 1000) return false;
  ultimoAvisoWa.set(k, Date.now());
  return true;
}

router.post('/wa-estado', intakeAuth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!ESTADOS_WA.includes(b.estado)) return res.status(400).json({ ok: false, error: 'Estado inválido' });
    const t = req.tenant;
    const antes = t.config?.wa_estado || {};
    const telefono = b.telefono ? String(b.telefono).replace(/\D/g, '').slice(0, 20) : (antes.telefono || null);
    if (antes.estado !== b.estado || antes.telefono !== telefono) {
      await provision.actualizarTenant(t.id, { config: { wa_estado: { estado: b.estado, telefono, desde: new Date().toISOString() } } });
    }
    // manual = lo desconectó Sando Call desde el panel: no es una caída, no se avisa
    const seCayo = !b.manual && antes.estado === 'conectado' && ['desconectado', 'cerrada'].includes(b.estado);
    if (seCayo) {
      const cerrada = b.estado === 'cerrada';
      const mensaje = cerrada
        ? 'El WhatsApp del bot se desvinculó (se cerró la sesión en el teléfono). El bot no está respondiendo: hay que volver a conectarlo escaneando el QR.'
        : 'El WhatsApp del bot se desconectó. Estamos reintentando solos; si en unos minutos sigue así, revisá que el teléfono tenga internet.';
      await avisos.avisarDuenos(t, { tipo: 'whatsapp_desconectado', titulo: 'WhatsApp desconectado', mensaje }).catch((e) => console.error('[wa-estado] aviso dueños:', e.message));
      await avisos.crear({ tenantId: t.id, tipo: 'whatsapp_desconectado', nivel: cerrada ? 'alerta' : 'info', titulo: `${t.nombre} (${t.slug}): WhatsApp ${cerrada ? 'desvinculado' : 'desconectado'}`, detalle: { telefono, estado: b.estado } }).catch(() => {});
      // WhatsApp al dueño de Sando Call desde su número (si el que se cayó es ese mismo, no hay por dónde)
      if (!casa.esCasa(t) && avisoWaPermitido(t.id, b.estado)) {
        const r = await require('../services/waCasa').avisarAlDueno(
          `⚠️ ${t.nombre} (${t.slug}): el WhatsApp del bot ${cerrada ? 'se desvinculó (hay que volver a escanear el QR)' : 'se desconectó'}${telefono ? ` · número ${telefono}` : ''}.\nPanel → Tenants → ${t.nombre} → WhatsApp.`,
        ).catch((e) => ({ ok: false, motivo: e.message }));
        if (!r.ok) console.warn(`[wa-estado] ${t.slug}: no salió el WhatsApp de aviso (${r.motivo})`);
      }
    }
    console.log(`[wa-estado] ${t.slug}: ${antes.estado || '-'} -> ${b.estado}`);
    res.json({ ok: true, avisado: seCayo });
  } catch (e) {
    console.error('[webhooks] wa-estado:', e.message);
    res.status(500).json({ ok: false, error: 'No se pudo guardar el estado' });
  }
});

router.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

module.exports = router;
module.exports.asignarVendedor = asignarVendedor; // también lo usa routes/publicLeads.js
