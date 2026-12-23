/**
 * Entorno para los E2E del frontend (autoatento-frontend/e2e). NUNCA usa producción:
 * corre sobre la MySQL local de los tests (TEST_MYSQL_URL, `npm run db:test`) con los
 * mismos espacios que los tests (base de control ctl_test_<run>, crm_test_<run>_*,
 * tenants test-<run>-*, superadmin test-<run>@pymeatenta.test).
 *
 *   node testing/e2e-servidor.js
 *
 * Arma un tenant con todos los roles (owner, director, gerente, supervisor, dos
 * vendedores) y algunos leads, dos cuentas Atiendex (una con la demo de barbería y otra
 * recién creada, para el asistente de alta), una base vacía para probar el alta de un tenant
 * desde el panel, un superadmin y el server en un puerto libre. Los emails se
 * escriben en un archivo (MAIL_TRANSPORT=archivo) para que el E2E lea los links.
 *
 * Imprime UNA línea "E2E_LISTO {json}" y queda vivo hasta que se cierra stdin o
 * recibe SIGTERM/SIGINT: ahí para el server y borra todo lo de esta corrida.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');
const E = require('./entorno');
const env = require('../tenancy/env');
const { levantarServer } = require('../scripts/lib/test-server');
const { iniciarGraphFalsa, META } = require('./graphFalsa');
const { iniciarBotFalso } = require('./botFalso');

const q = (n) => `\`${String(n).replace(/`/g, '')}\``;

async function main() {
  await E.preparar();
  const T = await E.crearTenant('e2e', { modulos: { ranking: true, metas: true, asignar_tareas: true, presupuestos: true } });

  // El tenant de prueba trae owner, supervisor y dos vendedores: se suman director y gerente
  // (owner > director > gerente > supervisor > vendedores) y leads para repartir en una baja.
  const db = await mysql.createConnection({ uri: T.dbUrl });
  try {
    const hash = await bcrypt.hash(E.PASSWORD, 8);
    const ins = async (sql, p) => (await db.execute(sql, p))[0].insertId;
    const director = await ins("INSERT INTO users (name, email, password, role, role_id, reportsTo) VALUES ('Diana Directora', 'director@test.local', ?, 'director', 2, ?)", [hash, T.ids.owner]);
    const gerente = await ins("INSERT INTO users (name, email, password, role, role_id, reportsTo) VALUES ('Gustavo Gerente', 'gerente@test.local', ?, 'gerente', 3, ?)", [hash, director]);
    await db.execute('UPDATE users SET reportsTo = ?, name = ? WHERE id = ?', [gerente, 'Sofía Supervisora', T.ids.sup]);
    await db.execute('UPDATE users SET name = ? WHERE id = ?', ['Valeria Vendedora', T.ids.v1]);
    await db.execute('UPDATE users SET name = ? WHERE id = ?', ['Víctor Vendedor', T.ids.v2]);
    for (let i = 1; i <= 3; i++) {
      await db.execute(
        "INSERT INTO leads (nombre, telefono, modelo, estado, fuente, assigned_to, created_by, assigned_at) VALUES (?, ?, 'Cronos', 'contactado', 'facebook', ?, ?, NOW())",
        [`Cliente de Víctor ${i}`, `11444400${i}0`, T.ids.v2, T.ids.owner]);
    }
    T.ids.director = director;
    T.ids.gerente = gerente;
  } finally {
    await db.end();
  }

  // El número de la plataforma (Panel → Bot de WhatsApp) es un tenant aparte, como en producción
  const casa = await E.crearTenant('casa', { modulos: { whatsapp_bot: true } });
  // Cuenta con el bot de la plataforma (sin bot propio): sección WhatsApp del dueño y link de vinculación
  const wa = await E.crearTenant('wa', { modulos: { whatsapp_bot: true } });
  const provision = require('../tenancy/provision');
  for (const t of [casa, wa]) await provision.actualizarTenant(t.id, { config: { wa_bot_url: null } });

  // Atiendex: una cuenta con la demo de barbería cargada (agenda, clientes, métricas) y otra
  // recién creada (el asistente de alta). Al pasar a producto atiendex se ajustan los módulos.
  const atx = await E.crearTenant('atx');
  const atxAlta = await E.crearTenant('atxalta');
  for (const t of [atx, atxAlta]) await provision.actualizarTenant(t.id, { producto: 'atiendex', plan: 'atx_equipo', config: { wa_bot_url: null } });
  {
    const registry = require('../tenancy/registry');
    const { runWithTenant } = require('../tenancy/context');
    registry.invalidate();
    await runWithTenant(await registry.getById(atx.id), () => require('../services/agenda/demo').sembrar('barberia'));
  }

  // Pase de equipos: un CRM viejo de prueba (hace de GoldPlan) y un CRM nuevo con solo el dueño
  const [viejo, nuevo] = [await E.crearTenant('viejo'), await E.crearTenant('pase')];
  for (const t of ['agent_actions', 'wa_messages', 'tareas_asignadas', 'recordatorios', 'alertas', 'notas_internas', 'leads']) await E.enBase(nuevo, `DELETE FROM ${t}`);
  await E.enBase(nuevo, 'DELETE FROM users WHERE role_id <> 1');
  await E.enBase(viejo, "UPDATE users SET name = CASE email WHEN 'super@test.local' THEN 'SUP VIEJO' WHEN 'vend1@test.local' THEN 'Vera Viejo' WHEN 'vend2@test.local' THEN 'Vito Viejo' ELSE name END");
  await E.enBase(viejo, "INSERT INTO leads (nombre, telefono, modelo, marca, estado, assigned_to) SELECT 'Quiere Amarok', '1160000001', 'Amarok', 'vw', 'contactado', id FROM users WHERE email = 'vend2@test.local'");
  await E.enBase(viejo, "UPDATE users SET email = 'VERA VIEJO' WHERE email = 'vend1@test.local'"); // entran con un nombre, como en los CRMs viejos
  await require('../services/pase/origen').guardar('goldplan', viejo.dbUrl);

  // Base vacía para el alta de un tenant desde el panel ("usar una base existente")
  const slugAlta = `${E.PREFIJO}alta`;
  const baseAlta = E.schemaDe('alta');
  const c = await mysql.createConnection({ uri: env.tenantServerUrl() });
  try {
    await c.query(`CREATE DATABASE ${q(baseAlta)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } finally {
    await c.end();
  }

  await E.crearSuperadmin();
  const mailArchivo = path.join(os.tmpdir(), `pymeatenta-e2e-${E.RUN}.jsonl`);
  fs.writeFileSync(mailArchivo, '');
  // Graph API de Meta falsa: el E2E conecta Meta desde el panel y manda un leadgen firmado.
  const graph = await iniciarGraphFalsa();
  const bot = await iniciarBotFalso();
  const srv = await levantarServer({
    TENANTS_SOLO_PREFIJO: E.PREFIJO,
    META_GRAPH_URL: graph.url,
    META_APP_SECRET: META.secreto,
    META_VERIFY_TOKEN: META.verificar,
    ORIGEN_MEDIA_LOCAL: '1',
    AGENT_DISABLED: '1',
    MAIL_TRANSPORT: 'archivo',
    MAIL_ARCHIVO: mailArchivo,
    COBRANZAS_WA_SLUG: casa.slug,
    PYMEATENTA_BOT_URL: bot.url,
    PYMEATENTA_BOT_SECRET: bot.secreto,
    AGENDA_JOBS: '0',
  });

  // E2E_LOG_SERVER=1: los logs del server salen por stderr (para depurar un E2E)
  if (process.env.E2E_LOG_SERVER === '1') {
    srv.child.stdout.on('data', (d) => process.stderr.write(d));
    srv.child.stderr.on('data', (d) => process.stderr.write(d));
  }

  let cerrando = false;
  const fin = async () => {
    if (cerrando) return;
    cerrando = true;
    try { await srv.stop(); } catch { /* ya estaba parado */ }
    try { await graph.close(); } catch { /* ya estaba cerrada */ }
    try { await bot.close(); } catch { /* ya estaba cerrado */ }
    try { await E.limpiar(); } catch (e) { console.error('E2E: no se pudo limpiar:', e.message); }
    fs.rmSync(mailArchivo, { force: true });
    process.exit(0);
  };
  process.stdin.on('end', fin);
  process.stdin.on('close', fin);
  process.stdin.resume();
  process.on('SIGTERM', fin);
  process.on('SIGINT', fin);

  console.log('E2E_LISTO ' + JSON.stringify({
    api: `${srv.base}/api`,
    slug: T.slug,
    marca: T.marca,
    password: E.PASSWORD,
    ids: T.ids,
    botKey: T.keys['whatsapp-bot'],
    tenantId: T.id,
    superadmin: { email: E.SA_EMAIL, password: E.SA_PASSWORD },
    alta: { slug: slugAlta, dbUrl: env.withDatabase(env.tenantServerUrl(), baseAlta) },
    mailArchivo,
    meta: { ...META, graph: graph.url },
    wa: { slug: wa.slug, id: wa.id, bot: bot.url },
    atx: { slug: atx.slug, id: atx.id },
    atxAlta: { slug: atxAlta.slug, id: atxAlta.id },
    pase: { slug: nuevo.slug, nombre: `Test ${nuevo.marca}` },
  }));
}

main().catch(async (e) => {
  console.error('E2E: no se pudo armar el entorno:', e);
  try { await E.limpiar(); } catch { /* nada más que hacer */ }
  process.exit(1);
});
