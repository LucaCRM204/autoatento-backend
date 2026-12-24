/**
 * ============================================
 * ATIENDEX — AGENDA DE TURNOS  (/api/agenda, módulo "agenda")
 * ============================================
 * Todos los usuarios de la cuenta ven y cargan turnos. La configuración (servicios, equipo,
 * reglas, bot, integraciones) la tocan el dueño, un admin o un gerente.
 *
 *   GET    /resumen                        todo lo que la app necesita para arrancar
 *   GET    /turnos?desde&hasta&profesional_id   POST /turnos   PATCH /turnos/:id (mover)
 *   POST   /turnos/:id/estado {estado}     POST /turnos/:id/cancelar {motivo}
 *   GET    /disponibles?servicio_id&profesional_id&desde&dias&franja
 *   GET    /clientes?q   GET/PUT/DELETE /clientes/:id   POST /clientes
 *   GET    /espera   POST /espera   DELETE /espera/:id
 *   GET/POST/PUT /profesionales[/:id]   GET/POST/PUT /servicios[/:id]
 *   GET/POST/DELETE /bloqueos[/:id]     GET /feriados?anio
 *   PUT    /ajustes/:clave (reglas | bot | negocio | feriados)
 *   GET    /metricas?desde&hasta   GET /exportar (Excel con clientes y turnos)
 *   GET    /mensajes   GET /mensajes/:tel   POST /mensajes/:tel/enviar   POST /mensajes/:tel/bot {activo}
 *   GET    /integraciones   POST /integraciones/mp   DELETE /integraciones/mp
 *   POST   /integraciones/google/:profId   DELETE /integraciones/google/:profId
 *   GET    /alta   POST /alta/rubro   POST /alta/servicios   POST /alta/equipo   POST /alta/paso
 *   POST   /probar {texto}   (charla de prueba con el bot, sin WhatsApp)   DELETE /pruebas
 */
const express = require('express');
const pool = require('../db');
const waBot = require('../services/waBot');
const { auditarUsuario } = require('../superadmin/audit');
const T = require('../services/agenda/tiempo');
const config = require('../services/agenda/config');
const catalogo = require('../services/agenda/catalogo');
const slots = require('../services/agenda/slots');
const turnos = require('../services/agenda/turnos');
const clientes = require('../services/agenda/clientes');
const espera = require('../services/agenda/espera');
const feriados = require('../services/agenda/feriados');
const metricas = require('../services/agenda/metricas');
const plantillas = require('../services/agenda/plantillas');
const alta = require('../services/agenda/alta');
const integraciones = require('../services/agenda/integraciones');
const sena = require('../services/agenda/sena');
const gcal = require('../services/agenda/gcal');
const cola = require('../services/agenda/cola');

const router = express.Router();
const { puede } = require('../services/roles');
const esGestor = (u) => puede(u, 'configuracion', 'editar') || puede(u, 'seguimiento', 'reasignar');
const PREFIJO_PRUEBA = require('../services/casa/config').PREFIJO_PRUEBA;

const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status && e.status < 500) return res.status(e.status).json({ ok: false, error: e.message, ...(e.codigo ? { codigo: e.codigo } : {}) });
  console.error(`[agenda] ${req.method} ${req.path}:`, e.message);
  res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'No se pudo completar la operación' });
});
const gestor = (req, res, next) => {
  if (esGestor(req.user)) return next();
  res.status(403).json({ ok: false, error: 'Solo el dueño, un admin o un encargado pueden cambiar la configuración' });
};
const id = (req, k = 'id') => {
  const n = Number(req.params[k]);
  if (!Number.isInteger(n) || n <= 0) throw Object.assign(new Error('Id inválido'), { status: 400 });
  return n;
};
const auditar = (req, accion, detalle) => auditarUsuario(req, accion, detalle).catch(() => {});
const telParam = (req) => {
  const t = String(req.params.tel || '').replace(/\D/g, '');
  if (t.length < 8 || t.length > 15) throw Object.assign(new Error('Teléfono inválido'), { status: 400 });
  return t;
};

/** Límite de profesionales de la cuenta (config.profesionales_max; null = sin límite). */
async function maxProfesionales(tenant) {
  const n = tenant?.config?.profesionales_max;
  return Number.isInteger(Number(n)) && n !== null && n !== '' ? Number(n) : null;
}

