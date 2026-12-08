/** Log de auditoría (autoatento_control.audit_log): panel superadmin y cambios de config de cada tenant. */
const { getControlPool } = require('../tenancy/control');

async function registrar({ actorTipo, actorId, actorEmail, tenantId, accion, detalle, ip }) {
  try {
    await getControlPool().execute(
      `INSERT INTO audit_log (actor_tipo, actor_id, actor_email, tenant_id, accion, detalle, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [actorTipo, actorId || null, actorEmail || null, tenantId || null, accion,
        detalle ? JSON.stringify(detalle) : null, String(ip || '').slice(0, 64)]);
  } catch (e) {
    // La auditoría no puede perderse en silencio, pero tampoco tirar la acción ya hecha.
    console.error(`[auditoria] no se pudo registrar "${accion}":`, e.message);
  }
}

/** Acción de un superadmin (req.superadmin). */
function auditar(req, accion, tenantId = null, detalle = null) {
  return registrar({
    actorTipo: 'superadmin', actorId: req.superadmin?.id, actorEmail: req.superadmin?.email,
    tenantId, accion, detalle, ip: req.ip,
  });
}

/** Acción de un usuario de un tenant desde su CRM (req.user + req.tenant). */
function auditarUsuario(req, accion, detalle = null) {
  return registrar({
    actorTipo: 'usuario', actorId: req.user?.id, actorEmail: req.user?.email,
    tenantId: req.tenant?.id, accion, detalle, ip: req.ip,
  });
}

/** Acción automática (jobs, topes de consumo, etc.). */
function auditarSistema(accion, tenantId = null, detalle = null) {
  return registrar({ actorTipo: 'sistema', tenantId, accion, detalle });
}

module.exports = { auditar, auditarUsuario, auditarSistema, registrar };
