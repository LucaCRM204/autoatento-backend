/**
 * Resultado de cada llamada del Llamador IA (dentro del tenant del contexto).
 *
 *  1. Clasifica: interesado, agendó, volver a llamar (con fecha), no interesado, no llamar más,
 *     número equivocado, no atendió, contestador (o error si falló el discado).
 *  2. Guarda resumen, transcripción, puntaje, costo y alertas en ll_llamadas (registro legal).
 *  3. Suma minutos y gasto de la cuenta; si llega al tope, corta todas las campañas.
 *  4. Contacto: reintento en otra franja (máx. por campaña) o terminado. "No llamar más": baja inmediata.
 *  5. CRM: crea o actualiza el lead con una nota; tarea para el vendedor si quedó interesado,
 *     agendó o pidió que lo llamen; si aceptó, sigue la charla por WhatsApp con el bot.
 * Idempotente: una llamada se procesa una sola vez (ll_llamadas.procesada_at).
 */
const pool = require('../../db');
const acceso = require('../acceso');
const { crmTenant, resolverMarca } = require('../../tenancy/settings');
const { currentTenant } = require('../../tenancy/context');
const { fuenteEntrada } = require('../../rubros');
const { ensureSchema } = require('../../agent/schema');
const { auditarSistema } = require('../../superadmin/audit');
const tel = require('./telefono');
const horario = require('./horario');
const guion = require('./guion');
const consumo = require('./consumo');
const cumplimiento = require('./cumplimiento');

const parse = (v, d = null) => { if (v == null) return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return d; } };

/** Clasificación a partir del evento normalizado del proveedor. */
function clasificar(ev) {
  if (ev.fallo && !ev.duracionSeg) return 'error';
  if (ev.contestador) return 'contestador';
  if (ev.noAtendio || (!ev.duracionSeg && !ev.transcripcion)) return 'no_atendio';
  const a = ev.analisis || {};
  if (a.pidio_no_llamar) return 'no_llamar';
  if (guion.CONVERSACION.includes(a.resultado)) return a.resultado;
  if (ev.transferida || a.pidio_persona) return 'interesado';
  // Sin análisis: si la persona habló, queda para que la mire un vendedor
  return /(^|\n)User:/i.test(ev.transcripcion || '') ? 'volver_a_llamar' : 'no_atendio';
}

/** "YYYY-MM-DD HH:MM" (hora de Argentina) -> Date, o null. */
function fechaAR(s) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(String(s || '').trim());
  if (!m) return null;
  const d = new Date(`${m[1]}T${String(m[2] || '10').padStart(2, '0')}:${m[3] || '00'}:00-03:00`);
  return Number.isNaN(d.getTime()) || d < new Date(Date.now() - 86400000) ? null : d;
}

async function dueno() {
  const uid = await require('../roles').responsable(pool);
  const u = uid ? { id: uid } : undefined;
  return u?.id || null;
}

function fuenteLlamada(crm) {
  const keys = (crm.fuentes || []).map((f) => f.key);
  for (const k of ['llamador', 'llamada', 'telefono', 'llamadas']) if (keys.includes(k)) return k;
  return fuenteEntrada(crm, 'bot');
}

