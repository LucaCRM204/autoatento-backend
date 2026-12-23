/**
 * Leads vendidos de una concesionaria: nada automático los cambia ni los reasigna (bot, agente IA, reparto).
 * Los siguen manejando las personas. En los demás rubros "ganado" no cierra la relación (ej. turnos), así que no aplica.
 */
const { crmTenant } = require('../tenancy/settings');

const VENDIDO = 'vendido';
const esVendido = (lead) => lead?.estado === VENDIDO && crmTenant().rubro === 'concesionaria';

/** Lo que hay que sumar al UPDATE de leads cuando cambia de etapa: guarda (o limpia) la fecha y quién vendió. */
function alCambiarEtapa(antes, despues) {
  if (antes === despues) return [];
  if (despues === VENDIDO) return ['vendido_at = NOW()', 'vendido_por = (SELECT u.name FROM users u WHERE u.id = leads.assigned_to)'];
  return antes === VENDIDO ? ['vendido_at = NULL', 'vendido_por = NULL'] : [];
}

module.exports = { VENDIDO, esVendido, alCambiarEtapa };
