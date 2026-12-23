/**
 * Scoring de ventas (routes/scoring.js), por permisos del rol y no por su nombre:
 *   - con el módulo apagado: 403; prendido: aparecen las etapas protegidas del lead
 *   - circuito completo: carga (con PDF) -> autoriza -> toma -> observa -> corrige -> pendiente_pago -> seña -> finalizada -> cargada
 *   - rechazo de supervisor y de scoring: el lead queda en una etapa protegida que no se elige a mano
 *     y solo quien tiene scoring.reasignar lo reactiva
 *   - visibilidad: el vendedor ve lo suyo, el operador de scoring lo que tomó + lo disponible, pagos solo lo de pagos
 *   - sin permiso por la API -> 403; otro CRM no ve nada (aislamiento)
 *   - renombrar los roles no cambia nada
 *   - el agente IA no toca leads en estados protegidos
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

let srv;
let E;
const api = () => request(srv.base);

describe('scoring de ventas', () => {
  let A; let B; let C;
  const tok = {};
  const auth = (t) => ({ Authorization: `Bearer ${t}` });
  const como = (t, quien) => (m, ruta) => api()[m](ruta).set('X-Tenant', t.slug).set(auth(tok[`${t.slug}:${quien}`]));
  const login = async (t, email, password = E.PASSWORD) => {
    const r = await api().post('/api/auth/login').set('X-Tenant', t.slug).send({ email, password });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.token;
  };
  let ow; let sup; let v1; let v2; let sc; let pg; let owB; let owC;
  let leadVenta; let leadRechazo;

  before(async () => {
    E = require('../testing/entorno');
    await E.preparar();
    A = await E.crearTenant('sca', { modulos: { scoring: true } });
    B = await E.crearTenant('scb', { modulos: { scoring: true } });
    C = await E.crearTenant('scc'); // scoring apagado
    const bcrypt = require('bcrypt');
    const hash = await bcrypt.hash(E.PASSWORD, 8);
    await E.enBase(A, "INSERT INTO users (name, email, password, role, role_id, reportsTo) VALUES ('Operador Scoring', 'scoring@test.local', ?, 'vendedor', 6, ?)", [hash, A.ids.owner]);
    await E.enBase(A, "INSERT INTO users (name, email, password, role, role_id, reportsTo) VALUES ('Pagos', 'pagos@test.local', ?, 'vendedor', 7, ?)", [hash, A.ids.owner]);
    const ins = async (nombre, asignado) => {
      await E.enBase(A, "INSERT INTO leads (nombre, telefono, modelo, estado, fuente, assigned_to) VALUES (?, '1144440000', 'Cronos', 'contactado', 'community', ?)", [nombre, asignado]);
      const [r] = await E.enBase(A, 'SELECT MAX(id) AS id FROM leads');
      return r.id;
    };
    leadVenta = await ins('Cliente Venta', A.ids.v1);
    leadRechazo = await ins('Cliente Rechazo', A.ids.v1);
    const { levantarServer } = require('../scripts/lib/test-server');
    srv = await levantarServer({ TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '500', AGENT_DISABLED: '1', RESEND_API_KEY: '' });
    tok[`${A.slug}:ow`] = await login(A, 'owner@test.local');
    tok[`${A.slug}:sup`] = await login(A, 'super@test.local');
    tok[`${A.slug}:v1`] = await login(A, 'vend1@test.local');
    tok[`${A.slug}:v2`] = await login(A, 'vend2@test.local');
    tok[`${A.slug}:sc`] = await login(A, 'scoring@test.local');
    tok[`${A.slug}:pg`] = await login(A, 'pagos@test.local');
    tok[`${B.slug}:ow`] = await login(B, 'owner@test.local');
    tok[`${C.slug}:ow`] = await login(C, 'owner@test.local');
    ow = como(A, 'ow'); sup = como(A, 'sup'); v1 = como(A, 'v1'); v2 = como(A, 'v2'); sc = como(A, 'sc'); pg = como(A, 'pg');
    owB = como(B, 'ow'); owC = como(C, 'ow');
  });

  after(async () => {
    if (srv) await srv.stop();
    if (E) await E.limpiar();
  });

  it('con el módulo apagado no hay scoring; prendido aparecen las etapas protegidas', async () => {
    assert.equal((await owC('get', '/api/scoring')).status, 403);
    const cfgC = await owC('get', '/api/configuracion');
    const etapasC = (cfgC.body.crm || cfgC.body).etapas || [];
    assert.ok(!etapasC.some((e) => e.key === 'rechazado_scoring'));
    const cfgA = await ow('get', '/api/configuracion');
    const etapasA = (cfgA.body.crm || cfgA.body).etapas || [];
    assert.ok(etapasA.some((e) => e.key === 'rechazado_scoring' && e.protegida));
    assert.ok(etapasA.some((e) => e.key === 'rechazado_supervisor' && e.protegida));
  });

  let ventaId;
  it('el vendedor carga la venta con PDF; un vendedor ajeno no puede', async () => {
    const pdf = Buffer.from('%PDF-1.4\n% prueba\n');
    const r2 = await v2('post', '/api/scoring').field('lead_id', String(leadVenta)).field('fecha_venta', '2026-12-20')
      .attach('pdf', pdf, { filename: 'venta.pdf', contentType: 'application/pdf' });
    assert.equal(r2.status, 403, 'vend2 no carga ventas de leads de vend1');
    const r = await v1('post', '/api/scoring').field('lead_id', String(leadVenta)).field('fecha_venta', '2026-12-20')
      .field('tipo_venta', 'plan').field('notas_vendedor', 'Plan 84 cuotas')
      .attach('pdf', pdf, { filename: 'venta.pdf', contentType: 'application/pdf' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    ventaId = r.body.ventaId;
    const dup = await v1('post', '/api/scoring').send({ lead_id: leadVenta, fecha_venta: '2026-12-20' });
    assert.equal(dup.status, 400, 'no se duplican ventas del mismo lead');
    const d = await v1('get', `/api/scoring/${ventaId}`);
    assert.equal(d.status, 200);
    assert.equal(d.body.venta.estado, 'pendiente_supervisor');
    assert.equal(d.body.venta.supervisor_id, A.ids.sup);
    assert.match(d.body.venta.pdf_url, /^\/api\/scoring\/archivo\/[a-f0-9]{32}$/);
    const f = await v1('get', d.body.venta.pdf_url);
    assert.equal(f.status, 200);
    assert.equal(f.headers['content-type'], 'application/pdf');
    assert.equal((await v2('get', d.body.venta.pdf_url)).status, 403, 'otro vendedor no abre el PDF');
    assert.equal((await v2('get', `/api/scoring/${ventaId}`)).status, 404, 'otro vendedor no ve la venta');
    // El supervisor recibe la alerta
    const al = await sup('get', '/api/scoring/alertas/mis-alertas');
    assert.ok(al.body.alertas.some((a) => a.venta_id === ventaId && a.tipo === 'nueva_venta'));
  });

  it('un PDF grande por una conexión lenta (llega en partes) se carga y se vuelve a subir', async () => {
    const { insertId: lead } = await E.enBase(A, "INSERT INTO leads (nombre, telefono, modelo, estado, fuente, assigned_to) VALUES ('Conexión lenta', '1144440099', 'Cronos', 'contactado', 'community', ?)", [A.ids.v1]);
    const archivo = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3 * 1024 * 1024, 0x20)]);
    const lento = (ruta, campos) => new Promise((resolve, reject) => {
      const b = 'limite-de-prueba';
      const cuerpo = Buffer.concat([
        ...Object.entries(campos).map(([k, v]) => Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)),
        Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="pdf"; filename="v.pdf"\r\nContent-Type: application/pdf\r\n\r\n`), archivo, Buffer.from(`\r\n--${b}--\r\n`)]);
      const req = require('node:http').request(srv.base + ruta, { method: 'POST', headers: {
        'X-Tenant': A.slug, ...auth(tok[`${A.slug}:v1`]), 'Content-Type': `multipart/form-data; boundary=${b}`, 'Content-Length': cuerpo.length } }, (res) => {
        let d = ''; res.on('data', (x) => { d += x; }); res.on('end', () => resolve({ status: res.statusCode, texto: d }));
      });
      req.on('error', reject);
      const paso = Math.ceil(cuerpo.length / 6);
      (async () => {
        for (let i = 0; i < cuerpo.length; i += paso) { req.write(cuerpo.subarray(i, i + paso)); await new Promise((r) => setTimeout(r, 80)); }
        req.end();
      })();
    });
    const r = await lento('/api/scoring', { lead_id: lead, fecha_venta: '2026-12-10', tipo_venta: 'plan' });
    assert.equal(r.status, 201, r.texto);
    const { ventaId } = JSON.parse(r.texto);
    const re = await lento(`/api/scoring/${ventaId}/resubir-pdf`, {});
    assert.equal(re.status, 200, re.texto);
    const arch = await E.enBase(A, 'SELECT tamano, LENGTH(datos) AS n FROM scoring_archivos WHERE venta_id = ?', [ventaId]);
    assert.deepEqual(arch.map((x) => [Number(x.tamano), Number(x.n)]), [[archivo.length, archivo.length], [archivo.length, archivo.length]]);
    assert.equal((await ow('delete', `/api/scoring/${ventaId}`)).status, 200);
    await E.enBase(A, 'DELETE FROM leads WHERE id = ?', [lead]);
  });

  it('autorizar pide scoring.aprobar y ser de su equipo; el vendedor no puede', async () => {
    assert.equal((await v1('post', `/api/scoring/${ventaId}/autorizar`).send({ pv: '1', medio_pago: 'efectivo' })).status, 403);
    assert.equal((await sup('post', `/api/scoring/${ventaId}/autorizar`).send({ pv: '' })).status, 400);
    const r = await sup('post', `/api/scoring/${ventaId}/autorizar`).send({ pv: 'PV-123', medio_pago: 'transferencia' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await sup('post', `/api/scoring/${ventaId}/autorizar`).send({ pv: 'x', medio_pago: 'x' })).status, 400, 'no se autoriza dos veces');
  });

  it('el operador de scoring ve las disponibles, la toma (una sola vez) y la observa', async () => {
    const l = await sc('get', '/api/scoring');
    assert.ok(l.body.ventas.some((v) => v.id === ventaId));
    assert.equal((await v1('post', `/api/scoring/${ventaId}/tomar`)).status, 403);
    assert.equal((await sc('post', `/api/scoring/${ventaId}/tomar`)).status, 200);
    assert.equal((await ow('post', `/api/scoring/${ventaId}/tomar`)).status, 400, 'ya la tomó otro');
    assert.equal((await sc('put', `/api/scoring/${ventaId}/estado`).send({ nuevo_estado: 'observada' })).status, 400, 'observar pide nota');
    const o = await sc('put', `/api/scoring/${ventaId}/estado`).send({ nuevo_estado: 'observada', notas: 'Falta DNI del titular' });
    assert.equal(o.status, 200, JSON.stringify(o.body));
    const msjs = await v1('get', `/api/scoring/${ventaId}/mensajes`);
    assert.ok(msjs.body.mensajes.some((m) => m.tipo === 'observacion' && m.destinatario_id === A.ids.v1));
    // El vendedor responde "resuelto" -> vuelve a en_proceso
    const resp = await v1('post', `/api/scoring/${ventaId}/mensaje`).send({ mensaje: 'Subí el DNI', tipo: 'resuelto' });
    assert.equal(resp.status, 200);
    assert.equal((await sc('get', `/api/scoring/${ventaId}`)).body.venta.estado, 'en_proceso');
    // Transición inválida para el operador
    assert.equal((await sc('put', `/api/scoring/${ventaId}/estado`).send({ nuevo_estado: 'finalizada' })).status, 400);
    assert.equal((await sc('put', `/api/scoring/${ventaId}/estado`).send({ nuevo_estado: 'pendiente_pago' })).status, 200);
  });

  it('pagos: solo con scoring_pagos.editar; montos y estados finales', async () => {
    assert.equal((await sc('put', `/api/scoring/${ventaId}/estado`).send({ nuevo_estado: 'seña' })).status, 403);
    const lp = await pg('get', '/api/scoring');
    assert.equal(lp.status, 200);
    assert.ok(lp.body.ventas.every((v) => ['pendiente_pago', 'seña', 'finalizada', 'cargada_concesionario'].includes(v.estado)));
    assert.equal((await pg('put', `/api/scoring/${ventaId}/montos`).send({ monto_total: 'abc' })).status, 400);
    assert.equal((await pg('put', `/api/scoring/${ventaId}/montos`).send({ monto_total: 25000000, monto_seña: 500000, notas_cobranza: 'Transferencia recibida' })).status, 200);
    assert.equal((await v1('put', `/api/scoring/${ventaId}/montos`).send({ monto_total: 1 })).status, 403);
    for (const e of ['seña', 'finalizada', 'cargada_concesionario']) {
      const r = await pg('put', `/api/scoring/${ventaId}/estado`).send({ nuevo_estado: e });
      assert.equal(r.status, 200, `${e}: ${JSON.stringify(r.body)}`);
    }
    const d = await ow('get', `/api/scoring/${ventaId}`);
    assert.equal(d.body.venta.estado, 'cargada_concesionario');
    assert.equal(Number(d.body.venta.monto_total), 25000000);
    assert.ok(d.body.notas.length >= 8, 'queda todo el historial');
    const st = await ow('get', '/api/scoring/stats/dashboard');
    assert.equal(st.status, 200);
    assert.ok(st.body.estadisticas.por_estado.some((x) => x.estado === 'cargada_concesionario'));
  });

  let ventaRech;
  it('rechazo del supervisor: el lead pasa a una etapa protegida que nadie elige a mano', async () => {
    const r = await v1('post', '/api/scoring').send({ lead_id: leadRechazo, fecha_venta: '2026-12-21' });
    assert.equal(r.status, 201);
    ventaRech = r.body.ventaId;
    assert.equal((await sup('post', `/api/scoring/${ventaRech}/rechazar-supervisor`).send({})).status, 400, 'pide motivo');
    assert.equal((await sup('post', `/api/scoring/${ventaRech}/rechazar-supervisor`).send({ motivo: 'Sin ingresos demostrables' })).status, 200);
    const [l] = await E.enBase(A, 'SELECT estado FROM leads WHERE id = ?', [leadRechazo]);
    assert.equal(l.estado, 'rechazado_supervisor');
    // El vendedor y el supervisor no lo pueden sacar de ahí ni mandar otro lead a esa etapa
    assert.equal((await v1('put', `/api/leads/${leadRechazo}`).send({ estado: 'contactado' })).status, 403);
    assert.equal((await sup('put', `/api/leads/${leadRechazo}`).send({ estado: 'contactado' })).status, 403);
    assert.equal((await ow('put', `/api/leads/${A.ids.lead}`).send({ estado: 'rechazado_scoring' })).status, 400);
    // Con el lead rechazado no se carga otra venta
    assert.equal((await v1('post', '/api/scoring').send({ lead_id: leadRechazo, fecha_venta: '2026-12-21' })).status, 400);
    // El vendedor corrige el PDF -> vuelve a pendiente_supervisor
    const re = await v1('post', `/api/scoring/${ventaRech}/resubir-pdf`).attach('pdf', Buffer.from('%PDF-1.4'), { filename: 'b.pdf', contentType: 'application/pdf' });
    assert.equal(re.status, 200, JSON.stringify(re.body));
    assert.equal(re.body.nuevoEstado, 'pendiente_supervisor');
    // Un archivo que no es PDF ni imagen se rechaza
    const mal = await v1('post', `/api/scoring/${ventaRech}/resubir-pdf`).attach('pdf', Buffer.from('MZ'), { filename: 'x.exe', contentType: 'application/x-msdownload' });
    assert.equal(mal.status, 400);
    // Quien tiene scoring.reasignar (el dueño) reactiva el lead
    assert.equal((await ow('put', `/api/leads/${leadRechazo}`).send({ estado: 'contactado' })).status, 200);
  });

  it('rechazo de scoring y borrado (scoring.eliminar)', async () => {
    assert.equal((await sup('post', `/api/scoring/${ventaRech}/autorizar`).send({ pv: 'PV-9', medio_pago: 'efectivo' })).status, 200);
    assert.equal((await sc('post', `/api/scoring/${ventaRech}/tomar`)).status, 200);
    assert.equal((await sc('put', `/api/scoring/${ventaRech}/estado`).send({ nuevo_estado: 'rechazada' })).status, 400, 'pide motivo');
    assert.equal((await sc('put', `/api/scoring/${ventaRech}/estado`).send({ nuevo_estado: 'rechazada', motivo_rechazo: 'Veraz negativo' })).status, 200);
    const [l] = await E.enBase(A, 'SELECT estado FROM leads WHERE id = ?', [leadRechazo]);
    assert.equal(l.estado, 'rechazado_scoring');
    assert.equal((await sc('delete', `/api/scoring/${ventaRech}`)).status, 403);
    assert.equal((await ow('delete', `/api/scoring/${ventaRech}`)).status, 200);
    const [c] = await E.enBase(A, 'SELECT COUNT(*) AS n FROM scoring_notas WHERE venta_id = ?', [ventaRech]);
    assert.equal(Number(c.n), 0);
  });

  it('visibilidad: el vendedor ve solo lo suyo; otro CRM no ve nada', async () => {
    const l2 = await v2('get', '/api/scoring');
    assert.equal(l2.status, 200);
    assert.equal(l2.body.ventas.length, 0);
    const lB = await owB('get', '/api/scoring');
    assert.equal(lB.status, 200);
    assert.equal(lB.body.ventas.length, 0, 'el CRM B no ve ventas del A');
    assert.equal((await owB('get', `/api/scoring/${ventaId}`)).status, 404);
    // Token de A contra B -> 401
    const cruzado = await api().get('/api/scoring').set('X-Tenant', B.slug).set(auth(tok[`${A.slug}:ow`]));
    assert.equal(cruzado.status, 401);
  });

  it('un rol sin scoring no entra por la API; renombrar roles no cambia nada', async () => {
    const r = await ow('put', '/api/roles/5').send({ permisos: { leads: ['ver', 'crear', 'editar'], seguimiento: ['ver'] } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await v1('get', '/api/scoring')).status, 403);
    assert.equal((await v1('post', '/api/scoring').send({ lead_id: leadVenta, fecha_venta: '2026-12-20' })).status, 403);
    await ow('put', '/api/roles/5').send({ permisos: { leads: ['ver', 'crear', 'editar'], seguimiento: ['ver', 'crear', 'editar', 'eliminar'], scoring: ['ver', 'crear'] } });
    for (const [id, nombre] of Object.entries({ 4: 'Líder de Equipo', 5: 'Asesor', 6: 'Créditos', 7: 'Cobranzas' })) {
      assert.equal((await ow('put', `/api/roles/${id}`).send({ nombre })).status, 200);
    }
    assert.equal((await v1('get', '/api/scoring')).status, 200);
    assert.ok((await sc('get', '/api/scoring')).body.ventas.length >= 1);
    assert.equal((await pg('get', '/api/scoring')).status, 200);
    const p = await sup('get', '/api/scoring/permisos');
    assert.equal(p.body.puede.autorizar, true);
    assert.equal(p.body.puede.jefe, false);
  });

  it('el agente IA no toca leads en estados protegidos', async () => {
    const { runWithTenant } = require('../tenancy/context');
    const registry = require('../tenancy/registry');
    registry.invalidate();
    const t = await registry.getBySlug(A.slug);
    await E.enBase(A, "UPDATE leads SET estado = 'rechazado_scoring' WHERE id = ?", [leadRechazo]);
    await E.enBase(A, "INSERT INTO agent_config (k, v) VALUES ('estados_protegidos', 'vendido') ON DUPLICATE KEY UPDATE v = 'vendido'");
    await runWithTenant(t, async () => {
      const tools = require('../agent/tools');
      const config = require('../agent/config');
      const cfg = await config.get();
      assert.deepEqual(config.protegidos(cfg).sort(), ['rechazado_scoring', 'rechazado_supervisor', 'vendido']);
      // El agente no puede mover leads a las etapas protegidas del scoring
      assert.ok(!tools.ESTADOS.includes('rechazado_scoring'));
      assert.ok(tools.ESTADOS.includes('contactado'));
    });
  });

  it('vendido: guarda la fecha y quién vendió, y ni el agente ni el bot lo tocan', async () => {
    const { insertId: id } = await E.enBase(A, "INSERT INTO leads (nombre, telefono, estado, assigned_to) VALUES ('Compró', '1133334444', 'negociacion', ?)", [A.ids.v1]);
    const ver = async () => (await E.enBase(A, 'SELECT l.*, u.name AS de FROM leads l LEFT JOIN users u ON u.id = l.assigned_to WHERE l.id = ?', [id]))[0];
    assert.equal((await ow('put', `/api/leads/${id}`).send({ estado: 'vendido' })).status, 200);
    let l = await ver();
    assert.equal(l.vendido_por, l.de); assert.ok(l.vendido_at);
    // Pasarlo a otra persona no cambia quién vendió
    const quien = l.vendido_por;
    assert.equal((await ow('put', `/api/leads/${id}`).send({ vendedor: A.ids.v2 })).status, 200);
    l = await ver(); assert.equal(Number(l.assigned_to), A.ids.v2); assert.equal(l.vendido_por, quien);
    const { runWithTenant } = require('../tenancy/context');
    const t = await require('../tenancy/registry').getBySlug(A.slug);
    await E.enBase(A, 'UPDATE users SET active = 0 WHERE id = ?', [A.ids.v2]);
    await runWithTenant(t, async () => {
      const { esVendido } = require('../services/vendido');
      assert.equal(esVendido({ estado: 'vendido' }), true); assert.equal(esVendido({ estado: 'nuevo' }), false);
      const r = await require('../services/derivacion').derivarAHumano({ telefono: '1133334444', motivo: 'pedido_cliente' });
      assert.equal(Number(r.lead.assigned_to), A.ids.v2); assert.equal(r.lead.estado, 'vendido'); // no se reasigna solo
    });
    await E.enBase(A, 'UPDATE users SET active = 1 WHERE id = ?', [A.ids.v2]);
    // Si se cae la venta, los datos de la venta se limpian
    assert.equal((await ow('put', `/api/leads/${id}`).send({ estado: 'perdido' })).status, 200);
    l = await ver(); assert.equal(l.vendido_por, null); assert.equal(l.vendido_at, null);
  });
});
