/**
 * ============================================
 * PASE DE EQUIPOS: vista previa, ejecución, repetición y deshacer
 * ============================================
 * Un pase = usuarios elegidos de un CRM viejo -> un CRM de la plataforma, con sus leads y todo lo que
 * cuelga de ellos. Los ids cambian; pase_mapa (en la base del CRM nuevo) guarda la equivalencia.
 *   - El CRM viejo se abre en solo lectura (services/pase/origen.js).
 *   - En el CRM nuevo todo va en UNA transacción: si algo falla o los totales no cierran, no queda nada.
 *   - Repetir: agrega lo nuevo y actualiza los leads que nadie tocó acá; lo cambiado acá no se pisa.
 *   - Deshacer: borra solo lo que creó ese pase. Los usuarios unificados no se tocan.
 */
const crypto = require('crypto');
const { getControlPool } = require('../../tenancy/control');
const registry = require('../../tenancy/registry');
const rolesSvc = require('../roles');
const { limpio } = require('../marcasVendedor');
const origen = require('./origen');
const { real, trabaja } = require('./marcas');

const { err, PASAN } = origen;
const LOTE = 500;
const SISTEMA = 'crm-anterior@sistema.local';
const q = (s) => `\`${String(s).replace(/`/g, '``')}\``;
const parse = (v, d) => (v == null ? d : typeof v === 'object' ? v : JSON.parse(v));
const tel10 = (t) => { const d = String(t || '').replace(/\D/g, '').slice(-10); return d.length >= 8 ? d : null; };
const trozos = (l, n = LOTE) => { const o = []; for (let i = 0; i < l.length; i += n) o.push(l.slice(i, i + n)); return o; };
const HUELLA = ['nombre', 'telefono', 'modelo', 'marca', 'notas', 'estado', 'fuente', 'assigned_to', 'infoUsado', 'formaPago', 'observaciones'];
const huella = (f) => crypto.createHash('sha1').update(JSON.stringify(HUELLA.map((k) => (f[k] == null ? null : String(f[k]))))).digest('hex');

// ---------- filas de control ----------
function deFila(r) {
  if (!r) return null;
  return {
    ...r, depende_de: parse(r.depende_de, { tipo: 'dueno' }), usuarios: parse(r.usuarios, []), nombres: parse(r.nombres, {}) || {},
    opciones: parse(r.opciones, {}), vista: parse(r.vista, null), resultado: parse(r.resultado, null),
  };
}
async function obtener(id) {
  const [[r]] = await getControlPool().execute('SELECT * FROM pases WHERE id = ?', [Number(id)]);
  if (!r) throw err('Ese pase no existe', 404);
  return deFila(r);
}
async function lista(where = '1=1', params = []) {
  const [rows] = await getControlPool().query(`SELECT * FROM pases WHERE ${where} ORDER BY destino_slug, id`, params);
  return rows.map(deFila);
}
async function tenantDestino(slug) {
  registry.invalidate();
  const t = await registry.getBySlug(slug);
  if (!t) throw err(`No existe el CRM de destino "${slug}"`, 404);
  if (t.estado !== 'activo') throw err(`El CRM ${t.nombre} no está activo`, 409);
  return t;
}
async function abrirDestino(t) {
  const c = await origen.conectar(registry.dbUrlOf(t));
  if (!await origen.hayTabla(c, 'pase_mapa')) { await c.end(); throw err(`Falta aplicar las migraciones en ${t.nombre}`, 409); }
  return c;
}

/**
 * inactivos: qué hacer con los leads de vendedores inactivos: 'no' | 'supervisor' | 'repartir' (por turnos entre
 *   los vendedores activos del mismo equipo, en estado rellamado; conservan fuente, notas e historial).
 *   Los vendidos no se reparten: siguen vendidos, a cargo del supervisor, con el nombre de quien vendió.
 * repartir_en: 'equipo' | 'crm' (entre los vendedores de los OTROS equipos de ese CRM viejo que pasan al mismo destino).
 * entregan: ids de usuarios ACTIVOS que no pasan y cuyos leads se tratan como los de un inactivo (van a los vendedores de este pase).
 * primero: este pase corre antes que los demás de su CRM (ej. scoring: las ventas de los otros equipos quedan a su nombre).
 * roles: { idUsuarioViejo: role_id } para quien cambia de rol en el CRM nuevo. bloqueados: nadie entra hasta desbloquearlos.
 */
const opcionesDe = (p) => ({ desde: p.opciones?.desde || origen.haceMeses(), estados: Array.isArray(p.opciones?.estados) ? p.opciones.estados : null,
  dudosas: !!p.opciones?.dudosas, inactivos: ['supervisor', 'repartir'].includes(p.opciones?.inactivos) ? p.opciones.inactivos : 'no', repetidos: p.opciones?.repetidos === 'saltear' ? 'saltear' : 'pasar',
  bloqueados: !!p.opciones?.bloqueados, repartir_en: p.opciones?.repartir_en === 'crm' ? 'crm' : 'equipo',
  entregan: (Array.isArray(p.opciones?.entregan) ? p.opciones.entregan : []).map(Number).filter((n) => n > 0), primero: !!p.opciones?.primero,
  roles: Object.fromEntries(Object.entries(p.opciones?.roles || {}).filter(([k, v]) => p.usuarios?.map(Number).includes(Number(k)) && Number(v) > 0).map(([k, v]) => [k, Number(v)])) });

// ---------- lectura común (vista previa y ejecución) ----------
async function mapaDe(dst, org, tabla) {
  const [r] = await dst.query('SELECT origen_id, destino_id, huella, pase_id, creado FROM pase_mapa WHERE origen = ? AND tabla = ?', [org, tabla]);
  return new Map(r.map((x) => [String(x.origen_id), { ...x, destino_id: Number(x.destino_id) }]));
}

