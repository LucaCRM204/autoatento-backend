/**
 * ============================================
 * PLANTILLAS DE RUBRO
 * ============================================
 * Lo que antes estaba hardcodeado para concesionarias (etapas del embudo,
 * campos del lead, etiquetas, fuentes, textos, plantillas de WhatsApp y los
 * prompts del bot y del agente IA) sale de acá.
 *
 * Cada tenant tiene un rubro (tenants.config.rubro, default "concesionaria")
 * y puede pisar cualquier sección desde Configuración (tenants.config.crm).
 * La config efectiva = plantilla del rubro + lo que el tenant cambió
 * (sección por sección: si el tenant guardó "etapas", se usan las suyas).
 *
 * Claves de etapa con significado para el sistema (están en todos los rubros
 * y no se pueden borrar; sí cambiarles el nombre y el color):
 *   nuevo    -> donde entra todo lead
 *   vendido  -> venta / cierre ganado (reportes, ranking, metas)
 *   perdido  -> cierre perdido
 * Opcionales con lógica propia: numero_invalido, rellamado (destino de las reasignaciones masivas) y
 * no_contesta_1..3 (el agente IA programa rellamados).
 *
 * Colores: nombres de una paleta fija (ver COLORES), el front los traduce a
 * clases de Tailwind.
 */

const COLORES = ['gris', 'azul', 'celeste', 'turquesa', 'verde', 'lima', 'amarillo', 'ambar', 'naranja', 'rojo', 'rosa', 'violeta', 'indigo', 'marron', 'negro'];

const TIPOS_ETAPA = ['abierta', 'ganada', 'perdida', 'invalida'];
/** Etapas que el tenant no puede guardar a mano: son del scoring y solo existen con el módulo prendido. */
const ETAPAS_RETIRADAS = ['rechazado_supervisor', 'rechazado_scoring'];
/**
 * Etapas protegidas del scoring (módulo "scoring"): las pone solo el flujo de scoring cuando una
 * venta se rechaza. Cuentan como cerradas (perdida). Nadie las elige a mano y para sacar un lead
 * de ahí hace falta el permiso scoring.reasignar.
 */
const ETAPAS_PROTEGIDAS = [
  { key: 'rechazado_supervisor', label: 'Rechazado por supervisor', color: 'rojo', tipo: 'perdida', protegida: true },
  { key: 'rechazado_scoring', label: 'Rechazado por scoring', color: 'rosa', tipo: 'perdida', protegida: true },
];
const ETAPAS_SISTEMA = { nuevo: 'abierta', vendido: 'ganada', perdido: 'perdida' };
const TIPOS_CAMPO = ['texto', 'texto_largo', 'numero', 'moneda', 'fecha', 'select', 'si_no', 'telefono', 'email'];
/** Columnas existentes de leads que un campo puede usar (el resto va a leads.campos JSON). */
const COLUMNAS_LEAD = ['modelo', 'formaPago', 'infoUsado', 'entrega', 'marca'];

const ETIQUETAS_BASE = [
  { key: 'caliente', label: 'Caliente', color: 'rojo', icono: '🔥' },
  { key: 'tibio', label: 'Tibio', color: 'ambar', icono: '🌤️' },
  { key: 'frio', label: 'Frío', color: 'celeste', icono: '❄️' },
];

const FUENTES_BASE = [
  { key: 'whatsapp', label: 'WhatsApp', icono: '💬', color: 'verde' },
  { key: 'web', label: 'Sitio web', icono: '🌐', color: 'azul' },
  { key: 'formulario', label: 'Formulario', icono: '📝', color: 'violeta' },
  { key: 'instagram', label: 'Instagram', icono: '📸', color: 'rosa' },
  { key: 'facebook', label: 'Facebook', icono: '👍', color: 'indigo' },
  { key: 'referido', label: 'Referido', icono: '🤝', color: 'turquesa' },
  { key: 'creado_por', label: 'Carga manual', icono: '✍️', color: 'gris' },
  { key: 'otro', label: 'Otro', icono: '❓', color: 'gris' },
];

const REGLAS_BOT = `Reglas generales:
- Respondé en español rioplatense, en mensajes cortos (2 a 4 líneas), cálidos y concretos.
- Nunca inventes precios, stock, disponibilidad ni promociones: si no tenés el dato, decí que un asesor lo confirma.
- Pedí los datos de a uno, sin interrogatorios. Cuando tengas nombre e interés, avisá que un asesor lo contacta y cargá el lead.
- Si la persona pide hablar con alguien, derivá sin insistir.
- No digas que sos humano si te lo preguntan.`;

