/**
 * Datos ficticios para las cuentas demo de Atiendex (barbería, consultorio, estética), para mostrar
 * en ventas: servicios con precio, equipo con horarios, clientes inventados y turnos de las últimas
 * 4 semanas y las próximas 2 (con estados, recordatorios y turnos dados por el bot), así las
 * métricas tienen sentido. Los teléfonos son ficticios (5491100019xxx): la cola nunca les escribe.
 * Se puede correr de nuevo: borra lo de la agenda y lo vuelve a armar.
 */
const pool = require('../../db');
const T = require('./tiempo');
const config = require('./config');
const catalogo = require('./catalogo');

const DEMOS = {
  barberia: {
    negocio: { rubro: 'barberia', direccion: 'Av. Corrientes 1234, CABA', como_llegar: 'A media cuadra del subte B (estación Uruguay).', formas_pago: 'Efectivo, transferencia y Mercado Pago.' },
    bot: { nombre: 'Nico', tono: 'vos' },
    profesionales: [
      { nombre: 'Nico', horario: [[2, '10:00', '20:00'], [3, '10:00', '20:00'], [4, '10:00', '20:00'], [5, '10:00', '20:00'], [6, '10:00', '18:00']] },
      { nombre: 'Leo', horario: [[2, '12:00', '20:00'], [3, '12:00', '20:00'], [4, '12:00', '20:00'], [5, '12:00', '20:00'], [6, '10:00', '18:00']] },
      { nombre: 'Tomi', horario: [[4, '10:00', '19:00'], [5, '10:00', '19:00'], [6, '10:00', '18:00']] },
    ],
    servicios: [
      { nombre: 'Corte', duracion_min: 30, precio: 12000, volver_dias: 28 },
      { nombre: 'Corte y barba', duracion_min: 45, precio: 16000, volver_dias: 28 },
      { nombre: 'Barba', duracion_min: 20, precio: 7000, volver_dias: 21 },
      { nombre: 'Corte infantil', duracion_min: 30, precio: 10000 },
      { nombre: 'Color', duracion_min: 60, precio: 25000, buffer_min: 10 },
    ],
  },
  consultorio: {
    negocio: {
      rubro: 'consultorio', es_salud: true, direccion: 'Av. Santa Fe 2450, piso 3 "B", CABA', como_llegar: 'Frente a la plaza; estacionamiento en la esquina.',
      formas_pago: 'Obras sociales y prepagas adheridas, o particular (efectivo, transferencia, tarjeta).',
      obras_sociales: 'OSDE, Swiss Medical, Galeno, Medifé, OMINT y Sancor Salud. Particulares: consultar el valor.',
    },
    bot: { nombre: 'Lucía', tono: 'usted' },
    profesionales: [
      { nombre: 'Dra. Laura Gómez', horario: [[1, '09:00', '13:00'], [3, '09:00', '13:00'], [5, '09:00', '13:00']] },
      { nombre: 'Dr. Martín Ruiz', horario: [[2, '14:00', '19:00'], [4, '14:00', '19:00']] },
    ],
    servicios: [
      { nombre: 'Consulta clínica', duracion_min: 30, precio: 20000 },
      { nombre: 'Control', duracion_min: 20, precio: 15000 },
      { nombre: 'Electrocardiograma', duracion_min: 20, precio: 18000, indicaciones: 'Traer la orden médica y la credencial de la obra social.' },
      { nombre: 'Análisis de sangre (extracción)', duracion_min: 15, precio: 12000, indicaciones: 'Venir en ayunas de 8 horas.' },
    ],
  },
  estetica: {
    negocio: { rubro: 'estetica', direccion: 'Calle 9 de Julio 845, Rosario', como_llegar: 'A dos cuadras del Monumento; hay cocheras en la cuadra.', formas_pago: 'Efectivo, transferencia, tarjetas y Mercado Pago.' },
    bot: { nombre: 'Sofía', tono: 'vos' },
    profesionales: [
      { nombre: 'Caro', horario: [[1, '10:00', '19:00'], [2, '10:00', '19:00'], [3, '10:00', '19:00'], [4, '10:00', '19:00'], [5, '10:00', '19:00']] },
      { nombre: 'Mica', horario: [[2, '12:00', '20:00'], [4, '12:00', '20:00'], [6, '10:00', '14:00']] },
    ],
    servicios: [
      { nombre: 'Limpieza facial', duracion_min: 60, precio: 25000, volver_dias: 30 },
      { nombre: 'Depilación definitiva', duracion_min: 30, precio: 30000, sena_monto: 10000, volver_dias: 30 },
      { nombre: 'Masaje descontracturante', duracion_min: 60, precio: 28000, buffer_min: 10 },
      { nombre: 'Lifting de pestañas', duracion_min: 60, precio: 22000, volver_dias: 45 },
    ],
  },
};

const NOMBRES = ['Juan Pérez', 'María González', 'Lucas Fernández', 'Sofía Rodríguez', 'Mateo López', 'Valentina Martínez', 'Santiago García', 'Camila Sánchez',
  'Benjamín Romero', 'Martina Díaz', 'Joaquín Álvarez', 'Lucía Torres', 'Tomás Ruiz', 'Emilia Flores', 'Facundo Acosta', 'Julieta Benítez', 'Agustín Medina',
  'Catalina Herrera', 'Thiago Aguirre', 'Florencia Castro', 'Franco Molina', 'Abril Ortiz', 'Nicolás Silva', 'Paula Núñez', 'Ignacio Rojas', 'Delfina Suárez'];