/** Lee el CRM viejo y decide qué pasa. No escribe nada. */
async function reunir(src, dst, perfil, p, t) {
  const op = opcionesDe(p);
  const todos = await origen.usuarios(src, perfil);
  const porId = new Map(todos.map((u) => [u.id, u]));
  const elegidos = p.usuarios.map((id) => porId.get(Number(id))).filter(Boolean);
  const pasan = elegidos.filter((u) => u.active && !u.sistema).map((u) => (op.roles[u.id] ? { ...u, rol_id: op.roles[u.id] } : u));
  const ids = new Set(pasan.map((u) => u.id));
  // Vendedores inactivos de los equipos que pasan: sus leads no tienen vendedor activo
  // (también los de un equipo cuyo supervisor está inactivo, si acá pasan los vendedores que le quedan)
  const vendedores = pasan.filter((u) => u.rol_id === 5);
  const sinLider = new Set(vendedores.map((u) => u.reportsTo).filter((j) => j && !ids.has(j) && porId.get(j) && !porId.get(j).active));
  const entregan = new Set(op.entregan.filter((id) => !ids.has(id)));
  const inactivos = todos.filter((u) => entregan.has(u.id) || !u.active && !u.sistema && (ids.has(u.reportsTo) || (op.inactivos === 'repartir' && (sinLider.has(u.reportsTo) || sinLider.has(u.id)))));
  const idsInactivos = new Set(inactivos.map((u) => u.id));
  const delCrm = [];
  if (op.inactivos === 'repartir' && op.repartir_en === 'crm') {
    const otros = await lista('destino_slug = ? AND origen = ? AND id <> ?', [p.destino_slug, p.origen, p.id || 0]);
    for (const o of otros) for (const id of o.usuarios.map(Number)) {
      const u = porId.get(id);
      if (u && u.active && !u.sistema && (opcionesDe(o).roles[id] || u.rol_id) === 5 && !ids.has(id) && !delCrm.includes(u)) delCrm.push(u);
    }
    delCrm.sort((a, b) => a.id - b.id);
  }
  /** A cargo de quién queda un vendido de un vendedor inactivo: su supervisor o, si no pasa, el que sigue para arriba. */
  const aCargo = (v) => {
    const vistos = new Set();
    for (let j = porId.get(v.reportsTo); j && !vistos.has(j.id); j = porId.get(j.reportsTo)) { if (ids.has(j.id)) return j.id; vistos.add(j.id); }
    return null; // el jefe del equipo en el CRM nuevo
  };
  const equipoDe = (v) => { if (op.repartir_en === 'crm') return delCrm; if (entregan.has(v.id)) return vendedores; const l = vendedores.filter((u) => u.reportsTo === v.reportsTo); return l.length ? l : vendedores.filter((u) => u.reportsTo === v.id); };
  const mapaLeads = await mapaDe(dst, p.origen, 'leads');
  const deEste = [...mapaLeads].filter(([, m]) => m.pase_id === p.id).map(([id]) => Number(id));

  const duenos = [...ids, ...inactivos.map((u) => u.id)];
  const leads = [];
  if (duenos.length) {
    const estados = op.estados || PASAN;
    // Los vendidos se cuentan por la fecha de la venta; el resto, por la fecha en que entró el lead
    const otros = estados.filter((e) => e !== 'vendido');
    if (otros.length) {
      const [r] = await src.query(`SELECT * FROM leads WHERE assigned_to IN (?) AND created_at >= ? AND (estado IN (?)${otros.includes('nuevo') ? ' OR estado IS NULL' : ''})`, [duenos, op.desde, otros]);
      leads.push(...r);
    }
    if (estados.includes('vendido')) {
      for (const g of trozos([...(await origen.vendidosDesde(src, op.desde, duenos)).keys()])) leads.push(...(await src.query('SELECT * FROM leads WHERE id IN (?)', [g]))[0]);
    }
    leads.sort((a, b) => a.id - b.id);
  }
  // Los que ya pasó este pase siguen contando aunque hayan cambiado de estado en el CRM viejo
  const vistos = new Set(leads.map((l) => Number(l.id)));
  for (const l of trozos(deEste.filter((id) => !vistos.has(id)))) {
    const [r] = await src.query('SELECT * FROM leads WHERE id IN (?)', [l]);
    leads.push(...r.filter((x) => ids.has(Number(x.assigned_to)) || (op.inactivos !== 'no' && idsInactivos.has(Number(x.assigned_to)))));
  }

  const [telsD] = await dst.query('SELECT id, nombre, telefono FROM leads WHERE telefono IS NOT NULL');
  const propios = new Set([...mapaLeads.values()].map((m) => m.destino_id));
  const telsDestino = new Map();
  for (const x of telsD) { const k = tel10(x.telefono); if (k && !propios.has(Number(x.id))) telsDestino.set(k, x); }

  // Reparto por turnos: el que ya pasó se queda con el vendedor que le tocó
  const dueno = new Map();
  if (op.inactivos === 'repartir' && mapaLeads.size) {
    const viejoDe = new Map([...await mapaDe(dst, p.origen, 'users')].map(([k, m]) => [m.destino_id, Number(k)]));
    const [a] = await dst.query("SELECT m.origen_id o, l.assigned_to a FROM pase_mapa m JOIN leads l ON l.id = m.destino_id WHERE m.origen = ? AND m.tabla = 'leads'", [p.origen]);
    for (const x of a) dueno.set(String(x.o), viejoDe.get(Number(x.a)));
  }
  const turnos = new Map();
  const turno = (v, id) => {
    const eq = equipoDe(v);
    const ya = dueno.get(String(id));
    if (!eq.length || eq.some((u) => u.id === ya)) return ya || null;
    const k = op.repartir_en === 'crm' ? 'crm' : eq[0].reportsTo; const n = turnos.get(k) || 0;
    turnos.set(k, n + 1);
    return eq[n % eq.length].id;
  };

  const ventas = await origen.fechasDeVenta(src, leads.filter((l) => l.estado === 'vendido'));

  const r = { pasan: [], noTrabaja: [], dudosos: [], deInactivos: [], repetidos: [], sinEquipo: [] };
  for (const l of leads) {
    const v = porId.get(Number(l.assigned_to));
    const inactivo = !ids.has(v.id);
    const m = real(l, { perfil, marcasVendedor: v.marcas });
    const x = { ...l, id: Number(l.id), vendedor: v, marcaReal: m.marca, como: m.como, asignar: inactivo ? v.reportsTo : v.id };
    const vendido = l.estado === 'vendido';
    if (vendido) { x.vendido_at = ventas.get(x.id); x.vendido_por = nombreDe(p, v); }
    const ya = mapaLeads.has(String(x.id));
    if (!ya) {
      if (m.como === 'dudosa' && !op.dudosas) { r.dudosos.push(x); continue; }
      if (m.como !== 'dudosa' && !trabaja(t.config, m.marca)) { r.noTrabaja.push(x); continue; }
      if (inactivo) { r.deInactivos.push(x); if (op.inactivos === 'no') continue; }
      if (inactivo && !vendido && op.inactivos === 'repartir' && !equipoDe(v).length) { r.sinEquipo.push(x); continue; }
      const k = tel10(l.telefono);
      if (k && telsDestino.has(k)) { r.repetidos.push(x); if (op.repetidos === 'saltear') continue; }
    }
    if (inactivo && vendido) x.asignar = aCargo(v);
    else if (inactivo && op.inactivos === 'repartir') { x.asignar = turno(v, x.id); x.estado = 'rellamado'; if (!x.asignar) { r.sinEquipo.push(x); continue; } }
    if (m.como === 'dudosa') x.marcaReal = null;
    r.pasan.push(x);
  }
  return { ...r, op, todos, porId, elegidos, usuariosPasan: pasan, ids, inactivos, mapaLeads, desaparecidos: p.usuarios.length - elegidos.length };
}

const agrupar = (l, f) => { const m = new Map(); for (const x of l) { const k = f(x); m.set(k, (m.get(k) || 0) + 1); } return [...m].map(([k, n]) => ({ k, n })).sort((a, b) => b.n - a.n); };
const porVendedorMarca = (l) => agrupar(l, (x) => `${x.vendedor.name}\u0000${x.marcaReal || 'sin marca'}`).map(({ k, n }) => { const [vendedor, marca] = k.split('\u0000'); return { vendedor, marca, n }; });
const nombreDe = (p, u) => String(p.nombres?.[u.id] || u.name || u.email).slice(0, 100);

