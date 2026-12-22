/**
 * GET /api/ranking?mes=AAAA-MM  (módulo "ranking")
 *
 * Ventas y leads por vendedor, calculados en el servidor: el vendedor solo
 * recibe sus propios leads, así que el ranking no se puede armar en el
 * navegador. Devuelve solo totales (nunca leads de otros).
 *
 * Quiénes entran:
 *   - dueño / admin: todos los vendedores activos
 *   - alcance equipo: los de su equipo
 *   - alcance propios: los de su gerencia (el equipo del jefe de más arriba debajo
 *     del dueño); si no tiene jefe, todos
 * Venta = etapa de tipo "ganada" del rubro; se cuenta en el mes del último
 * cambio de etapa. Leads = altas del mes. Sin `mes`: histórico.
 */
const express = require('express');
const pool = require('../db');
const acceso = require('../services/acceso');
const roles = require('../services/roles');
const { crmTenant } = require('../tenancy/settings');
const { rangoMesUtc } = require('../tenancy/time');

const router = express.Router();
const MES_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

async function vendedoresDelRanking(user) {
  const [usuarios] = await pool.query(
    `SELECT u.id, u.name, u.role_id, u.reportsTo, u.active, (${roles.SQL_RECIBE('u')}) AS recibe,
            (${roles.SQL_VE_TODO('u')}) AS ve_todo FROM users u`);
  const porId = new Map(usuarios.map((u) => [Number(u.id), u]));
  let raiz = null;
  const alcance = roles.alcanceDe(user);
  if (alcance === 'equipo') raiz = Number(user.id);
  if (alcance === 'propios') {
    // Subir hasta el último jefe que no vea toda la cuenta (su gerencia)
    let actual = porId.get(Number(user.id));
    for (let i = 0; i < 20 && actual?.reportsTo; i++) {
      const jefe = porId.get(Number(actual.reportsTo));
      if (!jefe || Number(jefe.ve_todo)) break;
      actual = jefe;
    }
    raiz = actual && Number(actual.id) !== Number(user.id) ? Number(actual.id) : null;
  }
  const dentro = raiz === null ? null : acceso.equipoDe(usuarios, raiz);
  return usuarios.filter((u) => Number(u.recibe) && u.active && (dentro === null || dentro.has(Number(u.id))));
}

router.get('/', async (req, res) => {
  const { mes } = req.query;
  if (mes && !MES_RE.test(mes)) return res.status(400).json({ error: 'Mes inválido (AAAA-MM)' });
  const vendedores = await vendedoresDelRanking(req.user);
  if (!vendedores.length) return res.json({ ok: true, mes: mes || null, ranking: [] });

  const ids = vendedores.map((v) => v.id);
  const marcas = ids.map(() => '?').join(',');
  const ganadas = crmTenant().etapas.filter((e) => e.tipo === 'ganada').map((e) => e.key);
  const rango = mes ? rangoMesUtc(mes) : null;

  const [leads] = await pool.query(
    `SELECT assigned_to AS id, COUNT(*) AS n FROM leads
      WHERE assigned_to IN (${marcas}) ${rango ? 'AND created_at >= ? AND created_at < ?' : ''}
      GROUP BY assigned_to`,
    [...ids, ...(rango ? [rango.desde, rango.hasta] : [])]);
  const [ventas] = ganadas.length
    ? await pool.query(
      `SELECT assigned_to AS id, COUNT(*) AS n FROM leads
        WHERE assigned_to IN (${marcas}) AND estado IN (${ganadas.map(() => '?').join(',')})
          ${rango ? 'AND COALESCE(last_status_change, created_at) >= ? AND COALESCE(last_status_change, created_at) < ?' : ''}
        GROUP BY assigned_to`,
      [...ids, ...ganadas, ...(rango ? [rango.desde, rango.hasta] : [])])
    : [[]];
  const nLeads = new Map(leads.map((r) => [Number(r.id), Number(r.n)]));
  const nVentas = new Map(ventas.map((r) => [Number(r.id), Number(r.n)]));
  const [jefes] = await pool.query('SELECT id, name FROM users');
  const nombre = new Map(jefes.map((u) => [Number(u.id), u.name]));

  const ranking = vendedores
    .map((v) => ({
      id: Number(v.id),
      nombre: v.name,
      equipo: v.reportsTo ? nombre.get(Number(v.reportsTo)) || null : null,
      ventas: nVentas.get(Number(v.id)) || 0,
      leads: nLeads.get(Number(v.id)) || 0,
    }))
    .sort((a, b) => b.ventas - a.ventas || (b.leads ? b.ventas / b.leads : 0) - (a.leads ? a.ventas / a.leads : 0) || a.nombre.localeCompare(b.nombre))
    .map((r, i) => ({ ...r, puesto: i + 1, conversion: r.leads ? Math.round((r.ventas / r.leads) * 100) : 0 }));
  res.json({ ok: true, mes: mes || null, ranking });
});

module.exports = router;
