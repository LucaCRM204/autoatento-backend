#!/usr/bin/env node
/**
 * Crea vacíos los CRMs de Alluma (fiat, peugeot, pergamino, motos, goldplan, alra) en <slug>.<dominio base>,
 * con sus marcas, módulos, roles y logo, y el dueño. No carga datos ni entradas de leads, y no conecta bots.
 *   node scripts/crear-crms-alluma.js --owner <usuario> --nombre "Nombre" [--dominio crmalluma.com.ar] [--solo a,b] [--prefijo x-] [--seco]
 * El dueño nace con una clave al azar que nadie conoce: la elige con un link (Panel > CRM > Usuarios).
 * Se puede correr de nuevo: el que ya existe no se toca.
 */
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const provision = require('../tenancy/provision');
const { getControlPool, closeControlPool } = require('../tenancy/control');
const { auditarSistema } = require('../superadmin/audit');
const roles = require('../services/roles');
const { PERFILES } = require('./lib/perfiles-crm');

const ORDEN = ['fiat', 'peugeot', 'pergamino', 'motos', 'goldplan', 'alra'];
const INICIALES = { fiat: 'FI', peugeot: 'PE', pergamino: 'PG', motos: 'MO', goldplan: 'GP', alra: 'AL' };
const arg = (n, d = null) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };

/** Monograma con el estilo de la plataforma (los CRMs viejos no tienen logo propio). */
const logo = (t) => `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0B1F4B"/><stop offset="1" stop-color="#1E6BFF"/></linearGradient></defs><rect width="64" height="64" rx="15" fill="url(#g)"/><text x="32" y="42" text-anchor="middle" font-family="Inter,Segoe UI,Arial,sans-serif" font-weight="800" font-size="28" letter-spacing="-1" fill="#fff">${t}</text></svg>`).toString('base64')}`;

async function crear(slugBase, { owner, nombre, dominio, prefijo = '' }) {
  const p = PERFILES[slugBase];
  const slug = `${prefijo}${slugBase}`;
  const [[ya]] = await getControlPool().execute('SELECT id FROM tenants WHERE slug = ?', [slug]);
  if (ya) return { slug, id: ya.id, creado: false };
  const { dist_excluidos, sheet_fuentes, ...config } = p.config; // ids y fuentes del CRM viejo: no valen acá
  const r = await provision.crearTenant({
    slug, nombre: p.nombre, plan: 'crm', producto: 'crm', rubro: 'concesionaria', dominios: dominio ? [`${slug}.${dominio}`] : [],
    modulos: { agente_ia: false, analytics: true, scoring: false, multi_marca: false, agenda: false, llamador: false, ...p.modulos },
    branding: { nombre: p.nombre, color_primario: '#0057FF', logo_url: logo(INICIALES[slugBase]) }, config,
    owner: { email: owner, name: nombre, password: crypto.randomBytes(32).toString('base64url') },
  });
  const [[row]] = await getControlPool().execute('SELECT db_url_cifrada FROM tenants WHERE id = ?', [r.id]);
  const c = await mysql.createConnection({ uri: require('../tenancy/crypto').decrypt(row.db_url_cifrada) });
  try {
    for (const x of p.rolesPropios) {
      const [[{ orden }]] = await c.query('SELECT COALESCE(MAX(orden), 0) + 1 AS orden FROM roles');
      await c.query('INSERT INTO roles (id, nombre, color, orden, activo, sistema, depende_de, alcance, recibe_leads, permisos) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?, ?)',
        [x.id, x.nombre, x.color, orden, x.depende_de, x.alcance, x.recibe_leads, JSON.stringify(roles.normalizarPermisos(x.permisos))]);
    }
  } finally { await c.end(); }
  await auditarSistema('crear_tenant', r.id, { slug, origen: 'crear-crms-alluma', vacio: true });
  return { slug, id: r.id, creado: true };
}

module.exports = { crear, ORDEN };

if (require.main === module) {
  (async () => {
    const owner = arg('owner'); const nombre = arg('nombre', 'Dueño'); const dominio = arg('dominio');
    const solo = arg('solo') ? arg('solo').split(',') : ORDEN;
    if (!owner) throw new Error('Falta --owner');
    for (const s of solo) {
      if (!ORDEN.includes(s)) throw new Error(`CRM desconocido: ${s}`);
      if (process.argv.includes('--seco')) { console.log(`${s}: ${PERFILES[s].nombre} · marcas ${PERFILES[s].config.marcas.join(', ')} · ${dominio ? `${s}.${dominio}` : 'sin dominio'}`); continue; }
      const r = await crear(s, { owner, nombre, dominio, prefijo: arg('prefijo', '') });
      console.log(`${r.slug}: ${r.creado ? 'creado' : 'ya existía'} (#${r.id})`);
    }
  })().catch((e) => { console.error('ERROR:', e.message.replace(/mysql:\/\/[^@\s]+@/g, 'mysql://***@')); process.exitCode = 1; }).finally(() => closeControlPool());
}