// ---------- resumen ----------
router.get('/resumen', h(async (req, res) => {
  const [ajustes, profs, servs, est, integ] = await Promise.all([
    config.todos(), catalogo.profesionales({ incluirInactivos: true }), catalogo.servicios({ incluirInactivos: true }), alta.estado(), integraciones.resumen(),
  ]);
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true, ajustes, profesionales: profs, servicios: servs, alta: est, hoy: T.hoy(), zona: require('../tenancy/time').tenantTimezone(),
    integraciones: {
      mercadopago: { disponible: sena.disponible(), conectado: integ.some((i) => i.tipo === 'mercadopago' && i.estado !== 'desconectado'), ...(integ.find((i) => i.tipo === 'mercadopago') || {}) },
      google: { disponible: gcal.disponible(), profesionales: integ.filter((i) => i.tipo === 'google').map((i) => ({ profesional_id: i.profesional_id, cuenta: i.cuenta, estado: i.estado, error: i.error })) },
    },
    max_profesionales: await maxProfesionales(req.tenant),
    rubros: plantillas.lista(),
    gestor: esGestor(req.user),
  });
}));

// ---------- turnos ----------
router.get('/turnos', h(async (req, res) => {
  const desde = T.FECHA_RE.test(req.query.desde || '') ? req.query.desde : T.hoy();
  const hasta = T.FECHA_RE.test(req.query.hasta || '') ? req.query.hasta : T.sumarDias(desde, 1);
  if (T.aMs(`${hasta} 00:00:00`) - T.aMs(`${desde} 00:00:00`) > 62 * T.DIA) return res.status(400).json({ ok: false, error: 'Rango de hasta 62 días' });
  const lista = await turnos.listar({ desde: `${desde} 00:00:00`, hasta: `${hasta} 00:00:00`, profesionalId: req.query.profesional_id || null });
  const bloqueos = await catalogo.bloqueos({ desde: `${desde} 00:00:00`, hasta: `${hasta} 00:00:00` });
  const fer = await config.get('feriados');
  const dias = [];
  for (let f = desde; f < hasta; f = T.sumarDias(f, 1)) { const c = feriados.cerrado(f, fer); if (c) dias.push({ fecha: f, feriado: c }); }
  res.json({ ok: true, desde, hasta, turnos: lista, bloqueos, feriados: dias });
}));

router.post('/turnos', h(async (req, res) => {
  const b = req.body || {};
  const t = await turnos.crear(b, { origen: 'manual', por: req.user.id });
  if (b.avisar_cliente && t.cliente_telefono) {
    const { tono } = await config.get('bot');
    const negocio = { ...(await config.get('negocio')), nombre: req.tenant.branding?.nombre || req.tenant.nombre };
    const M = require('../services/agenda/mensajes');
    await cola.encolar({ telefono: t.cliente_telefono, texto: t.estado === 'pendiente_sena' && t.sena_link ? M.pedirSena(t, { tono, minutos: (await config.get('reglas')).sena_minutos }) : M.confirmado(t, { tono, negocio }), tipo: 'confirmacion', turnoId: t.id });
  }
  res.status(201).json({ ok: true, turno: t });
}));

router.patch('/turnos/:id', h(async (req, res) => {
  res.json({ ok: true, turno: await turnos.mover(id(req), req.body || {}, { origen: 'manual' }) });
}));

router.post('/turnos/:id/estado', h(async (req, res) => {
  res.json({ ok: true, turno: await turnos.cambiarEstado(id(req), String(req.body?.estado || '')) });
}));

router.post('/turnos/:id/cancelar', h(async (req, res) => {
  const t = await turnos.cancelar(id(req), { por: 'negocio', motivo: req.body?.motivo || null });
  if (req.body?.avisar_cliente && t.cliente_telefono) {
    const { tono } = await config.get('bot');
    await cola.encolar({ telefono: t.cliente_telefono, texto: require('../services/agenda/mensajes').cancelado(t, { tono }).replace('Listo, cancelé', 'Te avisamos que cancelamos'), tipo: 'cancelacion', turnoId: t.id });
  }
  res.json({ ok: true, turno: t });
}));