const RUBROS = {
  // ─────────────────────────────────────────────────────────────
  concesionaria: {
    nombre: 'Concesionaria',
    descripcion: 'Venta de autos y motos 0km y usados, planes de ahorro y financiación',
    negocio: 'una concesionaria',
    vocabulario: { lead: 'Lead', leads: 'Leads', item: 'Modelo', item_plural: 'Modelos', venta: 'Venta', ventas: 'Ventas', cliente: 'Cliente' },
    roles: { owner: 'Dueño', director: 'Admin', gerente: 'Gerente', supervisor: 'Supervisor', vendedor: 'Vendedor' },
    etapas: [
      { key: 'nuevo', label: 'Nuevo', color: 'azul', tipo: 'abierta' },
      { key: 'contactado', label: 'Contactado', color: 'amarillo', tipo: 'abierta' },
      { key: 'interesado', label: 'Interesado', color: 'naranja', tipo: 'abierta' },
      { key: 'negociacion', label: 'Negociación', color: 'violeta', tipo: 'abierta' },
      { key: 'vendido', label: 'Vendido', color: 'verde', tipo: 'ganada' },
      { key: 'perdido', label: 'Perdido', color: 'rojo', tipo: 'perdida' },
      { key: 'numero_invalido', label: 'Número inválido', color: 'gris', tipo: 'invalida' },
      { key: 'no_contesta_1', label: 'No contesta 1', color: 'ambar', tipo: 'abierta' },
      { key: 'no_contesta_2', label: 'No contesta 2', color: 'naranja', tipo: 'abierta' },
      { key: 'no_contesta_3', label: 'No contesta 3', color: 'rojo', tipo: 'abierta' },
      { key: 'rellamado', label: 'Rellamado', color: 'naranja', tipo: 'abierta' },
    ],
    campos: [
      { key: 'modelo', label: 'Modelo', tipo: 'texto', columna: 'modelo', requerido: true, en_lista: true, placeholder: 'Ej: Cronos Drive 1.3' },
      { key: 'formaPago', label: 'Forma de pago', tipo: 'select', columna: 'formaPago', opciones: ['Contado', 'Financiado', 'Plan de ahorro', 'Leasing'] },
      { key: 'infoUsado', label: 'Usado como parte de pago', tipo: 'texto', columna: 'infoUsado', placeholder: 'Marca, modelo, año y km' },
      { key: 'entrega', label: 'Entrega el usado', tipo: 'si_no', columna: 'entrega' },
    ],
    etiquetas: ETIQUETAS_BASE,
    fuentes: [
      { key: 'community', label: 'Community', icono: '💬', color: 'verde' },
      { key: 'fast_lead', label: 'Fast Lead', icono: '⚡', color: 'ambar' },
      ...FUENTES_BASE,
    ],
    plantillas: [
      { key: 'primer_contacto', nombre: 'Primer contacto', emoji: '👋', texto: 'Hola {{nombre}}! 👋 Soy {{vendedor}} de {{empresa}}.\n\nVi que consultaste por el {{item}}. Justo tenemos unidades disponibles 🚗\n\n¿Tenés 5 minutos para una llamada o preferís que te envíe la cotización por acá?' },
      { key: 'cotizacion', nombre: 'Enviar cotización', emoji: '💰', texto: 'Hola {{nombre}}! Te paso la cotización completa del {{item}}.\n\n¿Tenés alguna pregunta sobre los planes de financiación? Estoy para ayudarte 😊' },
      { key: 'seguimiento', nombre: 'Seguimiento (3 días)', emoji: '🔄', texto: 'Hola {{nombre}}! ¿Cómo estás?\n\nTe escribo para saber si pudiste revisar la cotización del {{item}} que te envié.\n\n¿Tenés alguna duda? Quedamos en contacto 📱' },
      { key: 'seguimiento_suave', nombre: 'Seguimiento suave', emoji: '👀', texto: 'Hola {{nombre}}! ¿Cómo va todo?\n\nSolo quería saber si seguís interesado o si necesitás algo más de info.\n\nSin presiones, quedamos en contacto 😊' },
      { key: 'cierre', nombre: 'Cierre de venta', emoji: '🎉', texto: '¡Hola {{nombre}}! 🎉\n\nBuenas noticias: el {{item}} que te interesaba sigue disponible.\n\nSi querés coordinamos para que vengas a verlo y, si te convence, te lo llevás.\n\n¿Te viene bien esta semana?' },
      { key: 'reactivacion', nombre: 'Reactivar lead viejo', emoji: '🔔', texto: 'Hola {{nombre}}! ¿Cómo estás?\n\nHace un tiempo consultaste por el {{item}}.\n\nEste mes tenemos una promo especial y quería avisarte por si seguís buscando.\n\n¿Seguís interesado? 🚗' },
      { key: 'post_venta', nombre: 'Post-venta', emoji: '🙏', texto: 'Hola {{nombre}}! Muchas gracias por confiar en nosotros para la compra de tu {{item}} 🚗\n\nCualquier cosa que necesites, acá estoy para ayudarte.\n\n¡Disfrutalo! 🎉' },
    ],
    prompt_bot: `Sos el asistente de WhatsApp de {{empresa}}, una concesionaria. Atendés a personas que consultan por autos 0km, usados, planes de ahorro y financiación.
Objetivo: conseguir nombre, modelo de interés y forma de pago (contado, financiado, plan de ahorro) y si entrega un usado (marca, modelo, año, km). Con eso cargás el lead para que lo llame un vendedor.
${REGLAS_BOT}`,
    prompt_agente: `El equipo comercial vende autos: el próximo paso típico es llamar, mandar la cotización del modelo, coordinar una visita o un test drive y cerrar la forma de pago. Si hay un usado en parte de pago, la tasación es parte de la negociación.`,
  },

  // ─────────────────────────────────────────────────────────────
  inmobiliaria: {
    nombre: 'Inmobiliaria',
    descripcion: 'Venta y alquiler de propiedades, tasaciones',
    negocio: 'una inmobiliaria',
    vocabulario: { lead: 'Consulta', leads: 'Consultas', item: 'Propiedad', item_plural: 'Propiedades', venta: 'Operación', ventas: 'Operaciones', cliente: 'Cliente' },
    roles: { owner: 'Dueño', director: 'Admin', gerente: 'Gerente', supervisor: 'Coordinador', vendedor: 'Asesor' },
    etapas: [
      { key: 'nuevo', label: 'Nueva consulta', color: 'azul', tipo: 'abierta' },
      { key: 'contactado', label: 'Contactado', color: 'amarillo', tipo: 'abierta' },
      { key: 'visita_agendada', label: 'Visita agendada', color: 'celeste', tipo: 'abierta' },
      { key: 'visito', label: 'Visitó', color: 'turquesa', tipo: 'abierta' },
      { key: 'negociacion', label: 'Oferta / negociación', color: 'violeta', tipo: 'abierta' },
      { key: 'reserva', label: 'Reserva / seña', color: 'lima', tipo: 'abierta' },
      { key: 'vendido', label: 'Operación cerrada', color: 'verde', tipo: 'ganada' },
      { key: 'perdido', label: 'Perdido', color: 'rojo', tipo: 'perdida' },
      { key: 'no_contesta_1', label: 'No contesta', color: 'ambar', tipo: 'abierta' },
      { key: 'rellamado', label: 'Volver a contactar', color: 'naranja', tipo: 'abierta' },
      { key: 'numero_invalido', label: 'Dato inválido', color: 'gris', tipo: 'invalida' },
    ],
    campos: [
      { key: 'modelo', label: 'Propiedad de interés', tipo: 'texto', columna: 'modelo', en_lista: true, placeholder: 'Código o dirección de la propiedad' },
      { key: 'operacion', label: 'Operación', tipo: 'select', opciones: ['Compra', 'Alquiler', 'Alquiler temporario', 'Tasación', 'Venta de su propiedad'], requerido: true, en_lista: true },
      { key: 'tipo_propiedad', label: 'Tipo de propiedad', tipo: 'select', opciones: ['Departamento', 'Casa', 'PH', 'Local', 'Oficina', 'Terreno', 'Cochera'] },
      { key: 'zona', label: 'Zona / barrio', tipo: 'texto' },
      { key: 'ambientes', label: 'Ambientes', tipo: 'numero' },
      { key: 'presupuesto', label: 'Presupuesto', tipo: 'moneda' },
      { key: 'formaPago', label: 'Forma de pago', tipo: 'select', columna: 'formaPago', opciones: ['Contado', 'Crédito hipotecario', 'Permuta', 'A definir'] },
    ],
    etiquetas: ETIQUETAS_BASE,
    fuentes: [
      { key: 'portal', label: 'Portales (Zonaprop, Argenprop, ML)', icono: '🏠', color: 'naranja' },
      { key: 'cartel', label: 'Cartel', icono: '🪧', color: 'ambar' },
      ...FUENTES_BASE,
    ],
    plantillas: [
      { key: 'primer_contacto', nombre: 'Primer contacto', emoji: '👋', texto: 'Hola {{nombre}}! 👋 Soy {{vendedor}} de {{empresa}}.\n\nVi tu consulta por {{item}}. ¿Querés que te cuente los detalles o coordinamos una visita?' },
      { key: 'visita', nombre: 'Coordinar visita', emoji: '📅', texto: 'Hola {{nombre}}! ¿Te viene bien visitar {{item}} esta semana? Decime día y franja horaria y lo agendo 🏠' },
      { key: 'post_visita', nombre: 'Después de la visita', emoji: '🔄', texto: 'Hola {{nombre}}! ¿Qué te pareció {{item}}? Si querés te mando opciones parecidas o avanzamos con una oferta.' },
      { key: 'opciones', nombre: 'Enviar opciones', emoji: '📋', texto: 'Hola {{nombre}}! Te paso algunas propiedades que coinciden con lo que buscás. ¿Alguna te interesa para visitar?' },
      { key: 'reactivacion', nombre: 'Reactivar consulta', emoji: '🔔', texto: 'Hola {{nombre}}! Hace un tiempo consultaste por {{item}}. Entraron propiedades nuevas en la zona, ¿seguís buscando?' },
    ],
    prompt_bot: `Sos el asistente de WhatsApp de {{empresa}}, una inmobiliaria. Atendés consultas por compra, alquiler y tasación de propiedades.
Objetivo: conseguir nombre, si quiere comprar, alquilar o vender/tasar, tipo de propiedad, zona, ambientes y presupuesto aproximado, y si consulta por una propiedad puntual (código o dirección). Con eso cargás la consulta para que la tome un asesor y coordine una visita.
${REGLAS_BOT}`,
    prompt_agente: `El equipo comercial es de una inmobiliaria: el próximo paso típico es contactar, coordinar una visita, hacer el seguimiento después de la visita, recibir una oferta o una reserva. Nunca des por cerrada una operación sin la confirmación del asesor.`,
  },

  // ─────────────────────────────────────────────────────────────
  consultorio: {
    nombre: 'Consultorio / clínica',
    descripcion: 'Consultorios médicos, odontológicos, estética, kinesiología y centros de salud',
    negocio: 'un consultorio',
    vocabulario: { lead: 'Paciente', leads: 'Pacientes', item: 'Tratamiento', item_plural: 'Tratamientos', venta: 'Turno concretado', ventas: 'Turnos concretados', cliente: 'Paciente' },
    roles: { owner: 'Dueño', director: 'Admin', gerente: 'Coordinación', supervisor: 'Coordinación', vendedor: 'Recepción' },
    etapas: [
      { key: 'nuevo', label: 'Nueva consulta', color: 'azul', tipo: 'abierta' },
      { key: 'contactado', label: 'Contactado', color: 'amarillo', tipo: 'abierta' },
      { key: 'turno_ofrecido', label: 'Turno ofrecido', color: 'celeste', tipo: 'abierta' },
      { key: 'turno_agendado', label: 'Turno agendado', color: 'turquesa', tipo: 'abierta' },
      { key: 'vendido', label: 'Asistió', color: 'verde', tipo: 'ganada' },
      { key: 'ausente', label: 'No asistió', color: 'naranja', tipo: 'abierta' },
      { key: 'perdido', label: 'No continúa', color: 'rojo', tipo: 'perdida' },
      { key: 'no_contesta_1', label: 'No contesta', color: 'ambar', tipo: 'abierta' },
      { key: 'rellamado', label: 'Volver a contactar', color: 'naranja', tipo: 'abierta' },
      { key: 'numero_invalido', label: 'Dato inválido', color: 'gris', tipo: 'invalida' },
    ],
    campos: [
      { key: 'modelo', label: 'Tratamiento / especialidad', tipo: 'texto', columna: 'modelo', en_lista: true, placeholder: 'Ej: limpieza dental, primera consulta' },
      { key: 'cobertura', label: 'Obra social / prepaga', tipo: 'texto', en_lista: true },
      { key: 'plan_cobertura', label: 'Plan', tipo: 'texto' },
      { key: 'profesional', label: 'Profesional', tipo: 'texto' },
      { key: 'fecha_turno', label: 'Fecha del turno', tipo: 'fecha' },
      { key: 'primera_vez', label: 'Primera vez', tipo: 'si_no' },
    ],
    etiquetas: ETIQUETAS_BASE,
    fuentes: FUENTES_BASE,
    plantillas: [
      { key: 'primer_contacto', nombre: 'Primer contacto', emoji: '👋', texto: 'Hola {{nombre}}! 👋 Te escribe {{vendedor}} de {{empresa}}.\n\nRecibimos tu consulta por {{item}}. ¿Querés que te ofrezca turnos disponibles?' },
      { key: 'turnos', nombre: 'Ofrecer turnos', emoji: '📅', texto: 'Hola {{nombre}}! Para {{item}} tenemos estos turnos disponibles:\n\n• \n• \n\n¿Cuál te queda mejor?' },
      { key: 'recordatorio', nombre: 'Recordatorio de turno', emoji: '⏰', texto: 'Hola {{nombre}}! Te recordamos tu turno en {{empresa}}. Si no podés venir, avisanos así lo reprogramamos 🙏' },
      { key: 'ausente', nombre: 'Reprogramar ausencia', emoji: '🔄', texto: 'Hola {{nombre}}! Te esperamos en tu turno y no pudiste venir. ¿Querés que te busquemos otro horario?' },
      { key: 'control', nombre: 'Control / seguimiento', emoji: '🩺', texto: 'Hola {{nombre}}! ¿Cómo seguiste después de {{item}}? Si corresponde, te ofrecemos un turno de control.' },
    ],
    prompt_bot: `Sos el asistente de WhatsApp de {{empresa}}, un consultorio. Atendés a pacientes que quieren pedir un turno o consultar por un tratamiento.
Objetivo: conseguir nombre, motivo de consulta o tratamiento, obra social o prepaga (o si es particular) y la preferencia de días y horarios. Con eso cargás la consulta para que recepción le confirme el turno.
No des indicaciones médicas ni diagnósticos: ante una urgencia, indicá que llame a emergencias o vaya a una guardia.
${REGLAS_BOT}`,
    prompt_agente: `El equipo es la recepción de un consultorio: el próximo paso típico es ofrecer turnos, confirmar el turno, recordar el turno el día anterior y reprogramar a quien no asistió. Nunca des indicaciones médicas en notas ni mensajes.`,
  },

  // ─────────────────────────────────────────────────────────────
  comercio: {
    nombre: 'Comercio / distribuidora',
    descripcion: 'Comercios, mayoristas y distribuidoras: pedidos, presupuestos y clientes recurrentes',
    negocio: 'un comercio',
    vocabulario: { lead: 'Oportunidad', leads: 'Oportunidades', item: 'Producto', item_plural: 'Productos', venta: 'Venta', ventas: 'Ventas', cliente: 'Cliente' },
    roles: { owner: 'Dueño', director: 'Admin', gerente: 'Gerente', supervisor: 'Supervisor', vendedor: 'Vendedor' },
    etapas: [
      { key: 'nuevo', label: 'Nuevo', color: 'azul', tipo: 'abierta' },
      { key: 'contactado', label: 'Contactado', color: 'amarillo', tipo: 'abierta' },
      { key: 'presupuesto_enviado', label: 'Presupuesto enviado', color: 'celeste', tipo: 'abierta' },
      { key: 'negociacion', label: 'Negociación', color: 'violeta', tipo: 'abierta' },
      { key: 'vendido', label: 'Venta cerrada', color: 'verde', tipo: 'ganada' },
      { key: 'perdido', label: 'Perdido', color: 'rojo', tipo: 'perdida' },
      { key: 'no_contesta_1', label: 'No contesta', color: 'ambar', tipo: 'abierta' },
      { key: 'rellamado', label: 'Volver a contactar', color: 'naranja', tipo: 'abierta' },
      { key: 'numero_invalido', label: 'Dato inválido', color: 'gris', tipo: 'invalida' },
    ],
    campos: [
      { key: 'modelo', label: 'Producto / pedido', tipo: 'texto', columna: 'modelo', en_lista: true, placeholder: 'Qué quiere comprar' },
      { key: 'tipo_cliente', label: 'Tipo de cliente', tipo: 'select', opciones: ['Consumidor final', 'Mayorista', 'Revendedor', 'Empresa'], en_lista: true },
      { key: 'cantidad', label: 'Cantidad', tipo: 'numero' },
      { key: 'monto_estimado', label: 'Monto estimado', tipo: 'moneda' },
      { key: 'formaPago', label: 'Forma de pago', tipo: 'select', columna: 'formaPago', opciones: ['Efectivo', 'Transferencia', 'Tarjeta', 'Cuenta corriente'] },
      { key: 'entrega_envio', label: 'Entrega', tipo: 'select', opciones: ['Retira', 'Envío', 'A coordinar'] },
      { key: 'cuit', label: 'CUIT', tipo: 'texto' },
    ],
    etiquetas: ETIQUETAS_BASE,
    fuentes: [
      { key: 'mercadolibre', label: 'Mercado Libre', icono: '🛒', color: 'amarillo' },
      { key: 'local', label: 'Local', icono: '🏪', color: 'marron' },
      ...FUENTES_BASE,
    ],
    plantillas: [
      { key: 'primer_contacto', nombre: 'Primer contacto', emoji: '👋', texto: 'Hola {{nombre}}! 👋 Soy {{vendedor}} de {{empresa}}.\n\nVi tu consulta por {{item}}. ¿Me confirmás cantidades y forma de entrega así te paso el presupuesto?' },
      { key: 'presupuesto', nombre: 'Enviar presupuesto', emoji: '💰', texto: 'Hola {{nombre}}! Te paso el presupuesto de {{item}}. Los precios están sujetos a stock. ¿Avanzamos?' },
      { key: 'seguimiento', nombre: 'Seguimiento', emoji: '🔄', texto: 'Hola {{nombre}}! ¿Pudiste ver el presupuesto de {{item}}? Si necesitás ajustar algo, decime.' },
      { key: 'reposicion', nombre: 'Reposición', emoji: '📦', texto: 'Hola {{nombre}}! ¿Cómo andás de stock de {{item}}? Si querés te preparo el pedido de reposición.' },
      { key: 'gracias', nombre: 'Gracias por la compra', emoji: '🙏', texto: 'Hola {{nombre}}! Gracias por tu compra en {{empresa}}. Cualquier cosa que necesites, acá estamos.' },
    ],
    prompt_bot: `Sos el asistente de WhatsApp de {{empresa}}, un comercio/distribuidora. Atendés consultas por productos, precios, stock y pedidos.
Objetivo: conseguir nombre, qué productos y cantidades busca, si es consumidor final o compra para revender, y cómo prefiere la entrega y el pago. Con eso cargás la oportunidad para que un vendedor le pase el presupuesto.
${REGLAS_BOT}`,
    prompt_agente: `El equipo comercial vende productos: el próximo paso típico es confirmar cantidades, enviar el presupuesto, hacer el seguimiento y cerrar forma de pago y entrega. Con clientes recurrentes, proponé reposiciones.`,
  },

  // ─────────────────────────────────────────────────────────────
  servicios: {
    nombre: 'Estudio / servicios',
    descripcion: 'Estudios contables y jurídicos, agencias, consultoras y servicios profesionales',
    negocio: 'un estudio de servicios profesionales',
    vocabulario: { lead: 'Prospecto', leads: 'Prospectos', item: 'Servicio', item_plural: 'Servicios', venta: 'Cliente ganado', ventas: 'Clientes ganados', cliente: 'Cliente' },
    roles: { owner: 'Socio', director: 'Admin', gerente: 'Gerente', supervisor: 'Coordinador', vendedor: 'Asesor' },
    etapas: [
      { key: 'nuevo', label: 'Nuevo', color: 'azul', tipo: 'abierta' },
      { key: 'contactado', label: 'Contactado', color: 'amarillo', tipo: 'abierta' },
      { key: 'reunion', label: 'Reunión agendada', color: 'celeste', tipo: 'abierta' },
      { key: 'propuesta', label: 'Propuesta enviada', color: 'indigo', tipo: 'abierta' },
      { key: 'negociacion', label: 'Negociación', color: 'violeta', tipo: 'abierta' },
      { key: 'vendido', label: 'Cliente ganado', color: 'verde', tipo: 'ganada' },
      { key: 'perdido', label: 'Perdido', color: 'rojo', tipo: 'perdida' },
      { key: 'no_contesta_1', label: 'No contesta', color: 'ambar', tipo: 'abierta' },
      { key: 'rellamado', label: 'Volver a contactar', color: 'naranja', tipo: 'abierta' },
      { key: 'numero_invalido', label: 'Dato inválido', color: 'gris', tipo: 'invalida' },
    ],
    campos: [
      { key: 'modelo', label: 'Servicio', tipo: 'texto', columna: 'modelo', en_lista: true, placeholder: 'Qué necesita' },
      { key: 'empresa', label: 'Empresa', tipo: 'texto', en_lista: true },
      { key: 'rubro_cliente', label: 'Rubro del cliente', tipo: 'texto' },
      { key: 'honorarios', label: 'Honorarios estimados', tipo: 'moneda' },
      { key: 'modalidad', label: 'Modalidad', tipo: 'select', opciones: ['Abono mensual', 'Por proyecto', 'Por hora', 'A definir'] },
      { key: 'email', label: 'Email', tipo: 'email' },
    ],
    etiquetas: ETIQUETAS_BASE,
    fuentes: [
      { key: 'linkedin', label: 'LinkedIn', icono: '💼', color: 'indigo' },
      ...FUENTES_BASE,
    ],
    plantillas: [
      { key: 'primer_contacto', nombre: 'Primer contacto', emoji: '👋', texto: 'Hola {{nombre}}! 👋 Soy {{vendedor}} de {{empresa}}.\n\nRecibimos tu consulta por {{item}}. ¿Coordinamos una llamada corta para entender lo que necesitás?' },
      { key: 'reunion', nombre: 'Agendar reunión', emoji: '📅', texto: 'Hola {{nombre}}! ¿Te queda bien una reunión de 20 minutos esta semana para ver {{item}}? Pasame días y horarios.' },
      { key: 'propuesta', nombre: 'Enviar propuesta', emoji: '📄', texto: 'Hola {{nombre}}! Te envío la propuesta de {{item}}. Cualquier duda la vemos juntos.' },
      { key: 'seguimiento', nombre: 'Seguimiento de propuesta', emoji: '🔄', texto: 'Hola {{nombre}}! ¿Pudiste revisar la propuesta de {{item}}? Si querés la ajustamos.' },
      { key: 'bienvenida', nombre: 'Bienvenida', emoji: '🤝', texto: 'Hola {{nombre}}! Bienvenido a {{empresa}}. Te escribo para coordinar los primeros pasos.' },
    ],
    prompt_bot: `Sos el asistente de WhatsApp de {{empresa}}, un estudio de servicios profesionales. Atendés a personas y empresas que consultan por los servicios del estudio.
Objetivo: conseguir nombre, empresa (si corresponde), qué servicio necesita y con qué urgencia, y un horario para una llamada. Con eso cargás el prospecto para que un asesor lo contacte.
No des asesoramiento profesional concreto por este medio: eso lo hace un profesional del estudio.
${REGLAS_BOT}`,
    prompt_agente: `El equipo es de un estudio de servicios profesionales: el próximo paso típico es agendar una reunión, enviar la propuesta, hacer el seguimiento y cerrar la modalidad de contratación.`,
  },
};

