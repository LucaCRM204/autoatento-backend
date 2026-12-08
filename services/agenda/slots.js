/**
 * Horarios libres. Un turno ocupa [inicio, fin + tiempo entre turnos) de su profesional.
 * Un horario es ofrecible si:
 *   - está dentro de una franja del profesional ese día de la semana (y el turno entero entra),
 *   - el día no es feriado (salvo que el negocio abra) ni cae en un bloqueo/vacaciones/cierre,
 *   - no se pisa con otro turno (pendiente de seña o confirmado; los cancelados liberan),
 *   - no se pisa con un evento de su Google Calendar (si lo conectó),
 *   - respeta la anticipación mínima y máxima del negocio.
 * Todas las horas son locales del negocio (ver tiempo.js).
 */
const pool = require('../../db');
const T = require('./tiempo');
const config = require('./config');
const feriados = require('./feriados');
const catalogo = require('./catalogo');

const OCUPAN = "('pendiente_sena','confirmado','asistio','no_vino')";
const FRANJAS = { manana: [0, 13 * 60], tarde: [13 * 60, 19 * 60], noche: [19 * 60, 24 * 60] };

/** Intervalos ocupados [a, b) en ms por profesional entre desdeMs y hastaMs. */
async function ocupados(profIds, desdeMs, hastaMs, { excluirTurnoId = null, conn = pool } = {}) {
  const out = new Map(profIds.map((id) => [id, []]));
  if (!profIds.length) return out;
  const desde = T.deMs(desdeMs - T.DIA);
  const hasta = T.deMs(hastaMs);
  const [turnos] = await conn.query(
    `SELECT id, profesional_id, inicio, fin, buffer_min FROM ag_turnos
      WHERE profesional_id IN (?) AND estado IN ${OCUPAN} AND inicio < ? AND fin > ? ${excluirTurnoId ? 'AND id <> ?' : ''}`,
    excluirTurnoId ? [profIds, hasta, desde, excluirTurnoId] : [profIds, hasta, desde]);
  for (const t of turnos) out.get(t.profesional_id)?.push([T.aMs(t.inicio), T.aMs(t.fin) + (t.buffer_min || 0) * T.MIN, 'turno', t.id]);
  const [bloq] = await conn.query(
    'SELECT profesional_id, desde, hasta FROM ag_bloqueos WHERE (profesional_id IN (?) OR profesional_id IS NULL) AND desde < ? AND hasta > ?',
    [profIds, hasta, desde]);
  for (const b of bloq) {
    const iv = [T.aMs(b.desde), T.aMs(b.hasta), 'bloqueo'];
    if (b.profesional_id) out.get(b.profesional_id)?.push(iv);
    else for (const id of profIds) out.get(id).push(iv);
  }
  // Google Calendar (ocupado) de los profesionales que lo conectaron
  try {
    const gcal = require('./gcal');
    for (const id of profIds) for (const iv of await gcal.ocupado(id, desdeMs, hastaMs)) out.get(id).push([iv[0], iv[1], 'google']);
  } catch (e) { console.warn('[agenda] Google Calendar (ocupado):', e.message); }
  return out;
}

const pisa = (a, b, lista) => lista.some(([x, y]) => a < y && x < b);

/**
 * Horarios libres para un servicio.
 * opts: { servicioId, profesionalId?, desde? (YYYY-MM-DD), dias? (14), franja?, limite? (60), excluirTurnoId?, sinAnticipacion? }
 * Devuelve [{ inicio, profesional_id, profesional }] ordenados por hora.
 */
