#!/usr/bin/env node
/**
 * node scripts/roles-desde-rubro.js [--tenant <slug>]... [--dry-run]
 *
 * Una sola vez, después de la migración 018 (tabla roles): copia a la tabla `roles` los nombres de rol
 * que cada cuenta mostraba por su rubro o por Configuración > Textos (ej. "Asesor" en vez de "Vendedor"),
 * así nadie ve un nombre distinto al día siguiente del cambio.
 *   - Solo toca roles de sistema (ids 1 a 5) que todavía tienen el nombre por defecto: si el dueño ya
 *     renombró un rol en "Roles y permisos", se respeta.
 *   - Si dos roles quedarían con el mismo nombre (algunos rubros usan "Coordinación" para dos), el segundo
 *     queda como estaba.
 *   - Repetible: correrlo dos veces no cambia nada la segunda vez.
 * No borra nada. Lo que cambia queda en audit_log (accion rol_editar, actor sistema).
 */
require('../tenancy/env');
const { parseArgs } = require('util');
const mysql = require('mysql2/promise');
const registry = require('../tenancy/registry');
const rubros = require('../rubros');
const { DEFAULTS } = require('../services/roles');
const { getControlPool, closeControlPool } = require('../tenancy/control');

const { values: a } = parseArgs({ options: { tenant: { type: 'string', multiple: true }, 'dry-run': { type: 'boolean' } } });
const CLAVE_A_ID = { owner: 1, director: 2, gerente: 3, supervisor: 4, vendedor: 5 };
const NOMBRE_DEFAULT = Object.fromEntries(DEFAULTS.map((r) => [r.id, r.nombre]));

async function main() {
  registry.invalidate();
  let tenants = (await registry.listAll()).filter((t) => t.estado === 'activo' || t.estado === 'suspendido');
  if (a.tenant?.length) tenants = tenants.filter((t) => a.tenant.includes(t.slug));
  let total = 0;
  for (const t of tenants) {
    const conn = await mysql.createConnection({ uri: registry.dbUrlOf(t) });
    try {
      const [[hay]] = await conn.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'roles'");
      if (!Number(hay.n)) { console.log(`⏭️  [${t.slug}] sin tabla roles (falta la migración 018)`); continue; }
      const etiquetas = rubros.configCrm(t.config || {}).roles || {};
      const [filas] = await conn.query('SELECT id, nombre FROM roles');
      const usados = new Set(filas.map((f) => f.nombre.toLowerCase()));
      const cambios = [];
      for (const [clave, id] of Object.entries(CLAVE_A_ID)) {
        const nuevo = String(etiquetas[clave] || '').trim().slice(0, 40);
        const fila = filas.find((f) => Number(f.id) === id);
        if (!nuevo || !fila || fila.nombre !== NOMBRE_DEFAULT[id] || nuevo === fila.nombre) continue;
        if (usados.has(nuevo.toLowerCase())) continue;
        usados.delete(fila.nombre.toLowerCase());
        usados.add(nuevo.toLowerCase());
        cambios.push({ id, antes: fila.nombre, despues: nuevo });
      }
      if (!cambios.length) { console.log(`✅ [${t.slug}] nada que copiar`); continue; }
      console.log(`${a['dry-run'] ? '🔎' : '✏️ '} [${t.slug}] ${cambios.map((c) => `${c.antes} → ${c.despues}`).join(', ')}`);
      if (a['dry-run']) continue;
      for (const c of cambios) {
        await conn.query('UPDATE roles SET nombre = ? WHERE id = ? AND nombre = ?', [c.despues, c.id, c.antes]);
        await getControlPool().query(
          "INSERT INTO audit_log (tenant_id, actor_tipo, actor_id, actor_email, accion, detalle) VALUES (?, 'sistema', NULL, NULL, 'rol_editar', ?)",
          [t.id, JSON.stringify({ rol_id: c.id, antes: { nombre: c.antes }, despues: { nombre: c.despues }, motivo: 'nombre del rubro' })]);
        total++;
      }
    } catch (e) {
      console.error(`❌ [${t.slug}] ${e.message}`);
      process.exitCode = 1;
    } finally {
      await conn.end();
    }
  }
  console.log(`\n${total} nombres copiados${a['dry-run'] ? ' (dry-run)' : ''}`);
}

main()
  .catch((e) => { console.error('❌', e.message); process.exitCode = 1; })
  .finally(() => closeControlPool());