router.get('/disponibles', h(async (req, res) => {
  const q = req.query;
  if (!q.servicio_id) return res.status(400).json({ ok: false, error: 'Falta servicio_id' });
  const lista = await slots.disponibles({
    servicioId: Number(q.servicio_id), profesionalId: q.profesional_id ? Number(q.profesional_id) : null, desde: q.desde || null,
    dias: Number(q.dias) || 7, franja: q.franja || null, limite: Math.min(Number(q.limite) || 200, 500), sinAnticipacion: true,
    excluirTurnoId: Number(q.excluir_turno_id) || null, // al mover un turno, su propio lugar cuenta como libre
  });
  res.json({ ok: true, disponibles: lista, sugeridos: slots.elegirOpciones(lista, 3) });
}));

// ---------- clientes ----------
router.get('/clientes', h(async (req, res) => {
  res.json({ ok: true, ...(await clientes.listar({ q: req.query.q || '', limite: req.query.limite, offset: req.query.offset })) });
}));
router.post('/clientes', h(async (req, res) => {
  const c = await clientes.asegurar({ nombre: req.body?.nombre, telefono: req.body?.telefono, email: req.body?.email });
  res.status(201).json({ ok: true, cliente: await clientes.ficha(c.id) });
}));
router.get('/clientes/:id', h(async (req, res) => res.json({ ok: true, cliente: await clientes.ficha(id(req)) })));
router.put('/clientes/:id', h(async (req, res) => res.json({ ok: true, cliente: await clientes.actualizar(id(req), req.body || {}) })));
router.delete('/clientes/:id', gestor, h(async (req, res) => {
  await clientes.borrar(id(req));
  await auditar(req, 'agenda_borrar_cliente', { cliente_id: id(req) });
  res.json({ ok: true });
}));

// ---------- lista de espera ----------
router.get('/espera', h(async (req, res) => res.json({ ok: true, espera: await espera.listar({ todas: req.query.todas === '1' }) })));
router.post('/espera', h(async (req, res) => {
  const b = req.body || {};
  const c = b.cliente_id ? { id: Number(b.cliente_id) } : await clientes.asegurar(b.cliente || {});
  res.status(201).json({ ok: true, ...(await espera.anotar({ clienteId: c.id, servicioId: Number(b.servicio_id), profesionalId: b.profesional_id || null, desde: b.desde, hasta: b.hasta })) });
}));
router.delete('/espera/:id', h(async (req, res) => { await espera.quitar(id(req)); res.json({ ok: true }); }));

// ---------- equipo y servicios ----------
router.get('/profesionales', h(async (req, res) => res.json({ ok: true, profesionales: await catalogo.profesionales({ incluirInactivos: true }) })));
router.post('/profesionales', gestor, h(async (req, res) => {
  const max = await maxProfesionales(req.tenant);
  if (max !== null && (await catalogo.profesionales()).length >= max) {
    return res.status(409).json({ ok: false, error: `La cuenta tiene un límite de ${max} profesional${max === 1 ? '' : 'es'}.` });
  }
  const p = await catalogo.guardarProfesional(req.body || {});
  await auditar(req, 'agenda_profesional_alta', { profesional_id: p.id });
  res.status(201).json({ ok: true, profesional: p });
}));
router.put('/profesionales/:id', gestor, h(async (req, res) => {
  if (req.body?.activo === true) {
    const max = await maxProfesionales(req.tenant);
    const activos = await catalogo.profesionales();
    if (max !== null && !activos.some((p) => p.id === id(req)) && activos.length >= max) {
      return res.status(409).json({ ok: false, error: `La cuenta tiene un límite de ${max} profesional${max === 1 ? '' : 'es'} activos` });
    }
  }
  res.json({ ok: true, profesional: await catalogo.guardarProfesional(req.body || {}, id(req)) });
}));
router.get('/servicios', h(async (req, res) => res.json({ ok: true, servicios: await catalogo.servicios({ incluirInactivos: true }) })));
router.post('/servicios', gestor, h(async (req, res) => res.status(201).json({ ok: true, servicio: await catalogo.guardarServicio(req.body || {}) })));
router.put('/servicios/:id', gestor, h(async (req, res) => res.json({ ok: true, servicio: await catalogo.guardarServicio(req.body || {}, id(req)) })));