/** A quién reporta en el CRM nuevo la cabeza del equipo -> { id, nombre } | { falta, nombre } */
async function resolverJefe(dst, p) {
  const d = p.depende_de || { tipo: 'dueno' };
  if (d.tipo === 'origen') {
    const [[m]] = await dst.query("SELECT u.id, u.name FROM pase_mapa m JOIN users u ON u.id = m.destino_id WHERE m.origen = ? AND m.tabla = 'users' AND m.origen_id = ?", [d.origen || p.origen, String(d.id)]);
    if (m) return { id: Number(m.id), nombre: m.name };
    const otros = await lista("destino_slug = ? AND origen = ? AND estado IN ('borrador','error','corriendo','deshecho') AND id <> ?", [p.destino_slug, d.origen || p.origen, p.id]);
    const o = otros.find((x) => x.usuarios.map(Number).includes(Number(d.id)));
    return { falta: true, pase_id: o?.id || null, nombre: d.nombre || `#${d.id}` };
  }
  if (d.tipo === 'destino') {
    const [[u]] = await dst.query('SELECT id, name FROM users WHERE id = ? AND active = 1', [Number(d.id)]);
    return u ? { id: Number(u.id), nombre: u.name } : { falta: true, nombre: `usuario #${d.id} del CRM nuevo` };
  }
  const [[u]] = await dst.query('SELECT id, name FROM users WHERE role_id = 1 AND active = 1 ORDER BY id LIMIT 1');
  return u ? { id: Number(u.id), nombre: u.name } : { falta: true, nombre: 'el dueño' };
}

/** Vista previa: qué pasa, qué no y por qué. No escribe en ningún CRM. */
async function analizar(p, { guardar = true } = {}) {
  const t = await tenantDestino(p.destino_slug);
  const dst = await abrirDestino(t);
  let v;
  try {
    v = await origen.leer(p.origen, async (src, perfil) => {
      const d = await reunir(src, dst, perfil, p, t);
      const [uD] = await dst.query("SELECT id, name, email, active, role_id FROM users WHERE email NOT LIKE '%@sistema.local'");
      const porLogin = new Map(uD.map((u) => [String(u.email).toLowerCase(), u]));
      const mapaU = await mapaDe(dst, p.origen, 'users');
      const [rol] = await dst.query('SELECT id, nombre FROM roles');
      const roles = new Map(rol.map((x) => [Number(x.id), x.nombre]));
      const otros = await lista("id <> ? AND estado IN ('borrador','error','corriendo','pasado')", [p.id || 0]);
      const problemas = []; const avisos = [];
      const cuenta = new Map(agrupar(d.pasan, (l) => l.asignar).map((x) => [x.k, x.n]));
      const usuarios = d.usuariosPasan.map((u) => {
        const login = String(u.email || '').toLowerCase();
        const existe = porLogin.get(login);
        const ya = mapaU.get(String(u.id));
        if (!roles.has(u.rol_id)) problemas.push(`${t.nombre} no tiene el rol de ${u.name} (${u.role})`);
        if (!/^\$2[aby]\$/.test(String(u.password || ''))) avisos.push(`${u.name} no tiene una clave válida en el CRM viejo: va a necesitar un link para elegir una`);
        if (!ya && existe && !existe.active) avisos.push(`${u.name}: el usuario "${u.email}" ya existe en ${t.nombre} pero está desactivado`);
        const nombre = nombreDe(p, u);
        const parecido = !ya && !existe && uD.find((x) => limpio(x.name) === limpio(nombre));
        if (parecido) avisos.push(`${nombre}: en ${t.nombre} hay otra persona con el mismo nombre y otro usuario ("${parecido.email}"). Revisá si es la misma`);
        for (const o of otros) if (o.origen === p.origen && o.usuarios.map(Number).includes(u.id)) avisos.push(`${u.name} también está en otro pase (${o.nombre} → ${o.destino_slug})`);
        const jefe = d.ids.has(u.reportsTo) ? nombreDe(p, d.porId.get(u.reportsTo)) : null;
        return { id: u.id, nombre, nombre_viejo: nombre === u.name ? null : u.name, login: u.email, rol: roles.get(u.rol_id) || u.role, rol_id: u.rol_id, jefe, leads: cuenta.get(u.id) || 0,
          en_destino: ya ? 'ya_paso' : existe ? 'se_unifica' : 'nuevo', unifica_con: !ya && existe ? existe.name : null };
      });
      if (!usuarios.length) problemas.push('No quedó ningún usuario activo para pasar');
      const fuera = d.elegidos.filter((u) => !u.active);
      if (fuera.length) avisos.push(`Ya no están activos y no pasan: ${fuera.map((u) => u.name).join(', ')}`);
      if (d.desaparecidos) avisos.push(`${d.desaparecidos} usuario(s) elegidos ya no existen en el CRM viejo`);
      const jefe = await resolverJefe(dst, p);
      if (jefe.falta && !jefe.pase_id) problemas.push(`Depende de ${jefe.nombre}, que no está en ${t.nombre} ni en otro pase`);
      const yaPasados = d.pasan.filter((l) => d.mapaLeads.has(String(l.id))).length;
      return {
        usuarios, depende_de: { nombre: jefe.nombre, pendiente: !!jefe.falta, pase_id: jefe.pase_id || null },
        leads: {
          total: d.pasan.length, vendidos: d.pasan.filter((l) => l.estado === 'vendido').length, nuevos: d.pasan.length - yaPasados, ya_pasados: yaPasados,
          por_estado: agrupar(d.pasan, (l) => l.estado || 'nuevo'), por_marca: agrupar(d.pasan, (l) => l.marcaReal || 'sin marca'),
          marca_deducida: d.pasan.filter((l) => ['modelo', 'vendedor'].includes(l.como) && limpio(l.marca) !== l.marcaReal).length,
        },
        no_pasan: { marca: { n: d.noTrabaja.length, detalle: porVendedorMarca(d.noTrabaja) }, dudosos: { n: d.dudosos.length, detalle: porVendedorMarca(d.dudosos) } },
        sin_vendedor_activo: { n: d.deInactivos.length, pasan: d.op.inactivos !== 'no', como: d.op.inactivos, sin_equipo: d.sinEquipo.length,
          reparto: d.op.inactivos === 'repartir' ? agrupar(d.pasan.filter((l) => !d.ids.has(l.vendedor.id) && l.estado !== 'vendido'), (l) => nombreDe(p, d.porId.get(l.asignar))).map((x) => ({ vendedor: x.k, n: x.n })) : [], vendidos: d.pasan.filter((l) => !d.ids.has(l.vendedor.id) && l.estado === 'vendido').length,
          detalle: agrupar(d.deInactivos, (l) => l.vendedor.name).map((x) => ({ vendedor: x.k, n: x.n })) },
        telefonos_repetidos: { n: d.repetidos.length, pasan: d.op.repetidos === 'pasar' },
        opciones: d.op, problemas: [...new Set(problemas)], avisos: [...new Set(avisos)],
      };
    });
  } finally {
    await dst.end().catch(() => {});
  }
  if (guardar && p.id) await getControlPool().execute('UPDATE pases SET vista = ?, vista_at = NOW() WHERE id = ?', [JSON.stringify(v), p.id]);
  return v;
}

