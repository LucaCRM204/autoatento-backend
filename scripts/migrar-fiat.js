#!/usr/bin/env node
/**
 * Migra el CRM de Fiat Auto del Sol (crm5) a tenant de Sando Call.
 * Ver MULTITENANT.md 14.4 (Día D) para el contexto completo.
 *
 * La connection string de la base de Fiat se pasa por variable de entorno
 * (no queda en el historial ni en archivos) y nunca se imprime:
 *
 *   PowerShell:  $env:FIAT_DB_URL = '<MYSQL_PUBLIC_URL de Fiat>'
 *
 *   npm run migrar:fiat                      1. inspección (solo lectura)
 *   npm run migrar:fiat -- --registrar       2. alta del tenant: base existente,
 *                                               sin migrar y SUSPENDIDO
 *   npm run migrar:fiat -- --migrar --backup C:\backups\fiat-AAAAMMDD.sql
 *                                            3. Día D: migraciones + verificación
 *
 * Opciones: --slug (fiat-autodelsol), --nombre, --dominio (repetible),
 *   --wa-bot-url, --plan, --confirmo-produccion
 *
 * GUARDAS
 * - Se considera PRODUCCIÓN si NODE_ENV=production o si la base de Fiat no
 *   está en el mismo servidor MySQL que los tenants de este entorno. En
 *   producción, --registrar y --migrar exigen --confirmo-produccion, y
 *   --migrar exige además --backup con un dump que tenga los INSERT de leads.
 * - Fuera de producción solo acepta bases crm_test_* (copias de prueba).
 * - --migrar exige que el tenant ya esté registrado y suspendido.
 * - Nada de esto borra datos.
 */
require('../tenancy/env');
const { parseArgs } = require('util');
const env = require('../tenancy/env');
const registry = require('../tenancy/registry');
const provision = require('../tenancy/provision');
const { closeControlPool } = require('../tenancy/control');
const clon = require('./lib/migrar-clon');

const DEFAULTS = {
  slug: 'fiat-autodelsol',
  nombre: 'Auto del Sol Fiat',
  dominios: ['crm5alluma.com.ar'],
  marcas: ['fiat'],
  // FUENTE_POR_PROVIDER del backend viejo (routes/webhooks.js)
  sheetFuentes: { 'sheet-emanuel': 'Emanuel', 'sheet-fastlead': 'fast_lead' },
};

