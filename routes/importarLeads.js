/**
 * ============================================
 * IMPORTAR LEADS DESDE EXCEL / CSV (/api/leads/importar)  — permiso leads.crear
 * ============================================
 *   POST /  { nombre, base64, mapeo?, asignacion?, vendedor_id?, fuente?, duplicados?, confirmar? }
 *     sin confirmar: columnas, mapeo sugerido, ejemplo y resumen (válidos, repetidos en el archivo,
 *                    ya cargados, inválidos). No guarda nada.
 *     con confirmar: carga los válidos y devuelve { creados, salteados, errores }.
 *   asignacion: 'reparto' (reparto automático) | 'sin_asignar' | 'yo' | 'vendedor' (vendedor_id)
 *               | 'columna' (columna "vendedor" del archivo: email o nombre del usuario)
 *   duplicados: 'saltear' (default: no carga teléfonos que ya están en la cuenta) | 'cargar'
 * Asignar a otros pide leads.reasignar (o alcance de equipo/todos); un vendedor solo se importa a sí mismo.
 */
const express = require('express');
const pool = require('../db');
const roles = require('../services/roles');
const acceso = require('../services/acceso');
const asignacion = require('../services/asignacion');
const prueba = require('../services/prueba');
const { leer } = require('../services/llamador/importar');
const { requirePermiso } = require('../middleware/auth');
const { crmTenant, resolverMarca } = require('../tenancy/settings');
const { auditarUsuario } = require('../superadmin/audit');

const router = express.Router();
const MAX = 5000;
const err = (m, status = 400) => Object.assign(new Error(m), { status });

const CAMPOS = ['nombre', 'apellido', 'telefono', 'modelo', 'marca', 'fuente', 'formaPago', 'estado', 'notas', 'email', 'localidad', 'vendedor'];
const SUGERIDOS = {
  telefono: /tel[eé]f|celular|cel\b|m[oó]vil|whats|phone|n[uú]mero/i,
  apellido: /apellido|last.?name/i,
  nombre: /^nombre|name|cliente|contacto|raz[oó]n/i,
  modelo: /modelo|veh[ií]culo|producto|inter[eé]s|consulta/i,
  marca: /^marca|brand/i,
  fuente: /fuente|origen|source|canal/i,
  formaPago: /forma.?de.?pago|pago|financ/i,
  estado: /estado|etapa|status/i,
  email: /e-?mail|correo/i,
  localidad: /localidad|ciudad|provincia|zona/i,
  vendedor: /vendedor|asesor|asignado|responsable/i,
  notas: /nota|coment|observ|detalle/i,
};

const limpiarTel = (t) => String(t || '').replace(/[^\d+]/g, '').slice(0, 30);
const clave = (t) => String(t || '').replace(/\D/g, '').slice(-10);

function sugerir(columnas) {
  const mapeo = {};
  const usadas = new Set();
  for (const [campo, re] of Object.entries(SUGERIDOS)) {
    const i = columnas.findIndex((c, k) => !usadas.has(k) && re.test(c));
    if (i >= 0) { mapeo[campo] = i; usadas.add(i); }
  }
  return mapeo;
}

async function preparar(filas, mapeo) {
  if (mapeo.telefono === undefined || mapeo.telefono === null || mapeo.telefono === '') throw err('Elegí la columna del teléfono');
  if (mapeo.nombre === undefined || mapeo.nombre === null || mapeo.nombre === '') throw err('Elegí la columna del nombre');
  const v = (f, k) => (mapeo[k] === undefined || mapeo[k] === null || mapeo[k] === '' ? '' : String(f[Number(mapeo[k])] ?? '').trim());
  const vistos = new Set();
  const validos = [];
  const invalidos = [];
  let repetidosArchivo = 0;
  filas.forEach((f, i) => {
    const tel = limpiarTel(v(f, 'telefono'));
    const nombre = [v(f, 'nombre'), v(f, 'apellido')].filter(Boolean).join(' ').slice(0, 120);
    if (!nombre || clave(tel).length < 8) { invalidos.push({ fila: i + 2, motivo: !nombre ? 'sin nombre' : 'teléfono inválido', telefono: tel }); return; }
    if (vistos.has(clave(tel))) { repetidosArchivo++; return; }
    vistos.add(clave(tel));
    validos.push({
      fila: i + 2, nombre, telefono: tel, modelo: v(f, 'modelo').slice(0, 100), marca: v(f, 'marca').toLowerCase().slice(0, 30),
      fuente: v(f, 'fuente').slice(0, 60), formaPago: v(f, 'formaPago').slice(0, 60), estado: v(f, 'estado'),
      notas: [v(f, 'notas'), v(f, 'email') && `Mail: ${v(f, 'email')}`, v(f, 'localidad') && `Localidad: ${v(f, 'localidad')}`].filter(Boolean).join('\n').slice(0, 4000),
      vendedor: v(f, 'vendedor'),
    });
  });
  // Ya cargados en la cuenta (últimos 10 dígitos)
  const existentes = new Set();
  const claves = validos.map((x) => clave(x.telefono));
  for (let i = 0; i < claves.length; i += 500) {
    const parte = claves.slice(i, i + 500);
    const [r] = await pool.query(
      `SELECT RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(telefono, '+', ''), '-', ''), ' ', ''), '(', ''), 10) AS k FROM leads
        WHERE RIGHT(REPLACE(REPLACE(REPLACE(REPLACE(telefono, '+', ''), '-', ''), ' ', ''), '(', ''), 10) IN (${parte.map(() => '?').join(',')})`, parte);
    r.forEach((x) => existentes.add(x.k));
  }
  for (const x of validos) x.yaCargado = existentes.has(clave(x.telefono));
  return { validos, invalidos, repetidosArchivo };
}