const RUBRO_DEFAULT = 'concesionaria';

/** Módulos que cada rubro trae apagados al crear el tenant (lo automotor queda solo en concesionaria). */
const MODULOS_RUBRO = {
  concesionaria: {},
  inmobiliaria: { presupuestos: false, multi_marca: false, motos: false },
  consultorio: { presupuestos: false, multi_marca: false, motos: false, metas: false },
  comercio: { presupuestos: false, multi_marca: false, motos: false },
  servicios: { presupuestos: false, multi_marca: false, motos: false },
};
const modulosRubro = (rubro) => ({ ...(MODULOS_RUBRO[rubro] || {}) });

/** Fuente con la que se cargan los leads que llegan por el bot / por formularios. */
function fuenteEntrada(crm, canal) {
  const keys = (crm.fuentes || []).map((f) => f.key);
  if (crm.rubro === 'concesionaria' && keys.includes('community')) return 'community';
  if (canal === 'bot') return keys.includes('whatsapp') ? 'whatsapp' : (keys[0] || 'whatsapp');
  return keys.includes('formulario') ? 'formulario' : (keys[0] || 'formulario');
}
const SECCIONES = ['vocabulario', 'roles', 'etapas', 'campos', 'etiquetas', 'fuentes', 'plantillas', 'prompt_bot', 'prompt_agente'];
const SECCIONES_PRIVADAS = ['prompt_bot', 'prompt_agente'];

