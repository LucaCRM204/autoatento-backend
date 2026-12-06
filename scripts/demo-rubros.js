#!/usr/bin/env node
/**
 * npm run demo:rubros -- --tenant <slug> [--rubro <rubro>] [--reemplazar] [--confirmo]
 *
 * Carga datos de ejemplo del rubro del tenant (leads con etapas, etiquetas y
 * campos del rubro, notas y recordatorios) para mostrar el CRM.
 *
 *   --tenant <slug>   tenant destino (obligatorio)
 *   --rubro <rubro>   datos de otro rubro (por defecto, el del tenant)
 *   --reemplazar      borra antes los datos demo que cargó este script
 *                     (solo los leads marcados con campos._demo)
 *   --listar          muestra los rubros con datos y sale
 *   --confirmo        obligatorio con NODE_ENV=production
 *
 * Solo inserta: no toca los leads reales del tenant. Para tener un demo por
 * rubro: crear desde el panel un tenant por rubro (ej. demo-inmobiliaria,
 * rubro inmobiliaria) y correr este script contra cada uno.
 */
require('../tenancy/env');
const { parseArgs } = require('util');
const registry = require('../tenancy/registry');
const { closeControlPool } = require('../tenancy/control');
const { sembrarDemo, RUBROS_DEMO } = require('./lib/demo-rubros');

const { values: a } = parseArgs({
  options: {
    tenant: { type: 'string' },
    rubro: { type: 'string' },
    reemplazar: { type: 'boolean' },
    listar: { type: 'boolean' },
    confirmo: { type: 'boolean' },
  },
});

async function main() {
  if (a.listar) return console.log(RUBROS_DEMO.join('\n'));
  if (!a.tenant) throw new Error('Falta --tenant <slug>');
  if (process.env.NODE_ENV === 'production' && !a.confirmo) {
    throw new Error('NODE_ENV=production: agregá --confirmo si de verdad querés cargar datos demo en este tenant');
  }
  const t = await registry.getBySlug(a.tenant);
  if (!t) throw new Error(`No existe el tenant "${a.tenant}"`);
  const rubro = a.rubro || t.config?.rubro || 'concesionaria';
  const r = await sembrarDemo(registry.dbUrlOf(t), rubro, { reemplazar: !!a.reemplazar });
  console.log(`✅ ${t.slug}: ${r.leads} leads demo de ${rubro}${a.reemplazar ? ' (reemplazando los anteriores)' : ''}`);
}

main()
  .catch((e) => { console.error('❌', e.message); process.exitCode = 1; })
  .finally(() => closeControlPool());