function hostDe(url) {
  try { const u = new URL(url); return `${u.hostname}:${u.port || 3306}`; } catch { return null; }
}
function baseDe(url) {
  try { return decodeURIComponent(new URL(url).pathname.replace(/^\//, '')); } catch { return ''; }
}

/** ¿La base de Fiat es "producción" para este entorno? */
function esProduccion(dbUrl) {
  if (process.env.NODE_ENV === 'production') return true;
  let local = null;
  try { local = hostDe(env.tenantServerUrl()); } catch { /* sin servidor de tenants configurado */ }
  return !local || hostDe(dbUrl) !== local;
}

function guardas(dbUrl, a) {
  const prod = esProduccion(dbUrl);
  if (!prod && !baseDe(dbUrl).startsWith('crm_test_')) {
    throw new Error(`Fuera de producción este script solo trabaja con copias de prueba (bases crm_test_*), no con "${baseDe(dbUrl)}"`);
  }
  if (prod && (a.registrar || a.migrar) && !a['confirmo-produccion']) {
    throw new Error('Esto escribe en PRODUCCIÓN: agregá --confirmo-produccion (y leé MULTITENANT.md 14.4 antes)');
  }
  return prod;
}

function imprimirInspeccion(i) {
  const tabla = (rows, extra = '') => rows.map((r) => `    ${String(r.k ?? '(vacío)').padEnd(24)} ${r.n}${extra && r[extra] !== undefined ? ` (${r[extra]} activos)` : ''}`).join('\n');
  console.log(`Base ${i.db} (MySQL ${i.version}), ${i.tablas} tablas`);
  console.log(`  Filas: ${Object.entries(i.filas).map(([t, n]) => `${t}=${n}`).join(', ')}`);
  if (i.faltan_tablas.length) console.log(`  ⚠️  Faltan tablas: ${i.faltan_tablas.join(', ')}`);
  console.log(`  Usuarios por rol:\n${tabla(i.roles.map((r) => ({ k: r.k, n: r.n, activos: Number(r.activos) })), 'activos')}`);
  console.log(`  Owners activos: ${i.owners_activos}${i.owners_activos ? '' : '  ⚠️  sin owner activo: crear uno desde el panel'}`);
  console.log(`  Estados en uso:\n${tabla(i.estados)}`);
  console.log(`  Fuentes en uso:\n${tabla(i.fuentes)}`);
  console.log(`  Marcas en uso:\n${tabla(i.marcas)}`);
  if (i.estados_nuevos.length) console.log(`  Estados que la plantilla no tiene (se agregan como etapas): ${i.estados_nuevos.join(', ')}`);
  if (i.fuentes_nuevas.length) console.log(`  Fuentes que la plantilla no tiene (se agregan): ${i.fuentes_nuevas.join(', ')}`);
  console.log(`  Migraciones pendientes: ${i.pendientes.length ? i.pendientes.join(', ') : 'ninguna'}`);
  if (i.modificadas.length) console.log(`  ⚠️  Migraciones aplicadas con otro checksum: ${i.modificadas.join(', ')}`);
}

async function main(argv = process.argv.slice(2)) {
  const { values: a } = parseArgs({
    args: argv,
    options: {
      registrar: { type: 'boolean' },
      migrar: { type: 'boolean' },
      backup: { type: 'string' },
      slug: { type: 'string' },
      nombre: { type: 'string' },
      dominio: { type: 'string', multiple: true },
      'wa-bot-url': { type: 'string' },
      plan: { type: 'string' },
      'confirmo-produccion': { type: 'boolean' },
      'db-url-env': { type: 'string' }, // nombre de la variable con la URL (default FIAT_DB_URL)
    },
  });
  const varUrl = a['db-url-env'] || 'FIAT_DB_URL';
  const dbUrl = process.env[varUrl];
  if (!dbUrl) throw new Error(`Falta la variable de entorno ${varUrl} con la connection string de la base de Fiat`);
  if (a.registrar && a.migrar) throw new Error('Registrar y migrar son pasos separados: primero --registrar, después (el Día D) --migrar');
  const prod = guardas(dbUrl, a);
  const slug = a.slug || DEFAULTS.slug;
  console.log(`Base: ${provision.maskDbUrl(dbUrl)}  ·  entorno: ${prod ? 'PRODUCCIÓN' : 'desarrollo (copia de prueba)'}  ·  tenant: ${slug}\n`);

  const insp = await clon.inspeccionar(dbUrl);
  imprimirInspeccion(insp);

  if (a.registrar) {
    registry.invalidate();
    if (await registry.getBySlug(slug)) throw new Error(`El tenant "${slug}" ya está registrado: revisalo en el panel`);
    const r = await clon.registrar(dbUrl, {
      slug,
      nombre: a.nombre || DEFAULTS.nombre,
      plan: a.plan,
      dominios: a.dominio || (prod ? DEFAULTS.dominios : []),
      marcas: DEFAULTS.marcas,
      waBotUrl: a['wa-bot-url'],
      sheetFuentes: DEFAULTS.sheetFuentes,
    }, insp);
    console.log(`\n✅ Tenant ${r.slug} (#${r.id}) registrado SUSPENDIDO, sin migrar.`);
    if (r.etapasExtra.length) console.log(`   Etapas agregadas a su config: ${r.etapasExtra.join(', ')}`);
    if (r.fuentesExtra.length) console.log(`   Fuentes agregadas a su config: ${r.fuentesExtra.join(', ')}`);
    if (r.invalidas.length) console.log(`   ⚠️  No se pudieron agregar (clave inválida): ${r.invalidas.join(', ')}`);
    console.log('   Siguiente: cargar secretos (wa_bot_key, lead_api_keys) y dist_excluidos en el panel. Ver MULTITENANT.md 14.4.');
    return { paso: 'registrar', ...r };
  }

  if (a.migrar) {
    registry.invalidate();
    const t = await registry.getBySlug(slug);
    if (!t) throw new Error(`Primero registrá el tenant (--registrar): "${slug}" no existe`);
    if (t.estado !== 'suspendido') throw new Error(`El tenant "${slug}" está ${t.estado}: suspendelo antes de migrar`);
    if (registry.dbUrlOf(t) !== dbUrl) throw new Error(`La base de ${varUrl} no es la registrada para "${slug}"`);
    if (prod || a.backup) {
      const b = clon.verificarBackup(a.backup);
      console.log(`\nBackup OK: ${(b.bytes / 1024 / 1024).toFixed(1)} MB`);
    }
    const r = await clon.migrar(dbUrl);
    console.log(`\nMigraciones aplicadas: ${r.aplicadas.join(', ') || 'ninguna'}`);
    if (r.perdidas.length) {
      console.error(`❌ Se perdieron filas: ${r.perdidas.join('; ')}. NO reactives el tenant; revisá con el backup.`);
      process.exitCode = 1;
    } else {
      console.log(`✅ Filas iguales o más en todas las tablas (${Object.entries(r.despues).map(([k, n]) => `${k}=${n}`).join(', ')}).`);
      console.log('   Siguiente: AGENT_DISABLED=1 en el backend viejo y reactivar el tenant en el panel (MULTITENANT.md 14.4, Día D, pasos 3 y 4).');
    }
    return { paso: 'migrar', ...r };
  }
  console.log('\n(Solo lectura. Para dar de alta el tenant: --registrar)');
  return { paso: 'inspeccionar', ...insp };
}

module.exports = { main, esProduccion };

if (require.main === module) {
  main()
    .catch((e) => { console.error('❌', e.message); process.exitCode = 1; })
    .finally(() => closeControlPool());
}
