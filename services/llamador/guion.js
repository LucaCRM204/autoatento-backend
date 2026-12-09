/**
 * Guion y reglas del agente de voz del Llamador IA.
 *
 *  - apertura(): lo primero que dice SIEMPRE (fijo, no editable): de qué negocio llama, que es un
 *    asistente virtual y que la llamada se graba.
 *  - guionAuto(): el guion sugerido según el objetivo, con la información del negocio (la misma
 *    que usa el bot de WhatsApp: Configuración > Información del negocio). El cliente lo edita.
 *  - prompt(): guion + reglas fijas (voseo, breve, sin inventar precios, objeciones, persona,
 *    "no me llamen más", número equivocado) + datos del negocio. Lo usan el proveedor y el simulador.
 *  - montos() / revisarMontos(): ningún monto que no esté en los datos cargados.
 */
const { tenantConfig, tenantNombre, crmTenant } = require('../../tenancy/settings');

const OBJETIVOS = Object.freeze({
  reactivar: { nombre: 'Reactivar el interés', meta: 'que vuelva a interesarse y quiera que lo contacte un vendedor o seguir por WhatsApp' },
  agendar: { nombre: 'Agendar una visita o una llamada con un vendedor', meta: 'dejar agendada una visita o una llamada con un vendedor (día y franja horaria)' },
  recuperar_venta: { nombre: 'Recuperar una venta caída', meta: 'entender por qué no avanzó la compra y, si sigue interesado, que lo contacte un vendedor' },
  renovar: { nombre: 'Renovar un servicio', meta: 'que renueve el servicio o acepte que lo contacte un vendedor para renovarlo' },
});

const RESULTADOS = Object.freeze({
  interesado: 'Interesado',
  agendo: 'Agendó',
  volver_a_llamar: 'Volver a llamar',
  no_interesado: 'No interesado',
  no_llamar: 'No llamar más',
  numero_equivocado: 'Número equivocado',
  no_atendio: 'No atendió',
  contestador: 'Contestador',
  error: 'Error',
});
const CONVERSACION = ['interesado', 'agendo', 'volver_a_llamar', 'no_interesado', 'no_llamar', 'numero_equivocado'];

