/**
 * Perfiles de migración de los CRMs que pasan a Alluma CRM (scripts/migrar-crm.js).
 * Solo datos de estructura (roles, estados, marcas, entradas de leads); ninguna clave.
 *
 *   rolesOrigen   users.role del CRM viejo -> id de rol en la plataforma (services/roles.js IDS;
 *                 100+ = rol propio que crea el migrador, ver rolesPropios)
 *   scoring       el CRM usa scoring: las etapas rechazado_supervisor / rechazado_scoring quedan
 *                 (protegidas); si no, pasan a 'perdido' como hizo la migración 010
 *   marca         marca forzada (Peugeot: sus webhooks guardaban 'fiat' por un bug) o default si viene vacía
 *   tablas        tablas del CRM viejo que se llaman distinto: { nombreAca: { de, columnas: { aca: alla }, valores } }
 *   recibeLeads   el CRM tiene users.recibe_leads: 0 -> users.pausado_reparto = 1
 *   entradas      webhooks del CRM viejo que pasan a entradas_leads (mismo identificador que la ruta vieja;
 *                 se crean desactivadas y con una clave al azar que nadie conoce: en el pase se genera
 *                 la clave en Configuración > Entradas de leads y se activa)
 *   config        config sugerida del tenant (sin secretos)
 */
const ROLES_BASE = { owner: 1, 'dueño': 1, director: 2, admin: 2, gerente: 3, supervisor: 4, vendedor: 5, scoring: 6, cobranza: 7 };

const JEFE_SCORING = {
  id: 100, nombre: 'Jefe de scoring', color: '#BE185D', alcance: 'todos', recibe_leads: 0, depende_de: 2,
  permisos: {
    leads: ['ver'], seguimiento: ['ver'], scoring: ['ver', 'crear', 'editar', 'eliminar', 'reasignar', 'aprobar'],
    scoring_pagos: ['ver', 'editar'], reportes: ['ver'],
  },
};

// Desde el 2026-12-23: solo autos chinos, Fiat y Peugeot (Volkswagen va a ALRA y motos a su propio CRM)
const MARCAS_GOLDPLAN = ['fiat', 'peugeot'];

