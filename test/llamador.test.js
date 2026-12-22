/**
 * Tests del Llamador IA: teléfonos argentinos, horarios legales (domingos, feriados, sábados,
 * franjas), Registro No Llame (filtro y vigencia de 30 días), "no me llamen más" (baja inmediata y
 * para siempre), tope de gasto (corte automático), máximo 3 intentos en franjas distintas, modo
 * prueba, importación con resumen, resultado en el CRM (lead + tarea), webhooks firmados,
 * grabaciones solo para gestores y superadmin, retención, registro exportable y simulador.
 * Usa un Retell falso (RETELL_API_URL) y corre el motor a mano (LLAMADOR_JOBS=0 en el server).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const request = require('supertest');

const KEY = `key_test_${crypto.randomBytes(8).toString('hex')}`;

// ---------- Retell falso ----------
const R = { llms: [], agentes: [], llamadas: new Map(), borradas: [], n: 0 };
function iniciarRetell() {
  return new Promise((resolve) => {
    R.srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        const body = b ? JSON.parse(b) : null;
        const json = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
        const p = new URL(req.url, 'http://x').pathname;
        if (p.startsWith('/audio/')) { res.writeHead(200, { 'Content-Type': 'audio/wav' }); return res.end(Buffer.from('RIFF-audio-de-prueba')); }
        if (req.headers.authorization !== `Bearer ${KEY}`) return json({ message: 'unauthorized' }, 401);
        if (req.method === 'POST' && p === '/create-retell-llm') { R.llms.push(body); return json({ llm_id: `llm_${R.llms.length}` }); }
        if (req.method === 'PATCH' && p.startsWith('/update-retell-llm/')) { R.llms.push(body); return json({ llm_id: p.split('/').pop() }); }
        if (req.method === 'POST' && p === '/create-agent') { R.agentes.push(body); return json({ agent_id: `agent_${R.agentes.length}` }); }
        if (req.method === 'PATCH' && p.startsWith('/update-agent/')) { R.agentes.push(body); return json({ agent_id: p.split('/').pop() }); }
        if (req.method === 'POST' && p === '/v2/create-phone-call') {
          const id = `call_${++R.n}`;
          R.llamadas.set(id, { call_id: id, call_status: 'registered', from_number: body.from_number, to_number: body.to_number, agent_id: body.override_agent_id, metadata: body.metadata, retell_llm_dynamic_variables: body.retell_llm_dynamic_variables });
          return json({ call_id: id, call_status: 'registered' });
        }
        let m = /^\/v2\/get-call\/(.+)$/.exec(p);
        if (m) return R.llamadas.has(m[1]) ? json(R.llamadas.get(m[1])) : json({ message: 'not found' }, 404);
        m = /^\/v2\/delete-call\/(.+)$/.exec(p);
        if (m && req.method === 'DELETE') { R.borradas.push(m[1]); return json({}); }
        json({ message: `no existe ${p}` }, 404);
      });
    });
    R.srv.listen(0, '127.0.0.1', () => { R.url = `http://127.0.0.1:${R.srv.address().port}`; resolve(); });
  });
}

let srv;
let E;
const api = () => request(srv.base);
const firmar = (cuerpo, ts = Date.now()) => `v=${ts},d=${crypto.createHmac('sha256', KEY).update(cuerpo + ts).digest('hex')}`;

describe('Llamador IA', () => {
  let L; let tok; let tokVend; let saTok; let enT;
  let motor; let horario; let tel;
  let camp; let D;
  const auth = (t) => ({ Authorization: `Bearer ${t}` });
  const ll = (m, ruta, t = tok) => api()[m](`/api/llamador${ruta}`).set('X-Tenant', L.slug).set(auth(t));
  const sa = (m, ruta) => api()[m](`/api/superadmin${ruta}`).set(auth(saTok));
  const a = (fecha, hhmm) => new Date(`${fecha}T${hhmm}:00-03:00`);
  const db = (sql, p = []) => E.enBase(L, sql, p);
  const ciclo = (ahora) => enT(L, () => motor.ciclo({ ahora }));
  const llamadaDe = (to) => [...R.llamadas.values()].filter((c) => c.to_number === to).at(-1);
  /** Webhook firmado de Retell. */
  const webhook = (event, call, firma = null) => {
    const cuerpo = JSON.stringify({ event, call });
    return api().post('/api/public/llamador/webhook/retell').set('Content-Type', 'application/json').set('x-retell-signature', firma || firmar(cuerpo)).send(cuerpo);
  };
  const terminar = (id, extra) => {
    const c = { ...R.llamadas.get(id), call_status: 'ended', start_timestamp: Date.now() - 100000, end_timestamp: Date.now(), ...extra };
    R.llamadas.set(id, c);
    return c;
  };
  const csv = [
    'Nombre;Teléfono;Consultó por;Cuándo;Vendedor;Notas',
    'Juan Pérez;011 15 4444-0001;Fiat Cronos;marzo;Ana;quería financiación',
    'Juan repetido;+54 9 11 4444-0001;Fiat Cronos;;;',
    'Ana sin área;15 4444 5555;;;;',
    'Pedro;11 4444 0002;Toro;;;',
    'Sofía;11 4444 0003;Pulse;;;',
    'Luis;351 555 0004;Strada;;;',
    'Marta;11 4444 0005;Argo;abril;Ana;',
  ].join('\n');
  const archivo = { nombre: 'leads.csv', base64: Buffer.from(csv).toString('base64') };

  before(async () => {
    await iniciarRetell();
    Object.assign(process.env, { LLAMADOR_HABILITADO: '1', RETELL_API_KEY: KEY, RETELL_API_URL: R.url, PUBLIC_API_URL: 'https://api.pymeatenta.test/api', LLAMADOR_TELEFONIA_USD_MIN: '0.3488', LLAMADOR_PLATAFORMA_USD_MIN: '0.08' });
    E = require('../testing/entorno');
    motor = require('../services/llamador/motor');
    horario = require('../services/llamador/horario');
    tel = require('../services/llamador/telefono');
    const { runWithTenant } = require('../tenancy/context');
    const registry = require('../tenancy/registry');
    enT = async (t, fn) => { registry.invalidate(); return runWithTenant(await registry.getById(t.id), fn); };
    await E.preparar();
    L = await E.crearTenant('lla', { modulos: { llamador: false } });
    await E.crearSuperadmin();
    const { levantarServer } = require('../scripts/lib/test-server');
    srv = await levantarServer({
      TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '500', AGENT_DISABLED: '1', RESEND_API_KEY: '', AGENDA_JOBS: '0', LLAMADOR_JOBS: '0', LLAMADOR_HABILITADO: '1',
      RETELL_API_KEY: KEY, RETELL_API_URL: R.url, PUBLIC_API_URL: 'https://api.pymeatenta.test/api', OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '',
    });
    saTok = (await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD })).body.token;
    const login = async (email) => (await api().post('/api/auth/login').set('X-Tenant', L.slug).send({ email, password: E.PASSWORD })).body.token;
    tok = await login('owner@test.local');
    tokVend = await login('vend1@test.local');
    assert.ok(saTok && tok && tokVend, 'logins');
    // Un día hábil (lunes a viernes, no feriado) a 3+ días
    const T = require('../services/agenda/tiempo');
    const feriados = require('../services/agenda/feriados');
    D = T.sumarDias(T.hoy('America/Argentina/Buenos_Aires'), 3);
    while (feriados.nacional(D) || [0, 6].includes(new Date(`${D}T12:00:00Z`).getUTCDay())) D = T.sumarDias(D, 1);
  });

  after(async () => {
    if (srv) await srv.stop();
    R.srv?.close();
    if (E) await E.limpiar();
  });

  it('teléfonos argentinos: todo queda +54 9 sin 0 ni 15; sin código de área o largo raro, inválido', () => {
    assert.equal(tel.normalizar('011 15 4444-5555').tel, '5491144445555');
    assert.equal(tel.normalizar('+54 9 351 555-1234').tel, '5493515551234');
    assert.equal(tel.normalizar('0351 15 555 1234').tel, '5493515551234');
    assert.equal(tel.normalizar('+54 11 4444 5555').tel, '5491144445555');
    assert.equal(tel.normalizar('02954 15 123456').tel, '5492954123456');
    assert.equal(tel.normalizar('15 4444 5555').motivo, 'sin código de área');
    assert.equal(tel.normalizar('123').ok, false);
    assert.equal(tel.formato('5491144445555'), '+54 9 11 4444-5555');
  });

  it('horarios legales: lunes a viernes 9 a 20, sábados 9 a 13; nunca domingos ni feriados; la llamada entra entera antes del cierre', () => {
    assert.equal(horario.puedeLlamar(a(D, '08:59')).ok, false);
    assert.equal(horario.puedeLlamar(a(D, '09:00')).ok, true);
    assert.equal(horario.puedeLlamar(a(D, '19:50'), null, 240).ok, true);
    assert.match(horario.puedeLlamar(a(D, '19:57'), null, 240).motivo, /hasta las 20/);
    assert.match(horario.puedeLlamar(a('2026-12-13', '11:00')).motivo, /domingo/);
    assert.match(horario.puedeLlamar(a('2026-12-25', '11:00')).motivo, /feriado/);
    assert.equal(horario.puedeLlamar(a('2026-12-12', '12:00')).ok, true, 'sábado a las 12');
    assert.equal(horario.puedeLlamar(a('2026-12-12', '13:30')).ok, false, 'sábado después de las 13');
    assert.throws(() => horario.validar({ semana: { desde: '08:00', hasta: '20:00' } }), /Ley 26.951/);
    assert.throws(() => horario.validar({ semana: { desde: '09:00', hasta: '21:00' } }), /Ley 26.951/);
    assert.equal(horario.puedeLlamar(a(D, '18:30'), { semana: { desde: '10:00', hasta: '18:00' }, sabado: null }).ok, false, 'la campaña lo puede achicar');
    // Reintento: otra franja y al menos 2 horas después
    const p = horario.proximoIntento({ desde: a(D, '10:00'), ultimo: a(D, '10:00'), usadas: ['manana'], maxDuracionSeg: 240 });
    assert.equal(p.toISOString(), a(D, '13:00').toISOString());
    const p2 = horario.proximoIntento({ desde: a(D, '10:00'), ultimo: a(D, '10:00'), usadas: ['manana', 'tarde', 'noche'] });
    assert.equal(p2, null, 'las tres franjas usadas: no hay más intentos');
  });

  it('superadmin: alta del producto por cuenta (proveedor, número saliente, voces, tope, modo prueba); el módulo apagado no se ve', async () => {
    assert.equal((await ll('get', '/resumen')).status, 403, 'sin el módulo');
    const r = await sa('put', `/tenants/${L.id}/llamador`).send({
      activo: true, numeros_salientes: ['+54 11 5000-0000'], voces: [{ id: '11labs-Agustina', nombre: 'Agustina' }], tope_usd_mes: 5,
      modo_prueba: true, numeros_prueba: ['11 4444 0005'], max_simultaneas: 2,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.config.numeros_salientes[0], '541150000000');
    assert.equal(r.body.config.numeros_prueba[0], '5491144440005');
    assert.equal((await sa('put', `/tenants/${L.id}/llamador`).send({ numeros_prueba: ['15 123'] })).status, 400);
    const v = await sa('get', `/tenants/${L.id}/llamador`);
    assert.equal(v.body.activo, true);
    assert.equal(v.body.tablas, true, 'la migración 017 creó las tablas');
    assert.deepEqual(v.body.proveedores.map((p) => [p.nombre, p.configurado]), [['retell', true]]);
    assert.ok(!JSON.stringify(v.body).includes(KEY), 'la key nunca sale');
    await new Promise((x) => setTimeout(x, 700));
  });

  it('solo el dueño, un admin o un gerente usan el Llamador (un vendedor no)', async () => {
    const r = await ll('get', '/resumen');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.proveedor.configurado, true);
    assert.equal(r.body.cumplimiento.registro.vigente, false);
    assert.match(r.body.apertura, /asistente virtual/);
    assert.match(r.body.apertura, /se graba/);
    assert.equal((await ll('get', '/resumen', tokVend)).status, 403);
  });

  it('campaña: el horario no puede salirse del rango legal; voz y número saliente solo los habilitados', async () => {
    let r = await ll('post', '/campanias').send({ nombre: 'Fuera de hora', horario: { semana: { desde: '08:00', hasta: '20:00' } } });
    assert.equal(r.status, 400);
    r = await ll('post', '/campanias').send({ nombre: 'Otra voz', voz: 'voz-no-habilitada' });
    assert.equal(r.status, 400);
    r = await ll('post', '/campanias').send({ nombre: 'Recuperar 2025', objetivo: 'agendar', detalle_objetivo: 'Invitar a ver los 0km', transferir_a: '11 4000 1234', simultaneas: 2 });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    camp = r.body.campania;
    assert.equal(camp.numero_saliente, '541150000000');
    assert.equal(camp.voz, '11labs-Agustina');
    assert.equal(camp.max_intentos, 3);
    assert.match(camp.guion, /agendar|vendedor/);
    assert.equal((await ll('put', `/campanias/${camp.id}`).send({ max_intentos: 4 })).status, 400, 'máximo 3 intentos');
  });

  it('Registro No Llame: archivo de más de 30 días rechazado; se carga y queda vigente', async () => {
    const vieja = new Date(Date.now() - 3 * 3600 * 1000 - 31 * 86400000).toISOString().slice(0, 10);
    let r = await ll('post', `/registro-no-llame?fecha_descarga=${vieja}`).set('Content-Type', 'text/plain').send('1144440002\n');
    assert.equal(r.status, 400);
    assert.match(r.body.error, /más de 30 días/);
    r = await ll('post', '/registro-no-llame?archivo=nollame.txt').set('Content-Type', 'text/plain').send('telefono\n1144440002\n0351-4999999\n');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.registro.vigente, true);
    assert.equal(r.body.registro.numeros, 2);
  });

  it('"no me llamen más" cargado a mano; carga de la base con mapeo, resumen antes de confirmar y check de leads propios', async () => {
    assert.equal((await ll('post', '/no-llamar').send({ telefono: '11 4444 0003' })).status, 201);
    let r = await ll('post', `/campanias/${camp.id}/importar`).send(archivo);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.mapeo.telefono, 1);
    assert.equal(r.body.mapeo.nombre, 0);
    assert.equal(r.body.mapeo.consulta, 2);
    const mapeo = r.body.mapeo;
    r = await ll('post', `/campanias/${camp.id}/importar`).send({ ...archivo, mapeo });
    assert.deepEqual(r.body.resumen, { filas: 7, validos: 5, invalidos: 1, duplicados: 1, en_registro_no_llame: 1, en_no_llamar: 1, ya_en_campania: 0, a_cargar: 3 });
    assert.equal(r.body.invalidos[0].motivo, 'sin código de área');
    assert.equal((await db('SELECT COUNT(*) AS n FROM ll_contactos'))[0].n, 0, 'el resumen no guarda nada');
    r = await ll('post', `/campanias/${camp.id}/importar`).send({ ...archivo, mapeo, confirmar: true });
    assert.equal(r.status, 400, 'sin el check de leads propios');
    assert.match(r.body.error, /leads propios/);
    r = await ll('post', `/campanias/${camp.id}/importar`).send({ ...archivo, mapeo, confirmar: true, propios: true });
    assert.equal(r.body.cargados, 3);
    const cs = await db('SELECT telefono, contexto FROM ll_contactos WHERE campania_id = ? ORDER BY id', [camp.id]);
    assert.deepEqual(cs.map((c) => c.telefono), ['5491144440001', '5493515550004', '5491144440005']);
    const ctx = typeof cs[0].contexto === 'string' ? JSON.parse(cs[0].contexto) : cs[0].contexto;
    assert.equal(ctx.consulta, 'Fiat Cronos');
    assert.equal(ctx.con_quien, 'Ana');
  });

  it('arranca: agente en el proveedor con la apertura obligatoria, reglas, transferencia y análisis', async () => {
    const r = await ll('post', `/campanias/${camp.id}/activar`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.campania.estado, 'activa');
    const llm = R.llms.at(-1);
    assert.match(llm.begin_message, /Te llamo de .+\. Te aviso que soy un asistente virtual y que la llamada se graba/);
    assert.match(llm.general_prompt, /NUNCA inventes precios/);
    assert.match(llm.general_prompt, /voseo/);
    assert.ok(llm.general_tools.some((t) => t.type === 'transfer_call' && t.transfer_destination.number === '+5491140001234'));
    assert.ok(llm.general_tools.some((t) => t.name === 'no_llamar_mas' && t.url === 'https://api.pymeatenta.test/api/public/llamador/funcion/retell'));
    const ag = R.agentes.at(-1);
    assert.equal(ag.voice_id, '11labs-Agustina');
    assert.equal(ag.webhook_url, 'https://api.pymeatenta.test/api/public/llamador/webhook/retell');
    assert.equal(ag.enable_voicemail_detection, true);
    assert.ok(ag.post_call_analysis_data.some((x) => x.name === 'resultado'));
  });

  it('nunca domingos ni feriados ni fuera de hora; modo prueba: solo el número de prueba', async () => {
    assert.equal((await ciclo(a('2026-12-13', '11:00'))).discadas, 0, 'domingo');
    assert.equal((await ciclo(a('2026-12-25', '11:00'))).discadas, 0, 'feriado');
    assert.equal((await ciclo(a(D, '20:30'))).discadas, 0, 'de noche');
    const r = await ciclo(a(D, '10:00'));
    assert.equal(r.discadas, 1);
    const c = llamadaDe('+5491144440005');
    assert.ok(c, 'llamó a Marta (número de prueba)');
    assert.equal(c.from_number, '+541150000000');
    assert.equal(c.metadata.tenant, L.slug);
    assert.equal(c.retell_llm_dynamic_variables.nombre, 'Marta');
    assert.equal(c.retell_llm_dynamic_variables.consulta, 'Argo');
    assert.equal(R.llamadas.size, 1, 'a nadie más');
  });

  it('webhook: firma inválida rechazada; charla analizada -> interesado, lead y tarea en el CRM, montos inventados marcados, consumo', async () => {
    const c = llamadaDe('+5491144440005');
    assert.equal((await webhook('call_started', { ...c, call_status: 'ongoing' }, 'v=1,d=00')).status, 401);
    assert.equal((await webhook('call_started', { ...c, call_status: 'ongoing' })).status, 200);
    const transcript = 'Agent: Hola, ¿hablo con Marta? Te llamo de...\nUser: Sí, ¿qué tal?\nAgent: El Argo tiene un descuento de $ 99.999.\nUser: Me interesa, escribanme por WhatsApp.';
    const fin = terminar(c.call_id, { duration_ms: 95000, transcript, recording_url: `${R.url}/audio/${c.call_id}`, disconnection_reason: 'user_hangup' });
    assert.equal((await webhook('call_ended', fin)).status, 200);
    let [l] = await db('SELECT * FROM ll_llamadas WHERE proveedor_id = ?', [c.call_id]);
    assert.equal(l.procesada_at, null, 'espera el análisis para clasificar');
    const analizada = terminar(c.call_id, {
      ...fin, call_cost: { combined_cost: 12 },
      call_analysis: { call_summary: 'Marta sigue interesada en el Argo y quiere que la contacten por WhatsApp.', custom_analysis_data: { resultado: 'interesado', puntaje: 80, acepta_whatsapp: true, pidio_no_llamar: false } },
    });
    assert.equal((await webhook('call_analyzed', analizada)).status, 200);
    assert.equal((await webhook('call_analyzed', analizada)).status, 200, 'repetido: no se procesa dos veces');
    [l] = await db('SELECT * FROM ll_llamadas WHERE proveedor_id = ?', [c.call_id]);
    assert.equal(l.resultado, 'interesado');
    assert.equal(l.puntaje, 80);
    assert.equal(l.duracion_seg, 95);
    assert.equal(Number(l.costo_usd), 0.8176, '0,12 del proveedor + 2 minutos de telefonía a 0,3488');
    assert.equal(l.costo_real, 1);
    assert.match(JSON.stringify(l.alertas), /99\.999/);
    const [lead] = await db("SELECT * FROM leads WHERE telefono = '5491144440005'");
    assert.ok(lead, 'creó el lead');
    assert.equal(lead.nombre, 'Marta');
    const notas = await db('SELECT texto FROM notas_internas WHERE lead_id = ? ORDER BY id', [lead.id]);
    assert.match(notas.map((n) => n.texto).join('\n'), /Llamador IA .*Interesado · interés 80\/100/);
    assert.match(notas.map((n) => n.texto).join('\n'), /no se le pudo escribir/, 'aceptó WhatsApp pero el bot no está: queda la nota');
    const tareas = await db('SELECT * FROM tareas_asignadas WHERE lead_id = ?', [lead.id]);
    assert.equal(tareas.length, 1);
    assert.equal(tareas[0].prioridad, 'alta');
    const [k] = await db("SELECT * FROM ll_contactos WHERE telefono = '5491144440005'");
    assert.equal(k.estado, 'terminado');
    assert.equal(k.lead_id, lead.id);
    const [cons] = await require('../tenancy/control').getControlPool().query('SELECT * FROM llamador_consumo WHERE tenant_id = ?', [L.id]);
    assert.equal(cons[0].segundos, 95);
    assert.equal(Number(cons[0].costo_usd), 0.8176);
  });

  it('"no me llamen más" en la llamada: baja inmediata, no se puede sacar y nunca más se lo llama (en ninguna campaña)', async () => {
    await sa('put', `/tenants/${L.id}/llamador`).send({ modo_prueba: false });
    await new Promise((x) => setTimeout(x, 700));
    const r = await ciclo(a(D, '10:00'));
    assert.equal(r.discadas, 2, 'Juan y Luis (2 simultáneas)');
    const juan = llamadaDe('+5491144440001');
    const cuerpo = JSON.stringify({ name: 'no_llamar_mas', args: { motivo: 'no me llamen más' }, call: { call_id: juan.call_id, metadata: juan.metadata } });
    const f = await api().post('/api/public/llamador/funcion/retell').set('Content-Type', 'application/json').set('x-retell-signature', firmar(cuerpo)).send(cuerpo);
    assert.equal(f.status, 200, JSON.stringify(f.body));
    assert.match(f.body.result, /no lo vamos a llamar más/);
    const [nl] = await db("SELECT * FROM ll_no_llamar WHERE telefono = '5491144440001'");
    assert.equal(nl.origen, 'llamada', 'quedó en la lista en el momento, durante la llamada');
    assert.equal((await ll('delete', '/no-llamar/5491144440001')).status, 409, 'lo pedido en una llamada no se saca');
    const fin = terminar(juan.call_id, { duration_ms: 30000, transcript: 'Agent: Hola\nUser: No me llamen más', disconnection_reason: 'agent_hangup',
      call_analysis: { call_summary: 'Pidió que no lo llamen más.', custom_analysis_data: { resultado: 'no_llamar', pidio_no_llamar: true } } });
    await webhook('call_analyzed', fin);
    const [l] = await db('SELECT resultado FROM ll_llamadas WHERE proveedor_id = ?', [juan.call_id]);
    assert.equal(l.resultado, 'no_llamar');
    // Otra campaña con la misma base: Juan no entra
    const c2 = (await ll('post', '/campanias').send({ nombre: 'Segunda vuelta' })).body.campania;
    const prev = await ll('post', `/campanias/${c2.id}/importar`).send(archivo);
    const res = await ll('post', `/campanias/${c2.id}/importar`).send({ ...archivo, mapeo: prev.body.mapeo });
    assert.equal(res.body.resumen.en_no_llamar, 2, 'Sofía (a mano) y Juan (en la llamada)');
    // Aunque se cuele un contacto, el chequeo final antes de discar lo excluye
    await db("INSERT INTO ll_contactos (campania_id, nombre, telefono) VALUES (?, 'Juan colado', '5491144440001')", [c2.id]);
    await db("UPDATE ll_campanias SET estado = 'activa', propios_confirmado_at = UTC_TIMESTAMP() WHERE id = ?", [c2.id]);
    const antes = R.llamadas.size;
    await ciclo(a(D, '16:00'));
    assert.ok(![...R.llamadas.values()].slice(antes).some((x) => x.to_number === '+5491144440001'), 'nunca más se lo llama');
    const [colado] = await db("SELECT estado, excluido_motivo FROM ll_contactos WHERE campania_id = ? AND telefono = '5491144440001'", [c2.id]);
    assert.deepEqual([colado.estado, colado.excluido_motivo], ['excluido', 'no_llamar']);
    await db("UPDATE ll_campanias SET estado = 'terminada' WHERE id = ?", [c2.id]);
    // Se limpian las llamadas de la segunda campaña para el resto de los tests
    for (const x of [...R.llamadas.values()].slice(antes)) terminar(x.call_id, { duration_ms: 0, disconnection_reason: 'dial_no_answer' });
    await db("UPDATE ll_llamadas SET estado = 'terminada', resultado = 'no_atendio', procesada_at = UTC_TIMESTAMP() WHERE campania_id = ?", [c2.id]);
  });

  it('máximo 3 intentos por número, cada uno en una franja distinta (no atendió / contestador)', async () => {
    const luis = '+5493515550004';
    const sinAtender = async (motivo = 'dial_no_answer') => {
      const c = llamadaDe(luis);
      await webhook('call_ended', terminar(c.call_id, { duration_ms: 0, disconnection_reason: motivo }));
    };
    await sinAtender();
    let [k] = await db("SELECT * FROM ll_contactos WHERE campania_id = ? AND telefono = '5493515550004'", [camp.id]);
    assert.equal(k.estado, 'pendiente');
    assert.equal(k.intentos, 1);
    assert.notEqual(horario.franjaDe(horario.local(new Date(k.proximo_at)).min), 'manana', 'el reintento es en otra franja');
    await db('UPDATE ll_contactos SET proximo_at = NULL WHERE id = ?', [k.id]);
    let n = R.llamadas.size;
    await ciclo(a(D, '11:30'));
    assert.equal(R.llamadas.size, n, 'a la mañana otra vez no');
    await db('UPDATE ll_contactos SET proximo_at = NULL WHERE id = ?', [k.id]);
    await ciclo(a(D, '14:00'));
    assert.equal(R.llamadas.size, n + 1, 'a la tarde sí (2.º intento)');
    await sinAtender('voicemail_reached');
    const [cont] = await db("SELECT resultado FROM ll_llamadas WHERE telefono = '5493515550004' ORDER BY id DESC LIMIT 1");
    assert.equal(cont.resultado, 'contestador');
    await db('UPDATE ll_contactos SET proximo_at = NULL WHERE id = ?', [k.id]);
    n = R.llamadas.size;
    await ciclo(a(D, '18:00'));
    assert.equal(R.llamadas.size, n + 1, 'a la noche (3.er intento)');
    await sinAtender();
    [k] = await db('SELECT * FROM ll_contactos WHERE id = ?', [k.id]);
    assert.equal(k.intentos, 3);
    assert.equal(k.estado, 'terminado', 'no hay 4.º intento');
    n = R.llamadas.size;
    await ciclo(a(D, '19:00'));
    assert.equal(R.llamadas.size, n);
    const [c] = await db('SELECT estado FROM ll_campanias WHERE id = ?', [camp.id]);
    assert.equal(c.estado, 'terminada', 'sin nadie más para llamar, la campaña termina');
  });

  it('tope de gasto: al llegar, se cortan las campañas en el momento y no se disca nada', async () => {
    await ll('post', `/campanias/${camp.id}/importar`).send({ nombre: 'mas.csv', base64: Buffer.from('nombre,telefono\nCarla,11 4444 0009\n').toString('base64'), mapeo: { nombre: 0, telefono: 1 }, confirmar: true, propios: true });
    assert.equal((await ll('post', `/campanias/${camp.id}/activar`)).status, 200);
    await sa('put', `/tenants/${L.id}/llamador`).send({ tope_usd_mes: 1 });
    await new Promise((x) => setTimeout(x, 700));
    const n = R.llamadas.size;
    const r = await ciclo(a(D, '10:30'));
    assert.equal(r.discadas, 0);
    assert.match(r.motivo, /tope de gasto/);
    assert.equal(R.llamadas.size, n);
    const [c] = await db('SELECT estado, pausa_motivo FROM ll_campanias WHERE id = ?', [camp.id]);
    assert.equal(c.estado, 'pausada');
    assert.match(c.pausa_motivo, /tope de gasto/);
    const act = await ll('post', `/campanias/${camp.id}/activar`);
    assert.equal(act.status, 409, 'no arranca con el tope alcanzado');
    assert.match(act.body.error, /tope/);
    const [cons] = await require('../tenancy/control').getControlPool().query('SELECT corte_at FROM llamador_consumo WHERE tenant_id = ?', [L.id]);
    assert.ok(cons[0].corte_at, 'queda registrado el corte');
    await sa('put', `/tenants/${L.id}/llamador`).send({ tope_usd_mes: 50 });
  });

  it('Registro No Llame vencido (más de 30 días): ninguna campaña arranca y las activas se pausan', async () => {
    await new Promise((x) => setTimeout(x, 700));
    assert.equal((await ll('post', `/campanias/${camp.id}/activar`)).status, 200);
    const vieja = new Date(Date.now() - 3 * 3600 * 1000 - 31 * 86400000).toISOString().slice(0, 10);
    await db("UPDATE ll_ajustes SET valor = JSON_SET(valor, '$.fecha_descarga', ?) WHERE clave = 'registro_nollame'", [vieja]);
    const r = await ciclo(a(D, '10:30'));
    assert.equal(r.discadas, 0);
    assert.match(r.motivo, /Registro No Llame tiene 3\d días/);
    const act = await ll('post', `/campanias/${camp.id}/activar`);
    assert.equal(act.status, 409);
    assert.ok(act.body.faltan.some((f) => /Registro No Llame/.test(f)));
  });

  it('grabaciones: el dueño y el superadmin las escuchan (sin ver el link del proveedor); un vendedor no; retención automática', async () => {
    const [l] = await db("SELECT id FROM ll_llamadas WHERE resultado = 'interesado'");
    const det = await ll('get', `/llamadas/${l.id}`);
    assert.equal(det.status, 200);
    assert.match(det.body.llamada.transcripcion, /Me interesa/);
    assert.ok(!JSON.stringify(det.body).includes('/audio/'), 'el link del proveedor no sale');
    const g = await ll('get', `/llamadas/${l.id}/grabacion`).buffer(true).parse((res, cb) => { const ch = []; res.on('data', (c) => ch.push(c)); res.on('end', () => cb(null, Buffer.concat(ch))); });
    assert.equal(g.status, 200);
    assert.equal(g.body.toString(), 'RIFF-audio-de-prueba');
    assert.equal((await ll('get', `/llamadas/${l.id}/grabacion`, tokVend)).status, 403);
    const gs = await sa('get', `/tenants/${L.id}/llamador/llamadas/${l.id}/grabacion`);
    assert.equal(gs.status, 200);
    const [aud] = await require('../tenancy/control').getControlPool().query("SELECT COUNT(*) AS n FROM audit_log WHERE tenant_id = ? AND accion = 'llamador_escuchar_grabacion'", [L.id]);
    assert.equal(aud[0].n, 2, 'cada escucha queda en Auditoría');
    // Retención: más vieja que los días configurados -> se borra en el proveedor
    assert.equal((await ll('put', '/ajustes').send({ retencion_dias: 30 })).status, 200);
    await db('UPDATE ll_llamadas SET created_at = NOW() - INTERVAL 31 DAY WHERE id = ?', [l.id]);
    const n = await enT(L, () => motor.retencion());
    assert.ok(n >= 1);
    const [b] = await db('SELECT tiene_grabacion, grabacion_borrada_at FROM ll_llamadas WHERE id = ?', [l.id]);
    assert.equal(b.tiene_grabacion, 0);
    assert.ok(b.grabacion_borrada_at);
    assert.ok(R.borradas.length >= 1);
    assert.equal((await ll('get', `/llamadas/${l.id}/grabacion`)).status, 404);
  });

  it('registro de todas las llamadas salientes, exportable a Excel (para la autoridad)', async () => {
    const r = await ll('get', '/registro/exportar').buffer(true).parse((res, cb) => { const ch = []; res.on('data', (c) => ch.push(c)); res.on('end', () => cb(null, Buffer.concat(ch))); });
    assert.equal(r.status, 200);
    assert.equal(r.body.subarray(0, 2).toString(), 'PK');
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.body);
    const ws = wb.worksheets[0];
    assert.deepEqual(ws.getRow(1).values.slice(1, 8), ['Fecha y hora (AR)', 'Número', 'Nombre', 'Campaña', 'Intento', 'Duración (seg)', 'Resultado']);
    const [{ n }] = await db('SELECT COUNT(*) AS n FROM ll_llamadas');
    assert.equal(ws.rowCount - 1, n, 'todas las llamadas');
  });

  it('simulador: la apertura dice negocio, asistente virtual y que se graba; sin IA configurada avisa', async () => {
    let r = await ll('post', '/simulador').send({ campania_id: camp.id, historial: [], contacto: { nombre: 'Juan', consulta: 'un Cronos' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.texto, /^Hola, ¿hablo con Juan\? Te llamo de .+\. Te aviso que soy un asistente virtual y que la llamada se graba/);
    r = await ll('post', '/simulador').send({ campania_id: camp.id, historial: [{ rol: 'agente', texto: 'Hola' }, { rol: 'persona', texto: '¿Cuánto sale?' }] });
    assert.equal(r.status, 409);
  });

  it('superadmin: minutos, gasto y costo real por minuto de cada cuenta', async () => {
    const r = await sa('get', '/llamador');
    assert.equal(r.status, 200);
    const c = r.body.cuentas.find((x) => x.id === L.id);
    assert.ok(c.consumo.minutos > 0);
    assert.ok(c.consumo.usd_por_minuto_real > 0);
    assert.ok(r.body.variables.find((v) => v.nombre === 'RETELL_API_KEY').cargada);
    assert.ok(!JSON.stringify(r.body).includes(KEY));
  });
});
