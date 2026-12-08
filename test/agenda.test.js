/**
 * Tests de Atiendex (agenda de turnos + bot recepcionista):
 *   choques de horarios, duraciones y tiempo entre turnos, feriados, vacaciones y cierres,
 *   lista de espera, seña (vencida y acreditada contra un Mercado Pago falso), recordatorios
 *   con respuesta 1/2/3, "volvé" y la baja, límites del plan, producto por tenant y
 *   charlas simuladas del bot por rubro (barbería, consultorio, estética).
 * Levanta el server real (sin jobs de agenda: AGENDA_JOBS=0) y corre los jobs a mano.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const request = require('supertest');

// ---------- Mercado Pago falso (cuenta del negocio) ----------
const MP = { token: 'TEST-negocio-agenda', prefs: [], pagos: new Map(), busquedas: [], n: 0 };
function iniciarMP() {
  return new Promise((resolve) => {
    MP.srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        const body = b ? JSON.parse(b) : null;
        const json = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
        const u = new URL(req.url, 'http://x');
        const p = u.pathname;
        if (req.headers.authorization !== `Bearer ${MP.token}`) return json({ message: 'invalid token' }, 401);
        if (req.method === 'POST' && p === '/checkout/preferences') {
          const id = `PREF-${++MP.n}`;
          MP.prefs.push({ id, ...body });
          return json({ id, init_point: `https://mp.test/checkout/${id}` });
        }
        if (p === '/v1/payments/search') {
          const ref = u.searchParams.get('external_reference');
          MP.busquedas.push(ref);
          return json({ results: [...MP.pagos.values()].filter((x) => x.external_reference === ref && x.status === 'approved') });
        }
        const m = /^\/v1\/payments\/(.+)$/.exec(p);
        if (m) return MP.pagos.has(m[1]) ? json(MP.pagos.get(m[1])) : json({ message: 'not found' }, 404);
        json({ message: `no existe ${p}` }, 404);
      });
    });
    MP.srv.listen(0, '127.0.0.1', () => { MP.url = `http://127.0.0.1:${MP.srv.address().port}`; resolve(); });
  });
}

let srv;
let E;
const api = () => request(srv.base);
const MODS = { agenda: true, crm_ventas: false, whatsapp_bot: true, chat_whatsapp: true };

describe('Atiendex: agenda de turnos y recepcionista', () => {
  let A; // barbería (plan Solo)
  let B; // demo consultorio / estética
  let tokA;
  let saTok;
  let D; // un día hábil (no feriado) dentro de unos días
  let servCorte; let servBarba; let prof;
  let enT; let T; let feriados;
  const auth = (tok) => ({ Authorization: `Bearer ${tok}` });
  const ag = (m, ruta, tok = tokA, t = A) => api()[m](`/api/agenda${ruta}`).set('X-Tenant', t.slug).set(auth(tok));
  const wh = (t, ruta, body) => api().post(`/api/t/${t.slug}/webhooks${ruta}`).set('x-api-key', t.keys['whatsapp-bot']).send(body);
  const login = async (t) => (await api().post('/api/auth/login').set('X-Tenant', t.slug).send({ email: 'owner@test.local', password: E.PASSWORD })).body.token;
  // Las fechas como texto local (la conexión directa de enBase no usa timezone 'Z' como el server)
  const turno = async (t, id) => (await E.enBase(t, "SELECT *, DATE_FORMAT(inicio, '%Y-%m-%d %H:%i:%s') AS inicio FROM ag_turnos WHERE id = ?", [id]))[0];

  before(async () => {
    await iniciarMP();
    process.env.MP_API_URL = MP.url;
    process.env.MP_OAUTH_CLIENT_ID = 'cliente-oauth-prueba';
    process.env.MP_OAUTH_CLIENT_SECRET = 'secreto-oauth-prueba';
    process.env.AGENDA_COLA_PAUSA_MS = '0';
    E = require('../testing/entorno');
    T = require('../services/agenda/tiempo');
    feriados = require('../services/agenda/feriados');
    const { runWithTenant } = require('../tenancy/context');
    const registry = require('../tenancy/registry');
    enT = async (t, fn) => { registry.invalidate(); return runWithTenant(await registry.getById(t.id), fn); };
    await E.preparar();
    A = await E.crearTenant('atxa', { modulos: MODS });
    B = await E.crearTenant('atxb', { modulos: MODS });
    await E.crearSuperadmin();
    const { levantarServer } = require('../scripts/lib/test-server');
    srv = await levantarServer({ TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '500', AGENT_DISABLED: '1', RESEND_API_KEY: '', AGENDA_JOBS: '0' });
    saTok = (await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD })).body.token;
    assert.ok(saTok, 'login del superadmin');
    // Día hábil sin feriado, a 3+ días
    const hoy = T.hoy('America/Argentina/Buenos_Aires');
    D = T.sumarDias(hoy, 3);
    while (feriados.nacional(D)) D = T.sumarDias(D, 1);
  });

  after(async () => {
    if (srv) await srv.stop();
    MP.srv?.close();
    if (E) await E.limpiar();
  });

  it('el superadmin pasa la cuenta a Atiendex (plan Solo): módulos de Atiendex y sin embudo de ventas', async () => {
    const r = await api().patch(`/api/superadmin/tenants/${A.id}`).set(auth(saTok)).send({ producto: 'atiendex', plan: 'atx_solo' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await api().patch(`/api/superadmin/tenants/${B.id}`).set(auth(saTok)).send({ producto: 'atiendex', plan: 'atx_centro' });
    await new Promise((x) => setTimeout(x, 700));
    const l = await api().get('/api/superadmin/tenants').set(auth(saTok));
    const vista = (l.body.tenants || l.body).find((x) => x.id === A.id);
    assert.equal(vista.producto, 'atiendex');
    assert.equal(vista.modulos.agenda, true);
    assert.equal(vista.modulos.crm_ventas, false);
    tokA = await login(A);
    assert.ok(tokA);
    // El embudo de ventas no existe para esta cuenta; la agenda sí
    assert.equal((await api().get('/api/leads').set('X-Tenant', A.slug).set(auth(tokA))).status, 403);
    assert.equal((await ag('get', '/resumen')).status, 200);
    const pub = await api().get(`/api/public/tenant?slug=${A.slug}`);
    assert.equal(pub.body.tenant?.producto ?? pub.body.producto, 'atiendex');
  });

  it('asistente de alta: rubro -> plantilla editable -> servicios -> equipo (con límite del plan)', async () => {
    const r = await ag('post', '/alta/rubro').send({ rubro: 'barberia' });
    assert.equal(r.status, 200);
    assert.ok(r.body.plantilla.servicios.length >= 3, 'la plantilla trae servicios típicos');
    const s = await ag('post', '/alta/servicios').send({
      servicios: [
        { nombre: 'Corte', duracion_min: 30, precio: 12000, buffer_min: 10, volver_dias: 28 },
        { nombre: 'Barba', duracion_min: 20, precio: 7000, sena_monto: 2000, indicaciones: 'Venir sin afeitar' },
      ],
    });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    [servCorte, servBarba] = s.body.servicios;
    const horarios = [0, 1, 2, 3, 4, 5, 6].map((dia) => ({ dia, desde: '09:00', hasta: '19:00' }));
    // Plan Solo: 1 profesional
    const dos = await ag('post', '/alta/equipo').send({ profesionales: [{ nombre: 'Nico', horarios }, { nombre: 'Leo', horarios }] });
    assert.equal(dos.status, 400);
    const e = await ag('post', '/alta/equipo').send({ profesionales: [{ nombre: 'Nico', horarios }] });
    assert.equal(e.status, 200);
    prof = e.body.profesionales[0];
    assert.deepEqual(prof.servicios.sort(), [servCorte.id, servBarba.id].sort());
    const otro = await ag('post', '/profesionales').send({ nombre: 'Leo', horarios });
    assert.equal(otro.status, 409, 'el plan Solo no deja sumar un segundo profesional');
    const alta = await ag('get', '/alta');
    assert.equal(alta.body.alta.paso, 'whatsapp');
    assert.equal(alta.body.alta.profesionales, 1);
    await ag('put', '/ajustes/reglas').send({ anticipacion_max_dias: 365 });
  });

  it('choques de horarios y duraciones: no se pisa un turno (ni su tiempo entre turnos)', async () => {
    const c = await ag('post', '/turnos').send({ cliente: { nombre: 'Juan Test', telefono: '1155552001' }, servicio_id: servCorte.id, profesional_id: prof.id, inicio: `${D} 10:00` });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.equal(c.body.turno.fin, `${D} 10:30:00`, 'la duración sale del servicio');
    assert.equal(c.body.turno.cliente_telefono, '5491155552001', 'el teléfono se normaliza');
    // 10:15 se pisa; 10:30 cae en el tiempo entre turnos (10 min); 10:40 entra
    const pisa = await ag('post', '/turnos').send({ cliente: { nombre: 'Otro', telefono: '1155552002' }, servicio_id: servCorte.id, profesional_id: prof.id, inicio: `${D} 10:15` });
    assert.equal(pisa.status, 409);
    assert.equal(pisa.body.codigo, 'ocupado');
    const buffer = await ag('post', '/turnos').send({ cliente: { nombre: 'Otro', telefono: '1155552002' }, servicio_id: servCorte.id, profesional_id: prof.id, inicio: `${D} 10:30` });
    assert.equal(buffer.status, 409);
    const antes = await ag('post', '/turnos').send({ cliente: { nombre: 'Otro', telefono: '1155552002' }, servicio_id: servCorte.id, profesional_id: prof.id, inicio: `${D} 09:30` });
    assert.equal(antes.status, 409, 'un corte de 9:30 + 10 min de buffer pisa el de las 10');
    const ok = await ag('post', '/turnos').send({ cliente: { nombre: 'Otro', telefono: '1155552002' }, servicio_id: servCorte.id, profesional_id: prof.id, inicio: `${D} 10:40` });
    assert.equal(ok.status, 201);
    // Sobreturno: solo si el negocio lo permite
    const sobre = await ag('post', '/turnos').send({ cliente_id: c.body.turno.cliente_id, servicio_id: servBarba.id, profesional_id: prof.id, inicio: `${D} 10:00`, sobreturno: true });
    assert.equal(sobre.status, 400);
    await ag('put', '/ajustes/reglas').send({ sobreturnos: true });
    const sobre2 = await ag('post', '/turnos').send({ cliente_id: c.body.turno.cliente_id, servicio_id: servBarba.id, profesional_id: prof.id, inicio: `${D} 10:00`, sobreturno: true });
    assert.equal(sobre2.status, 201);
    assert.equal(sobre2.body.turno.sobreturno, true);
    await ag('post', `/turnos/${sobre2.body.turno.id}/cancelar`).send({});
    await ag('put', '/ajustes/reglas').send({ sobreturnos: false });
    // Los disponibles no ofrecen lo ocupado
    const d = await ag('get', `/disponibles?servicio_id=${servCorte.id}&desde=${D}&dias=1`);
    const horas = d.body.disponibles.map((x) => x.inicio.slice(11, 16));
    for (const h of ['09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00']) assert.ok(!horas.includes(h), `${h} no debería estar libre`);
    assert.ok(horas.includes('09:00') && horas.includes('11:30'));
    assert.ok(d.body.sugeridos.length >= 2 && d.body.sugeridos.length <= 3);
    // Mover un turno a un lugar ocupado falla; a uno libre, anda
    assert.equal((await ag('patch', `/turnos/${ok.body.turno.id}`).send({ inicio: `${D} 10:10` })).status, 409);
    const mv = await ag('patch', `/turnos/${ok.body.turno.id}`).send({ inicio: `${D} 15:00` });
    assert.equal(mv.status, 200);
    assert.equal(mv.body.turno.inicio, `${D} 15:00:00`);
  });

  it('feriados nacionales, cierres y vacaciones bloquean la agenda', async () => {
    // Próximo feriado nacional
    let F = T.sumarDias(T.hoy('America/Argentina/Buenos_Aires'), 1);
    while (!feriados.nacional(F)) F = T.sumarDias(F, 1);
    const enF = await ag('get', `/disponibles?servicio_id=${servCorte.id}&desde=${F}&dias=1`);
    assert.equal(enF.body.disponibles.length, 0, `${F} es feriado (${feriados.nacional(F)})`);
    await ag('put', '/ajustes/feriados').send({ abiertos: [F] });
    const abierto = await ag('get', `/disponibles?servicio_id=${servCorte.id}&desde=${F}&dias=1`);
    assert.ok(abierto.body.disponibles.length > 0, 'si el negocio abre ese feriado, hay lugar');
    await ag('put', '/ajustes/feriados').send({ abiertos: [] });
    // Feriados 2026 con traslados (Ley 27.399)
    const l = (await ag('get', '/feriados?anio=2026')).body.feriados.map((x) => x.fecha);
    for (const f of ['2026-02-16', '2026-02-17', '2026-06-15', '2026-11-23', '2026-12-08']) assert.ok(l.includes(f), `${f} es feriado en 2026`);
    // Día que el negocio cierra
    const D2 = T.sumarDias(D, 1);
    await ag('put', '/ajustes/feriados').send({ cerrados: [D2] });
    assert.equal((await ag('get', `/disponibles?servicio_id=${servCorte.id}&desde=${D2}&dias=1`)).body.disponibles.length, 0);
    await ag('put', '/ajustes/feriados').send({ cerrados: [] });
    // Vacaciones del profesional
    const v = await ag('post', '/bloqueos').send({ tipo: 'vacaciones', profesional_id: prof.id, desde: D2, hasta: D2, motivo: 'Vacaciones' });
    assert.equal(v.status, 201);
    assert.equal((await ag('get', `/disponibles?servicio_id=${servCorte.id}&desde=${D2}&dias=1`)).body.disponibles.length, 0);
    // El bot tampoco puede reservar ahí (el equipo, a mano, sí puede cargar uno si hace falta)
    const choque = await ag('post', '/turnos').send({ cliente: { nombre: 'X', telefono: '1155552003' }, servicio_id: servCorte.id, profesional_id: prof.id, inicio: `${D2} 12:00` });
    assert.equal(choque.status, 409, 'un bloqueo cuenta como ocupado');
    await ag('delete', `/bloqueos/${v.body.bloqueo.id}`);
    // Bloqueo de unas horas
    await ag('post', '/bloqueos').send({ tipo: 'bloqueo', profesional_id: prof.id, desde: `${D2} 13:00`, hasta: `${D2} 14:00` });
    const h = (await ag('get', `/disponibles?servicio_id=${servCorte.id}&desde=${D2}&dias=1`)).body.disponibles.map((x) => x.inicio.slice(11, 16));
    assert.ok(!h.includes('13:00') && !h.includes('12:45') && h.includes('14:00') && h.includes('12:00'));
  });

  it('bot: ofrece 2 o 3 horarios concretos, reserva la opción elegida, reprograma y cancela', async () => {
    const tel = '5491155553001';
    const ctx = await wh(A, '/agenda-contexto', { telefono: tel, texto: 'hola, quiero un turno' });
    assert.equal(ctx.status, 200, JSON.stringify(ctx.body));
    assert.equal(ctx.body.manejado, false);
    assert.equal(ctx.body.agenda.bot.nombre !== undefined, true);
    assert.ok(ctx.body.agenda.servicios.some((s) => s.nombre === 'Corte' && s.duracion_min === 30));
    const of = await wh(A, '/agenda-accion', { telefono: tel, nombre_wa: 'Pablo', datos: { accion: 'ofrecer', servicio_id: servCorte.id, fecha: D, franja: 'tarde' } });
    assert.equal(of.body.accion, 'ofrecer');
    assert.ok(of.body.opciones.length >= 2 && of.body.opciones.length <= 3);
    for (const o of of.body.opciones) assert.ok(o.inicio >= `${D} 13:00`, 'respeta la franja pedida');
    assert.match(of.body.mensajes[0], /1\) .*\n2\) /);
    const elegido = of.body.opciones[1];
    const r = await wh(A, '/agenda-contexto', { telefono: tel, texto: '2' });
    assert.equal(r.body.manejado, true);
    assert.equal(r.body.accion, 'reservado');
    assert.match(r.body.mensajes[0], /te reservé/);
    const t = await turno(A, r.body.turno_id);
    assert.equal(t.inicio, elegido.inicio);
    assert.equal(t.origen, 'bot');
    // Reprogramar: ofrece otros horarios y mueve el mismo turno
    const rp = await wh(A, '/agenda-accion', { telefono: tel, datos: { accion: 'reprogramar', fecha: T.sumarDias(D, 2) } });
    assert.equal(rp.body.accion, 'ofrecer');
    const nuevo = rp.body.opciones[0];
    const rr = await wh(A, '/agenda-contexto', { telefono: tel, texto: 'la 1' });
    assert.equal(rr.body.accion, 'reprogramado');
    assert.equal(rr.body.turno_id, r.body.turno_id);
    assert.equal((await turno(A, r.body.turno_id)).inicio, nuevo.inicio);
    // Cancelar
    const cc = await wh(A, '/agenda-accion', { telefono: tel, datos: { accion: 'cancelar' } });
    assert.equal(cc.body.accion, 'cancelado');
    const tc = await turno(A, r.body.turno_id);
    assert.equal(tc.estado, 'cancelado');
    assert.equal(tc.cancelado_por, 'cliente');
  });

  it('bot: fuera del plazo de cancelación no cancela y pasa a una persona', async () => {
    await ag('put', '/ajustes/reglas').send({ cancelar_hasta_horas: 720 });
    const tel = '5491155553002';
    const c = await ag('post', '/turnos').send({ cliente: { nombre: 'Ana', telefono: tel }, servicio_id: servCorte.id, profesional_id: prof.id, inicio: `${D} 17:00` });
    assert.equal(c.status, 201);
    const r = await wh(A, '/agenda-accion', { telefono: tel, datos: { accion: 'cancelar' } });
    assert.equal(r.body.accion, 'fuera_de_plazo');
    assert.ok(r.body.derivar);
    assert.equal((await turno(A, c.body.turno.id)).estado, 'confirmado');
    await ag('put', '/ajustes/reglas').send({ cancelar_hasta_horas: 12 });
    await ag('post', `/turnos/${c.body.turno.id}/cancelar`).send({});
  });

  it('lista de espera: al cancelar se avisa al primero, que acepta con SÍ; después, al siguiente', async () => {
    // Un turno ocupa 12:00; dos clientes se anotan en la espera para ese día
    const dueno = await ag('post', '/turnos').send({ cliente: { nombre: 'Dueño Lugar', telefono: '1155554000' }, servicio_id: servCorte.id, profesional_id: prof.id, inicio: `${D} 12:00` });
    assert.equal(dueno.status, 201);
    const e1 = await ag('post', '/espera').send({ cliente: { nombre: 'Primero', telefono: '1155554001' }, servicio_id: servCorte.id, desde: D, hasta: D });
    const e2 = await ag('post', '/espera').send({ cliente: { nombre: 'Segundo', telefono: '1155554002' }, servicio_id: servCorte.id, desde: D, hasta: D });
    assert.equal(e1.status, 201);
    assert.equal(e2.status, 201);
    await ag('post', `/turnos/${dueno.body.turno.id}/cancelar`).send({});
    const lista = (await ag('get', '/espera')).body.espera;
    const p1 = lista.find((x) => x.id === e1.body.id);
    const p2 = lista.find((x) => x.id === e2.body.id);
    assert.equal(p1.estado, 'avisada');
    assert.equal(p1.oferta_inicio, `${D} 12:00:00`);
    assert.equal(p2.estado, 'activa', 'de a uno, en orden');
    const cola = await E.enBase(A, "SELECT * FROM ag_cola WHERE tipo = 'espera' AND telefono = '5491155554001'");
    assert.equal(cola.length, 1);
    assert.match(cola[0].texto, /Se liberó un lugar/);
    // No responde a tiempo: pasa al segundo
    await E.enBase(A, 'UPDATE ag_espera SET oferta_vence = ? WHERE id = ?', [T.deMs(Date.now() - 86400000), e1.body.id]);
    await enT(A, () => require('../services/agenda/espera').vencerOfertas());
    const l2 = (await ag('get', '/espera')).body.espera;
    assert.equal(l2.find((x) => x.id === e2.body.id).estado, 'avisada');
    assert.equal(l2.find((x) => x.id === e1.body.id).estado, 'activa', 'el primero conserva su lugar en la lista');
    // El segundo responde SÍ: se le reserva
    const si = await wh(A, '/agenda-contexto', { telefono: '5491155554002', texto: 'Sí' });
    assert.equal(si.body.accion, 'acepto_espera', JSON.stringify(si.body));
    const t = await turno(A, si.body.turno_id);
    assert.equal(t.inicio, `${D} 12:00:00`);
    assert.equal(t.origen, 'espera');
    assert.equal((await E.enBase(A, 'SELECT estado FROM ag_espera WHERE id = ?', [e2.body.id]))[0].estado, 'reservo');
  });

  it('seña: queda pendiente con link de MP; si no se paga se libera; si se paga (webhook) se confirma', async () => {
    // El negocio conecta su Mercado Pago (como si volviera del OAuth)
    await enT(A, () => require('../services/agenda/integraciones').guardar('mercadopago', 0, { cuenta: 'BARBERIA-TEST', datos: { access_token: MP.token } }));
    const res = await ag('get', '/resumen');
    assert.equal(res.body.integraciones.mercadopago.conectado, true);
    assert.ok(!JSON.stringify(res.body).includes(MP.token), 'el token nunca sale por la API');
    const enc = await E.enBase(A, "SELECT datos_cifrados FROM ag_integraciones WHERE tipo = 'mercadopago'");
    assert.ok(!String(enc[0].datos_cifrados).includes(MP.token), 'el token se guarda cifrado');

    const tel = '5491155555001';
    const of = await wh(A, '/agenda-accion', { telefono: tel, nombre_wa: 'Seña', datos: { accion: 'ofrecer', servicio_id: servBarba.id, fecha: T.sumarDias(D, 3) } });
    const r = await wh(A, '/agenda-contexto', { telefono: tel, texto: '1' });
    assert.equal(r.body.accion, 'reservado');
    assert.match(r.body.mensajes[0], /seña de \$2\.000/);
    assert.match(r.body.mensajes[0], /https:\/\/mp\.test\/checkout\//);
    let t = await turno(A, r.body.turno_id);
    assert.equal(t.estado, 'pendiente_sena');
    const pref = MP.prefs.at(-1);
    assert.equal(pref.external_reference, `atx:${A.slug}:${t.id}`);
    assert.equal(pref.items[0].unit_price, 2000);
    assert.ok(of.body.opciones.length >= 2);
    // Vence sin pagar: el job lo libera (después de preguntarle a MP) y avisa
    await E.enBase(A, 'UPDATE ag_turnos SET sena_vence = ? WHERE id = ?', [T.deMs(T.ahoraMs('America/Argentina/Buenos_Aires') - 60000), t.id]);
    const n = await enT(A, () => require('../services/agenda/turnos').vencerSenas());
    assert.equal(n, 1);
    assert.ok(MP.busquedas.includes(`atx:${A.slug}:${t.id}`), 'verifica con MP antes de liberar');
    t = await turno(A, t.id);
    assert.equal(t.estado, 'cancelado');
    assert.equal(t.cancelado_por, 'sistema');
    const aviso = await E.enBase(A, "SELECT texto FROM ag_cola WHERE tipo = 'sena_vencida' AND turno_id = ?", [t.id]);
    assert.match(aviso[0].texto, /No se acreditó la seña/);

    // Otra reserva con seña, que sí se paga: aviso de MP -> confirmado
    await wh(A, '/agenda-accion', { telefono: tel, datos: { accion: 'ofrecer', servicio_id: servBarba.id, fecha: T.sumarDias(D, 4) } });
    const r2 = await wh(A, '/agenda-contexto', { telefono: tel, texto: '1' });
    const id2 = r2.body.turno_id;
    MP.pagos.set('PAGO-77', { id: 'PAGO-77', status: 'approved', transaction_amount: 2000, external_reference: `atx:${A.slug}:${id2}` });
    // Un aviso de un pago de OTRO negocio no confirma nada
    MP.pagos.set('PAGO-OTRO', { id: 'PAGO-OTRO', status: 'approved', transaction_amount: 2000, external_reference: `atx:otro-negocio:${id2}` });
    await api().post(`/api/public/agenda/mp/webhook/${A.slug}`).send({ type: 'payment', data: { id: 'PAGO-OTRO' } }).expect(200);
    await new Promise((x) => setTimeout(x, 500));
    assert.equal((await turno(A, id2)).estado, 'pendiente_sena');
    await api().post(`/api/public/agenda/mp/webhook/${A.slug}`).send({ type: 'payment', data: { id: 'PAGO-77' } }).expect(200);
    const ok = await E.esperar(async () => (await turno(A, id2)).estado === 'confirmado', { ms: 8000, cada: 200 });
    assert.ok(ok, 'la seña acreditada confirma el turno');
    assert.equal((await turno(A, id2)).sena_pago_id, 'PAGO-77');
    // Sin Mercado Pago conectado, el turno se confirma sin seña
    await ag('delete', '/integraciones/mp');
    await wh(A, '/agenda-accion', { telefono: '5491155555002', datos: { accion: 'ofrecer', servicio_id: servBarba.id, fecha: T.sumarDias(D, 5) } });
    const r3 = await wh(A, '/agenda-contexto', { telefono: '5491155555002', texto: '1' });
    assert.equal((await turno(A, r3.body.turno_id)).estado, 'confirmado');
  });

  it('recordatorio 24 h antes con 1/2/3: confirmo, reprogramo y cancelo (el lugar va a la espera)', async () => {
    const D5 = T.sumarDias(D, 6);
    const mk = async (tel, hora) => (await ag('post', '/turnos').send({ cliente: { nombre: `Cliente ${hora}`, telefono: tel }, servicio_id: servCorte.id, profesional_id: prof.id, inicio: `${D5} ${hora}` })).body.turno;
    const t1 = await mk('5491155556001', '10:00');
    const t2 = await mk('5491155556002', '11:00');
    const t3 = await mk('5491155556003', '12:00');
    // "ahora" = el día anterior a las 12: entran los tres en la ventana de 24 h
    const ahora = T.aMs(`${T.sumarDias(D5, -1)} 12:00:00`);
    const n = await enT(A, () => require('../services/agenda/recordatorios').recordatorios({ ahora }));
    assert.equal(n, 3);
    const msgs = await E.enBase(A, "SELECT telefono, texto FROM ag_cola WHERE tipo = 'recordatorio_24' ORDER BY id");
    assert.equal(msgs.length, 3);
    assert.match(msgs[0].texto, /1 - Confirmo\n2 - Reprogramo\n3 - Cancelo/);
    // Una segunda pasada no repite
    assert.equal(await enT(A, () => require('../services/agenda/recordatorios').recordatorios({ ahora })), 0);
    // (el recordatorio "salió" hace una hora)
    await E.enBase(A, "UPDATE ag_turnos SET recordatorio_24_at = ? WHERE recordatorio_24_at IS NOT NULL", [T.deMs(T.ahoraMs('America/Argentina/Buenos_Aires') - 3600000)]);
    const c1 = await wh(A, '/agenda-contexto', { telefono: '5491155556001', texto: '1' });
    assert.equal(c1.body.accion, 'confirmo_recordatorio');
    assert.equal((await turno(A, t1.id)).respuesta_recordatorio, 'confirmo');
    const c2 = await wh(A, '/agenda-contexto', { telefono: '5491155556002', texto: '2' });
    assert.equal(c2.body.accion, 'ofrecer');
    const c2b = await wh(A, '/agenda-contexto', { telefono: '5491155556002', texto: '1' });
    assert.equal(c2b.body.accion, 'reprogramado');
    assert.equal((await turno(A, t2.id)).respuesta_recordatorio, 'reprogramo');
    const c3 = await wh(A, '/agenda-contexto', { telefono: '5491155556003', texto: 'cancelo' });
    assert.equal(c3.body.accion, 'cancelado');
    const t3b = await turno(A, t3.id);
    assert.equal(t3b.estado, 'cancelado');
    assert.equal(t3b.respuesta_recordatorio, 'cancelo');
  });

  it('cola escalonada: de a pocos por tanda, los de prueba no salen y el "volvé" respeta la baja', async () => {
    const enviados = [];
    const cola = require('../services/agenda/cola');
    await E.enBase(A, 'UPDATE ag_cola SET enviado_at = NOW()'); // lo anterior ya "salió"
    await enT(A, async () => {
      for (let i = 0; i < 6; i++) await cola.encolar({ telefono: `54911555570${i}0`, texto: `hola ${i}`, tipo: 'recordatorio_24' });
      await cola.encolar({ telefono: '5491100001234', texto: 'prueba', tipo: 'recordatorio_24' });
    });
    const r1 = await enT(A, () => cola.procesar({ pausaMs: 0, enviarFn: async (m) => { enviados.push(m.telefono); return {}; } }));
    assert.equal(r1.pendientes, 4, 'una tanda chica por minuto');
    const r2 = await enT(A, () => cola.procesar({ pausaMs: 0, enviarFn: async (m) => { enviados.push(m.telefono); return {}; } }));
    assert.equal(r1.enviados + r2.enviados, 6);
    assert.ok(!enviados.includes('5491100001234'), 'los teléfonos de prueba no salen por WhatsApp');
    // "Volvé": cliente que vino hace 28+ días; con la baja no le llega
    const [c] = await E.enBase(A, "SELECT id FROM ag_clientes WHERE telefono = '5491155552001'");
    const hace = T.sumarDias(T.hoy('America/Argentina/Buenos_Aires'), -29);
    await E.enBase(A, `INSERT INTO ag_turnos (cliente_id, servicio_id, profesional_id, inicio, fin, estado, origen) VALUES (?, ?, ?, ?, ?, 'asistio', 'manual')`,
      [c.id, servCorte.id, prof.id, `${hace} 11:00:00`, `${hace} 11:30:00`]);
    // El cliente 5491155552001 tiene un turno futuro (el del primer test): se cancela para que entre al "volvé"
    await E.enBase(A, "UPDATE ag_turnos SET estado = 'cancelado' WHERE cliente_id = ? AND inicio > NOW()", [c.id]);
    const ahora = T.aMs(`${T.hoy('America/Argentina/Buenos_Aires')} 11:00:00`);
    const baja = await wh(A, '/wa-baja', { telefono: '5491155552001' });
    assert.equal(baja.status, 200);
    assert.equal(await enT(A, () => require('../services/agenda/recordatorios').volver({ ahora })), 0, 'pidió la baja: no se le escribe');
    await E.enBase(A, 'UPDATE ag_clientes SET no_volver = 0 WHERE id = ?', [c.id]);
    await E.enBase(A, "UPDATE wa_conversations SET baja = 0 WHERE phone = '5491155552001'");
    assert.equal(await enT(A, () => require('../services/agenda/recordatorios').volver({ ahora })), 1);
    const v = await E.enBase(A, "SELECT texto FROM ag_cola WHERE tipo = 'volver'");
    assert.match(v[0].texto, /respondé BAJA/);
    assert.equal(await enT(A, () => require('../services/agenda/recordatorios').volver({ ahora })), 0, 'una sola vez por turno');
  });

  it('pedir hablar con una persona: pausa el chat y no crea leads', async () => {
    const r = await wh(A, '/derivar', { telefono: '5491155558001', nombre: 'Marta', motivo: 'pide_humano', resumen: 'Quiere hablar con alguien' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [c] = await E.enBase(A, "SELECT vendor_takeover, pausa_motivo FROM wa_conversations WHERE phone = '5491155558001'");
    assert.equal(c.vendor_takeover, 1);
    const leads = await E.enBase(A, "SELECT id FROM leads WHERE telefono LIKE '%55558001'");
    assert.equal(leads.length, 0);
    // El bot recibe la configuración de recepcionista
    const cfg = await api().get(`/api/t/${A.slug}/webhooks/bot-config`).set('x-api-key', A.keys['whatsapp-bot']);
    assert.equal(cfg.status, 200);
    assert.equal(cfg.body.atiendex?.activo ?? cfg.body.config?.atiendex?.activo, true);
  });

  it('métricas: turnos del bot, fuera de horario, ausencias, ocupación e ingresos', async () => {
    const m = await ag('get', `/metricas?desde=${T.hoy('America/Argentina/Buenos_Aires')}&hasta=${T.sumarDias(D, 10)}`);
    assert.equal(m.status, 200);
    const x = m.body.metricas;
    assert.ok(x.turnos >= 5);
    assert.ok(x.turnos_bot >= 3);
    assert.ok(Array.isArray(x.ocupacion) && x.ocupacion.length === 1);
    assert.ok('ingresos_estimados' in x && 'ausencias_evitadas' in x && 'fuera_horario' in x);
  });

  it('charlas por rubro: consultorio (usted, salud) y estética (seña)', async () => {
    const tokB = await login(B);
    const r = await enT(B, () => require('../services/agenda/demo').sembrar('consultorio'));
    assert.ok(r.turnos > 20);
    await api().put('/api/agenda/ajustes/reglas').set('X-Tenant', B.slug).set(auth(tokB)).send({ anticipacion_min_horas: 2 });
    const tel = '5491155559001';
    const ctx = await wh(B, '/agenda-contexto', { telefono: tel, texto: 'buenas, atienden OSDE?' });
    assert.equal(ctx.body.agenda.bot.tono, 'usted');
    assert.equal(ctx.body.agenda.negocio.es_salud, true);
    assert.match(ctx.body.agenda.negocio.obras_sociales, /OSDE/);
    const analisis = ctx.body.agenda.servicios.find((s) => /Análisis/.test(s.nombre));
    assert.match(analisis.indicaciones, /ayunas/);
    // Pide con la Dra. Gómez: solo sus horarios (lunes, miércoles y viernes a la mañana)
    const dra = ctx.body.agenda.profesionales.find((p) => /Gómez/.test(p.nombre));
    const of = await wh(B, '/agenda-accion', { telefono: tel, nombre_wa: 'Roberto', datos: { accion: 'ofrecer', servicio_id: analisis.id, profesional_id: dra.id } });
    assert.equal(of.body.accion, 'ofrecer');
    for (const o of of.body.opciones) {
      assert.equal(o.profesional_id, dra.id);
      assert.ok([1, 3, 5].includes(T.diaSemana(o.inicio.slice(0, 10))) && o.inicio.slice(11) < '13:00');
    }
    assert.match(of.body.mensajes[0], /Responda con el número/);
    const res = await wh(B, '/agenda-contexto', { telefono: tel, texto: '1' });
    assert.equal(res.body.accion, 'reservado');
    assert.match(res.body.mensajes[0], /le reservé/);
    assert.match(res.body.mensajes[0], /ayunas/, 'manda las indicaciones previas');
    // Estética: la depilación pide seña, pero sin MP conectado no la cobra
    await enT(B, () => require('../services/agenda/demo').sembrar('estetica'));
    const c2 = await wh(B, '/agenda-contexto', { telefono: '5491155559002', texto: 'hola' });
    const dep = c2.body.agenda.servicios.find((s) => /Depilación/.test(s.nombre));
    assert.equal(dep.sena, 10000);
    const of2 = await wh(B, '/agenda-accion', { telefono: '5491155559002', datos: { accion: 'ofrecer', servicio_id: dep.id, franja: 'manana' } });
    assert.ok(of2.body.opciones.every((o) => o.inicio.slice(11) < '13:00'));
    const r2 = await wh(B, '/agenda-contexto', { telefono: '5491155559002', texto: '3' });
    assert.ok(['reservado'].includes(r2.body.accion) || of2.body.opciones.length < 3);
    // Métricas de la demo
    const m = (await api().get('/api/agenda/metricas').set('X-Tenant', B.slug).set(auth(tokB))).body.metricas;
    assert.ok(m.turnos > 0 && m.ingresos_estimados > 0);
  });

  it('borrar un cliente (Ley 25.326) se lleva sus turnos y su lugar en la espera', async () => {
    const c = await ag('post', '/clientes').send({ nombre: 'Para Borrar', telefono: '1155550999' });
    assert.equal(c.status, 201);
    await ag('post', '/turnos').send({ cliente_id: c.body.cliente.id, servicio_id: servCorte.id, profesional_id: prof.id, inicio: `${T.sumarDias(D, 7)} 09:00` });
    assert.equal((await ag('delete', `/clientes/${c.body.cliente.id}`)).status, 200);
    assert.equal((await E.enBase(A, 'SELECT id FROM ag_turnos WHERE cliente_id = ?', [c.body.cliente.id])).length, 0);
    const aud = await E.esperar(async () => {
      const [rows] = await require('../tenancy/control').getControlPool().execute("SELECT id FROM audit_log WHERE tenant_id = ? AND accion = 'agenda_borrar_cliente'", [A.id]);
      return rows.length;
    }, { ms: 3000, cada: 200 });
    assert.ok(aud, 'queda en la auditoría');
  });

  it('al mover un turno su lugar figura libre; "Borrar pruebas" borra charlas sin cliente y cada uno las suyas', async () => {
    const dia = T.sumarDias(D, 7);
    const t = await ag('post', '/turnos').send({ cliente: { nombre: 'Mover Libre', telefono: '1155550888' }, servicio_id: servCorte.id, profesional_id: prof.id, inicio: `${dia} 11:00` });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const libres = async (q = '') => (await ag('get', `/disponibles?servicio_id=${servCorte.id}&profesional_id=${prof.id}&desde=${dia}&dias=1${q}`)).body.disponibles.map((x) => x.inicio.slice(11, 16));
    assert.ok(!(await libres()).includes('11:00'));
    assert.ok((await libres(`&excluir_turno_id=${t.body.turno.id}`)).includes('11:00'), 'el propio turno no ocupa su lugar al moverlo');

    const pref = require('../services/casa/config').PREFIJO_PRUEBA;
    const telV = `${pref}${String(A.ids.v1 % 10000).padStart(4, '0')}`;
    const telO = `${pref}9998`;
    for (const tel of [telV, telO]) await E.enBase(A, "INSERT INTO wa_messages (phone, direction, message) VALUES (?, 'in', 'cuánto sale el corte?')", [tel]);
    const tokV = (await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email: 'vend1@test.local', password: E.PASSWORD })).body.token;
    assert.ok(tokV);
    const rv = await ag('delete', '/pruebas', tokV);
    assert.equal(rv.status, 200, JSON.stringify(rv.body));
    assert.equal(rv.body.mensajes, 1, 'borra la charla de prueba aunque no haya cliente');
    assert.equal((await E.enBase(A, 'SELECT id FROM wa_messages WHERE phone = ?', [telO])).length, 1, 'alguien del equipo no borra las pruebas de otro');
    const ro = await ag('delete', '/pruebas');
    assert.ok(ro.body.mensajes >= 1, 'incluye la charla de prueba del otro');
    assert.equal((await E.enBase(A, 'SELECT id FROM wa_messages WHERE phone LIKE ?', [`${pref}%`])).length, 0, 'el dueño borra todas');
  });

  it('prueba gratis: el primer abono se corre X días', async () => {
    const prueba = require('../services/cobranzas/pruebaGratis');
    const tenant = { id: A.id, plan: 'atx_solo' };
    const r = await prueba.iniciar(tenant, { dias: 14, hoy: '2026-12-08' });
    assert.deepEqual(r, { dias: 14, hasta: '2026-12-22' });
    assert.equal(await prueba.iniciar(tenant, { dias: 14, hoy: '2026-12-08' }), null, 'no la reinicia');
    const e = await prueba.estado(A.id, '2026-12-10');
    assert.equal(e.activa, true);
    assert.equal(e.dias_restantes, 12);
  });
});
