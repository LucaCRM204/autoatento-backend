#!/usr/bin/env node
/**
 * ============================================
 * MIGRACIÓN DE UN CRM VIEJO A ALLUMA CRM (copia, no toca el origen)
 * ============================================
 *   node scripts/migrar-crm.js --perfil fiat --origen-var ORIGEN_URL --destino-var DESTINO_URL [--seco] [--forzar]
 *
 *   --perfil       fiat | peugeot | pergamino | goldplan | alra (scripts/lib/perfiles-crm.js)
 *   --origen-var   variable de entorno con la connection string del CRM viejo (se lee en una
 *                  transacción READ ONLY con snapshot consistente; nunca se escribe ni se imprime)
 *   --destino-var  variable con la connection string de la base del tenant nuevo, ya migrada
 *                  (todas las migraciones de la plataforma) y vacía o migrada antes desde el mismo origen
 *   --destino-slug en lugar de --destino-var (día del pase, con prod.sh): usa crm_<slug> en el servidor
 *                  de tenants de la plataforma; la crea si no existe y le aplica las migraciones.
 *                  No registra el tenant: eso es el pase (ver crms/PASE.md)
 *   --seco         solo compara y muestra lo que haría
 *   --forzar       sigue aunque el destino tenga usuarios que no vienen del origen
 *
 * Qué hace:
 *   1. Copia tabla por tabla las columnas que existen en los dos lados, con los mismos ids,
 *      por lotes, con INSERT ... ON DUPLICATE KEY UPDATE: se puede correr de nuevo sin duplicar
 *      (la segunda corrida actualiza lo que cambió en el origen y agrega lo nuevo).
 *   2. Usuarios: conserva el hash de la contraseña (entran con su clave de hoy), la jerarquía
 *      (reportsTo) y el rol: users.role viejo -> role_id (owner, admin=director, gerente, supervisor,
 *      vendedor, scoring, administración=cobranza, y roles propios como "Jefe de scoring").
 *      recibe_leads = 0 -> pausado_reparto = 1.
 *   3. Leads: sin scoring, rechazado_supervisor / rechazado_scoring -> perdido (como la 010);
 *      con scoring quedan en sus etapas protegidas. Marca forzada o default según el perfil.
 *   4. Crea las entradas de leads del perfil (desactivadas, con clave al azar que nadie conoce).
 *   5. Compara totales por tabla y leads por estado, y busca huérfanos. Sale con código 1 si
 *      algo no cierra.
 * No copia: schema_migrations, roles, backups (bk_*, *_backup_*, *_bkp_*), temporales (_*).
 */
const mysql = require('mysql2/promise');
const crypto = require('crypto');
const { PERFILES, NO_COPIAR } = require('./lib/perfiles-crm');
const roles = require('../services/roles');

const LOTE = 1000;
const q = (s) => '`' + String(s).replace(/`/g, '``') + '`';

function args() {
  const a = process.argv.slice(2);
  const o = { seco: a.includes('--seco'), forzar: a.includes('--forzar') };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--perfil') o.perfil = a[++i];
    if (a[i] === '--origen-var') o.origenVar = a[++i];
    if (a[i] === '--destino-var') o.destinoVar = a[++i];
    if (a[i] === '--destino-slug') o.destinoSlug = a[++i];
  }
  return o;
}

const ocultar = (msg) => String(msg || '').replace(/mysql:\/\/[^@\s]+@/g, 'mysql://***@');

async function conectar(url, { soloLectura = false } = {}) {
  const ssl = /localhost|127\.0\.0\.1|\.internal\b/.test(url) ? undefined : { rejectUnauthorized: false };
  const c = await mysql.createConnection({ uri: url, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, charset: 'utf8mb4', ssl, multipleStatements: false });
  await c.query("SET SESSION time_zone = '+00:00'");
  if (soloLectura) {
    await c.query('SET SESSION TRANSACTION READ ONLY');
    await c.query('START TRANSACTION READ ONLY, WITH CONSISTENT SNAPSHOT');
  }
  return c;
}

