/**
 * Simulador del Llamador IA: hablar con el agente sin discar (por texto, o por voz desde el
 * navegador: el panel pasa la voz a texto y lee la respuesta en voz alta).
 *
 * Usa el MISMO prompt que recibe el proveedor (guion + reglas + información del negocio), las
 * mismas funciones (terminar, pasar a una persona, no llamar más) y el mismo control de montos:
 * si la IA dice un monto que no está cargado, se rehace una vez; si insiste, no se manda.
 * Al terminar, analizar() muestra cómo quedaría la llamada en el CRM.
 */
const llm = require('../../agent/llm');
const { currentTenant } = require('../../tenancy/context');
const guion = require('./guion');

const HERRAMIENTAS = [
  { name: 'terminar_llamada', description: 'Terminar la llamada después de despedirte.', input_schema: { type: 'object', properties: { despedida: { type: 'string', description: 'Lo último que decís antes de cortar' } } } },
  { name: 'pasar_a_persona', description: 'Pasar la llamada a una persona del negocio cuando la persona lo pide.', input_schema: { type: 'object', properties: { aviso: { type: 'string', description: 'Lo que decís antes de pasarla' } } } },
  { name: 'no_llamar_mas', description: 'Registrar que la persona pidió que no la llamen más (y despedirte).', input_schema: { type: 'object', properties: { despedida: { type: 'string' } } } },
];
const MAX_TURNOS = 40;

const err = (m, status = 400) => Object.assign(new Error(m), { status });

function limpiarHistorial(h) {
  if (!Array.isArray(h)) return [];
  return h.slice(-MAX_TURNOS).map((m) => ({ rol: m?.rol === 'persona' ? 'persona' : 'agente', texto: String(m?.texto || '').trim().slice(0, 1000) })).filter((m) => m.texto);
}

/** Datos de ejemplo de la persona (los carga quien prueba, o los de un contacto). */
function contactoEjemplo(c = {}) {
  return { nombre: String(c.nombre || 'Juan').slice(0, 60), contexto: { consulta: String(c.consulta || '').slice(0, 200), cuando: String(c.cuando || '').slice(0, 60), con_quien: String(c.con_quien || '').slice(0, 60), notas: String(c.notas || '').slice(0, 300) } };
}

/**
 * Un turno de la charla. historial = [{ rol: 'agente'|'persona', texto }].
 * Sin historial devuelve la apertura (lo que dice al atender).
 */
