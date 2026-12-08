/**
 * Avisos del bot de PymeAtenta para el dueño: lead caliente, pedido de una persona, soporte,
 * reclamos, pedidos de cambio y "ya pagué" sin confirmar.
 *   - Panel: Avisos (base de control) + campana del CRM de PymeAtenta. Siempre, al momento.
 *   - WhatsApp: al número de "WhatsApp para avisos" del panel o, si está vacío, al chat
 *     "Mensajes para mí" del propio número del bot (nunca al número del bot como si fuera un contacto).
 *     Fuera del horario de atención el WhatsApp queda en cola y sale al abrir (lo que necesita una
 *     persona queda para el día siguiente); el panel se entera igual al momento.
 * Los teléfonos de prueba (549110000…) no mandan WhatsApp ni crean avisos reales: se devuelve qué se hubiera mandado.
 */
const avisosSrv = require('../avisos');
const estadoSistema = require('../estadoSistema');
const registry = require('../../tenancy/registry');
const { runWithTenant } = require('../../tenancy/context');
const casa = require('./config');
const { estadoHorario } = require('./horario');

const TIPOS = {
  lead_caliente: { emoji: '🔥', titulo: 'Lead caliente', nivel: 'alerta' },
  humano: { emoji: '🙋', titulo: 'Pide hablar con una persona', nivel: 'alerta' },
  soporte: { emoji: '🛠️', titulo: 'Soporte', nivel: 'alerta' },
  reclamo: { emoji: '⚠️', titulo: 'Reclamo', nivel: 'alerta' },
  cambio: { emoji: '✏️', titulo: 'Pedido de cambio', nivel: 'info' },
  pago: { emoji: '💸', titulo: 'Dice que pagó', nivel: 'info' },
  spam: { emoji: '🚫', titulo: 'Marcado como spam', nivel: 'info' },
};
const CLAVE_COLA = 'casa_avisos';
const MAX_COLA = 50;

const telLegible = (t) => {
  const d = casa.digitos(t);
  return d.startsWith('549') && d.length === 13 ? `+54 9 ${d.slice(3, 5)} ${d.slice(5, 9)}-${d.slice(9)}` : `+${d}`;
};

async function tenantCasa() {
  return registry.getBySlug(casa.casaSlug());
}

/** Manda por el bot (sin cola). destino: teléfono o null = "Mensajes para mí". */
async function enviarWhatsApp(t, destino, texto) {
  const waBot = require('../waBot');
  return runWithTenant(t, () => waBot.llamarBot('post', '/avisar', { telefono: destino || null, texto }, { tenant: t, timeout: 30000 }));
}

/** Destino del WhatsApp de avisos: el número configurado, o null (= chat "Mensajes para mí"). */
function destinoAvisos(t, cfg = casa.leer(t)) {
  const propio = t.config?.wa_estado?.telefono || null;
  if (!cfg.aviso_whatsapp) return null;
  if (propio && casa.clave10(propio) === casa.clave10(cfg.aviso_whatsapp)) return null; // el número del bot: a "Mensajes para mí"
  return cfg.aviso_whatsapp;
}

async function leerCola() {
  return (await estadoSistema.leer(CLAVE_COLA))?.lista || [];
}
async function guardarCola(lista) {
  await estadoSistema.guardar(CLAVE_COLA, { lista: lista.slice(-MAX_COLA) });
}

/**
 * @param {{ tipo: keyof TIPOS, telefono: string, nombre?: string, cuenta?: string, resumen?: string, detalle?: string, prueba?: boolean, sinWhatsApp?: boolean }} a
 * @returns {Promise<{ panel: boolean, whatsapp: 'enviado'|'en_cola'|'no_enviado'|'prueba', destino: string, texto: string }>}
 */
