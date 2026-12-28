/**
 * Guardia de los seis CRMs que pasaron el 26/12/2026. Corre en el servidor: no depende de ninguna PC ni sesión abierta.
 *   cada 5 min   leads que siguen entrando a los CRMs viejos para alguien que ya pasó: al nuevo, con aviso al vendedor
 *   cada 5 min   quien pide Volkswagen por los números …1666 y …9096 va a ALRA (services/pase/vw.js)
 *   cada 5 min   primer lead real de cada CRM
 *   una vez      TAREAS: a su hora, con reintentos y sin repetirse aunque el servidor se reinicie
 * Resultados en ajustes (estado_guardia, estado_tarea_*, estado_sincro_*, estado_ingreso_*) y en Panel → Avisos.
 * Se apaga con GUARDIA=0.
 */
const estado = require('./estadoSistema');
const avisos = require('./avisos');
const { getControlPool } = require('../tenancy/control');
const registry = require('../tenancy/registry');
const { runWithTenant } = require('../tenancy/context');
const origen = require('./pase/origen');
const sincro = require('./pase/sincro');
const vw = require('./pase/vw');

const MIN = 60 * 1000;
const limpio = (e) => String(e?.message || e).replace(/mysql:\S+/g, '***').slice(0, 300);
const RESPALDO = ['leads', 'ventas_scoring', 'pase_mapa', 'recordatorios'];

/** Copia de lo que la sincronización puede cambiar, dentro de la misma base (una sola vez). */
async function respaldar(slug) {
  const c = await origen.conectar(registry.dbUrlOf(await registry.getBySlug(slug)));
  try {
    for (const t of RESPALDO) {
      if (!await origen.hayTabla(c, t) || await origen.hayTabla(c, `_bk2812_${t}`)) continue;
      await c.query(`CREATE TABLE _bk2812_${t} AS SELECT * FROM ${t}`);
      const [[r]] = await c.query(`SELECT (SELECT COUNT(*) FROM ${t}) a, (SELECT COUNT(*) FROM _bk2812_${t}) b`);
      if (Number(r.b) < Number(r.a) - 20) throw new Error(`el respaldo de ${t} quedó incompleto`);
    }
  } finally { await c.end().catch(() => {}); }
}

const cuenta = (r) => r.origenes.reduce((a, o) => ({ creados: a.creados + o.leads.creados, actualizados: a.actualizados + o.leads.actualizados, vale_el_nuevo: a.vale_el_nuevo + o.leads.cambiados_en_nuevo,
  notas: a.notas + (o.filas.notas_internas || 0), scoring: a.scoring + (o.filas.ventas_scoring || 0) + (o.ventas || 0) }), { creados: 0, actualizados: 0, vale_el_nuevo: 0, notas: 0, scoring: 0 });

/** 28/12 a las 20:00: trae lo hecho en los viejos y después cierra el ingreso de quienes pasaron. */
async function sincronizarYCerrar(previo = {}) {
  const res = { crms: { ...previo.crms }, ingreso: { ...previo.ingreso } };
  for (const s of sincro.CRMS) {
    if (res.crms[s]?.ok) continue;
    try {
      await respaldar(s);
      const r = await sincro.sincronizar(s);
      let det = { origenes: r.origenes };
      if (JSON.stringify(det).length > 40000) det = { recortado: true, origenes: r.origenes.map((o) => ({ ...o, registro: o.registro.map(({ antes, ...x }) => x).slice(0, 300), fuera: o.fuera.slice(0, 100) })) };
      await estado.guardar(`sincro_${s}`, det);
      res.crms[s] = { ok: true, ...cuenta(r) };
    } catch (e) { res.crms[s] = { ok: false, error: limpio(e) }; }
  }
  // Un CRM viejo se cierra recién cuando terminó todo lo que salía de él
  const salen = { fiat: ['fiat'], peugeot: ['peugeot'], pergamino: ['pergamino'], goldplan: ['motos', 'goldplan', 'alra'], alra: ['alra'] };
  for (const [k, crms] of Object.entries(salen)) {
    if (res.ingreso[k]?.ok || !crms.every((s) => res.crms[s]?.ok)) continue;
    try {
      const { cerrar, quedan } = await sincro.aCerrar(k);
      await estado.guardar(`ingreso_${k}`, { cerrar: cerrar.map(({ id, nombre, rol }) => ({ id, nombre, rol })), quedan: quedan.map(({ id, nombre, por }) => ({ id, nombre, por })) });
      await origen.ingreso(k, cerrar.map((x) => x.id));
      const mal = (await sincro.aCerrar(k)).cerrar.filter((x) => !x.cerrado);
      if (mal.length) throw new Error(`${mal.length} siguen con ingreso`);
      res.ingreso[k] = { ok: true, cerrados: cerrar.length, quedan: quedan.length };
    } catch (e) { res.ingreso[k] = { ok: false, error: limpio(e) }; }
  }
  res.ok = sincro.CRMS.every((s) => res.crms[s]?.ok) && Object.keys(salen).every((k) => res.ingreso[k]?.ok);
  // Lo que hayan hecho mientras corría
  if (res.ok && !previo.repaso) { for (const s of sincro.CRMS) await sincro.sincronizar(s).then((r) => estado.guardar(`sincro2_${s}`, { origenes: r.origenes.map((o) => ({ ...o, registro: o.registro.slice(0, 100), fuera: o.fuera.slice(0, 50) })) })).catch((e) => { res.repaso_error = limpio(e); }); res.repaso = true; }
  return res;
}