async function disponibles(opts, conn = pool) {
  const serv = await catalogo.servicio(opts.servicioId, conn);
  if (!serv || !serv.activo) return [];
  const [reglas, fer, profs] = await Promise.all([config.get('reglas', conn), config.get('feriados', conn), catalogo.profesionales({}, conn)]);
  let candidatos = profs.filter((p) => serv.profesionales.includes(p.id));
  if (opts.profesionalId) candidatos = candidatos.filter((p) => p.id === Number(opts.profesionalId));
  if (!candidatos.length) return [];

  const ahora = T.ahoraMs();
  const minMs = opts.sinAnticipacion ? ahora : ahora + reglas.anticipacion_min_horas * 60 * T.MIN;
  const maxMs = ahora + reglas.anticipacion_max_dias * T.DIA;
  const inicioDia = opts.desde && T.FECHA_RE.test(opts.desde) ? opts.desde : T.fechaDe(ahora);
  const dias = Math.min(Math.max(Number(opts.dias) || 14, 1), 90);
  const finRango = Math.min(T.aMs(`${T.sumarDias(inicioDia, dias)} 00:00:00`), maxMs + T.DIA);
  const desdeMs = Math.max(T.aMs(`${inicioDia} 00:00:00`), T.aMs(`${T.fechaDe(minMs)} 00:00:00`));
  const ocup = await ocupados(candidatos.map((p) => p.id), desdeMs, finRango, { excluirTurnoId: opts.excluirTurnoId, conn });
  const dur = serv.duracion_min * T.MIN;
  const buf = (serv.buffer_min || 0) * T.MIN;
  const paso = Math.max(5, reglas.paso_min) * T.MIN;
  const franja = FRANJAS[opts.franja] || null;
  const limite = Math.min(Number(opts.limite) || 60, 500);
  const out = [];

  for (let dMs = desdeMs; dMs < finRango && out.length < limite; dMs += T.DIA) {
    const fecha = T.fechaDe(dMs);
    if (feriados.cerrado(fecha, fer)) continue;
    const dow = T.diaSemana(fecha);
    const delDia = [];
    for (const p of candidatos) {
      for (const h of p.horarios.filter((x) => x.dia === dow)) {
        const a = dMs + T.minutos(h.desde) * T.MIN;
        const b = dMs + T.minutos(h.hasta) * T.MIN;
        for (let s = a; s + dur <= b; s += paso) {
          if (s < minMs || s > maxMs) continue;
          const minDelDia = (s - dMs) / T.MIN;
          if (franja && (minDelDia < franja[0] || minDelDia >= franja[1])) continue;
          if (pisa(s, s + dur + buf, ocup.get(p.id))) continue;
          delDia.push({ inicio: T.deMs(s), profesional_id: p.id, profesional: p.nombre, _orden: p.orden });
        }
      }
    }
    delDia.sort((x, y) => x.inicio.localeCompare(y.inicio) || x._orden - y._orden);
    for (const x of delDia) { delete x._orden; out.push(x); if (out.length >= limite) break; }
  }
  return out;
}

/**
 * Elige 2 o 3 opciones concretas y variadas: la primera libre, después otra en otro día o en
 * otra franja, y una tercera distinta. Sin profesional pedido, no repite el mismo horario con
 * dos profesionales distintos.
 */
function elegirOpciones(lista, n = 3) {
  const out = [];
  const horas = new Set();
  const separado = (x) => out.every((o) => o.inicio.slice(0, 10) !== x.inicio.slice(0, 10) || Math.abs(T.aMs(o.inicio) - T.aMs(x.inicio)) >= 3 * 60 * T.MIN);
  for (const x of lista) {
    if (out.length >= n) break;
    if (horas.has(x.inicio)) continue;
    if (!out.length || separado(x)) { out.push(x); horas.add(x.inicio); }
  }
  for (const x of lista) {
    if (out.length >= Math.min(n, 2)) break;
    if (!horas.has(x.inicio)) { out.push(x); horas.add(x.inicio); }
  }
  return out.sort((a, b) => a.inicio.localeCompare(b.inicio));
}

/** Conflicto para un turno puntual (lo usan crear y mover). Devuelve null o el motivo. */
async function conflicto({ profesionalId, inicio, duracionMin, bufferMin = 0, excluirTurnoId = null }, conn = pool) {
  const s = T.aMs(inicio);
  const e = s + duracionMin * T.MIN + bufferMin * T.MIN;
  const ocup = await ocupados([profesionalId], s - T.DIA, e + T.DIA, { excluirTurnoId, conn });
  const choque = (ocup.get(profesionalId) || []).find(([x, y]) => s < y && x < e);
  if (!choque) return null;
  return choque[2] === 'turno' ? 'Ese horario se pisa con otro turno' : choque[2] === 'google' ? 'Ese horario está ocupado en su Google Calendar' : 'Ese horario está bloqueado (vacaciones, ausencia o cierre)';
}

/** ¿El turno cae dentro del horario de atención del profesional (día laborable, franja, sin feriado)? */
async function dentroDeHorario({ profesionalId, inicio, duracionMin }, conn = pool) {
  const fer = await config.get('feriados', conn);
  const fecha = T.texto(inicio).slice(0, 10);
  if (feriados.cerrado(fecha, fer)) return false;
  const p = (await catalogo.profesionales({ incluirInactivos: true }, conn)).find((x) => x.id === Number(profesionalId));
  if (!p) return false;
  const a = T.minutos(T.texto(inicio).slice(11, 16));
  const b = a + duracionMin;
  return p.horarios.some((h) => h.dia === T.diaSemana(fecha) && T.minutos(h.desde) <= a && b <= T.minutos(h.hasta));
}

/** ¿Ahora está abierto el negocio? (algún profesional en franja, sin feriado). Para "turnos fuera de horario". */
async function abiertoAhora(conn = pool) {
  const ahora = T.ahoraMs();
  const fecha = T.fechaDe(ahora);
  if (feriados.cerrado(fecha, await config.get('feriados', conn))) return false;
  const min = (ahora - T.aMs(`${fecha} 00:00:00`)) / T.MIN;
  const dow = T.diaSemana(fecha);
  return (await catalogo.profesionales({}, conn)).some((p) => p.horarios.some((h) => h.dia === dow && T.minutos(h.desde) <= min && min < T.minutos(h.hasta)));
}

module.exports = { disponibles, elegirOpciones, conflicto, dentroDeHorario, abiertoAhora, ocupados, FRANJAS };
