#!/usr/bin/env node
/**
 * npm run demo:atiendex -- [--rubro barberia|consultorio|estetica] [--crear] [--confirmo]
 *
 * Cuentas demo de Atiendex para mostrar en ventas: demo-barberia, demo-consultorio y demo-estetica.
 * Cada una con servicios, equipo, clientes ficticios y turnos de las últimas 4 semanas y las
 * próximas 2 (services/agenda/demo.js). Se puede correr de nuevo: rearma la agenda de la demo.
 *
 *   --rubro <r>   una sola demo (por defecto, las tres)
 *   --crear       si la cuenta no existe, la crea (schema nuevo, producto Atiendex, plan Equipo,
 *                 sin prueba gratis ni cobranzas). El dueño es <slug>@example.com con una
 *                 contraseña al azar que no se muestra: se entra desde el panel (Entrar como) o
 *                 con un link de acceso desde Usuarios.
 *   --confirmo    obligatorio con NODE_ENV=production
 *
 * Solo toca las cuentas demo-*: los teléfonos son ficticios (5491100019xxx) y la cola nunca les escribe.
 * Para borrar una demo: Superadmin → la cuenta → Base y migraciones → Eliminar.
 */
require('../tenancy/env');
const crypto = require('crypto');
const { parseArgs } = require('util');
const registry = require('../tenancy/registry');
const provision = require('../tenancy/provision');
const { runWithTenant } = require('../tenancy/context');
const { closeControlPool } = require('../tenancy/control');
const demo = require('../services/agenda/demo');

const { values: a } = parseArgs({
  options: { rubro: { type: 'string' }, crear: { type: 'boolean' }, confirmo: { type: 'boolean' } },
});

const NOMBRES = { barberia: 'Barbería Don Nico', consultorio: 'Consultorio Santa Fe', estetica: 'Estética Rosario' };

async function una(rubro) {
  const slug = `demo-${rubro}`;
  let t = await registry.getBySlug(slug);
  if (!t) {
    if (!a.crear) throw new Error(`No existe "${slug}": corré con --crear para crearla`);
    await provision.crearTenant({
      slug, nombre: `Demo Atiendex · ${NOMBRES[rubro]}`, plan: 'atx_equipo', producto: 'atiendex', rubro: 'servicios',
      branding: { nombre: NOMBRES[rubro], color_primario: '#E63946' },
      owner: { email: `${slug}@example.com`, password: crypto.randomBytes(24).toString('base64url'), name: 'Dueño demo' },
    });
    registry.invalidate();
    t = await registry.getBySlug(slug);
    console.log(`➕ ${slug}: cuenta creada`);
  }
  if (t.producto !== 'atiendex' || !t.modulos?.agenda) throw new Error(`"${slug}" existe pero no es una cuenta Atiendex: no la toco`);
  // Cuenta demo: no se factura ni cuenta como cliente (cobranzas, Estado del sistema, avisos)
  await require('../tenancy/control').getControlPool().query(
    "INSERT INTO facturacion_clientes (tenant_id, tipo_cuenta, no_facturar) VALUES (?, 'demo', 1) ON DUPLICATE KEY UPDATE tipo_cuenta = 'demo', no_facturar = 1", [t.id]);
  const r = await runWithTenant(t, () => demo.sembrar(rubro));
  console.log(`✅ ${slug}: ${r.servicios} servicios, ${r.profesionales} profesionales, ${r.clientes} clientes, ${r.turnos} turnos`);
}

async function main() {
  if (process.env.NODE_ENV === 'production' && !a.confirmo) throw new Error('NODE_ENV=production: agregá --confirmo');
  const rubros = a.rubro ? [a.rubro] : Object.keys(demo.DEMOS);
  for (const r of rubros) {
    if (!demo.DEMOS[r]) throw new Error(`No hay demo para "${r}" (${Object.keys(demo.DEMOS).join(', ')})`);
    await una(r);
  }
}

main()
  .catch((e) => { console.error('❌', e.message); process.exitCode = 1; })
  .finally(async () => { await require('../tenancy/pools').closeAll().catch(() => {}); await closeControlPool(); });