/** Crea o actualiza el lead del CRM con una nota de la llamada. */
async function leadDeLlamada({ contacto, campania, llamada, resultado, resumen, puntaje, volverAt }) {
  const t = contacto.telefono;
  const [[existente]] = await pool.query(
    "SELECT * FROM leads WHERE RIGHT(REGEXP_REPLACE(COALESCE(telefono, ''), '[^0-9]', ''), 10) = ? ORDER BY id DESC LIMIT 1", [t.slice(-10)]);
  let lead = existente;
  let creado = false;
  const crm = crmTenant();
  if (!lead) {
    const ctx = parse(contacto.contexto, {}) || {};
    const asignado = campania.vendedor_id || await dueno();
    const [r] = await pool.query(
      `INSERT INTO leads (nombre, telefono, modelo, marca, estado, fuente, notas, assigned_to, created_at, assigned_at, es_prueba)
       VALUES (?, ?, ?, ?, 'nuevo', ?, ?, ?, NOW(), ${asignado ? 'NOW()' : 'NULL'}, ?)`,
      [String(contacto.nombre || '').trim().slice(0, 120) || `Llamada ${tel.formato(t)}`, t, String(ctx.consulta || 'Consultar').slice(0, 100),
        resolverMarca(undefined), fuenteLlamada(crm), `Recuperado por el Llamador IA (campaña "${campania.nombre}").`, asignado, llamada.es_prueba ? 1 : 0]);
    [[lead]] = await pool.query('SELECT * FROM leads WHERE id = ?', [r.insertId]);
    creado = true;
  }
  const agente = await ensureSchema(pool);
  const nota = [
    `📞 Llamador IA (campaña "${campania.nombre}"): ${guion.RESULTADOS[resultado] || resultado}${puntaje != null ? ` · interés ${puntaje}/100` : ''}${llamada.duracion_seg ? ` · ${Math.round(llamada.duracion_seg / 6) / 10} min` : ''}.`,
    volverAt ? `Volver a llamar: ${volverAt.toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', dateStyle: 'short', timeStyle: 'short' })}.` : '',
    resumen ? `Resumen: ${String(resumen).slice(0, 1500)}` : '',
    'Grabación y transcripción: Llamador IA → campaña → llamadas.',
  ].filter(Boolean).join('\n');
  await pool.query('INSERT INTO notas_internas (lead_id, texto, usuario, user_id) VALUES (?, ?, ?, ?)', [lead.id, nota, agente.name, agente.id]);
  acceso.emitLead(creado ? 'lead:created' : 'lead:updated', lead);
  return { lead, creado };
}

