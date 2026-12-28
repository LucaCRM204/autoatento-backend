/**
 * Volkswagen que se piden por los números …1666 y …9096 (GoldPlan no trabaja VW): van a ALRA, al equipo de
 * Micaela Coronel, por turnos entre sus vendedores activos y con aviso.
 *   - Se mira lo que escribió el cliente, sin contar el usado que entrega.
 *   - Si también pregunta por otra marca, o no dice ninguna, queda en GoldPlan.
 *   - Se espera a que lleve unos minutos sin escribir, para no decidir a mitad de la charla.
 *   - Sirve con los números en el bot viejo y también cuando estén en el bot nuevo de GoldPlan.
 *   - Si el lead ya estaba en el GoldPlan nuevo y nadie lo tocó, queda "perdido" con la nota de a dónde fue. No se borra nada.
 */
const origen = require('./origen');
const { MODELOS } = require('./marcas');
const { tenantDestino, abrirDestino, int: I } = require('./pase');
const { runWithTenant } = require('../../tenancy/context');

const CFG = { crm: 'goldplan', hacia: 'alra', equipo: 307, marca: 'vw', viejas: { sup_424: '1666', sup_498: '9096' }, nuevas: { sup_9101: '1666', sup_9102: '9096' }, calma: 5, espera: 20 };
const PASE_VW = 2901;
const OTRAS = /chevrolet|\bchevy\b|\bonix\b|tracker|\bcruze\b|\bprisma\b|\bcorsa\b|toyota|corolla|hilux|\byaris\b|\betios\b|\bford\b|ranger|ecosport|territory|citro[eë]n|\bc3\b|\bc4\b|berlingo|honda|\bhrv\b|hr-v|nissan|\bkicks\b|frontier|\bjeep\b|renegade|compass|hyundai|creta/;
// Lo que cuenta del auto que entrega no es lo que pide
const USADO = /\bten(go|emos)\b|entreg|permut|\busad[oa]\b|titular|\bmi (auto|camioneta|veh)|parte de pago|\bkms?\b|kil[oó]metr|\b(19[89]\d|20(0[0-79]|1\d|2[0-5]))\b|(modelo|a[nñ]o) 2008/;
const limpio = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** Marcas por las que pregunta. mensajes: [{ entra, texto }] en orden. */
function pedidas(mensajes, modelo = '') {
  const out = new Set(); let preguntoUsado = false;
  const sumar = (t) => {
    const vw = MODELOS.find(([m]) => m === 'vw')[1].test(t);
    const s = vw ? t.replace(/\b2008\b/g, '') : t; // "Amarok 2008" es una Amarok
    for (const [m, re] of MODELOS) if (re.test(s)) out.add(m);
    if (OTRAS.test(s)) out.add('otra');
  };
  sumar(limpio(modelo));
  for (const x of mensajes) {
    const t = limpio(x.texto);
    if (!x.entra) { preguntoUsado = /usad|entreg|permut|tu (auto|vehiculo)/.test(t); continue; }
    if (!preguntoUsado && !USADO.test(t.replace(/\b202[67]\b/g, ''))) sumar(t.replace(/https?:\S+/g, ''));
  }
  return out;
}

const charlaDe = async (c, lineas, desde) => {
  const [r] = await c.query(`SELECT session_id s, phone, direction d, message m, UNIX_TIMESTAMP(NOW()) - UNIX_TIMESTAMP(created_at) hace FROM wa_messages WHERE session_id IN (?) AND created_at >= ? - INTERVAL 2 DAY ORDER BY id`, [Object.keys(lineas), desde]);
  const out = new Map();
  for (const x of r) {
    const k = I.tel10(x.phone); if (!k) continue;
    const y = out.get(k) || { linea: lineas[x.s], mensajes: [], hace: Infinity };
    y.linea = lineas[x.s]; y.mensajes.push({ entra: x.d === 'in', texto: x.m }); if (x.d === 'in') y.hace = Number(x.hace);
    out.set(k, y);
  }
  return out;
};

/**
 * Devuelve { derivados, saltar, marcas }: saltar = ids del CRM viejo que el rescate no tiene que cargar en GoldPlan
 * (ya están en ALRA o la charla sigue); marcas = la marca con la que quedan en GoldPlan los que preguntan por varias.
 */