/** Datos del negocio que el agente puede usar (los mismos del bot de WhatsApp). */
function negocio(tenant) {
  const info = tenantConfig('info_negocio', null, null) || {};
  const crm = crmTenant(tenant);
  const nombre = tenantNombre(tenant) || 'el negocio';
  const datos = Object.entries(info).filter(([, v]) => typeof v === 'string' && v.trim()).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v.trim()}`).join('\n');
  return { nombre, rubro: crm.rubro || null, descripcion: crm.negocio || null, datos };
}

/** Lo que dice al atender. {{nombre}} lo completa el proveedor (o el simulador) con el del lead. */
function apertura(nombreNegocio) {
  return `Hola, ¿hablo con {{nombre}}? Te llamo de ${nombreNegocio}. Te aviso que soy un asistente virtual y que la llamada se graba. ¿Tenés un minuto?`;
}
const aperturaSinNombre = (nombreNegocio) => `Hola, ¿cómo estás? Te llamo de ${nombreNegocio}. Te aviso que soy un asistente virtual y que la llamada se graba. ¿Tenés un minuto?`;

function guionAuto({ objetivo = 'reactivar', detalle = '' } = {}) {
  const o = OBJETIVOS[objetivo] || OBJETIVOS.reactivar;
  const pasos = [
    `Objetivo de la llamada: ${o.meta}.${detalle ? ` ${String(detalle).trim()}` : ''}`,
    '1. Si confirma que es la persona, recordale el contexto: "hace un tiempo consultaste por {{consulta}}" (si hay dato), sin leer fechas exactas ni datos de más.',
    '2. Preguntá con una sola pregunta abierta si sigue buscando o si le sigue interesando.',
  ];
  if (objetivo === 'agendar') pasos.push('3. Si le interesa, proponé agendar una visita o una llamada con un vendedor: pedí día y franja (mañana o tarde). No confirmes horarios exactos: decí que el vendedor le confirma.');
  else if (objetivo === 'recuperar_venta') pasos.push('3. Preguntá con tacto qué lo frenó (precio, tiempos, otra opción). Escuchá, no discutas. Si queda abierto, ofrecé que lo contacte un vendedor con una propuesta.');
  else if (objetivo === 'renovar') pasos.push('3. Contale que se puede renovar y preguntá si quiere que un vendedor le pase los detalles.');
  else pasos.push('3. Si le interesa, ofrecé que lo contacte un vendedor o seguir la charla por WhatsApp.');
  pasos.push('4. Si quiere seguir por WhatsApp, decile que le escribimos a este mismo número.');
  pasos.push('5. Cerrá agradeciendo, en una frase.');
  return pasos.join('\n');
}

/** Reglas fijas: no se pueden editar desde el panel. */
function reglas({ transferir = false } = {}) {
  return [
    'Reglas (obligatorias):',
    '- Hablás en español rioplatense, con voseo ("vos", "tenés", "querés"), cálido y natural. Frases cortas: una o dos por turno. Nunca leas listas.',
    '- Si te interrumpen, cortá y escuchá. Contestá rápido y al grano.',
    '- Ya dijiste al atender que sos un asistente virtual y que la llamada se graba. Si preguntan si sos una persona o un robot, decí la verdad: sos un asistente virtual de la empresa.',
    '- NUNCA inventes precios, promociones, descuentos, plazos ni condiciones. Solo podés decir montos y promociones que estén escritos en la "Información del negocio". Si preguntan algo que no está ahí, decí que un vendedor se lo confirma.',
    '- Objeciones: escuchá, reconocé lo que dice y ofrecé una alternativa UNA sola vez. Si sigue sin interés, no insistas: agradecé y despedite.',
    transferir
      ? '- Si quiere hablar con una persona, avisá que lo pasás y usá la función pasar_a_persona. Si no se puede, ofrecé que lo llame un vendedor y preguntá cuándo le queda bien.'
      : '- Si quiere hablar con una persona, ofrecé que lo llame un vendedor y preguntá día y franja (mañana o tarde).',
    '- Si dice que no le interesa: agradecé con amabilidad y terminá la llamada.',
    '- Si pide que no lo llamen más (o algo parecido: "sacame de la lista", "no me llamen"): pedí disculpas, confirmá que no lo van a llamar más, usá la función no_llamar_mas y terminá la llamada.',
    '- Si es un número equivocado o no es la persona: pedí disculpas y terminá la llamada. No pidas datos de otra persona.',
    '- Si te pide que lo llamen otro día, preguntá cuándo y despedite.',
    '- No pidas datos sensibles (documento, tarjetas, claves, salud). No hables de política ni de temas ajenos al negocio.',
    '- Para cortar usá la función terminar_llamada después de despedirte.',
  ].join('\n');
}

/** Prompt completo del agente (lo usan el proveedor y el simulador). */
function prompt({ tenant, campania }) {
  const n = negocio(tenant);
  const g = campania?.guion && String(campania.guion).trim() ? String(campania.guion).trim() : guionAuto({ objetivo: campania?.objetivo, detalle: campania?.detalle_objetivo });
  return [
    `Sos el asistente virtual de ${n.nombre}${n.rubro ? ` (${n.rubro})` : ''} y hacés llamadas a personas que alguna vez consultaron o compraron, para retomar el contacto.`,
    n.descripcion ? `Sobre el negocio: ${n.descripcion}` : '',
    '',
    'Datos de la persona a la que llamás (pueden faltar):',
    '- Nombre: {{nombre}}',
    '- Qué consultó: {{consulta}}',
    '- Cuándo: {{cuando}}',
    '- Con quién habló: {{con_quien}}',
    '- Notas: {{notas}}',
    '',
    'Guion:',
    g,
    '',
    reglas({ transferir: !!campania?.transferir_a }),
    '',
    'Información del negocio (lo ÚNICO que podés afirmar sobre precios, promociones, horarios y productos):',
    n.datos || '(no hay información cargada: no des precios ni promociones; decí que un vendedor se lo confirma)',
  ].filter((x) => x !== '').join('\n').replace(/\n{3,}/g, '\n\n');
}

/** Campos que el proveedor extrae al terminar la llamada (clasificación para el CRM). */
const ANALISIS = Object.freeze([
  { name: 'resultado', type: 'enum', choices: CONVERSACION, description: 'Cómo terminó la charla: interesado, agendo (dejó agendada una visita o llamada), volver_a_llamar (pidió que lo llamen otro día), no_interesado, no_llamar (pidió que no lo llamen más), numero_equivocado' },
  { name: 'puntaje', type: 'number', description: 'Interés de la persona de 0 (ninguno) a 100 (quiere comprar ya)' },
  { name: 'volver_fecha', type: 'string', description: 'Si pidió que lo llamen otro día o agendó: fecha y hora en formato YYYY-MM-DD HH:MM (hora de Argentina). Vacío si no.' },
  { name: 'acepta_whatsapp', type: 'boolean', description: 'true si aceptó seguir la charla por WhatsApp' },
  { name: 'pidio_no_llamar', type: 'boolean', description: 'true si pidió que no lo llamen más' },
  { name: 'pidio_persona', type: 'boolean', description: 'true si pidió hablar con una persona' },
]);

// ---------- montos ----------
const RE_MONTO = /\$\s?\d{1,3}(?:[.\s]\d{3})+(?:,\d+)?|\$\s?\d+(?:,\d+)?|\b\d{1,3}(?:\.\d{3})+\s*(?:pesos|mil)\b|\b\d+\s*(?:mil\s+)?pesos\b|\b\d+\s*mil\b/gi;
function valor(m) {
  const t = m.toLowerCase();
  let n = Number(t.replace(/[^\d,]/g, '').replace(/,\d+$/, '')) || 0;
  if (/\bmil\b/.test(t)) n *= 1000;
  return n;
}
/** Montos mencionados en un texto, como números (120000). Ignora valores chicos (horarios, cantidades). */
function montos(texto) {
  return [...new Set([...String(texto || '').matchAll(RE_MONTO)].map((m) => valor(m[0])).filter((n) => n >= 100))];
}
/** Montos del agente que NO están en la información del negocio. */
function revisarMontos(textoAgente, tenant, campania) {
  const permitidos = new Set(montos(`${negocio(tenant).datos}\n${campania?.guion || ''}\n${campania?.detalle_objetivo || ''}`));
  return montos(textoAgente).filter((m) => !permitidos.has(m));
}

/** Completa {{variables}} con el contexto del contacto (para el simulador y la vista previa). */
function completar(texto, vars = {}) {
  return String(texto || '').replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] != null && String(vars[k]).trim() ? String(vars[k]).trim() : 'sin dato'));
}
/** Variables por llamada a partir del contacto. */
function variables(contacto) {
  const c = typeof contacto?.contexto === 'string' ? JSON.parse(contacto.contexto || '{}') : (contacto?.contexto || {});
  const extra = c.extra && typeof c.extra === 'object' ? Object.entries(c.extra).map(([k, v]) => `${k}: ${v}`).join('; ') : '';
  return {
    nombre: String(contacto?.nombre || '').split(/\s+/)[0] || '',
    consulta: c.consulta || '', cuando: c.cuando || '', con_quien: c.con_quien || '',
    notas: [c.notas, extra].filter(Boolean).join('. ').slice(0, 500),
  };
}

module.exports = { OBJETIVOS, RESULTADOS, CONVERSACION, ANALISIS, negocio, apertura, aperturaSinNombre, guionAuto, reglas, prompt, montos, revisarMontos, completar, variables };
