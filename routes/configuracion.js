/**
 * ============================================
 * CONFIGURACIÓN DEL CRM (/api/configuracion)
 * ============================================
 * El dueño/admin de cada tenant edita desde su CRM lo que antes estaba
 * hardcodeado para concesionarias: etapas, campos, etiquetas, fuentes,
 * textos, plantillas de WhatsApp, prompts del bot y del agente IA, y la
 * marca (nombre y logo). Se guarda en la base de control
 * (tenants.config.crm / tenants.branding) y se audita.
 *
 *   GET  /                 config efectiva (prompts solo para dueño/admin)
 *   GET  /plantilla        plantilla del rubro, para "volver a la plantilla"
 *   PUT  /crm              { seccion: valor | null }  (null = volver a la plantilla)
 *   PUT  /marca            { nombre?, logo_url? }      (logo: URL o data:image/...)
 */
const router = require('express').Router();
const { authenticateToken } = require('../middleware/auth');
const rubros = require('../rubros');
const registry = require('../tenancy/registry');
const { actualizarTenant } = require('../tenancy/provision');
const { auditarUsuario } = require('../superadmin/audit');

const esAdmin = (req) => require('../services/roles').puede(req.user, 'configuracion', 'editar');

function soloAdmin(req, res, next) {
  if (!esAdmin(req)) return res.status(403).json({ ok: false, error: 'Tu rol no tiene permiso para cambiar la configuración' });
  next();
}

/** El tenant actualizado (req.tenant es la foto que había al entrar el request). */
async function tenantFresco(req) {
  registry.invalidate();
  return (await registry.getById(req.tenant.id)) || req.tenant;
}

function vista(req, tenant) {
  const op = { scoring: !!tenant.modulos?.scoring };
  const crm = esAdmin(req) ? rubros.configCrm(tenant.config, op) : rubros.configCrmPublica(tenant.config, op);
  const marca = registry.publicView(tenant).branding;
  return {
    ok: true,
    rubro: crm.rubro,
    rubros: rubros.listaRubros(),
    colores: rubros.COLORES,
    tipos_etapa: rubros.TIPOS_ETAPA,
    tipos_campo: rubros.TIPOS_CAMPO,
    crm,
    marca: { nombre: marca.nombre, logo_url: marca.logo_url || null },
    puede_editar: esAdmin(req),
  };
}

router.get('/', authenticateToken, async (req, res) => {
  const out = vista(req, req.tenant);
  // Respuestas de IA del mes (solo dueño/admin). El costo en USD lo ve solo el superadmin.
  if (esAdmin(req)) {
    const e = await require('../services/usoIa').estado(req.tenant).catch(() => null);
    out.ia = e && { activa: e.activa, mes: e.mes, cupo: e.cupo, usadas: e.usadas, extra: e.extra, porcentaje: e.porcentaje, permitido: e.permitido, motivo: e.motivo };
  }
  res.json(out);
});

router.get('/plantilla', authenticateToken, soloAdmin, (req, res) => {
  const rubro = rubros.RUBROS[req.query.rubro] ? req.query.rubro : rubros.configCrm(req.tenant.config).rubro;
  res.json({ ok: true, rubro, plantilla: rubros.configCrm({ rubro }) });
});

router.put('/crm', authenticateToken, soloAdmin, async (req, res) => {
  try {
    const cambios = req.body || {};
    const secciones = Object.keys(cambios);
    if (!secciones.length) return res.status(400).json({ ok: false, error: 'Nada para guardar' });
    // Los prompts del bot y del agente los configura Alluma CRM (panel superadmin).
    // El dueño carga la información de su negocio en /api/ia/negocio.
    const privadas = secciones.filter((s) => rubros.SECCIONES_PRIVADAS.includes(s));
    if (privadas.length) {
      return res.status(403).json({ ok: false, error: 'Los prompts de la IA los configura Alluma CRM. Cargá precios, horarios y productos en Información del negocio.' });
    }
    await actualizarTenant(req.tenant.id, { config: { crm: cambios } });
    await auditarUsuario(req, 'config_crm', {
      secciones: secciones.map((s) => (cambios[s] === null ? `${s} (plantilla)` : s)),
    });
    res.json(vista(req, await tenantFresco(req)));
  } catch (e) {
    if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
    console.error('[configuracion] PUT /crm:', e);
    res.status(500).json({ ok: false, error: 'No se pudo guardar la configuración' });
  }
});

router.put('/marca', authenticateToken, soloAdmin, async (req, res) => {
  try {
    const { nombre, logo_url } = req.body || {};
    const branding = {};
    if (nombre !== undefined) {
      const n = String(nombre || '').trim();
      if (!n || n.length > 80) return res.status(400).json({ ok: false, error: 'El nombre tiene que tener entre 1 y 80 caracteres' });
      branding.nombre = n;
    }
    if (logo_url !== undefined) branding.logo_url = logo_url || null;
    if (!Object.keys(branding).length) return res.status(400).json({ ok: false, error: 'Nada para guardar' });
    await actualizarTenant(req.tenant.id, { branding });
    await auditarUsuario(req, 'config_marca', {
      nombre: branding.nombre,
      logo: logo_url === undefined ? undefined : logo_url ? (String(logo_url).startsWith('data:') ? 'imagen subida' : logo_url) : 'quitado',
    });
    res.json(vista(req, await tenantFresco(req)));
  } catch (e) {
    if (e.status) return res.status(e.status).json({ ok: false, error: e.message });
    console.error('[configuracion] PUT /marca:', e);
    res.status(500).json({ ok: false, error: 'No se pudo guardar la marca' });
  }
});

module.exports = router;