async function turno({ campania, historial, contacto }) {
  const t = currentTenant();
  const vars = guion.variables(contactoEjemplo(contacto));
  const h = limpiarHistorial(historial);
  if (!h.length) {
    return { texto: guion.completar(vars.nombre ? guion.apertura(guion.negocio(t).nombre) : guion.aperturaSinNombre(guion.negocio(t).nombre), vars), accion: null, alertas: [] };
  }
  if (h[h.length - 1].rol !== 'persona') throw err('Falta lo que dice la persona');
  if (!llm.hasKey()) throw err('La IA no está configurada para esta cuenta', 409);
  const sistema = `${guion.completar(guion.prompt({ tenant: t, campania }), vars)}

Esto es una SIMULACIÓN por texto de la llamada telefónica (la persona escribe lo que diría). Respondé solo lo que dirías en voz alta, sin acotaciones ni emojis. Para cortar, pasar la llamada o registrar "no llamar más", usá las funciones.`;
  // La apertura ya la dijo el agente: va como primer turno del asistente
  const mensajes = [];
  for (const m of h) {
    const role = m.rol === 'persona' ? 'user' : 'assistant';
    if (!mensajes.length && role === 'assistant') mensajes.push({ role: 'user', content: '(atiende el teléfono)' });
    const ult = mensajes[mensajes.length - 1];
    if (ult && ult.role === role) ult.content += `\n${m.texto}`;
    else mensajes.push({ role, content: m.texto });
  }
  const alertas = [];
  let r = null;
  for (let intento = 0; intento < 2; intento++) {
    const extra = intento ? [{ role: 'user', content: `(CORRECCIÓN: mencionaste montos que no están en la información del negocio: ${r.inventados.join(', ')}. Rehacé la respuesta sin esos montos; si preguntan precio y no está cargado, decí que un vendedor se lo confirma.)` }] : [];
    const out = await llm.createMessage({ system: sistema, messages: [...mensajes, ...extra], tools: HERRAMIENTAS, maxTokens: 300, origen: 'llamador' });
    const texto = (out.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
    const uso = (out.content || []).find((b) => b.type === 'tool_use');
    const dicho = [texto, uso?.input?.despedida, uso?.input?.aviso].filter(Boolean).join(' ').trim();
    r = { texto: dicho, accion: uso?.name || null, inventados: guion.revisarMontos(dicho, t, campania).map((m) => `$ ${m.toLocaleString('es-AR')}`) };
    if (!r.inventados.length) break;
  }
  if (r.inventados.length) {
    alertas.push(`La IA mencionó montos que no están cargados (${r.inventados.join(', ')}): no se dijeron.`);
    r.texto = 'Eso te lo confirma un vendedor con los valores actualizados. ¿Querés que te contacte?';
    r.accion = null;
  }
  if (!r.texto) {
    r.texto = { terminar_llamada: 'Bueno, gracias por tu tiempo. ¡Que tengas un buen día!', pasar_a_persona: 'Dale, te paso con una persona del equipo.', no_llamar_mas: 'Disculpá la molestia, no te vamos a llamar más. ¡Buen día!' }[r.accion] || '¿Me repetís, por favor?';
  }
  return { texto: r.texto, accion: r.accion, alertas };
}

/** Cómo quedaría la llamada en el CRM (clasificación, puntaje, resumen). */
async function analizar({ campania, historial }) {
  const h = limpiarHistorial(historial);
  if (h.filter((m) => m.rol === 'persona').length === 0) return { resultado: 'no_atendio', resultado_texto: guion.RESULTADOS.no_atendio, puntaje: null, resumen: null, volver_fecha: null, acepta_whatsapp: false, tarea_para_vendedor: false };
  if (!llm.hasKey()) throw err('La IA no está configurada para esta cuenta', 409);
  const campos = guion.ANALISIS.map((a) => `- ${a.name}${a.choices ? ` (${a.choices.join(' | ')})` : ''}: ${a.description}`).join('\n');
  const out = await llm.createMessage({
    system: `Analizás llamadas de un asistente que llama a leads fríos (objetivo: ${guion.OBJETIVOS[campania.objetivo]?.nombre || campania.objetivo}). Devolvé SOLO un JSON con: resumen (2 frases en español) y estos campos:\n${campos}\nHoy es ${new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10)}.`,
    messages: [{ role: 'user', content: h.map((m) => `${m.rol === 'agente' ? 'Agent' : 'User'}: ${m.texto}`).join('\n') }],
    tools: [], maxTokens: 400, origen: 'llamador',
  });
  const txt = (out.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  let j = {};
  try { j = JSON.parse((txt.match(/\{[\s\S]*\}/) || ['{}'])[0]); } catch { j = {}; }
  const resultado = j.pidio_no_llamar ? 'no_llamar' : guion.CONVERSACION.includes(j.resultado) ? j.resultado : 'volver_a_llamar';
  return {
    resultado, resultado_texto: guion.RESULTADOS[resultado], puntaje: Number.isFinite(Number(j.puntaje)) ? Math.max(0, Math.min(100, Math.round(Number(j.puntaje)))) : null,
    resumen: j.resumen ? String(j.resumen).slice(0, 600) : null, volver_fecha: j.volver_fecha || null, acepta_whatsapp: j.acepta_whatsapp === true,
    tarea_para_vendedor: ['interesado', 'agendo', 'volver_a_llamar'].includes(resultado),
  };
}

module.exports = { turno, analizar, contactoEjemplo, HERRAMIENTAS };