// ---------- ejecución ----------
async function columnas(c, t) {
  const [r] = await c.query("SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND EXTRA NOT IN ('VIRTUAL GENERATED', 'STORED GENERATED')", [t]);
  return r.map((x) => x.c);
}

/** Inserta filas (sin id) y anota la equivalencia. Los ids de un INSERT múltiple de filas conocidas son consecutivos en InnoDB. */
async function insertar(dst, ctx, tabla, filas, { mapear = true } = {}) {
  if (!filas.length) return [];
  const cols = ctx.cols[tabla] ??= (await columnas(dst, tabla)).filter((c) => c !== 'id');
  const usar = cols.filter((c) => filas.some((f) => f.datos[c] !== undefined));
  const nuevos = [];
  for (const l of trozos(filas)) {
    const [r] = await dst.query(`INSERT INTO ${q(tabla)} (${usar.map(q).join(', ')}) VALUES ?`,
      [l.map((f) => usar.map((c) => { const v = f.datos[c]; return v === undefined ? null : v !== null && typeof v === 'object' && !Buffer.isBuffer(v) ? JSON.stringify(v) : v; }))]);
    if (r.affectedRows !== l.length) throw new Error(`${tabla}: se insertaron ${r.affectedRows} de ${l.length}`);
    l.forEach((f, i) => nuevos.push(r.insertId + i));
  }
  if (mapear) await anotar(dst, ctx, tabla, filas.map((f, i) => ({ origen_id: f.id, destino_id: nuevos[i], huella: f.huella })));
  return nuevos;
}
async function anotar(dst, ctx, tabla, filas) {
  for (const l of trozos(filas, 1000)) {
    await dst.query('INSERT INTO pase_mapa (origen, tabla, origen_id, destino_id, destino_clave, pase_id, creado, huella) VALUES ?',
      [l.map((f) => [ctx.p.origen, tabla, String(f.origen_id), f.destino_id ?? null, f.destino_clave ?? null, ctx.p.id, f.creado === false ? 0 : 1, f.huella || null])]);
  }
}
async function progreso(p, texto) {
  await getControlPool().execute('UPDATE pases SET progreso = ?, latido = NOW() WHERE id = ?', [texto, p.id]).catch(() => {});
}

/** Tablas que cuelgan del lead. usuario: columnas de usuario -> qué poner si esa persona no pasó. */
const HIJAS = [
  { tabla: 'notas_internas', usuario: { user_id: 'sistema' } },
  { tabla: 'lead_history', usuario: { user_id: null } },
  { tabla: 'recordatorios', usuario: { created_by: 'asignado' } },
  { tabla: 'tareas_asignadas', usuario: { asignado_a: 'asignado', created_by: 'sistema', completada_por: null } },
  { tabla: 'call_logs', usuario: { user_id: 'asignado' } },
  { tabla: 'ventas_scoring', soloScoring: true, usuario: { vendedor_id: 'asignado', supervisor_id: null, scoring_user_id: null, cobranza_user_id: null, autorizado_por: null, observada_por: null, resuelta_por: null, rechazado_por: null } },
];

