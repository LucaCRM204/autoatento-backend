/**
 * Atiendex: el bot pasa la charla a una persona (lo pidió el cliente, no sabe la respuesta o
 * hay que resolver algo fuera de las reglas). No se crean leads (no hay embudo de ventas):
 * el bot se calla en esa charla y el dueño recibe un aviso en "Mensajes para mí" de su WhatsApp.
 * La charla queda marcada en Mensajes ("necesita una persona") hasta que alguien reactive el bot.
 */
const waBot = require('../waBot');
const { esTelefonoPrueba } = require('../prueba');
const clientes = require('./clientes');

const MOTIVOS = {
  pidio_persona: 'pidió hablar con una persona', no_sabe: 'preguntó algo que el bot no sabe', cancelacion_fuera_de_plazo: 'quiere cancelar fuera de plazo',
  cambio_fuera_de_plazo: 'quiere cambiar el turno fuera de plazo', listo_para_comprar: 'quiere reservar', cupo: 'se terminaron las conversaciones del mes',
  error_ia: 'el bot no pudo responder', ia_no_disponible: 'el bot no pudo responder', crm_sin_respuesta: 'el sistema no respondió',
};

async function derivar({ telefono, nombre = null, motivo = 'otro', ultimo_mensaje = null }) {
  await waBot.pausar(telefono, 'derivado');
  const c = await clientes.porTelefono(telefono).catch(() => null);
  const quien = c?.nombre || nombre || 'Un cliente';
  const tel = String(telefono).replace(/\D/g, '');
  const texto = [
    `🙋 ${quien} (+${tel}) necesita una persona: ${MOTIVOS[motivo] || motivo}.`,
    ultimo_mensaje ? `Último mensaje: "${String(ultimo_mensaje).slice(0, 300)}"` : null,
    'El bot dejó de responder en esa charla. Contestale desde el WhatsApp o desde Mensajes en la app (ahí podés volver a prender el bot).',
  ].filter(Boolean).join('\n');
  let avisado = false;
  if (!esTelefonoPrueba(tel)) {
    try { await waBot.llamarBot('post', '/avisar', { texto }, { timeout: 15000 }); avisado = true; } catch { avisado = false; }
  }
  return { pausado: true, avisado };
}

module.exports = { derivar, MOTIVOS };