router.get('/bloqueos', h(async (req, res) => res.json({ ok: true, bloqueos: await catalogo.bloqueos({ desde: req.query.desde ? `${req.query.desde} 00:00:00` : `${T.hoy()} 00:00:00` }) })));
router.post('/bloqueos', gestor, h(async (req, res) => res.status(201).json({ ok: true, bloqueo: await catalogo.crearBloqueo(req.body || {}) })));
router.delete('/bloqueos/:id', gestor, h(async (req, res) => { await catalogo.borrarBloqueo(id(req)); res.json({ ok: true }); }));
router.get('/feriados', h(async (req, res) => {
  const anio = Number(req.query.anio) || Number(T.hoy().slice(0, 4));
  res.json({ ok: true, anio, feriados: feriados.lista(anio), ajustes: await config.get('feriados') });
}));

router.put('/ajustes/:clave', gestor, h(async (req, res) => {
  const clave = String(req.params.clave);
  if (!['reglas', 'bot', 'negocio', 'feriados'].includes(clave)) return res.status(400).json({ ok: false, error: 'Bloque desconocido' });
  const v = await config.guardar(clave, req.body || {});
  await auditar(req, 'agenda_ajustes', { bloque: clave, campos: Object.keys(req.body || {}) });
  res.json({ ok: true, [clave]: v });
}));

router.get('/metricas', h(async (req, res) => res.json({ ok: true, metricas: await metricas.calcular({ desde: req.query.desde, hasta: req.query.hasta }) })));

/** Excel con clientes y turnos (para llevarse los datos: también con la cuenta en solo lectura o de baja). */
router.get('/exportar', gestor, h(async (req, res) => {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const [cl] = await pool.query('SELECT id, nombre, telefono, email, notas, no_volver, created_at FROM ag_clientes WHERE es_prueba = 0 ORDER BY id');
  const hc = wb.addWorksheet('Clientes');
  hc.columns = [{ header: 'Id', key: 'id', width: 8 }, { header: 'Nombre', key: 'nombre', width: 30 }, { header: 'Teléfono', key: 'telefono', width: 18 },
    { header: 'Email', key: 'email', width: 28 }, { header: 'Notas', key: 'notas', width: 40 }, { header: 'No escribirle', key: 'no_volver', width: 12 }];
  for (const c of cl) hc.addRow({ ...c, no_volver: c.no_volver ? 'Sí' : '' });
  const [tu] = await pool.query(
    `SELECT t.id, t.inicio, t.fin, t.estado, t.origen, t.precio, t.sena_monto, c.nombre AS cliente, c.telefono, s.nombre AS servicio, p.nombre AS profesional
       FROM ag_turnos t LEFT JOIN ag_clientes c ON c.id = t.cliente_id LEFT JOIN ag_servicios s ON s.id = t.servicio_id
       LEFT JOIN ag_profesionales p ON p.id = t.profesional_id WHERE COALESCE(c.es_prueba, 0) = 0 ORDER BY t.inicio LIMIT 100000`);
  const ht = wb.addWorksheet('Turnos');
  ht.columns = [{ header: 'Id', key: 'id', width: 8 }, { header: 'Inicio', key: 'inicio', width: 18 }, { header: 'Fin', key: 'fin', width: 18 },
    { header: 'Cliente', key: 'cliente', width: 28 }, { header: 'Teléfono', key: 'telefono', width: 18 }, { header: 'Servicio', key: 'servicio', width: 24 },
    { header: 'Profesional', key: 'profesional', width: 20 }, { header: 'Estado', key: 'estado', width: 14 }, { header: 'Origen', key: 'origen', width: 10 },
    { header: 'Precio', key: 'precio', width: 10 }, { header: 'Seña', key: 'sena_monto', width: 10 }];
  for (const t of tu) ht.addRow({ ...t, inicio: T.texto(t.inicio), fin: T.texto(t.fin), precio: t.precio === null ? null : Number(t.precio), sena_monto: t.sena_monto === null ? null : Number(t.sena_monto) });
  await auditar(req, 'agenda_exportar', { clientes: cl.length, turnos: tu.length });
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', 'attachment; filename="agenda.xlsx"');
  await wb.xlsx.write(res);
  res.end();
}));

