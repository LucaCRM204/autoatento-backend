/**
 * Datos de ejemplo por rubro para mostrar el CRM (tenant demo, ventas).
 *
 *   sembrarDemo(dbUrl, rubro, { reemplazar })
 *
 * Solo INSERTA leads, notas internas y recordatorios. Nunca borra datos
 * reales: con `reemplazar` borra únicamente los leads que cargó antes este
 * mismo script (marcados con campos._demo) y sus notas/recordatorios.
 * Los leads se reparten entre los usuarios activos del tenant (vendedores si
 * hay; si no, el resto).
 */
const mysql = require('mysql2/promise');
const rubros = require('../../rubros');

/** [nombre, estado, etiqueta, fuente, campos, nota]. Los campos con columna (modelo, formaPago, ...) van a su columna. */
const DATOS = {
  concesionaria: [
    ['Martín Gómez', 'nuevo', 'caliente', 'whatsapp', { modelo: 'Cronos Drive 1.3', formaPago: 'Financiado' }, 'Pregunta por la financiación en 48 cuotas.'],
    ['Lucía Fernández', 'contactado', 'tibio', 'web', { modelo: 'Pulse Impetus', formaPago: 'Contado', infoUsado: 'Gol Trend 2016, 90.000 km', entrega: 1 }, 'Entrega usado, quiere tasación.'],
    ['Diego Ramírez', 'interesado', 'caliente', 'instagram', { modelo: 'Strada Volcano', formaPago: 'Plan de ahorro' }, 'Vino al salón el sábado. Le interesa el plan 70/30.'],
    ['Sofía Castro', 'negociacion', 'caliente', 'referido', { modelo: 'Toro Freedom', formaPago: 'Financiado' }, 'Pide bonificación del flete.'],
    ['Pablo Herrera', 'vendido', null, 'whatsapp', { modelo: 'Argo Drive', formaPago: 'Contado' }, 'Entrega coordinada para el viernes.'],
    ['Carla Molina', 'no_contesta_1', 'frio', 'facebook', { modelo: 'Mobi Trekking' }, 'No atiende, probar a la tarde.'],
    ['Javier Suárez', 'perdido', 'frio', 'web', { modelo: 'Fiorino', formaPago: 'Leasing' }, 'Compró en otra concesionaria.'],
  ],
  inmobiliaria: [
    ['Valentina López', 'nuevo', 'caliente', 'portal', { modelo: 'Depto 3 amb. Palermo (Cód. 1203)', operacion: 'Compra', tipo_propiedad: 'Departamento', zona: 'Palermo', ambientes: 3, presupuesto: 180000 }, 'Consulta desde Zonaprop.'],
    ['Federico Díaz', 'visita_agendada', 'caliente', 'whatsapp', { modelo: 'Casa en Banfield (Cód. 877)', operacion: 'Compra', tipo_propiedad: 'Casa', zona: 'Banfield', ambientes: 4, presupuesto: 150000, formaPago: 'Crédito hipotecario' }, 'Visita el jueves 18 h.'],
    ['Camila Torres', 'contactado', 'tibio', 'instagram', { modelo: 'Monoambiente Centro', operacion: 'Alquiler', tipo_propiedad: 'Departamento', zona: 'Centro', ambientes: 1, presupuesto: 450000 }, 'Busca para marzo, tiene garantía propietaria.'],
    ['Nicolás Romero', 'visito', 'tibio', 'cartel', { modelo: 'PH Villa Urquiza', operacion: 'Compra', tipo_propiedad: 'PH', zona: 'Villa Urquiza', ambientes: 3, presupuesto: 135000, formaPago: 'Permuta' }, 'Le gustó, pero quiere permutar su depto.'],
    ['Agustina Ruiz', 'reserva', 'caliente', 'referido', { modelo: 'Local Av. Cabildo', operacion: 'Alquiler', tipo_propiedad: 'Local', zona: 'Belgrano' }, 'Dejó seña, falta la firma.'],
    ['Gonzalo Sosa', 'nuevo', 'frio', 'web', { operacion: 'Tasación', tipo_propiedad: 'Casa', zona: 'Quilmes' }, 'Quiere vender la casa de los padres.'],
    ['Florencia Acosta', 'vendido', null, 'portal', { modelo: 'Depto 2 amb. Caballito (Cód. 990)', operacion: 'Compra', tipo_propiedad: 'Departamento', zona: 'Caballito', ambientes: 2, presupuesto: 110000, formaPago: 'Contado' }, 'Escritura firmada.'],
  ],
  consultorio: [
    ['María Benítez', 'nuevo', 'caliente', 'whatsapp', { modelo: 'Limpieza dental', cobertura: 'OSDE', plan_cobertura: '210', primera_vez: true }, 'Prefiere turnos a la mañana.'],
    ['Roberto Medina', 'turno_ofrecido', 'tibio', 'web', { modelo: 'Ortodoncia (primera consulta)', cobertura: 'Particular', primera_vez: true }, 'Se le ofrecieron martes y jueves.'],
    ['Ana Giménez', 'turno_agendado', 'caliente', 'instagram', { modelo: 'Blanqueamiento', cobertura: 'Swiss Medical', profesional: 'Dra. Pérez', fecha_turno: '__en_3_dias__' }, 'Confirmó por WhatsApp.'],
    ['Esteban Ríos', 'ausente', 'tibio', 'whatsapp', { modelo: 'Control', cobertura: 'Galeno', profesional: 'Dr. Luna', primera_vez: false }, 'No vino al turno, reprogramar.'],
    ['Paula Vega', 'vendido', null, 'referido', { modelo: 'Implante', cobertura: 'Particular', profesional: 'Dra. Pérez', primera_vez: false }, 'Asistió. Próximo control en 30 días.'],
    ['Hernán Ortiz', 'no_contesta_1', 'frio', 'facebook', { modelo: 'Kinesiología', cobertura: 'IOMA' }, 'Dejó consulta en Facebook, no contesta.'],
  ],
  comercio: [
    ['Ferretería El Tornillo', 'nuevo', 'caliente', 'whatsapp', { modelo: 'Pintura látex 20 L', tipo_cliente: 'Revendedor', cantidad: 30, monto_estimado: 1450000, entrega_envio: 'Envío', cuit: '30-71234567-8' }, 'Pide precio por bulto.'],
    ['Laura Peralta', 'contactado', 'tibio', 'mercadolibre', { modelo: 'Taladro percutor', tipo_cliente: 'Consumidor final', cantidad: 1, monto_estimado: 95000, formaPago: 'Tarjeta', entrega_envio: 'Retira' }, 'Pregunta si hay stock en el local.'],
    ['Constructora Norte SRL', 'presupuesto_enviado', 'caliente', 'referido', { modelo: 'Cemento x 50 kg', tipo_cliente: 'Empresa', cantidad: 200, monto_estimado: 2600000, formaPago: 'Cuenta corriente', entrega_envio: 'Envío', cuit: '30-70987654-3' }, 'Presupuesto enviado el lunes.'],
    ['Kiosco Don José', 'negociacion', 'tibio', 'local', { modelo: 'Golosinas surtidas', tipo_cliente: 'Mayorista', cantidad: 50, monto_estimado: 380000, formaPago: 'Transferencia', entrega_envio: 'A coordinar' }, 'Pide 5% de descuento por pago anticipado.'],
    ['Mariano Silva', 'vendido', null, 'instagram', { modelo: 'Juego de llaves', tipo_cliente: 'Consumidor final', cantidad: 1, monto_estimado: 42000, formaPago: 'Efectivo', entrega_envio: 'Retira' }, 'Retiró en el local.'],
    ['Almacén La Esquina', 'rellamado', 'frio', 'web', { modelo: 'Reposición mensual', tipo_cliente: 'Revendedor' }, 'Llamar a principio de mes para la reposición.'],
  ],
  servicios: [
    ['Andrea Navarro', 'nuevo', 'caliente', 'web', { modelo: 'Liquidación de sueldos', empresa: 'Navarro Textil', rubro_cliente: 'Textil', modalidad: 'Abono mensual', email: 'andrea@ejemplo.com' }, 'Tiene 25 empleados.'],
    ['Tomás Aguirre', 'reunion', 'caliente', 'linkedin', { modelo: 'Constitución de SAS', empresa: 'Startup Aguirre', rubro_cliente: 'Software', honorarios: 350000, modalidad: 'Por proyecto' }, 'Reunión el miércoles 10 h.'],
    ['Gabriela Ponce', 'propuesta', 'tibio', 'referido', { modelo: 'Asesoramiento impositivo', empresa: 'Ponce y Asoc.', rubro_cliente: 'Gastronomía', honorarios: 180000, modalidad: 'Abono mensual' }, 'Propuesta enviada, la revisa con su socio.'],
    ['Ricardo Luna', 'contactado', 'tibio', 'whatsapp', { modelo: 'Sucesión', rubro_cliente: 'Particular', modalidad: 'A definir' }, 'Pidió presupuesto estimado.'],
    ['Inés Cabrera', 'vendido', null, 'linkedin', { modelo: 'Auditoría anual', empresa: 'Cabrera Logística', rubro_cliente: 'Logística', honorarios: 900000, modalidad: 'Por proyecto' }, 'Firmó la propuesta.'],
    ['Daniel Ferreyra', 'perdido', 'frio', 'web', { modelo: 'Monotributo', modalidad: 'Abono mensual' }, 'Eligió otro estudio por precio.'],
  ],
};

