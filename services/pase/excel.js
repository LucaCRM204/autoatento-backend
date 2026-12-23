/**
 * Excel del pase de equipos: se arma con todos los equipos de los CRMs viejos y se vuelve a leer completo.
 * Columnas que se completan a mano: "¿Pasa?", "CRM de destino" y "Depende de".
 * Para dividir un equipo: copiar la fila y dejar en "Quiénes" solo los que van en cada una.
 */
const ExcelJS = require('exceljs');
const { limpio } = require('../marcasVendedor');
const { err } = require('./origen');

const COLS = [
  { key: 'crm', header: 'CRM', width: 22 }, { key: 'gerente', header: 'Gerente', width: 26 }, { key: 'supervisor', header: 'Supervisor', width: 28 },
  { key: 'activos', header: 'Usuarios activos', width: 11 }, { key: 'leads', header: 'Leads en trabajo (3 meses)', width: 14 },
  { key: 'pasa', header: '¿Pasa?', width: 10 }, { key: 'destino', header: 'CRM de destino', width: 18 }, { key: 'depende', header: 'Depende de', width: 26 },
  { key: 'quienes', header: 'Quiénes', width: 60 }, { key: 'marcas', header: 'Marcas de esos leads', width: 34 }, { key: 'nombre_nuevo', header: 'Nombre en el CRM nuevo', width: 32 },
  { key: 'nota', header: 'Observaciones', width: 60 }, { key: 'codigo', header: 'Código (no tocar)', width: 20 },
];
const texto = (v) => {
  if (v == null) return '';
  if (typeof v === 'object') return v.richText ? v.richText.map((x) => x.text).join('') : v.text != null ? String(v.text) : v.result != null ? String(v.result) : '';
  return String(v);
};
// Un texto que empieza con = + - @ podría leerse como fórmula al abrir el archivo
const seguro = (v) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
// En "Quiénes" va el nombre; si en el equipo hay dos iguales, el usuario con el que entra cada uno
const etiqueta = (e, u) => (e.usuarios.filter((x) => limpio(x.name) === limpio(u.name)).length > 1 ? u.login : u.name);
const partir = (s) => String(s || '').split(/\s*[;\n]\s*/).map((x) => x.trim()).filter(Boolean);

