/**
 * Motor del Llamador IA: corre cada minuto en cada cuenta con el módulo "llamador".
 *
 *  1. Reconcilia llamadas sin aviso del proveedor (las consulta por API): nunca queda una colgada.
 *  2. Borra las grabaciones vencidas (retención de la cuenta, default 90 días).
 *  3. Para cada campaña activa, si se puede (proveedor, Registro No Llame vigente, tope de gasto,
 *     horario legal), disca hasta completar las simultáneas: cada contacto en una franja que no se
 *     usó, máximo de intentos, y chequeo final contra "no llamar más" y el Registro No Llame.
 *  4. Modo prueba de la cuenta: solo se llama a los números de prueba que cargó el superadmin.
 */
const pool = require('../../db');
const { currentTenant } = require('../../tenancy/context');
const tel = require('./telefono');
const horario = require('./horario');
const guion = require('./guion');
const cuentaLl = require('./cuenta');
const consumo = require('./consumo');
const cumplimiento = require('./cumplimiento');
const campanias = require('./campanias');
const resultado = require('./resultado');
const ajustes = require('./ajustes');
const { proveedor } = require('./proveedores');

const parse = (v, d = null) => { if (v == null) return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return d; } };
const ESPERA_ANALISIS_MS = 5 * 60 * 1000;

/** ¿La charla tuvo a una persona hablando? (si sí, se espera el análisis del proveedor) */
const huboCharla = (ev) => !ev.contestador && !ev.noAtendio && (ev.duracionSeg || 0) > 0 && /(^|\n)User:/i.test(ev.transcripcion || '');

/**
 * Procesa un evento del proveedor para una llamada nuestra (webhook o consulta).
 * forzar = procesar aunque no haya llegado el análisis (pasaron 5 minutos).
 */
async function procesarEvento(ll, ev, { forzar = false } = {}) {
  if (!ev || ll.procesada_at) {
    if (ev?.analisis && ll.procesada_at) return resultado.aplicar(ll.id, ev);
    return null;
  }
  if (ev.tipo === 'iniciada' || ev.estado === 'en_curso' || ev.estado === 'iniciando') {
    await pool.query("UPDATE ll_llamadas SET estado = 'en_curso', inicio = COALESCE(inicio, ?) WHERE id = ? AND estado IN ('iniciando','en_curso')", [ev.inicio || new Date(), ll.id]);
    return null;
  }
  if (!ev.analisis && huboCharla(ev) && !forzar) {
    await pool.query("UPDATE ll_llamadas SET estado = 'terminada', fin = ?, duracion_seg = ?, transcripcion = ?, motivo_corte = ? WHERE id = ? AND procesada_at IS NULL",
      [ev.fin || new Date(), ev.duracionSeg || 0, ev.transcripcion || null, ev.motivoCorte, ll.id]);
    return null;
  }
  return resultado.aplicar(ll.id, ev);
}

/** Llamadas sin cerrar: se consultan al proveedor. */
async function reconciliar(ahora = new Date()) {
  const [rows] = await pool.query(
    `SELECT l.*, c.max_duracion_seg FROM ll_llamadas l LEFT JOIN ll_campanias c ON c.id = l.campania_id
      WHERE l.procesada_at IS NULL AND l.estado <> 'error' AND l.created_at < ? ORDER BY l.id LIMIT 25`,
    [new Date(ahora.getTime() - 2 * 60 * 1000)]);
  let n = 0;
  for (const ll of rows) {
    if (!ll.proveedor_id) continue;
    const p = proveedor(ll.proveedor);
    if (!p.configurado()) continue;
    const ev = await p.obtener(ll.proveedor_id).catch((e) => { console.warn(`[llamador] consultar llamada #${ll.id}: ${e.message}`); return undefined; });
    if (ev === undefined) continue;
    const vieja = Date.now() - new Date(ll.created_at).getTime() > ((ll.max_duracion_seg || 600) + 20 * 60) * 1000;
    if (!ev) {
      if (vieja) { await resultado.aplicar(ll.id, { fallo: true, duracionSeg: 0, motivoCorte: 'sin_dato_del_proveedor' }); n++; }
      continue;
    }
    const finMs = ev.fin ? new Date(ev.fin).getTime() : 0;
    await procesarEvento(ll, ev, { forzar: vieja || (finMs && Date.now() - finMs > ESPERA_ANALISIS_MS) });
    n++;
  }
  return n;
}