/** reunido: lista ya armada (sincronización); registro: [] donde anota qué pisó y qué dejó por estar tocado en el nuevo. */
async function copiar(src, dst, perfil, p, t, { reunido = null, registro = null } = {}) {
  const ctx = { p, cols: {} };
  const d = reunido || await reunir(src, dst, perfil, p, t);
  if (!d.usuariosPasan.length) throw err('No quedó ningún usuario activo para pasar', 409);
  const res = { usuarios: { creados: 0, unificados: 0, ya_estaban: 0 }, leads: { creados: 0, actualizados: 0, sin_cambios: 0, cambiados_en_nuevo: 0, borrados_en_nuevo: 0 }, filas: {} };

  // --- usuarios ---
  await progreso(p, 'Pasando usuarios');
  const jefe = await resolverJefe(dst, p);
  if (jefe.falta) throw err(`Primero hay que pasar a ${jefe.nombre}: este equipo depende de esa persona`, 409);
  const mapaU = await mapaDe(dst, p.origen, 'users');
  const [rolesD] = await dst.query('SELECT * FROM roles');
  const rol = new Map(rolesD.map((r) => [Number(r.id), rolesSvc.deFila(r)]));
  const nuevosU = [];
  for (const u of d.usuariosPasan) {
    if (mapaU.has(String(u.id))) { res.usuarios.ya_estaban++; continue; }
    const [[existe]] = await dst.query('SELECT id FROM users WHERE email = ? LIMIT 1', [u.email]);
    if (existe) {
      await anotar(dst, ctx, 'users', [{ origen_id: u.id, destino_id: existe.id, creado: false }]);
      mapaU.set(String(u.id), { destino_id: Number(existe.id) });
      res.usuarios.unificados++;
      continue;
    }
    if (!rol.has(u.rol_id)) throw err(`${t.nombre} no tiene el rol de ${u.name} (${u.role})`, 409);
    const [id] = await insertar(dst, ctx, 'users', [{ id: u.id, datos: {
      name: nombreDe(p, u), email: u.email, password: u.password, role: rolesSvc.legacyDe(rol.get(u.rol_id)), role_id: u.rol_id, reportsTo: null, active: 1,
      lead_percentage: u.lead_percentage ?? 0, created_at: u.created_at, telefono: u.telefono ?? null, bloqueado: d.op.bloqueados ? 1 : 0, pausado_reparto: perfil.recibeLeads && Number(u.recibe_leads) === 0 ? 1 : 0,
    } }]);
    mapaU.set(String(u.id), { destino_id: id });
    nuevosU.push({ u, id });
    res.usuarios.creados++;
  }
  for (const { u, id } of nuevosU) {
    const j = d.ids.has(u.reportsTo) ? mapaU.get(String(u.reportsTo))?.destino_id : jefe.id;
    if (u.rol_id !== 1 && j && j !== id) await dst.query('UPDATE users SET reportsTo = ? WHERE id = ?', [j, id]);
    if (u.marcas && t.modulos?.multi_marca) {
      const m = u.marcas.filter((x) => trabaja(t.config, x));
      if (m.length || !u.marcas.length) await dst.query('INSERT IGNORE INTO vendedor_marcas (usuario_id, marcas) VALUES (?, ?)', [id, JSON.stringify(m)]);
    }
  }
  const nuevoId = (id) => (id == null ? null : mapaU.get(String(id))?.destino_id ?? null);
  // Quien no pasó desde este CRM pero ya está en el nuevo con el mismo usuario de ingreso (ej. scoring que vino de otro CRM)
  const [todosD] = await dst.query("SELECT id, email FROM users WHERE role_id <> 1 AND email NOT LIKE '%@sistema.local'");
  const porIngreso = new Map(todosD.map((u) => [String(u.email).toLowerCase(), Number(u.id)]));
  const autor = (id) => nuevoId(id) ?? (id == null ? null : porIngreso.get(String(d.porId.get(Number(id))?.email || '').toLowerCase()) ?? null);
  let sistemaId = null;
  const sistema = async () => {
    if (sistemaId) return sistemaId;
    const [[s]] = await dst.query('SELECT id FROM users WHERE email = ?', [SISTEMA]);
    if (s) return (sistemaId = Number(s.id));
    const [r] = await dst.query("INSERT INTO users (name, email, password, role, role_id, active) VALUES ('CRM anterior', ?, '!', 'vendedor', 5, 0)", [SISTEMA]);
    return (sistemaId = r.insertId);
  };

  // --- leads ---
  await progreso(p, `Pasando ${d.pasan.length} leads`);
  const conScoring = !!t.modulos?.scoring;
  const datosLead = (l) => {
    const { id, vendedor, marcaReal, como, asignar, created_by, estado, ...f } = l; // eslint-disable-line no-unused-vars
    return { ...f, marca: marcaReal, estado: !conScoring && ['rechazado_supervisor', 'rechazado_scoring'].includes(estado) ? 'perdido' : estado || 'nuevo',
      nombre: f.nombre ?? '', assigned_to: nuevoId(asignar) ?? (estado === 'vendido' ? jefe.id : null), created_by: nuevoId(created_by), current_offer_to: null, pending_acceptance: 0, acceptance_expires_at: null, acceptance_attempts: null };
  };
  const sinDueno = d.pasan.filter((l) => l.asignar && !nuevoId(l.asignar));
  if (sinDueno.length) throw err(`Primero hay que pasar a ${nombreDe(p, d.porId.get(sinDueno[0].asignar))}: recibe leads de este equipo`, 409);
  const crear = []; const revisar = [];
  for (const l of d.pasan) (d.mapaLeads.has(String(l.id)) ? revisar : crear).push(l);
  const filas = crear.map((l) => { const datos = datosLead(l); return { id: l.id, datos, huella: huella(datos) }; });
  const idsN = await insertar(dst, ctx, 'leads', filas);
  const mapaL = new Map([...d.mapaLeads].map(([k, m]) => [k, m.destino_id]));
  filas.forEach((f, i) => mapaL.set(String(f.id), idsN[i]));
  res.leads.creados = filas.length;
  const colsLead = ctx.cols.leads ??= (await columnas(dst, 'leads')).filter((c) => c !== 'id');
  const intactos = new Set(filas.map((f) => String(f.id)));
  const vivos = new Set(intactos);
  for (const g of trozos(revisar)) {
    const [act] = await dst.query('SELECT * FROM leads WHERE id IN (?)', [g.map((l) => mapaL.get(String(l.id)))]);
    const porD = new Map(act.map((x) => [Number(x.id), x]));
    for (const l of g) {
      const m = d.mapaLeads.get(String(l.id));
      const a = porD.get(m.destino_id);
      if (!a) { res.leads.borrados_en_nuevo++; continue; }
      vivos.add(String(l.id));
      if (huella(a) !== m.huella) { res.leads.cambiados_en_nuevo++; registro?.push({ que: 'vale_el_nuevo', id: m.destino_id, viejo: l.id, nombre: a.nombre, estado_nuevo: a.estado, estado_viejo: l.estado, a_nuevo: a.assigned_to, a_viejo: nuevoId(l.asignar) }); continue; }
      intactos.add(String(l.id));
      const datos = datosLead(l);
      if (!datos.marca) datos.marca = a.marca;
      const h = huella(datos);
      if (h === m.huella) {
        // Mismos datos, pero pudo cambiar una fecha (ej. pasó a otro estado y volvió)
        const fechas = registro ? ['last_status_change', 'assigned_at', 'vendido_at', 'vendido_por', 'fecha'].filter((c) => colsLead.includes(c) && datos[c] !== undefined && String(a[c]) !== String(datos[c])) : [];
        if (fechas.length) {
          registro.push({ que: 'fechas', id: m.destino_id, viejo: l.id, antes: Object.fromEntries(fechas.map((c) => [c, a[c]])) });
          await dst.query(`UPDATE leads SET ${fechas.map((c) => `${q(c)} = ?`).join(', ')} WHERE id = ?`, [...fechas.map((c) => datos[c]), m.destino_id]);
        }
        res.leads.sin_cambios++; continue;
      }
      const cs = [...HUELLA, 'last_status_change', 'updated_at', 'vendido_at', 'vendido_por', ...(registro ? ['assigned_at', 'fecha'] : [])].filter((c) => colsLead.includes(c) && datos[c] !== undefined);
      registro?.push({ que: 'actualizado', id: m.destino_id, viejo: l.id, huella: m.huella, antes: Object.fromEntries(cs.filter((c) => String(a[c] ?? '') !== String(datos[c] ?? '')).map((c) => [c, a[c]])) });
      await dst.query(`UPDATE leads SET ${cs.map((c) => `${q(c)} = ?`).join(', ')} WHERE id = ?`, [...cs.map((c) => datos[c]), m.destino_id]);
      await dst.query("UPDATE pase_mapa SET huella = ? WHERE origen = ? AND tabla = 'leads' AND origen_id = ?", [h, p.origen, String(l.id)]);
      res.leads.actualizados++;
    }
  }

  // --- lo que cuelga de cada lead ---
  const leadsVivos = d.pasan.filter((l) => vivos.has(String(l.id)));
  const porLead = new Map(leadsVivos.map((l) => [l.id, l]));
  const esperado = {};
  const traer = async (h, padres, colPadre, destinoDe) => {
    const alias = perfil.tablas?.[h.tabla] || {};
    const deTabla = alias.de === undefined ? h.tabla : alias.de;
    if (!deTabla || !await origen.hayTabla(src, deTabla) || !await origen.hayTabla(dst, h.tabla)) return [];
    const ya = await mapaDe(dst, p.origen, h.tabla);
    const todas = [];
    for (const g of trozos(padres)) {
      const [r] = await src.query(`SELECT * FROM ${q(deTabla)} WHERE ${q(colPadre)} IN (?) ORDER BY id`, [g]);
      for (const x of r) {
        for (const [aca, alla] of Object.entries(alias.columnas || {})) x[aca] = x[alla];
        for (const [c, m] of Object.entries(alias.valores || {})) x[c] = m[x[c]] || x[c];
      }
      todas.push(...r);
    }
    esperado[h.tabla] = todas.map((r) => String(r.id));
    const nuevas = [];
    for (const r of todas) {
      if (ya.has(String(r.id))) continue;
      const { id, ...f } = r;
      const lead = porLead.get(Number(r.lead_id));
      f[colPadre] = destinoDe(r);
      for (const [c, si] of Object.entries(h.usuario || {})) {
        if (r[c] === undefined) continue;
        f[c] = autor(r[c]) ?? (r[c] == null && si === null ? null : si === 'sistema' ? await sistema() : si === 'asignado' && lead ? nuevoId(lead.asignar) ?? jefe.id : null);
        // Si quien lo escribió no está en el CRM nuevo, su nombre queda en el texto
        if (h.firmar && r[c] != null && !autor(r[c]) && si === 'sistema' && d.porId.get(Number(r[c]))) f[h.firmar] = `${d.porId.get(Number(r[c])).name}: ${f[h.firmar] ?? ''}`;
      }
      if (h.ajuste) h.ajuste(f, r);
      nuevas.push({ id, datos: f });
    }
    await insertar(dst, ctx, h.tabla, nuevas);
    res.filas[h.tabla] = nuevas.length;
    return todas;
  };
  const idsLead = leadsVivos.map((l) => l.id);
  const nombreViejo = (v) => (/^\d+$/.test(String(v || '')) ? d.porId.get(Number(v))?.name || v : v);
  let ventas = [];
  for (const h of HIJAS) {
    if (h.soloScoring && !conScoring) continue;
    await progreso(p, `Pasando ${h.tabla.replace(/_/g, ' ')}`);
    // "Equipo" guardaba el número del usuario viejo: se pasa a su nombre
    const ajuste = h.tabla === 'lead_history' ? (f) => { if (f.field_name === 'Equipo') { f.old_value = nombreViejo(f.old_value); f.new_value = nombreViejo(f.new_value); } } : null;
    const r = await traer({ ...h, ajuste }, idsLead, 'lead_id', (x) => mapaL.get(String(x.lead_id)));
    if (h.tabla === 'ventas_scoring') ventas = r;
  }
  if (ventas.length) {
    const mv = await mapaDe(dst, p.origen, 'ventas_scoring');
    const idsV = ventas.map((v) => v.id);
    await traer({ tabla: 'scoring_notas', firmar: 'mensaje', usuario: { user_id: 'sistema' } }, idsV, 'venta_id', (x) => mv.get(String(x.venta_id)).destino_id);
    await traer({ tabla: 'scoring_mensajes', firmar: 'mensaje', usuario: { remitente_id: 'sistema', destinatario_id: null } }, idsV, 'venta_id', (x) => mv.get(String(x.venta_id)).destino_id);
  }
  // Un recordatorio cumplido en el CRM viejo después del primer pase queda cumplido acá
  const repetidosRec = await mapaDe(dst, p.origen, 'recordatorios');
  if (revisar.length && repetidosRec.size) {
    for (const g of trozos([...repetidosRec.keys()])) {
      const [r] = await src.query('SELECT id FROM recordatorios WHERE id IN (?) AND completado = 1', [g]);
      if (r.length) await dst.query('UPDATE recordatorios SET completado = 1 WHERE completado = 0 AND id IN (?)', [r.map((x) => repetidosRec.get(String(x.id)).destino_id)]);
    }
  }
  if (await origen.hayTabla(src, 'notas_leidas')) {
    for (const g of trozos(idsLead)) {
      const [r] = await src.query('SELECT user_id, lead_id, leido_hasta FROM notas_leidas WHERE lead_id IN (?)', [g]);
      const f = r.filter((x) => nuevoId(x.user_id)).map((x) => [nuevoId(x.user_id), mapaL.get(String(x.lead_id)), x.leido_hasta]);
      if (f.length) await dst.query('INSERT IGNORE INTO notas_leidas (user_id, lead_id, leido_hasta) VALUES ?', [f]);
    }
  }

  // --- conversaciones: las del lead y las del mismo teléfono que quedaron sin lead ---
  await progreso(p, 'Pasando conversaciones');
  const porTel = new Map();
  for (const l of leadsVivos) { const k = tel10(l.telefono); if (k) porTel.set(k, l); }
  // La sesión dice de quién era el número (user_22, sup_507): con ids nuevos señalaría a otra persona
  const sesion = (s) => {
    if (!s) return s;
    const m = /^(user|sup|ger)_(\d+)$/.exec(s);
    const n = m && nuevoId(m[2]);
    return (n ? `${m[1]}_${n}` : `${p.origen}:${s}`).slice(0, 50);
  };
  if (await origen.hayTabla(src, 'wa_messages')) {
    const [sueltos] = await src.query('SELECT id, phone FROM wa_messages WHERE lead_id IS NULL AND phone IS NOT NULL');
    const idsS = sueltos.filter((m) => porTel.has(tel10(m.phone))).map((m) => m.id);
    const ya = await mapaDe(dst, p.origen, 'wa_messages');
    const esp = []; let n = 0;
    const llevar = async (r) => {
      esp.push(...r.map((m) => String(m.id)));
      const f = r.filter((m) => !ya.has(String(m.id))).map(({ id, ...m }) => {
        const l = m.lead_id ? m.lead_id : porTel.get(tel10(m.phone)).id;
        return { id, datos: { ...m, lead_id: mapaL.get(String(l)), session_id: sesion(m.session_id) } };
      });
      await insertar(dst, ctx, 'wa_messages', f);
      n += f.length;
    };
    for (const g of trozos(idsLead, 200)) await llevar((await src.query('SELECT * FROM wa_messages WHERE lead_id IN (?) ORDER BY id', [g]))[0]);
    for (const g of trozos(idsS, 1000)) await llevar((await src.query('SELECT * FROM wa_messages WHERE id IN (?) ORDER BY id', [g]))[0]);
    esperado.wa_messages = esp; res.filas.wa_messages = n;
  }
  // El bot guarda en la charla el id del lead que creó: con el id viejo cambiaría los datos de otro cliente
  const charla = (x) => {
    let d = x.data;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch { return null; } }
    if (!d || typeof d !== 'object') return null;
    const mio = porTel.get(tel10(x.phone))?.id;
    for (const k of ['crmLeadId', 'leadId']) if (d[k]) d = { ...d, [k]: mapaL.get(String(d[k])) || mapaL.get(String(mio)) || null };
    return JSON.stringify(d);
  };
  if (await origen.hayTabla(src, 'wa_conversations')) {
    const [ph] = await src.query('SELECT phone FROM wa_conversations');
    const mias = ph.map((x) => x.phone).filter((x) => porTel.has(tel10(x)));
    const cols = (await columnas(dst, 'wa_conversations'));
    let n = 0;
    for (const g of trozos(mias)) {
      const [r] = await src.query('SELECT * FROM wa_conversations WHERE phone IN (?)', [g]);
      const [hay] = await dst.query('SELECT phone FROM wa_conversations WHERE phone IN (?)', [g]);
      const tiene = new Set(hay.map((x) => x.phone));
      const f = r.filter((x) => !tiene.has(x.phone));
      if (!f.length) continue;
      const usar = cols.filter((c) => f[0][c] !== undefined);
      await dst.query(`INSERT INTO wa_conversations (${usar.map(q).join(', ')}) VALUES ?`,
        [f.map((x) => usar.map((c) => (c === 'session_id' ? sesion(x[c]) : c === 'data' ? charla(x) : x[c] !== null && typeof x[c] === 'object' ? JSON.stringify(x[c]) : x[c])))]);
      await dst.query("DELETE FROM pase_mapa WHERE origen = ? AND tabla = 'wa_conversations' AND origen_id IN (?)", [p.origen, f.map((x) => x.phone)]);
      await anotar(dst, ctx, 'wa_conversations', f.map((x) => ({ origen_id: x.phone, destino_clave: x.phone })));
      n += f.length;
      if (await origen.hayTabla(src, 'wa_stage_history')) {
        const ye = await mapaDe(dst, p.origen, 'wa_stage_history');
        const [et] = await src.query('SELECT * FROM wa_stage_history WHERE conversation_id IN (?) ORDER BY id', [f.map((x) => x.phone)]);
        await insertar(dst, ctx, 'wa_stage_history', et.filter((e) => !ye.has(String(e.id))).map(({ id, ...e }) => ({ id, datos: e })));
      }
    }
    res.filas.wa_conversations = n;
  }

  // --- comparación de totales: lo que había que pasar contra lo que quedó ---
  await progreso(p, 'Comparando totales');
  const totales = [];
  const comparar = (que, a, b) => totales.push({ que, origen: a, destino: b, ok: a === b });
  const quedaron = async (tabla, ids) => {
    let n = 0;
    for (const g of trozos(ids, 1000)) {
      const [[r]] = await dst.query(`SELECT COUNT(*) n FROM pase_mapa m JOIN ${q(tabla)} x ON x.id = m.destino_id WHERE m.origen = ? AND m.tabla = ? AND m.origen_id IN (?)`, [p.origen, tabla, g]);
      n += Number(r.n);
    }
    return n;
  };
  comparar('Usuarios', d.usuariosPasan.length, await quedaron('users', d.usuariosPasan.map((u) => String(u.id))));
  comparar('Leads', leadsVivos.length, await quedaron('leads', idsLead.map(String)));
  const NOMBRES = { notas_internas: 'Notas', lead_history: 'Historial', recordatorios: 'Recordatorios', tareas_asignadas: 'Tareas', call_logs: 'Llamadas', ventas_scoring: 'Ventas de scoring', scoring_notas: 'Notas de scoring', scoring_mensajes: 'Mensajes de scoring', wa_messages: 'Mensajes de WhatsApp' };
  for (const [tabla, ids] of Object.entries(esperado)) if (ids.length) comparar(NOMBRES[tabla] || tabla, ids.length, await quedaron(tabla, ids));
  // Por vendedor y por estado, solo los que nadie tocó en el CRM nuevo
  const sinTocar = leadsVivos.filter((l) => intactos.has(String(l.id)));
  const ver = async (col) => {
    const m = new Map();
    for (const g of trozos(sinTocar.map((l) => String(l.id)), 1000)) {
      const [r] = await dst.query(`SELECT x.${q(col)} k, COUNT(*) n FROM pase_mapa m JOIN leads x ON x.id = m.destino_id WHERE m.origen = ? AND m.tabla = 'leads' AND m.origen_id IN (?) GROUP BY 1`, [p.origen, g]);
      for (const x of r) m.set(String(x.k), (m.get(String(x.k)) || 0) + Number(x.n));
    }
    return m;
  };
  // Campo por campo (con las fechas): lo que se leyó del CRM viejo contra lo que quedó guardado
  let iguales = 0;
  for (const g of trozos(sinTocar)) {
    const [r] = await dst.query('SELECT * FROM leads WHERE id IN (?)', [g.map((l) => mapaL.get(String(l.id)))]);
    const porD = new Map(r.map((x) => [Number(x.id), x]));
    for (const l of g) {
      const a = porD.get(mapaL.get(String(l.id))); const b = datosLead(l);
      if (!b.marca) b.marca = a?.marca ?? null;
      if (a && huella(a) === huella(b) && ['created_at', 'last_status_change', 'assigned_at', 'fecha', 'vendido_at', 'vendido_por'].every((c) => b[c] === undefined || String(a[c]) === String(b[c]))) iguales++;
    }
  }
  comparar('Leads iguales campo por campo', sinTocar.length, iguales);
  for (const [tabla, col] of [['notas_internas', 'timestamp'], ['lead_history', 'created_at'], ['recordatorios', 'created_at'], ['wa_messages', 'created_at']]) {
    if (!esperado[tabla]?.length) continue;
    const alias = perfil.tablas?.[tabla];
    const suma = async (c, ids, t = tabla, k = col) => { let n = 0; for (const g of trozos(ids, 1000)) n += Number((await c.query(`SELECT COALESCE(SUM(UNIX_TIMESTAMP(${q(k)})), 0) n FROM ${q(t)} WHERE id IN (?)`, [g]))[0][0].n); return n; };
    const m = await mapaDe(dst, p.origen, tabla);
    // Se suman las fechas de los dos lados: si alguna cambió en el pase, no da igual
    comparar(`Fechas de ${NOMBRES[tabla].toLowerCase()}`, await suma(src, esperado[tabla], alias?.de || tabla, alias?.columnas?.[col] || col), await suma(dst, esperado[tabla].map((id) => m.get(id)?.destino_id).filter(Boolean)));
  }
  const porV = await ver('assigned_to');
  for (const x of agrupar(sinTocar.filter((l) => l.asignar), (l) => l.asignar)) comparar(`Leads de ${nombreDe(p, d.porId.get(x.k))}`, x.n, porV.get(String(nuevoId(x.k))) || 0);
  const porE = await ver('estado');
  for (const x of agrupar(sinTocar, (l) => datosLead(l).estado)) comparar(`Leads en ${x.k}`, x.n, porE.get(x.k) || 0);
  res.totales = totales;
  const mal = totales.filter((x) => !x.ok && !x.que.startsWith('Leads de') || (!x.ok && x.destino < x.origen));
  if (mal.length) throw err(`Los totales no cierran (${mal.map((x) => `${x.que}: ${x.destino} de ${x.origen}`).join('; ')}). No se pasó nada`, 500);
  return res;
}

