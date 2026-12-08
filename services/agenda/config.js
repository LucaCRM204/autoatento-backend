/**
 * Configuración de la agenda y del bot recepcionista (tabla ag_ajustes, una fila por bloque).
 *   reglas   anticipación, sobreturnos, cancelación, seña, recordatorios, lista de espera
 *   bot      nombre y tono del recepcionista
 *   negocio  rubro y lo que el bot puede contestar (dirección, cómo llegar, pagos, obras sociales)
 *   feriados días extra que cierra o feriados que abre
 *   alta     en qué paso quedó el asistente de alta
 */
const pool = require('../../db');

const DEFAULTS = {
  reglas: {
    anticipacion_min_horas: 2, // no se reserva con menos de esto
    anticipacion_max_dias: 60, // ni a más de esto
    sobreturnos: false, // ¿el equipo puede cargar un turno encima de otro?
    cancelar_hasta_horas: 12, // el cliente cancela o reprograma solo hasta X horas antes
    paso_min: 15, // cada cuántos minutos se ofrecen horarios
    sena_minutos: 30, // cuánto se guarda un turno con seña sin pagar
    recordatorio_24: true,
    recordatorio_2: false,
    espera_minutos: 30, // cuánto tiene el de la lista de espera para aceptar un lugar
    reanudar_bot_horas: 12, // si alguien del equipo contestó un chat, el bot vuelve después de X horas sin mensajes del equipo
  },
  bot: { nombre: 'Sofía', tono: 'vos', activo: true, saludo: '' },
  negocio: {
    rubro: null, es_salud: false, direccion: '', como_llegar: '', horario_texto: '', formas_pago: '', obras_sociales: '',
    telefono: '', extra: '',
  },
  feriados: { abre_feriados: false, cerrados: [], abiertos: [] },
  alta: { completa: false, paso: 'rubro' },
};

const LIMITES = {
  anticipacion_min_horas: [0, 720], anticipacion_max_dias: [1, 365], cancelar_hasta_horas: [0, 720], paso_min: [5, 120],
  sena_minutos: [5, 1440], espera_minutos: [5, 1440], reanudar_bot_horas: [0, 720],
};
const TEXTOS = { direccion: 300, como_llegar: 600, horario_texto: 300, formas_pago: 300, obras_sociales: 1500, telefono: 40, extra: 2000 };
const fail = (msg) => Object.assign(new Error(msg), { status: 400 });
const parse = (v) => { if (v && typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

async function get(clave, conn = pool) {
  const [[r]] = await conn.execute('SELECT valor FROM ag_ajustes WHERE clave = ?', [clave]);
  const guardado = r ? parse(r.valor) : null;
  return { ...DEFAULTS[clave], ...(guardado || {}) };
}

async function todos(conn = pool) {
  const [rows] = await conn.query('SELECT clave, valor FROM ag_ajustes');
  const out = {};
  for (const k of Object.keys(DEFAULTS)) out[k] = { ...DEFAULTS[k] };
  for (const r of rows) if (DEFAULTS[r.clave]) Object.assign(out[r.clave], parse(r.valor) || {});
  return out;
}

function validar(clave, cambios) {
  if (!DEFAULTS[clave]) throw fail('Bloque de configuración desconocido');
  if (!cambios || typeof cambios !== 'object' || Array.isArray(cambios)) throw fail('Mandá un objeto con los cambios');
  const out = {};
  for (const [k, v] of Object.entries(cambios)) {
    if (!(k in DEFAULTS[clave])) throw fail(`${clave}.${k}: campo desconocido`);
    const def = DEFAULTS[clave][k];
    if (typeof def === 'boolean') out[k] = !!v;
    else if (typeof def === 'number') {
      const n = Number(v);
      const [min, max] = LIMITES[k] || [0, 1e6];
      if (!Number.isFinite(n) || n < min || n > max) throw fail(`${k}: un número entre ${min} y ${max}`);
      out[k] = Math.round(n);
    } else if (Array.isArray(def)) {
      if (!Array.isArray(v) || v.length > 400 || v.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) throw fail(`${k}: lista de fechas YYYY-MM-DD`);
      out[k] = [...new Set(v)].sort();
    } else {
      const s = v === null || v === undefined ? '' : String(v).trim();
      const max = k === 'nombre' ? 40 : k === 'saludo' ? 300 : (TEXTOS[k] || 60);
      if (s.length > max) throw fail(`${k}: hasta ${max} caracteres`);
      if (k === 'tono' && !['vos', 'usted'].includes(s)) throw fail('El tono es "vos" o "usted"');
      if (k === 'nombre' && !s) throw fail('Poné un nombre para el recepcionista');
      if (k === 'paso' && !['rubro', 'servicios', 'equipo', 'whatsapp', 'probar', 'listo'].includes(s)) throw fail('Paso inválido');
      out[k] = k === 'rubro' && !s ? null : s;
    }
  }
  return out;
}

async function guardar(clave, cambios, conn = pool) {
  const v = validar(clave, cambios);
  const actual = await get(clave, conn);
  const nuevo = { ...actual, ...v };
  await conn.execute('INSERT INTO ag_ajustes (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', [clave, JSON.stringify(nuevo)]);
  return nuevo;
}

module.exports = { DEFAULTS, get, todos, guardar, validar };
