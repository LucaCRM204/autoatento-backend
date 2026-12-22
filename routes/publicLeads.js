/**
 * POST /api/public/leads/:slug — leads desde una web (landing, formulario
 * propio del cliente), SIN login.
 *
 * Body (JSON):
 *   nombre     (obligatorio)
 *   negocio, rubro, ciudad, necesidad, origen ("landing"), fecha
 *   telefono, email  (opcionales; conviene pedirlos en el formulario)
 *   canal      canal de marketing que calculó la página (google-ads, meta-ads, meta,
 *              google-organico, referido, directo o el utm_source) -> leads.canal_ref
 *   utm_source, utm_medium, utm_campaign, utm_content, utm_term, gclid, fbclid,
 *   referrer, pagina_entrada (o landing_url con la URL completa)
 *              -> lead_origen ("De dónde vino" en la ficha). Si falta `canal`, se
 *              deduce de esos datos con las mismas reglas que la página.
 *   website    campo trampa (honeypot): va oculto en el formulario. Si viene
 *              con algo, es un bot: se responde igual que si hubiera salido
 *              bien, pero no se guarda nada.
 *
 * Protección (no hay login):
 *   - rate limit por IP: PUBLIC_LEADS_POR_MINUTO (5) y PUBLIC_LEADS_POR_HORA (20);
 *   - tope por tenant: PUBLIC_LEADS_TENANT_POR_HORA (200);
 *   - el mismo envío repetido en 10 minutos (doble click) no se duplica;
 *   - CORS: el preflight (OPTIONS) lo responde el CORS global de server.js con
 *     la lista de CORS_ORIGINS (+ APP_URL y dominios de tenants). La web que
 *     llame desde el navegador tiene que estar en esa lista.
 *   - un tenant puede apagarlo con config.leads_publicos = false.
 *
 * Dónde queda cada dato: los campos del rubro que existan (empresa,
 * rubro_cliente, email, zona...) y el resto en las notas del lead, completo.
 * Se asigna igual que los formularios de Zapier (round-robin entre vendedores
 * activos); si el tenant no tiene vendedores, al dueño.
 */
const express = require('express');
const pool = require('../db');
const { findTenant } = require('../tenancy/middleware');
const { runWithTenant } = require('../tenancy/context');
const acceso = require('../services/acceso');
const { crmTenant, resolverMarca } = require('../tenancy/settings');
const { fuenteEntrada } = require('../rubros');
const camposLead = require('../utils/camposLead');
const { asignarVendedor } = require('./webhooks');
const origen = require('../services/origen');

const router = express.Router();

// ---------- rate limit en memoria (el backend corre con 1 réplica) ----------
function limitador(ventanaMs, max) {
  const hits = new Map();
  const t = setInterval(() => {
    const ahora = Date.now();
    for (const [k, h] of hits) if (ahora - h.desde >= ventanaMs) hits.delete(k);
  }, Math.min(ventanaMs, 60_000));
  t.unref();
  /** Cuenta un intento. Devuelve 0 si pasa, o los segundos a esperar. */
  return (key) => {
    const ahora = Date.now();
    let h = hits.get(key);
    if (!h || ahora - h.desde >= ventanaMs) {
      h = { n: 0, desde: ahora };
      hits.set(key, h);
    }
    h.n += 1;
    return h.n <= max ? 0 : Math.max(1, Math.ceil((h.desde + ventanaMs - ahora) / 1000));
  };
}
const entero = (v, d) => (Number.parseInt(v, 10) > 0 ? Number.parseInt(v, 10) : d);
const porMinuto = limitador(60_000, entero(process.env.PUBLIC_LEADS_POR_MINUTO, 5));
const porHora = limitador(3_600_000, entero(process.env.PUBLIC_LEADS_POR_HORA, 20));
const porTenant = limitador(3_600_000, entero(process.env.PUBLIC_LEADS_TENANT_POR_HORA, 200));