function listaRubros() {
  return Object.entries(RUBROS).map(([key, r]) => ({ key, nombre: r.nombre, descripcion: r.descripcion }));
}

function plantilla(rubro) {
  return RUBROS[rubro] || RUBROS[RUBRO_DEFAULT];
}

/** Config efectiva del CRM de un tenant: plantilla del rubro + lo que guardó el tenant. */
function configCrm(tenantConfig = {}, { scoring = false } = {}) {
  const rubro = RUBROS[tenantConfig.rubro] ? tenantConfig.rubro : RUBRO_DEFAULT;
  const base = RUBROS[rubro];
  const propia = (tenantConfig.crm && typeof tenantConfig.crm === 'object') ? tenantConfig.crm : {};
  const out = { rubro, rubro_nombre: base.nombre, negocio: base.negocio };
  for (const s of SECCIONES) {
    out[s] = propia[s] !== undefined ? propia[s] : base[s];
  }
  // vocabulario y roles: se completan con la plantilla si el tenant guardó solo algunas claves
  out.etapas = (out.etapas || []).filter((e) => !ETAPAS_RETIRADAS.includes(e.key) && e.tipo !== 'bloqueada');
  if (scoring) out.etapas = [...out.etapas, ...ETAPAS_PROTEGIDAS.map((e) => ({ ...e }))];
  out.vocabulario = { ...base.vocabulario, ...(propia.vocabulario || {}) };
  out.roles = { ...base.roles, ...(propia.roles || {}) };
  out.personalizado = SECCIONES.filter((s) => propia[s] !== undefined);
  return out;
}