// ---------- mensajes (charlas de WhatsApp) ----------
router.get('/mensajes', h(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const like = `%${q}%`;
  const [rows] = await pool.query(
    `SELECT w.phone, w.nombre, w.vendor_takeover, w.pausa_motivo, w.baja, c.nombre AS cliente, c.id AS cliente_id,
            (SELECT m.message FROM wa_messages m WHERE m.phone = w.phone ORDER BY m.id DESC LIMIT 1) AS ultimo,
            (SELECT m.direction FROM wa_messages m WHERE m.phone = w.phone ORDER BY m.id DESC LIMIT 1) AS ultimo_dir,
            (SELECT MAX(m.created_at) FROM wa_messages m WHERE m.phone = w.phone) AS ultimo_at
       FROM wa_conversations w LEFT JOIN ag_clientes c ON c.telefono = w.phone
      ${q ? 'WHERE (w.phone LIKE ? OR w.nombre LIKE ? OR c.nombre LIKE ?)' : ''}
      ORDER BY ultimo_at DESC LIMIT 200`, q ? [like, like, like] : []);
  res.json({
    ok: true,
    charlas: rows.filter((r) => r.ultimo_at).map((r) => ({
      telefono: r.phone, nombre: r.cliente || r.nombre || null, cliente_id: r.cliente_id, ultimo: r.ultimo, ultimo_dir: r.ultimo_dir, ultimo_at: r.ultimo_at,
      bot_activo: !r.vendor_takeover, pausa_motivo: r.pausa_motivo, baja: !!r.baja, prueba: String(r.phone).startsWith(PREFIJO_PRUEBA),
    })),
  });
}));
router.get('/mensajes/:tel', h(async (req, res) => {
  const tel = telParam(req);
  const [msgs] = await pool.execute(
    'SELECT id, direction, sent_by, message, media_type, media_url, created_at FROM wa_messages WHERE phone = ? ORDER BY id DESC LIMIT 200', [tel]);
  const [[c]] = await pool.execute('SELECT phone, nombre, vendor_takeover, pausa_motivo, baja FROM wa_conversations WHERE phone = ?', [tel]);
  const cliente = await clientes.porTelefono(tel);
  res.json({
    ok: true, telefono: tel, nombre: cliente?.nombre || c?.nombre || null, cliente_id: cliente?.id || null,
    bot_activo: c ? !c.vendor_takeover : true, pausa_motivo: c?.pausa_motivo || null, baja: !!c?.baja,
    proximos: cliente ? await turnos.proximosDeCliente(cliente.id) : [],
    mensajes: msgs.reverse().map((m) => ({ id: m.id, direccion: m.direction, enviado_por: m.sent_by, texto: m.message, media: m.media_type ? { tipo: m.media_type, url: waBot.linkMedia(`/agenda/mensajes/${tel}`, m.media_url) } : null, at: m.created_at })),
  });
}));
router.get('/mensajes/:tel/media/:token', h(async (req, res) => {
  const [[m]] = await pool.execute('SELECT mime, nombre, datos FROM wa_media WHERE token = ? AND phone = ?', [String(req.params.token), telParam(req)]);
  if (!m) return res.status(404).json({ ok: false, error: 'No se encontró el archivo' });
  waBot.responderMedia(res, m);
}));
router.post('/mensajes/:tel/enviar', h(async (req, res) => {
  const tel = telParam(req);
  const texto = String(req.body?.texto || '').trim().slice(0, 4000);
  if (!texto) return res.status(400).json({ ok: false, error: 'Escribí un mensaje' });
  if (tel.startsWith(PREFIJO_PRUEBA)) return res.status(400).json({ ok: false, error: 'Es una charla de prueba: no se manda por WhatsApp' });
  const r = await waBot.llamarBot('post', '/enviar', { telefono: tel, texto }, { timeout: 30000 });
  await waBot.guardarMensaje({ telefono: tel, direccion: 'out', enviadoPor: 'vendedor', texto, waId: r?.wa_id || undefined });
  await waBot.pausar(tel, 'vendedor'); // una persona tomó la charla: el bot se calla ahí
  res.json({ ok: true });
}));
router.post('/mensajes/:tel/bot', h(async (req, res) => {
  const tel = telParam(req);
  const activo = req.body?.activo !== false;
  const [[c]] = await pool.execute('SELECT baja FROM wa_conversations WHERE phone = ?', [tel]);
  if (!c) return res.status(404).json({ ok: false, error: 'Ese chat no existe' });
  if (activo && c.baja) return res.status(409).json({ ok: false, error: 'Pidió que no le escriban más: el bot no le escribe hasta que vuelva a escribir'});
  await waBot.pausar(tel, activo ? null : 'vendedor');
  res.json({ ok: true, bot_activo: activo });
}));

