const router = require('express').Router();
const pool = require('../db');
const { authenticateToken } = require('../middleware/auth');
const { resolverMarca } = require('../tenancy/settings');

// Plantillas de presupuesto: las maneja quien tiene configuracion.editar (permiso del rol)
const { puede } = require('../services/roles');

// GET todas las plantillas (todos los usuarios autenticados pueden ver)
router.get('/', authenticateToken, async (req, res) => {
  try {
    const [plantillas] = await pool.execute(
      'SELECT * FROM presupuestos WHERE activo = 1 ORDER BY modelo'
    );
    res.json({ ok: true, plantillas });
  } catch (error) {
    console.error('Error GET /presupuestos:', error);
    res.status(500).json({ error: 'Error al obtener plantillas' });
  }
});

// GET una plantilla específica
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const [plantillas] = await pool.execute(
      'SELECT * FROM presupuestos WHERE id = ? AND activo = 1',
      [req.params.id]
    );

    if (plantillas.length === 0) {
      return res.status(404).json({ error: 'Plantilla no encontrada' });
    }

    res.json({ ok: true, plantilla: plantillas[0] });
  } catch (error) {
    console.error('Error GET /presupuestos/:id:', error);
    res.status(500).json({ error: 'Error al obtener plantilla' });
  }
});

// POST crear plantilla (solo Owner)
router.post('/', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;

    if (!puede(req.user, 'configuracion', 'editar')) {
      return res.status(403).json({
        error: 'Tu rol no puede crear plantillas de presupuesto'
      });
    }

    const {
      modelo,
      imagen_url,
      precio_contado,
      especificaciones_tecnicas,
      planes_cuotas,
      bonificaciones,
      anticipo
    } = req.body;

    if (!modelo) {
      return res.status(400).json({ error: 'El modelo es obligatorio' });
    }

    const [result] = await pool.execute(
      `INSERT INTO presupuestos
       (modelo, marca, imagen_url, precio_contado, especificaciones_tecnicas,
        planes_cuotas, bonificaciones, anticipo, activo, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NOW())`,
      [
        modelo,
        resolverMarca(req.body.marca),
        imagen_url || null,
        precio_contado || null,
        especificaciones_tecnicas || null,
        planes_cuotas ? JSON.stringify(planes_cuotas) : null,
        bonificaciones || null,
        anticipo || null,
        userId
      ]
    );

    const [newPlantilla] = await pool.execute(
      'SELECT * FROM presupuestos WHERE id = ?',
      [result.insertId]
    );

    res.json({ ok: true, plantilla: newPlantilla[0] });
  } catch (error) {
    console.error('Error POST /presupuestos:', error);
    res.status(500).json({ error: 'Error al crear plantilla' });
  }
});

// PUT actualizar plantilla (solo Owner)
router.put('/:id', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;

    if (!puede(req.user, 'configuracion', 'editar')) {
      return res.status(403).json({
        error: 'Tu rol no puede editar plantillas de presupuesto'
      });
    }

    const { id } = req.params;
    const updates = req.body;

    const allowedFields = [
      'modelo', 'imagen_url', 'precio_contado',
      'especificaciones_tecnicas', 'planes_cuotas', 'bonificaciones',
      'anticipo', 'activo'
    ];

    const setClause = [];
    const values = [];

    for (const [key, value] of Object.entries(updates)) {
      if (allowedFields.includes(key)) {
        if (key === 'planes_cuotas' && typeof value === 'object') {
          setClause.push(`${key} = ?`);
          values.push(JSON.stringify(value));
        } else {
          setClause.push(`${key} = ?`);
          values.push(value);
        }
      }
    }

    if (setClause.length === 0) {
      return res.status(400).json({ error: 'No hay campos para actualizar' });
    }

    values.push(id);

    await pool.execute(
      `UPDATE presupuestos SET ${setClause.join(', ')}, updated_at = NOW() WHERE id = ?`,
      values
    );

    const [updated] = await pool.execute(
      'SELECT * FROM presupuestos WHERE id = ?',
      [id]
    );

    res.json({ ok: true, plantilla: updated[0] });
  } catch (error) {
    console.error('Error PUT /presupuestos/:id:', error);
    res.status(500).json({ error: 'Error al actualizar plantilla' });
  }
});

// DELETE plantilla (solo Owner - soft delete)
router.delete('/:id', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId || req.user.id;

    if (!puede(req.user, 'configuracion', 'editar')) {
      return res.status(403).json({
        error: 'Tu rol no puede eliminar plantillas de presupuesto'
      });
    }

    const { id } = req.params;

    await pool.execute(
      'UPDATE presupuestos SET activo = 0, updated_at = NOW() WHERE id = ?',
      [id]
    );

    res.json({ ok: true, message: 'Plantilla eliminada exitosamente' });
  } catch (error) {
    console.error('Error DELETE /presupuestos/:id:', error);
    res.status(500).json({ error: 'Error al eliminar plantilla' });
  }
});

// El PDF del presupuesto lo arma el CRM en el navegador (frontend: services/presupuestos.ts).

module.exports = router;
