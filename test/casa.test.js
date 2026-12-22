/**
 * Tests del bot del número de la plataforma (services/casa) y del límite de
 * conversaciones del bot (control de consumo, sin precios).
 * Levanta el server real contra la MySQL de desarrollo (como aislamiento.test.js).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');

const ENV = { PUBLIC_API_URL: 'https://api.alluma.test/api', MAIL_TRANSPORT: 'archivo' };
Object.assign(process.env, ENV);

const E = require('../testing/entorno');
// El número de la plataforma (services/casa) es el tenant de prueba "casa"
ENV.COBRANZAS_WA_SLUG = `${E.PREFIJO}casa`;
process.env.COBRANZAS_WA_SLUG = ENV.COBRANZAS_WA_SLUG;
const { levantarServer } = require('../scripts/lib/test-server');
const { getControlPool } = require('../tenancy/control');
const provision = require('../tenancy/provision');
const registry = require('../tenancy/registry');

let srv;
let sa;
const api = () => request(srv.base);
const comoSA = (r) => r.set('Authorization', `Bearer ${sa}`);
const txt = (r) => JSON.stringify(r.body);
const espera = (ms = 700) => new Promise((r) => setTimeout(r, ms));
const q = async (sql, p = []) => (await getControlPool().query(sql, p))[0];

async function loginDe(t) {
  const r = await api().post('/api/auth/login').set('X-Tenant', t.slug).send({ email: 'owner@test.local', password: E.PASSWORD });
  assert.equal(r.status, 200, txt(r));
  return r.body.token;
}
const como = (t, tok) => (r) => r.set('X-Tenant', t.slug).set('Authorization', `Bearer ${tok}`);
const usoIa = (t, tel) => api().get(`/api/t/${t.slug}/webhooks/uso-ia${tel ? `?telefono=${tel}` : ''}`).set('x-api-key', t.keys['whatsapp-bot']);
const tel = (n) => `54911700${String(n).padStart(5, '0')}`;

before(async () => {
  await E.preparar();
  await E.crearSuperadmin();
  srv = await levantarServer({
    ...ENV, TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '500', AGENT_DISABLED: '1', RESEND_API_KEY: '', IA_TOPE_USD_DEFAULT: '',
  });
  sa = (await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD })).body.token;
});

after(async () => {
  if (srv) await srv.stop();
  await E.limpiar();
});

// =====================================================================
describe('conversaciones del bot: límite por CRM, sin precios', () => {
  let T;
  let tok;
  before(async () => {
    T = await E.crearTenant('conv');
    await provision.actualizarTenant(T.id, { config: { conversaciones_mes: 5 } });
    registry.invalidate();
    await espera();
    tok = await loginDe(T);
  });

  it('cuenta contactos distintos del mes, no mensajes; avisa al 80 % y al 100 %', async () => {
    for (let i = 1; i <= 4; i++) {
      const r = await usoIa(T, tel(i));
      assert.equal(r.status, 200, txt(r));
      assert.equal(r.body.permitido, true);
      assert.equal(r.body.conversacion.nueva, true);
    }
    const otra = await usoIa(T, '+5491170000001'.replace(/\s|-/g, '')); // mismo contacto, otro formato
    assert.equal(otra.body.conversacion.nueva, false, 'el mismo contacto no suma otra conversación');
    const [{ n }] = await q('SELECT COUNT(*) AS n FROM conversaciones_mes WHERE tenant_id = ?', [T.id]);
    assert.equal(Number(n), 4);
    assert.deepEqual((await q('SELECT tipo FROM avisos WHERE tenant_id = ? ORDER BY id', [T.id])).map((a) => a.tipo), ['conversaciones_80']);
    assert.equal((await usoIa(T, tel(5))).body.permitido, true);
    assert.deepEqual((await q('SELECT tipo FROM avisos WHERE tenant_id = ? ORDER BY id', [T.id])).map((a) => a.tipo), ['conversaciones_80', 'conversaciones_100']);
    const alertas = await E.enBase(T, "SELECT message FROM alertas WHERE type = 'conversaciones' ORDER BY id");
    assert.equal(alertas.length, 2, 'el dueño recibe los avisos en el CRM');
    for (const a of alertas) assert.doesNotMatch(a.message, /\$|precio|abono|bloque/i, 'sin precios');
  });

  it('al llegar al límite las conversaciones nuevas se derivan (las que ya estaban siguen) y avisa', async () => {
    const r = await usoIa(T, tel(6));
    assert.equal(r.body.permitido, false, txt(r));
    assert.equal(r.body.motivo, 'tope_conversaciones');
    assert.ok(r.body.mensaje_derivacion, 'el bot recibe el mensaje para derivar');
    assert.equal((await usoIa(T, tel(2))).body.permitido, true, 'las conversaciones que ya estaban siguen');
    const [aviso] = await q("SELECT nivel FROM avisos WHERE tenant_id = ? AND tipo = 'conversaciones_tope'", [T.id]);
    assert.equal(aviso.nivel, 'critico');
    assert.equal((await q("SHOW TABLES LIKE 'bloques_conversaciones'")).length, 1, 'la tabla vieja queda (no se borra nada)');
  });

  it('el asistente del CRM se mide aparte (tope interno de respuestas) y el bot viejo sin teléfono sigue andando', async () => {
    const r = await api().post(`/api/t/${T.slug}/webhooks/uso-ia`).set('x-api-key', T.keys['whatsapp-bot']).send({ modelo: 'gpt-5-mini', tokens_entrada: 1000, tokens_salida: 100 });
    assert.equal(r.status, 200);
    const sinTel = await usoIa(T, null);
    assert.equal(sinTel.body.permitido, true, txt(sinTel));
    const ia = await como(T, tok)(api().get('/api/ia'));
    assert.equal(ia.body.usadas, 0, 'las respuestas del bot no cuentan contra el tope del asistente');
  });

  it('sin facturación: no existen las rutas de cobros, pagos ni Mercado Pago', async () => {
    assert.equal((await como(T, tok)(api().get('/api/facturacion'))).status, 404);
    assert.ok([400, 404].includes((await api().post('/api/pagos/mp/webhook').send({})).status), 'el webhook de Mercado Pago ya no existe');
    for (const ruta of ['/api/superadmin/cobranzas/resumen', '/api/superadmin/cobranzas/simulacro', `/api/superadmin/tenants/${T.id}/facturacion`]) {
      assert.equal((await comoSA(api().get(ruta))).status, 404, ruta);
    }
    const s = await comoSA(api().get('/api/superadmin/sistema'));
    assert.equal(s.status, 200, txt(s));
    assert.equal(s.body.mercadopago, undefined);
    assert.equal(s.body.cobranzas, undefined);
    assert.equal(s.body.arca, undefined);
    const ia = await comoSA(api().get('/api/superadmin/ia'));
    assert.equal(ia.body.planes, undefined, 'sin planes ni precios');
    assert.ok(ia.body.ajustes.ia_respuestas_mes_default >= 0, 'queda el límite de uso de IA');
    assert.equal((await comoSA(api().put('/api/superadmin/ia/planes/crm')).send({ precio_mensual: 1 })).status, 404);
  });
});

// =====================================================================
describe('bot del número de la plataforma: consultas, clientes, pausa y avisos', () => {
  let CASA;
  let CLI;
  let DEMO;
  const sufijo = String(Date.now()).slice(-5);
  const TEL_CLI = `54911710${sufijo}`;
  const TEL_DEMO = `54911720${sufijo}`;
  const TEL_PAG = `54911730${sufijo}`;
  const TEL_GOO = `54911740${sufijo}`;
  const TEL_ADMIN = `54911750${sufijo}`;
  const TEL_SPAM = `54911760${sufijo}`;
  const TEL_PRUEBA = '5491100009001';
  const wh = (ruta) => api().post(`/api/t/${CASA.slug}/webhooks/${ruta}`).set('x-api-key', CASA.keys['whatsapp-bot']);
  const entra = (tel, texto, extra = {}) => wh('wa-mensaje').send({ telefono: tel, direccion: 'in', texto, wa_id: `W${crypto.randomUUID()}`, timestamp: Date.now(), nombre: 'Prueba', ...extra });
  const turno = (tel, datos, extra = {}) => wh('casa-turno').send({ telefono: tel, nombre_wa: 'Juan WA', datos: { accion: 'ninguna', ...datos }, ...extra });
  const avisosBot = (tipo) => q('SELECT titulo, detalle FROM avisos WHERE tenant_id = ? AND tipo = ? ORDER BY id', [CASA.id, `bot_${tipo}`]);

  before(async () => {
    await q("DELETE FROM ajustes WHERE clave = 'estado_casa_avisos'");
    CASA = await E.crearTenant('casa', { modulos: { whatsapp_bot: true }, rubro: 'servicios' });
    CLI = await E.crearTenant('botcli');
    DEMO = await E.crearTenant('botdemo');
    await q("INSERT INTO facturacion_clientes (tenant_id, razon_social, telefono_whatsapp, tipo_cuenta) VALUES (?, 'Inmo Sur SA', ?, 'cliente') ON DUPLICATE KEY UPDATE telefono_whatsapp = VALUES(telefono_whatsapp), tipo_cuenta = 'cliente'", [CLI.id, TEL_CLI]);
    await q("INSERT INTO facturacion_clientes (tenant_id, razon_social, telefono_whatsapp, tipo_cuenta) VALUES (?, 'Demo SA', ?, 'demo') ON DUPLICATE KEY UPDATE telefono_whatsapp = VALUES(telefono_whatsapp), tipo_cuenta = 'demo'", [DEMO.id, TEL_DEMO]);
    registry.invalidate();
    await espera();
  });
  after(async () => { await q("DELETE FROM ajustes WHERE clave = 'estado_casa_avisos'"); });

  it('bot-config: solo el número de Sando Call trae el modo casa (entrenamiento de la página, demos por rubro y horario)', async () => {
    const r = await api().get(`/api/t/${CASA.slug}/webhooks/bot-config`).set('x-api-key', CASA.keys['whatsapp-bot']);
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.casa.crm_plan, undefined, 'sin planes ni precios de la plataforma');
    assert.equal(r.body.casa.atiendex_planes, undefined);
    assert.ok(r.body.casa.marca.nombre);
    assert.ok(r.body.casa.demos.some((d) => d.key === 'inmobiliaria' && /Inmobiliaria del Centro/.test(d.prompt)));
    assert.deepEqual(r.body.horario.dias, [1, 2, 3, 4, 5], 'horario comercial de lunes a viernes por default');
    const otro = await api().get(`/api/t/${CLI.slug}/webhooks/bot-config`).set('x-api-key', CLI.keys['whatsapp-bot']);
    assert.equal(otro.body.casa, undefined, 'los bots de los clientes no cambian');
    const uso = await api().get(`/api/t/${CASA.slug}/webhooks/uso-ia?telefono=${TEL_PAG}`).set('x-api-key', CASA.keys['whatsapp-bot']);
    assert.equal(uso.body.permitido, true);
    assert.equal(uso.body.conversacion, undefined, 'el número propio no cuenta conversaciones');
  });

  it('quién escribe: el WhatsApp de un cliente ve SU cuenta; el de una demo o desconocido es prospecto', async () => {
    const c = await entra(TEL_CLI, 'Hola, el bot no anda');
    assert.equal(c.status, 200, txt(c));
    assert.equal(c.body.contacto.modo, 'cliente');
    assert.equal(c.body.contacto.cuentas.length, 1);
    assert.equal(c.body.contacto.cuentas[0].tenant_id, CLI.id);
    assert.equal(c.body.contacto.cuentas[0].deuda, undefined, 'sin datos de cobros');
    assert.doesNotMatch(c.body.contacto.texto, /Debe|cobro|abono|débito/i);
    assert.equal((await entra(TEL_DEMO, 'Hola')).body.contacto.modo, 'ventas', 'una cuenta demo no es cliente');
    const p = await entra(TEL_PAG, 'Hola, quiero info de Sando Call');
    assert.equal(p.body.contacto.modo, 'ventas');
    assert.equal(p.body.contacto.cuentas, undefined, 'a un prospecto no le llega ningún dato de cuentas');
    const otro = await api().post(`/api/t/${CLI.slug}/webhooks/wa-mensaje`).set('x-api-key', CLI.keys['whatsapp-bot']).send({ telefono: TEL_PAG, direccion: 'in', texto: 'hola', wa_id: `W${crypto.randomUUID()}` });
    assert.equal(otro.status === 200 ? otro.body.contacto : undefined, undefined, 'en otros tenants no hay modo casa');
  });

  it('prospecto de la página: lead con origen, rubro y resumen; caliente avisa una sola vez', async () => {
    const r = await turno(TEL_PAG, { nombre: 'Juan', negocio: 'Inmo Juan', rubro: 'inmobiliaria', tamano: '3 vendedores', usa_hoy: 'WhatsApp a mano', necesidad: 'Bot de WhatsApp', temperatura: 'tibio', resumen: 'Inmobiliaria chica, quiere el bot.' });
    assert.equal(r.status, 200, txt(r));
    assert.ok(r.body.lead_id);
    const [lead] = await E.enBase(CASA, 'SELECT nombre, fuente, etiqueta, modelo, notas, campos FROM leads WHERE id = ?', [r.body.lead_id]);
    assert.equal(lead.nombre, 'Juan');
    assert.equal(lead.fuente, 'web', 'vino de la página');
    assert.equal(lead.etiqueta, 'tibio');
    assert.equal(lead.modelo, 'Bot de WhatsApp');
    assert.match(lead.notas, /\[Resumen del bot\][\s\S]*Origen: Página[\s\S]*Rubro: inmobiliaria[\s\S]*Usa hoy: WhatsApp a mano/);
    const campos = typeof lead.campos === 'string' ? JSON.parse(lead.campos) : lead.campos;
    assert.equal(campos.empresa, 'Inmo Juan');
    assert.equal((await avisosBot('lead_caliente')).length, 0);
    await turno(TEL_PAG, { temperatura: 'caliente', accion: 'llamada', resumen: 'Quiere arrancar ya.' });
    await turno(TEL_PAG, { temperatura: 'caliente', resumen: 'Sigue caliente.' });
    const av = await avisosBot('lead_caliente');
    assert.equal(av.length, 1, 'un solo aviso por lead');
    assert.match(av[0].titulo, /Lead caliente: Juan/);
    const [l2] = await E.enBase(CASA, 'SELECT etiqueta, notas FROM leads WHERE id = ?', [r.body.lead_id]);
    assert.equal(l2.etiqueta, 'caliente');
    assert.equal((l2.notas.match(/\[Resumen del bot\]/g) || []).length, 1, 'el resumen se reemplaza, no se acumula');
    const alertas = await E.enBase(CASA, "SELECT message FROM alertas WHERE type = 'bot_lead_caliente'");
    assert.ok(alertas.length >= 1, 'también en la campana del CRM de Sando Call');
  });

  it('prospecto de Google Ads: fuente "Google Ads" (se agrega sola al CRM) y "De dónde vino"', async () => {
    await entra(TEL_GOO, 'Hola, vi el anuncio de Sando Call en Google');
    const r = await turno(TEL_GOO, { rubro: 'consultorio', necesidad: 'turnos por WhatsApp' });
    const [lead] = await E.enBase(CASA, 'SELECT fuente FROM leads WHERE id = ?', [r.body.lead_id]);
    assert.equal(lead.fuente, 'google_ads');
    registry.invalidate();
    const t = await registry.getById(CASA.id);
    assert.ok(t.config.crm.fuentes.some((f) => f.key === 'google_ads'));
    const [o] = await E.enBase(CASA, 'SELECT utm_source, titulo FROM lead_origen WHERE lead_id = ?', [r.body.lead_id]);
    assert.equal(o.utm_source, 'google');
    const [c] = await E.enBase(CASA, 'SELECT canal_ref FROM leads WHERE id = ?', [r.body.lead_id]);
    assert.equal(c.canal_ref, 'google-ads', 'sin "(ref: ...)": el canal sale del texto del anuncio');
    // Canal de entrada en la ficha: "Google Ads", no "Otro"
    const [oc] = await E.enBase(CASA, 'SELECT canal FROM lead_origen WHERE lead_id = ?', [r.body.lead_id]);
    assert.equal(oc.canal, 'google_ads');
    const origen = require('../services/origen');
    const { runWithTenant } = require('../tenancy/context');
    const [fila] = await E.enBase(CASA, 'SELECT * FROM leads WHERE id = ?', [r.body.lead_id]);
    const ficha = await runWithTenant(t, () => origen.deLead(fila));
    assert.equal(ficha.canal_label, 'Google Ads');
    assert.equal(ficha.canal_ref_label, 'Google Ads');
    // Sin fila de origen (entró por WhatsApp y el canal llegó después): también "Google Ads"
    const sinFila = await runWithTenant(t, () => origen.deLead({ ...fila, id: 0, fuente: 'whatsapp', created_by: null }));
    assert.equal(sinFila.canal_label, 'Google Ads');
  });

  it('desde la página con "(ref: canal)": el canal va al lead (no al texto) y decide el origen; sin ref queda sin canal', async () => {
    const TEL_REF_G = `54911770${sufijo}`;
    const TEL_REF_IG = `54911780${sufijo}`;
    // El bot ya sacó el "(ref: ...)" del texto y lo manda aparte
    const e1 = await entra(TEL_REF_G, 'Hola, quiero info de Sando Call', { ref_canal: 'google-ads' });
    assert.equal(e1.status, 200, txt(e1));
    const g = await turno(TEL_REF_G, { rubro: 'gimnasio', necesidad: 'bot' });
    const [lg] = await E.enBase(CASA, 'SELECT fuente, canal_ref, notas FROM leads WHERE id = ?', [g.body.lead_id]);
    assert.equal(lg.canal_ref, 'google-ads');
    assert.equal(lg.fuente, 'google_ads', 'ref google-ads: fuente Google Ads');
    await entra(TEL_REF_IG, 'Hola, quiero un diagnóstico gratis', { ref_canal: 'Instagram' });
    const ig = await turno(TEL_REF_IG, { rubro: 'estética', necesidad: 'turnos' });
    const [li] = await E.enBase(CASA, 'SELECT fuente, canal_ref, notas FROM leads WHERE id = ?', [ig.body.lead_id]);
    assert.equal(li.canal_ref, 'instagram', 'normalizado a minúsculas');
    assert.equal(li.fuente, 'web', 'cualquier otro ref: vino de la página');
    assert.match(li.notas, /Origen: Página \(pymeatenta\.vercel\.app\) · canal Instagram/);
    const [msg] = await E.enBase(CASA, "SELECT message FROM wa_messages WHERE phone = ? AND direction = 'in' ORDER BY id LIMIT 1", [TEL_REF_IG]);
    assert.doesNotMatch(msg.message, /ref/i);
    // El de la página sin ref (TEL_PAG) no tiene canal: no se inventa
    const [lp] = await E.enBase(CASA, "SELECT canal_ref FROM leads WHERE telefono LIKE ?", [`%${TEL_PAG.slice(-10)}`]);
    assert.equal(lp.canal_ref, null);
    // Un ref que llega cuando el lead ya existe sin canal se le pone (el primero queda)
    await entra(TEL_PAG, 'Volví a entrar', { ref_canal: 'email' });
    await entra(TEL_PAG, 'Y otra vez', { ref_canal: 'google-ads' });
    const [lp2] = await E.enBase(CASA, "SELECT canal_ref FROM leads WHERE telefono LIKE ?", [`%${TEL_PAG.slice(-10)}`]);
    assert.equal(lp2.canal_ref, 'email');
    // En otro tenant el ref también va al lead existente, sin modo casa
    const otro = await api().post(`/api/t/${CLI.slug}/webhooks/wa-mensaje`).set('x-api-key', CLI.keys['whatsapp-bot'])
      .send({ telefono: TEL_PAG, direccion: 'in', texto: 'hola', wa_id: `W${crypto.randomUUID()}`, ref_canal: 'meta-ads' });
    assert.equal(otro.status, 200, txt(otro));
  });

  it('cliente: soporte, cambios y reclamos son tareas en el CRM de Sando Call + aviso (sin repetir en 12 h)', async () => {
    const r = await turno(TEL_CLI, { accion: 'soporte', detalle: 'El bot no responde desde ayer' });
    assert.ok(r.body.lead_id);
    await turno(TEL_CLI, { accion: 'soporte', detalle: 'Ya reinicié el teléfono' });
    await turno(TEL_CLI, { accion: 'cambio', detalle: 'Cambiar el precio del alquiler en el bot' });
    const tareas = await E.enBase(CASA, 'SELECT tipo, descripcion, prioridad FROM tareas_asignadas WHERE lead_id = ? ORDER BY id', [r.body.lead_id]);
    assert.deepEqual(tareas.map((x) => x.tipo), ['soporte', 'cambio']);
    assert.match(tareas[0].descripcion, /El bot no responde desde ayer[\s\S]*\+ Ya reinicié el teléfono/);
    assert.equal((await avisosBot('soporte')).length, 1);
    assert.equal((await avisosBot('cambio')).length, 1);
    const [lead] = await E.enBase(CASA, 'SELECT nombre, estado FROM leads WHERE id = ?', [r.body.lead_id]);
    assert.match(lead.nombre, /Inmo|Concesionaria|Test/);
  });

  it('pide una persona: pausa el chat y avisa; vuelve solo a las 12 h sin respuesta humana (solo en este número)', async () => {
    const r = await turno(TEL_PAG, { accion: 'humano', detalle: 'Quiere hablar con alguien', resumen: 'Pide una persona' });
    assert.equal(r.body.pausado, true);
    assert.equal((await avisosBot('humano')).length, 1);
    assert.equal((await entra(TEL_PAG, '¿Hola?')).body.pausado, true);
    // Pasaron 13 horas sin que nadie conteste
    await E.enBase(CASA, "UPDATE wa_conversations SET data = JSON_SET(data, '$.pausa_at', ?) WHERE phone = ?", [new Date(Date.now() - 13 * 3600000).toISOString(), TEL_PAG]);
    const vuelve = await entra(TEL_PAG, '¿Me atienden?');
    assert.equal(vuelve.body.pausado, false);
    assert.equal(vuelve.body.reanudado, true);
    // En el bot de un cliente, la pausa vieja se respeta (no hay reanudación automática)
    const k = CLI.keys['whatsapp-bot'];
    await api().post(`/api/t/${CLI.slug}/webhooks/derivar`).set('x-api-key', k).send({ telefono: TEL_GOO, motivo: 'pidio_persona' });
    await E.enBase(CLI, "INSERT INTO wa_conversations (phone, vendor_takeover, pausa_motivo, data) VALUES (?, 1, 'derivado', JSON_OBJECT('pausa_at', ?)) ON DUPLICATE KEY UPDATE vendor_takeover = 1, pausa_motivo = 'derivado', data = JSON_OBJECT('pausa_at', ?)", [TEL_GOO, new Date(Date.now() - 48 * 3600000).toISOString(), new Date(Date.now() - 48 * 3600000).toISOString()]);
    const m = await api().post(`/api/t/${CLI.slug}/webhooks/wa-mensaje`).set('x-api-key', k).send({ telefono: TEL_GOO, direccion: 'in', texto: 'hola', wa_id: `W${crypto.randomUUID()}` });
    if (m.status === 200) assert.equal(m.body.pausado, true);
  });

  it('primeros mensajes reales nunca son spam: aunque la IA lo diga, queda el lead en Nuevo, sin pausa y con bienvenida', async () => {
    const PRIMEROS = ['Hola', 'Buenas tardes', 'Info', 'Precio?', '👋', '[El cliente mandó un audio]', '[El cliente mandó una foto]', '[El cliente mandó un sticker]',
      'vi el anuncio', 'quiero info del bot', 'ola keria saver el presio del vot para mi negosio', 'hola buenas queria saber como funciona lo de whatsapp para mi local'];
    for (const [i, texto] of PRIMEROS.entries()) {
      const tel = `549118${String(i).padStart(2, '0')}${sufijo}`;
      if (!texto.startsWith('[')) await entra(tel, texto);
      const r = await turno(tel, { spam: true }, { ultimo: texto, nombre_wa: 'donato' });
      assert.equal(r.status, 200, txt(r));
      assert.notEqual(r.body.respuesta_spam, 'spam', `"${texto}" no es spam`);
      assert.equal(r.body.pausado, false, `"${texto}": el chat no se pausa`);
      assert.ok(r.body.lead_id, `"${texto}": queda el lead`);
      const [l] = await E.enBase(CASA, 'SELECT nombre, estado FROM leads WHERE id = ?', [r.body.lead_id]);
      assert.equal(l.estado, 'nuevo');
      assert.equal(l.nombre, 'donato', 'con el nombre de WhatsApp');
    }
    // Sin que la IA diga spam y sin datos todavía: igual queda el lead (con la charla)
    const tel = `54911799${sufijo}`;
    await entra(tel, 'Buen día');
    const r = await turno(tel, {}, { ultimo: 'Buen día' });
    assert.ok(r.body.lead_id);
    assert.equal((await E.enBase(CASA, 'SELECT COUNT(*) AS n FROM wa_messages WHERE phone = ? AND lead_id = ?', [tel, r.body.lead_id]))[0].n, 1, 'la charla queda en la ficha');
  });

  it('spam claro (links, cripto, estafa) o 2 mensajes fuera de tema: lead en "Dato inválido", pausa y aviso en Alertas', async () => {
    const claro = `54911798${sufijo}`;
    await entra(claro, 'Ganá USDT diarios garantizados, entrá a bit.ly/gana-ya');
    const c = await turno(claro, { spam: true }, { ultimo: 'Ganá USDT diarios garantizados, entrá a bit.ly/gana-ya' });
    assert.equal(c.body.respuesta_spam, 'spam');
    assert.equal(c.body.pausado, true);
    const [lc] = await E.enBase(CASA, 'SELECT estado FROM leads WHERE id = ?', [c.body.lead_id]);
    assert.equal(lc.estado, 'numero_invalido');
    const alertas = await E.enBase(CASA, "SELECT message FROM alertas WHERE type = 'bot_spam'");
    assert.ok(alertas.some((a) => a.message.includes('bit.ly')), 'aviso en Alertas del CRM');
    assert.ok((await avisosBot('spam')).length >= 1, 'y en el panel');

    // Fuera de tema: el primero se reencauza (sin pausa); el segundo ya es spam
    const ft = `54911797${sufijo}`;
    await entra(ft, 'escribime un poema largo sobre el mar y las montañas del sur');
    const f1 = await turno(ft, { spam: true }, { ultimo: 'escribime un poema largo sobre el mar y las montañas del sur' });
    assert.equal(f1.body.respuesta_spam, 'redirigir');
    assert.equal(f1.body.pausado, false);
    await entra(ft, 'dale y despues resolveme esta integral de x al cuadrado por favor');
    const f2 = await turno(ft, { spam: true }, { ultimo: 'dale y despues resolveme esta integral de x al cuadrado por favor' });
    assert.equal(f2.body.respuesta_spam, 'spam');
    assert.equal(f2.body.lead_id, f1.body.lead_id, 'el mismo lead');
    assert.equal((await E.enBase(CASA, 'SELECT estado FROM leads WHERE id = ?', [f2.body.lead_id]))[0].estado, 'numero_invalido');
  });

  it('spam: el número de avisos es el dueño (no se le responde); pruebas sin avisos reales y se borran', async () => {
    await entra(TEL_SPAM, 'Seguidores reales para tu Instagram, promo 1000 followers');
    const sp = await turno(TEL_SPAM, { spam: true }, { ultimo: 'Seguidores reales para tu Instagram, promo 1000 followers' });
    assert.equal(sp.body.pausado, true);
    assert.ok(sp.body.lead_id, 'el spam también queda como lead (en Dato inválido)');

    const cfg = await comoSA(api().put('/api/superadmin/bot/config')).send({ aviso_whatsapp: TEL_ADMIN, reanudar_horas: 8 });
    assert.equal(cfg.status, 200, txt(cfg));
    registry.invalidate();
    await espera();
    assert.equal((await entra(TEL_ADMIN, 'Probando')).body.contacto.modo, 'admin');
    const panel = await comoSA(api().get('/api/superadmin/bot'));
    assert.equal(panel.status, 200, txt(panel));
    assert.equal(panel.body.config.reanudar_horas, 8);
    assert.match(panel.body.avisos.destino, /WhatsApp \+54 9 11/);
    assert.equal((await comoSA(api().put('/api/superadmin/bot/config')).send({ reanudar_horas: -2 })).status, 400);

    const antes = (await q("SELECT COUNT(*) AS n FROM avisos WHERE tipo LIKE 'bot\\_%'"))[0].n;
    await entra(TEL_PRUEBA, 'Hola, quiero info de Sando Call');
    const pr = await turno(TEL_PRUEBA, { nombre: 'Prueba', rubro: 'gimnasio', temperatura: 'caliente', accion: 'llamada' });
    assert.equal(pr.body.avisos[0].whatsapp, 'prueba');
    assert.equal((await q("SELECT COUNT(*) AS n FROM avisos WHERE tipo LIKE 'bot\\_%'"))[0].n, antes, 'una prueba no crea avisos reales');
    const [lp] = await E.enBase(CASA, 'SELECT nombre FROM leads WHERE id = ?', [pr.body.lead_id]);
    assert.match(lp.nombre, /^\[Prueba\]/);
    const ch = await comoSA(api().get('/api/superadmin/bot/charlas'));
    assert.ok(ch.body.charlas.some((c) => c.telefono === TEL_CLI && c.modo === 'cliente'));
    assert.ok(ch.body.charlas.some((c) => c.telefono === TEL_SPAM && c.bot === 'pausado' && c.pausa_motivo === 'spam' && c.reanuda_at));
    const re = await comoSA(api().post(`/api/superadmin/bot/charlas/${TEL_SPAM}/bot`)).send({ activo: true });
    assert.equal(re.status, 200, txt(re));
    assert.equal((await entra(TEL_SPAM, 'hola')).body.pausado, false);
    const del = await comoSA(api().delete('/api/superadmin/bot/pruebas'));
    assert.equal(del.status, 200, txt(del));
    assert.ok(del.body.leads >= 1 && del.body.chats >= 1);
    assert.equal((await E.enBase(CASA, 'SELECT COUNT(*) AS n FROM wa_conversations WHERE phone = ?', [TEL_PRUEBA]))[0].n, 0);
  });

  it('leads de prueba: quedan marcados y nadie hace nada sobre ellos (Agente IA, bot, avisos); se borran al terminar', async () => {
    const tools = require('../agent/tools');
    const runner = require('../agent/runner');
    const scanner = require('../agent/scanner');
    const asignacion = require('../services/asignacion');
    const { runWithTenant } = require('../tenancy/context');
    // El scanner solo encola con el agente prendido (se restaura al final)
    const [{ modulos: modAntes }] = await q('SELECT modulos FROM tenants WHERE id = ?', [CASA.id]);
    await q("UPDATE tenants SET modulos = JSON_SET(COALESCE(modulos, JSON_OBJECT()), '$.agente_ia', true) WHERE id = ?", [CASA.id]);
    registry.invalidate();
    const t = await registry.getById(CASA.id);
    assert.equal(t.modulos.agente_ia, true);
    try {
    const [[owner]] = [await E.enBase(CASA, "SELECT id FROM users WHERE role = 'owner' ORDER BY id LIMIT 1")];
    await runWithTenant(t, async () => { await require('../agent/state').ensureReady(); await scanner.tick(); }); // fija el cursor de leads

    // El bot crea el lead de prueba ya marcado (y uno real para comparar)
    const TEL_P = '5491100009077';
    const TEL_REAL = `54911790${sufijo}`;
    await entra(TEL_P, 'Hola, quiero info de Sando Call');
    const pr = await turno(TEL_P, { nombre: 'Tester', rubro: 'gimnasio', temperatura: 'caliente', accion: 'llamada' });
    assert.equal(pr.status, 200, txt(pr));
    assert.ok(pr.body.avisos.every((a) => a.whatsapp === 'prueba'), 'sin avisos reales');
    await entra(TEL_REAL, 'Hola, quiero info');
    const re = await turno(TEL_REAL, { nombre: 'Real', rubro: 'gimnasio' });
    const [lp] = await E.enBase(CASA, 'SELECT id, es_prueba FROM leads WHERE id = ?', [pr.body.lead_id]);
    const [lr] = await E.enBase(CASA, 'SELECT id, es_prueba FROM leads WHERE id = ?', [re.body.lead_id]);
    assert.equal(Number(lp.es_prueba), 1, 'el lead de prueba queda marcado');
    assert.equal(Number(lr.es_prueba), 0);

    // Cargado a mano con un teléfono de prueba: también queda marcado
    const tok = await loginDe(CASA);
    const man = await como(CASA, tok)(api().post('/api/leads')).send({ nombre: 'Manual prueba', telefono: '5491100009078', modelo: 'Consultar' });
    assert.equal(man.status, 200, txt(man));
    assert.equal(Number((await E.enBase(CASA, 'SELECT es_prueba FROM leads WHERE id = ?', [man.body.lead.id]))[0].es_prueba), 1);

    await runWithTenant(t, async () => {
      // Agente IA: el scanner no encola nada del lead de prueba
      await scanner.tick();
      const evs = await E.enBase(CASA, "SELECT lead_id FROM agent_events WHERE type = 'lead.created' AND lead_id IN (?, ?, ?)", [lp.id, lr.id, man.body.lead.id]);
      assert.deepEqual(evs.map((e) => e.lead_id), [lr.id], 'solo el lead real genera evento');
      // ni corre, ni propone, ni ejecuta
      const rr = await runner.run({ id: 0, type: 'lead.created', lead_id: lp.id, payload: '{}' });
      assert.equal(rr.status, 'skipped');
      assert.match(rr.reason, /prueba/);
      for (const [tool, args] of [['add_nota', { texto: 'x' }], ['create_recordatorio', { fecha: '2030-01-01', hora: '10:00', descripcion: 'x' }], ['notify_user', { user_id: owner.id, mensaje: 'x' }]]) {
        const r = await tools.executeTool(tool, { lead_id: lp.id, ...args }, { source: 'agent' });
        assert.match(String(r.error), /prueba/, `${tool}: ${JSON.stringify(r)}`);
      }
      // Un aviso sin lead_id en los argumentos queda colgado del lead del evento: tampoco pasa
      const sinLead = await tools.executeTool('notify_user', { user_id: owner.id, mensaje: 'Lead nuevo por WhatsApp' }, { source: 'agent', leadId: lp.id });
      assert.match(String(sinLead.error), /prueba/);
      assert.equal((await E.enBase(CASA, 'SELECT COUNT(*) AS n FROM agent_actions WHERE lead_id = ?', [lp.id]))[0].n, 0, 'no queda ninguna propuesta');
      // Un lead de ejemplo de las demos (mismo prefijo de teléfono, sin la marca) NO se ignora
      await E.enBase(CASA, "INSERT INTO leads (nombre, telefono, modelo, estado, fuente) VALUES ('Lucía Gómez (ejemplo)', '5491100000101', 'Consultar', 'nuevo', 'whatsapp')");
      const [[ej]] = [await E.enBase(CASA, "SELECT id, es_prueba FROM leads WHERE telefono = '5491100000101' ORDER BY id DESC LIMIT 1")];
      assert.equal(Number(ej.es_prueba), 0);
      const rej = await tools.executeTool('add_nota', { lead_id: ej.id, texto: 'Seguimiento de ejemplo' }, { source: 'agent' });
      assert.ok(!rej.error, JSON.stringify(rej));
      await E.enBase(CASA, 'DELETE FROM agent_actions WHERE lead_id = ?', [ej.id]);
      await E.enBase(CASA, 'DELETE FROM notas_internas WHERE lead_id = ?', [ej.id]);
      await E.enBase(CASA, 'DELETE FROM leads WHERE id = ?', [ej.id]);
      // Una propuesta vieja sobre un lead de prueba no se ejecuta aunque la aprueben
      await E.enBase(CASA, "INSERT INTO agent_actions (lead_id, tool, args, status) VALUES (?, 'add_nota', ?, 'pending')", [lp.id, JSON.stringify({ lead_id: lp.id, texto: 'vieja' })]);
      const [[vieja]] = [await E.enBase(CASA, 'SELECT id FROM agent_actions WHERE lead_id = ? ORDER BY id DESC LIMIT 1', [lp.id])];
      const ap = await tools.approveAction(vieja.id, owner.id);
      assert.equal(ap.ok, false);
      const [va] = await E.enBase(CASA, 'SELECT status, decision_note FROM agent_actions WHERE id = ?', [vieja.id]);
      assert.equal(va.status, 'rejected');
      assert.match(va.decision_note, /Lead de prueba/);
      assert.equal((await E.enBase(CASA, "SELECT COUNT(*) AS n FROM notas_internas WHERE lead_id = ? AND texto LIKE '%vieja%'", [lp.id]))[0].n, 0, 'no se ejecutó');
      // Avisos: "lead asignado" no avisa por un lead de prueba
      const [fila] = await E.enBase(CASA, 'SELECT * FROM leads WHERE id = ?', [lp.id]);
      await asignacion.notificarAsignado({ ...fila, assigned_to: owner.id });
      assert.equal((await E.enBase(CASA, "SELECT COUNT(*) AS n FROM alertas WHERE lead_id = ? AND type = 'lead_assigned'", [lp.id]))[0].n, 0);
    });

    // Al terminar la prueba se borra todo (incluido lo del agente)
    const del = await comoSA(api().delete('/api/superadmin/bot/pruebas'));
    assert.equal(del.status, 200, txt(del));
    assert.equal((await E.enBase(CASA, 'SELECT COUNT(*) AS n FROM leads WHERE es_prueba = 1'))[0].n, 0);
    assert.equal((await E.enBase(CASA, 'SELECT COUNT(*) AS n FROM agent_actions WHERE lead_id IN (?, ?)', [lp.id, man.body.lead.id]))[0].n, 0);
    assert.equal((await E.enBase(CASA, 'SELECT COUNT(*) AS n FROM leads WHERE id = ?', [lr.id]))[0].n, 1, 'el lead real queda');
    } finally {
      await q('UPDATE tenants SET modulos = ? WHERE id = ?', [typeof modAntes === 'string' ? modAntes : JSON.stringify(modAntes), CASA.id]);
      registry.invalidate();
    }
  });

  it('al borrar un lead, sus propuestas pendientes del Agente IA se descartan solas (sin ejecutarse)', async () => {
    const tok = await loginDe(CASA);
    const nuevo = await como(CASA, tok)(api().post('/api/leads')).send({ nombre: 'Para borrar', telefono: `54911791${sufijo}`, modelo: 'Consultar' });
    assert.equal(nuevo.status, 200, txt(nuevo));
    const id = nuevo.body.lead.id;
    await E.enBase(CASA, "INSERT INTO agent_actions (lead_id, tool, args, status) VALUES (?, 'create_recordatorio', '{}', 'pending'), (?, 'add_nota', '{}', 'pending'), (?, 'add_nota', '{}', 'executed')", [id, id, id]);
    await E.enBase(CASA, "INSERT INTO agent_events (type, lead_id, payload, dedupe_key) VALUES ('lead.estancado', ?, '{}', ?)", [id, `test-borrar:${id}:${Date.now()}`]);
    // Un aviso viejo sin lead_id, originado por un evento de ese lead
    await E.enBase(CASA, "INSERT INTO agent_events (type, lead_id, payload, dedupe_key, status) VALUES ('lead.created', ?, '{}', ?, 'done')", [id, `test-borrar-aviso:${id}:${Date.now()}`]);
    const [[evAviso]] = [await E.enBase(CASA, "SELECT id FROM agent_events WHERE lead_id = ? AND status = 'done' ORDER BY id DESC LIMIT 1", [id])];
    await E.enBase(CASA, "INSERT INTO agent_actions (event_id, lead_id, tool, args, status) VALUES (?, NULL, 'notify_user', '{}', 'pending')", [evAviso.id]);
    const del = await como(CASA, tok)(api().delete(`/api/leads/${id}`));
    assert.equal(del.status, 200, txt(del));
    const acc = await E.enBase(CASA, 'SELECT status, decision_note FROM agent_actions WHERE lead_id = ? ORDER BY id', [id]);
    assert.deepEqual(acc.map((a) => a.status), ['rejected', 'rejected', 'executed'], 'las pendientes se descartan; lo ya hecho queda');
    assert.match(acc[0].decision_note, /Descartada automáticamente: Lead eliminado/);
    const [aviso] = await E.enBase(CASA, 'SELECT status FROM agent_actions WHERE event_id = ?', [evAviso.id]);
    assert.equal(aviso.status, 'rejected', 'el aviso sin lead_id también se descarta');
    const [ev] = await E.enBase(CASA, "SELECT status FROM agent_events WHERE lead_id = ? AND type = 'lead.estancado'", [id]);
    assert.equal(ev.status, 'skipped');
    // Y la bandeja ya no las cuenta como "Para aprobar"
    assert.equal((await E.enBase(CASA, "SELECT COUNT(*) AS n FROM agent_actions WHERE lead_id = ? AND status = 'pending'", [id]))[0].n, 0);
  });

  it('avisos fuera de horario quedan en cola', async () => {
    await comoSA(api().put('/api/superadmin/bot/config')).send({ horario: { dias: [0, 1, 2, 3, 4, 5, 6], desde: '00:00', hasta: '00:01' } });
    registry.invalidate();
    await espera();
    const casaAvisos = require('../services/casa/avisos');
    const antes = (await casaAvisos.leerCola()).length;
    const r = await casaAvisos.avisar({ tipo: 'reclamo', telefono: TEL_CLI, nombre: 'Ana', cuenta: 'Inmo Sur', detalle: 'No le llegan los leads' });
    assert.equal(r.panel, true);
    assert.equal(r.whatsapp, 'en_cola');
    assert.ok(r.abre, 'dice cuándo se manda');
    const cola = await casaAvisos.leerCola();
    assert.equal(cola.length, antes + 1);
    assert.match(cola.at(-1).texto, /Reclamo[\s\S]*No le llegan los leads/);
    assert.deepEqual(await casaAvisos.enviarCola(), { enviados: 0, pendientes: cola.length }, 'cerrado: no manda nada');
  });
});