router.post('/', requirePermiso('leads', 'crear'), async (req, res) => {
  try {
    const b = req.body || {};
    const archivo = await leer({ nombre: b.nombre, base64: b.base64 });
    if (archivo.filas.length > MAX) throw err(`Máximo ${MAX} filas por archivo`);
    const mapeo = b.mapeo && typeof b.mapeo === 'object' ? b.mapeo : sugerir(archivo.columnas);
    if (!b.confirmar && !b.mapeo) {
      return res.json({ ok: true, columnas: archivo.columnas, mapeo, ejemplo: archivo.ejemplo, campos: CAMPOS, total: archivo.filas.length });
    }
    const { validos, invalidos, repetidosArchivo } = await preparar(archivo.filas, mapeo);
    const saltear = b.duplicados !== 'cargar';
    const aCargar = validos.filter((x) => !(saltear && x.yaCargado));
    const resumen = {
      filas: archivo.filas.length, validos: validos.length, yaCargados: validos.filter((x) => x.yaCargado).length,
      repetidosArchivo, invalidos: invalidos.length, aCargar: aCargar.length,
    };
    if (!b.confirmar) return res.json({ ok: true, resumen, invalidos: invalidos.slice(0, 50) });

    // --- Asignación ---
    const modo = ['reparto', 'sin_asignar', 'yo', 'vendedor', 'columna'].includes(b.asignacion) ? b.asignacion : 'reparto';
    const propios = roles.alcanceDe(req.user) === 'propios';
    if (propios && modo !== 'yo') throw err('Solo podés importar leads a tu nombre', 403);
    const visibles = await acceso.idsVisibles(req.user);
    const [usuarios] = await pool.query(`SELECT u.id, u.name, u.email, u.active, (${roles.SQL_RECIBE('u')}) AS recibe FROM users u`);
    const puedeAsignarA = (id) => visibles === null || visibles.has(Number(id));
    let fijo = null;
    if (modo === 'yo') fijo = req.user.id;
    if (modo === 'vendedor') {
      const u = usuarios.find((x) => x.id === Number(b.vendedor_id) && x.active);
      if (!u) throw err('Elegí un vendedor activo');
      if (!puedeAsignarA(u.id)) throw err('Ese vendedor no es de tu equipo', 403);
      fijo = u.id;
    }
    const porEmail = new Map(usuarios.filter((u) => u.active).map((u) => [String(u.email).toLowerCase(), u.id]));
    const porNombre = new Map(usuarios.filter((u) => u.active).map((u) => [String(u.name).trim().toLowerCase(), u.id]));

    const crm = crmTenant();
    const etapas = new Map((crm.etapas || []).filter((e) => !e.protegida).flatMap((e) => [[String(e.key).toLowerCase(), e.key], [String(e.label || '').toLowerCase(), e.key]]));
    const fuenteDefault = String(b.fuente || '').trim().slice(0, 60) || 'importacion';

    let creados = 0;
    const errores = [];
    const porVendedor = new Map();
    for (const x of aCargar) {
      try {
        let asignado = fijo;
        if (modo === 'columna') {
          const k = x.vendedor.toLowerCase();
          asignado = porEmail.get(k) || porNombre.get(k) || null;
          if (asignado && !puedeAsignarA(asignado)) asignado = null;
          if (!asignado) asignado = (await asignacion.elegirVendedor({ fuente: x.fuente || fuenteDefault, marca: x.marca || null })).userId;
        } else if (modo === 'reparto') {
          asignado = (await asignacion.elegirVendedor({ fuente: x.fuente || fuenteDefault, marca: x.marca || null })).userId;
        }
        const estado = etapas.get(String(x.estado).toLowerCase()) || 'nuevo';
        const [r] = await pool.execute(
          `INSERT INTO leads (nombre, telefono, modelo, marca, formaPago, estado, fuente, notas, assigned_to, created_at, created_by, assigned_at, es_prueba)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, ${asignado ? 'NOW()' : 'NULL'}, ?)`,
          [x.nombre, x.telefono, x.modelo || 'Consultar', resolverMarca(x.marca || undefined), x.formaPago || (crm.rubro === 'concesionaria' ? 'Consultar' : null),
            estado, x.fuente || fuenteDefault, x.notas || null, asignado || null, req.user.id, prueba.flag(x.telefono)]);
        await pool.execute(
          'INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [r.insertId, 'creacion', null, '', `Importado desde ${String(b.nombre || 'archivo').slice(0, 80)}`, req.user.id, req.user.name || 'Sistema']);
        if (asignado) porVendedor.set(asignado, (porVendedor.get(asignado) || 0) + 1);
        creados++;
      } catch (e) {
        errores.push({ fila: x.fila, motivo: e.message.slice(0, 120) });
      }
    }
    // Un aviso por vendedor (no uno por lead)
    for (const [uid, n] of porVendedor) {
      if (uid === req.user.id) continue;
      await pool.execute("INSERT INTO alertas (user_id, type, message, timestamp) VALUES (?, 'lead_assigned', ?, NOW())",
        [uid, `Se te asignaron ${n} lead${n > 1 ? 's' : ''} importados por ${req.user.name || 'un usuario'}`]).catch(() => {});
    }
    await auditarUsuario(req, 'importar_leads', { archivo: String(b.nombre || '').slice(0, 100), creados, salteados: resumen.yaCargados && saltear ? resumen.yaCargados : 0, asignacion: modo });
    res.json({ ok: true, creados, salteados: validos.length - aCargar.length + repetidosArchivo, invalidos: invalidos.length, errores: errores.slice(0, 50) });
  } catch (e) {
    if (!e.status) console.error('[importar-leads]', e);
    res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'No se pudo importar el archivo' });
  }
});

module.exports = router;
