#!/usr/bin/env node
/**
 * npm run conversaciones:migrar [-- --mes YYYY-MM] [--dry-run]
 *
 * Pasa los contadores al modelo por CONVERSACIONES: para cada tenant activo,
 * cuenta los contactos distintos que el bot atendió en el mes (mensajes que
 * mandó el bot en wa_messages) y los carga en conversaciones_mes. Idempotente
 * (INSERT IGNORE): se puede correr más de una vez. Las respuestas de IA del mes
 * (uso_ia) quedan como estaban, para el costo.
 */
require('../tenancy/env');
const { parseArgs } = require('util');
const mysql = require('mysql2/promise');
const registry = require('../tenancy/registry');
const { getControlPool, closeControlPool } = require('../tenancy/control');
const { contactoDe } = require('../services/conversaciones');
const { mesAR } = require('../services/cobranzas/util');

const { values: a } = parseArgs({ options: { mes: { type: 'string' }, 'dry-run': { type: 'boolean' } } });
const mes = a.mes || mesAR();
if (!/^\d{4}-\d{2}$/.test(mes)) throw new Error('--mes YYYY-MM');

(async () => {
  const [y, m] = mes.split('-').map(Number);
  // Mes calendario de Argentina (UTC-3) en UTC
  const desde = new Date(Date.UTC(y, m - 1, 1, 3)).toISOString().slice(0, 19).replace('T', ' ');
  const hasta = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1, 3)).toISOString().slice(0, 19).replace('T', ' ');
  let total = 0;
  for (const t of await registry.listActive()) {
    let c;
    try {
      c = await mysql.createConnection({ uri: registry.dbUrlOf(t), timezone: 'Z' });
      const [rows] = await c.query(
        "SELECT DISTINCT phone FROM wa_messages WHERE direction = 'out' AND sent_by = 'bot' AND created_at >= ? AND created_at < ? AND phone IS NOT NULL", [desde, hasta]);
      const contactos = [...new Set(rows.map((r) => contactoDe(t.id, r.phone)).filter(Boolean))];
      if (!a['dry-run']) {
        for (const k of contactos) await getControlPool().execute('INSERT IGNORE INTO conversaciones_mes (tenant_id, mes, contacto) VALUES (?, ?, ?)', [t.id, mes, k]);
      }
      total += contactos.length;
      console.log(`${t.slug}: ${contactos.length} conversación(es) en ${mes}${a['dry-run'] ? ' (dry-run)' : ''}`);
    } catch (e) {
      console.error(`${t.slug}: ${e.message}`);
    } finally {
      await c?.end().catch(() => {});
    }
  }
  console.log(`Total: ${total}`);
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => closeControlPool());
