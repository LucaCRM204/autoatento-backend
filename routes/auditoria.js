/**
 * AUDITORÍA DEL CRM (/api/auditoria)  — permiso auditoria.ver
 * Lo que hicieron los usuarios de la cuenta (y el equipo de la plataforma sobre ella):
 * usuarios, roles y permisos, configuración, WhatsApp. Sale de autoatento_control.audit_log.
 *   GET /?antes_de=<id>&accion=<texto>   de a 100, lo más nuevo primero
 */
const router = require('express').Router();
const { getControlPool } = require('../tenancy/control');
const { requirePermiso } = require('../middleware/auth');

router.get('/', requirePermiso('auditoria', 'ver'), async (req, res) => {
  try {
    const params = [req.tenant.id];
    let where = 'tenant_id = ?';
    const antes = Number(req.query.antes_de);
    if (Number.isInteger(antes) && antes > 0) { where += ' AND id < ?'; params.push(antes); }
    const accion = String(req.query.accion || '').trim().slice(0, 60);
    if (accion) { where += ' AND accion LIKE ?'; params.push(`%${accion.replace(/[%_]/g, '')}%`); }
    const [rows] = await getControlPool().query(
      `SELECT id, actor_tipo, actor_id, actor_email, accion, detalle, created_at
         FROM audit_log WHERE ${where} ORDER BY id DESC LIMIT 100`, params);
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      eventos: rows.map((r) => ({
        ...r,
        // El equipo de la plataforma figura como tal, sin su email
        actor_email: r.actor_tipo === 'usuario' ? r.actor_email : null,
        detalle: typeof r.detalle === 'string' ? (() => { try { return JSON.parse(r.detalle); } catch { return r.detalle; } })() : r.detalle,
      })),
    });
  } catch (e) {
    console.error('[auditoria]', e.message);
    res.status(500).json({ ok: false, error: 'No se pudo leer la auditoría' });
  }
});

module.exports = router;