const RUBROS_DEMO = Object.keys(DATOS);

/** Fecha local (YYYY-MM-DD) dentro de N días. */
const enDias = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

/** Separa los campos con columna propia de los que van a leads.campos. */
function repartirCampos(plantilla, campos) {
  const columnas = {};
  const extra = {};
  for (const [k, v] of Object.entries(campos)) {
    const def = plantilla.campos.find((c) => c.key === k);
    if (!def) throw new Error(`demo ${plantilla.nombre}: el campo "${k}" no existe en la plantilla`);
    const valor = v === '__en_3_dias__' ? enDias(3) : v;
    if (def.columna) columnas[def.columna] = valor;
    else extra[k] = valor;
  }
  return { columnas, extra };
}

/** Valida que los datos de un rubro usen etapas, etiquetas, fuentes y campos de su plantilla. */
function validarDatos(rubro) {
  const p = rubros.plantilla(rubro);
  const etapas = new Set(p.etapas.map((e) => e.key));
  const etiquetas = new Set(p.etiquetas.map((e) => e.key));
  const fuentes = new Set(p.fuentes.map((f) => f.key));
  for (const [nombre, estado, etiqueta, fuente, campos] of DATOS[rubro]) {
    if (!etapas.has(estado)) throw new Error(`demo ${rubro}/${nombre}: etapa "${estado}" no existe`);
    if (etiqueta && !etiquetas.has(etiqueta)) throw new Error(`demo ${rubro}/${nombre}: etiqueta "${etiqueta}" no existe`);
    if (!fuentes.has(fuente)) throw new Error(`demo ${rubro}/${nombre}: fuente "${fuente}" no existe`);
    repartirCampos(p, campos);
  }
  return p;
}

