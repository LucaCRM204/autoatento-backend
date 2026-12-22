/**
 * Lo que pasa después de cada respuesta del bot de Sando Call (POST /webhooks/casa-turno).
 * El bot manda lo que entendió la IA; acá se hace todo lo que toca la base y se devuelven los
 * mensajes extra que el bot tiene que mandar.
 *
 *   ventas:  crea o actualiza el lead en el CRM de Sando Call (origen Google Ads / página /
 *            directo, resumen, rubro, temperatura) y avisa si está caliente; demo en vivo.
 *   cliente: soporte, reclamos y pedidos de cambio (tarea en el CRM + aviso).
 *   los dos: pedir una persona (pausa el chat + aviso).
 * Todo prospecto que escribe queda como lead (aunque solo diga "Hola"). Spam lo confirma
 * services/casa/spam.js (no alcanza con que lo diga la IA): si lo es, el lead pasa a "Dato inválido",
 * se pausa el chat y queda el aviso en Alertas; si no, el bot da la bienvenida o reencauza.
 * Nunca da datos de una cuenta a un teléfono que no está registrado en ella: las cuentas
 * salen de contacto.identificar(), no de lo que diga la IA.
 */
const pool = require('../../db');
const acceso = require('../acceso');
const origen = require('../origen');
const waBot = require('../waBot');
const registry = require('../../tenancy/registry');
const { runWithTenant, currentTenant } = require('../../tenancy/context');
const { crmTenant } = require('../../tenancy/settings');
const casa = require('./config');
const contacto = require('./contacto');
const avisos = require('./avisos');
const spamSrv = require('./spam');

const ACCIONES = ['ninguna', 'soporte', 'cambio', 'reclamo', 'humano', 'llamada'];
const TEMPERATURAS = ['caliente', 'tibio', 'frio'];
const txt = (v, max = 200) => (v === null || v === undefined ? '' : String(v).trim().slice(0, max));

// ---------- estado del chat (wa_conversations.data) ----------
async function datosChat(telefono) {
  const c = await waBot.conversacion(telefono);
  let d = c?.data;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch { d = null; } }
  return { conv: c, data: d && typeof d === 'object' ? d : {} };
}
/** Mezcla `parcial` sobre lo guardado (relee antes: pausar() también escribe ahí). */
async function guardarDatosChat(telefono, parcial) {
  const { data } = await datosChat(telefono);
  await waBot.asegurarConversacion(telefono);
  await pool.execute('UPDATE wa_conversations SET data = ? WHERE phone = ?', [JSON.stringify({ ...data, ...parcial }), casa.digitos(telefono)]);
}

// ---------- origen del prospecto ----------
async function primerMensaje(telefono) {
  const [[m]] = await pool.execute("SELECT message FROM wa_messages WHERE phone = ? AND direction = 'in' AND message IS NOT NULL ORDER BY id LIMIT 1", [casa.digitos(telefono)]);
  return m?.message || '';
}

/**
 * 'meta_ads' | 'google_ads' | 'pagina' | 'directo' según el anuncio de Meta, el "(ref: canal)" que
 * agrega la página al mensaje (ya sacado del texto por el bot, llega en `ref`) o el primer mensaje.
 */
async function detectarOrigen(telefono, cfg, ref = null) {
  const k = casa.clave10(telefono);
  const [[pend]] = await pool.execute('SELECT clave FROM lead_origen_pendiente WHERE clave = ? LIMIT 1', [k]).catch(() => [[null]]);
  if (pend) return { origen: 'meta_ads', texto: '' };
  const texto = await primerMensaje(telefono);
  if (ref) return { origen: ref === 'google-ads' ? 'google_ads' : 'pagina', texto };
  const t = texto.toLowerCase();
  if ((cfg.origenes.google_ads || []).some((f) => f && t.includes(f))) return { origen: 'google_ads', texto };
  if ((cfg.origenes.pagina || []).some((f) => f && t.includes(f))) return { origen: 'pagina', texto };
  return { origen: 'directo', texto };
}
const ORIGEN_TXT = { meta_ads: 'Anuncio de Meta', google_ads: 'Google Ads', pagina: 'Página (pymeatenta.vercel.app)', directo: 'WhatsApp directo' };
// Canal de marketing cuando la página no mandó "(ref: ...)"
const CANAL_DE_ORIGEN = { meta_ads: 'meta-ads', google_ads: 'google-ads', directo: 'whatsapp-directo' };
const origenTxt = (o, canalRef) => {
  const base = ORIGEN_TXT[o] || null;
  const c = origen.etiquetaCanalRef(canalRef);
  return base && c && !base.startsWith(c) ? `${base} · canal ${c}` : base || c;
};