async function conCandado(dst, slug, fn) {
  const nombre = `pase:${slug}`.slice(0, 64);
  const [[{ ok }]] = await dst.query('SELECT GET_LOCK(?, 5) AS ok', [nombre]);
  if (Number(ok) !== 1) throw err('Ya hay un pase corriendo para ese CRM. Esperá a que termine', 409);
  try { return await fn(); } finally { await dst.query('SELECT RELEASE_LOCK(?)', [nombre]).catch(() => {}); }
}

async function enTransaccion(dst, fn) {
  await dst.beginTransaction();
  try { const r = await fn(); await dst.commit(); return r; } catch (e) { await dst.rollback().catch(() => {}); throw e; }
}

/** Pasa el equipo (o lo repite). Devuelve el resultado; si algo falla, el CRM nuevo queda como estaba. */
async function ejecutar(p) {
  const [u] = await getControlPool().execute(
    "UPDATE pases SET estado = 'corriendo', progreso = 'Empezando', latido = NOW() WHERE id = ? AND (estado <> 'corriendo' OR latido < NOW() - INTERVAL 10 MINUTE)", [p.id]);
  if (!u.affectedRows) throw err('Ese pase ya está corriendo', 409);
  const latido = setInterval(() => { getControlPool().execute('UPDATE pases SET latido = NOW() WHERE id = ?', [p.id]).catch(() => {}); }, 60000);
  let dst;
  try {
    const t = await tenantDestino(p.destino_slug);
    dst = await abrirDestino(t);
    const r = await conCandado(dst, p.destino_slug, () => origen.leer(p.origen, (src, perfil) => enTransaccion(dst, () => copiar(src, dst, perfil, p, t))));
    await getControlPool().execute("UPDATE pases SET estado = 'pasado', progreso = NULL, resultado = ?, pasado_at = NOW() WHERE id = ?", [JSON.stringify(r), p.id]);
    return r;
  } catch (e) {
    // Repetir un pase ya hecho y que falle no lo "despasa": lo anterior sigue en el CRM nuevo
    await getControlPool().execute('UPDATE pases SET estado = ?, progreso = NULL, resultado = JSON_SET(COALESCE(resultado, JSON_OBJECT()), \'$.error\', ?) WHERE id = ?',
      [p.pasado_at && p.estado !== 'deshecho' ? 'pasado' : 'error', String(e.status ? e.message : `Error inesperado (${e.code || 'interno'})`).slice(0, 500), p.id]).catch(() => {});
    throw e;
  } finally {
    clearInterval(latido);
    if (dst) await dst.end().catch(() => dst.destroy());
  }
}

