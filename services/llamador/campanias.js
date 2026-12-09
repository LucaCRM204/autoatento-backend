/**
 * Campañas del Llamador IA: alta, edición, requisitos para arrancar, agente en el proveedor y números.
 */
const crypto = require('crypto');
const pool = require('../../db');
const { currentTenant } = require('../../tenancy/context');
const tel = require('./telefono');
const horario = require('./horario');
const guion = require('./guion');
const cuentaLl = require('./cuenta');
const consumo = require('./consumo');
const cumplimiento = require('./cumplimiento');
const { proveedor } = require('./proveedores');

const parse = (v, d = null) => { if (v == null) return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return d; } };
const err = (m, status = 400) => Object.assign(new Error(m), { status });

const API_PUBLICA = () => String(process.env.LLAMADOR_PUBLIC_URL || process.env.PUBLIC_API_URL
  || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/api` : '')).replace(/\/+$/, '');

function vista(c) {
  if (!c) return null;
  return {
    ...c, horario: horario.validar(parse(c.horario)), guion_auto: !c.guion, guion: c.guion || guion.guionAuto({ objetivo: c.objetivo, detalle: c.detalle_objetivo }),
    numero_saliente_formato: c.numero_saliente ? tel.formato(c.numero_saliente) : null, transferir_a_formato: c.transferir_a ? tel.formato(c.transferir_a) : null,
    proveedor_agente: undefined, proveedor_llm: undefined, proveedor_firma: undefined, agente_listo: !!c.proveedor_agente,
  };
}

async function obtener(id) {
  const [[c]] = await pool.query('SELECT * FROM ll_campanias WHERE id = ?', [id]);
  if (!c) throw err('No existe esa campaña', 404);
  return c;
}

/** Valida los campos editables. `cuenta` = config del superadmin (voces, números, simultáneas). */
async function validar(b, actual = {}) {
  const cuenta = cuentaLl.leer(currentTenant());
  const out = {};
  if (b.nombre !== undefined) {
    const n = String(b.nombre || '').trim();
    if (!n) throw err('Poné un nombre a la campaña');
    out.nombre = n.slice(0, 120);
  }
  if (b.objetivo !== undefined) {
    if (!guion.OBJETIVOS[b.objetivo]) throw err('Objetivo inválido');
    out.objetivo = b.objetivo;
  }
  if (b.detalle_objetivo !== undefined) out.detalle_objetivo = String(b.detalle_objetivo || '').trim().slice(0, 500) || null;
  if (b.guion !== undefined) {
    const g = b.guion == null ? '' : String(b.guion).trim();
    if (g.length > 4000) throw err('El guion puede tener hasta 4000 caracteres');
    out.guion = g || null;
  }
  if (b.voz !== undefined) {
    const v = b.voz ? String(b.voz) : null;
    if (v && cuenta.voces.length && !cuenta.voces.some((x) => x.id === v)) throw err('Esa voz no está habilitada para la cuenta');
    out.voz = v;
  }
  if (b.numero_saliente !== undefined) {
    const n = b.numero_saliente ? tel.numeroLinea(b.numero_saliente) : null;
    if (n && !cuenta.numeros_salientes.includes(n)) throw err('Ese número saliente no está habilitado para la cuenta');
    out.numero_saliente = n;
  }
  if (b.simultaneas !== undefined) {
    const s = Number(b.simultaneas);
    if (!Number.isInteger(s) || s < 1 || s > cuenta.max_simultaneas) throw err(`Llamadas simultáneas: de 1 a ${cuenta.max_simultaneas}`);
    out.simultaneas = s;
  }
  if (b.max_intentos !== undefined) {
    const s = Number(b.max_intentos);
    if (!Number.isInteger(s) || s < 1 || s > 3) throw err('Intentos por número: de 1 a 3');
    out.max_intentos = s;
  }
  if (b.max_duracion_seg !== undefined) {
    const s = Number(b.max_duracion_seg);
    if (!Number.isInteger(s) || s < 60 || s > 600) throw err('Duración máxima: de 1 a 10 minutos');
    out.max_duracion_seg = s;
  }
  if (b.contestador !== undefined) {
    if (!['cortar', 'mensaje'].includes(b.contestador)) throw err('Contestador: cortar o dejar un mensaje');
    out.contestador = b.contestador;
  }
  if (b.mensaje_contestador !== undefined) out.mensaje_contestador = String(b.mensaje_contestador || '').trim().slice(0, 300) || null;
  const contestador = out.contestador || actual.contestador;
  const mensaje = out.mensaje_contestador !== undefined ? out.mensaje_contestador : actual.mensaje_contestador;
  if (contestador === 'mensaje' && !mensaje) throw err('Escribí el mensaje corto para el contestador');
  if (b.transferir_a !== undefined) {
    const n = b.transferir_a ? tel.numeroLinea(b.transferir_a) : null;
    if (b.transferir_a && !n) throw err('Número para pasar la llamada inválido');
    out.transferir_a = n;
  }
  if (b.vendedor_id !== undefined) {
    if (b.vendedor_id) {
      const [[u]] = await pool.query('SELECT id FROM users WHERE id = ? AND active = 1', [Number(b.vendedor_id)]);
      if (!u) throw err('Ese vendedor no existe');
    }
    out.vendedor_id = b.vendedor_id ? Number(b.vendedor_id) : null;
  }
  if (b.horario !== undefined) out.horario = JSON.stringify(horario.validar(b.horario));
  return out;
}

async function crear(b, user) {
  const v = await validar({ objetivo: 'reactivar', ...b, nombre: b.nombre ?? '' });
  const cuenta = cuentaLl.leer(currentTenant());
  const fila = {
    simultaneas: 1, max_intentos: 3, max_duracion_seg: 240, contestador: 'cortar', ...v,
    numero_saliente: v.numero_saliente || cuenta.numeros_salientes[0] || null, voz: v.voz || cuenta.voces[0]?.id || null,
    proveedor: cuenta.proveedor, created_by: user?.id || null,
  };
  const cols = Object.keys(fila);
  const [r] = await pool.query(`INSERT INTO ll_campanias (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((k) => fila[k]));
  return obtener(r.insertId);
}