/**
 * La página agrega "(ref: canal)" al mensaje de WhatsApp; el bot lo saca del texto y lo manda aparte.
 * Se guarda en el chat (lo usa el lead que se cree después) y, si el lead ya existe sin canal, se le pone.
 */
async function registrarRef(telefono, ref) {
  const c = origen.normalizarCanal(ref);
  if (!c) return null;
  const { data } = await datosChat(telefono);
  if (!data.ref_canal) await guardarDatosChat(telefono, { ref_canal: c });
  const lead = await waBot.leadDe(telefono);
  if (lead && await origen.ponerCanalRef(lead.id, c)) {
    const [[nuevo]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [lead.id]);
    if (nuevo) acceso.emitLead('lead:updated', nuevo);
  }
  return c;
}

/** La fuente "Google Ads" en el CRM de Sando Call (se agrega una vez). */
async function asegurarFuenteGoogle() {
  const t = currentTenant();
  const crm = crmTenant(t);
  if ((crm.fuentes || []).some((f) => f.key === 'google_ads')) return 'google_ads';
  try {
    await require('../../tenancy/provision').actualizarTenant(t.id, { config: { crm: { fuentes: [...crm.fuentes, { key: 'google_ads', label: 'Google Ads', icono: '🔎', color: 'amarillo' }] } } });
    registry.invalidate();
    return 'google_ads';
  } catch (e) {
    console.error('[casa] no se pudo agregar la fuente Google Ads:', e.message);
    return 'web';
  }
}

async function fuenteDe(o) {
  if (o === 'google_ads') return asegurarFuenteGoogle();
  const keys = (crmTenant().fuentes || []).map((f) => f.key);
  const elegir = (k, def) => (keys.includes(k) ? k : def);
  if (o === 'meta_ads') return elegir('facebook', 'whatsapp');
  if (o === 'pagina') return elegir('web', 'whatsapp');
  return elegir('whatsapp', keys[0] || 'whatsapp');
}

// ---------- leads ----------
async function dueno() {
  const uid = await require('../roles').responsable(pool, { conAlcance: ['todos'] });
  const u = uid ? { id: uid } : undefined;
  return u?.id || null;
}

const MARCA_RESUMEN = '[Resumen del bot]';
/** Reemplaza el bloque del bot en las notas (lo que escribió una persona queda). */
function notasConResumen(actuales, bloque) {
  const manual = String(actuales || '').split(MARCA_RESUMEN)[0].trim();
  return `${manual ? `${manual}\n\n` : ''}${MARCA_RESUMEN}\n${bloque}`.slice(0, 4000);
}

function bloqueResumen(d, origenTxt) {
  const l = [];
  if (origenTxt) l.push(`Origen: ${origenTxt}`);
  for (const [k, label] of [['negocio', 'Negocio'], ['rubro', 'Rubro'], ['tamano', 'Tamaño'], ['usa_hoy', 'Usa hoy'], ['urgencia', 'Urgencia'], ['necesidad', 'Necesita']]) {
    if (txt(d[k])) l.push(`${label}: ${txt(d[k], 300)}`);
  }
  if (txt(d.resumen)) l.push(`Charla: ${txt(d.resumen, 1000)}`);
  return l.join('\n');
}