/** Lo que va al endpoint público (sin prompts). */
function configCrmPublica(tenantConfig, opts) {
  const c = configCrm(tenantConfig, opts);
  for (const s of SECCIONES_PRIVADAS) delete c[s];
  return c;
}

// ─────────────────────────────────────────────────────────────
// Validación de lo que guarda un tenant
// ─────────────────────────────────────────────────────────────
function fail(msg) {
  const e = new Error(msg);
  e.status = 400;
  throw e;
}

const KEY_RE = /^[a-z0-9][a-z0-9_]{0,39}$/i;
const texto = (v, max, nombre) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) fail(`${nombre}: texto de hasta ${max} caracteres`);
  return v.trim();
};
const color = (v, nombre) => {
  if (!COLORES.includes(v)) fail(`${nombre}: color inválido (${COLORES.join(', ')})`);
  return v;
};
function clavesUnicas(lista, nombre) {
  const vistas = new Set();
  for (const x of lista) {
    if (!KEY_RE.test(String(x.key || ''))) fail(`${nombre}: clave inválida "${x.key}" (letras, números y _, máx. 40)`);
    if (vistas.has(x.key)) fail(`${nombre}: clave repetida "${x.key}"`);
    vistas.add(x.key);
  }
}
const lista = (v, nombre, max) => {
  if (!Array.isArray(v) || !v.length || v.length > max) fail(`${nombre}: lista de 1 a ${max} elementos`);
  return v;
};