/** Las noches siguientes: quien ya tenía el CRM viejo abierto puede seguir hasta que venza su sesión (7 días). Solo sincroniza: no vuelve a cerrar a quien se le haya reabierto. */
async function sincronizarNoche(previo, nombre, crms = sincro.CRMS) {
  const res = { crms: { ...previo.crms } };
  for (const s of crms) {
    if (res.crms[s]?.ok) continue;
    try {
      const r = await sincro.sincronizar(s);
      await estado.guardar(`${nombre}_${s}`, { origenes: r.origenes.map((o) => ({ ...o, registro: o.registro.slice(0, 150), fuera: o.fuera.slice(0, 80) })) });
      res.crms[s] = { ok: true, ...cuenta(r) };
    } catch (e) { res.crms[s] = { ok: false, error: limpio(e) }; }
  }
  return { ...res, ok: crms.every((s) => res.crms[s]?.ok) };
}

const NOCHES = ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03', '2027-01-04']; // 20:00 de Argentina
const TAREAS = [{ nombre: 'sincro_2812', a: Date.parse('2026-12-28T23:00:00Z'), titulo: 'Sincronización con los CRMs viejos y cierre de ingresos', fn: sincronizarYCerrar },
  ...NOCHES.map((d) => ({ nombre: `sincro_${d}`, a: Date.parse(`${d}T23:00:00Z`), titulo: `Sincronización de la noche del ${d.slice(8)}/${d.slice(5, 7)}`, fn: sincronizarNoche }))];

/** Corre lo que ya le llegó la hora. El candado evita que dos copias del servidor lo hagan a la vez durante un deploy. */
async function tareas(ahora = Date.now(), lista = TAREAS) {
  for (const t of lista) {
    if (ahora < t.a) continue;
    const c = await getControlPool().getConnection();
    try {
      const [[k]] = await c.query("SELECT GET_LOCK(?, 0) ok", [`guardia:${t.nombre}`]);
      if (Number(k.ok) !== 1) continue;
      try {
        const e = (await estado.leer(`tarea_${t.nombre}`)) || { intentos: 0 };
        if (e.estado === 'hecha' || e.intentos >= 5 || (e.ultimo && ahora - e.ultimo < 5 * MIN)) continue;
        const base = { intentos: e.intentos + 1, ultimo: ahora };
        await estado.guardar(`tarea_${t.nombre}`, { ...base, estado: 'corriendo', resultado: e.resultado });
        let r; try { r = await t.fn(e.resultado || {}, t.nombre); } catch (x) { r = { ...e.resultado, ok: false, error: limpio(x) }; }
        await estado.guardar(`tarea_${t.nombre}`, { ...base, estado: r.ok ? 'hecha' : 'error', resultado: r });
        console.log(`[guardia] ${t.nombre}: ${r.ok ? 'hecha' : 'con errores'} ${JSON.stringify(r).slice(0, 1500)}`);
        if (r.ok || base.intentos >= 5) await avisos.crear({ tipo: 'guardia', nivel: r.ok ? 'info' : 'critico', titulo: `${t.titulo}: ${r.ok ? 'terminó bien' : 'quedó con errores'}`, detalle: r }).catch((x) => console.error('[guardia]', limpio(x)));
      } finally { await c.query('SELECT RELEASE_LOCK(?)', [`guardia:${t.nombre}`]); }
    } finally { c.release(); }
  }
}