/** Trabajo hecho en el CRM nuevo sobre leads de este pase, después de pasarlos. */
async function cambiosPosteriores(dst, p) {
  const [act] = await dst.query("SELECT m.huella h, l.* FROM pase_mapa m JOIN leads l ON l.id = m.destino_id WHERE m.pase_id = ? AND m.tabla = 'leads' AND m.creado = 1", [p.id]);
  const tocados = new Set(act.filter((l) => huella(l) !== l.h).map((l) => Number(l.id)));
  for (const t of ['notas_internas', 'lead_history', 'recordatorios', 'tareas_asignadas', 'call_logs', 'wa_messages', 'ventas_scoring']) {
    const [r] = await dst.query(
      `SELECT DISTINCT x.lead_id id FROM ${q(t)} x JOIN pase_mapa m ON m.tabla = 'leads' AND m.destino_id = x.lead_id AND m.pase_id = ? AND m.creado = 1
        WHERE NOT EXISTS (SELECT 1 FROM pase_mapa y WHERE y.tabla = ? AND y.destino_id = x.id)`, [p.id, t]);
    r.forEach((x) => tocados.add(Number(x.id)));
  }
  return tocados.size;
}

/** Deshace el pase: borra lo que creó. Si hubo trabajo posterior en esos leads, avisa y pide forzar. */
async function deshacer(p, { forzar = false } = {}) {
  if (p.estado === 'corriendo') throw err('El pase está corriendo', 409);
  const t = await tenantDestino(p.destino_slug);
  const dst = await abrirDestino(t);
  try {
    return await conCandado(dst, p.destino_slug, async () => {
      const cambios = await cambiosPosteriores(dst, p);
      if (cambios && !forzar) throw Object.assign(err(`${cambios} lead(s) de este pase ya se trabajaron en ${t.nombre}. Si deshacés, eso se pierde`, 409), { cambios });
      const r = await enTransaccion(dst, async () => {
        const out = { borrados: {}, usuarios_que_quedan: [] };
        const borrar = async (tabla) => {
          const [x] = await dst.query(`DELETE x FROM ${q(tabla)} x JOIN pase_mapa m ON m.tabla = ? AND m.destino_id = x.id AND m.pase_id = ? AND m.creado = 1`, [tabla, p.id]);
          if (x.affectedRows) out.borrados[tabla] = x.affectedRows;
        };
        for (const tabla of ['wa_stage_history', 'wa_messages', 'scoring_mensajes', 'scoring_notas', 'ventas_scoring', 'call_logs', 'tareas_asignadas', 'recordatorios', 'lead_history', 'notas_internas', 'leads']) await borrar(tabla);
        const [cv] = await dst.query("DELETE x FROM wa_conversations x JOIN pase_mapa m ON m.tabla = 'wa_conversations' AND m.destino_clave = x.phone AND m.pase_id = ? AND m.creado = 1", [p.id]);
        if (cv.affectedRows) out.borrados.wa_conversations = cv.affectedRows;
        const [us] = await dst.query("SELECT u.id, u.name FROM pase_mapa m JOIN users u ON u.id = m.destino_id WHERE m.tabla = 'users' AND m.pase_id = ? AND m.creado = 1", [p.id]);
        const ids = us.map((x) => Number(x.id));
        const quedan = new Set();
        if (ids.length) {
          // Quien tiene gente a cargo, leads o registros que no son de este pase no se borra
          const usos = ['SELECT assigned_to id FROM leads WHERE assigned_to IN (?)', 'SELECT reportsTo id FROM users WHERE reportsTo IN (?) AND id NOT IN (?)',
            'SELECT user_id id FROM notas_internas WHERE user_id IN (?)', 'SELECT created_by id FROM recordatorios WHERE created_by IN (?)', 'SELECT vendedor_id id FROM ventas_scoring WHERE vendedor_id IN (?)'];
          for (const s of usos) (await dst.query(s, [ids, ids]))[0].forEach((x) => quedan.add(Number(x.id)));
          const fuera = ids.filter((id) => !quedan.has(id));
          if (fuera.length) {
            await dst.query('DELETE FROM vendedor_marcas WHERE usuario_id IN (?)', [fuera]);
            const [x] = await dst.query('DELETE FROM users WHERE id IN (?)', [fuera]);
            out.borrados.users = x.affectedRows;
          }
          out.usuarios_que_quedan = us.filter((x) => quedan.has(Number(x.id))).map((x) => x.name);
        }
        if (quedan.size) await dst.query("DELETE FROM pase_mapa WHERE pase_id = ? AND NOT (tabla = 'users' AND destino_id IN (?))", [p.id, [...quedan]]);
        else await dst.query('DELETE FROM pase_mapa WHERE pase_id = ?', [p.id]);
        await dst.query('DELETE FROM users WHERE email = ? AND NOT EXISTS (SELECT 1 FROM notas_internas n WHERE n.user_id = users.id) AND NOT EXISTS (SELECT 1 FROM tareas_asignadas a WHERE a.created_by = users.id) AND NOT EXISTS (SELECT 1 FROM scoring_notas s WHERE s.user_id = users.id) AND NOT EXISTS (SELECT 1 FROM scoring_mensajes g WHERE g.remitente_id = users.id)', [SISTEMA]);
        return out;
      });
      await getControlPool().execute("UPDATE pases SET estado = 'deshecho', resultado = ?, pasado_at = NULL WHERE id = ?", [JSON.stringify({ deshecho: r }), p.id]);
      return r;
    });
  } finally {
    await dst.end().catch(() => {});
  }
}

/** Pases de un CRM en el orden en que hay que correrlos (primero de quien dependen los demás). */
function ordenar(pases) {
  const out = []; const visto = new Set();
  const trae = (o, id) => pases.find((x) => x.origen === o && x.usuarios.map(Number).includes(Number(id)));
  const ir = (p) => {
    if (visto.has(p.id)) return;
    visto.add(p.id);
    // Reparte entre los vendedores de los demás equipos: ya tienen que estar
    if (p.opciones?.repartir_en === 'crm') pases.filter((x) => x.origen === p.origen && x.opciones?.repartir_en !== 'crm').forEach(ir);
    if (p.depende_de?.tipo === 'origen') { const j = trae(p.depende_de.origen || p.origen, p.depende_de.id); if (j) ir(j); }
    out.push(p);
  };
  pases.filter((p) => p.opciones?.primero).forEach(ir);
  pases.forEach(ir);
  return out;
}

module.exports = { obtener, lista, analizar, ejecutar, deshacer, ordenar, tenantDestino, abrirDestino, opcionesDe,
  int: { copiar, conCandado, enTransaccion, mapaDe, huella, tel10, nombreDe } };