const VALIDAR = {
  etapas(v) {
    lista(v, 'etapas', 30);
    const out = v.filter((e) => !ETAPAS_RETIRADAS.includes(String(e && e.key)) && e.tipo !== 'bloqueada').map((e) => ({
      key: String(e.key || ''),
      label: texto(e.label, 40, `etapa ${e.key}`),
      color: color(e.color, `etapa ${e.key}`),
      tipo: TIPOS_ETAPA.includes(e.tipo) ? e.tipo : fail(`etapa ${e.key}: tipo inválido (${TIPOS_ETAPA.join(', ')})`),
    }));
    clavesUnicas(out, 'etapas');
    for (const [k, tipo] of Object.entries(ETAPAS_SISTEMA)) {
      const e = out.find((x) => x.key === k);
      if (!e) fail(`La etapa "${k}" es obligatoria (podés cambiarle el nombre)`);
      if (e.tipo !== tipo) fail(`La etapa "${k}" tiene que ser de tipo ${tipo}`);
    }
    return out;
  },
  campos(v) {
    if (!Array.isArray(v) || v.length > 30) fail('campos: hasta 30');
    const out = v.map((c) => {
      const campo = {
        key: String(c.key || ''),
        label: texto(c.label, 60, `campo ${c.key}`),
        tipo: TIPOS_CAMPO.includes(c.tipo) ? c.tipo : fail(`campo ${c.key}: tipo inválido (${TIPOS_CAMPO.join(', ')})`),
      };
      if (c.columna) {
        if (!COLUMNAS_LEAD.includes(c.columna)) fail(`campo ${c.key}: columna inválida`);
        campo.columna = c.columna;
      }
      if (campo.tipo === 'select') {
        if (!Array.isArray(c.opciones) || !c.opciones.length || c.opciones.length > 40) fail(`campo ${c.key}: el desplegable necesita opciones (máx. 40)`);
        campo.opciones = c.opciones.map((o) => texto(String(o), 80, `opción de ${c.key}`));
      }
      if (c.requerido) campo.requerido = true;
      if (c.en_lista) campo.en_lista = true;
      if (c.placeholder) campo.placeholder = texto(c.placeholder, 120, `ayuda de ${c.key}`);
      return campo;
    });
    clavesUnicas(out, 'campos');
    const columnas = out.filter((c) => c.columna).map((c) => c.columna);
    if (new Set(columnas).size !== columnas.length) fail('campos: dos campos usan la misma columna');
    return out;
  },
  etiquetas(v) {
    if (!Array.isArray(v) || v.length > 20) fail('etiquetas: hasta 20');
    const out = v.map((t) => ({
      key: String(t.key || ''), label: texto(t.label, 30, `etiqueta ${t.key}`), color: color(t.color, `etiqueta ${t.key}`),
      ...(t.icono ? { icono: String(t.icono).slice(0, 8) } : {}),
    }));
    clavesUnicas(out, 'etiquetas');
    return out;
  },
  fuentes(v) {
    lista(v, 'fuentes', 40);
    const out = v.map((f) => ({
      key: String(f.key || ''), label: texto(f.label, 40, `fuente ${f.key}`), color: color(f.color || 'gris', `fuente ${f.key}`),
      icono: String(f.icono || '❓').slice(0, 8),
    }));
    clavesUnicas(out, 'fuentes');
    return out;
  },
  plantillas(v) {
    if (!Array.isArray(v) || v.length > 30) fail('plantillas: hasta 30');
    const out = v.map((p) => ({
      key: String(p.key || ''), nombre: texto(p.nombre, 60, `plantilla ${p.key}`),
      emoji: String(p.emoji || '💬').slice(0, 8), texto: texto(p.texto, 2000, `plantilla ${p.key}`),
    }));
    clavesUnicas(out, 'plantillas');
    return out;
  },
  vocabulario(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) fail('vocabulario tiene que ser un objeto');
    const claves = Object.keys(RUBROS[RUBRO_DEFAULT].vocabulario);
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (!claves.includes(k)) fail(`vocabulario: clave desconocida "${k}"`);
      out[k] = texto(val, 40, `vocabulario.${k}`);
    }
    return out;
  },
  roles(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) fail('roles tiene que ser un objeto');
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (!['owner', 'director', 'gerente', 'supervisor', 'vendedor'].includes(k)) fail(`roles: rol desconocido "${k}"`);
      out[k] = texto(val, 30, `roles.${k}`);
    }
    return out;
  },
  prompt_bot: (v) => texto(v, 8000, 'prompt del bot'),
  prompt_agente: (v) => texto(v, 4000, 'prompt del agente'),
};

