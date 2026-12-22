/**
 * ============================================
 * RUTAS DE METAS - /api/metas
 * ============================================
 * Ver: cada uno ve las metas de su equipo (el vendedor, las suyas).
 * Crear / editar / borrar: dueño, admin, gerente y supervisor, solo para
 * vendedores de su equipo (services/acceso.js).
 * Las ventas se cuentan con las etapas de tipo "ganada" del rubro y la fecha
 * del último cambio de etapa (last_status_change).
 */
const express = require('express');
const acceso = require('../services/acceso');
const { crmTenant } = require('../tenancy/settings');

const { puede } = require('../services/roles');
const gestiona = (u) => puede(u, 'metas', 'editar');
const MES_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

module.exports = (pool) => {
  const router = express.Router();

  const SELECT = `
    SELECT m.*, u.name AS vendedor_name, c.name AS created_by_name
      FROM metas m
      LEFT JOIN users u ON m.vendedor_id = u.id
      LEFT JOIN users c ON m.created_by = c.id`;

  /** true si `vendedorId` está en el equipo visible del usuario. */
  async function enEquipo(user, vendedorId) {
    const ids = await acceso.idsVisibles(user);
    return ids === null || ids.has(Number(vendedorId));
  }

  function validarNumeros(b) {
    for (const k of ['meta_ventas', 'meta_leads']) {
      if (b[k] === undefined || b[k] === null || b[k] === '') continue;
      const n = Number(b[k]);
      if (!Number.isInteger(n) || n < 0 || n > 1e6) return `${k === 'meta_ventas' ? 'La meta de ventas' : 'La meta de leads'} tiene que ser un número entero, 0 o más`;
    }
    return null;
  }

  router.get('/', async (req, res) => {
    const { mes, vendedor_id } = req.query;
    const where = [];
    const params = [];
    if (mes) {
      if (!MES_RE.test(mes)) return res.status(400).json({ error: 'Mes inválido (AAAA-MM)' });
      where.push('m.mes = ?'); params.push(mes);
    }
    if (vendedor_id) { where.push('m.vendedor_id = ?'); params.push(Number(vendedor_id)); }
    const ids = await acceso.idsVisibles(req.user);
    if (ids !== null) {
      where.push(`m.vendedor_id IN (${[...ids].map(() => '?').join(',')})`);
      params.push(...ids);
    }
    const [metas] = await pool.execute(
      `${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY m.mes DESC, u.name ASC`, params);
    res.json(metas);
  });

  router.get('/progreso/:vendedor_id/:mes', async (req, res) => {
    const { vendedor_id, mes } = req.params;
    if (!MES_RE.test(mes)) return res.status(400).json({ error: 'Mes inválido (AAAA-MM)' });
    if (!(await enEquipo(req.user, vendedor_id))) return res.status(403).json({ error: 'No tenés acceso a este vendedor' });

    const [[meta]] = await pool.execute('SELECT * FROM metas WHERE vendedor_id = ? AND mes = ?', [vendedor_id, mes]);
    const ganadas = crmTenant().etapas.filter((e) => e.tipo === 'ganada').map((e) => e.key);
    const [[ventas]] = ganadas.length
      ? await pool.execute(
        `SELECT COUNT(*) AS total FROM leads
          WHERE assigned_to = ? AND estado IN (${ganadas.map(() => '?').join(',')})
            AND DATE_FORMAT(COALESCE(last_status_change, updated_at, created_at), '%Y-%m') = ?`,
        [vendedor_id, ...ganadas, mes])
      : [[{ total: 0 }]];
    const [[leads]] = await pool.execute(
      "SELECT COUNT(*) AS total FROM leads WHERE assigned_to = ? AND DATE_FORMAT(created_at, '%Y-%m') = ?", [vendedor_id, mes]);

    const ventas_reales = Number(ventas?.total) || 0;
    const leads_reales = Number(leads?.total) || 0;
    const meta_ventas = meta?.meta_ventas || 0;
    const meta_leads = meta?.meta_leads || 0;
    res.json({
      tiene_meta: !!meta,
      meta_ventas,
      meta_leads,
      ventas_reales,
      leads_reales,
      porcentaje_ventas: meta_ventas > 0 ? Math.round((ventas_reales / meta_ventas) * 100) : 0,
      porcentaje_leads: meta_leads > 0 ? Math.round((leads_reales / meta_leads) * 100) : 0,
      cumple_meta_ventas: meta_ventas > 0 && ventas_reales >= meta_ventas,
      cumple_meta_leads: meta_leads > 0 && leads_reales >= meta_leads,
    });
  });

  router.get('/:id', async (req, res) => {
    const [[meta]] = await pool.execute(`${SELECT} WHERE m.id = ?`, [req.params.id]);
    if (!meta) return res.status(404).json({ error: 'Meta no encontrada' });
    if (!(await enEquipo(req.user, meta.vendedor_id))) return res.status(403).json({ error: 'No tenés acceso a esta meta' });
    res.json(meta);
  });

  router.post('/', async (req, res) => {
    if (!gestiona(req.user)) return res.status(403).json({ error: 'Tu rol no tiene permiso para cargar metas' });
    const { vendedor_id, mes, meta_ventas, meta_leads } = req.body || {};
    if (!vendedor_id || !mes) return res.status(400).json({ error: 'Elegí el vendedor y el mes' });
    if (!MES_RE.test(mes)) return res.status(400).json({ error: 'Mes inválido (AAAA-MM)' });
    const invalido = validarNumeros(req.body || {});
    if (invalido) return res.status(400).json({ error: invalido });
    if (!(await enEquipo(req.user, vendedor_id))) return res.status(403).json({ error: 'Ese vendedor no es de tu equipo' });

    const [[existing]] = await pool.execute('SELECT id FROM metas WHERE vendedor_id = ? AND mes = ?', [vendedor_id, mes]);
    if (existing) return res.status(409).json({ error: 'Ya hay una meta para este vendedor en ese mes: editala' });

    const [result] = await pool.execute(
      'INSERT INTO metas (vendedor_id, mes, meta_ventas, meta_leads, created_by) VALUES (?, ?, ?, ?, ?)',
      [vendedor_id, mes, Number(meta_ventas) || 0, Number(meta_leads) || 0, req.user.id]);
    const [[nueva]] = await pool.execute(`${SELECT} WHERE m.id = ?`, [result.insertId]);
    res.status(201).json(nueva);
  });

  router.put('/:id', async (req, res) => {
    if (!gestiona(req.user)) return res.status(403).json({ error: 'Tu rol no tiene permiso para editar metas' });
    const [[existing]] = await pool.execute('SELECT id, vendedor_id FROM metas WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'Meta no encontrada' });
    if (!(await enEquipo(req.user, existing.vendedor_id))) return res.status(403).json({ error: 'Ese vendedor no es de tu equipo' });

    const { meta_ventas, meta_leads, mes } = req.body || {};
    const invalido = validarNumeros(req.body || {});
    if (invalido) return res.status(400).json({ error: invalido });
    if (mes !== undefined && !MES_RE.test(mes)) return res.status(400).json({ error: 'Mes inválido (AAAA-MM)' });

    const updates = [];
    const params = [];
    if (meta_ventas !== undefined) { updates.push('meta_ventas = ?'); params.push(Number(meta_ventas) || 0); }
    if (meta_leads !== undefined) { updates.push('meta_leads = ?'); params.push(Number(meta_leads) || 0); }
    if (mes !== undefined) { updates.push('mes = ?'); params.push(mes); }
    if (!updates.length) return res.status(400).json({ error: 'No hay cambios para guardar' });

    try {
      await pool.execute(`UPDATE metas SET ${updates.join(', ')}, updated_at = NOW() WHERE id = ?`, [...params, req.params.id]);
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Ya hay una meta para este vendedor en ese mes' });
      throw e;
    }
    const [[updated]] = await pool.execute(`${SELECT} WHERE m.id = ?`, [req.params.id]);
    res.json(updated);
  });

  router.delete('/:id', async (req, res) => {
    if (!gestiona(req.user)) return res.status(403).json({ error: 'Tu rol no tiene permiso para borrar metas' });
    const [[existing]] = await pool.execute('SELECT id, vendedor_id FROM metas WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'Meta no encontrada' });
    if (!(await enEquipo(req.user, existing.vendedor_id))) return res.status(403).json({ error: 'Ese vendedor no es de tu equipo' });
    await pool.execute('DELETE FROM metas WHERE id = ?', [req.params.id]);
    res.json({ ok: true, message: 'Meta eliminada' });
  });

  return router;
};
