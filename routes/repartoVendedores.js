/**
 * ============================================
 * REPARTO POR VENDEDOR (/api/reparto)
 * ============================================
 *   GET  /vendedores              reparto.ver   los que reciben leads (según el alcance del rol),
 *                                               con su jefe, si están pausados y sus marcas
 *   PUT  /vendedores/:id/pausa    reparto.editar { pausado } — "pausar leads": no recibe nada del
 *                                               reparto automático (bot, Sheets, Zapier, Meta, web, altas)
 *   PUT  /vendedores/:id/marcas   reparto.editar { marcas: ['fiat', ...] | null } — null = todas
 *   PUT  /vendedores/marcas       reparto.editar { cambios: [{ id, marcas }] } guardado en bloque
 * Los cambios quedan en Auditoría y se aplican en el próximo lead que entra.
 */
const express = require('express');
const pool = require('../db');
const roles = require('../services/roles');
const acceso = require('../services/acceso');
const marcasVendedor = require('../services/marcasVendedor');
const { requirePermiso } = require('../middleware/auth');
const { auditarUsuario } = require('../superadmin/audit');

const router = express.Router();
const err = (status, msg) => Object.assign(new Error(msg), { status });
const responder = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (!e.status) console.error('[reparto]', e);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'No se pudo completar la operación' });
});

/** Vendedor que el usuario puede manejar (recibe leads y está dentro de su alcance). */
async function vendedorVisible(req, id) {
  const [[u]] = await pool.query(
    `SELECT u.id, u.name, u.email, u.active, COALESCE(u.pausado_reparto, 0) AS pausado FROM users u WHERE u.id = ? AND ${roles.SQL_RECIBE('u')}`, [id]);
  if (!u) throw err(404, 'Vendedor no encontrado');
  const ids = await acceso.idsVisibles(req.user);
  if (ids !== null && !ids.has(Number(u.id))) throw err(403, 'Ese vendedor no es de tu equipo');
  return u;
}

router.get('/vendedores', requirePermiso('reparto', 'ver'), responder(async (req, res) => {
  const [rows] = await pool.query(
    `SELECT u.id, u.name, u.active, COALESCE(u.pausado_reparto, 0) AS pausado, u.reportsTo, j.name AS jefe,
            r.nombre AS rol_nombre, r.color AS rol_color
       FROM users u LEFT JOIN users j ON j.id = u.reportsTo LEFT JOIN roles r ON r.id = u.role_id
      WHERE ${roles.SQL_RECIBE('u')}
      ORDER BY u.active DESC, j.name, u.name`);
  const ids = await acceso.idsVisibles(req.user);
  const visibles = ids === null ? rows : rows.filter((u) => ids.has(Number(u.id)));
  const cfg = await marcasVendedor.config(visibles.map((u) => Number(u.id)));
  res.json({
    marcas: marcasVendedor.marcas(),
    puedeEditar: roles.puede(req.user, 'reparto', 'editar'),
    vendedores: visibles.map((u) => ({
      id: u.id, nombre: u.name, activo: !!u.active, pausado: !!Number(u.pausado), jefe: u.jefe || null,
      rol: { nombre: u.rol_nombre, color: u.rol_color },
      marcas: cfg.has(Number(u.id)) ? cfg.get(Number(u.id)) : null,
    })),
  });
}));

router.put('/vendedores/:id(\\d+)/pausa', requirePermiso('reparto', 'editar'), responder(async (req, res) => {
  const u = await vendedorVisible(req, Number(req.params.id));
  const pausado = req.body?.pausado === true || req.body?.pausado === 1;
  await pool.query('UPDATE users SET pausado_reparto = ? WHERE id = ?', [pausado ? 1 : 0, u.id]);
  await auditarUsuario(req, pausado ? 'pausar_leads_vendedor' : 'reanudar_leads_vendedor', { usuario_id: u.id, nombre: u.name });
  res.json({ ok: true, id: u.id, pausado });
}));

function validarMarcas(marcas) {
  if (marcas === null) return null;
  if (!Array.isArray(marcas)) throw err(400, 'Marcas inválidas');
  const validas = new Set(marcasVendedor.marcas().map((m) => m.id));
  const lista = [...new Set(marcas.map(marcasVendedor.limpio))];
  const malas = lista.filter((m) => !validas.has(m));
  if (malas.length) throw err(400, `Marcas que la cuenta no tiene: ${malas.join(', ')}`);
  if (!lista.length) throw err(400, 'Elegí al menos una marca, o "todas"');
  return lista;
}

async function guardarMarcas(req, cambios) {
  const listos = [];
  for (const c of cambios) {
    const u = await vendedorVisible(req, Number(c.id));
    listos.push({ u, marcas: validarMarcas(c.marcas === undefined ? null : c.marcas) });
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const { u, marcas } of listos) {
      if (marcas === null) await conn.query('DELETE FROM vendedor_marcas WHERE usuario_id = ?', [u.id]);
      else {
        await conn.query(
          `INSERT INTO vendedor_marcas (usuario_id, marcas, updated_by) VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE marcas = VALUES(marcas), updated_by = VALUES(updated_by)`,
          [u.id, JSON.stringify(marcas), req.user.id]);
      }
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
  await auditarUsuario(req, 'marcas_vendedor', { cambios: listos.map(({ u, marcas }) => ({ usuario_id: u.id, nombre: u.name, marcas: marcas || 'todas' })) });
  return listos.map(({ u, marcas }) => ({ id: u.id, marcas }));
}

router.put('/vendedores/:id(\\d+)/marcas', requirePermiso('reparto', 'editar'), responder(async (req, res) => {
  const [r] = await guardarMarcas(req, [{ id: Number(req.params.id), marcas: req.body?.marcas ?? null }]);
  res.json({ ok: true, ...r });
}));

router.put('/vendedores/marcas', requirePermiso('reparto', 'editar'), responder(async (req, res) => {
  const cambios = req.body?.cambios;
  if (!Array.isArray(cambios) || !cambios.length) throw err(400, 'No hay cambios para guardar');
  if (cambios.length > 500) throw err(400, 'Demasiados cambios juntos');
  res.json({ ok: true, cambios: await guardarMarcas(req, cambios) });
}));

module.exports = router;