/** Borra en el proveedor las grabaciones más viejas que la retención de la cuenta. */
async function retencion(ahora = new Date()) {
  const dias = await ajustes.retencionDias();
  const [rows] = await pool.query(
    'SELECT id, proveedor, proveedor_id FROM ll_llamadas WHERE tiene_grabacion = 1 AND created_at < ? ORDER BY id LIMIT 50',
    [new Date(ahora.getTime() - dias * 86400000)]);
  let n = 0;
  for (const r of rows) {
    try {
      const p = proveedor(r.proveedor);
      if (r.proveedor_id && p.configurado()) await p.borrarGrabacion(r.proveedor_id);
      else if (r.proveedor_id) continue;
      await pool.query('UPDATE ll_llamadas SET tiene_grabacion = 0, grabacion_borrada_at = UTC_TIMESTAMP() WHERE id = ?', [r.id]);
      n++;
    } catch (e) {
      console.warn(`[llamador] borrar grabación #${r.id}: ${e.message}`);
    }
  }
  return n;
}

/**
 * Disca a un contacto (lo reservó el que llama). Devuelve la fila de ll_llamadas.
 * prueba = llamada de prueba (número de prueba de la cuenta).
 */
async function discar({ campania, contacto, cuenta, prueba = false, franja = null }) {
  const p = proveedor(campania.proveedor || cuenta.proveedor);
  const desde = campania.numero_saliente || cuenta.numeros_salientes[0];
  const [r] = await pool.query(
    'INSERT INTO ll_llamadas (campania_id, contacto_id, intento, proveedor, telefono, desde_numero, es_prueba) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [campania.id, contacto.id || null, contacto.intentos || 1, campania.proveedor || cuenta.proveedor, contacto.telefono, desde, prueba ? 1 : 0]);
  const llamadaId = r.insertId;
  try {
    const c = await campanias.asegurarAgente(campania);
    const { id } = await p.llamar({
      agente: c.proveedor_agente, desde: tel.e164(desde), a: tel.e164(contacto.telefono),
      variables: guion.variables(contacto), metadata: { tenant: currentTenant().slug, llamada: String(llamadaId), campania: String(campania.id), franja: franja || '' },
    });
    await pool.query('UPDATE ll_llamadas SET proveedor_id = ? WHERE id = ?', [id, llamadaId]);
    return { id: llamadaId, proveedor_id: id };
  } catch (e) {
    await pool.query("UPDATE ll_llamadas SET estado = 'error', resultado = 'error', motivo_corte = ?, procesada_at = UTC_TIMESTAMP() WHERE id = ?",
      [String(e.message).slice(0, 60), llamadaId]);
    throw Object.assign(e, { llamadaId });
  }
}

/** Un ciclo del motor en la cuenta del contexto. */
async function ciclo({ ahora = new Date() } = {}) {
  const t = currentTenant();
  const cuenta = cuentaLl.leer(t);
  const out = { reconciliadas: 0, grabaciones_borradas: 0, discadas: 0, motivo: null };
  out.reconciliadas = await reconciliar(ahora);
  out.grabaciones_borradas = await retencion(ahora);

  const [activas] = await pool.query("SELECT * FROM ll_campanias WHERE estado = 'activa' ORDER BY id");
  if (!activas.length) return out;
  const p = proveedor(cuenta.proveedor);
  if (!p.configurado()) { out.motivo = 'proveedor sin configurar'; return out; }
  const reg = await cumplimiento.estadoRegistro();
  if (!reg.vigente) { await resultado.pausarTodas(reg.motivo); out.motivo = reg.motivo; return out; }
  const gasto = await consumo.puedeGastar(t, { cuenta, proximaSeg: Math.max(...activas.map((c) => c.max_duracion_seg)) });
  if (!gasto.ok) {
    await resultado.pausarTodas(gasto.motivo);
    if (gasto.tope) await consumo.marcarCorte(t.id);
    out.motivo = gasto.motivo;
    return out;
  }

  const [[{ n: enCursoCuenta }]] = await pool.query("SELECT COUNT(*) AS n FROM ll_llamadas WHERE estado IN ('iniciando','en_curso') AND procesada_at IS NULL AND created_at > ?",
    [new Date(ahora.getTime() - 60 * 60 * 1000)]);
  let libres = cuenta.max_simultaneas - Number(enCursoCuenta);

  for (const camp of activas) {
    if (libres <= 0) break;
    const hor = parse(camp.horario);
    const h = horario.puedeLlamar(ahora, hor, camp.max_duracion_seg);
    if (!h.ok) continue;
    const [[{ n: enCurso }]] = await pool.query("SELECT COUNT(*) AS n FROM ll_llamadas WHERE campania_id = ? AND estado IN ('iniciando','en_curso') AND procesada_at IS NULL", [camp.id]);
    let cupo = Math.min(camp.simultaneas - Number(enCurso), libres);
    if (cupo <= 0) continue;
    const [cands] = await pool.query(
      `SELECT * FROM ll_contactos WHERE campania_id = ? AND estado = 'pendiente' AND intentos < ? AND (proximo_at IS NULL OR proximo_at <= ?)
        ORDER BY proximo_at IS NULL, proximo_at, id LIMIT ?`,
      [camp.id, camp.max_intentos, ahora, Math.max(cupo * 4, 10)]);
    for (const c of cands) {
      if (cupo <= 0 || libres <= 0) break;
      if (cuenta.modo_prueba && !cuenta.numeros_prueba.includes(c.telefono)) continue;
      const usadas = parse(c.franjas, []) || [];
      if (usadas.includes(h.franja)) {
        // Reintento en una franja distinta
        const prox = horario.proximoIntento({ desde: ahora, ultimo: c.ultimo_at, usadas, horario: hor, maxDuracionSeg: camp.max_duracion_seg });
        await pool.query("UPDATE ll_contactos SET proximo_at = ?, estado = IF(? IS NULL, 'terminado', estado) WHERE id = ?", [prox, prox, c.id]);
        continue;
      }
      const ok = await cumplimiento.puedeLlamarA(c.telefono);
      if (!ok.ok) {
        await pool.query("UPDATE ll_contactos SET estado = 'excluido', excluido_motivo = ?, proximo_at = NULL WHERE id = ?", [ok.motivo, c.id]);
        continue;
      }
      // Reserva atómica del contacto (si hay dos instancias, una sola lo toma)
      const [res] = await pool.query(
        "UPDATE ll_contactos SET estado = 'llamando', intentos = intentos + 1, franjas = ?, ultimo_at = ?, proximo_at = NULL WHERE id = ? AND estado = 'pendiente'",
        [JSON.stringify([...usadas, h.franja]), ahora, c.id]);
      if (!res.affectedRows) continue;
      try {
        await discar({ campania: camp, contacto: { ...c, intentos: c.intentos + 1 }, cuenta, franja: h.franja });
        out.discadas++;
        cupo--;
        libres--;
      } catch (e) {
        console.error(`[llamador] ${t.slug}: discar a ${tel.formato(c.telefono).slice(0, -4)}xxxx: ${e.message}`);
        // No cuenta como intento; se reintenta en 30 minutos. Un error de configuración (4xx) pausa la campaña.
        await pool.query("UPDATE ll_contactos SET estado = 'pendiente', intentos = intentos - 1, franjas = ?, proximo_at = ? WHERE id = ?",
          [JSON.stringify(usadas), new Date(ahora.getTime() + 30 * 60 * 1000), c.id]);
        if (e.proveedorStatus >= 400 && e.proveedorStatus < 500) {
          await campanias.pausar(camp.id, `Error del proveedor de voz: ${e.message}`.slice(0, 200));
          break;
        }
      }
    }
    // ¿Terminó? (nada pendiente ni en curso)
    const [[{ n: quedan }]] = await pool.query("SELECT COUNT(*) AS n FROM ll_contactos WHERE campania_id = ? AND estado IN ('pendiente','llamando')", [camp.id]);
    if (!Number(quedan)) await pool.query("UPDATE ll_campanias SET estado = 'terminada' WHERE id = ? AND estado = 'activa'", [camp.id]);
  }
  return out;
}

/** Llamada de prueba a un número de prueba de la cuenta (lo carga el superadmin). */
async function llamadaPrueba(campaniaId, numero) {
  const t = currentTenant();
  const cuenta = cuentaLl.leer(t);
  const n = tel.numeroLinea(numero);
  if (!n || !cuenta.numeros_prueba.includes(n)) throw Object.assign(new Error('Solo se puede llamar a un número de prueba de la cuenta (lo carga PymeAtenta)'), { status: 403 });
  const camp = await campanias.obtener(campaniaId);
  const p = proveedor(camp.proveedor || cuenta.proveedor);
  if (!p.configurado()) throw Object.assign(new Error('El proveedor de voz no está configurado'), { status: 409 });
  if (!(camp.numero_saliente || cuenta.numeros_salientes[0])) throw Object.assign(new Error('No hay número saliente habilitado'), { status: 409 });
  const gasto = await consumo.puedeGastar(t, { cuenta, proximaSeg: camp.max_duracion_seg });
  if (!gasto.ok) throw Object.assign(new Error(gasto.motivo), { status: 409 });
  const ok = await cumplimiento.puedeLlamarA(n);
  if (!ok.ok) throw Object.assign(new Error(ok.motivo === 'no_llamar' ? 'Ese número pidió que no lo llamen más' : 'Ese número está en el Registro No Llame'), { status: 409 });
  const h = horario.puedeLlamar(new Date(), parse(camp.horario), camp.max_duracion_seg);
  if (!h.ok) throw Object.assign(new Error(h.motivo), { status: 409 });
  return discar({ campania: camp, contacto: { id: null, telefono: n, nombre: 'Prueba', contexto: { consulta: 'una prueba del Llamador IA' }, intentos: 1 }, cuenta, prueba: true, franja: h.franja });
}

module.exports = { ciclo, reconciliar, retencion, discar, procesarEvento, llamadaPrueba, huboCharla };