/** Crea o actualiza el lead del prospecto. Devuelve { lead, creado }. */
async function leadVentas(telefono, d, { nombreWa, prueba, cfg, data }) {
  const tel = casa.digitos(telefono);
  const existente = await waBot.leadDe(tel);
  const nombre = txt(d.nombre, 100) || txt(nombreWa, 100);
  const temperatura = TEMPERATURAS.includes(d.temperatura) ? d.temperatura : null;
  const campos = {};
  if (txt(d.negocio)) campos.empresa = txt(d.negocio, 120);
  if (txt(d.rubro)) campos.rubro_cliente = txt(d.rubro, 120);

  if (!existente) {
    const ref = origen.normalizarCanal(data.ref_canal);
    const o = data.origen ? { origen: data.origen } : await detectarOrigen(tel, cfg, ref);
    const fuente = await fuenteDe(o.origen);
    const canalRef = ref || CANAL_DE_ORIGEN[o.origen] || null;
    const nombreLead = `${prueba ? '[Prueba] ' : ''}${nombre || `WhatsApp ${tel.slice(-10)}`}`.slice(0, 120);
    const [r] = await pool.execute(
      `INSERT INTO leads (nombre, telefono, modelo, estado, etiqueta, fuente, canal_ref, notas, campos, assigned_to, created_at, assigned_at, es_prueba)
       VALUES (?, ?, ?, 'nuevo', ?, ?, ?, ?, ?, ?, NOW(), NOW(), ?)`,
      [nombreLead, tel, txt(d.necesidad, 120) || 'Consultar', temperatura, fuente, canalRef, notasConResumen('', bloqueResumen(d, origenTxt(o.origen, canalRef))),
        Object.keys(campos).length ? JSON.stringify(campos) : null, await dueno(), prueba ? 1 : 0]);
    const [[lead]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [r.insertId]);
    // "De dónde vino" en la ficha
    if (o.origen === 'meta_ads') await origen.aplicarPendiente(lead.id, tel).catch(() => {});
    else if (o.origen === 'google_ads') await origen.guardar(lead.id, { canal: 'google_ads', utm_source: 'google', utm_medium: 'cpc', titulo: 'Google Ads', texto: txt(o.texto, 4000) || null }).catch(() => {});
    else if (o.origen === 'pagina') await origen.guardar(lead.id, { canal: 'web', landing_url: `${require('../../marca').sitioUrl()}/`, texto: txt(o.texto, 4000) || null }).catch(() => {});
    await pool.execute('UPDATE wa_messages SET lead_id = ? WHERE phone = ? AND lead_id IS NULL', [lead.id, tel]);
    data.origen = o.origen;
    acceso.emitLead('lead:created', lead);
    return { lead, creado: true };
  }

  const [[actual]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [existente.id]);
  const cambios = {};
  if (nombre && (/^(\[Prueba\] )?WhatsApp \d+$/.test(actual.nombre) || !actual.nombre)) cambios.nombre = `${prueba ? '[Prueba] ' : ''}${nombre}`.slice(0, 120);
  if (txt(d.necesidad) && (!actual.modelo || actual.modelo === 'Consultar')) cambios.modelo = txt(d.necesidad, 120);
  if (temperatura && temperatura !== actual.etiqueta) cambios.etiqueta = temperatura;
  let camposAct = actual.campos;
  if (typeof camposAct === 'string') { try { camposAct = JSON.parse(camposAct); } catch { camposAct = {}; } }
  const nuevosCampos = { ...(camposAct || {}) };
  for (const [k, v] of Object.entries(campos)) if (!nuevosCampos[k]) nuevosCampos[k] = v;
  if (JSON.stringify(nuevosCampos) !== JSON.stringify(camposAct || {})) cambios.campos = JSON.stringify(nuevosCampos);
  const bloque = bloqueResumen(d, origenTxt(data.origen, actual.canal_ref));
  if (bloque && (txt(d.resumen) || Object.keys(campos).length)) {
    const notas = notasConResumen(actual.notas, bloque);
    if (notas !== actual.notas) cambios.notas = notas;
  }
  if (Object.keys(cambios).length) {
    const cols = Object.keys(cambios);
    await pool.execute(`UPDATE leads SET ${cols.map((c) => `\`${c}\` = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => cambios[c]), actual.id]);
    if (cambios.etiqueta) {
      await pool.execute('INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [actual.id, 'update', 'etiqueta', actual.etiqueta ?? null, cambios.etiqueta, null, 'Bot de WhatsApp']).catch(() => {});
    }
    const [[nuevo]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [actual.id]);
    acceso.emitLead('lead:updated', nuevo, { antes: actual });
    return { lead: nuevo, creado: false };
  }
  return { lead: actual, creado: false };
}

/** Lead del contacto de un cliente (para colgarle las tareas de soporte y ver el chat en la ficha). */
async function leadCliente(telefono, cuentas, { nombreWa, prueba }) {
  const tel = casa.digitos(telefono);
  const ya = await waBot.leadDe(tel);
  if (ya) return ya;
  const cuenta = cuentas.map((c) => c.nombre).join(' / ');
  const keys = (crmTenant().etapas || []).map((e) => e.key);
  const [r] = await pool.execute(
    `INSERT INTO leads (nombre, telefono, modelo, estado, fuente, notas, campos, assigned_to, created_at, assigned_at, es_prueba)
     VALUES (?, ?, 'Cliente', ?, ?, ?, ?, ?, NOW(), NOW(), ?)`,
    [`${prueba ? '[Prueba] ' : ''}${txt(nombreWa, 60) || 'Cliente'} · ${cuenta}`.slice(0, 120), tel, keys.includes('vendido') ? 'vendido' : 'nuevo',
      await fuenteDe('directo'), `Contacto del cliente ${cuenta} (tenant ${cuentas.map((c) => c.slug).join(', ')}). Lo creó el bot de WhatsApp.`,
      JSON.stringify({ empresa: cuenta.slice(0, 120) }), await dueno(), prueba ? 1 : 0]);
  const [[lead]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [r.insertId]);
  await pool.execute('UPDATE wa_messages SET lead_id = ? WHERE phone = ? AND lead_id IS NULL', [lead.id, tel]);
  acceso.emitLead('lead:created', lead);
  return lead;
}

/** Tarea para el dueño. Si ya hay una abierta del mismo tipo de las últimas 12 h, la completa con lo nuevo. */
async function tarea(leadId, tipo, descripcion, agregado = descripcion) {
  const asignado = await dueno();
  if (!asignado) return { id: null, nueva: false };
  const [[abierta]] = await pool.execute(
    'SELECT id, descripcion FROM tareas_asignadas WHERE lead_id = ? AND tipo = ? AND completada = 0 AND created_at > NOW() - INTERVAL 12 HOUR ORDER BY id DESC LIMIT 1', [leadId, tipo]);
  if (abierta) {
    if (!abierta.descripcion.includes(agregado)) {
      await pool.execute('UPDATE tareas_asignadas SET descripcion = ? WHERE id = ?', [`${abierta.descripcion}\n+ ${agregado}`.slice(0, 4000), abierta.id]);
    }
    return { id: abierta.id, nueva: false };
  }
  // Vence el próximo día hábil a las 12 (hora de Argentina, como se cargan las tareas)
  const ahora = new Date(Date.now() - 3 * 3600 * 1000);
  const f = new Date(ahora);
  f.setUTCDate(f.getUTCDate() + 1);
  while ([0, 6].includes(f.getUTCDay())) f.setUTCDate(f.getUTCDate() + 1);
  const limite = `${f.toISOString().slice(0, 10)} 12:00:00`;
  const [r] = await pool.execute(
    `INSERT INTO tareas_asignadas (lead_id, asignado_a, created_by, tipo, prioridad, fecha_limite, descripcion) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [leadId, asignado, asignado, tipo, tipo === 'reclamo' ? 'alta' : 'media', limite, descripcion.slice(0, 4000)]);
  return { id: r.insertId, nueva: true };
}

// ---------- el turno ----------
/**
 * @param {{ telefono, modo, datos, nombre_wa?, ultimo? }} b
 * @returns {Promise<{ mensajes: string[], pausado: boolean, lead_id: number|null, avisos: object[], acciones: string[] }>}
 */
async function procesar(b) {
  const tel = casa.digitos(b.telefono);
  if (tel.length < 8) throw Object.assign(new Error('Falta el teléfono'), { status: 400 });
  const t = currentTenant();
  const cfg = casa.leer(t);
  const d = b.datos && typeof b.datos === 'object' ? b.datos : {};
  const accion = ACCIONES.includes(d.accion) ? d.accion : 'ninguna';
  const prueba = casa.esPrueba(tel);
  const out = { mensajes: [], pausado: false, lead_id: null, avisos: [], acciones: [] };
  const { data } = await datosChat(tel);
  const quien = await contacto.identificar(tel, { pool, cfg, telefonoBot: t.config?.wa_estado?.telefono });
  if (quien.modo === 'admin') return out;
  const modo = quien.modo; // lo decide el CRM, no lo que diga el bot
  const nombreWa = txt(b.nombre_wa, 100) || null;
  const avisar = async (tipo, extra = {}) => {
    const a = await avisos.avisar({ tipo, telefono: tel, nombre: txt(d.nombre, 100) || nombreWa, prueba, resumen: txt(d.resumen, 600) || null, ...extra });
    out.avisos.push({ tipo, whatsapp: a.whatsapp, destino: a.destino, panel: a.panel });
  };
  const pausar = async (motivo) => {
    await waBot.pausar(tel, motivo);
    out.pausado = true;
    out.acciones.push(`pausa:${motivo}`);
  };

  // La IA dijo spam: se confirma con reglas fijas (un "Hola" o un audio nunca es spam)
  let spam = null;
  if (d.spam && modo === 'ventas' && !d.demo) {
    const [rows] = await pool.execute("SELECT message FROM wa_messages WHERE phone = ? AND direction = 'in' ORDER BY id DESC LIMIT 10", [tel]);
    spam = spamSrv.evaluar({ ultimo: txt(b.ultimo, 2000), textos: rows.map((r) => r.message).filter(Boolean), fueraDeTemaPrevios: Number(data.fuera_de_tema) || 0 });
    data.fuera_de_tema = spam.fuera_de_tema;
    out.spam = spam.spam;
    out.respuesta_spam = spam.respuesta;
  }

  // Demo en vivo (solo prospectos)
  if (modo === 'ventas' && ['iniciar', 'terminar'].includes(d.demo)) {
    const rubro = txt(d.demo_rubro, 30).toLowerCase().replace(/[^a-z_]/g, '') || 'servicios';
    await waBot.asegurarConversacion(tel);
    await pool.execute('UPDATE wa_conversations SET step = ? WHERE phone = ?', [d.demo === 'iniciar' ? `demo:${rubro}`.slice(0, 30) : 'inicio', tel]);
    out.acciones.push(`demo:${d.demo}`);
  }

  if (modo === 'ventas') {
    // Ningún número nuevo se pierde: el lead se crea desde el primer mensaje (con la charla completa)
    const { lead, creado } = await leadVentas(tel, spam?.spam ? {} : d, { nombreWa, prueba, cfg, data });
    out.lead_id = lead.id;
    out.acciones.push(creado ? 'lead:creado' : 'lead:actualizado');
    if (spam?.spam) {
      await marcarInvalido(lead, `Spam: ${spam.motivo}`);
      out.acciones.push('lead:dato_invalido');
      await pausar('spam');
      await avisar('spam', { nombre: lead.nombre.replace(/^\[Prueba\] /, ''), sinWhatsApp: true, detalle: [
        `Motivo: ${spam.motivo}.`, `Último mensaje: "${txt(b.ultimo, 300)}"`,
        'El lead quedó en "Dato inválido" y el bot pausado en ese chat. Si no era spam, pasalo a Nuevo y reactivá el bot.',
      ].join('\n') });
      await guardarDatosChat(tel, { modo, fuera_de_tema: data.fuera_de_tema, ...(data.origen ? { origen: data.origen } : {}) });
      return out;
    }
    {
      const caliente = d.temperatura === 'caliente' || accion === 'llamada';
      if (caliente && data.aviso_caliente !== lead.id) {
        data.aviso_caliente = lead.id;
        await avisar('lead_caliente', { nombre: lead.nombre.replace(/^\[Prueba\] /, ''), detalle: [txt(d.negocio) && `Negocio: ${txt(d.negocio)}`, txt(d.rubro) && `Rubro: ${txt(d.rubro)}`, txt(d.necesidad) && `Necesita: ${txt(d.necesidad)}`, accion === 'llamada' ? 'Pide una llamada o quiere arrancar.' : null, `Origen: ${ORIGEN_TXT[data.origen] || '-'}`].filter(Boolean).join('\n') });
      }
    }
  }

  if (modo === 'cliente') {
    const cuentas = quien.cuentas;
    const cuentaTxt = cuentas.map((c) => c.nombre).join(' / ');
    if (['soporte', 'cambio', 'reclamo'].includes(accion)) {
      const lead = await leadCliente(tel, cuentas, { nombreWa, prueba });
      out.lead_id = lead.id;
      const detalle = txt(d.detalle, 1500) || txt(d.resumen, 1500) || txt(b.ultimo, 1500) || 'Sin detalle';
      if (prueba) {
        // Lead de prueba: no se crea la tarea ni se avisa (queda registrado qué se habría hecho)
        out.acciones.push(`tarea:${accion}:omitida_prueba`);
        out.avisos.push({ tipo: accion, whatsapp: 'prueba', destino: null, panel: false });
      } else {
        const tr = await tarea(lead.id, accion, `${avisos.TIPOS[accion].titulo} de ${cuentaTxt}: ${detalle}`, detalle);
        out.acciones.push(`tarea:${accion}${tr.nueva ? '' : ':actualizada'}`);
        if (tr.nueva) await avisar(accion, { cuenta: cuentaTxt, detalle });
      }
    }
  }

  if (accion === 'humano') {
    await pausar('derivado');
    const cuentaTxt = modo === 'cliente' ? quien.cuentas.map((c) => c.nombre).join(' / ') : null;
    await avisar('humano', { cuenta: cuentaTxt, detalle: [txt(d.detalle, 600) || null, `El bot quedó pausado en ese chat${cfg.reanudar_horas ? ` (vuelve solo en ${cfg.reanudar_horas} h si nadie contesta)` : ''}. Se reactiva desde Panel → Bot de WhatsApp.`].filter(Boolean).join('\n') });
  }

  await guardarDatosChat(tel, { modo, ...(data.origen ? { origen: data.origen } : {}), ...(data.aviso_caliente ? { aviso_caliente: data.aviso_caliente } : {}), ...(data.fuera_de_tema !== undefined ? { fuera_de_tema: data.fuera_de_tema } : {}) });
  return out;
}

/** Pasa el lead a "Dato inválido" (si la etapa existe y el lead no avanzó), con historial. */
async function marcarInvalido(lead, motivo) {
  const etapas = (crmTenant().etapas || []).map((e) => e.key);
  const destino = etapas.includes('numero_invalido') ? 'numero_invalido' : null;
  if (!destino || lead.estado === destino || !['nuevo', null, ''].includes(lead.estado ?? null)) return false;
  await pool.execute('UPDATE leads SET estado = ? WHERE id = ?', [destino, lead.id]);
  await pool.execute('INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [lead.id, 'update', 'estado', lead.estado ?? null, destino, null, `Bot de WhatsApp (${motivo})`.slice(0, 100)]).catch(() => {});
  const [[nuevo]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [lead.id]);
  acceso.emitLead('lead:updated', nuevo, { antes: lead });
  return true;
}

module.exports = { procesar, detectarOrigen, registrarRef, notasConResumen, leadVentas, ACCIONES };
