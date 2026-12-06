/**
 * Panel superadmin > Errores: errores del backend y del front de todos los tenants.
 *   GET   /errores?origen=back|front&tenant_id=&resuelto=0|1&q=&pagina=&limite=
 *   POST  /errores/:id/resolver
 *   POST  /errores/resolver-todos   (marca todos como resueltos)
 */
const express = require('express');
const errores = require('../services/errores');
const { getControlPool } = require('../tenancy/control');
const { auditar } = require('./audit');

const router = express.Router();

const h = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(`[superadmin/errores] ${req.method} ${req.path}:`, e);
  res.status(500).json({ ok: false, error: 'Error interno' });
});

router.get('/errores', h(async (req, res) => {
  const q = req.query;
  const r = await errores.listar({
    origen: q.origen, tenantId: q.tenant_id, resuelto: q.resuelto ?? '0', q: q.q ? String(q.q).slice(0, 100) : null,
    limite: q.limite, pagina: q.pagina,
  });
  const [[{ n }]] = await getControlPool().query('SELECT COUNT(*) AS n FROM errores WHERE resuelto = 0 AND ultimo_at > NOW() - INTERVAL 1 DAY');
  res.json({ ok: true, ...r, ultimas_24h: Number(n) });
}));

router.post('/errores/:id/resolver', h(async (req, res) => {
  const [r] = await getControlPool().execute('UPDATE errores SET resuelto = 1 WHERE id = ? AND resuelto = 0', [Number(req.params.id)]);
  if (!r.affectedRows) return res.status(404).json({ ok: false, error: 'El error no existe o ya estaba resuelto' });
  res.json({ ok: true });
}));

router.post('/errores/resolver-todos', h(async (req, res) => {
  const [r] = await getControlPool().execute('UPDATE errores SET resuelto = 1 WHERE resuelto = 0');
  await auditar(req, 'errores_resueltos', null, { cantidad: r.affectedRows });
  await errores.purgar().catch(() => {});
  res.json({ ok: true, resueltos: r.affectedRows });
}));

module.exports = router;