function hoja(wb, nombre, cols, filas, { editar = [] } = {}) {
  const ws = wb.addWorksheet(nombre, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = cols;
  const h = ws.getRow(1);
  h.height = 34;
  h.eachCell((c) => {
    c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.alignment = { vertical: 'middle', wrapText: true };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: editar.includes(cols[c.col - 1].key) ? 'FFD97706' : 'FF0F2A5F' } };
  });
  for (const f of filas) ws.addRow(Object.fromEntries(Object.entries(f).map(([k, v]) => [k, seguro(v)]))).alignment = { vertical: 'top', wrapText: true };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, ws.rowCount), column: cols.length } };
  for (const k of editar) {
    const c = ws.getColumn(k);
    c.eachCell((x, n) => { if (n > 1) x.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF7E6' } }; });
  }
  return ws;
}

/** origenes: [{ clave, nombre, equipos }]; extra(fila) puede completar pasa/destino/depende/nota. otras: hojas extra. */
async function armar(origenes, { completar = () => ({}), otras = [], destinos = [] } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Alluma CRM';
  const filas = [];
  for (const o of origenes) {
    for (const e of o.equipos) {
      const base = {
        crm: o.nombre, gerente: e.gerente || (e.supervisor ? '(sin gerente)' : ''), supervisor: e.supervisor || (e.tipo === 'suelto' ? `${e.nombre} [${e.rol}]` : ''),
        activos: e.usuarios.length, leads: e.leads, pasa: '', destino: '', depende: '',
        quienes: e.usuarios.map((u) => etiqueta(e, u)).join('; '), marcas: Object.entries(e.marcas).sort((a, b) => b[1] - a[1]).map(([m, n]) => `${m} ${n}`).join(', '),
        nombre_nuevo: '', nota: e.inactivos.length ? `Leads en trabajo de vendedores inactivos (no pasan solos): ${e.inactivos.map((i) => `${i.name} ${i.leads}`).join(', ')}` : '',
        codigo: `${o.clave}:${e.cabeza_id}${e.tipo === 'sin_lider' ? ':v' : ''}`,
      };
      const c = completar(base, e, o) || {};
      for (const x of Array.isArray(c) ? c : [c]) filas.push({ ...base, ...x, nota: [x.nota, base.nota].filter(Boolean).join(' · ') });
    }
  }
  const ws = hoja(wb, 'Equipos', COLS, filas, { editar: ['pasa', 'destino', 'depende'] });
  for (let i = 2; i <= ws.rowCount; i++) {
    ws.getCell(i, 6).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Sí,No"'] };
    if (destinos.length) ws.getCell(i, 7).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${destinos.join(',')}"`] };
  }
  for (const h of otras) hoja(wb, h.nombre, h.cols, h.filas);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * Lee el Excel completo y lo convierte en pases.
 * origenes: igual que en armar; destinos: [{ slug, nombre, usuarios:[{id,name,email}] }]
 * -> { pases:[...], no_pasan:[{origen,cabeza_id,nombre}], sin_completar:[...], errores:[{fila, motivo}] }
 */
async function leer(buffer, { origenes, destinos }) {
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buffer); } catch { throw err('No se pudo leer el archivo: tiene que ser el Excel (.xlsx) de equipos'); }
  const ws = wb.getWorksheet('Equipos') || wb.worksheets[0];
  if (!ws) throw err('El Excel no tiene hojas');
  const idx = {};
  ws.getRow(1).eachCell((c, n) => {
    const t = limpio(texto(c.value)).replace(/[¿?]/g, '');
    const col = COLS.find((x) => limpio(x.header).replace(/[¿?]/g, '') === t);
    if (col) idx[col.key] = n;
  });
  const faltan = COLS.filter((c) => ['crm', 'pasa', 'destino'].includes(c.key) && !idx[c.key]).map((c) => c.header);
  if (faltan.length) throw err(`Al Excel le faltan columnas: ${faltan.join(', ')}`);
  if (ws.rowCount > 3000) throw err('El Excel tiene demasiadas filas');

  const errores = []; const filas = []; const no = []; const vacias = [];
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const g = (k) => (idx[k] ? texto(row.getCell(idx[k]).value).trim().replace(/^'(?=[=+\-@])/, '') : '');
    const f = Object.fromEntries(COLS.map((c) => [c.key, g(c.key)]));
    if (!f.crm && !f.codigo && !f.gerente && !f.supervisor) return;
    const mal = (motivo) => errores.push({ fila: n, equipo: f.supervisor || f.gerente || f.crm, motivo });
    let [clave, cab, v] = f.codigo.split(':');
    const o = origenes.find((x) => x.clave === clave) || origenes.find((x) => limpio(x.nombre) === limpio(f.crm) || x.clave === limpio(f.crm));
    if (!o) return mal(`No reconozco el CRM "${f.crm}"`);
    let e = o.equipos.find((x) => String(x.cabeza_id) === cab && (x.tipo === 'sin_lider') === (v === 'v'));
    if (!e) {
      const nom = limpio((f.supervisor || f.gerente).replace(/\s*\[.*\]$/, ''));
      const c = o.equipos.filter((x) => limpio(x.nombre) === nom);
      if (c.length > 1) return mal('Hay dos equipos con ese nombre: usá la fila original del Excel, con su código');
      e = c[0];
    }
    if (!e) return mal('Ese equipo ya no existe o quedó sin usuarios activos');
    const p = limpio(f.pasa);
    const ref = { origen: o.clave, cabeza_id: e.cabeza_id, nombre: e.nombre };
    if (!p) return vacias.push({ fila: n, ...ref });
    if (['no', 'n', '0'].includes(p)) return no.push(ref);
    if (!['si', 's', 'x', '1', 'ok', 'pasa'].includes(p)) return mal(`"¿Pasa?" tiene que ser Sí o No (dice "${f.pasa}")`);
    const d = destinos.find((x) => x.slug === limpio(f.destino) || limpio(x.nombre) === limpio(f.destino));
    if (!d) return mal(f.destino ? `No existe el CRM de destino "${f.destino}"` : 'Falta el CRM de destino');
    // Quiénes: vacío = todo el equipo
    const usuarios = [];
    const lista = partir(f.quienes);
    for (const nom of lista) {
      const exacto = e.usuarios.filter((u) => limpio(u.login) === limpio(nom));
      const c = exacto.length === 1 ? exacto : e.usuarios.filter((u) => limpio(u.name) === limpio(nom));
      if (c.length !== 1) return mal(c.length ? `Hay dos personas llamadas "${nom}" en ese equipo: poné el usuario con el que entra` : `"${nom}" no está activo en ese equipo`);
      usuarios.push(c[0].id);
    }
    const nombres = {};
    for (const par of partir(f.nombre_nuevo)) {
      const m = /^(.+?)\s*(?:=|→|->)\s*(.+)$/.exec(par);
      const u = m && e.usuarios.find((x) => limpio(x.name) === limpio(m[1]));
      if (!u) return mal(`No entiendo "${par}" en "Nombre en el CRM nuevo": va como NOMBRE VIEJO = Nombre nuevo`);
      nombres[u.id] = m[2];
    }
    filas.push({ fila: n, o, e, d, dep: f.depende, nota: f.nota || null, usuarios: usuarios.length ? usuarios : e.usuarios.map((u) => u.id), nombres });
  });

  // "Depende de": alguien que también pasa a ese CRM, alguien que ya está ahí, o vacío = su jefe de hoy si pasa; si no, el dueño
  const pases = [];
  for (const f of filas) {
    const compas = filas.filter((x) => x !== f && x.d.slug === f.d.slug).flatMap((x) => x.usuarios.map((id) => {
      const u = x.e.usuarios.find((y) => y.id === id);
      return { origen: x.o.clave, id, name: u.name, nuevo: x.nombres[id], login: u.login };
    }));
    const pasa = (origen, id) => compas.find((c) => c.origen === origen && c.id === id);
    let depende = null;
    const t = limpio(f.dep);
    if (!t) {
      const j = f.e.jefe_id && pasa(f.o.clave, f.e.jefe_id);
      depende = j ? { tipo: 'origen', origen: j.origen, id: j.id, nombre: j.nuevo || j.name } : { tipo: 'dueno' };
    } else if (['dueno', 'owner', 'luca', 'luca caorsi'].includes(t)) depende = { tipo: 'dueno' };
    else {
      const c = compas.filter((x) => [x.name, x.nuevo, x.login].some((y) => y && limpio(y) === t));
      const ya = f.d.usuarios.filter((x) => [x.name, x.email].some((y) => limpio(y) === t));
      if (c.length === 1) depende = { tipo: 'origen', origen: c[0].origen, id: c[0].id, nombre: c[0].nuevo || c[0].name };
      else if (!c.length && ya.length === 1) depende = { tipo: 'destino', id: ya[0].id, nombre: ya[0].name };
      else {
        errores.push({ fila: f.fila, equipo: f.e.nombre, motivo: c.length + ya.length > 1 ? `Hay más de una persona llamada "${f.dep}" en ${f.d.nombre}: poné el usuario con el que entra` : `"${f.dep}" no pasa a ${f.d.nombre} ni está ahí` });
        continue;
      }
    }
    pases.push({ origen: f.o.clave, cabeza_id: f.e.cabeza_id, nombre: f.e.nombre, destino_slug: f.d.slug, depende_de: depende, usuarios: f.usuarios, nombres: f.nombres, nota: f.nota ? f.nota.slice(0, 500) : null });
  }
  return { pases, no_pasan: no, sin_completar: vacias, errores };
}

module.exports = { armar, leer, etiqueta, COLS };
