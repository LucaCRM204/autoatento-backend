#!/usr/bin/env node
/**
 * npm run cobranzas:down -- --confirmo
 * Revierte las tablas de cobranzas de la base de control (control/cobranzas.down.sql).
 * Con COBRANZAS_SCHEMA=0 el server no las vuelve a crear al arrancar.
 */
require('../tenancy/env');
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const env = require('../tenancy/env');
if (!process.argv.includes('--confirmo')) { console.error('Borra las tablas y los datos de cobranzas. Hacé un backup y agregá --confirmo.'); process.exit(1); }
(async () => {
  const c = await mysql.createConnection({ uri: env.controlDbUrl(), multipleStatements: true });
  try {
    await c.query(fs.readFileSync(path.join(__dirname, '..', 'control', 'cobranzas.down.sql'), 'utf8'));
    console.log('Cobranzas revertidas. Para que no se vuelvan a crear: COBRANZAS_SCHEMA=0.');
  } finally { await c.end(); }
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
