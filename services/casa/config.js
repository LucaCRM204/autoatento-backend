/**
 * Bot de WhatsApp de Sando Call ("la casa"): un solo número que atiende la página, Google Ads,
 * avisos de cobro y soporte. Vive en el tenant interno de Sando Call (COBRANZAS_WA_SLUG,
 * default "pymeatenta") y usa el mismo servicio pymeatenta-bot que los clientes.
 *
 * Su configuración va en tenants.config.casa_bot (se edita en Panel → Bot de WhatsApp):
 *   aviso_whatsapp   número al que llegan los avisos para el dueño (vacío = chat "Mensajes para mí")
 *   reanudar_horas   el bot vuelve solo a un chat pausado después de N horas sin respuesta humana (0 = nunca)
 *   entrenamiento    { servicios, atiendex, precios, pagos, proceso, faq, soporte, tono, extra } (todo editable)
 *   origenes         { google_ads: [frases], pagina: [frases] } para saber de dónde vino un prospecto
 * El horario de atención es el bot_horario del tenant (el mismo que usa el bot de cualquier cliente).
 */
const { currentTenant } = require('../../tenancy/context');

const casaSlug = () => process.env.COBRANZAS_WA_SLUG || 'pymeatenta';
const esCasa = (t = currentTenant()) => !!t && t.slug === casaSlug();
const digitos = (s) => String(s || '').replace(/\D/g, '');
const clave10 = (s) => digitos(s).slice(-10);

/** Teléfonos de prueba (los mismos que acepta /simular del bot): no generan avisos reales. */
const PREFIJO_PRUEBA = process.env.BOT_SIMULACION_PREFIJO || '549110000';
const esPrueba = (tel) => digitos(tel).startsWith(PREFIJO_PRUEBA);

const HORARIO_DEFAULT = { dias: [1, 2, 3, 4, 5], desde: '09:00', hasta: '18:00' };

const SECCIONES = {
  servicios: 'Servicios (qué hacemos y plazos)',
  atiendex: 'Atiendex (recepcionista de turnos 24/7)',
  precios: 'Precios desde',
  pagos: 'Formas de pago, abono y conversaciones incluidas',
  proceso: 'Cómo trabajamos',
  faq: 'Preguntas frecuentes',
  soporte: 'Soporte para clientes (cómo usar el CRM, reconectar el QR, etc.)',
  tono: 'Tono',
  extra: 'Otros datos',
};

