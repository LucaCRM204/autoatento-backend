/**
 * Importar leads desde Excel/CSV y aviso de duplicados en el alta:
 *   - revisar: columnas sugeridas, resumen (válidos, ya cargados, repetidos, inválidos) sin guardar nada
 *   - importar con reparto, a un vendedor o por la columna "vendedor"; salteando los ya cargados
 *   - un vendedor solo importa a su nombre; sin leads.crear -> 403
 *   - alta manual con un teléfono ya cargado -> 409 con el existente; con forzar_duplicado se carga
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const ExcelJS = require('exceljs');

let srv;
let E;
const api = () => request(srv.base);

async function xlsx(filas) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Leads');
  filas.forEach((f) => ws.addRow(f));
  return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
}

describe('importar leads y duplicados', () => {
  let A;
  const tok = {};
  const como = (quien) => (m, ruta) => api()[m](ruta).set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok[quien]}`);
  let ow; let v1;
  let base64;

  before(async () => {
    E = require('../testing/entorno');
    await E.preparar();
    A = await E.crearTenant('imp');
    const { levantarServer } = require('../scripts/lib/test-server');
    srv = await levantarServer({ TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '500', AGENT_DISABLED: '1', RESEND_API_KEY: '' });
    for (const [k, email] of [['ow', 'owner@test.local'], ['v1', 'vend1@test.local']]) {
      const r = await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email, password: E.PASSWORD });
      tok[k] = r.body.token;
    }
    ow = como('ow'); v1 = como('v1');
    base64 = await xlsx([
      ['Nombre', 'Apellido', 'Celular', 'Modelo', 'Estado', 'Vendedor', 'Email'],
      ['Ana', 'Pérez', '11 4444-0001', 'Cronos', 'Contactado', 'vend2@test.local', 'ana@x.com'],
      ['Beto', '', '1144440002', 'Pulse', '', '', ''],
      ['Beto repetido', '', '+54 9 11 4444-0002', 'Pulse', '', '', ''],
      ['', '', '1144440003', '', '', '', ''],
      ['Carla', '', '12', '', '', '', ''],
      ['Lead ya cargado', '', '1155550001', '', '', '', ''],
    ]);
  });

  after(async () => {
    if (srv) await srv.stop();
    if (E) await E.limpiar();
  });

  it('revisar: sugiere columnas y resume sin guardar', async () => {
    const r1 = await ow('post', '/api/leads/importar').send({ nombre: 'base.xlsx', base64 });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.mapeo.telefono, 2);
    assert.equal(r1.body.mapeo.nombre, 0);
    assert.equal(r1.body.mapeo.vendedor, 5);
    const r2 = await ow('post', '/api/leads/importar').send({ nombre: 'base.xlsx', base64, mapeo: r1.body.mapeo });
    assert.deepEqual(r2.body.resumen, { filas: 6, validos: 3, yaCargados: 1, repetidosArchivo: 1, invalidos: 2, aCargar: 2 });
    const [n] = await E.enBase(A, "SELECT COUNT(*) AS n FROM leads WHERE nombre IN ('Ana Pérez', 'Beto')");
    assert.equal(Number(n.n), 0, 'revisar no guarda');
  });

  it('importar por la columna vendedor, salteando los ya cargados; queda en el historial y en Auditoría', async () => {
    const m = (await ow('post', '/api/leads/importar').send({ nombre: 'base.xlsx', base64 })).body.mapeo;
    const r = await ow('post', '/api/leads/importar').send({ nombre: 'base.xlsx', base64, mapeo: m, asignacion: 'columna', fuente: 'Feria', confirmar: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.creados, 2);
    const filas = await E.enBase(A, "SELECT nombre, assigned_to, estado, fuente, notas FROM leads WHERE nombre IN ('Ana Pérez', 'Beto') ORDER BY nombre");
    assert.equal(filas[0].assigned_to, A.ids.v2, 'Ana va a vend2 por la columna');
    assert.equal(filas[0].estado, 'contactado', 'estado por etiqueta');
    assert.equal(filas[0].fuente, 'Feria');
    assert.match(filas[0].notas, /Mail: ana@x.com/);
    assert.ok([A.ids.v1, A.ids.v2].includes(filas[1].assigned_to), 'Beto sin vendedor: reparto');
    const h = await E.enBase(A, "SELECT COUNT(*) AS n FROM lead_history h JOIN leads l ON l.id = h.lead_id WHERE l.nombre = 'Beto' AND h.new_value LIKE 'Importado%'");
    assert.equal(Number(h[0].n), 1);
    const aud = await ow('get', '/api/auditoria');
    assert.ok(aud.body.eventos.some((e) => e.accion === 'importar_leads' && e.detalle?.creados === 2));
    // Otra vez: ahora todo está cargado
    const r2 = await ow('post', '/api/leads/importar').send({ nombre: 'base.xlsx', base64, mapeo: m, confirmar: true });
    assert.equal(r2.body.creados, 0);
  });

  it('el vendedor solo importa a su nombre', async () => {
    const b = await xlsx([['Nombre', 'Telefono'], ['Propio', '1144449999']]);
    const m = { nombre: 0, telefono: 1 };
    assert.equal((await v1('post', '/api/leads/importar').send({ nombre: 'x.xlsx', base64: b, mapeo: m, asignacion: 'reparto', confirmar: true })).status, 403);
    const r = await v1('post', '/api/leads/importar').send({ nombre: 'x.xlsx', base64: b, mapeo: m, asignacion: 'yo', confirmar: true });
    assert.equal(r.body.creados, 1);
    const [l] = await E.enBase(A, "SELECT assigned_to FROM leads WHERE nombre = 'Propio'");
    assert.equal(l.assigned_to, A.ids.v1);
  });

  it('alta manual con teléfono ya cargado: avisa y se carga solo si confirma', async () => {
    // (el bloqueo de 5 minutos contra doble clic es otra cosa: el lead existente es de ayer)
    await E.enBase(A, 'UPDATE leads SET created_at = NOW() - INTERVAL 1 DAY WHERE id = ?', [A.ids.lead]);
    const d = await ow('post', '/api/leads').send({ nombre: 'Repetido', telefono: '+54 9 11 5555-0001', modelo: 'Cronos', vendedor: A.ids.v1 });
    assert.equal(d.status, 409, JSON.stringify(d.body));
    assert.equal(d.body.duplicado, true);
    assert.equal(d.body.existentes[0].id, A.ids.lead);
    // El vendedor 2 no ve el lead de vend1: se le avisa sin mostrar el nombre
    const tokV2 = (await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email: 'vend2@test.local', password: E.PASSWORD })).body.token;
    const d2 = await api().post('/api/leads').set('X-Tenant', A.slug).set('Authorization', `Bearer ${tokV2}`).send({ nombre: 'Rep', telefono: '1155550001', modelo: 'x' });
    assert.equal(d2.status, 409);
    assert.equal(d2.body.existentes[0].visible, false);
    assert.equal(d2.body.existentes[0].nombre, null);
    const ok = await ow('post', '/api/leads').send({ nombre: 'Repetido', telefono: '+54 9 11 5555-0001', modelo: 'Cronos', vendedor: A.ids.v1, forzar_duplicado: true });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });
});