// ---------- integraciones (Mercado Pago y Google Calendar) ----------
router.get('/integraciones', h(async (req, res) => res.json({ ok: true, integraciones: await integraciones.resumen(), mp_disponible: sena.disponible(), google_disponible: gcal.disponible() })));
router.post('/integraciones/mp', gestor, h(async (req, res) => {
  const url = sena.urlConexion({ userId: req.user.id });
  await auditar(req, 'agenda_mp_conectar_inicio', {});
  res.json({ ok: true, url });
}));
router.delete('/integraciones/mp', gestor, h(async (req, res) => {
  await sena.desconectar();
  await auditar(req, 'agenda_mp_desconectar', {});
  res.json({ ok: true });
}));
router.post('/integraciones/google/:profId', gestor, h(async (req, res) => {
  const profId = id(req, 'profId');
  res.json({ ok: true, url: gcal.urlConexion({ profesionalId: profId, userId: req.user.id }) });
}));
router.delete('/integraciones/google/:profId', gestor, h(async (req, res) => {
  await gcal.desconectar(id(req, 'profId'));
  await auditar(req, 'agenda_google_desconectar', { profesional_id: id(req, 'profId') });
  res.json({ ok: true });
}));

// ---------- asistente de alta ----------
router.get('/alta', h(async (req, res) => {
  const est = await alta.estado();
  const negocio = await config.get('negocio');
  res.json({ ok: true, alta: est, rubros: plantillas.lista(), plantilla: negocio.rubro ? plantillas.de(negocio.rubro) : null });
}));
router.post('/alta/rubro', gestor, h(async (req, res) => res.json({ ok: true, plantilla: await alta.elegirRubro(String(req.body?.rubro || '')) })));
router.post('/alta/servicios', gestor, h(async (req, res) => res.json({ ok: true, servicios: await alta.guardarServicios(req.body?.servicios) })));
router.post('/alta/equipo', gestor, h(async (req, res) => {
  res.json({ ok: true, profesionales: await alta.guardarEquipo(req.body?.profesionales, { maxProfesionales: await maxProfesionales(req.tenant) }) });
}));
router.post('/alta/paso', gestor, h(async (req, res) => {
  const v = await alta.marcarPaso(String(req.body?.paso || ''));
  if (v.completa) await auditar(req, 'agenda_alta_completa', {});
  res.json({ ok: true, alta: v });
}));

/** Teléfono de prueba de cada usuario (549110000 + 4 dígitos): las charlas de prueba no se mezclan. */
const telPrueba = (req) => `${PREFIJO_PRUEBA}${String(req.user.id % 10000).padStart(4, '0')}`;
router.post('/probar', h(async (req, res) => {
  const texto = String(req.body?.texto || '').trim().slice(0, 1000);
  if (!texto) return res.status(400).json({ ok: false, error: 'Escribí un mensaje' });
  const waVinculo = require('../services/waVinculo');
  if (!waVinculo.disponible(req.tenant)) return res.status(409).json({ ok: false, error: 'Esta cuenta no usa el bot de la plataforma' });
  const { key } = await waVinculo.asegurarKeyBot(req.tenant.id);
  await waBot.llamarBot('post', '/registrar', { crm_key: key }, { timeout: 10000 }).catch(() => {});
  const r = await waBot.llamarBot('post', '/simular', { telefono: telPrueba(req), texto, nombre: req.user.name || 'Prueba' }, { timeout: 90000 });
  res.json({ ok: true, telefono: telPrueba(req), resultado: r.resultado || null, respuestas: r.respuestas || [] });
}));
// El dueño o un encargado borra todas las pruebas; el resto del equipo, solo las suyas
router.delete('/pruebas', h(async (req, res) => {
  const todas = esGestor(req.user);
  res.json({ ok: true, ...(await alta.borrarPruebas(todas ? {} : { telefono: telPrueba(req) })) });
}));

module.exports = router;