/** Primer lead real (no de prueba ni traído del viejo) de cada CRM desde el pase. */
async function primeros(previo) {
  const out = { ...previo };
  for (const s of sincro.CRMS) {
    if (out[s]) continue;
    const t = await registry.getBySlug(s);
    const l = await runWithTenant(t, async () => (await require('../db').query(
      `SELECT l.id, l.modelo, l.fuente, l.assigned_to, l.created_at FROM leads l WHERE l.created_at >= ? AND COALESCE(l.es_prueba, 0) = 0
          AND NOT EXISTS (SELECT 1 FROM pase_mapa m WHERE m.tabla = 'leads' AND m.destino_id = l.id) ORDER BY l.id LIMIT 1`, [sincro.CORTE[s]]))[0][0]);
    if (!l) continue;
    out[s] = l.id;
    if (previo) await avisos.crear({ tenantId: t.id, tipo: 'guardia', nivel: 'info', titulo: `Entró el primer lead real de ${t.nombre}`, detalle: l }).catch(() => {});
  }
  return out;
}

let corriendo = false;
async function vuelta() {
  if (corriendo) return null;
  corriendo = true;
  try {
    await tareas();
    const previo = await estado.leer('guardia');
    const r = { rescatados: previo?.rescatados || 0, errores: {}, ultimos: previo?.ultimos || [], fuera: {} };
    const desde = new Date(Date.now() - 3 * 24 * 60 * MIN).toISOString().slice(0, 19).replace('T', ' ');
    let a = {};
    r.vw = previo?.vw || [];
    try {
      a = await vw.derivar(desde > sincro.CORTE.goldplan ? desde : sincro.CORTE.goldplan);
      for (const l of a.derivados) { r.vw = [{ ...l, cuando: new Date().toISOString() }, ...r.vw].slice(0, 30); console.log(`[guardia] VW por el ${l.linea}: ${l.origen} #${l.viejo} -> ALRA #${l.id}`); }
    } catch (e) { r.errores.vw = limpio(e); }
    for (const s of sincro.CRMS) {
      try {
        const fuera = [];
        const x = await sincro.rescatar(s, desde > sincro.CORTE[s] ? desde : sincro.CORTE[s], fuera, { saltar: s === 'goldplan' ? a.saltar : null, marcas: s === 'goldplan' ? a.marcas : null });
        r.rescatados += x.length;
        if (fuera.length) r.fuera[s] = fuera.slice(0, 30);
        for (const l of fuera) await avisos.crear({ tipo: 'guardia', nivel: 'alerta', titulo: `Lead en el CRM viejo de una marca que ${s} no trabaja`, detalle: l, clave: `fuera-${s}-${l.origen}-${l.viejo}` }).catch(() => {});
        for (const l of x) { r.ultimos = [{ crm: s, ...l, cuando: new Date().toISOString() }, ...r.ultimos].slice(0, 30); console.log(`[guardia] ${s}: lead ${l.origen} #${l.viejo} -> #${l.id}`); }
      } catch (e) { r.errores[s] = limpio(e); }
    }
    r.primeros = await primeros(previo?.primeros).catch((e) => { r.errores.primeros = limpio(e); return previo?.primeros; });
    await estado.guardar('guardia', r);
    // Falla sostenida: un aviso al empezar, no uno por vuelta
    const n = Object.keys(r.errores).length; const antes = Object.keys(previo?.errores || {}).length;
    if (n) console.error('[guardia]', JSON.stringify(r.errores));
    if (n && antes && !previo.avisado) { await avisos.crear({ tipo: 'guardia', nivel: 'critico', titulo: 'La guardia no puede leer algún CRM', detalle: r.errores }).catch(() => {}); await estado.guardar('guardia', { ...r, avisado: true }); } else if (n && previo?.avisado) await estado.guardar('guardia', { ...r, avisado: true });
    return r;
  } catch (e) { console.error('[guardia]', limpio(e)); return null; } finally { corriendo = false; }
}

function iniciar() {
  if (process.env.GUARDIA === '0') return;
  setTimeout(vuelta, 60 * 1000).unref();
  setInterval(vuelta, 5 * MIN).unref();
  setInterval(() => tareas().catch((e) => console.error('[guardia]', limpio(e))), MIN).unref(); // a su hora, sin esperar la vuelta
  console.log('[guardia] activa');
}

module.exports = { iniciar, vuelta, tareas, primeros, sincronizarYCerrar, sincronizarNoche, TAREAS };