async function tablas(c) {
  const [r] = await c.query("SELECT TABLE_NAME n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'");
  return new Set(r.map((x) => x.n));
}

async function columnas(c, t) {
  const [r] = await c.query(
    `SELECT COLUMN_NAME c, DATA_TYPE tipo, CHARACTER_MAXIMUM_LENGTH len, COLUMN_KEY k, IS_NULLABLE nul, COLUMN_DEFAULT def FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND EXTRA NOT IN ('VIRTUAL GENERATED', 'STORED GENERATED') ORDER BY ORDINAL_POSITION`, [t]);
  return r;
}

async function clavePrimaria(c, t) {
  const [r] = await c.query(
    `SELECT COLUMN_NAME c FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY ORDINAL_POSITION`, [t]);
  return r.map((x) => x.c);
}

const contar = async (c, t, where = '1=1', p = []) => Number((await c.query(`SELECT COUNT(*) n FROM ${q(t)} WHERE ${where}`, p))[0][0].n);

/** Orden: usuarios primero (por las referencias), después el resto por nombre. */
const ORDEN = ['users', 'leads'];

async function main() {
  const o = args();
  const perfil = PERFILES[o.perfil];
  if (!perfil) throw new Error(`Perfil desconocido. Opciones: ${Object.keys(PERFILES).join(', ')}`);
  const urlO = process.env[o.origenVar || ''];
  let urlD = process.env[o.destinoVar || ''];
  if (!urlD && o.destinoSlug) {
    if (!/^[a-z0-9-]{2,40}$/.test(o.destinoSlug)) throw new Error('Slug inválido');
    const env = require('../tenancy/env');
    // En seco no se crea nada: la base tiene que existir
    urlD = o.seco ? env.withDatabase(env.tenantServerUrl(), `crm_${o.destinoSlug}`) : await require('../tenancy/provision').createTenantSchema(o.destinoSlug);
    if (!o.seco) {
      const m = await require('../tenancy/migrate').migrateDatabase(urlD);
      console.log(`  base crm_${o.destinoSlug}: ${m.aplicadas.length} migraciones aplicadas`);
    }
  }
  if (!urlO || !urlD) throw new Error('Faltan --origen-var y --destino-var / --destino-slug');
  if (urlO === urlD) throw new Error('Origen y destino son la misma base');

  console.log(`\n== Migración ${perfil.nombre} (${o.seco ? 'en seco' : 'copiando'}) ==`);
  const src = await conectar(urlO, { soloLectura: true });
  const dst = await conectar(urlD);
  const informe = { tablas: {}, problemas: [], avisos: [] };
  try {
    const tO = await tablas(src);
    const tD = await tablas(dst);
    if (!tD.has('schema_migrations') || !tD.has('roles') || !tD.has('entradas_leads')) throw new Error('El destino no tiene las migraciones de la plataforma (corré migrateDatabase antes)');

    // --- Chequeo del destino: vacío o con los mismos usuarios del origen ---
    const [uO] = await src.query('SELECT id, email FROM users');
    const [uD] = await dst.query('SELECT id, email FROM users');
    const porIdO = new Map(uO.map((u) => [String(u.id), String(u.email).toLowerCase()]));
    const ajenos = uD.filter((u) => porIdO.get(String(u.id)) !== String(u.email).toLowerCase());
    if (ajenos.length && !o.forzar) {
      throw new Error(`El destino tiene ${ajenos.length} usuario(s) que no vienen de este origen (ej. id ${ajenos[0].id}). ` +
        'Migrá a una base nueva (sin dueño provisionado) o usá --forzar si sabés lo que hacés.');
    }

    // --- Roles propios del perfil (ej. Jefe de scoring) ---
    for (const r of perfil.rolesPropios) {
      const [[existe]] = await dst.query('SELECT id FROM roles WHERE id = ?', [r.id]);
      if (!existe && !o.seco) {
        const [[{ orden }]] = await dst.query('SELECT COALESCE(MAX(orden), 0) + 1 AS orden FROM roles');
        await dst.query(
          'INSERT INTO roles (id, nombre, color, orden, activo, sistema, depende_de, alcance, recibe_leads, permisos) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?, ?)',
          [r.id, r.nombre, r.color, orden, r.depende_de, r.alcance, r.recibe_leads, JSON.stringify(roles.normalizarPermisos(r.permisos))]);
        console.log(`  rol propio creado: ${r.nombre} (#${r.id})`);
      }
    }
    const [rolesD] = await dst.query('SELECT * FROM roles');
    const rolPorId = new Map(rolesD.map((r) => [Number(r.id), roles.deFila ? roles.deFila(r) : r]));

    const copiar = [...tO].filter((t) => !NO_COPIAR.some((re) => re.test(t)));
    const sinDestino = copiar.filter((t) => !tD.has(t));
    if (sinDestino.length) informe.problemas.push(`Tablas del origen sin lugar en la plataforma: ${sinDestino.join(', ')}`);
    const ignoradas = [...tO].filter((t) => NO_COPIAR.some((re) => re.test(t)));
    if (ignoradas.length) informe.avisos.push(`No se copian (backups/temporales/plataforma): ${ignoradas.length} tablas`);
    const lista = copiar.filter((t) => tD.has(t)).sort((a, b) => {
      const ia = ORDEN.indexOf(a); const ib = ORDEN.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
    });

    // Antes de copiar: ningún texto del origen puede ser más largo que la columna de la plataforma
    const largos = [];
    for (const t of lista) {
      const cO = await columnas(src, t);
      const dMap = new Map((await columnas(dst, t)).map((c) => [c.c, c]));
      for (const c of cO) {
        const d = dMap.get(c.c);
        if (d && d.nul === 'NO' && d.def === null && c.nul === 'YES' && !d.k?.includes('PRI') && !(t === 'users' && c.c === 'role')) {
          const [[n]] = await src.query(`SELECT COUNT(*) n FROM ${q(t)} WHERE ${q(c.c)} IS NULL`);
          if (Number(n.n) > 0) largos.push(`${t}.${c.c} (${n.n} vacíos y la plataforma no acepta vacío)`);
        }
        if (!d || d.tipo === 'enum' || !d.len || !c.len || Number(d.len) >= Number(c.len)) continue;
        const [[m]] = await src.query(`SELECT MAX(CHAR_LENGTH(${q(c.c)})) m FROM ${q(t)}`);
        if (Number(m.m) > Number(d.len)) largos.push(`${t}.${c.c} (origen hasta ${m.m}, plataforma ${d.len})`);
      }
    }
    if (largos.length) {
      informe.problemas.push(`Datos que no entran en la plataforma: ${largos.join(', ')}`);
      if (!o.seco) throw new Error(`Hay datos que no entran en la plataforma: ${largos.join(', ')}. Ampliá esas columnas con una migración y volvé a correr.`);
    }

    if (!o.seco) await dst.query('SET SESSION FOREIGN_KEY_CHECKS = 0');
    for (const t of lista) {
      const cO = await columnas(src, t);
      const cD = await columnas(dst, t);
      const nombresD = new Set(cD.map((c) => c.c));
      const comunes = cO.map((c) => c.c).filter((c) => nombresD.has(c));
      const soloOrigen = cO.map((c) => c.c).filter((c) => !nombresD.has(c));
      const pk = await clavePrimaria(src, t);
      // Columnas que se calculan en la copia
      const extra = [];
      if (t === 'users') {
        extra.push('role_id');
        if (nombresD.has('pausado_reparto') && perfil.recibeLeads && cO.some((c) => c.c === 'recibe_leads')) extra.push('pausado_reparto');
      }
      const destinoCols = [...comunes.filter((c) => !extra.includes(c)), ...extra];
      const selectCols = [...new Set([...comunes, ...(t === 'users' && cO.some((c) => c.c === 'recibe_leads') ? ['recibe_leads'] : [])])];
      const nO = await contar(src, t);
      informe.tablas[t] = { origen: nO, soloOrigen };
      if (soloOrigen.length) {
        // Con datos: problema; vacías o descartables: aviso
        const conDatos = [];
        for (const c of soloOrigen) {
          if (t === 'users' && c === 'recibe_leads') continue;
          const n = await contar(src, t, `${q(c)} IS NOT NULL AND ${q(c)} <> ''`).catch(() => 1);
          if (n) conDatos.push(`${c} (${n})`);
        }
        if (conDatos.length) informe.problemas.push(`${t}: columnas con datos que la plataforma no tiene: ${conDatos.join(', ')}`);
      }
      if (o.seco || !nO) continue;

      const transformar = (fila) => {
        if (t === 'users') {
          const viejo = String(fila.role || '').toLowerCase();
          const rid = perfil.rolesOrigen[viejo] ?? roles.IDS.vendedor;
          if (!(viejo in perfil.rolesOrigen)) informe.avisos.push(`usuario ${fila.id}: rol "${fila.role}" desconocido -> vendedor`);
          fila.role_id = rid;
          const rol = rolPorId.get(Number(rid));
          if (!['owner', 'director', 'gerente', 'supervisor', 'vendedor'].includes(viejo)) fila.role = roles.legacyDe(rol);
          if (extra.includes('pausado_reparto')) fila.pausado_reparto = Number(fila.recibe_leads) === 0 ? 1 : 0;
        }
        if (t === 'leads') {
          if (!perfil.scoring && ['rechazado_supervisor', 'rechazado_scoring'].includes(fila.estado)) fila.estado = 'perdido';
          if (perfil.marca?.forzada) fila.marca = perfil.marca.forzada;
          else if (!fila.marca && perfil.marca?.default) fila.marca = perfil.marca.default;
        }
        return destinoCols.map((c) => {
          const v = fila[c];
          if (v !== null && typeof v === 'object' && !Buffer.isBuffer(v)) return JSON.stringify(v);
          return v === undefined ? null : v;
        });
      };

      const upd = destinoCols.filter((c) => !pk.includes(c)).map((c) => `${q(c)} = VALUES(${q(c)})`).join(', ') || `${q(destinoCols[0])} = ${q(destinoCols[0])}`;
      const insert = `INSERT INTO ${q(t)} (${destinoCols.map(q).join(', ')}) VALUES `;
      const fila1 = `(${destinoCols.map(() => '?').join(', ')})`;
      const numerica = pk.length === 1 && ['int', 'bigint', 'smallint', 'mediumint', 'tinyint'].includes(cO.find((c) => c.c === pk[0])?.tipo);
      let copiadas = 0;
      let ultimo = null;
      for (let off = 0; ; off += LOTE) {
        const sel = `SELECT ${selectCols.map(q).join(', ')} FROM ${q(t)}`;
        const [filas] = numerica
          ? await src.query(`${sel}${ultimo === null ? '' : ` WHERE ${q(pk[0])} > ?`} ORDER BY ${q(pk[0])} LIMIT ${LOTE}`, ultimo === null ? [] : [ultimo])
          : await src.query(`${sel} ORDER BY ${(pk.length ? pk : [selectCols[0]]).map(q).join(', ')} LIMIT ${LOTE} OFFSET ${off}`);
        if (!filas.length) break;
        const valores = filas.map(transformar);
        await dst.query(`${insert}${valores.map(() => fila1).join(', ')} ON DUPLICATE KEY UPDATE ${upd}`, valores.flat());
        copiadas += filas.length;
        if (numerica) ultimo = filas[filas.length - 1][pk[0]];
        if (filas.length < LOTE) break;
      }
      process.stdout.write(`  ${t}: ${copiadas}\n`);
    }
    if (!o.seco) await dst.query('SET SESSION FOREIGN_KEY_CHECKS = 1');

    // --- Entradas de leads del perfil ---
    // Si el código viejo apunta a usuarios que ya no existen en su base, la entrada queda en el reparto general
    // (desactivada, como todas) y se avisa para elegir el destino antes de activarla.
    const refs = (e) => [e.destino_usuario_id, e.respaldo_usuario_id, ...(e.destino_lista || []).map((x) => x.user_id)].filter(Boolean);
    const idsEntradas = [...new Set(perfil.entradas.flatMap(refs))];
    const existentes = new Set();
    if (idsEntradas.length) {
      const [ok] = await src.query(`SELECT id FROM users WHERE id IN (${idsEntradas.map(Number).join(',')})`);
      ok.forEach((u) => existentes.add(Number(u.id)));
    }
    const aRevisar = [];
    for (const e0 of perfil.entradas) {
      if (o.seco) break;
      const faltan = refs(e0).filter((id) => !existentes.has(Number(id)));
      const e = faltan.length
        ? { ...e0, destino_tipo: 'reparto', destino_usuario_id: null, destino_lista: null, respaldo_usuario_id: null }
        : e0;
      if (faltan.length) aRevisar.push(`${e0.slug} (#${faltan.join(', #')})`);
      const clave = crypto.randomBytes(24).toString('base64url'); // nadie la conoce: se genera otra en el pase
      await dst.query(
        `INSERT INTO entradas_leads (slug, nombre, activo, clave_hash, clave_pista, fuente, marca, forma_pago, destino_tipo, destino_usuario_id, destino_lista, respaldo_usuario_id, permite_asignado, dedupe_dias)
         VALUES (?, ?, 0, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE nombre = VALUES(nombre)`,
        [e.slug, e.nombre, e.publica ? null : crypto.createHash('sha256').update(clave).digest('hex'), e.fuente, e.marca || null, e.forma_pago || null,
          e.destino_tipo, e.destino_usuario_id || null, e.destino_lista ? JSON.stringify(e.destino_lista) : null, e.respaldo_usuario_id || null,
          e.permite_asignado ? 1 : 0, e.dedupe_dias || 0]);
    }
    if (perfil.entradas.length && !o.seco) console.log(`  entradas de leads: ${perfil.entradas.length} (desactivadas)`);
    if (aRevisar.length) {
      informe.avisos.push(`Entradas que en el CRM viejo apuntan a usuarios que ya no existen; quedan en el reparto general hasta elegir destino: ${aRevisar.join('; ')}`);
    }

    // --- Comparación ---
    console.log('\n  Tabla                         Origen    Destino');
    for (const t of lista) {
      const nD = await contar(dst, t);
      informe.tablas[t].destino = nD;
      const marca = o.seco ? '' : nD === informe.tablas[t].origen ? 'ok' : nD > informe.tablas[t].origen ? `+${nD - informe.tablas[t].origen} (creados en el destino)` : 'FALTAN';
      if (!o.seco && nD < informe.tablas[t].origen) informe.problemas.push(`${t}: faltan ${informe.tablas[t].origen - nD} filas`);
      console.log(`  ${t.padEnd(28)} ${String(informe.tablas[t].origen).padStart(8)} ${String(nD).padStart(10)}  ${marca}`);
    }
    if (!o.seco && tO.has('leads')) {
      const [eO] = await src.query('SELECT estado, COUNT(*) n FROM leads GROUP BY estado');
      const [eD] = await dst.query('SELECT estado, COUNT(*) n FROM leads GROUP BY estado');
      const esperado = new Map();
      for (const r of eO) {
        const e = !perfil.scoring && ['rechazado_supervisor', 'rechazado_scoring'].includes(r.estado) ? 'perdido' : r.estado;
        esperado.set(e, (esperado.get(e) || 0) + Number(r.n));
      }
      const real = new Map(eD.map((r) => [r.estado, Number(r.n)]));
      console.log('\n  Leads por estado (origen ajustado -> destino):');
      for (const [e, n] of [...esperado].sort((a, b) => b[1] - a[1])) {
        const d = real.get(e) || 0;
        console.log(`    ${String(e).padEnd(24)} ${String(n).padStart(7)} ${String(d).padStart(7)} ${d >= n ? 'ok' : 'FALTAN'}`);
        if (d < n) informe.problemas.push(`leads en "${e}": faltan ${n - d}`);
      }
      const [uRol] = await dst.query('SELECT r.nombre, COUNT(*) n FROM users u LEFT JOIN roles r ON r.id = u.role_id GROUP BY r.nombre ORDER BY n DESC');
      console.log(`\n  Usuarios por rol: ${uRol.map((r) => `${r.nombre || 'SIN ROL'} ${r.n}`).join(', ')}`);
      if (uRol.some((r) => !r.nombre)) informe.problemas.push('Hay usuarios sin rol');
      const [[{ n: sinHash }]] = await dst.query("SELECT COUNT(*) n FROM users WHERE password IS NULL OR password NOT LIKE '$2%'");
      if (Number(sinHash)) informe.avisos.push(`${sinHash} usuario(s) sin hash bcrypt (no van a poder entrar con clave: mandarles un link)`);
    }
    // Huérfanos (en el destino)
    const huerfanos = [
      ['leads.assigned_to', 'SELECT COUNT(*) n FROM leads l WHERE l.assigned_to IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = l.assigned_to)'],
      ['users.reportsTo', 'SELECT COUNT(*) n FROM users a WHERE a.reportsTo IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = a.reportsTo)'],
      ['lead_history.lead_id', 'SELECT COUNT(*) n FROM lead_history h WHERE NOT EXISTS (SELECT 1 FROM leads l WHERE l.id = h.lead_id)'],
      ['notas_internas.lead_id', 'SELECT COUNT(*) n FROM notas_internas x WHERE NOT EXISTS (SELECT 1 FROM leads l WHERE l.id = x.lead_id)'],
      ['recordatorios.lead_id', 'SELECT COUNT(*) n FROM recordatorios x WHERE NOT EXISTS (SELECT 1 FROM leads l WHERE l.id = x.lead_id)'],
      ['tareas_asignadas.lead_id', 'SELECT COUNT(*) n FROM tareas_asignadas x WHERE x.lead_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.id = x.lead_id)'],
      ['ventas_scoring.lead_id', 'SELECT COUNT(*) n FROM ventas_scoring x WHERE NOT EXISTS (SELECT 1 FROM leads l WHERE l.id = x.lead_id)'],
    ];
    if (!o.seco) {
      const res = [];
      for (const [nombre, sql] of huerfanos) {
        const n = Number((await dst.query(sql).catch(() => [[{ n: 0 }]]))[0][0].n);
        if (n) res.push(`${nombre}: ${n}`);
      }
      if (res.length) informe.avisos.push(`Referencias sueltas (ya venían así del origen o apuntan a borrados): ${res.join(', ')}`);
    }

    console.log('\n  Config sugerida del tenant (sin secretos):');
    console.log(`    modulos: ${JSON.stringify(perfil.modulos)}`);
    console.log(`    config:  ${JSON.stringify(perfil.config)}`);
    if (tO.has('leads')) {
      const [f] = await src.query('SELECT fuente, COUNT(*) n FROM leads GROUP BY fuente ORDER BY n DESC LIMIT 30');
      console.log(`    fuentes usadas: ${f.map((x) => `${x.fuente} (${x.n})`).join(', ')}`);
    }
    for (const a of [...new Set(informe.avisos)].slice(0, 30)) console.log(`  aviso: ${a}`);
    for (const p of informe.problemas) console.log(`  PROBLEMA: ${p}`);
    console.log(informe.problemas.length ? '\n✖ La migración tiene diferencias (ver arriba)' : `\n✔ ${o.seco ? 'Revisión' : 'Migración'} sin diferencias`);
    await src.query('COMMIT');
    process.exitCode = informe.problemas.length ? 1 : 0;
  } finally {
    await src.end().catch(() => {});
    await dst.end().catch(() => {});
  }
}

main().catch((e) => {
  console.error('ERROR:', ocultar(e.message));
  process.exitCode = 2;
});