async function actualizar(id, b) {
  const actual = await obtener(id);
  if (actual.estado === 'terminada') throw err('La campaña ya terminó', 409);
  const v = await validar(b, actual);
  if (!Object.keys(v).length) return actual;
  await pool.query(`UPDATE ll_campanias SET ${Object.keys(v).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(v), id]);
  return obtener(id);
}

/** Lo que le falta a la campaña para poder arrancar (lista vacía = puede). */
async function requisitos(c) {
  const t = currentTenant();
  const cuenta = cuentaLl.leer(t);
  const faltan = [];
  const p = proveedor(cuenta.proveedor);
  if (!p.configurado()) faltan.push('El proveedor de voz no está configurado (lo hace PymeAtenta)');
  if (!(c.numero_saliente || cuenta.numeros_salientes[0])) faltan.push('No hay número saliente habilitado (lo carga PymeAtenta)');
  if (!API_PUBLICA()) faltan.push('Falta la URL pública del backend (PUBLIC_API_URL)');
  const gasto = await consumo.puedeGastar(t, { cuenta, proximaSeg: c.max_duracion_seg });
  if (!gasto.ok) faltan.push(gasto.motivo);
  const reg = await cumplimiento.estadoRegistro();
  if (!reg.vigente) faltan.push(reg.motivo);
  if (!c.propios_confirmado_at) faltan.push('Falta confirmar que la base es de leads propios (al subirla)');
  const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM ll_contactos WHERE campania_id = ? AND estado IN ('pendiente','llamando')", [c.id]);
  if (!n) faltan.push('No hay contactos para llamar');
  if (c.contestador === 'mensaje' && !c.mensaje_contestador) faltan.push('Falta el mensaje para el contestador');
  return faltan;
}

/** Definición del agente para el proveedor (y su huella, para re-sincronizar si cambia algo). */
function definicion(c) {
  const t = currentTenant();
  const n = guion.negocio(t);
  const def = {
    nombre: `${t.slug} · ${c.nombre}`.slice(0, 80),
    prompt: guion.prompt({ tenant: t, campania: c }),
    apertura: guion.apertura(n.nombre),
    voz: c.voz || null,
    maxDuracionSeg: c.max_duracion_seg,
    contestador: { accion: c.contestador, mensaje: c.mensaje_contestador },
    transferirA: c.transferir_a ? tel.e164(c.transferir_a) : null,
    analisis: guion.ANALISIS,
    webhookUrl: `${API_PUBLICA()}/public/llamador/webhook/${c.proveedor || 'retell'}`,
    funcionesUrl: `${API_PUBLICA()}/public/llamador/funcion/${c.proveedor || 'retell'}`,
  };
  return { def, firma: crypto.createHash('sha256').update(JSON.stringify(def)).digest('hex') };
}

/** Crea o actualiza el agente de la campaña en el proveedor si cambió algo. */
async function asegurarAgente(c) {
  const { def, firma } = definicion(c);
  if (c.proveedor_agente && c.proveedor_firma === firma) return c;
  const p = proveedor(c.proveedor || cuentaLl.leer(currentTenant()).proveedor);
  const r = await p.sincronizarAgente(def, { agente: c.proveedor_agente, llm: c.proveedor_llm });
  await pool.query('UPDATE ll_campanias SET proveedor_agente = ?, proveedor_llm = ?, proveedor_firma = ? WHERE id = ?', [r.agente, r.llm, firma, c.id]);
  return { ...c, proveedor_agente: r.agente, proveedor_llm: r.llm, proveedor_firma: firma };
}

async function activar(id) {
  const c = await obtener(id);
  if (c.estado === 'terminada') throw err('La campaña ya terminó', 409);
  const faltan = await requisitos(c);
  if (faltan.length) throw Object.assign(err(`No se puede arrancar: ${faltan.join('; ')}`, 409), { faltan });
  await asegurarAgente(c);
  await pool.query("UPDATE ll_campanias SET estado = 'activa', pausa_motivo = NULL WHERE id = ?", [id]);
  return obtener(id);
}

async function pausar(id, motivo = 'Pausada por la cuenta') {
  const c = await obtener(id);
  if (c.estado !== 'activa') return c;
  await pool.query("UPDATE ll_campanias SET estado = 'pausada', pausa_motivo = ? WHERE id = ?", [String(motivo).slice(0, 200), id]);
  return obtener(id);
}

async function terminar(id) {
  await obtener(id);
  await pool.query("UPDATE ll_campanias SET estado = 'terminada', pausa_motivo = NULL WHERE id = ?", [id]);
  await pool.query("UPDATE ll_contactos SET estado = 'terminado', proximo_at = NULL WHERE campania_id = ? AND estado = 'pendiente'", [id]);
  return obtener(id);
}

/** Métricas de una campaña (o de todas): llamados, atendidos, interesados, minutos, costo y costo por lead recuperado. */
async function metricas(id = null) {
  const w = id ? 'WHERE campania_id = ?' : '';
  const p = id ? [id] : [];
  const [[l]] = await pool.query(
    `SELECT COUNT(*) AS llamadas,
            SUM(resultado IN ('interesado','agendo','volver_a_llamar','no_interesado','no_llamar','numero_equivocado')) AS atendidas,
            SUM(resultado = 'interesado') AS interesados, SUM(resultado = 'agendo') AS agendados, SUM(resultado = 'volver_a_llamar') AS volver,
            SUM(resultado = 'no_interesado') AS no_interesados, SUM(resultado = 'no_llamar') AS no_llamar, SUM(resultado = 'numero_equivocado') AS equivocados,
            SUM(resultado = 'no_atendio') AS no_atendio, SUM(resultado = 'contestador') AS contestador, SUM(resultado = 'error') AS errores,
            SUM(estado IN ('iniciando','en_curso')) AS en_curso, COALESCE(SUM(duracion_seg), 0) AS segundos, COALESCE(SUM(costo_usd), 0) AS costo_usd
       FROM ll_llamadas ${w}`, p);
  const [[k]] = await pool.query(
    `SELECT COUNT(*) AS contactos, SUM(estado = 'pendiente') AS pendientes, SUM(estado = 'llamando') AS llamando,
            SUM(estado = 'terminado') AS terminados, SUM(estado = 'excluido') AS excluidos
       FROM ll_contactos ${w}`, p);
  const n = (x) => Number(x || 0);
  const recuperados = n(l.interesados) + n(l.agendados);
  return {
    contactos: n(k.contactos), pendientes: n(k.pendientes), llamando: n(k.llamando), terminados: n(k.terminados), excluidos: n(k.excluidos),
    llamadas: n(l.llamadas), atendidas: n(l.atendidas), interesados: n(l.interesados), agendados: n(l.agendados), volver_a_llamar: n(l.volver),
    no_interesados: n(l.no_interesados), no_llamar: n(l.no_llamar), numero_equivocado: n(l.equivocados), no_atendio: n(l.no_atendio),
    contestador: n(l.contestador), errores: n(l.errores), en_curso: n(l.en_curso),
    minutos: Math.round(n(l.segundos) / 6) / 10, costo_usd: Math.round(n(l.costo_usd) * 100) / 100,
    recuperados, costo_por_recuperado_usd: recuperados ? Math.round((n(l.costo_usd) / recuperados) * 100) / 100 : null,
  };
}

async function lista() {
  const [rows] = await pool.query('SELECT * FROM ll_campanias ORDER BY FIELD(estado, \'activa\', \'pausada\', \'borrador\', \'terminada\'), id DESC');
  return Promise.all(rows.map(async (c) => ({ ...vista(c), metricas: await metricas(c.id) })));
}

module.exports = { obtener, vista, crear, actualizar, requisitos, activar, pausar, terminar, metricas, lista, asegurarAgente, definicion, API_PUBLICA };