async function sembrarDemo(dbUrl, rubro, { reemplazar = false } = {}) {
  if (!DATOS[rubro]) throw new Error(`Rubro sin datos demo: ${rubro} (hay: ${RUBROS_DEMO.join(', ')})`);
  const plantilla = validarDatos(rubro);
  const c = await mysql.createConnection({ uri: dbUrl });
  try {
    if (reemplazar) {
      const [viejos] = await c.query("SELECT id FROM leads WHERE JSON_EXTRACT(campos, '$._demo') IS NOT NULL");
      const ids = viejos.map((r) => r.id);
      if (ids.length) {
        await c.query('DELETE FROM notas_internas WHERE lead_id IN (?)', [ids]);
        await c.query('DELETE FROM recordatorios WHERE lead_id IN (?)', [ids]);
        await c.query('DELETE FROM leads WHERE id IN (?)', [ids]);
        // Propuestas del Agente IA sobre esos leads: se descartan sin ejecutar
        await c.query("UPDATE agent_actions SET status = 'rejected', decided_at = NOW(), decision_note = 'Descartada automáticamente: Lead eliminado' WHERE status = 'pending' AND lead_id IN (?)", [ids]).catch(() => {});
        await c.query("UPDATE agent_events SET status = 'skipped', error = 'Descartada automáticamente: Lead eliminado', processed_at = NOW() WHERE status = 'pending' AND lead_id IN (?)", [ids]).catch(() => {});
      }
    }
    const [usuarios] = await c.query("SELECT id, name, role FROM users WHERE active = 1 ORDER BY id");
    if (!usuarios.length) throw new Error('El tenant no tiene usuarios activos');
    const vendedores = usuarios.filter((u) => u.role === 'vendedor');
    const asignables = vendedores.length ? vendedores : usuarios;
    const autor = usuarios.find((u) => u.role === 'owner') || usuarios[0];

    const creados = [];
    for (const [i, [nombre, estado, etiqueta, fuente, campos, nota]] of DATOS[rubro].entries()) {
      const { columnas, extra } = repartirCampos(plantilla, campos);
      const vend = asignables[i % asignables.length];
      const cols = ['nombre', 'telefono', 'estado', 'etiqueta', 'fuente', 'campos', 'notas', 'assigned_to', 'created_by', 'created_at', 'assigned_at', ...Object.keys(columnas)];
      const vals = [nombre, `11${String(55500000 + i * 1111).padStart(8, '0')}`, estado, etiqueta, fuente,
        JSON.stringify({ ...extra, _demo: rubro }), nota, vend.id, autor.id,
        new Date(Date.now() - (DATOS[rubro].length - i) * 86400000), new Date(), ...Object.values(columnas)];
      const [r] = await c.query(
        `INSERT INTO leads (${cols.map((k) => `\`${k}\``).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, vals);
      creados.push(r.insertId);
      await c.execute('INSERT INTO notas_internas (lead_id, texto, usuario, user_id) VALUES (?, ?, ?, ?)', [r.insertId, nota, vend.name, vend.id]);
      if (i < 2) {
        await c.execute('INSERT INTO recordatorios (lead_id, fecha, hora, descripcion, created_by) VALUES (?, ?, ?, ?, ?)',
          [r.insertId, enDias(i + 1), '10:00:00', `Seguimiento de ${nombre}`, vend.id]);
      }
    }
    return { rubro, leads: creados.length, ids: creados };
  } finally {
    await c.end();
  }
}

module.exports = { sembrarDemo, validarDatos, DATOS, RUBROS_DEMO };