// ---------- limpieza de datos ----------
const LARGOS = { nombre: 120, negocio: 150, rubro: 100, ciudad: 100, necesidad: 2000, origen: 60, fecha: 40, telefono: 40, email: 150 };
function texto(v, max) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  return String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TEL_RE = /^[+\d][\d\s()+-]{5,}$/;

/** URL de la página donde entró: landing_url completa, o pagina_entrada ("/precios") + el Origin del navegador. */
function paginaDeEntrada(body, origin) {
  const completa = texto(body.landing_url || body.pagina || body.page_url, 2000);
  if (completa) return completa;
  const p = texto(body.pagina_entrada, 1000);
  if (!p) return null;
  return p.startsWith('/') && /^https?:\/\/[^/\s]+$/.test(String(origin || '')) ? `${origin}${p}` : p;
}

const OK = { ok: true, mensaje: '¡Gracias! Te contactamos a la brevedad.' };

function demasiados(res, segundos) {
  res.set('Retry-After', String(segundos));
  return res.status(429).json({ ok: false, error: 'Demasiados envíos, probá de nuevo en un rato' });
}

router.post('/:slug', async (req, res) => {
  const ip = req.ip || 'sin-ip';
  const espera = porMinuto(ip) || porHora(ip);
  if (espera) return demasiados(res, espera);

  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  // Honeypot: un humano no lo ve ni lo completa
  if (texto(body.website, 500)) {
    console.warn(`[public-leads] ${req.params.slug}: honeypot completado, descartado (ip ${ip})`);
    return res.status(201).json(OK);
  }

  const d = Object.fromEntries(Object.entries(LARGOS).map(([k, max]) => [k, texto(body[k], max)]));
  if (d.nombre.length < 2) return res.status(400).json({ ok: false, error: 'Falta el nombre' });
  if (d.email && !EMAIL_RE.test(d.email)) return res.status(400).json({ ok: false, error: 'El email no es válido' });
  if (d.telefono && !TEL_RE.test(d.telefono)) return res.status(400).json({ ok: false, error: 'El teléfono no es válido' });

  let tenant;
  try {
    tenant = await findTenant(String(req.params.slug || '').toLowerCase());
  } catch (e) {
    console.error('[public-leads] tenant:', e.message);
    return res.status(503).json({ ok: false, error: 'No se pudo recibir el formulario, probá de nuevo' });
  }
  if (!tenant || tenant.estado === 'baja' || tenant.config?.leads_publicos === false) {
    return res.status(404).json({ ok: false, error: 'Formulario inexistente' });
  }
  if (tenant.estado !== 'activo') return res.status(403).json({ ok: false, error: 'Este formulario no está disponible' });
  const esperaTenant = porTenant(tenant.slug);
  if (esperaTenant) return demasiados(res, esperaTenant);

  runWithTenant(tenant, async () => {
    try {
      const lead = await crearLead(d);
      if (!lead) return res.status(201).json(OK); // repetido: ya estaba
      // UTM, fbclid, gclid, campaña/anuncio y canal (si la web los manda): "De dónde vino" en la ficha
      await origen.guardar(lead.id, {
        canal: 'web', ...origen.datosUtm({ ...body, landing_url: paginaDeEntrada(body, req.get('origin')) }), ...origen.datosCampania(body),
        ref_canal: typeof body.canal === 'string' ? body.canal : null,
      })
        .catch((e) => console.warn(`[public-leads] origen lead #${lead.id}: ${e.message}`));
      acceso.emitLead('lead:created', lead);
      if (lead.assigned_to) {
        acceso.emitNotificacion({
          id: `lead-${lead.id}-${Date.now()}`,
          type: 'lead_created',
          title: 'Nuevo lead desde la web',
          message: `${lead.nombre} - ${lead.modelo || 'Sin detalle'}`,
          timestamp: new Date().toISOString(),
          read: false,
          severity: 'info',
          leadId: lead.id,
          targetUserId: lead.assigned_to,
        });
      }
      console.log(`[public-leads] ${tenant.slug}: lead #${lead.id} (${lead.fuente}) -> usuario ${lead.assigned_to ?? 'sin asignar'}`);
      res.status(201).json(OK);
    } catch (e) {
      console.error(`[public-leads] ${tenant.slug}:`, e.message);
      res.status(500).json({ ok: false, error: 'No se pudo recibir el formulario, probá de nuevo' });
    }
  });
});

