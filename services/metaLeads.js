/**
 * ============================================
 * FORMULARIOS DE META (Lead Ads) — por tenant y detrás de una bandera
 * ============================================
 * Meta avisa cada formulario completado al webhook único de Sando Call
 * (POST /api/meta/leadgen, routes/metaWebhook.js) con { leadgen_id, page_id,
 * form_id, ad_id }. Con eso:
 *   1. se busca el tenant que tiene esa página conectada y la bandera
 *      tenants.config.meta.activo prendida (si no, se ignora: no rompe nada);
 *   2. se piden a la Graph API los campos del formulario, ad_id, ad_name,
 *      adset_name, campaign_name y form_id, y la creatividad del anuncio
 *      (miniatura, título y texto) con el token de la página del tenant
 *      (tenants.config.meta_page_token, cifrado con TENANT_DB_KEY);
 *   3. se crea el lead con el reparto de siempre y "De dónde vino" completo.
 * Un mismo leadgen_id no crea dos leads (Meta reintenta).
 *
 * META_GRAPH_URL permite apuntar a un servidor falso en los tests.
 */
const pool = require('../db');
const registry = require('../tenancy/registry');
const { runWithTenant } = require('../tenancy/context');
const { crmTenant, resolverMarca } = require('../tenancy/settings');
const { fuenteEntrada } = require('../rubros');
const acceso = require('./acceso');
const asignacion = require('./asignacion');
const origen = require('./origen');

const GRAPH = () => (process.env.META_GRAPH_URL || 'https://graph.facebook.com/v21.0').replace(/\/+$/, '');

class ErrorGraph extends Error {}

async function graph(ruta, token, params = {}, { metodo = 'GET' } = {}) {
  const url = new URL(`${GRAPH()}/${String(ruta).replace(/^\/+/, '')}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('access_token', token);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10000);
  try {
    const r = await fetch(url, { method: metodo, signal: ctrl.signal });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.error) {
      const e = new ErrorGraph(data.error?.message || `Meta respondió ${r.status}`);
      e.codigo = data.error?.code;
      throw e;
    }
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new ErrorGraph('Meta no respondió a tiempo');
    throw e;
  } finally {
    clearTimeout(t);
  }
}

/** "Probar conexión": nombre de la página y si está suscripta al webhook de leads. */
async function probarConexion(pageId, token) {
  const pagina = await graph(pageId, token, { fields: 'id,name' });
  let suscripta = null;
  try {
    const s = await graph(`${pageId}/subscribed_apps`, token);
    suscripta = (s.data || []).some((a) => (a.subscribed_fields || []).includes('leadgen'));
  } catch { suscripta = null; }
  return { page_id: pagina.id, page_name: pagina.name, suscripta };
}

/** Suscribe la página al campo leadgen de la app (hace falta para que Meta mande los formularios). */
async function suscribirPagina(pageId, token) {
  return graph(`${pageId}/subscribed_apps`, token, { subscribed_fields: 'leadgen' }, { metodo: 'POST' });
}

/** Tenant activo con esa página conectada y la bandera prendida. */
async function tenantDePagina(pageId) {
  const lista = await registry.listActive();
  return lista.find((t) => t.config?.meta?.activo === true && String(t.config.meta.page_id || '') === String(pageId)) || null;
}

const valor = (campos, ...nombres) => {
  for (const n of nombres) {
    const c = campos.find((x) => String(x.name || '').toLowerCase() === n);
    if (c && Array.isArray(c.values) && c.values.length) return String(c.values[0]).trim();
  }
  return null;
};

/** Creatividad del anuncio (puede fallar si el token no tiene ads_read: el lead se crea igual). */
async function creatividad(adId, token) {
  if (!adId) return {};
  try {
    const ad = await graph(adId, token, { fields: 'name,creative{title,body,thumbnail_url,image_url,effective_object_story_id,instagram_permalink_url}' });
    const c = ad.creative || {};
    const historia = c.effective_object_story_id ? `https://www.facebook.com/${c.effective_object_story_id}` : null;
    return {
      ad_name: ad.name || null,
      titulo: c.title || null,
      texto: c.body || null,
      media_type: 'image',
      media_url: c.image_url || null,
      thumbnail_url: c.thumbnail_url || c.image_url || null,
      source_url: c.instagram_permalink_url || historia,
    };
  } catch (e) {
    console.warn(`[meta] creatividad del anuncio ${adId}: ${e.message}`);
    return {};
  }
}