const PERFILES = {
  fiat: {
    nombre: 'Auto del Sol Fiat', slug: 'fiat',
    rolesOrigen: ROLES_BASE, rolesPropios: [], scoring: false, recibeLeads: false,
    marca: { default: 'fiat' },
    entradas: [],
    config: { marcas: ['fiat'], marca_default: 'fiat', rubro: 'concesionaria', timezone: 'America/Argentina/Buenos_Aires',
      sheet_fuentes: { 'sheet-emanuel': 'Emanuel', 'sheet-fastlead': 'fast_lead' } },
    modulos: { crm_ventas: true, whatsapp_bot: true, chat_whatsapp: true, presupuestos: true, metas: true, ranking: true, asignar_tareas: true },
  },
  peugeot: {
    nombre: 'Auto del Sol Peugeot', slug: 'peugeot',
    rolesOrigen: ROLES_BASE, rolesPropios: [], scoring: false, recibeLeads: false,
    marca: { forzada: 'peugeot' },
    entradas: [],
    config: { marcas: ['peugeot'], marca_default: 'peugeot', rubro: 'concesionaria', timezone: 'America/Argentina/Buenos_Aires',
      sheet_fuentes: { 'sheet-emanuel': 'Emanuel', 'sheet-fastlead': 'fast_lead' } },
    modulos: { crm_ventas: true, whatsapp_bot: true, chat_whatsapp: true, presupuestos: true, metas: true, ranking: true, asignar_tareas: true },
  },
  pergamino: {
    nombre: 'Pergamino', slug: 'pergamino',
    rolesOrigen: { ...ROLES_BASE, jefe_scoring: 100 }, rolesPropios: [JEFE_SCORING], scoring: true, recibeLeads: true,
    marca: { default: 'vw' },
    entradas: [
      // Bot IA: assigned_to / supervisor_id / equipo, fuente del envío (antes /api/webhooks/zapier con x-zapier-key)
      { slug: 'zapier', nombre: 'Bot IA (Zapier)', fuente: 'Community', destino_tipo: 'reparto', permite_asignado: 1 },
      { slug: 'bot-lead-update', nombre: 'Bot: actualizar lead', fuente: 'Community', destino_tipo: 'reparto', permite_asignado: 1 },
    ],
    config: { marcas: ['vw'], marca_default: 'vw', rubro: 'concesionaria', timezone: 'America/Argentina/Buenos_Aires' },
    modulos: { crm_ventas: true, whatsapp_bot: true, chat_whatsapp: true, presupuestos: true, metas: true, ranking: true, asignar_tareas: true, scoring: true },
  },
  goldplan: {
    nombre: 'GoldPlan', slug: 'goldplan',
    rolesOrigen: { ...ROLES_BASE, jefe_scoring: 100 }, rolesPropios: [JEFE_SCORING], scoring: true, recibeLeads: true,
    marca: { default: 'vw' }, deducirMarca: 'vw', // sus envíos guardaban "vw" si no venía la marca
    // Las rutas de back/routes/webhooks.js de GoldPlan, una por una (crms/goldplan.md §7.2)
    entradas: [
      { slug: 'lacomer', nombre: 'Bot / ruleta (lacomer)', fuente: 'lacomer', destino_tipo: 'reparto', permite_asignado: 1 },
      { slug: 'ruleta-digital', nombre: 'Ruleta digital', fuente: 'ruleta_digital', destino_tipo: 'usuario', destino_usuario_id: 266 },
      { slug: 'sheets-ares', nombre: 'Sheets Ares – Robaina', fuente: 'sheets-ares', destino_tipo: 'lista', destino_lista: [226, 260, 256, 258, 225, 257, 259, 89, 90].map((id) => ({ user_id: id, peso: 1 })) },
      { slug: 'sheets-favier', nombre: 'Sheets Favier', fuente: 'sheets-favier', destino_tipo: 'lista', destino_lista: [170, 172, 223].map((id) => ({ user_id: id, peso: 1 })), respaldo_usuario_id: 116 },
      { slug: 'sheets-brian', nombre: 'Sheets Brian', fuente: 'sheets-brian', destino_tipo: 'equipo', destino_usuario_id: 221 },
      { slug: 'sheets-sebastian', nombre: 'Sheets Sebastian', fuente: 'sheets-sebastian', destino_tipo: 'equipo', destino_usuario_id: 173 },
      { slug: 'sheets-luciano', nombre: 'Sheets Luciano', fuente: 'sheets-luciano', destino_tipo: 'equipo', destino_usuario_id: 160 },
      { slug: 'sheets-brian-dp', nombre: 'Sheets Brian DP', fuente: 'sheets-brian-dp', destino_tipo: 'equipo', destino_usuario_id: 221 },
      { slug: 'sheets-sebastian-dp', nombre: 'Sheets Sebastian DP', fuente: 'sheets-sebastian-dp', destino_tipo: 'equipo', destino_usuario_id: 173 },
      { slug: 'sheets-luciano-dp', nombre: 'Sheets Luciano DP', fuente: 'sheets-luciano-dp', destino_tipo: 'equipo', destino_usuario_id: 160 },
      { slug: 'emanuel-ares', nombre: 'Emanuel Ares', fuente: 'Emanuel', marca: 'vw', destino_tipo: 'usuario', destino_usuario_id: 299 },
      { slug: 'emanuel-neder', nombre: 'Emanuel Neder', fuente: 'Emanuel', marca: 'vw', destino_tipo: 'usuario', destino_usuario_id: 300 },
      { slug: 'fastleads-nigro', nombre: 'Fast Leads Nigro', fuente: 'Fast Leads', marca: 'vw', destino_tipo: 'equipo', destino_usuario_id: 368 },
      { slug: 'fastleads-sebastian', nombre: 'Fast Leads Sebastian', fuente: 'Fast Leads', marca: 'fiat', destino_tipo: 'usuario', destino_usuario_id: 302 },
      { slug: 'fastlead-ipperi', nombre: 'Fastlead Ipperi', fuente: 'Fast Leads', marca: 'fiat', destino_tipo: 'usuario', destino_usuario_id: 303 },
      { slug: 'planes-oficiales-brian', nombre: 'Planes Oficiales', fuente: 'Planes Oficiales', marca: 'fiat', destino_tipo: 'lista', destino_lista: [{ user_id: 312, peso: 800 }, { user_id: 335, peso: 300 }, { user_id: 349, peso: 250 }] },
      { slug: 'pagina-goldplan', nombre: 'Página GoldPlan', fuente: 'Pagina GoldPlan', forma_pago: 'Plan de ahorro', destino_tipo: 'lista', destino_lista: [170, 172, 223].map((id) => ({ user_id: id, peso: 1 })), respaldo_usuario_id: 116, publica: true },
      { slug: 'sheets-herrera', nombre: 'Sheets Herrera', fuente: 'Emanuel', marca: 'fiat', destino_tipo: 'equipo', destino_usuario_id: 370 },
      { slug: 'sheets-ponce', nombre: 'Sheets Ponce', fuente: 'Emanuel', marca: 'fiat', destino_tipo: 'usuario', destino_usuario_id: 377 },
      { slug: 'sheets-caseres', nombre: 'Sheets Caseres', fuente: 'Emanuel', marca: 'fiat', destino_tipo: 'equipo', destino_usuario_id: 357 },
      { slug: 'sheets-emanuel-general', nombre: 'Sheets Emanuel general', fuente: 'Emanuel', marca: 'fiat', destino_tipo: 'lista', destino_lista: [{ user_id: 357, peso: 1 }, { user_id: 419, peso: 1 }] },
      { slug: 'goldplan-pool-mastropasqua', nombre: 'Pool Mastropasqua', fuente: 'Mastropasqua', marca: 'fiat', destino_tipo: 'lista', destino_lista: [{ user_id: 357, peso: 9 }, { user_id: 116, peso: 5 }, { user_id: 368, peso: 5 }] },
      { slug: 'goldplan-pool-osvaldo', nombre: 'Pool Osvaldo', fuente: 'Osvaldo', marca: 'fiat', destino_tipo: 'lista', destino_lista: [{ user_id: 357, peso: 9 }, { user_id: 116, peso: 5 }, { user_id: 368, peso: 5 }] },
      { slug: 'goldplan-pool-fastleads', nombre: 'Pool Fast Leads', fuente: 'Fast Leads', marca: 'fiat', destino_tipo: 'lista', destino_lista: [{ user_id: 357, peso: 9 }, { user_id: 116, peso: 5 }, { user_id: 368, peso: 5 }] },
      { slug: 'goldplan-pool-emanuel', nombre: 'Pool Emanuel (Jose Luis)', fuente: 'Emanuel', marca: 'fiat', destino_tipo: 'equipo', destino_usuario_id: 597, respaldo_usuario_id: 597 },
      { slug: 'sheets-fernando-caseres', nombre: 'Sheets Fernando Caseres', fuente: 'Fernando', marca: 'fiat', destino_tipo: 'equipo', destino_usuario_id: 357 },
      { slug: 'bot-caseres-favier', nombre: 'Bot Caseres / Favier', fuente: 'Alessio', marca: 'vw', destino_tipo: 'reparto', permite_asignado: 1 },
      { slug: 'sheets-emanuel-santiago', nombre: 'Sheets Emanuel Santiago', fuente: 'Emanuel', marca: 'fiat', destino_tipo: 'equipo', destino_usuario_id: 424 },
      { slug: 'sheets-gle-santiago', nombre: 'Sheets GLE Santiago', fuente: 'GLE Leads', marca: 'fiat', destino_tipo: 'equipo', destino_usuario_id: 424 },
      { slug: 'sheets-fastleads-santiago', nombre: 'Sheets Fast Leads Santiago', fuente: 'Fast Leads', marca: 'fiat', destino_tipo: 'equipo', destino_usuario_id: 424 },
      { slug: 'sheets-linkmedia-santiago', nombre: 'Sheets Link Media Santiago', fuente: 'Link Media', marca: 'fiat', destino_tipo: 'equipo', destino_usuario_id: 424 },
      { slug: 'sheets-fastleads-general', nombre: 'Sheets Fast Leads general', fuente: 'Fast Leads', marca: 'fiat', destino_tipo: 'lista', destino_lista: [{ user_id: 357, peso: 1 }, { user_id: 419, peso: 1 }] },
      { slug: 'bot-lead-update', nombre: 'Bot: actualizar lead', fuente: 'Alessio', destino_tipo: 'reparto', permite_asignado: 1 },
      { slug: 'zap-trench', nombre: 'Zapier Trench', fuente: 'Alessio Formularios', marca: 'vw', destino_tipo: 'equipo', destino_usuario_id: 507 },
      { slug: 'sheets-fastleads-ricci', nombre: 'Sheets Fast Leads Ricci', fuente: 'Fast Leads', destino_tipo: 'equipo', destino_usuario_id: 576, respaldo_usuario_id: 576, dedupe_dias: 30 },
    ],
    config: {
      marcas: MARCAS_GOLDPLAN, marca_default: 'fiat', rubro: 'concesionaria', timezone: 'America/Argentina/Buenos_Aires',
      marcas_categorias: { chinos: ['chery', 'baic', 'arcfox', 'jac', 'haval', 'gwm', 'great wall', 'byd', 'jetour', 'dfsk', 'changan', 'geely', 'dongfeng'] },
      dist_excluidos: [13, 198, 380, 136],
    },
    modulos: { crm_ventas: true, whatsapp_bot: true, chat_whatsapp: true, presupuestos: true, metas: true, ranking: true, asignar_tareas: true, scoring: true, multi_marca: true },
  },
  motos: {
    nombre: 'Motos', slug: 'motos', soloDestino: true, // CRM nuevo: no hay uno viejo de donde leer
    rolesOrigen: { ...ROLES_BASE, jefe_scoring: 100 }, rolesPropios: [JEFE_SCORING], scoring: true, recibeLeads: true,
    marca: { default: 'motos' },
    entradas: [],
    config: { marcas: ['motos'], marca_default: 'motos', rubro: 'concesionaria', timezone: 'America/Argentina/Buenos_Aires' },
    modulos: { crm_ventas: true, whatsapp_bot: true, chat_whatsapp: true, presupuestos: true, metas: true, ranking: true, asignar_tareas: true, scoring: true },
  },
  alra: {
    nombre: 'ALRA', slug: 'alra',
    rolesOrigen: { ...ROLES_BASE, jefe_scoring: 100 }, rolesPropios: [JEFE_SCORING], scoring: true, recibeLeads: true,
    marca: { default: 'vw' }, deducirMarca: 'vw', marcaPrimero: 'vw', // sus leads no tienen marca: la dice el modelo
    // ALRA guarda lo mismo en tablas con otro nombre. `tareas` no pasa: son avisos que arma solo su sistema
    tablas: {
      notas_internas: { de: 'lead_notas_internas', columnas: { timestamp: 'created_at' } },
      call_logs: { de: 'llamadas', columnas: { telefono: 'lead_telefono' },
        valores: { resultado: { no_contesta: 'no_atiende', agenda_visita: 'interesado', otro: 'contactado' } } },
      tareas_asignadas: { de: null },
    },
    entradas: [],
    config: { marcas: ['vw'], marca_default: 'vw', rubro: 'concesionaria', timezone: 'America/Argentina/Buenos_Aires' },
    modulos: { crm_ventas: true, whatsapp_bot: true, chat_whatsapp: true, presupuestos: true, metas: true, ranking: true, asignar_tareas: true, scoring: true },
  },
};

/** Tablas que no se copian: las de la plataforma y los backups/temporales del CRM viejo. */
const NO_COPIAR = [/^schema_migrations$/, /^roles$/, /^migracion_010_rechazados$/, /^_/, /^bk\d*_/, /backup/i, /bkp/i, /_old$/, /^scoring_ventas$/];

module.exports = { PERFILES, NO_COPIAR, ROLES_BASE };