async function avisar(a) {
  const t = await tenantCasa();
  const info = TIPOS[a.tipo] || TIPOS.humano;
  const quien = [a.nombre, a.cuenta ? `cliente ${a.cuenta}` : null].filter(Boolean).join(' · ') || 'Sin nombre';
  const prefijo = a.prueba ? '[Prueba] ' : '';
  const titulo = `${prefijo}${info.emoji} ${info.titulo}: ${quien}`.slice(0, 200);
  const lineas = [`${prefijo}${info.emoji} ${info.titulo}`, `${quien} · ${telLegible(a.telefono)}`];
  if (a.detalle) lineas.push(a.detalle);
  if (a.resumen) lineas.push(`Resumen: ${a.resumen}`);
  lineas.push(`Chat: https://wa.me/${casa.digitos(a.telefono)}`);
  const cfg = t ? casa.leer(t) : null;
  const destino = t ? destinoAvisos(t, cfg) : null;
  const destinoTxt = destino ? `WhatsApp ${telLegible(destino)}` : 'Mensajes para mí';
  const r = { panel: false, whatsapp: 'no_enviado', destino: destinoTxt, texto: lineas.join('\n'), titulo };
  if (!t) return r;

  if (a.prueba) return { ...r, whatsapp: 'prueba' };

  // Panel (Avisos) + campana del CRM de PymeAtenta
  try {
    await avisosSrv.crear({ tenantId: t.id, tipo: `bot_${a.tipo}`, nivel: info.nivel, titulo, detalle: { telefono: casa.digitos(a.telefono), nombre: a.nombre || null, cuenta: a.cuenta || null, resumen: a.resumen || null, detalle: a.detalle || null } });
    r.panel = true;
  } catch (e) { console.error('[casa] aviso al panel:', e.message); }
  await avisosSrv.avisarDuenos(t, { tipo: `bot_${a.tipo}`, titulo: `${info.emoji} ${info.titulo}`, mensaje: lineas.slice(1).join(' · ') }).catch((e) => console.error('[casa] aviso en el CRM:', e.message));
  // Algunos avisos van solo al panel y a Alertas del CRM (spam: no hace falta el WhatsApp)
  if (a.sinWhatsApp) return { ...r, whatsapp: 'no_enviado' };

  // WhatsApp: ya, o en cola hasta que abra
  const h = estadoHorario(cfg.horario, t.config?.timezone || 'America/Argentina/Buenos_Aires');
  if (!h.abierto) {
    const cola = await leerCola();
    cola.push({ texto: r.texto, at: new Date().toISOString() });
    await guardarCola(cola);
    return { ...r, whatsapp: 'en_cola', abre: h.proximo };
  }
  try {
    await enviarWhatsApp(t, destino, r.texto);
    r.whatsapp = 'enviado';
  } catch (e) {
    console.error('[casa] aviso por WhatsApp:', e.message);
    const cola = await leerCola();
    cola.push({ texto: r.texto, at: new Date().toISOString() });
    await guardarCola(cola);
    r.whatsapp = 'en_cola';
  }
  return r;
}

/** Manda los avisos que quedaron en cola (fuera de horario o con el WhatsApp caído). Lo corre un job cada 5 minutos. */
async function enviarCola() {
  const cola = await leerCola();
  if (!cola.length) return { enviados: 0, pendientes: 0 };
  const t = await tenantCasa();
  if (!t) return { enviados: 0, pendientes: cola.length };
  const cfg = casa.leer(t);
  const h = estadoHorario(cfg.horario, t.config?.timezone || 'America/Argentina/Buenos_Aires');
  if (!h.abierto || t.config?.wa_estado?.estado !== 'conectado') return { enviados: 0, pendientes: cola.length };
  const destino = destinoAvisos(t, cfg);
  const fmt = (iso) => new Intl.DateTimeFormat('es-AR', { timeZone: t.config?.timezone || 'America/Argentina/Buenos_Aires', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
  let enviados = 0;
  const quedan = [];
  for (const a of cola) {
    try {
      await enviarWhatsApp(t, destino, `${a.texto}\n(Llegó fuera de horario: ${fmt(a.at)})`);
      enviados++;
    } catch {
      quedan.push(a);
    }
  }
  await guardarCola(quedan);
  return { enviados, pendientes: quedan.length };
}

let timer = null;
function iniciar(ms = 5 * 60 * 1000) {
  if (timer) return;
  const { enTarea } = require('../../tenancy/poolSeguro');
  timer = setInterval(() => enTarea('casa:avisos', () => enviarCola()).catch((e) => console.error('[casa] cola de avisos:', e.message)), ms);
  timer.unref?.();
}

module.exports = { avisar, enviarCola, leerCola, destinoAvisos, iniciar, TIPOS, telLegible };
