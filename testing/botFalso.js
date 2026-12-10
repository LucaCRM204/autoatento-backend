/**
 * Bot de WhatsApp de Sando Call falso (pymeatenta-bot) para los E2E: responde /t/<slug>/estado,
 * /conectar, /desconectar, /enviar y /avisar como el real, sin WhatsApp.
 *   POST /__e2e/escaneado/<slug>   simula que escanearon el QR (queda conectado)
 *   GET  /__e2e/pedidos            lo que le pidió el CRM (sin las keys)
 */
const http = require('http');
const crypto = require('crypto');

const QR = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function iniciarBotFalso() {
  const secreto = crypto.randomBytes(18).toString('hex');
  const estados = new Map();
  const pedidos = [];
  const estadoDe = (slug) => estados.get(slug) || { registrado: false, estado: 'desconectado', telefono: null, qr: null };
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        const json = (o, st = 200) => { res.writeHead(st, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
        let m = /^\/__e2e\/escaneado\/([^/]+)$/.exec(req.url);
        if (m) { estados.set(m[1], { registrado: true, estado: 'conectado', telefono: '5491100009999', qr: null }); return json({ ok: true }); }
        if (req.url === '/__e2e/pedidos') return json(pedidos);
        if (req.headers['x-agent-key'] !== secreto) return json({ ok: false, error: 'No autorizado' }, 401);
        m = /^\/t\/([^/]+)\/([a-z]+)$/.exec(req.url);
        if (!m) return json({ ok: false, error: 'Ruta inexistente' }, 404);
        const [, slug, accion] = m;
        const body = b ? JSON.parse(b) : {};
        pedidos.push({ slug, accion, telefono: body.telefono || null });
        if (accion === 'conectar') estados.set(slug, { registrado: true, estado: 'esperando_qr', telefono: null, qr: QR });
        if (accion === 'desconectar') estados.set(slug, { registrado: true, estado: 'desconectado', telefono: null, qr: null });
        if (accion === 'enviar' || accion === 'avisar') return json({ ok: true });
        return json({ ok: true, ...estadoDe(slug) });
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, secreto, close: () => new Promise((r) => srv.close(r)) }));
  });
}

module.exports = { iniciarBotFalso };
