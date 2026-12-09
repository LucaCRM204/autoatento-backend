/**
 * Carga de la base de leads fríos de una campaña (Excel o CSV).
 *
 *   1. leer(): filas del archivo y columnas, con un mapeo sugerido (nombre, teléfono, qué consultó,
 *      cuándo, con quién habló, notas; el resto puede ir como contexto extra).
 *   2. procesar(): normaliza teléfonos (+54 9), saca duplicados e inválidos, y marca los que están
 *      en el Registro No Llame o en "no llamar más". Devuelve el resumen (no guarda nada).
 *   3. confirmar(): con el check "son leads propios", carga los válidos en la campaña.
 * Nada de bases compradas: solo gente que alguna vez contactó o le compró a la cuenta.
 */
const ExcelJS = require('exceljs');
const pool = require('../../db');
const tel = require('./telefono');
const cumplimiento = require('./cumplimiento');

const MAX_FILAS = 20000;
const CAMPOS = ['nombre', 'apellido', 'telefono', 'consulta', 'cuando', 'con_quien', 'notas'];
const SUGERIDOS = {
  telefono: /tel[eé]f|celular|cel\b|m[oó]vil|whats|phone|n[uú]mero/i,
  apellido: /apellido|last.?name/i,
  nombre: /^nombre|name|cliente|contacto|raz[oó]n/i,
  consulta: /consult|inter[eé]s|producto|modelo|servicio|motivo|pedido/i,
  cuando: /fecha|cu[aá]ndo|date|d[ií]a/i,
  con_quien: /vendedor|asesor|atendi|con qui[eé]n|responsable|agente/i,
  notas: /nota|coment|observ|detalle/i,
};

const err = (m, status = 400) => Object.assign(new Error(m), { status });
const celda = (v) => {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') return String(v.text ?? v.result ?? (Array.isArray(v.richText) ? v.richText.map((r) => r.text).join('') : '') ?? '').trim();
  return String(v).trim();
};

function csv(texto) {
  const lineas = texto.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  if (!lineas.length) return [];
  const sep = [';', ',', '\t'].map((s) => [s, (lineas[0].match(new RegExp(s === '\t' ? '\\t' : `\\${s}`, 'g')) || []).length]).sort((a, b) => b[1] - a[1])[0][0];
  return lineas.map((l) => {
    const out = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l[i];
      if (q) {
        if (ch === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === sep) { out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    out.push(cur.trim());
    return out;
  });
}

/** archivo = { nombre, base64 } -> { columnas, filas (sin encabezado), mapeo sugerido } */
async function leer({ nombre = '', base64 = '' } = {}) {
  const buf = Buffer.from(String(base64 || ''), 'base64');
  if (!buf.length) throw err('Subí un archivo Excel o CSV');
  let filas;
  if (/\.xlsx$/i.test(nombre) || buf.subarray(0, 2).toString() === 'PK') {
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(buf); } catch { throw err('No pude leer el Excel (usá .xlsx o .csv)'); }
    const ws = wb.worksheets[0];
    if (!ws) throw err('El Excel no tiene hojas');
    filas = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      const vals = row.values.slice(1).map(celda);
      if (vals.some(Boolean)) filas.push(vals);
    });
  } else if (/\.xls$/i.test(nombre)) {
    throw err('Guardá el archivo como .xlsx o .csv (el formato .xls viejo no se puede leer)');
  } else {
    filas = csv(buf.toString('utf8'));
  }
  if (filas.length < 2) throw err('El archivo no tiene datos (la primera fila tiene que ser el encabezado)');
  if (filas.length - 1 > MAX_FILAS) throw err(`Máximo ${MAX_FILAS} filas por archivo`);
  const columnas = filas[0].map((c, i) => c || `Columna ${i + 1}`);
  const mapeo = {};
  const usadas = new Set();
  for (const [campo, re] of Object.entries(SUGERIDOS)) {
    const i = columnas.findIndex((c, k) => !usadas.has(k) && re.test(c));
    if (i >= 0) { mapeo[campo] = i; usadas.add(i); }
  }
  if (mapeo.telefono === undefined) {
    // Sin encabezado reconocible: la columna con más teléfonos válidos
    const puntaje = columnas.map((_, i) => filas.slice(1, 50).filter((f) => tel.normalizar(f[i]).ok).length);
    const mejor = puntaje.indexOf(Math.max(...puntaje));
    if (puntaje[mejor] > 0) mapeo.telefono = mejor;
  }
  mapeo.extra = columnas.map((_, i) => i).filter((i) => !Object.values(mapeo).includes(i));
  return { columnas, filas: filas.slice(1), mapeo, ejemplo: filas.slice(1, 6) };
}