// Sale de pymeatenta.vercel.app (servicios, precios, FAQ, formas de pago). Se edita en el panel.
const ENTRENAMIENTO_DEFAULT = {
  servicios: `- Bot de WhatsApp con IA: atiende las 24 horas con la información del negocio, responde precios y dudas, toma los datos, califica y pasa el cliente a una persona cuando está listo. Funcionando en 7 días (express en 72 h con +40% sobre el setup).
- CRM a medida: todos los leads de Meta, la web y WhatsApp en un lugar; se reparten solos entre los vendedores, con recordatorios de seguimiento y un tablero. 15 días (express en 7 días, +40%).
- Página web que vende: pensada para convertir, con botón de WhatsApp, formulario conectado al CRM, píxel de Meta y dominio propio. 5 días (express en 48 h, +40%).
- Automatizaciones: de planillas al CRM, reportes que llegan solos, avisos, integraciones entre sistemas. 3 a 7 días (express en 48 h, +40%).
- Reactivación de clientes: campaña por WhatsApp a la base de clientes del negocio con una oferta nueva; las respuestas entran al CRM. 5 días.
- Software a medida: sistemas de gestión, portales para clientes, apps internas. Se cotiza.
- Pack Máquina de ventas: página + bot con IA + CRM conectados. 15 a 20 días (7 días con express, +40%).
- El CRM con agente de IA ya viene preparado por rubro: concesionarias, inmobiliarias, consultorios, comercios y estudios.
- Trabajamos con PyMEs de todo el país, todo por videollamada y WhatsApp.`,
  atiendex: `- Atiendex es "tu recepcionista 24/7": para negocios que trabajan con turnos (barberías, peluquerías, consultorios, odontología, kinesiología, estética, uñas, spa, veterinarias, talleres, canchas, clases).
- El bot atiende el WhatsApp del negocio las 24 horas: ofrece 2 o 3 horarios concretos libres, reserva, reprograma y cancela, maneja la lista de espera y, si el negocio quiere, cobra una seña con su propio Mercado Pago.
- Manda recordatorios 24 horas antes (el cliente responde 1 para confirmar, 2 para cambiar o 3 para cancelar) y, opcional, 2 horas antes. Menos ausencias.
- Agenda por profesional (día y semana), servicios con duración y precio, feriados de Argentina, vacaciones, y métricas: turnos, ausencias, ocupación e ingresos.
- Si el dueño contesta desde el teléfono, el bot se corre de ese chat. Si el cliente pide hablar con una persona, avisa al dueño.
- En salud el bot no pide ni guarda datos clínicos.
- Se arma en unos 15 minutos con el asistente de alta (rubro, servicios, equipo, conectar WhatsApp con un QR y probar). Planes: Solo (1 profesional), Equipo (hasta 5) y Centro (hasta 15).`,
  precios: `Precios "desde", con factura (el valor final depende de lo que necesite el negocio y se pasa cerrado por escrito antes de arrancar):
- Bot de WhatsApp con IA: desde $290.000 de setup + $120.000 por mes (incluye hasta 300 conversaciones por mes).
- CRM a medida: desde $390.000 + $160.000 por mes.
- Página web: desde $250.000 + $25.000 por mes.
- Automatizaciones: desde $150.000.
- Reactivación de clientes: desde $190.000 por campaña.
- Software a medida: desde $1.200.000, a cotizar.
- Pack Máquina de ventas (página + bot + CRM): desde $790.000 + $220.000 por mes (hasta 600 conversaciones del bot por mes).
- Entrega express: la mitad del tiempo o menos, con un recargo del 40% sobre el setup (cupos limitados por mes).
- Oferta vigente hasta el 31/12/2026: 25% off en el setup pagándolo completo al arrancar (no aplica al abono ni al recargo express).`,
  pagos: `- Setup: 50% al arrancar y 50% al entregar. Con tarjeta de crédito (en cuotas) o débito, Mercado Pago, Rapipago, Pago Fácil o transferencia.
- Abono mensual: se debita solo cada mes de la tarjeta con Mercado Pago, o se paga por transferencia. Siempre con factura.
- El abono incluye hosting, soporte, mantenimiento, mejoras chicas y las conversaciones del plan: 300 por mes en el Bot y 600 en el Pack. Si el bot atiende más, no se corta: se suma un bloque de 200 conversaciones por $20.000 en el próximo cobro.
- El dominio se paga aparte, al costo.
- Si el abono se atrasa, se suma un recargo del 5%.
- Los precios se ajustan cada tres meses por IPC.
- Sin permanencia mínima: se puede dar de baja cuando quiera y le exportamos los datos en Excel. El setup no se devuelve.`,
  proceso: `- Día 1: diagnóstico gratis. Videollamada de 20 minutos para ver cómo le llegan los clientes, dónde se pierden y qué conviene resolver primero. Sin compromiso.
- Días 2 a 15: lo armamos. Con el 50% arrancamos, lo configuramos con su información, lo prueba con su equipo y lo ajustamos.
- Después: lo cuidamos. El abono incluye hosting, soporte y mejoras.
- Corremos CRMs y bots en producción para concesionarias Volkswagen, Fiat y Peugeot y para una empresa de medicina prepaga.`,
  faq: `- ¿El bot parece un robot? No: habla como una persona del equipo, con la información del negocio, y cuando hace falta pasa el cliente a una persona con todo el contexto.
- ¿Lo pueden tener antes? Sí, con la entrega express (la mitad del tiempo, +40% sobre el setup). El plazo corre desde que nos mandan toda la información.
- ¿Hay permanencia mínima? No.
- ¿Trabajan fuera de Buenos Aires? Sí, con todo el país.
- Ya tengo un sistema o una web, ¿se puede conectar? En la mayoría de los casos sí; lo vemos en el diagnóstico.
- ¿Me pueden bloquear el número? En el diagnóstico le explicamos qué conviene en su caso y qué costos de Meta aplican.`,
  soporte: `- El CRM se abre desde el link de la cuenta (el mismo de siempre). Si alguien no puede entrar, una persona del equipo le pasa un link para entrar.
- Si el bot dejó de responder: en el teléfono del negocio, WhatsApp → Dispositivos vinculados tiene que figurar el dispositivo conectado. Si no está, hay que volver a escanear el QR: se lo pasa una persona del equipo.
- Para que el bot vuelva a atender un chat que tomó una persona: en la ficha del lead, "Volver a activar bot".
- Para cambiar precios, horarios o lo que responde el bot: en el CRM, Configuración → Entrenamiento del bot.
- Pagos y facturas: en el CRM, Mi cuenta → Facturación (ahí está el link de pago, el débito automático y las facturas).`,
  tono: 'Cálido, directo y concreto, como una persona del equipo de Sando Call. Español rioplatense, de vos.',
  extra: '',
};