async function derivar(desde, cfg = CFG) {
  const tG = await tenantDestino(cfg.crm); const tA = await tenantDestino(cfg.hacia);
  const G = await abrirDestino(tG); const A = await abrirDestino(tA);
  const out = { derivados: [], saltar: new Set(), marcas: new Map() };
  try {
    return await I.conCandado(A, cfg.hacia, async () => {
      const enA = new Map([...await I.mapaDe(A, 'goldplan', 'leads')].map(([k, m]) => [Number(k), m.destino_id]));
      const enG = await I.mapaDe(G, 'goldplan', 'leads');
      for (const id of enA.keys()) out.saltar.add(id);
      const hayQue = [];
      const mirar = (l, ch, extra) => {
        const p = pedidas(ch.mensajes, /^(no definido|consult)/i.test(l.modelo || '') ? '' : l.modelo);
        const espera = ch.hace < cfg.calma * 60 && Number(l.edad) < cfg.espera * 60;
        if (espera) return 'espera';
        if (p.size === 1 && p.has(cfg.marca)) { hayQue.push({ l, ch, ...extra }); return 'va'; }
        return p;
      };
      const viejos = await origen.leer('goldplan', async (c) => {
        const ch = await charlaDe(c, cfg.viejas, desde);
        const [r] = await c.query('SELECT *, TIMESTAMPDIFF(SECOND, created_at, NOW()) edad FROM leads WHERE created_at >= ?', [desde]);
        return r.map((l) => ({ l, ch: ch.get(I.tel10(l.telefono)) })).filter((x) => x.ch);
      });
      for (const { l, ch } of viejos) {
        const id = Number(l.id);
        if (enA.has(id) || (l.estado && l.estado !== 'nuevo')) continue;
        const m = enG.get(String(id));
        const r = mirar(l, ch, { origen: 'goldplan', id, enGoldplan: m ? m.destino_id : null });
        if (r === 'espera' || r === 'va') { if (!m) out.saltar.add(id); } else if (r.size) out.marcas.set(id, [...r].find((x) => x !== cfg.marca && x !== 'otra') || null);
      }
      const yaN = await I.mapaDe(A, 'crm-goldplan', 'leads');
      const chN = await charlaDe(G, cfg.nuevas, desde);
      if (chN.size) {
        const [r] = await G.query("SELECT *, TIMESTAMPDIFF(SECOND, created_at, NOW()) edad FROM leads WHERE created_at >= ? AND estado = 'nuevo' AND COALESCE(es_prueba, 0) = 0", [desde]);
        for (const l of r) { const ch = chN.get(I.tel10(l.telefono)); if (ch && !yaN.has(String(l.id))) mirar(l, ch, { origen: 'crm-goldplan', id: Number(l.id), enGoldplan: Number(l.id) }); }
      }
      for (const x of hayQue) {
        if (x.enGoldplan) { // si alguien ya lo está trabajando en GoldPlan, se queda ahí
          const [[g]] = await G.query(`SELECT l.estado, (EXISTS (SELECT 1 FROM lead_history h WHERE h.lead_id = l.id AND h.user_id IS NOT NULL) OR EXISTS (SELECT 1 FROM notas_internas n WHERE n.lead_id = l.id)
             OR EXISTS (SELECT 1 FROM wa_messages w WHERE w.lead_id = l.id AND w.sent_by = 'vendedor')) tocado FROM leads l WHERE l.id = ?`, [x.enGoldplan]);
          if (!g || Number(g.tocado) || g.estado !== 'nuevo') continue;
        }
        const l = x.l; const dijo = x.ch.mensajes.filter((m) => m.entra && m.texto).slice(-6).map((m) => String(m.texto).slice(0, 160)).join(' / ');
        const nota = `Escribió al …${x.ch.linea} (número de GoldPlan) y pide Volkswagen. Escribile desde tu WhatsApp. Dijo: ${dijo}`.slice(0, 1500);
        const r = await runWithTenant(tA, async () => {
          const vuelve = require('../vuelve');
          return vuelve.enFila(l.telefono, async () => {
            const v = vuelve.dias() ? await vuelve.volvio({ telefono: l.telefono, nota, mensaje: 'Pide Volkswagen' }) : { mismo: false };
            if (v.mismo) return { id: v.lead.id, creado: 0, para: v.lead.assigned_to };
            const para = (await require('../entradas').enEquipo(cfg.equipo, cfg.marca)).userId || cfg.equipo;
            const [ins] = await A.query("INSERT INTO leads (nombre, telefono, modelo, marca, formaPago, estado, fuente, notas, assigned_to, created_at, assigned_at) VALUES (?, ?, ?, ?, ?, 'nuevo', ?, ?, ?, ?, NOW())",
              [l.nombre || 'Sin nombre', l.telefono, l.modelo || 'Consultar', cfg.marca, l.formaPago || 'Consultar', l.fuente, nota, para, l.created_at]);
            const [[lead]] = await A.query('SELECT * FROM leads WHERE id = ?', [ins.insertId]);
            require('../acceso').emitLead('lead:created', lead);
            await require('../asignacion').notificarAsignado(lead, `pide Volkswagen por el …${x.ch.linea}`);
            return { id: ins.insertId, creado: 1, para };
          });
        });
        await A.query("INSERT INTO pase_mapa (origen, tabla, origen_id, destino_id, creado, pase_id) VALUES (?, 'leads', ?, ?, ?, ?)", [x.origen, String(x.id), r.id, r.creado, PASE_VW]);
        if (x.enGoldplan) {
          const [u] = await G.query("UPDATE leads SET estado = 'perdido', last_status_change = NOW(), notas = CONCAT_WS('\n', NULLIF(notas, ''), ?) WHERE id = ? AND estado = 'nuevo'", [`Pasó a ALRA (lead #${r.id}): pide Volkswagen`, x.enGoldplan]);
          if (u.affectedRows) {
            await G.query("INSERT INTO lead_history (lead_id, action, field_name, old_value, new_value, user_id, user_name) VALUES (?, 'update', 'estado', 'nuevo', 'perdido', NULL, 'Pasó a ALRA (pide Volkswagen)')", [x.enGoldplan]);
            await runWithTenant(tG, async () => { const [[g]] = await G.query('SELECT * FROM leads WHERE id = ?', [x.enGoldplan]); require('../acceso').emitLead('lead:updated', g); });
          }
        }
        if (x.origen === 'goldplan') out.saltar.add(x.id);
        out.derivados.push({ origen: x.origen, viejo: x.id, id: r.id, creado: r.creado, modelo: l.modelo, linea: x.ch.linea, vendedor: r.para });
      }
      return out;
    });
  } finally { await G.end().catch(() => {}); await A.end().catch(() => {}); }
}

module.exports = { derivar, pedidas, CFG };