/** Aplica el mapeo y arma el resumen. No guarda nada. */
async function procesar(filas, mapeo, { campaniaId = null, columnas = [] } = {}) {
  if (mapeo?.telefono === undefined || mapeo?.telefono === null || mapeo.telefono === '') throw err('Elegí la columna del teléfono');
  const col = (f, k) => (mapeo[k] === undefined || mapeo[k] === null || mapeo[k] === '' ? '' : String(f[Number(mapeo[k])] ?? '').trim());
  const vistos = new Set();
  const validos = [];
  const invalidos = [];
  let duplicados = 0;
  filas.forEach((f, i) => {
    const crudo = col(f, 'telefono');
    const n = tel.normalizar(crudo);
    if (!n.ok) { invalidos.push({ fila: i + 2, telefono: crudo, motivo: n.motivo }); return; }
    if (vistos.has(n.tel)) { duplicados++; return; }
    vistos.add(n.tel);
    const extra = {};
    for (const k of (Array.isArray(mapeo.extra) ? mapeo.extra : [])) {
      const v = String(f[Number(k)] ?? '').trim();
      if (v) extra[String(columnas[k] || `Columna ${Number(k) + 1}`).slice(0, 40)] = v.slice(0, 200);
    }
    const contexto = Object.fromEntries(['consulta', 'cuando', 'con_quien', 'notas'].map((k) => [k, col(f, k).slice(0, 300)]).filter(([, v]) => v));
    if (Object.keys(extra).length) contexto.extra = extra;
    validos.push({ nombre: [col(f, 'nombre'), col(f, 'apellido')].filter(Boolean).join(' ').slice(0, 120) || null, telefono: n.tel, contexto });
  });
  const tels = validos.map((v) => v.telefono);
  const [nollame, nollamar] = await Promise.all([cumplimiento.enRegistro(tels), cumplimiento.enNoLlamar(tels)]);
  let enCampania = new Set();
  if (campaniaId) {
    const [rows] = await pool.query('SELECT telefono FROM ll_contactos WHERE campania_id = ?', [campaniaId]);
    enCampania = new Set(rows.map((r) => r.telefono));
  }
  const cargar = validos.filter((v) => !nollame.has(v.telefono) && !nollamar.has(v.telefono) && !enCampania.has(v.telefono));
  return {
    resumen: {
      filas: filas.length, validos: validos.length, invalidos: invalidos.length, duplicados,
      en_registro_no_llame: nollame.size, en_no_llamar: nollamar.size, ya_en_campania: validos.filter((v) => enCampania.has(v.telefono)).length,
      a_cargar: cargar.length,
    },
    invalidos: invalidos.slice(0, 50),
    ejemplo: cargar.slice(0, 5).map((v) => ({ ...v, formato: tel.formato(v.telefono) })),
    cargar,
  };
}

/** Carga los contactos en la campaña. propios = el cliente confirmó que son leads propios. */
async function confirmar(campaniaId, cargar, { propios, userId }) {
  if (propios !== true) throw err('Confirmá que son leads propios (gente que alguna vez te contactó o te compró). No se pueden usar bases compradas.');
  let n = 0;
  for (let i = 0; i < cargar.length; i += 500) {
    const lote = cargar.slice(i, i + 500);
    const [r] = await pool.query(
      `INSERT IGNORE INTO ll_contactos (campania_id, nombre, telefono, contexto) VALUES ${lote.map(() => '(?, ?, ?, ?)').join(', ')}`,
      lote.flatMap((v) => [campaniaId, v.nombre, v.telefono, JSON.stringify(v.contexto || {})]));
    n += r.affectedRows;
  }
  await pool.query('UPDATE ll_campanias SET propios_confirmado_por = ?, propios_confirmado_at = UTC_TIMESTAMP() WHERE id = ?', [userId || null, campaniaId]);
  // Si la campaña había terminado sin contactos, vuelve a pausada para poder arrancarla
  await pool.query("UPDATE ll_campanias SET estado = 'pausada', pausa_motivo = 'Se cargaron contactos nuevos' WHERE id = ? AND estado = 'terminada'", [campaniaId]);
  return n;
}

module.exports = { leer, procesar, confirmar, csv, CAMPOS, MAX_FILAS };
