/**
 * Plantillas por rubro para el alta de Atiendex: servicios típicos (editables en el asistente),
 * horario sugerido y si es del área de salud (el bot no pide ni guarda datos médicos).
 * Los precios arrancan vacíos: los completa el dueño en el asistente.
 * s(nombre, duración, { buffer, sena, volver, indicaciones })
 */
const s = (nombre, duracion_min, o = {}) => ({
  nombre, duracion_min, precio: null, buffer_min: o.buffer || 0, indicaciones: o.indicaciones || null,
  pide_sena: !!o.sena, volver_dias: o.volver || null,
});
const LV = (desde, hasta) => [1, 2, 3, 4, 5].map((dia) => ({ dia, desde, hasta }));
const SAB = (desde, hasta) => [{ dia: 6, desde, hasta }];

const RUBROS = {
  barberia: {
    nombre: 'Barbería', es_salud: false, bot: 'Nico',
    servicios: [s('Corte', 30, { volver: 28 }), s('Corte y barba', 45, { volver: 28 }), s('Barba', 20, { volver: 21 }), s('Corte infantil', 30), s('Color', 60, { buffer: 10 })],
    horario: [...[2, 3, 4, 5].map((dia) => ({ dia, desde: '10:00', hasta: '20:00' })), ...SAB('10:00', '18:00')],
  },
  peluqueria: {
    nombre: 'Peluquería', es_salud: false, bot: 'Sofía',
    servicios: [s('Corte', 45, { volver: 42 }), s('Brushing', 40), s('Color', 120, { buffer: 15, sena: true, volver: 42 }), s('Mechas / balayage', 180, { buffer: 15, sena: true }), s('Tratamiento capilar', 60)],
    horario: [...[2, 3, 4, 5].map((dia) => ({ dia, desde: '10:00', hasta: '19:00' })), ...SAB('10:00', '17:00')],
  },
  consultorio: {
    nombre: 'Consultorio / salud', es_salud: true, bot: 'Lucía',
    servicios: [s('Consulta', 30), s('Control', 20), s('Primera consulta', 45), s('Estudio / práctica', 30, { indicaciones: 'Si te lo indicaron, traé la orden médica y tu credencial.' })],
    horario: LV('09:00', '18:00'),
  },
  odontologia: {
    nombre: 'Odontología', es_salud: true, bot: 'Lucía',
    servicios: [s('Consulta', 30), s('Limpieza', 45, { volver: 180 }), s('Arreglo', 45), s('Blanqueamiento', 60, { sena: true }), s('Urgencia', 30)],
    horario: LV('09:00', '19:00'),
  },
  estetica: {
    nombre: 'Estética', es_salud: false, bot: 'Sofía',
    servicios: [s('Limpieza facial', 60, { volver: 30 }), s('Depilación definitiva', 30, { sena: true, volver: 30 }), s('Masajes descontracturantes', 60), s('Lifting de pestañas', 60, { volver: 45 }), s('Perfilado de cejas', 20, { volver: 21 })],
    horario: [...LV('10:00', '20:00'), ...SAB('10:00', '14:00')],
  },
  unas: {
    nombre: 'Uñas', es_salud: false, bot: 'Sofía',
    servicios: [s('Esmaltado semipermanente', 60, { volver: 21 }), s('Kapping', 75, { volver: 21 }), s('Esculpidas', 120, { sena: true, volver: 21 }), s('Retiro', 30), s('Pedicuría', 60)],
    horario: [...LV('10:00', '20:00'), ...SAB('10:00', '16:00')],
  },
  spa: {
    nombre: 'Spa', es_salud: false, bot: 'Sofía',
    servicios: [s('Masaje relajante', 60, { buffer: 15 }), s('Circuito de spa', 120, { sena: true }), s('Masaje con piedras calientes', 75, { buffer: 15 }), s('Día de spa', 240, { sena: true })],
    horario: [...LV('10:00', '21:00'), ...SAB('10:00', '20:00')],
  },
  veterinaria: {
    nombre: 'Veterinaria', es_salud: false, bot: 'Lucía',
    servicios: [s('Consulta', 30), s('Vacunación', 15), s('Baño y peluquería', 90, { volver: 45 }), s('Control', 20), s('Castración', 120, { sena: true, indicaciones: 'Ayuno de 8 horas de comida y 4 de agua antes de la cirugía.' })],
    horario: [...LV('09:00', '20:00'), ...SAB('09:00', '13:00')],
  },
  taller: {
    nombre: 'Taller mecánico', es_salud: false, bot: 'Martín',
    servicios: [s('Service', 120, { volver: 180 }), s('Cambio de aceite y filtros', 60, { volver: 180 }), s('Diagnóstico / scanner', 45), s('Alineación y balanceo', 60), s('Frenos', 120)],
    horario: [...LV('08:00', '18:00'), ...SAB('08:00', '12:00')],
  },
  canchas: {
    nombre: 'Canchas', es_salud: false, bot: 'Martín',
    servicios: [s('Cancha 1 hora', 60, { sena: true }), s('Cancha 90 minutos', 90, { sena: true })],
    horario: [0, 1, 2, 3, 4, 5, 6].map((dia) => ({ dia, desde: '09:00', hasta: '23:59' })),
  },
  clases: {
    nombre: 'Clases', es_salud: false, bot: 'Sofía',
    servicios: [s('Clase individual', 60), s('Clase de prueba', 45), s('Clase doble', 120)],
    horario: [...LV('09:00', '21:00'), ...SAB('09:00', '13:00')],
  },
  otro: {
    nombre: 'Otro rubro con turnos', es_salud: false, bot: 'Sofía',
    servicios: [s('Turno', 30)],
    horario: LV('09:00', '18:00'),
  },
};

const lista = () => Object.entries(RUBROS).map(([key, r]) => ({ key, nombre: r.nombre, es_salud: r.es_salud }));
const de = (rubro) => (RUBROS[rubro] ? { key: rubro, ...JSON.parse(JSON.stringify(RUBROS[rubro])) } : null);

module.exports = { RUBROS, lista, de };
