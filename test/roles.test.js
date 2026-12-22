/**
 * Roles y permisos editables por CRM (services/roles.js, routes/roles.js):
 *   - renombrar cada rol y que todo siga andando (login, permisos, alcance de leads, reparto, usuarios)
 *   - crear un rol nuevo con permisos limitados (y duplicar uno existente)
 *   - eliminar / desactivar un rol con usuarios: pide a qué rol pasarlos, nadie queda sin rol
 *   - entrar por la API a algo sin permiso -> 403 (los permisos se validan en el backend)
 *   - nadie da permisos que no tiene, se sube el propio rol ni edita a un dueño si no es dueño
 *   - el dueño: solo se renombra, no se borra ni se desactiva, siempre queda uno activo
 *   - los cambios valen en el próximo pedido (sin volver a entrar) y quedan en Auditoría
 *   - cada CRM tiene sus roles: cambiar uno no toca los del otro
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

let srv;
let E;
const api = () => request(srv.base);

describe('roles y permisos editables', () => {
  let A; let B;
  const tok = {};
  const auth = (t) => ({ Authorization: `Bearer ${t}` });
  const como = (t, quien) => (m, ruta) => api()[m](ruta).set('X-Tenant', t.slug).set(auth(tok[`${t.slug}:${quien}`]));
  const login = async (t, email, password = E.PASSWORD) => {
    const r = await api().post('/api/auth/login').set('X-Tenant', t.slug).send({ email, password });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.token;
  };
  let owA; let supA; let vA; let owB; let vB;

  before(async () => {
    E = require('../testing/entorno');
    await E.preparar();
    A = await E.crearTenant('rola');
    B = await E.crearTenant('rolb');
    const { levantarServer } = require('../scripts/lib/test-server');
    srv = await levantarServer({ TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '500', AGENT_DISABLED: '1', RESEND_API_KEY: '' });
    tok[`${A.slug}:owner`] = await login(A, 'owner@test.local');
    tok[`${A.slug}:sup`] = await login(A, 'super@test.local');
    tok[`${A.slug}:v1`] = await login(A, 'vend1@test.local');
    tok[`${B.slug}:owner`] = await login(B, 'owner@test.local');
    tok[`${B.slug}:v1`] = await login(B, 'vend1@test.local');
    owA = como(A, 'owner'); supA = como(A, 'sup'); vA = como(A, 'v1'); owB = como(B, 'owner'); vB = como(B, 'v1');
  });

  after(async () => {
    if (srv) await srv.stop();
    if (E) await E.limpiar();
  });

  it('vienen cargados los 7 roles con ids fijos y cada usuario conserva su rol', async () => {
    const r = await owA('get', '/api/roles');
    assert.equal(r.status, 200);
    const ids = r.body.roles.map((x) => x.id);
    assert.deepEqual(ids.slice(0, 7), [1, 2, 3, 4, 5, 6, 7]);
    assert.ok(r.body.catalogo.modulos.some((m) => m.key === 'leads'));
    const [u] = await E.enBase(A, "SELECT role_id FROM users WHERE email = 'vend1@test.local'");
    assert.equal(u.role_id, 5);
    const me = await vA('get', '/api/auth/me');
    assert.equal(me.body.role_id, 5);
    assert.equal(me.body.alcance, 'propios');
    assert.ok(me.body.permisos.leads.includes('ver'));
    // El vendedor ve nombres y colores, pero no el catálogo ni los permisos de los roles
    const rv = await vA('get', '/api/roles');
    assert.equal(rv.status, 200);
    assert.equal(rv.body.catalogo, undefined);
    assert.equal(rv.body.roles[0].permisos, undefined);
  });

  it('renombrar cada rol no rompe nada: login, permisos, alcance de leads, reparto y usuarios', async () => {
    const nombres = { 1: 'Titular', 2: 'Administrador General', 3: 'Jefe de Ventas', 4: 'Líder', 5: 'Asesor Comercial', 6: 'Créditos', 7: 'Back Office' };
    for (const [id, nombre] of Object.entries(nombres)) {
      const r = await owA('put', `/api/roles/${id}`).send({ nombre });
      assert.equal(r.status, 200, `renombrar ${id}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.rol.nombre, nombre);
    }
    // Todo sigue: login nuevo, /me con el nombre nuevo, leads según alcance, reparto, usuarios
    tok[`${A.slug}:v1`] = await login(A, 'vend1@test.local');
    const me = await vA('get', '/api/auth/me');
    assert.equal(me.body.rol.nombre, 'Asesor Comercial');
    const lv = await vA('get', '/api/leads');
    assert.equal(lv.status, 200);
    const leads = lv.body.leads || lv.body;
    assert.ok(leads.every((l) => l.assigned_to == null || Number(l.assigned_to) === A.ids.v1), 'el asesor sigue viendo solo lo suyo');
    assert.equal((await owA('get', '/api/leads')).status, 200);
    assert.equal((await supA('get', '/api/distribution/all')).status, 200, 'el líder sigue viendo el reparto');
    const us = await owA('get', '/api/users');
    assert.equal(us.status, 200);
    assert.equal(us.body.find((u) => u.id === A.ids.v1).rol_nombre, 'Asesor Comercial');
    // Un lead nuevo sin vendedor sigue entrando al reparto (rol que recibe leads, no por nombre)
    const nl = await owA('post', '/api/leads').send({ nombre: 'Reparto tras renombrar', telefono: '1155559999', modelo: 'X' });
    assert.ok([200, 201].includes(nl.status), JSON.stringify(nl.body));
    const asignado = (nl.body.lead || nl.body).assigned_to;
    assert.ok([A.ids.v1, A.ids.v2].includes(Number(asignado)), `se asignó a un asesor (${asignado})`);
    // Crear un usuario con el rol renombrado (por id)
    const nu = await owA('post', '/api/users').send({ name: 'Nuevo Asesor', email: 'nuevo.asesor@test.local', role_id: 5, reportsTo: A.ids.sup, password: 'clave-larga-123' });
    assert.equal(nu.status, 201, JSON.stringify(nu.body));
    assert.equal(nu.body.rol_nombre, 'Asesor Comercial');
  });

  it('al dueño solo se le cambia el nombre; no se borra ni se desactiva', async () => {
    assert.equal((await owA('put', '/api/roles/1').send({ permisos: {} })).status, 400);
    assert.equal((await owA('put', '/api/roles/1').send({ alcance: 'propios' })).status, 400);
    assert.equal((await owA('delete', '/api/roles/1').send({ mover_a: 2 })).status, 400);
    assert.equal((await owA('post', '/api/roles/1/activo').send({ activo: false, mover_a: 2 })).status, 400);
  });

  it('crear un rol nuevo con permisos limitados: puede lo que se tildó y nada más (validado en la API)', async () => {
    const r = await owA('post', '/api/roles').send({
      nombre: 'Telemarketer', color: '#123456', alcance: 'propios', recibe_leads: false, depende_de: 4,
      permisos: { leads: ['ver', 'crear'], seguimiento: ['ver'], inventado: ['ver'], usuarios: ['volar'] },
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const rol = r.body.rol;
    assert.ok(rol.id >= 100, 'los roles nuevos arrancan en 100');
    assert.deepEqual(rol.permisos, { leads: ['ver', 'crear'], seguimiento: ['ver'] }, 'solo módulos y acciones válidos');
    const u = await owA('post', '/api/users').send({ name: 'Tele', email: 'tele@test.local', role_id: rol.id, reportsTo: A.ids.sup, password: 'clave-larga-123' });
    assert.equal(u.status, 201, JSON.stringify(u.body));
    tok[`${A.slug}:tele`] = await login(A, 'tele@test.local', 'clave-larga-123');
    // Primer ingreso: tiene que cambiar la contraseña provisoria
    const cc = await api().post('/api/auth/cambiar-clave').set('X-Tenant', A.slug).set(auth(tok[`${A.slug}:tele`])).send({ actual: 'clave-larga-123', nueva: 'otra-clave-larga-456' });
    assert.equal(cc.status, 200, JSON.stringify(cc.body));
    tok[`${A.slug}:tele`] = cc.body.token || await login(A, 'tele@test.local', 'otra-clave-larga-456');
    const tele = como(A, 'tele');
    assert.equal((await tele('get', '/api/leads')).status, 200, 've leads');
    const nl = await tele('post', '/api/leads').send({ nombre: 'Del tele', telefono: '1155550123', modelo: 'Y' });
    assert.ok([200, 201].includes(nl.status), JSON.stringify(nl.body));
    const leadId = (nl.body.lead || nl.body).id;
    // Sin permiso: editar, borrar, exportar, reasignar, reparto, usuarios, roles, metas, auditoría, configuración, agente
    assert.equal((await tele('put', `/api/leads/${leadId}`).send({ nombre: 'Cambio' })).status, 403, 'editar lead');
    assert.equal((await tele('delete', `/api/leads/${leadId}`)).status, 403, 'borrar lead');
    assert.equal((await tele('get', '/api/leads/exportar')).status, 403, 'exportar');
    assert.equal((await tele('get', '/api/distribution/all')).status, 403, 'reparto');
    assert.equal((await tele('post', '/api/users').send({ name: 'X', email: 'x9@test.local', role_id: 5, password: 'clave-larga-123' })).status, 403, 'crear usuario');
    assert.equal((await tele('post', '/api/roles').send({ nombre: 'Hack', permisos: { leads: ['ver'] } })).status, 403, 'crear rol');
    assert.equal((await tele('get', '/api/auditoria')).status, 403, 'auditoría');
    assert.equal((await tele('post', '/api/metas').send({})).status, 403, 'metas');
    assert.equal((await tele('put', '/api/configuracion/crm').send({})).status, 403, 'configuración');
    assert.equal((await tele('get', '/api/agent/status')).status, 403, 'agente IA');
    assert.equal((await tele('post', '/api/notas').send({ lead_id: leadId, texto: 'x' })).status, 403, 'notas (seguimiento sin crear)');
  });

  it('duplicar un rol existente copia permisos, alcance y dependencia', async () => {
    const r = await owA('post', '/api/roles').send({ nombre: 'Asesor Senior', copiar_de: 5 });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const [orig] = (await owA('get', '/api/roles')).body.roles.filter((x) => x.id === 5);
    assert.deepEqual(r.body.rol.permisos, orig.permisos);
    assert.equal(r.body.rol.alcance, orig.alcance);
    assert.equal(r.body.rol.depende_de, orig.depende_de);
    assert.equal(r.body.rol.recibe_leads, orig.recibe_leads);
  });

  it('eliminar un rol con usuarios pide a qué rol pasarlos; nadie queda sin rol', async () => {
    const r = await owA('post', '/api/roles').send({ nombre: 'Temporal', alcance: 'propios', permisos: { leads: ['ver'] } });
    const rolId = r.body.rol.id;
    const u = await owA('post', '/api/users').send({ name: 'Temp', email: 'temp@test.local', role_id: rolId, reportsTo: A.ids.sup, password: 'clave-larga-123' });
    assert.equal(u.status, 201);
    const sin = await owA('delete', `/api/roles/${rolId}`).send({});
    assert.equal(sin.status, 409, 'sin destino no deja borrar');
    assert.match(sin.body.error, /a qué rol/);
    assert.equal((await owA('post', `/api/roles/${rolId}/activo`).send({ activo: false })).status, 409, 'desactivar también pide destino');
    const ok = await owA('delete', `/api/roles/${rolId}`).send({ mover_a: 5 });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.usuarios_movidos, 1);
    const [fila] = await E.enBase(A, "SELECT role_id FROM users WHERE email = 'temp@test.local'");
    assert.equal(fila.role_id, 5);
    const [{ n }] = await E.enBase(A, 'SELECT COUNT(*) AS n FROM users WHERE role_id IS NULL OR role_id NOT IN (SELECT id FROM roles)');
    assert.equal(Number(n), 0, 'nadie sin rol');
  });

  it('desactivar un rol con usuarios los pasa a otro; el rol desactivado no se puede asignar', async () => {
    const r = await owA('post', '/api/roles').send({ nombre: 'Pasante', alcance: 'propios', permisos: { leads: ['ver'] } });
    const rolId = r.body.rol.id;
    await owA('post', '/api/users').send({ name: 'Pas', email: 'pasante@test.local', role_id: rolId, reportsTo: A.ids.sup, password: 'clave-larga-123' });
    const d = await owA('post', `/api/roles/${rolId}/activo`).send({ activo: false, mover_a: 5 });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal(d.body.usuarios_movidos, 1);
    const otro = await supA('post', '/api/users').send({ name: 'Z', email: 'z@test.local', role_id: rolId, reportsTo: A.ids.sup, password: 'clave-larga-123' });
    assert.equal(otro.status, 403);
  });

  it('nadie da permisos que no tiene, se sube el propio rol ni toca a un dueño', async () => {
    // Al líder (supervisor) le damos permiso de roles y usuarios, sin configuración ni auditoría
    const base = (await owA('get', '/api/roles')).body.roles.find((x) => x.id === 4);
    const permisos = { ...base.permisos, roles: ['ver', 'crear', 'editar'], usuarios: ['ver', 'crear', 'editar'] };
    assert.equal((await owA('put', '/api/roles/4').send({ permisos })).status, 200);
    // No puede crear un rol con permisos que él no tiene, ni con más alcance
    const mas = await supA('post', '/api/roles').send({ nombre: 'Súper', alcance: 'equipo', permisos: { configuracion: ['ver', 'editar'] } });
    assert.equal(mas.status, 403, JSON.stringify(mas.body));
    const alc = await supA('post', '/api/roles').send({ nombre: 'Global', alcance: 'todos', permisos: { leads: ['ver'] } });
    assert.equal(alc.status, 403, 'alcance mayor que el suyo');
    // No puede editar su propio rol (subirse)
    const propio = await supA('put', '/api/roles/4').send({ permisos: { ...permisos, configuracion: ['ver', 'editar'] } });
    assert.equal(propio.status, 403);
    // No puede cambiarse el rol a sí mismo
    assert.equal((await supA('put', `/api/users/${A.ids.sup}`).send({ role_id: 2 })).status, 403);
    // No puede dar el rol de admin (más permisos) ni de dueño a otro
    assert.equal((await supA('put', `/api/users/${A.ids.v2}`).send({ role_id: 2 })).status, 403);
    assert.equal((await supA('put', `/api/users/${A.ids.v2}`).send({ role_id: 1 })).status, 403);
    // Sí puede crear un rol con menos permisos que él
    const ok = await supA('post', '/api/roles').send({ nombre: 'Ayudante', alcance: 'propios', permisos: { leads: ['ver'] } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    // Un admin no edita a un dueño
    const adm = await owA('post', '/api/users').send({ name: 'Adm', email: 'adm@test.local', role_id: 2, password: 'clave-larga-123' });
    assert.equal(adm.status, 201, JSON.stringify(adm.body));
    tok[`${A.slug}:adm`] = (await api().post('/api/auth/cambiar-clave').set('X-Tenant', A.slug)
      .set(auth(await login(A, 'adm@test.local', 'clave-larga-123'))).send({ actual: 'clave-larga-123', nueva: 'adm-clave-larga-456' })).body.token
      || await login(A, 'adm@test.local', 'adm-clave-larga-456');
    const admA = como(A, 'adm');
    assert.equal((await admA('put', `/api/users/${A.ids.owner}`).send({ name: 'Cambiado' })).status, 403, 'admin no edita al dueño');
    assert.equal((await admA('post', `/api/users/${A.ids.owner}/bloquear`).send({ activo: true })).status, 403, 'admin no bloquea al dueño');
    assert.equal((await admA('put', '/api/roles/1').send({ nombre: 'Otro' })).status, 403, 'admin no renombra el rol de dueño');
    // Siempre queda un dueño activo
    const sola = await owA('put', `/api/users/${A.ids.owner}`).send({ role_id: 2 });
    assert.equal(sola.status, 403, 'no se cambia su propio rol');
  });

  it('los cambios valen en el próximo pedido, sin volver a entrar, y quedan en Auditoría', async () => {
    // El asesor (vendedor) puede ver leads; le sacamos el permiso y el mismo token ya no sirve para eso
    assert.equal((await vA('get', '/api/leads')).status, 200);
    const base = (await owA('get', '/api/roles')).body.roles.find((x) => x.id === 5);
    const sinLeads = { ...base.permisos };
    delete sinLeads.leads;
    assert.equal((await owA('put', '/api/roles/5').send({ permisos: sinLeads })).status, 200);
    assert.equal((await vA('get', '/api/leads')).status, 403, 'mismo token, permiso nuevo');
    assert.equal((await owA('put', '/api/roles/5').send({ permisos: base.permisos })).status, 200);
    assert.equal((await vA('get', '/api/leads')).status, 200, 'vuelve el permiso sin re-login');
    const au = await owA('get', '/api/auditoria');
    assert.equal(au.status, 200);
    const acciones = au.body.eventos.map((e) => e.accion);
    for (const a of ['rol_editar', 'rol_crear', 'rol_eliminar', 'rol_desactivar']) assert.ok(acciones.includes(a), `auditoría: ${a}`);
    const edit = au.body.eventos.find((e) => e.accion === 'rol_editar' && e.detalle?.rol_id === 5);
    assert.ok(edit.actor_email, 'quién lo hizo');
  });

  it('cada CRM tiene sus roles: cambiar uno en A no toca B', async () => {
    const rb = (await owB('get', '/api/roles')).body.roles;
    assert.equal(rb.find((x) => x.id === 5).nombre, 'Vendedor');
    assert.equal(rb.find((x) => x.id === 1).nombre, 'Dueño');
    assert.ok(!rb.some((x) => x.nombre === 'Telemarketer'));
    assert.equal((await vB('get', '/api/leads')).status, 200);
    // Un token de A no sirve en B
    const cruzado = await api().get('/api/roles').set('X-Tenant', B.slug).set(auth(tok[`${A.slug}:owner`]));
    assert.equal(cruzado.status, 401);
  });
});