/** Procesa un aviso de formulario (dentro del tenant). Devuelve { lead_id, duplicado }. */
async function crearLeadDeFormulario(valorWebhook, token) {
  const leadgenId = String(valorWebhook.leadgen_id || '');
  if (!/^\d{3,30}$/.test(leadgenId)) throw new Error('leadgen_id inválido');
  const [[ya]] = await pool.execute('SELECT lead_id FROM lead_origen WHERE leadgen_id = ?', [leadgenId]);
  if (ya) return { lead_id: ya.lead_id, duplicado: true };

  const datos = await graph(leadgenId, token, {
    fields: 'field_data,created_time,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,platform',
  });
  const campos = Array.isArray(datos.field_data) ? datos.field_data : [];
  let formName = null;
  const formId = datos.form_id || valorWebhook.form_id || null;
  if (formId) {
    try { formName = (await graph(formId, token, { fields: 'name' })).name || null; } catch { formName = null; }
  }
  const adId = datos.ad_id || valorWebhook.ad_id || null;
  const creativo = await creatividad(adId, token);

  const nombre = valor(campos, 'full_name', 'nombre', 'nombre_completo')
    || [valor(campos, 'first_name', 'nombre'), valor(campos, 'last_name', 'apellido')].filter(Boolean).join(' ')
    || 'Lead de Meta';
  const telefono = valor(campos, 'phone_number', 'telefono', 'teléfono', 'celular', 'whatsapp');
  const email = valor(campos, 'email', 'correo');
  const conocidos = new Set(['full_name', 'first_name', 'last_name', 'phone_number', 'email']);
  const otras = campos.filter((c) => !conocidos.has(String(c.name || '').toLowerCase()))
    .map((c) => `${String(c.name).replace(/_/g, ' ')}: ${(c.values || []).join(', ')}`);
  const notas = [email ? `Mail: ${email}` : null, ...otras, `Formulario de Meta${formName ? ` "${formName}"` : ''}`].filter(Boolean).join('\n');

  const crm = crmTenant();
  const fuente = (crm.fuentes || []).some((f) => f.key === 'facebook') ? 'facebook' : fuenteEntrada(crm, 'formulario');
  const { userId } = await asignacion.elegirConRespaldo({ fuente: 'meta-leadgen' });
  const [r] = await pool.execute(
    `INSERT INTO leads (nombre, telefono, modelo, marca, formaPago, estado, fuente, notas, assigned_to, created_at, assigned_at, es_prueba)
     VALUES (?, ?, ?, ?, ?, 'nuevo', ?, ?, ?, NOW(), ${userId ? 'NOW()' : 'NULL'}, ?)`,
    [nombre.slice(0, 120), telefono, 'Consultar', resolverMarca(undefined), crm.rubro === 'concesionaria' ? 'Consultar' : null, fuente, notas, userId || null,
      require('./prueba').flag(telefono)]);
  const leadId = r.insertId;

  await origen.guardar(leadId, {
    canal: 'formulario_meta',
    leadgen_id: leadgenId,
    page_id: String(valorWebhook.page_id || '') || null,
    form_id: formId, form_name: formName,
    ad_id: adId,
    adset_id: datos.adset_id || valorWebhook.adgroup_id || null, adset_name: datos.adset_name || null,
    campaign_id: datos.campaign_id || null, campaign_name: datos.campaign_name || null,
    ...creativo,
    ad_name: datos.ad_name || creativo.ad_name || null,
    formulario: campos,
  });

  const [[lead]] = await pool.execute('SELECT * FROM leads WHERE id = ?', [leadId]);
  if (lead) {
    await acceso.emitLead('lead:created', lead);
    await asignacion.notificarAsignado(lead, 'formulario de Meta');
  }
  return { lead_id: leadId, duplicado: false };
}

/** Un evento del webhook (entry[].changes[] con field "leadgen"). Nunca tira: loguea. */
async function procesarCambio(valorWebhook) {
  const pageId = String(valorWebhook?.page_id || '');
  const tenant = await tenantDePagina(pageId);
  if (!tenant) {
    console.warn(`[meta] formulario de la página ${pageId || '?'}: ningún tenant la tiene conectada y activa, se ignora`);
    return { ignorado: true };
  }
  const token = registry.secretsOf(tenant).meta_page_token;
  if (!token) {
    console.warn(`[meta] ${tenant.slug}: falta el token de la página, se ignora el formulario`);
    return { ignorado: true };
  }
  return new Promise((resolve) => {
    runWithTenant(tenant, async () => {
      try {
        const r = await crearLeadDeFormulario(valorWebhook, token);
        console.log(`[meta] ${tenant.slug}: formulario ${valorWebhook.leadgen_id} -> lead #${r.lead_id}${r.duplicado ? ' (ya estaba)' : ''}`);
        resolve(r);
      } catch (e) {
        console.error(`[meta] ${tenant.slug}: formulario ${valorWebhook.leadgen_id}: ${e.message}`);
        resolve({ error: e.message });
      }
    });
  });
}

module.exports = { graph, probarConexion, suscribirPagina, tenantDePagina, procesarCambio, crearLeadDeFormulario, ErrorGraph };
