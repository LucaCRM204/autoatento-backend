/**
 * Plantillas de "Entrenamiento del bot" por rubro (tenants.config.info_negocio).
 * Se cargan al crear el tenant y el dueño las completa en Configuración >
 * Entrenamiento del bot. Lo que está entre [corchetes] es una indicación para
 * completar: el bot lo ignora (nunca lo usa como dato).
 */
const CAMPOS = ['productos', 'precios', 'horarios', 'zona', 'faq', 'tono', 'otros'];

const TONO_BASE = 'Cálido y directo, como una persona del equipo que conoce el negocio. Tuteo, español rioplatense ("vos", "querés"). Mensajes cortos, sin listas largas. Emojis, como mucho uno por mensaje.';

const PLANTILLAS = {
  concesionaria: {
    productos: '0 km: [marcas y modelos que vendés].\nUsados: [qué tipo de usados tenés, años].\nPlanes de ahorro: [sí/no, cuáles].\nTomamos usados en parte de pago: [sí/no].',
    precios: '[Precios o rangos que el bot puede dar. Ej.: "Modelo X desde $ ..." Si no querés que dé precios, dejalo vacío y el bot deriva.]',
    horarios: 'Lunes a viernes de 9 a 18. Sábados de 9 a 13.',
    zona: '[Dirección del salón, barrio y ciudad. Hasta dónde entregan.]',
    faq: '¿Financian? [sí, con qué bancos o financieras]\n¿Qué necesito para un plan? [DNI, recibo de sueldo...]\n¿Hacen test drive? [sí/no, cómo se coordina]',
    tono: TONO_BASE,
    otros: '[Formas de pago, promociones vigentes, garantía, service.]',
  },
  inmobiliaria: {
    productos: 'Venta y alquiler de [departamentos, casas, PH, locales].\nTasaciones: [sí, sin cargo / con costo].\nAdministración de alquileres: [sí/no].',
    precios: '[Comisiones, costo de tasación o requisitos de alquiler que el bot puede informar. Los precios de cada propiedad los confirma un asesor.]',
    horarios: 'Lunes a viernes de 10 a 18. Sábados de 10 a 13 (solo visitas coordinadas).',
    zona: '[Barrios y ciudades donde trabajan, dirección de la oficina.]',
    faq: '¿Qué piden para alquilar? [garantía propietaria o seguro de caución, recibos de sueldo]\n¿Cobran comisión? [cuánto]\n¿Cómo coordino una visita? Un asesor te confirma día y horario.',
    tono: TONO_BASE,
    otros: '[Links a las publicaciones, redes, matrícula del corredor.]',
  },
  consultorio: {
    productos: 'Especialidades: [clínica, odontología, kinesiología, estética...].\nProfesionales: [nombres y especialidad, si querés que el bot los mencione].',
    precios: '[Valor de la consulta particular, si el bot lo puede dar.]\nObras sociales y prepagas: [cuáles atienden].',
    horarios: 'Lunes a viernes de 8 a 20. Sábados de 9 a 13.',
    zona: '[Dirección del consultorio, cómo llegar, estacionamiento.]',
    faq: '¿Cómo saco turno? Te pido nombre, obra social y qué necesitás, y te confirmamos el turno.\n¿Atienden urgencias? [sí/no]\n¿Qué tengo que traer? [DNI, credencial, estudios previos]',
    tono: 'Cálido, prolijo y tranquilizador. Tuteo, español rioplatense. Nunca da indicaciones médicas ni diagnósticos: ante una consulta de salud, ofrece un turno o deriva a una persona del equipo.',
    otros: '[Políticas de cancelación, formas de pago.]',
  },
  comercio: {
    productos: '[Qué vendés: rubros, marcas, productos principales.]\nVenta mayorista: [sí/no, mínimo de compra].',
    precios: '[Lista de precios o rangos que el bot puede dar. Si cambian seguido, dejalo vacío y el bot deriva.]',
    horarios: 'Lunes a sábado de 9 a 19.',
    zona: '[Dirección del local. Envíos: a qué zonas, costo y demora.]',
    faq: '¿Hacen envíos? [sí, a qué zonas]\n¿Qué medios de pago aceptan? [efectivo, transferencia, tarjetas, cuotas]\n¿Tienen stock de ...? Lo confirma una persona del equipo.',
    tono: TONO_BASE,
    otros: '[Promociones vigentes, cambios y devoluciones, garantía.]',
  },
  servicios: {
    productos: '[Servicios que ofrece el estudio, para quién (personas, empresas).]',
    precios: '[Honorarios o valores de referencia que el bot puede dar. Si no, dejalo vacío y el bot deriva.]',
    horarios: 'Lunes a viernes de 9 a 18.',
    zona: '[Dirección, atención presencial o virtual.]',
    faq: '¿Cómo es la primera consulta? [presencial/virtual, duración, costo]\n¿Qué documentación tengo que traer? [según el trámite]',
    tono: 'Profesional y cercano. Tuteo, español rioplatense. No da asesoramiento puntual por WhatsApp: ofrece una consulta con un profesional.',
    otros: '[Formas de pago, matrícula.]',
  },
};

/** Plantilla del rubro (o la de comercio si el rubro no tiene una propia). */
function plantilla(rubro) {
  const r = rubro === 'salud' ? 'consultorio' : rubro;
  return { ...(PLANTILLAS[r] || PLANTILLAS.comercio) };
}

module.exports = { CAMPOS, PLANTILLAS, plantilla };