const ORIGENES_DEFAULT = {
  // Textos que trae el mensaje cuando el prospecto viene de un anuncio de Google (los de un recurso
  // de mensaje o de un link con texto propio). La página no distingue a quien llegó por Google Ads.
  google_ads: ['google'],
  // Mensajes que arman los botones y el formulario del sitio público (SITIO_URL; también los del sitio anterior)
  pagina: ['quiero info de sando call', 'quiero info de pymeatenta', 'diagnóstico gratis', 'diagnostico gratis', 'quiero consultar por', 'quiero ver una demo del crm',
    'me interesa el pack', 'atiendex', 'quiero cotizar un software a medida', 'quiero aprovechar el', 'quiero más información', 'mandame esta cuenta'],
};

function leer(t = currentTenant()) {
  const c = (t?.config?.casa_bot && typeof t.config.casa_bot === 'object') ? t.config.casa_bot : {};
  const ent = { ...ENTRENAMIENTO_DEFAULT };
  for (const k of Object.keys(SECCIONES)) if (typeof c.entrenamiento?.[k] === 'string') ent[k] = c.entrenamiento[k];
  const origenes = { ...ORIGENES_DEFAULT };
  for (const k of Object.keys(ORIGENES_DEFAULT)) if (Array.isArray(c.origenes?.[k])) origenes[k] = c.origenes[k];
  return {
    aviso_whatsapp: digitos(c.aviso_whatsapp) || null,
    reanudar_horas: Number.isFinite(Number(c.reanudar_horas)) ? Number(c.reanudar_horas) : 12,
    entrenamiento: ent,
    origenes,
    horario: t?.config?.bot_horario || null,
  };
}

const fail = (m) => Object.assign(new Error(m), { status: 400 });

/** Valida lo que manda el panel y devuelve { casa_bot, bot_horario? } listo para actualizarTenant. */
function validar(b = {}, actual = {}) {
  const out = { ...(actual || {}) };
  if (b.aviso_whatsapp !== undefined) {
    const d = digitos(b.aviso_whatsapp);
    if (d && (d.length < 10 || d.length > 15)) throw fail('El WhatsApp para avisos va con código de país y área (ej. 5491155555555)');
    out.aviso_whatsapp = d || null;
  }
  if (b.reanudar_horas !== undefined) {
    const h = Number(b.reanudar_horas);
    if (!Number.isFinite(h) || h < 0 || h > 720) throw fail('Las horas para que el bot vuelva solo van de 0 (nunca) a 720');
    out.reanudar_horas = h;
  }
  if (b.entrenamiento !== undefined) {
    if (!b.entrenamiento || typeof b.entrenamiento !== 'object') throw fail('entrenamiento tiene que ser un objeto');
    out.entrenamiento = { ...(out.entrenamiento || {}) };
    for (const [k, v] of Object.entries(b.entrenamiento)) {
      if (!SECCIONES[k]) throw fail(`Sección de entrenamiento desconocida: ${k}`);
      if (typeof v !== 'string' || v.length > 6000) throw fail(`${SECCIONES[k]}: texto de hasta 6000 caracteres`);
      out.entrenamiento[k] = v;
    }
  }
  if (b.origenes !== undefined) {
    out.origenes = { ...(out.origenes || {}) };
    for (const k of Object.keys(ORIGENES_DEFAULT)) {
      if (b.origenes?.[k] === undefined) continue;
      const lista = (Array.isArray(b.origenes[k]) ? b.origenes[k] : String(b.origenes[k]).split('\n'))
        .map((x) => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 40);
      if (lista.some((x) => x.length > 120)) throw fail('Cada frase de origen va de hasta 120 caracteres');
      out.origenes[k] = lista;
    }
  }
  return out;
}

module.exports = {
  casaSlug, esCasa, leer, validar, digitos, clave10, esPrueba, PREFIJO_PRUEBA,
  SECCIONES, ENTRENAMIENTO_DEFAULT, ORIGENES_DEFAULT, HORARIO_DEFAULT,
};
