/**
 * Tests de cobranzas: conversaciones y bloques, cobros, precios acordados, mora,
 * Mercado Pago (webhooks firmados contra un mock), transferencias con monto
 * único, Factura C contra un mock de ARCA, IPC y monotributo.
 * Levanta el server real contra la MySQL de desarrollo (como aislamiento.test.js).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const forge = require('node-forge');
const request = require('supertest');

// ---------- Mercado Pago falso ----------
const MP = { token: 'TEST-token-de-prueba', secreto: 'secreto-webhook-mp-prueba', prefs: [], subs: new Map(), puts: [], pagos: new Map(), autorizados: new Map(), busqueda: [], busquedas: [], n: 0, cuentas: { 'APP_USR-real': ['normal'], 'APP_USR-de-prueba': ['test_user', 'normal'] } };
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
        // /users/me: cualquier token conocido; tags según la cuenta (test_user = cuenta de prueba de MP)
        if (req.method === 'GET' && p === '/users/me') {
          const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
          return tok in MP.cuentas ? json({ id: 1, tags: MP.cuentas[tok] }) : json({ message: 'invalid token' }, 401);
        }
        if (req.headers.authorization !== `Bearer ${MP.token}`) return json({ message: 'invalid token' }, 401);
        if (req.method === 'POST' && p === '/checkout/preferences') {
          const id = `PREF-${++MP.n}`;
          MP.prefs.push({ id, ...body });
          return json({ id, init_point: `https://mp.test/checkout/${id}`, sandbox_init_point: `https://sandbox.mp.test/checkout/${id}` });
        }
        if (req.method === 'POST' && p === '/preapproval') {
          const id = `PRE-${++MP.n}`;
          MP.subs.set(id, { id, status: 'pending', ...body });
          return json({ id, status: 'pending', init_point: `https://mp.test/suscripcion/${id}` });
        }
        let m = /^\/preapproval\/(.+)$/.exec(p);
        if (m && req.method === 'PUT') {
          if (MP.falloPut) return json({ message: 'cannot update amount' }, 400);
          const s = MP.subs.get(m[1]);
          if (!s) return json({ message: 'not found' }, 404);
          s.auto_recurring = { ...s.auto_recurring, ...body.auto_recurring };
          MP.puts.push({ id: m[1], monto: body.auto_recurring.transaction_amount });
          return json(s);
        }
        if (m && req.method === 'GET') return MP.subs.has(m[1]) ? json(MP.subs.get(m[1])) : json({ message: 'not found' }, 404);
        if (p === '/v1/payments/search') {
          const ref = u.searchParams.get('external_reference');
          MP.busquedas.push(Object.fromEntries(u.searchParams));
          return json({ results: ref ? [...MP.pagos.values()].filter((x) => x.external_reference === ref) : MP.busqueda });
        }
        m = /^\/v1\/payments\/(.+)$/.exec(p);
        if (m) return MP.pagos.has(m[1]) ? json(MP.pagos.get(m[1])) : json({ message: 'not found' }, 404);
        m = /^\/authorized_payments\/(.+)$/.exec(p);
        if (m) return MP.autorizados.has(m[1]) ? json(MP.autorizados.get(m[1])) : json({ message: 'not found' }, 404);
        json({ message: `no existe ${p}` }, 404);
      });
    });
    MP.srv.listen(0, '127.0.0.1', () => { MP.url = `http://127.0.0.1:${MP.srv.address().port}`; resolve(); });
  });
}

// ---------- ARCA falso (WSAA + wsfev1) ----------
const ARCA = { ultimo: { 11: 0, 13: 0 }, pedidos: [] };
function iniciarARCA() {
  return new Promise((resolve) => {
    ARCA.srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        const xml = (s) => { res.writeHead(200, { 'Content-Type': 'text/xml' }); res.end(`<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>${s}</soap:Body></soap:Envelope>`); };
        const val = (t) => (new RegExp(`<ar:${t}>([^<]*)</ar:${t}>`).exec(b) || [])[1];
        if (req.url === '/wsaa') {
          ARCA.pedidos.push({ tipo: 'login', cms: /<wsaa:in0>([^<]+)</.exec(b)?.[1] });
          const ta = `<loginTicketResponse version="1.0"><header><expirationTime>${new Date(Date.now() + 12 * 3600000).toISOString()}</expirationTime></header><credentials><token>TOKEN-ARCA</token><sign>SIGN-ARCA</sign></credentials></loginTicketResponse>`;
          return xml(`<loginCmsResponse><loginCmsReturn>${ta.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</loginCmsReturn></loginCmsResponse>`);
        }
        if (val('Token') !== 'TOKEN-ARCA') return xml('<soap:Fault><faultstring>token invalido</faultstring></soap:Fault>');
        if (b.includes('FECompUltimoAutorizado')) {
          return xml(`<FECompUltimoAutorizadoResponse><FECompUltimoAutorizadoResult><PtoVta>${val('PtoVta')}</PtoVta><CbteTipo>${val('CbteTipo')}</CbteTipo><CbteNro>${ARCA.ultimo[val('CbteTipo')] || 0}</CbteNro></FECompUltimoAutorizadoResult></FECompUltimoAutorizadoResponse>`);
        }
        if (b.includes('FECAESolicitar')) {
          const tipo = val('CbteTipo');
          const nro = Number(val('CbteDesde'));
          const pedido = { cbte: Number(tipo), nro, docTipo: Number(val('DocTipo')), docNro: val('DocNro'), total: Number(val('ImpTotal')), neto: Number(val('ImpNeto')), iva: Number(val('ImpIVA')), condIva: Number(val('CondicionIVAReceptorId')), concepto: Number(val('Concepto')), asociado: b.includes('CbtesAsoc') ? Number(val('Nro')) : null };
          ARCA.pedidos.push({ tipo: 'cae', ...pedido });
          if (nro !== (ARCA.ultimo[tipo] || 0) + 1) return xml(`<FECAESolicitarResponse><FECAESolicitarResult><FeDetResp><FECAEDetResponse><Resultado>R</Resultado><Observaciones><Obs><Code>10016</Code><Msg>Numero incorrecto</Msg></Obs></Observaciones></FECAEDetResponse></FeDetResp></FECAESolicitarResult></FECAESolicitarResponse>`);
          ARCA.ultimo[tipo] = nro;
          return xml(`<FECAESolicitarResponse><FECAESolicitarResult><FeCabResp><Resultado>A</Resultado></FeCabResp><FeDetResp><FECAEDetResponse><Resultado>A</Resultado><CAE>7612345678${String(nro).padStart(4, '0')}</CAE><CAEFchVto>20270120</CAEFchVto></FECAEDetResponse></FeDetResp></FECAESolicitarResult></FECAESolicitarResponse>`);
        }
        xml('<soap:Fault><faultstring>metodo desconocido</faultstring></soap:Fault>');
      });
    });
    ARCA.srv.listen(0, '127.0.0.1', () => { ARCA.url = `http://127.0.0.1:${ARCA.srv.address().port}`; resolve(); });
  });
}

/** Certificado y clave de prueba (como los que da ARCA, pero autofirmados). */
function certificadoDePrueba() {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);
  const attrs = [{ name: 'commonName', value: 'pymeatenta-test' }, { name: 'serialNumber', value: 'CUIT 20123456786' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return {
    cert: Buffer.from(forge.pki.certificateToPem(cert)).toString('base64'),
    key: Buffer.from(forge.pki.privateKeyToPem(keys.privateKey)).toString('base64'),
  };
}

// Variables de cobranzas también en este proceso (llamadas directas a los servicios)
const MAILS = path.join(os.tmpdir(), `pymeatenta-mails-cob-${process.pid}.jsonl`);
const certs = certificadoDePrueba();
const ENV = {
  MP_HABILITADO: '1', MP_SANDBOX: '1', MP_ACCESS_TOKEN: MP.token, MP_WEBHOOK_SECRET: MP.secreto, MP_CONCILIAR_TRANSFERENCIAS: '1',
  ARCA_HABILITADO: '1', ARCA_CUIT: '20123456786', ARCA_PUNTO_VENTA: '3', ARCA_CERT: certs.cert, ARCA_KEY: certs.key,
  ARCA_RAZON_SOCIAL: 'Sando Call de prueba', ARCA_DOMICILIO: 'Calle Falsa 123', ARCA_INICIO_ACTIVIDADES: '01/01/2025',
  COBRANZAS_AUTOMATICAS: '0', MP_VERIFICAR_MS: '0', COBRANZA_CACHE_MS: '300', PUBLIC_API_URL: 'https://api.pymeatenta.test/api',
  MAIL_TRANSPORT: 'archivo', MAIL_ARCHIVO: MAILS,
};
Object.assign(process.env, ENV);

const E = require('../testing/entorno');
// El número de Sando Call (services/casa) es el tenant de prueba "casa"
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
const espera = (ms = 700) => new Promise((r) => setTimeout(r, ms)); // cachés del registro y del estado de cobranza
const q = async (sql, p = []) => (await getControlPool().query(sql, p))[0];
const mails = () => (fs.existsSync(MAILS) ? fs.readFileSync(MAILS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

async function loginDe(t) {
  const r = await api().post('/api/auth/login').set('X-Tenant', t.slug).send({ email: 'owner@test.local', password: E.PASSWORD });
  assert.equal(r.status, 200, txt(r));
  return r.body.token;
}
const como = (t, tok) => (r) => r.set('X-Tenant', t.slug).set('Authorization', `Bearer ${tok}`);
const usoIa = (t, tel) => api().get(`/api/t/${t.slug}/webhooks/uso-ia${tel ? `?telefono=${tel}` : ''}`).set('x-api-key', t.keys['whatsapp-bot']);
const correr = (hoy) => comoSA(api().post('/api/superadmin/cobranzas/correr')).send({ hoy });
const tel = (n) => `54911700${String(n).padStart(5, '0')}`;
const mpId = (s) => `${s}-${E.RUN}`; // ids de pagos del mock, únicos por corrida

/** Notificación de Mercado Pago firmada como lo hace MP. */
function notificar(tipo, dataId, { accion = `${tipo}.updated`, notifId = crypto.randomUUID(), firma = 'ok' } = {}) {
  const requestId = crypto.randomUUID();
  const ts = Math.floor(Date.now() / 1000);
  const id = /^[a-z0-9]+$/i.test(String(dataId)) ? String(dataId).toLowerCase() : String(dataId); // regla de MP
  const manifiesto = `id:${id};request-id:${requestId};ts:${ts};`;
  const v1 = crypto.createHmac('sha256', firma === 'mala' ? 'otro-secreto' : MP.secreto).update(manifiesto).digest('hex');
  const r = api().post(`/api/pagos/mp/webhook?data.id=${encodeURIComponent(dataId)}&type=${tipo}`).set('x-request-id', requestId);
  if (firma !== 'sin') r.set('x-signature', `ts=${ts},v1=${v1}`);
  return r.send({ id: notifId, type: tipo, action: accion, data: { id: String(dataId) }, live_mode: false });
}

before(async () => {
  await E.preparar();
  await iniciarMP();
  await iniciarARCA();
  process.env.MP_API_URL = MP.url;
  process.env.ARCA_WSAA_URL = `${ARCA.url}/wsaa`;
  process.env.ARCA_WSFE_URL = `${ARCA.url}/wsfe`;
  await E.crearSuperadmin();
  srv = await levantarServer({
    ...ENV, MP_API_URL: MP.url, ARCA_WSAA_URL: `${ARCA.url}/wsaa`, ARCA_WSFE_URL: `${ARCA.url}/wsfe`,
    TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '500', AGENT_DISABLED: '1', RESEND_API_KEY: '', IA_TOPE_USD_DEFAULT: '',
  });
  sa = (await api().post('/api/superadmin/login').send({ email: E.SA_EMAIL, password: E.SA_PASSWORD })).body.token;
  // TA de ARCA de corridas anteriores (otro mock): que pida uno nuevo
  await q("DELETE FROM ajustes WHERE clave LIKE 'arca_ta_%'");
  // Pagos huérfanos de corridas viejas (los ids del mock de MP se repiten entre corridas)
  await q('DELETE FROM pagos WHERE tenant_id IS NULL OR tenant_id NOT IN (SELECT id FROM tenants)');
});

after(async () => {
  if (srv) await srv.stop();
  MP.srv?.close();
  ARCA.srv?.close();
  try { fs.unlinkSync(MAILS); } catch { /* no estaba */ }
  await E.limpiar();
});

// =====================================================================
describe('conversaciones: cupo del plan, bloques automáticos y tope de seguridad', () => {
  let T;
  let tok;
  before(async () => {
    T = await E.crearTenant('conv');
    await provision.actualizarTenant(T.id, { plan: 'bot', config: { conversaciones_mes: 5 } });
    await comoSA(api().put(`/api/superadmin/tenants/${T.id}/precios`)).send({ bloque: 15000 });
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
    const otra = await usoIa(T, `+54 9 11 700-0000${1}`.replace(/\s|-/g, '')); // mismo contacto, otro formato
    assert.equal(otra.body.conversacion.nueva, false, 'el mismo contacto no suma otra conversación');
    const [{ n }] = await q('SELECT COUNT(*) AS n FROM conversaciones_mes WHERE tenant_id = ?', [T.id]);
    assert.equal(Number(n), 4);
    assert.deepEqual((await q('SELECT tipo FROM avisos WHERE tenant_id = ? ORDER BY id', [T.id])).map((a) => a.tipo), ['conversaciones_80']);
    assert.equal((await usoIa(T, tel(5))).body.permitido, true);
    assert.deepEqual((await q('SELECT tipo FROM avisos WHERE tenant_id = ? ORDER BY id', [T.id])).map((a) => a.tipo), ['conversaciones_80', 'conversaciones_100']);
    const alertas = await E.enBase(T, "SELECT message FROM alertas WHERE type = 'conversaciones' ORDER BY id");
    assert.equal(alertas.length, 2, 'el dueño recibe los avisos en el CRM');
    assert.match(alertas[1].message, /no se corta/);
  });

  it('pasado el cupo el bot NO se corta: suma un bloque de +200 al precio acordado del cliente', async () => {
    const r = await usoIa(T, tel(6));
    assert.equal(r.body.permitido, true, txt(r));
    assert.equal(r.body.conversacion.bloque.numero, 1);
    assert.equal(r.body.conversacion.bloque.conversaciones, 200);
    assert.equal(Number(r.body.conversacion.bloque.precio), 15000, 'precio acordado del bloque');
    const bl = await q('SELECT origen, precio, cobro_id FROM bloques_conversaciones WHERE tenant_id = ?', [T.id]);
    assert.equal(bl.length, 1);
    assert.equal(bl[0].origen, 'auto');
    assert.equal(bl[0].cobro_id, null, 'se cobra en el próximo abono');
    const alertas = await E.enBase(T, "SELECT message FROM alertas WHERE type = 'conversaciones' ORDER BY id DESC LIMIT 1");
    assert.match(alertas[0].message, /bloque 1 de 3/);
  });

  it('tope de seguridad: con 3 bloques en el mes, las conversaciones nuevas se derivan y me avisa', async () => {
    // Los bloques se "llenan" achicándolos (sin mandar 600 conversaciones)
    await q('UPDATE bloques_conversaciones SET conversaciones = 0 WHERE tenant_id = ?', [T.id]);
    assert.equal((await usoIa(T, tel(7))).body.conversacion.bloque.numero, 2);
    await q('UPDATE bloques_conversaciones SET conversaciones = 0 WHERE tenant_id = ?', [T.id]);
    assert.equal((await usoIa(T, tel(8))).body.conversacion.bloque.numero, 3);
    await q('UPDATE bloques_conversaciones SET conversaciones = 0 WHERE tenant_id = ?', [T.id]);
    const r = await usoIa(T, tel(9));
    assert.equal(r.body.permitido, false);
    assert.equal(r.body.motivo, 'tope_conversaciones');
    assert.ok(r.body.mensaje_derivacion, 'el bot recibe el mensaje para derivar');
    assert.equal((await usoIa(T, tel(2))).body.permitido, true, 'las conversaciones que ya estaban siguen');
    const [aviso] = await q("SELECT nivel FROM avisos WHERE tenant_id = ? AND tipo = 'conversaciones_tope'", [T.id]);
    assert.equal(aviso.nivel, 'critico');
    const f = await como(T, tok)(api().get('/api/facturacion'));
    assert.equal(f.status, 200, txt(f));
    assert.equal(f.body.conversaciones.usadas, 8);
    assert.equal(f.body.conversaciones.bloques_auto, 3);
    assert.equal(f.body.conversaciones.tope_alcanzado, true);
  });

  it('el asistente del CRM se mide aparte (tope interno de respuestas) y el bot viejo sin teléfono sigue andando', async () => {
    const r = await api().post(`/api/t/${T.slug}/webhooks/uso-ia`).set('x-api-key', T.keys['whatsapp-bot']).send({ modelo: 'gpt-5-mini', tokens_entrada: 1000, tokens_salida: 100 });
    assert.equal(r.status, 200);
    const sinTel = await usoIa(T, null);
    assert.equal(sinTel.body.permitido, true, txt(sinTel));
    const ia = await como(T, tok)(api().get('/api/ia'));
    assert.equal(ia.body.usadas, 0, 'las respuestas del bot no cuentan contra el tope del asistente');
  });
});

// =====================================================================
describe('cobros, precios acordados y mora (con fechas simuladas)', () => {
  let M;
  let tok;
  let enero;
  before(async () => {
    M = await E.crearTenant('mora');
    await provision.actualizarTenant(M.id, { plan: 'bot' });
    registry.invalidate();
    await espera();
    tok = await loginDe(M);
  });

  it('datos de facturación: validación y alta (el día del alta es el día de cobro)', async () => {
    const mal = await comoSA(api().put(`/api/superadmin/tenants/${M.id}/facturacion`)).send({ doc_tipo: 'CUIT', doc_numero: '123' });
    assert.equal(mal.status, 400);
    const r = await comoSA(api().put(`/api/superadmin/tenants/${M.id}/facturacion`)).send({
      razon_social: 'Mora SRL', doc_tipo: 'CUIT', doc_numero: '30-71234567-1', condicion_iva: 'responsable_inscripto',
      email_facturacion: 'pagos@mora.test', domicilio: 'Av. Siempre Viva 742', fecha_alta: '2026-11-10',
    });
    assert.equal(r.status, 200, txt(r));
    const [f] = await q('SELECT dia_cobro, doc_numero FROM facturacion_clientes WHERE tenant_id = ?', [M.id]);
    assert.equal(f.dia_cobro, 10);
    assert.equal(f.doc_numero, '30712345671');
  });

  it('precio acordado: abono y usuario extra propios, con historial y aviso al cliente', async () => {
    const r = await comoSA(api().put(`/api/superadmin/tenants/${M.id}/precios`)).send({ abono: 100000, usuario_extra: 15000, setup: 300000, motivo: 'Precio de lanzamiento' });
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.precios.abono.valor, 100000);
    assert.equal(r.body.precios.abono.origen, 'acordado');
    assert.equal(r.body.precios.bloque.origen, 'plan', 'lo que no se tocó sigue con el del plan');
    assert.equal(r.body.historial.length, 1);
    assert.equal(r.body.historial[0].motivo, 'Precio de lanzamiento');
    const alerta = await E.enBase(M, "SELECT message FROM alertas WHERE type = 'cobranza' ORDER BY id DESC LIMIT 1");
    assert.match(alerta[0].message, /Abono mensual: \$ 100\.000,00/);
    assert.equal((await comoSA(api().put(`/api/superadmin/tenants/${M.id}/precios`)).send({ abono: -5 })).status, 400);
  });

  it('el abono se genera en el día de cobro: abono + usuarios extra, vence a los 5 días, con centavos únicos (idempotente)', async () => {
    const r = await correr('2027-01-10');
    assert.equal(r.status, 200, txt(r));
    const lista = await q("SELECT * FROM cobros WHERE tenant_id = ? AND tipo = 'abono'", [M.id]);
    assert.equal(lista.length, 1);
    enero = lista[0];
    const items = typeof enero.items === 'string' ? JSON.parse(enero.items) : enero.items;
    assert.equal(items[0].importe, 100000);
    assert.equal(items[1].cantidad, 2, '4 usuarios activos, 2 incluidos en el plan Bot');
    assert.equal(items[1].unitario, 15000, 'precio acordado del usuario extra');
    assert.equal(Number(enero.total), 130000);
    // Precios finales (Sando Call factura como monotributo): el total es la suma de los precios, sin IVA ni impuestos
    assert.equal(Number(enero.subtotal), items.reduce((a, i) => a + Number(i.importe), 0));
    assert.equal(Number(enero.total), Number(enero.subtotal));
    assert.ok(!items.some((i) => /\biva\b|impuesto/i.test(`${i.concepto || ''} ${i.descripcion || ''}`)), 'ningún ítem de IVA');
    const mt = Number(enero.monto_transferencia);
    assert.ok(mt > 130000 && mt < 130001, `monto único: ${mt}`);
    assert.equal(new Date(enero.vence).toISOString().slice(0, 10), '2027-01-15');
    await correr('2027-01-10');
    assert.equal((await q("SELECT COUNT(*) AS n FROM cobros WHERE tenant_id = ? AND tipo = 'abono'", [M.id]))[0].n, 1, 'no se duplica');
    const porMes = (await comoSA(api().get(`/api/superadmin/tenants/${M.id}/facturacion`))).body.precios_por_mes;
    assert.deepEqual(porMes[0], { periodo: '2027-01', estado: 'pendiente', abono: 100000, usuario_extra: 15000, bloque: null }, 'queda el precio de cada mes');
  });

  it('vencido: recargo del 5 % una sola vez; +10 sin IA; +20 solo lectura; +45 baja', async () => {
    await correr('2027-01-16');
    let [c] = await q('SELECT estado, recargo, total FROM cobros WHERE id = ?', [enero.id]);
    assert.equal(c.estado, 'vencido');
    assert.equal(Number(c.recargo), 6500);
    assert.equal(Number(c.total), 136500);
    await correr('2027-01-20');
    [c] = await q('SELECT recargo FROM cobros WHERE id = ?', [enero.id]);
    assert.equal(Number(c.recargo), 6500, 'el recargo se aplica una sola vez');
    assert.equal((await usoIa(M, tel(1))).body.permitido, true, 'hasta el día 10 el bot sigue con IA');

    await correr('2027-01-25'); // +10
    await espera(400);
    const sinIa = await usoIa(M, tel(1));
    assert.equal(sinIa.body.permitido, false);
    assert.equal(sinIa.body.motivo, 'mora');
    const banner = await como(M, tok)(api().get('/api/facturacion/estado'));
    assert.equal(banner.body.estado, 'sin_ia');
    assert.match(banner.body.mensaje, /deriva/);

    await correr('2027-02-04'); // +20
    await espera(400);
    const escribir = await como(M, tok)(api().post('/api/leads')).send({ nombre: 'No debería', telefono: '1155551234' });
    assert.equal(escribir.status, 423, txt(escribir));
    assert.equal((await como(M, tok)(api().get('/api/leads'))).status, 200, 'se puede ver');
    assert.equal((await como(M, tok)(api().get('/api/leads/exportar'))).status, 200, 'y exportar');
    assert.equal((await como(M, tok)(api().get('/api/facturacion'))).status, 200, 'y pagar');

    const estados = (await q('SELECT tipo FROM avisos WHERE tenant_id = ? ORDER BY id', [M.id])).map((a) => a.tipo);
    for (const t of ['cobranza_vencido', 'cobranza_sin_ia', 'cobranza_solo_lectura']) assert.ok(estados.includes(t), `aviso al superadmin: ${t}`);
    const alertas = (await E.enBase(M, "SELECT message FROM alertas WHERE type = 'cobranza' ORDER BY id")).map((a) => a.message).join(' | ');
    assert.match(alertas, /recargo/);
    assert.match(alertas, /solo lectura/);
    assert.ok(mails().some((m) => m.para === 'pagos@mora.test' && /vencido/i.test(m.asunto)), 'email de facturación');
  });

  it('desde el panel: unos días más, condonar el recargo y pausar la mora (queda quién lo hizo)', async () => {
    const p = await comoSA(api().post(`/api/superadmin/cobros/${enero.id}/prorroga`)).send({ dias: 20 }); // vence el 4/2
    assert.equal(p.status, 200, txt(p));
    await correr('2027-02-04');
    let [f] = await q('SELECT cobranza_estado FROM facturacion_clientes WHERE tenant_id = ?', [M.id]);
    assert.equal(f.cobranza_estado, 'al_dia', 'con la prórroga vuelve a estar en término');
    const cond = await comoSA(api().post(`/api/superadmin/cobros/${enero.id}/condonar`));
    assert.equal(cond.status, 200, txt(cond));
    assert.equal(cond.body.cobro.total, 130000);
    assert.equal(cond.body.cobro.recargo_condonado, true);
    await comoSA(api().post(`/api/superadmin/tenants/${M.id}/mora`)).send({ pausada: true });
    await correr('2027-03-08'); // 32 días después del vencimiento con prórroga
    [f] = await q('SELECT cobranza_estado, mora_pausada_por FROM facturacion_clientes WHERE tenant_id = ?', [M.id]);
    assert.equal(f.cobranza_estado, 'vencido', 'con la mora pausada no avanza a las restricciones');
    assert.equal(f.mora_pausada_por, E.SA_EMAIL);
    const [c] = await q('SELECT recargo FROM cobros WHERE id = ?', [enero.id]);
    assert.equal(Number(c.recargo), 0, 'condonado: no se vuelve a cobrar');
    const audit = (await q('SELECT accion, actor_email FROM audit_log WHERE tenant_id = ? AND accion IN (?, ?, ?)', [M.id, 'prorroga', 'recargo_condonado', 'mora_pausada']));
    assert.equal(audit.length, 3);
    assert.ok(audit.every((a) => a.actor_email === E.SA_EMAIL));
    await comoSA(api().post(`/api/superadmin/tenants/${M.id}/mora`)).send({ pausada: false });
    await correr('2027-03-22'); // 46 días: baja
    [f] = await q('SELECT cobranza_estado FROM facturacion_clientes WHERE tenant_id = ?', [M.id]);
    assert.equal(f.cobranza_estado, 'baja');
  });

  it('al pagar toda la deuda (transferencia + Mercado Pago) todo vuelve solo, sin perder datos', async () => {
    const abiertos = await q("SELECT id, total FROM cobros WHERE tenant_id = ? AND estado IN ('pendiente','vencido') ORDER BY id", [M.id]);
    assert.ok(abiertos.length >= 2, 'enero y el abono de marzo');
    const t1 = await comoSA(api().post(`/api/superadmin/cobros/${abiertos[0].id}/confirmar`)).send({});
    assert.equal(t1.status, 200, txt(t1));
    for (const c of abiertos.slice(1)) {
      const id = mpId(`PAGO-${c.id}`);
      MP.pagos.set(id, { id, status: 'approved', transaction_amount: Number(c.total), external_reference: `cobro:${c.id}`, payment_type_id: 'credit_card', installments: 3 });
      const n = await notificar('payment', id);
      assert.equal(n.status, 200, txt(n));
    }
    await espera(400);
    const [f] = await q('SELECT cobranza_estado FROM facturacion_clientes WHERE tenant_id = ?', [M.id]);
    assert.equal(f.cobranza_estado, 'al_dia');
    assert.equal((await usoIa(M, tel(1))).body.permitido, true, 'el bot vuelve a usar IA');
    const ok = await como(M, tok)(api().post('/api/leads')).send({ nombre: 'Cliente nuevo', telefono: '1155559876', modelo: 'x', fuente: 'community' });
    assert.notEqual(ok.status, 423, 'el CRM vuelve a escribir');
    assert.ok((await E.enBase(M, 'SELECT COUNT(*) AS n FROM leads'))[0].n >= 2, 'los datos siguen');
    const [c1] = await q('SELECT confirmado_por, medio_pago FROM cobros WHERE id = ?', [abiertos[0].id]);
    assert.equal(c1.confirmado_por, E.SA_EMAIL);
    assert.equal(c1.medio_pago, 'transferencia');
  });

  it('"no facturar": no se generan cobros', async () => {
    await comoSA(api().put(`/api/superadmin/tenants/${M.id}/facturacion`)).send({ no_facturar: true });
    await correr('2027-04-10');
    assert.equal((await q("SELECT COUNT(*) AS n FROM cobros WHERE tenant_id = ? AND periodo = '2027-04'", [M.id]))[0].n, 0);
    await comoSA(api().put(`/api/superadmin/tenants/${M.id}/facturacion`)).send({ no_facturar: false });
  });
});

// =====================================================================
describe('Mercado Pago: webhooks firmados e idempotentes, débito automático y Checkout Pro', () => {
  let P;
  let tok;
  let cobro;
  before(async () => {
    P = await E.crearTenant('mp');
    await provision.actualizarTenant(P.id, { plan: 'pack' });
    await comoSA(api().put(`/api/superadmin/tenants/${P.id}/facturacion`)).send({ razon_social: 'Pagos SA', doc_tipo: 'DNI', doc_numero: '30123456', condicion_iva: 'consumidor_final', email_facturacion: 'cliente@mp.test', fecha_alta: '2026-11-03' });
    registry.invalidate();
    await espera();
    tok = await loginDe(P);
    await correr('2027-01-03');
    [cobro] = await q("SELECT id, total FROM cobros WHERE tenant_id = ? AND periodo = '2027-01'", [P.id]);
  });

  it('firma inválida o faltante -> 401, no toca nada y queda en Panel → Errores', async () => {
    const [{ m }] = await q('SELECT COALESCE(MAX(id), 0) AS m FROM errores');
    MP.pagos.set(mpId('X1'), { id: mpId('X1'), status: 'approved', transaction_amount: Number(cobro.total), external_reference: `cobro:${cobro.id}` });
    assert.equal((await notificar('payment', mpId('X1'), { firma: 'mala' })).status, 401);
    assert.equal((await notificar('payment', mpId('X1'), { firma: 'sin' })).status, 401);
    const [c] = await q('SELECT estado FROM cobros WHERE id = ?', [cobro.id]);
    assert.equal(c.estado, 'pendiente');
    await espera();
    const errs = await q("SELECT mensaje, status, extra FROM errores WHERE id > ? AND ruta = '/api/pagos/mp/webhook' ORDER BY id", [m]);
    assert.ok(errs.some((e) => /firma inválida/.test(e.mensaje) && e.status === 401), txt({ body: errs }));
    assert.ok(errs.some((e) => /sin firma/.test(e.mensaje)), 'el aviso sin firma también queda registrado');
    const extra = typeof errs[0].extra === 'string' ? JSON.parse(errs[0].extra) : errs[0].extra;
    assert.equal(extra.tipo, 'payment');
    assert.equal(String(extra.data_id), mpId('X1'));
  });

  it('Checkout Pro: link con todos los medios; pago rechazado no marca nada; aprobado marca pagado; duplicado no se aplica dos veces', async () => {
    const l = await como(P, tok)(api().post(`/api/facturacion/cobros/${cobro.id}/pagar`));
    assert.equal(l.status, 200, txt(l));
    assert.match(l.body.link, /^https:\/\/mp\.test\/checkout\//, 'siempre init_point, aunque MP_SANDBOX=1 (el sandbox_init_point da COW00)');
    const pref = MP.prefs.at(-1);
    assert.equal(pref.external_reference, `cobro:${cobro.id}`);
    assert.equal(pref.items[0].unit_price, Number(cobro.total));
    assert.equal(pref.payment_methods.installments, 12);
    assert.equal(pref.notification_url, 'https://api.pymeatenta.test/api/pagos/mp/webhook?source_news=webhooks');

    MP.pagos.set(mpId('R1'), { id: mpId('R1'), status: 'rejected', status_detail: 'cc_rejected_insufficient_amount', transaction_amount: Number(cobro.total), external_reference: `cobro:${cobro.id}` });
    assert.equal((await notificar('payment', mpId('R1'))).status, 200);
    let [c] = await q('SELECT estado FROM cobros WHERE id = ?', [cobro.id]);
    assert.equal(c.estado, 'pendiente');
    assert.equal((await q("SELECT COUNT(*) AS n FROM pagos WHERE ref = ? AND estado = 'rejected'", [mpId('R1')]))[0].n, 1);

    const notifId = mpId('notif');
    const a = await notificar('payment', mpId('X1'), { notifId });
    assert.equal(a.status, 200, txt(a));
    [c] = await q('SELECT estado, medio_pago, pagado_monto FROM cobros WHERE id = ?', [cobro.id]);
    assert.equal(c.estado, 'pagado');
    assert.equal(c.medio_pago, 'mp_checkout');
    const dup = await notificar('payment', mpId('X1'), { notifId });
    assert.equal(dup.body.duplicado, true, 'la misma notificación no se procesa dos veces');
    const otra = await notificar('payment', mpId('X1'));
    assert.match(otra.body.resultado, /ya aplicado/, 'el mismo pago no se aplica dos veces');
    assert.equal((await q("SELECT COUNT(*) AS n FROM pagos WHERE ref = ? AND estado = 'approved'", [mpId('X1')]))[0].n, 1);
  });

  it('respaldo sin webhook: "Verificar pago" busca por external_reference y marca pagado, una sola vez', async () => {
    const r = await comoSA(api().post(`/api/superadmin/tenants/${P.id}/setup`)).send({ monto: 3000, modalidad: '100' });
    assert.equal(r.status, 200, txt(r));
    const c = r.body.cobros[0];
    assert.match(c.link, /^https:\/\/mp\.test\/checkout\//);
    MP.pagos.set(mpId('V0'), { id: mpId('V0'), status: 'rejected', status_detail: 'cc_rejected_other_reason', transaction_amount: c.total, external_reference: `cobro:${c.id}` });
    MP.pagos.set(mpId('V1'), { id: mpId('V1'), status: 'approved', transaction_amount: c.total, external_reference: `cobro:${c.id}`, payment_type_id: 'credit_card' });
    const v = await comoSA(api().post(`/api/superadmin/cobros/${c.id}/verificar`));
    assert.equal(v.status, 200, txt(v));
    assert.equal(v.body.pagado, true);
    assert.equal(MP.busquedas.at(-1).external_reference, `cobro:${c.id}`);
    let [x] = await q('SELECT estado, medio_pago FROM cobros WHERE id = ?', [c.id]);
    assert.equal(x.estado, 'pagado');
    assert.equal(x.medio_pago, 'mp_checkout');
    const otra = await comoSA(api().post(`/api/superadmin/cobros/${c.id}/verificar`));
    assert.equal(otra.body.sin_cambios, true);
    // Después llega el webhook del mismo pago: no se aplica de nuevo
    const w = await notificar('payment', mpId('V1'));
    assert.match(w.body.resultado, /ya aplicado/);
    assert.equal((await q("SELECT COUNT(*) AS n FROM pagos WHERE ref = ? AND estado = 'approved'", [mpId('V1')]))[0].n, 1);

    // Pasada automática (la de cada 10 min) y verificación del cliente al volver del checkout
    const r2 = await comoSA(api().post(`/api/superadmin/tenants/${P.id}/setup`)).send({ monto: 5000, modalidad: '100' });
    const c2 = r2.body.cobros[0];
    MP.pagos.set(mpId('V2'), { id: mpId('V2'), status: 'approved', transaction_amount: c2.total, external_reference: `cobro:${c2.id}` });
    const verificar = require('../services/cobranzas/verificar');
    const auto = await verificar.verificarPendientes();
    assert.ok(auto.pagados.includes(c2.id), txt({ body: auto }));
    [x] = await q('SELECT estado FROM cobros WHERE id = ?', [c2.id]);
    assert.equal(x.estado, 'pagado');
    assert.deepEqual((await verificar.verificarPendientes()).pagados.filter((id) => id === c2.id), [], 'no se vuelve a aplicar');

    const r3 = await comoSA(api().post(`/api/superadmin/tenants/${P.id}/setup`)).send({ monto: 7000, modalidad: '100' });
    const c3 = r3.body.cobros[0];
    MP.pagos.set(mpId('V3'), { id: mpId('V3'), status: 'approved', transaction_amount: c3.total, external_reference: `cobro:${c3.id}` });
    const cli = await como(P, tok)(api().post('/api/facturacion/verificar'));
    assert.equal(cli.status, 200, txt(cli));
    assert.ok(cli.body.pagados.includes(c3.id), txt(cli));
  });

  it('débito automático: adhiere la tarjeta, el monto cambia con el precio acordado y el débito aprobado paga el abono', async () => {
    const d = await como(P, tok)(api().post('/api/facturacion/debito'));
    assert.equal(d.status, 200, txt(d));
    const [f0] = await q('SELECT mp_preapproval_id FROM facturacion_clientes WHERE tenant_id = ?', [P.id]);
    const sub = MP.subs.get(f0.mp_preapproval_id);
    assert.equal(sub.payer_email, 'cliente@mp.test');
    assert.equal(sub.external_reference, `tenant:${P.id}`);
    sub.status = 'authorized';
    assert.equal((await notificar('subscription_preapproval', sub.id)).status, 200);
    let [f] = await q('SELECT mp_preapproval_estado FROM facturacion_clientes WHERE tenant_id = ?', [P.id]);
    assert.equal(f.mp_preapproval_estado, 'authorized');

    // Precio acordado nuevo: la suscripción se actualiza con el monto del próximo cobro y el cliente se entera
    const pr = await comoSA(api().put(`/api/superadmin/tenants/${P.id}/precios`)).send({ abono: 199000 });
    assert.equal(pr.status, 200, txt(pr));
    assert.equal(pr.body.suscripcion.ok, true);
    assert.equal(MP.puts.at(-1).id, sub.id);
    assert.equal(MP.puts.at(-1).monto, pr.body.proximo.total);
    assert.equal(pr.body.proximo.items[0].importe, 199000);
    assert.match((await E.enBase(P, "SELECT message FROM alertas WHERE type = 'cobranza' ORDER BY id DESC LIMIT 1"))[0].message, /199\.000/);

    await correr('2027-02-03');
    const [feb] = await q("SELECT id, total FROM cobros WHERE tenant_id = ? AND periodo = '2027-02'", [P.id]);
    assert.equal(Number(feb.total), 199000, 'el abono de febrero sale con el precio nuevo');
    MP.autorizados.set(mpId('AP1'), { id: mpId('AP1'), preapproval_id: sub.id, status: 'processed', transaction_amount: 199000, payment: { id: mpId('PAGO-DEB-1'), status: 'approved' } });
    assert.equal((await notificar('subscription_authorized_payment', mpId('AP1'))).status, 200);
    const [c] = await q('SELECT estado, medio_pago FROM cobros WHERE id = ?', [feb.id]);
    assert.equal(c.estado, 'pagado');
    assert.equal(c.medio_pago, 'mp_suscripcion');
  });

  it('si el débito cambia de monto y MP no lo acepta, la diferencia se cobra con un link aparte', async () => {
    await correr('2027-03-03');
    const [mar] = await q("SELECT id, total FROM cobros WHERE tenant_id = ? AND periodo = '2027-03'", [P.id]);
    const [f] = await q('SELECT mp_preapproval_id FROM facturacion_clientes WHERE tenant_id = ?', [P.id]);
    MP.autorizados.set(mpId('AP2'), { id: mpId('AP2'), preapproval_id: f.mp_preapproval_id, status: 'processed', transaction_amount: 150000, payment: { id: mpId('PAGO-DEB-2'), status: 'approved' } });
    await notificar('subscription_authorized_payment', mpId('AP2'));
    const [extra] = await q("SELECT total, descripcion FROM cobros WHERE tenant_id = ? AND tipo = 'extra' ORDER BY id DESC LIMIT 1", [P.id]);
    assert.equal(Number(extra.total), Number(mar.total) - 150000);
    assert.match(extra.descripcion, new RegExp(`#${mar.id}`));
  });

  it('3 cuotas rechazadas: MP da de baja la suscripción -> cliente marcado, link para otra tarjeta y aviso', async () => {
    const [f] = await q('SELECT mp_preapproval_id FROM facturacion_clientes WHERE tenant_id = ?', [P.id]);
    for (let i = 1; i <= 3; i++) {
      MP.autorizados.set(mpId(`RJ${i}`), { id: mpId(`RJ${i}`), preapproval_id: f.mp_preapproval_id, status: 'recycling', retry_attempt: i, transaction_amount: 199000, payment: { id: mpId(`PAGO-RJ-${i}`), status: 'rejected' } });
      assert.equal((await notificar('subscription_authorized_payment', mpId(`RJ${i}`))).status, 200);
    }
    MP.subs.get(f.mp_preapproval_id).status = 'cancelled';
    assert.equal((await notificar('subscription_preapproval', f.mp_preapproval_id)).status, 200);
    const [g] = await q('SELECT medio_caido, mp_preapproval_estado, mp_init_point, mp_preapproval_id FROM facturacion_clientes WHERE tenant_id = ?', [P.id]);
    assert.equal(g.medio_caido, 1);
    assert.equal(g.mp_preapproval_estado, 'pending');
    assert.notEqual(g.mp_preapproval_id, f.mp_preapproval_id, 'nueva suscripción para cargar otra tarjeta');
    assert.match(g.mp_init_point, /^https:\/\/mp\.test\/suscripcion\//);
    assert.equal((await q("SELECT COUNT(*) AS n FROM pagos WHERE tenant_id = ? AND estado = 'rejected' AND ref LIKE 'PAGO-RJ-%'", [P.id]))[0].n, 3);
    assert.ok((await q("SELECT 1 FROM avisos WHERE tenant_id = ? AND tipo = 'cobranza_debito_caido'", [P.id])).length);
    assert.ok(mails().some((m) => m.para === 'cliente@mp.test' && /débito/i.test(m.asunto) && /mp\.test\/suscripcion/.test(m.link || '')));
    const vista = await como(P, tok)(api().get('/api/facturacion'));
    assert.equal(vista.body.medio_pago.medio_caido, true);
    assert.match(vista.body.medio_pago.link_debito, /suscripcion/);
  });

  it('bloques por adelantado: se pagan y suman al cupo del mes', async () => {
    const r = await como(P, tok)(api().post('/api/facturacion/bloques')).send({ cantidad: 2 });
    assert.equal(r.status, 200, txt(r));
    assert.match(r.body.link, /mp\.test\/checkout/);
    const id = mpId(`PAGO-BLQ-${r.body.cobro.id}`);
    MP.pagos.set(id, { id, status: 'approved', transaction_amount: r.body.cobro.total, external_reference: `cobro:${r.body.cobro.id}` });
    await notificar('payment', id);
    const bl = await q("SELECT COUNT(*) AS n, SUM(conversaciones) AS c FROM bloques_conversaciones WHERE tenant_id = ? AND origen = 'adelantado'", [P.id]);
    assert.equal(Number(bl[0].n), 2);
    assert.equal(Number(bl[0].c), 400);
  });
});

// =====================================================================
describe('transferencias: monto único, comprobante, confirmación y conciliación', () => {
  let T;
  let tok;
  let setup;
  before(async () => {
    T = await E.crearTenant('tr');
    await comoSA(api().put(`/api/superadmin/tenants/${T.id}/facturacion`)).send({ razon_social: 'Transfer SRL', email_facturacion: 'tr@tr.test' });
    await comoSA(api().put('/api/superadmin/cobranzas/ajustes')).send({ transferencia: { titular: 'Luca Prueba', cuit: '20123456786', banco: 'Banco Test', cbu: '0000003100012345678901', cvu: '', alias: 'pymeatenta.test' } });
    tok = await loginDe(T);
  });

  it('setup 50 % + 50 %: el 2.º 50 % se genera al marcar "Entregado", con centavos distintos; 100 % con el descuento vigente', async () => {
    const r = await comoSA(api().post(`/api/superadmin/tenants/${T.id}/setup`)).send({ monto: 400000, modalidad: '50' });
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.cobros.length, 1, 'solo el 50 % al inicio');
    assert.equal(r.body.setup_entrega_monto, 200000);
    let f = await comoSA(api().get(`/api/superadmin/tenants/${T.id}/facturacion`));
    assert.equal(f.body.datos.setup_entrega_monto, 200000);
    assert.equal(f.body.cobros.filter((c) => /a la entrega/.test(c.descripcion)).length, 0);
    const avisosSetup = await E.enBase(T, "SELECT message FROM alertas WHERE type = 'cobranza' AND message LIKE '%Setup: 50 % al inicio%'");
    assert.equal(avisosSetup.length, 1, 'el cliente ve el cobro del setup en la campana del CRM');
    const e = await comoSA(api().post(`/api/superadmin/tenants/${T.id}/setup/entregado`));
    assert.equal(e.status, 200, txt(e));
    assert.equal(e.body.cobro.descripcion, 'Setup: 50 % a la entrega');
    setup = [r.body.cobros[0], e.body.cobro];
    assert.equal((await comoSA(api().post(`/api/superadmin/tenants/${T.id}/setup/entregado`))).status, 409, 'una sola vez');
    f = await comoSA(api().get(`/api/superadmin/tenants/${T.id}/facturacion`));
    assert.equal(f.body.datos.setup_entrega_monto, null);
    assert.equal(f.body.datos.setup_entregado_por, E.SA_EMAIL);
    assert.equal(setup[0].total, 200000);
    assert.equal(setup[1].total, 200000);
    assert.notEqual(setup[0].monto_transferencia, setup[1].monto_transferencia, 'centavos únicos');
    for (const c of setup) assert.ok(c.monto_transferencia > 200000 && c.monto_transferencia < 200001);
    assert.match(setup[0].link, /mp\.test\/checkout/);
    const full = await comoSA(api().post(`/api/superadmin/tenants/${T.id}/setup`)).send({ monto: 400000, modalidad: '100' });
    assert.equal(full.body.cobros[0].total, 300000, '25 % de descuento por pago total');
    await comoSA(api().post(`/api/superadmin/cobros/${full.body.cobros[0].id}/anular`)).send({ motivo: 'eligió 50 y 50' });
  });

  it('el cliente ve los datos para transferir y sube el comprobante; yo confirmo con un clic', async () => {
    const v = await como(T, tok)(api().get('/api/facturacion'));
    assert.equal(v.body.transferencia.alias, 'pymeatenta.test');
    const c = v.body.cobros.find((x) => x.id === setup[0].id);
    assert.equal(c.monto_transferencia, setup[0].monto_transferencia);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64').toString('base64');
    const mal = await como(T, tok)(api().post(`/api/facturacion/cobros/${c.id}/comprobante`)).send({ base64: png, mime: 'text/html', nombre: 'x.html' });
    assert.equal(mal.status, 400);
    const up = await como(T, tok)(api().post(`/api/facturacion/cobros/${c.id}/comprobante`)).send({ base64: png, mime: 'image/png', nombre: 'transferencia.png' });
    assert.equal(up.status, 200, txt(up));
    const panel = await comoSA(api().get('/api/superadmin/cobranzas'));
    const comp = panel.body.comprobantes.find((x) => x.cobro_id === c.id);
    assert.ok(comp, 'aparece para confirmar');
    const archivo = await comoSA(api().get(`/api/superadmin/comprobantes/${comp.id}`));
    assert.equal(archivo.headers['content-type'], 'image/png');
    const ok = await comoSA(api().post(`/api/superadmin/cobros/${c.id}/confirmar`)).send({ comprobante_id: comp.id });
    assert.equal(ok.status, 200, txt(ok));
    const [x] = await q('SELECT estado, confirmado_por, medio_pago, pagado_monto FROM cobros WHERE id = ?', [c.id]);
    assert.equal(x.estado, 'pagado');
    assert.equal(x.confirmado_por, E.SA_EMAIL);
    assert.equal(Number(x.pagado_monto), setup[0].monto_transferencia);
    const [cp] = await q('SELECT estado, revisado_por FROM comprobantes_transferencia WHERE id = ?', [comp.id]);
    assert.equal(cp.estado, 'confirmado');
    assert.equal(cp.revisado_por, E.SA_EMAIL);
  });

  it('conciliación con Mercado Pago: una transferencia que entra con el monto único marca el cobro solo', async () => {
    const transferencias = require('../services/cobranzas/transferencias');
    MP.busqueda = [
      { id: 'TRF-1', status: 'approved', transaction_amount: setup[1].monto_transferencia, payment_type_id: 'bank_transfer', operation_type: 'money_transfer' },
      { id: 'TRF-2', status: 'approved', transaction_amount: 123.45, payment_type_id: 'bank_transfer' }, // no coincide con nada
    ];
    const r = await transferencias.conciliar();
    assert.deepEqual(r.conciliados.map((x) => x.cobro), [setup[1].id]);
    const [x] = await q('SELECT estado, medio_pago FROM cobros WHERE id = ?', [setup[1].id]);
    assert.equal(x.estado, 'pagado');
    assert.equal(x.medio_pago, 'transferencia_mp');
    assert.equal((await transferencias.conciliar()).conciliados.length, 0, 'no se concilia dos veces');
    MP.busqueda = [];
  });
});

// =====================================================================
describe('Factura C contra el mock de ARCA', () => {
  it('cada pago acreditado genera su Factura C con CAE, PDF con QR y envío al cliente', async () => {
    const facts = await q("SELECT f.*, c.tenant_id FROM facturas f JOIN cobros c ON c.id = f.cobro_id WHERE f.tipo = 'factura_c' AND f.estado = 'emitida' AND c.tenant_id IN (SELECT id FROM tenants WHERE slug LIKE ?) ORDER BY f.id", [`${E.PREFIJO}%`]);
    assert.ok(facts.length >= 5, `facturas emitidas: ${facts.length}`);
    const nums = facts.map((f) => Number(f.numero));
    assert.equal(new Set(nums).size, nums.length, 'números correlativos sin repetir');
    const f = facts[0];
    assert.match(f.cae, /^7612345678\d{4}$/);
    assert.equal(f.cbte_tipo, 11);
    assert.equal(f.homologacion, 1, 'sin ARCA_PRODUCCION: homologación');
    assert.ok(f.pdf && f.pdf.subarray(0, 4).toString() === '%PDF', 'PDF');
    const caes = ARCA.pedidos.filter((p) => p.tipo === 'cae' && p.cbte === 11);
    const conCuit = caes.find((p) => p.docTipo === 80);
    assert.ok(conCuit, 'cliente con CUIT -> DocTipo 80');
    assert.equal(conCuit.condIva, 1, 'responsable inscripto');
    assert.equal(conCuit.iva, 0, 'Factura C: sin IVA discriminado');
    assert.equal(conCuit.neto, conCuit.total);
    assert.equal(conCuit.concepto, 2, 'servicios');
    assert.ok(caes.some((p) => p.docTipo === 96), 'cliente con DNI -> DocTipo 96');
    assert.ok(ARCA.pedidos.filter((p) => p.tipo === 'login').length >= 1, 'pidió el ticket a WSAA');
    assert.ok(mails().some((m) => m.para === 'pagos@mora.test' && (m.adjuntos || []).some((a) => /^Factura-C-00003-\d{8}\.pdf$/.test(a))), 'se mandó con el PDF');
  });

  it('el cliente descarga su factura; anular un cobro facturado emite la Nota de crédito C asociada', async () => {
    const [f] = await q("SELECT f.id, f.cobro_id, f.numero, c.tenant_id, t.slug FROM facturas f JOIN cobros c ON c.id = f.cobro_id JOIN tenants t ON t.id = c.tenant_id WHERE f.tipo = 'factura_c' AND f.estado = 'emitida' AND t.slug = ? ORDER BY f.id LIMIT 1", [`${E.PREFIJO}tr`]);
    const T = await registry.getBySlug(f.slug);
    const tok = await loginDe({ slug: T.slug });
    const pdf = await como({ slug: T.slug }, tok)(api().get(`/api/facturacion/facturas/${f.id}/pdf`)).buffer(true).parse((res, cb) => { const b = []; res.on('data', (x) => b.push(x)); res.on('end', () => cb(null, Buffer.concat(b))); });
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers['content-type'], 'application/pdf');
    assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');
    const otro = await como({ slug: `${E.PREFIJO}mora` }, await loginDe({ slug: `${E.PREFIJO}mora` }))(api().get(`/api/facturacion/facturas/${f.id}/pdf`));
    assert.equal(otro.status, 404, 'otro cliente no la ve');
    const an = await comoSA(api().post(`/api/superadmin/cobros/${f.cobro_id}/anular`)).send({ motivo: 'prueba de nota de crédito' });
    assert.equal(an.status, 200, txt(an));
    const [nc] = await q("SELECT cbte_tipo, estado, asociada_id, cae FROM facturas WHERE cobro_id = ? AND tipo = 'nota_credito_c'", [f.cobro_id]);
    assert.equal(nc.cbte_tipo, 13);
    assert.equal(nc.estado, 'emitida');
    assert.equal(nc.asociada_id, f.id);
    const pedidoNC = ARCA.pedidos.filter((p) => p.tipo === 'cae' && p.cbte === 13).at(-1);
    assert.equal(pedidoNC.asociado, Number(f.numero), 'la nota de crédito referencia a la factura');
  });
});

// =====================================================================
describe('panel: resumen, monotributo, IPC y Excel', () => {
  it('resumen por mes, morosos, próximos cobros y banderas', async () => {
    const r = await comoSA(api().get('/api/superadmin/cobranzas'));
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.meses.length, 12);
    assert.equal(r.body.banderas.mercadopago, true);
    assert.equal(r.body.banderas.arca, true);
    assert.equal(r.body.banderas.arca_produccion, false);
    assert.equal(r.body.banderas.cobranzas_automaticas, false);
    assert.equal(r.body.monotributo.categoria, 'H');
    assert.equal(r.body.monotributo.tope, 81924660);
    assert.ok(r.body.monotributo.ingresos_12_meses > 0);
  });

  it('monotributo: avisa al 80 % del tope de la categoría', async () => {
    const panel = require('../services/cobranzas/panel');
    const ajustes = require('../services/ajustes');
    const antes = await ajustes.get('monotributo_topes');
    try {
      const m0 = await panel.monotributo();
      await ajustes.guardar({ monotributo_topes: { ...antes, H: Math.ceil(m0.ingresos_12_meses / 0.85) } });
      const m = await panel.monotributo({ avisar: true });
      assert.equal(m.alerta, true);
      assert.ok(m.porcentaje >= 80 && m.porcentaje < 100);
      assert.ok((await q("SELECT 1 FROM avisos WHERE tipo = 'monotributo' AND titulo LIKE '%categoría H%'")).length);
    } finally {
      await ajustes.guardar({ monotributo_topes: antes });
    }
  });

  it('IPC: se avisa con al menos 10 días; al llegar la fecha sube planes y precios acordados', async () => {
    const corto = await comoSA(api().post('/api/superadmin/cobranzas/ipc')).send({ porcentaje: 7.5, aplica_desde: require('../services/cobranzas/util').sumarDias(require('../services/cobranzas/util').hoyAR(), 5) });
    assert.equal(corto.status, 400);
    const panel = require('../services/cobranzas/panel');
    const ajustes = require('../services/ajustes');
    const antes = await ajustes.planes();
    const r = await panel.programarIPC({ porcentaje: 10, aplicaDesde: '2027-06-01', por: 'test', hoy: '2027-05-10' });
    assert.ok(r.avisados >= 1);
    const [mora] = await q('SELECT precio_mensual FROM facturacion_clientes f JOIN tenants t ON t.id = f.tenant_id WHERE t.slug = ?', [`${E.PREFIJO}mora`]);
    try {
      assert.deepEqual(await panel.aplicarIPC({ hoy: '2027-05-31' }), [], 'todavía no');
      assert.deepEqual(await panel.aplicarIPC({ hoy: '2027-06-01' }), [r.id]);
      const despues = await ajustes.planes();
      const bot0 = antes.find((p) => p.plan === 'bot');
      assert.equal(despues.find((p) => p.plan === 'bot').precio_mensual, Math.round(bot0.precio_mensual * 1.1 * 100) / 100);
      const [mora2] = await q('SELECT precio_mensual FROM facturacion_clientes f JOIN tenants t ON t.id = f.tenant_id WHERE t.slug = ?', [`${E.PREFIJO}mora`]);
      assert.equal(Number(mora2.precio_mensual), Math.round(Number(mora.precio_mensual) * 110) / 100, 'el precio acordado también');
    } finally {
      for (const p of antes) await getControlPool().execute('UPDATE planes SET precio_mensual = ? WHERE plan = ?', [p.precio_mensual, p.plan]);
      ajustes.invalidar();
      await q("UPDATE ajustes_ipc SET estado = 'cancelado' WHERE creado_por = 'test'");
    }
  });

  it('export a Excel', async () => {
    const r = await comoSA(api().get('/api/superadmin/cobranzas/exportar?desde=2026-01-01&hasta=2027-12-31')).buffer(true).parse((res, cb) => { const b = []; res.on('data', (x) => b.push(x)); res.on('end', () => cb(null, Buffer.concat(b))); });
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /spreadsheetml/);
    assert.equal(r.body.subarray(0, 2).toString(), 'PK');
  });
});

// =====================================================================
describe('salida a producción: tipo de cuenta, simulacro, estado del sistema y credenciales de MP', () => {
  let C;
  let D;
  before(async () => {
    C = await E.crearTenant('real');
    D = await E.crearTenant('demo');
    for (const t of [C, D]) await provision.actualizarTenant(t.id, { plan: 'bot' });
    await comoSA(api().put(`/api/superadmin/tenants/${C.id}/facturacion`)).send({ razon_social: 'Cliente Real SRL', doc_tipo: 'DNI', doc_numero: '30111222', condicion_iva: 'consumidor_final', email_facturacion: 'pagos@real.test', fecha_alta: '2027-08-12' });
    await comoSA(api().put(`/api/superadmin/tenants/${D.id}/facturacion`)).send({ razon_social: 'Demo SA', doc_tipo: 'DNI', doc_numero: '30111333', condicion_iva: 'consumidor_final', email_facturacion: 'demo@demo.test', fecha_alta: '2027-08-12' });
    registry.invalidate();
    await espera();
  });

  it('tipo de cuenta: demo/interno/prueba nunca se facturan y no se puede forzar', async () => {
    const r = await comoSA(api().put(`/api/superadmin/tenants/${D.id}/facturacion`)).send({ tipo_cuenta: 'demo' });
    assert.equal(r.status, 200, txt(r));
    const [f] = await q('SELECT tipo_cuenta, no_facturar FROM facturacion_clientes WHERE tenant_id = ?', [D.id]);
    assert.equal(f.tipo_cuenta, 'demo');
    assert.equal(f.no_facturar, 1);
    const forzar = await comoSA(api().put(`/api/superadmin/tenants/${D.id}/facturacion`)).send({ no_facturar: false });
    assert.equal(forzar.status, 400, 'una demo no puede pasar a facturarse sin cambiar el tipo de cuenta');
    assert.equal((await comoSA(api().put(`/api/superadmin/tenants/${D.id}/facturacion`)).send({ tipo_cuenta: 'otra' })).status, 400);
    const lista = await comoSA(api().get('/api/superadmin/cobranzas/clientes'));
    if (lista.status === 200) {
      const d = (lista.body.clientes || []).find((x) => x.id === D.id);
      if (d) assert.equal(d.tipo_cuenta, 'demo');
    }
  });

  it('simulacro: muestra qué cobraría (a quién, cuánto, cuándo) sin crear nada; la demo queda afuera', async () => {
    const simulacro = require('../services/cobranzas/simulacro');
    const [{ n: antes }] = await q('SELECT COUNT(*) AS n FROM cobros WHERE tenant_id IN (?, ?)', [C.id, D.id]);
    const s = await simulacro.simular({ hoy: '2027-09-01', dias: 31 });
    assert.equal(s.simulacro, true);
    const mios = s.generaria.filter((g) => g.tenant_id === C.id);
    assert.equal(mios.length, 1, txt({ body: s.generaria }));
    assert.equal(mios[0].periodo, '2027-09');
    assert.equal(mios[0].fecha, '2027-09-12');
    assert.equal(mios[0].email, 'pagos@real.test');
    assert.ok(mios[0].total > 0);
    assert.ok(!s.generaria.some((g) => g.tenant_id === D.id), 'la demo no se cobra');
    assert.equal(s.excluidos.find((x) => x.tenant_id === D.id)?.motivo, 'cuenta demo');
    const [{ n: despues }] = await q('SELECT COUNT(*) AS n FROM cobros WHERE tenant_id IN (?, ?)', [C.id, D.id]);
    assert.equal(Number(despues), Number(antes), 'el simulacro no crea cobros');
    const r = await comoSA(api().get('/api/superadmin/cobranzas/simulacro?dias=7'));
    assert.equal(r.status, 200, txt(r));
    assert.equal(r.body.simulacro, true);
  });

  it('Estado del sistema: semáforo por área, sin secretos', async () => {
    const r = await comoSA(api().get('/api/superadmin/sistema'));
    assert.equal(r.status, 200, txt(r));
    for (const a of ['mercadopago', 'cobranzas', 'arca', 'whatsapp', 'mails', 'backups', 'errores']) {
      assert.ok(['verde', 'amarillo', 'rojo', 'gris'].includes(r.body[a]?.color), `${a}: ${txt({ body: r.body[a] })}`);
    }
    assert.ok(['verde', 'amarillo', 'rojo', 'gris'].includes(r.body.color));
    const todo = JSON.stringify(r.body);
    for (const secreto of [MP.token, MP.secreto, certs.key.slice(0, 40)]) assert.ok(!todo.includes(secreto), 'no muestra secretos');
    assert.equal((await api().get('/api/superadmin/sistema')).status, 401, 'solo superadmin');
  });

  it('link para entrar: el superadmin genera un link copiable de un solo uso (sin depender del mail)', async () => {
    const u = await comoSA(api().get(`/api/superadmin/tenants/${C.id}/usuarios`));
    assert.equal(u.status, 200, txt(u));
    const owner = u.body.usuarios.find((x) => x.email === 'owner@test.local');
    assert.ok(owner, txt(u));
    const r = await comoSA(api().post(`/api/superadmin/tenants/${C.id}/usuarios/${owner.id}/link`));
    assert.equal(r.status, 200, txt(r));
    assert.match(r.body.link, /restablecer/);
    assert.match(r.body.link, /token=/);
    assert.equal((await comoSA(api().post(`/api/superadmin/tenants/${C.id}/usuarios/999999/link`))).status, 404);
  });

  it('link de débito automático desde el panel (para pasarlo en la llamada del alta)', async () => {
    const r = await comoSA(api().post(`/api/superadmin/tenants/${C.id}/debito/link`));
    assert.equal(r.status, 200, txt(r));
    assert.match(r.body.link, /^https:\/\/mp\.test\/suscripcion\//);
    assert.ok(r.body.monto > 0);
    const [f] = await q('SELECT mp_preapproval_estado, mp_init_point FROM facturacion_clientes WHERE tenant_id = ?', [C.id]);
    assert.equal(f.mp_preapproval_estado, 'pending');
    assert.equal(f.mp_init_point, r.body.link);
  });

  it('suscripción cancelada de una cuenta no facturable (demo, baja): no se recrea ni se avisa', async () => {
    const id = mpId('PRE-DEMO');
    MP.subs.set(id, { id, status: 'cancelled', external_reference: `tenant:${D.id}`, auto_recurring: { transaction_amount: 99000 } });
    await q("UPDATE facturacion_clientes SET mp_preapproval_id = ?, mp_preapproval_estado = 'pending' WHERE tenant_id = ?", [id, D.id]);
    const subsAntes = MP.subs.size;
    const r = await notificar('subscription_preapproval', id);
    assert.equal(r.status, 200, txt(r));
    assert.equal(MP.subs.size, subsAntes, 'no crea otra suscripción en Mercado Pago');
    const [f] = await q('SELECT mp_preapproval_id, mp_preapproval_estado, medio_caido FROM facturacion_clientes WHERE tenant_id = ?', [D.id]);
    assert.equal(f.mp_preapproval_id, id);
    assert.equal(f.mp_preapproval_estado, 'cancelled');
    assert.equal(f.medio_caido, 0);
    assert.equal((await q("SELECT COUNT(*) AS n FROM avisos WHERE tenant_id = ? AND tipo = 'cobranza_debito_caido'", [D.id]))[0].n, 0);
  });

  it('credenciales de MP: detecta prueba/producción, avisa si no coincide con MP_SANDBOX y regenera links al cambiar', async () => {
    const mp = require('../services/cobranzas/mercadopago');
    const mpModo = require('../services/cobranzas/mpModo');
    const estadoSistema = require('../services/estadoSistema');
    const antes = { token: process.env.MP_ACCESS_TOKEN, sandbox: process.env.MP_SANDBOX };
    try {
      assert.equal((await mp.detectarModo()).modo, 'prueba', 'TEST- es de prueba');
      process.env.MP_ACCESS_TOKEN = 'APP_USR-de-prueba';
      assert.equal((await mp.detectarModo()).modo, 'prueba', 'cuenta de prueba de MP (test_user)');
      process.env.MP_ACCESS_TOKEN = 'APP_USR-real';
      assert.equal((await mp.detectarModo()).modo, 'produccion');
      process.env.MP_ACCESS_TOKEN = 'APP_USR-desconocido';
      assert.equal((await mp.detectarModo()).modo, null, 'si MP no responde no adivina');

      // Producción con MP_SANDBOX=1 -> Panel → Errores
      process.env.MP_ACCESS_TOKEN = antes.token;
      process.env.MP_SANDBOX = '0';
      const [{ v: v0 }] = await q("SELECT COALESCE(SUM(veces), 0) AS v FROM errores WHERE ruta = 'mercadopago/credenciales'");
      await estadoSistema.guardar('mp_links_modo', { modo: 'prueba' });
      const r = await mpModo.chequear();
      assert.equal(r.coincide, false);
      await espera();
      const [{ v: v1 }] = await q("SELECT COALESCE(SUM(veces), 0) AS v FROM errores WHERE ruta = 'mercadopago/credenciales'");
      assert.ok(Number(v1) > Number(v0), 'el desajuste queda en Panel → Errores');
      assert.equal((await estadoSistema.leer('mp_modo')).coincide, false);

      // Cambio de modo: los links creados con el otro modo se invalidan y se regeneran
      process.env.MP_SANDBOX = '1';
      await correr('2027-09-12');
      const [cobro] = await q("SELECT id FROM cobros WHERE tenant_id = ? AND periodo = '2027-09'", [C.id]);
      assert.ok(cobro, 'el cliente real tiene su abono');
      await q("UPDATE cobros SET mp_preference_id = 'PREF-viejo', mp_init_point = 'https://mp.test/checkout/PREF-viejo' WHERE id = ?", [cobro.id]);
      await estadoSistema.guardar('mp_links_modo', { modo: 'produccion' });
      const r2 = await mpModo.chequear();
      assert.equal(r2.coincide, true);
      assert.ok(r2.regenerados?.links >= 1, txt({ body: r2 }));
      const [c] = await q('SELECT mp_preference_id, mp_init_point FROM cobros WHERE id = ?', [cobro.id]);
      assert.notEqual(c.mp_preference_id, 'PREF-viejo');
      assert.match(c.mp_init_point, /^https:\/\/mp\.test\/checkout\/PREF-/);
      assert.equal((await estadoSistema.leer('mp_links_modo')).modo, 'prueba');
      assert.equal((await mpModo.chequear()).regenerados, undefined, 'sin cambio de modo no regenera');
    } finally {
      process.env.MP_ACCESS_TOKEN = antes.token;
      process.env.MP_SANDBOX = antes.sandbox;
    }
  });
});


// =====================================================================
describe('bot del número de Sando Call: ventas, clientes, pausa y avisos', () => {
  let CASA;
  let CLI;
  let DEMO;
  let cobroCli;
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
    await comoSA(api().put(`/api/superadmin/tenants/${CLI.id}/facturacion`)).send({ razon_social: 'Inmo Sur SA', doc_tipo: 'DNI', doc_numero: '30999111', condicion_iva: 'consumidor_final', email_facturacion: 'pagos@inmosur.test', telefono_whatsapp: TEL_CLI, fecha_alta: '2026-11-03' });
    await comoSA(api().put(`/api/superadmin/tenants/${DEMO.id}/facturacion`)).send({ razon_social: 'Demo SA', telefono_whatsapp: TEL_DEMO, tipo_cuenta: 'demo' });
    const r = await comoSA(api().post(`/api/superadmin/tenants/${CLI.id}/setup`)).send({ monto: 200000, modalidad: '50' });
    assert.equal(r.status, 200, txt(r));
    [cobroCli] = await q("SELECT id, total FROM cobros WHERE tenant_id = ? AND estado = 'pendiente' ORDER BY id LIMIT 1", [CLI.id]);
    registry.invalidate();
    await espera();
  });
  after(async () => { await q("DELETE FROM ajustes WHERE clave = 'estado_casa_avisos'"); });

  it('bot-config: solo el número de Sando Call trae el modo casa (entrenamiento de la página, demos por rubro y horario)', async () => {
    const r = await api().get(`/api/t/${CASA.slug}/webhooks/bot-config`).set('x-api-key', CASA.keys['whatsapp-bot']);
    assert.equal(r.status, 200, txt(r));
    assert.match(r.body.casa.entrenamiento.precios, /desde \$290\.000/);
    // Abono del CRM por usuario, tal cual Superadmin → Planes: el bot dice ese precio y no otro
    assert.deepEqual(r.body.casa.crm_plan, { nombre: 'CRM', precio_usuario: 30000, precio_usuario_volumen: 25000, usuarios_volumen_desde: 10 });
    assert.match(r.body.casa.entrenamiento.precios, /\$30\.000 por usuario activo por mes\. Desde 10 usuarios activos, \$25\.000 por usuario por mes/);
    assert.equal(r.body.casa.marca.nombre, 'Sando Call');
    assert.equal(r.body.casa.marca.sitio_url, 'https://sando-call.vercel.app', 'SITIO_URL (por defecto, el sitio actual)');
    assert.ok(r.body.casa.demos.some((d) => d.key === 'inmobiliaria' && /Inmobiliaria del Centro/.test(d.prompt)));
    // Atiendex: el bot de la casa lo conoce, tiene su demo y no inventa precios si no están cargados
    assert.match(r.body.casa.entrenamiento.atiendex, /recepcionista 24\/7/);
    assert.match(r.body.casa.entrenamiento.atiendex, /todavía no están publicados/);
    assert.deepEqual(r.body.casa.atiendex_planes, [], 'sin precio no hay planes para el bot');
    assert.ok(r.body.casa.demos.some((d) => d.key === 'turnos' && /2 o 3 horarios/.test(d.prompt)));
    // Se carga por el panel (así el server invalida su caché de planes)
    const plan = (b) => api().put('/api/superadmin/ia/planes/atx_solo').set('Authorization', `Bearer ${sa}`).send(b);
    assert.equal((await plan({ precio_mensual: 45000, prueba_dias: 14 })).status, 200);
    try {
      const r2 = await api().get(`/api/t/${CASA.slug}/webhooks/bot-config`).set('x-api-key', CASA.keys['whatsapp-bot']);
      assert.match(r2.body.casa.entrenamiento.atiendex, /Atiendex Solo \(1 profesional\): \$45\.000 por mes\./);
      assert.doesNotMatch(r2.body.casa.entrenamiento.atiendex, /\bIVA\b/, 'precios finales: Sando Call factura como monotributo');
      assert.match(r2.body.casa.entrenamiento.atiendex, /Sin costo de setup y con 14 días gratis/);
      // Y en datos, para que el bot arme la respuesta de precio si la IA no la da
      assert.deepEqual(r2.body.casa.atiendex_planes.find((p) => p.nombre === 'Atiendex Solo'), { nombre: 'Atiendex Solo', precio_mensual: 45000, profesionales_incluidos: 1, precio_profesional_extra: 0, prueba_dias: 14 });
    } finally {
      await plan({ precio_mensual: 0, prueba_dias: 14 });
    }
    assert.deepEqual(r.body.horario.dias, [1, 2, 3, 4, 5], 'horario comercial de lunes a viernes por default');
    const otro = await api().get(`/api/t/${CLI.slug}/webhooks/bot-config`).set('x-api-key', CLI.keys['whatsapp-bot']);
    assert.equal(otro.body.casa, undefined, 'los bots de los clientes no cambian');
    const uso = await api().get(`/api/t/${CASA.slug}/webhooks/uso-ia?telefono=${TEL_PAG}`).set('x-api-key', CASA.keys['whatsapp-bot']);
    assert.equal(uso.body.permitido, true);
    assert.equal(uso.body.conversacion, undefined, 'el número propio no cuenta conversaciones');
  });

  it('quién escribe: el WhatsApp de un cliente ve SU cuenta; el de una demo o desconocido es prospecto', async () => {
    const c = await entra(TEL_CLI, '¿Cuánto debo?');
    assert.equal(c.status, 200, txt(c));
    assert.equal(c.body.contacto.modo, 'cliente');
    assert.equal(c.body.contacto.cuentas.length, 1);
    assert.equal(c.body.contacto.cuentas[0].tenant_id, CLI.id);
    assert.ok(c.body.contacto.cuentas[0].deuda > 0);
    assert.match(c.body.contacto.texto, /Debe \$/);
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

  it('cliente: link de pago, "ya pagué" verifica en Mercado Pago, débito y nunca datos de otra cuenta', async () => {
    const lp = await turno(TEL_CLI, { accion: 'link_pago' });
    assert.equal(lp.status, 200, txt(lp));
    assert.match(lp.body.mensajes.join('\n'), /Pagalo acá: https:\/\/mp\.test\/checkout\//);
    const sinPago = await turno(TEL_CLI, { accion: 'ya_pague' });
    assert.match(sinPago.body.mensajes[0], /todavía no nos figura el pago/);
    assert.equal((await avisosBot('pago')).length, 1, 'me avisa que dice que pagó');
    MP.pagos.set(mpId('CASA1'), { id: mpId('CASA1'), status: 'approved', transaction_amount: Number(cobroCli.total), external_reference: `cobro:${cobroCli.id}`, date_approved: new Date().toISOString(), payment_type_id: 'credit_card' });
    const pago = await turno(TEL_CLI, { accion: 'ya_pague' });
    assert.match(pago.body.mensajes.join('\n'), /Recibimos tu pago/);
    const [c] = await q('SELECT estado FROM cobros WHERE id = ?', [cobroCli.id]);
    assert.equal(c.estado, 'pagado');
    const deb = await turno(TEL_CLI, { accion: 'link_debito' });
    assert.match(deb.body.mensajes[0], /mp\.test\/suscripcion\//);
    // Un prospecto que pide "link de pago" no recibe nada de ninguna cuenta
    const intruso = await turno(TEL_PAG, { accion: 'link_pago' });
    assert.deepEqual(intruso.body.mensajes, []);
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

  it('leads de prueba: quedan marcados y nadie hace nada sobre ellos (Agente IA, bot, avisos, cobranzas); se borran al terminar', async () => {
    const tools = require('../agent/tools');
    const runner = require('../agent/runner');
    const scanner = require('../agent/scanner');
    const asignacion = require('../services/asignacion');
    const notificar = require('../services/cobranzas/notificar');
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

    // Cobranzas: nunca un WhatsApp a un teléfono de prueba
    const envAntes = { w: process.env.COBRANZAS_WHATSAPP, u: process.env.PYMEATENTA_BOT_URL };
    process.env.COBRANZAS_WHATSAPP = '1';
    process.env.PYMEATENTA_BOT_URL = 'http://127.0.0.1:9';
    try {
      assert.deepEqual(await notificar.whatsapp(TEL_P, 'Tu cobro vence mañana'), { ok: false, motivo: 'prueba' });
    } finally {
      for (const [k, v] of [['COBRANZAS_WHATSAPP', envAntes.w], ['PYMEATENTA_BOT_URL', envAntes.u]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }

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

  it('avisos fuera de horario quedan en cola; los avisos de cobro quedan en el chat y el bot sabe de qué cobro le hablan', async () => {
    await comoSA(api().put('/api/superadmin/bot/config')).send({ horario: { dias: [0, 1, 2, 3, 4, 5, 6], desde: '00:00', hasta: '00:01' } });
    registry.invalidate();
    await espera();
    const casaAvisos = require('../services/casa/avisos');
    const antes = (await casaAvisos.leerCola()).length;
    const r = await casaAvisos.avisar({ tipo: 'reclamo', telefono: TEL_CLI, nombre: 'Ana', cuenta: 'Inmo Sur', detalle: 'Cobro duplicado' });
    assert.equal(r.panel, true);
    assert.equal(r.whatsapp, 'en_cola');
    assert.ok(r.abre, 'dice cuándo se manda');
    const cola = await casaAvisos.leerCola();
    assert.equal(cola.length, antes + 1);
    assert.match(cola.at(-1).texto, /Reclamo[\s\S]*Cobro duplicado/);
    assert.deepEqual(await casaAvisos.enviarCola(), { enviados: 0, pendientes: cola.length }, 'cerrado: no manda nada');
    const notificar = require('../services/cobranzas/notificar');
    await notificar.guardarEnElChat(CASA.slug, TEL_CLI, 'Abono de enero: $120.000. Vence el 10/01.', `COB${Date.now()}`);
    const c = await entra(TEL_CLI, '¿Y esto?');
    assert.match(c.body.contacto.ultimo_aviso_cobro.texto, /Abono de enero/);
    assert.ok(c.body.historial.some((m) => m.rol === 'aviso'), 'en el historial de la IA figura como aviso de cobro');
    assert.equal(c.body.pausado, false, 'el aviso de cobro no pausa el bot');
  });
});

// =====================================================================
describe('CRM: abono por usuario activo ($30.000; $25.000 por usuario desde 10 usuarios), editable en superadmin', () => {
  let U;
  before(async () => {
    U = await E.crearTenant('xusr');
    await provision.actualizarTenant(U.id, { plan: 'crm' });
    registry.invalidate();
    await espera();
    const r = await comoSA(api().put(`/api/superadmin/tenants/${U.id}/facturacion`)).send({
      razon_social: 'Usuarios SRL', doc_tipo: 'CUIT', doc_numero: '30-71234567-1', condicion_iva: 'responsable_inscripto',
      email_facturacion: 'pagos@usuarios.test', domicilio: 'Av. Siempre Viva 742', fecha_alta: '2027-03-05',
    });
    assert.equal(r.status, 200, txt(r));
  });

  it('el plan CRM es por usuario y se edita desde superadmin (con validación)', async () => {
    const pl = await comoSA(api().get('/api/superadmin/ia'));
    const crm = pl.body.planes.find((p) => p.plan === 'crm');
    assert.equal(crm.por_usuario, true);
    assert.equal(crm.precio_mensual, 30000, 'precio por usuario activo');
    assert.equal(crm.precio_usuario_volumen, 25000);
    assert.equal(crm.usuarios_volumen_desde, 10);
    const mal = await comoSA(api().put('/api/superadmin/ia/planes/crm')).send({ precio_usuario_volumen: 20000, usuarios_volumen_desde: null });
    assert.equal(mal.status, 400, 'precio por volumen sin desde cuántos usuarios');
    const ok = await comoSA(api().put('/api/superadmin/ia/planes/crm')).send({ precio_mensual: 31000 });
    assert.equal(ok.status, 200, txt(ok));
    assert.equal(ok.body.plan.precio_mensual, 31000);
    const aud = await q("SELECT COUNT(*) AS n FROM audit_log WHERE accion = 'ia_plan'");
    assert.ok(aud[0].n >= 1, 'el cambio queda en Auditoría');
    assert.equal((await comoSA(api().put('/api/superadmin/ia/planes/crm')).send({ precio_mensual: 30000 })).status, 200);
  });

  it('el cobro mensual es usuarios activos × precio, con el detalle en el cobro, en Mi cuenta y en la factura', async () => {
    const tok = await loginDe(U);
    const mia = await como(U, tok)(api().get('/api/facturacion'));
    assert.equal(mia.status, 200, txt(mia));
    assert.equal(mia.body.plan.por_usuario, true);
    assert.equal(mia.body.plan.precio_mensual, 30000);
    assert.equal(mia.body.proximo_cobro.total, 120000, 'Mi cuenta: próximo cobro con 4 usuarios activos');
    const r = await correr('2027-03-05');
    assert.equal(r.status, 200, txt(r));
    const [c] = await q("SELECT * FROM cobros WHERE tenant_id = ? AND tipo = 'abono'", [U.id]);
    const items = typeof c.items === 'string' ? JSON.parse(c.items) : c.items;
    assert.equal(items.length, 1);
    assert.equal(items[0].cantidad, 4, 'dueño, supervisor y 2 vendedores activos');
    assert.equal(items[0].unitario, 30000);
    assert.equal(items[0].importe, 120000);
    assert.match(items[0].concepto, /^Abono CRM 2027-03: 4 usuarios activos × \$ 30\.000/);
    assert.equal(Number(c.total), 120000);
    // Un usuario dado de baja no se cobra
    await E.enBase(U, "UPDATE users SET active = 0 WHERE email = 'vend2@test.local'");
    const prox = (await como(U, tok)(api().get('/api/facturacion'))).body.proximo_cobro;
    assert.equal(prox.total, 90000, '3 activos × $30.000');
  });

  it('desde 10 usuarios activos, todos pasan a $25.000', async () => {
    for (let i = 0; i < 7; i++) {
      await E.enBase(U, "INSERT INTO users (name, email, password, role, active) VALUES (?, ?, 'x', 'vendedor', 1)", [`Extra ${i}`, `extra${i}@test.local`]);
    }
    const r = await correr('2027-04-05');
    assert.equal(r.status, 200, txt(r));
    const [c] = await q("SELECT * FROM cobros WHERE tenant_id = ? AND tipo = 'abono' AND periodo = '2027-04'", [U.id]);
    const items = typeof c.items === 'string' ? JSON.parse(c.items) : c.items;
    assert.equal(items[0].cantidad, 10);
    assert.equal(items[0].unitario, 25000);
    assert.equal(Number(c.total), 250000);
    assert.match(items[0].concepto, /10 usuarios activos × \$ 25\.000 \(precio desde 10 usuarios\)/);
  });

  it('un precio acordado con el cliente pisa el precio por usuario (y sigue multiplicando por usuarios activos)', async () => {
    const p = await comoSA(api().put(`/api/superadmin/tenants/${U.id}/precios`)).send({ abono: 20000, motivo: 'Acuerdo' });
    assert.equal(p.status, 200, txt(p));
    const tok = await loginDe(U);
    const prox = (await como(U, tok)(api().get('/api/facturacion'))).body.proximo_cobro;
    assert.equal(prox.items[0].cantidad, 10);
    assert.equal(prox.items[0].unitario, 20000);
    assert.equal(prox.total, 200000);
  });
});