/** Arma e inserta el lead. Devuelve null si es un reenvío del mismo formulario. */
async function crearLead(d) {
  const crm = crmTenant();
  const defs = new Map((crm.campos || []).filter((c) => !c.columna).map((c) => [c.key, c]));
  const campos = {};
  const notas = [];
  const poner = (keys, valor, etiqueta) => {
    if (!valor) return;
    const def = keys.map((k) => defs.get(k)).find(Boolean);
    if (def) {
      try {
        const v = camposLead.normalizarValor(def, valor);
        if (v !== undefined) {
          campos[def.key] = v;
          return;
        }
      } catch { /* valor que no encaja en el campo: va a las notas */ }
    }
    notas.push(`${etiqueta}: ${valor}`);
  };
  poner(['empresa', 'negocio'], d.negocio, 'Negocio');
  poner(['rubro_cliente', 'rubro'], d.rubro, 'Rubro');
  poner(['ciudad', 'localidad', 'zona'], d.ciudad, 'Ciudad');
  poner(['email'], d.email, 'Email');
  if (d.necesidad) notas.push(`Necesidad: ${d.necesidad}`);
  notas.push(`Formulario web${d.origen ? ` (${d.origen})` : ''}${d.fecha ? ` · enviado ${d.fecha}` : ''}`);
  const textoNotas = notas.join('\n');

  // Doble click / reenvío: mismo nombre y mismas notas en los últimos 10 minutos
  const [[dup]] = await pool.execute(
    'SELECT id FROM leads WHERE nombre = ? AND notas = ? AND created_at > NOW() - INTERVAL 10 MINUTE LIMIT 1',
    [d.nombre, textoNotas]);
  if (dup) return null;

  const fuentes = (crm.fuentes || []).map((f) => f.key);
  const origen = d.origen.toLowerCase();
  const fuente = fuentes.includes(origen) ? origen
    : ['landing', 'web', 'sitio', 'website'].includes(origen) && fuentes.includes('web') ? 'web'
      : fuenteEntrada(crm, 'formulario');

  let asignado = await asignarVendedor(null, 'formulario-web');
  if (!asignado) {
    const [[jefe]] = await pool.execute(
      `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE u.active = 1 AND (u.role_id = 1 OR r.alcance IN ('todos','equipo'))
        ORDER BY ${require('../services/roles').SQL_ORDEN_RESPONSABLE('u')} LIMIT 1`);
    asignado = jefe?.id || null;
  }

  const modelo = d.necesidad ? d.necesidad.replace(/\s+/g, ' ').slice(0, 120) : 'Consultar';
  const [r] = await pool.execute(
    `INSERT INTO leads
      (nombre, telefono, modelo, marca, formaPago, estado, fuente, notas, campos, assigned_to, created_at, assigned_at, es_prueba)
     VALUES (?, ?, ?, ?, ?, 'nuevo', ?, ?, ?, ?, NOW(), ${asignado ? 'NOW()' : 'NULL'}, ?)`,
    [
      d.nombre,
      d.telefono || null,
      modelo,
      resolverMarca(undefined),
      crm.rubro === 'concesionaria' ? 'Consultar' : null,
      fuente,
      textoNotas,
      Object.keys(campos).length ? JSON.stringify(campos) : null,
      asignado,
      require('../services/prueba').flag(d.telefono),
    ]);
  const [[lead]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [r.insertId]);
  return lead || null;
}

module.exports = router;