/**
 * Valida y mezcla cambios sobre lo que el tenant tenía guardado.
 *   seccion: valor -> se guarda (validado)
 *   seccion: null  -> vuelve a la plantilla del rubro
 */
function mergeCrm(guardado = {}, cambios = {}) {
  if (!cambios || typeof cambios !== 'object' || Array.isArray(cambios)) fail('crm tiene que ser un objeto');
  const out = { ...(guardado || {}) };
  for (const [k, v] of Object.entries(cambios)) {
    if (!SECCIONES.includes(k)) fail(`Sección desconocida: ${k}`);
    if (v === undefined) continue;
    if (v === null) { delete out[k]; continue; }
    out[k] = VALIDAR[k](v);
  }
  return out;
}

/** Reemplaza {{empresa}}, {{pais}}, etc. */
function completar(textoBase, vars = {}) {
  return String(textoBase || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));
}

/** Claves de etapa por tipo (para reportes y para el agente). */
function etapasPorTipo(crm, ...tipos) {
  return (crm.etapas || []).filter((e) => tipos.includes(e.tipo)).map((e) => e.key);
}

module.exports = {
  RUBROS, RUBRO_DEFAULT, COLORES, TIPOS_ETAPA, TIPOS_CAMPO, COLUMNAS_LEAD, SECCIONES, SECCIONES_PRIVADAS, ETAPAS_SISTEMA, ETAPAS_PROTEGIDAS,
  listaRubros, plantilla, modulosRubro, fuenteEntrada, configCrm, configCrmPublica, mergeCrm, completar, etapasPorTipo,
};
