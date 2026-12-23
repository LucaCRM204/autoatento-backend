/**
 * Módulos (feature flags) por tenant. Lo que no está en tenants.modulos
 * toma el default de acá. Las funcionalidades específicas de un cliente se
 * agregan como módulo nuevo, no se borran.
 */
const MODULOS = {
  agente_ia: { default: true, nombre: 'Agente IA' },
  whatsapp_bot: { default: true, nombre: 'Bot de WhatsApp' },
  chat_whatsapp: { default: true, nombre: 'Chat de WhatsApp en el CRM' },
  presupuestos: { default: true, nombre: 'Presupuestos' },
  metas: { default: true, nombre: 'Metas' },
  ranking: { default: true, nombre: 'Ranking' },
  analytics: { default: true, nombre: 'Analytics' },
  asignar_tareas: { default: true, nombre: 'Asignar tareas' },
  multi_marca: { default: false, nombre: 'Multi marca' },
  motos: { default: false, nombre: 'Motos' },
  scoring: { default: false, nombre: 'Scoring de ventas' },
  // Atiendex: agenda de turnos + bot recepcionista. crm_ventas = embudo de ventas (leads, metas,
  // equipo...): un tenant solo Atiendex lo tiene apagado y ve únicamente lo suyo.
  agenda: { default: false, nombre: 'Agenda de turnos (Atiendex)' },
  crm_ventas: { default: true, nombre: 'Embudo de ventas del CRM' },
  // Llamador IA: llamadas con IA para recuperar leads fríos (campañas, cumplimiento No Llame, resultado en el CRM)
  llamador: { default: false, nombre: 'Llamadas con IA' },
};

/**
 * Alluma CRM: Atiendex y Llamadas con IA quedan en el código pero ocultos y apagados para las
 * concesionarias. La agenda de turnos solo vale en cuentas de producto "atiendex"; el llamador
 * solo si la plataforma lo habilita (LLAMADOR_HABILITADO=1). Sin eso, quedan apagados aunque
 * el flag guardado diga otra cosa (no se borra nada de la base).
 */
function aplicarOcultos(modulos, { producto } = {}) {
  const out = { ...modulos };
  if (producto !== 'atiendex') out.agenda = false;
  if (process.env.LLAMADOR_HABILITADO !== '1') out.llamador = false;
  return out;
}


/** Devuelve todos los módulos con valor booleano (defaults + lo guardado). */
function normalizarModulos(guardados) {
  const out = {};
  const src = guardados && typeof guardados === 'object' ? guardados : {};
  for (const [k, def] of Object.entries(MODULOS)) {
    out[k] = k in src ? !!src[k] : def.default;
  }
  return out;
}

module.exports = { MODULOS, normalizarModulos, aplicarOcultos };
