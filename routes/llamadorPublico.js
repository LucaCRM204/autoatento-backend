/**
 * Webhooks del proveedor de voz del Llamador IA (sin login; van antes de resolver el tenant).
 *   POST /api/public/llamador/webhook/:proveedor   eventos de la llamada (empezó, terminó, análisis)
 *   POST /api/public/llamador/funcion/:proveedor   funciones durante la charla (no_llamar_mas)
 * Se verifica la firma del proveedor (con su key, que está en las variables de entorno). La cuenta
 * y la llamada salen de la metadata que se mandó al discar ({ tenant, llamada }).
 * Si un aviso se pierde o se rechaza, el motor consulta la llamada por API al minuto: nunca queda
 * una llamada sin resultado. Todo rechazo queda en Panel → Errores.
 */
const express = require('express');
const registry = require('../tenancy/registry');
const { runWithTenant } = require('../tenancy/context');
const errores = require('../services/errores');
const { proveedor, NOMBRES } = require('../services/llamador/proveedores');

const router = express.Router();

function rechazado(req, status, motivo) {
  console.warn(`[llamador] aviso rechazado (${status}): ${motivo}`);
  errores.registrar({ origen: 'back', tenant: null, metodo: 'POST', ruta: req.baseUrl + req.path, status, mensaje: `Llamador IA: aviso del proveedor rechazado: ${motivo}`, userAgent: req.get('user-agent') });
}

async function contexto(req, res, extraer) {
  if (!NOMBRES.includes(req.params.proveedor)) { res.status(404).json({ ok: false }); return null; }
  const p = proveedor(req.params.proveedor);
  if (!p.configurado()) { rechazado(req, 503, 'el proveedor no está configurado'); res.status(503).json({ ok: false }); return null; }
  if (!p.verificarFirma(req)) { rechazado(req, 401, 'firma inválida (x-retell-signature)'); res.status(401).json({ ok: false, error: 'Firma inválida' }); return null; }
  const d = extraer(p, req.body || {});
  if (!d) { res.status(200).json({ ok: true, ignorado: true }); return null; }
  const slug = String(d.metadata?.tenant || '').toLowerCase();
  const tenant = slug ? await registry.getBySlug(slug) : null;
  if (!tenant || !tenant.modulos?.llamador) { rechazado(req, 404, `cuenta desconocida o sin Llamador IA (${slug || 'sin metadata'})`); res.status(200).json({ ok: true, ignorado: true }); return null; }
  return { p, d, tenant };
}

async function buscarLlamada(pool, nombre, d) {
  if (d.id) {
    const [[l]] = await pool.query('SELECT * FROM ll_llamadas WHERE proveedor = ? AND proveedor_id = ?', [nombre, d.id]);
    if (l) return l;
  }
  const nid = Number(d.metadata?.llamada);
  if (Number.isInteger(nid) && nid > 0) {
    const [[l]] = await pool.query('SELECT * FROM ll_llamadas WHERE id = ? AND proveedor = ?', [nid, nombre]);
    if (l && (!l.proveedor_id || !d.id || l.proveedor_id === d.id)) {
      if (!l.proveedor_id && d.id) await pool.query('UPDATE ll_llamadas SET proveedor_id = ? WHERE id = ?', [d.id, l.id]);
      return { ...l, proveedor_id: l.proveedor_id || d.id };
    }
  }
  return null;
}

router.post('/webhook/:proveedor', async (req, res) => {
  const c = await contexto(req, res, (p, b) => p.evento(b)).catch((e) => { console.error('[llamador] webhook:', e.message); res.status(500).json({ ok: false }); return null; });
  if (!c) return;
  try {
    await runWithTenant(c.tenant, async () => {
      const pool = require('../db');
      const ll = await buscarLlamada(pool, req.params.proveedor, c.d);
      if (!ll) return;
      await require('../services/llamador/motor').procesarEvento(ll, c.d);
    });
    res.status(200).json({ ok: true });
  } catch (e) {
    console.error(`[llamador] ${c.tenant.slug}: webhook:`, e.message);
    errores.registrar({ origen: 'back', tenant: c.tenant, metodo: 'POST', ruta: req.baseUrl + req.path, status: 500, mensaje: `Llamador IA: no se pudo procesar el aviso: ${e.message}` });
    res.status(500).json({ ok: false });
  }
});

router.post('/funcion/:proveedor', async (req, res) => {
  const c = await contexto(req, res, (p, b) => p.funcion(b)).catch((e) => { console.error('[llamador] función:', e.message); res.status(500).json({ ok: false }); return null; });
  if (!c) return;
  try {
    const out = await runWithTenant(c.tenant, async () => {
      const pool = require('../db');
      const ll = await buscarLlamada(pool, req.params.proveedor, c.d);
      if (!ll) return 'No encontré la llamada, pero no lo vamos a volver a llamar.';
      if (c.d.nombre === 'no_llamar_mas') {
        await require('../services/llamador/cumplimiento').agregarNoLlamar(ll.telefono, { origen: 'llamada', llamadaId: ll.id, nota: String(c.d.args?.motivo || 'Lo pidió en la llamada').slice(0, 200) });
        return 'Listo: quedó registrado y no lo vamos a llamar más. Pedí disculpas, despedite y terminá la llamada.';
      }
      return 'Función desconocida';
    });
    res.status(200).json({ ok: true, result: out });
  } catch (e) {
    console.error(`[llamador] ${c.tenant.slug}: función:`, e.message);
    res.status(500).json({ ok: false });
  }
});

module.exports = router;