function azar(semilla) {
  let s = semilla >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

async function limpiar() {
  for (const t of ['ag_cola', 'ag_espera', 'ag_turnos', 'ag_servicio_profesional', 'ag_horarios', 'ag_bloqueos', 'ag_integraciones', 'ag_servicios', 'ag_profesionales', 'ag_clientes']) {
    await pool.query(`DELETE FROM ${t}`);
  }
}

/** Arma la demo del rubro en el tenant actual. */
async function sembrar(rubro, { semilla = 7 } = {}) {
  const demo = DEMOS[rubro];
  if (!demo) throw new Error(`No hay demo para "${rubro}" (${Object.keys(DEMOS).join(', ')})`);
  await limpiar();
  const rnd = azar(semilla);
  await config.guardar('negocio', { es_salud: false, ...demo.negocio });
  await config.guardar('bot', demo.bot);
  await config.guardar('reglas', { recordatorio_24: true, recordatorio_2: rubro === 'consultorio', anticipacion_min_horas: 1 });
  await config.guardar('alta', { completa: true, paso: 'listo' });
  const servs = [];
  for (const [i, s] of demo.servicios.entries()) servs.push(await catalogo.guardarServicio({ ...s, orden: i }));
  const profs = [];
  for (const p of demo.profesionales) {
    profs.push(await catalogo.guardarProfesional({
      nombre: p.nombre, horarios: p.horario.map(([dia, desde, hasta]) => ({ dia, desde, hasta })), servicios: servs.map((s) => s.id),
    }));
  }
  const clientes = [];
  for (const [i, nombre] of NOMBRES.entries()) {
    const tel = `54911000190${String(i).padStart(2, '0')}`;
    const [r] = await pool.execute('INSERT INTO ag_clientes (nombre, telefono, es_prueba) VALUES (?, ?, 0)', [nombre, tel]);
    clientes.push(r.insertId);
  }

  const hoy = T.hoy();
  const ahora = T.ahoraMs();
  let n = 0;
  for (let dd = -28; dd <= 14; dd++) {
    const fecha = T.sumarDias(hoy, dd);
    const dow = T.diaSemana(fecha);
    if (require('./feriados').nacional(fecha)) continue;
    for (const p of profs) {
      for (const h of p.horarios.filter((x) => x.dia === dow)) {
        let m = T.minutos(h.desde);
        const fin = T.minutos(h.hasta);
        while (m < fin) {
          const s = servs[Math.floor(rnd() * servs.length)];
          if (m + s.duracion_min > fin) break;
          const ocupar = dd < 0 ? rnd() < 0.7 : rnd() < Math.max(0.15, 0.6 - dd * 0.04);
          if (!ocupar) { m += 30; continue; }
          const inicio = `${fecha} ${T.hhmm(m)}:00`;
          const iniMs = T.aMs(inicio);
          if (dd === 0 && iniMs < ahora + 60 * T.MIN && iniMs > ahora - 60 * T.MIN) { m += 30; continue; }
          const pasado = iniMs < ahora;
          const porBot = rnd() < 0.62;
          const r = rnd();
          let estado = 'confirmado';
          if (pasado) estado = r < 0.84 ? 'asistio' : r < 0.92 ? 'no_vino' : 'cancelado';
          else if (r < 0.06) estado = 'cancelado';
          const anticip = Math.floor(rnd() * 6) + 1;
          const creado = T.deMs(iniMs - anticip * T.DIA - Math.floor(rnd() * 8) * 60 * T.MIN);
          const conRecordatorio = anticip >= 2 && (pasado || iniMs - ahora < 24 * 60 * T.MIN);
          const resp = conRecordatorio ? (estado === 'cancelado' ? (rnd() < 0.5 ? 'cancelo' : 'reprogramo') : rnd() < 0.7 ? 'confirmo' : null) : null;
          await pool.execute(
            `INSERT INTO ag_turnos (cliente_id, servicio_id, profesional_id, inicio, fin, buffer_min, estado, origen, fuera_horario, precio,
                                    recordatorio_24_at, respuesta_recordatorio, cancelado_at, cancelado_por, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [clientes[Math.floor(rnd() * clientes.length)], s.id, p.id, inicio, T.deMs(iniMs + s.duracion_min * T.MIN), s.buffer_min || 0, estado,
              porBot ? 'bot' : 'manual', porBot && rnd() < 0.34 ? 1 : 0, s.precio,
              conRecordatorio ? T.deMs(iniMs - 24 * 60 * T.MIN) : null, resp,
              estado === 'cancelado' ? T.deMs(Math.min(ahora, iniMs - 6 * 60 * T.MIN)) : null, estado === 'cancelado' ? 'cliente' : null, creado]);
          n++;
          m += s.duracion_min + (s.buffer_min || 0);
        }
      }
    }
  }
  // Un par en lista de espera
  for (const i of [3, 11]) await pool.execute('INSERT INTO ag_espera (cliente_id, servicio_id) VALUES (?, ?)', [clientes[i], servs[0].id]);
  return { servicios: servs.length, profesionales: profs.length, clientes: clientes.length, turnos: n };
}

module.exports = { DEMOS, sembrar, limpiar };