/** Tarea para el vendedor (interesado, agendó, volver a llamar). */
async function tareaVendedor({ lead, campania, resultado, resumen, volverAt }) {
  const asignado = campania.vendedor_id || lead.assigned_to || await dueno();
  if (!asignado) return null;
  const tipo = resultado === 'agendo' ? 'reunion' : 'llamada';
  const limite = volverAt || horario.proximoIntento({ desde: new Date(Date.now() + 3600 * 1000) }) || new Date(Date.now() + 86400000);
  const local = new Date(limite.getTime() - 3 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  const desc = `${{ interesado: 'Quedó interesado', agendo: 'Agendó', volver_a_llamar: 'Pidió que lo llamen' }[resultado]} en la llamada del Llamador IA (campaña "${campania.nombre}"). ${resumen ? `Resumen: ${String(resumen).slice(0, 1200)}` : ''}`.trim();
  const [r] = await pool.query(
    'INSERT INTO tareas_asignadas (lead_id, asignado_a, created_by, tipo, prioridad, fecha_limite, descripcion) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [lead.id, asignado, asignado, tipo, resultado === 'volver_a_llamar' ? 'media' : 'alta', local, desc.slice(0, 4000)]);
  await pool.query("INSERT INTO alertas (user_id, type, message, lead_id) VALUES (?, 'tarea', ?, ?)",
    [asignado, `${lead.nombre}: ${guion.RESULTADOS[resultado].toLowerCase()} en una llamada del Llamador IA`, lead.id]).catch(() => {});
  acceso.emitNotificacion?.({
    id: `tarea-${r.insertId}`, type: 'tarea', title: 'Lead recuperado por el Llamador IA', message: `${lead.nombre}: ${guion.RESULTADOS[resultado]}`,
    timestamp: new Date().toISOString(), read: false, severity: 'info', leadId: lead.id, targetUserId: asignado,
  });
  return r.insertId;
}

/** Si aceptó seguir por WhatsApp: primer mensaje del bot (la charla sigue con el bot de siempre). */
async function seguirPorWhatsApp({ contacto, resumen }) {
  const t = currentTenant();
  if (!t?.modulos?.whatsapp_bot) return { enviado: false, motivo: 'la cuenta no tiene el bot de WhatsApp' };
  const waBot = require('../waBot');
  const conv = await waBot.conversacion(contacto.telefono).catch(() => null);
  if (conv?.baja) return { enviado: false, motivo: 'pidió no recibir WhatsApp' };
  const nombre = String(contacto.nombre || '').split(/\s+/)[0];
  const negocio = guion.negocio(t).nombre;
  const texto = `Hola${nombre ? ` ${nombre}` : ''}, te escribo de ${negocio} por lo que hablamos recién por teléfono. Seguimos por acá: contame qué necesitás y te ayudo.`;
  try {
    const r = await waBot.llamarBot('post', '/enviar', { telefono: contacto.telefono, texto }, { timeout: 30000 });
    await waBot.guardarMensaje({ telefono: contacto.telefono, direccion: 'out', enviadoPor: 'bot', texto, waId: r?.wa_id || null, nombre: contacto.nombre || null });
    return { enviado: true, resumen: !!resumen };
  } catch (e) {
    return { enviado: false, motivo: e.message };
  }
}

/** Corta todas las campañas activas de la cuenta (tope de gasto, registro vencido...). */
async function pausarTodas(motivo) {
  const [r] = await pool.query("UPDATE ll_campanias SET estado = 'pausada', pausa_motivo = ? WHERE estado = 'activa'", [String(motivo).slice(0, 200)]);
  return r.affectedRows;
}

/**
 * Aplica el evento final de una llamada. ev = evento normalizado del proveedor.
 * Devuelve { resultado, nueva: boolean }.
 */
async function aplicar(llamadaId, ev) {
  const [[ll]] = await pool.query('SELECT * FROM ll_llamadas WHERE id = ?', [llamadaId]);
  if (!ll) return { resultado: null, nueva: false };
  const tenant = currentTenant();
  const resultado = clasificar(ev);
  const a = ev.analisis || {};
  const puntaje = a.puntaje != null && Number.isFinite(a.puntaje) ? Math.max(0, Math.min(100, Math.round(a.puntaje))) : null;
  const volverAt = ['volver_a_llamar', 'agendo'].includes(resultado) ? fechaAR(a.volver_fecha) : null;
  const [[campania]] = ll.campania_id ? await pool.query('SELECT * FROM ll_campanias WHERE id = ?', [ll.campania_id]) : [[null]];
  const alertas = [];
  if (ev.transcripcion && campania) {
    const agente = ev.transcripcion.split('\n').filter((l) => /^Agent:/i.test(l)).join('\n');
    const inventados = guion.revisarMontos(agente, tenant, campania);
    if (inventados.length) alertas.push(`Mencionó montos que no están en la información del negocio: ${inventados.map((m) => `$ ${m.toLocaleString('es-AR')}`).join(', ')}`);
  }
  const costo = consumo.costoLlamada({ segundos: ev.duracionSeg || 0, proveedorUsd: ev.proveedorUsd });

  // Marca atómica: si dos avisos llegan juntos, uno solo procesa
  const [m] = await pool.query(
    `UPDATE ll_llamadas SET estado = ?, resultado = ?, motivo_corte = ?, inicio = COALESCE(?, inicio), fin = COALESCE(?, fin), duracion_seg = ?,
       resumen = COALESCE(?, resumen), transcripcion = COALESCE(?, transcripcion), puntaje = ?, volver_at = ?, acepta_whatsapp = ?, transferida = ?,
       alertas = ?, tiene_grabacion = ?, costo_usd = ?, costo_real = ?, procesada_at = UTC_TIMESTAMP()
     WHERE id = ? AND procesada_at IS NULL`,
    [ev.fallo && !ev.duracionSeg ? 'error' : 'terminada', resultado, ev.motivoCorte, ev.inicio, ev.fin, ev.duracionSeg || 0, a.resumen || null, ev.transcripcion || null,
      puntaje, volverAt, a.acepta_whatsapp ? 1 : 0, ev.transferida ? 1 : 0, alertas.length ? JSON.stringify(alertas) : null, ev.tieneGrabacion ? 1 : 0,
      costo.usd, costo.real ? 1 : 0, llamadaId]);
  if (!m.affectedRows) {
    // Ya procesada: si ahora llegó el análisis (resumen, puntaje), se completa sin repetir efectos
    if (ev.analisis) {
      await pool.query('UPDATE ll_llamadas SET resumen = COALESCE(resumen, ?), puntaje = COALESCE(puntaje, ?), transcripcion = COALESCE(transcripcion, ?) WHERE id = ?',
        [a.resumen || null, puntaje, ev.transcripcion || null, llamadaId]);
    }
    return { resultado: ll.resultado, nueva: false };
  }

  // Consumo y tope
  await consumo.sumar(tenant.id, { segundos: ev.duracionSeg || 0, usd: costo.usd, real: costo.real, atendida: guion.CONVERSACION.includes(resultado) });
  const cuenta = require('./cuenta').leer(tenant);
  const gasto = await consumo.puedeGastar(tenant, { cuenta });
  if (!gasto.ok && gasto.tope) {
    const n = await pausarTodas(gasto.motivo);
    await consumo.marcarCorte(tenant.id);
    if (n) {
      await auditarSistema('llamador_tope', tenant.id, { gastado: gasto.gastado, tope: cuenta.tope_usd_mes, campanias_pausadas: n });
      require('../avisos').crear?.({ tenantId: tenant.id, tipo: 'llamador_tope', nivel: 'alerta', titulo: `${tenant.nombre}: Llamador IA cortado por tope de gasto (US$ ${cuenta.tope_usd_mes})`, detalle: { gastado: gasto.gastado } }).catch(() => {});
    }
  }

  // "No me llamen más": baja inmediata en toda la cuenta
  if (resultado === 'no_llamar') await cumplimiento.agregarNoLlamar(ll.telefono, { origen: 'llamada', llamadaId, nota: 'Lo pidió en la llamada' });

  // Contacto: reintento o terminado
  const [[contacto]] = ll.contacto_id ? await pool.query('SELECT * FROM ll_contactos WHERE id = ?', [ll.contacto_id]) : [[null]];
  if (contacto && campania) {
    const reintentar = ['no_atendio', 'contestador', 'error'].includes(resultado) || (resultado === 'volver_a_llamar');
    let proximo = null;
    if (reintentar && contacto.intentos < campania.max_intentos && resultado !== 'no_llamar') {
      const usadas = parse(contacto.franjas, []) || [];
      proximo = resultado === 'volver_a_llamar'
        ? horario.proximoIntento({ desde: volverAt || new Date(Date.now() + 86400000), ultimo: new Date(), horario: parse(campania.horario), maxDuracionSeg: campania.max_duracion_seg })
        : horario.proximoIntento({ ultimo: new Date(), usadas, horario: parse(campania.horario), maxDuracionSeg: campania.max_duracion_seg });
    }
    await pool.query(
      `UPDATE ll_contactos SET estado = IF(estado = 'excluido', estado, ?), resultado = ?, proximo_at = ?, volver_at = ? WHERE id = ?`,
      [proximo ? 'pendiente' : 'terminado', resultado, proximo, volverAt, contacto.id]);
  }

  // CRM (solo si atendió una persona)
  let leadId = null;
  if (contacto && campania && guion.CONVERSACION.includes(resultado)) {
    try {
      const { lead } = await leadDeLlamada({ contacto, campania, llamada: { ...ll, duracion_seg: ev.duracionSeg }, resultado, resumen: a.resumen, puntaje, volverAt });
      leadId = lead.id;
      await pool.query('UPDATE ll_contactos SET lead_id = ? WHERE id = ?', [lead.id, contacto.id]);
      if (['interesado', 'agendo', 'volver_a_llamar'].includes(resultado)) await tareaVendedor({ lead, campania, resultado, resumen: a.resumen, volverAt });
      if (a.acepta_whatsapp && resultado !== 'no_llamar' && !ll.es_prueba) {
        const w = await seguirPorWhatsApp({ contacto, resumen: a.resumen });
        if (!w.enviado) {
          const agente = await ensureSchema(pool);
          await pool.query('INSERT INTO notas_internas (lead_id, texto, usuario, user_id) VALUES (?, ?, ?, ?)',
            [lead.id, `Aceptó seguir por WhatsApp, pero no se le pudo escribir (${w.motivo}). Escribile vos.`, agente.name, agente.id]);
        }
      }
    } catch (e) {
      console.error(`[llamador] ${tenant.slug}: CRM de la llamada #${llamadaId}:`, e.message);
    }
  }
  if (leadId) await pool.query('UPDATE ll_llamadas SET lead_id = ? WHERE id = ?', [leadId, llamadaId]);
  return { resultado, nueva: true };
}

module.exports = { aplicar, clasificar, fechaAR, pausarTodas };
