/**
 * Graph API de Meta FALSA para tests (backend y E2E): responde lo mínimo para
 * los formularios de Lead Ads (página, suscripción, lead, formulario y
 * creatividad del anuncio) y sirve una imagen de anuncio en /img/anuncio.png.
 * Nunca habla con Meta.
 */
const http = require('http');

const zlib = require('zlib');

/** PNG válido de w x h de un color (para que el navegador lo muestre de verdad). */
function crearPng(w, h, [r, g, b]) {
  const crcTabla = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTabla[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const bloque = (tipo, datos) => {
    const largo = Buffer.alloc(4); largo.writeUInt32BE(datos.length);
    const td = Buffer.concat([Buffer.from(tipo), datos]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([largo, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const fila = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())]);
  const crudo = Buffer.concat(Array.from({ length: h }, () => fila));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), bloque('IHDR', ihdr), bloque('IDAT', zlib.deflateSync(crudo)), bloque('IEND', Buffer.alloc(0))]);
}

const PNG = crearPng(120, 80, [37, 99, 235]);

const META = {
  pagina: '1234567890',
  token: 'TOKEN_PAGINA_DE_PRUEBA_123456789',
  secreto: 'secreto-app-meta-prueba',
  verificar: 'verificar-meta-prueba',
};

/** Levanta el servidor. Devuelve { url, close() }. Los leadgen_id que empiezan con 9 existen. */
function iniciarGraphFalsa() {
  return new Promise((resolve) => {
    let base = '';
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const json = (o, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/img/anuncio.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
      if (u.searchParams.get('access_token') !== META.token) return json({ error: { message: 'Invalid OAuth access token', code: 190 } }, 400);
      const p = u.pathname;
      if (p === `/${META.pagina}/subscribed_apps`) return json(req.method === 'POST' ? { success: true } : { data: [] });
      if (p === `/${META.pagina}`) return json({ id: META.pagina, name: 'Página de prueba' });
      if (p === '/777') return json({ id: '777', name: 'Formulario otoño' });
      if (p === '/2385') {
        return json({ id: '2385', name: 'Anuncio otoño', creative: { title: 'Tu depto en cuotas', body: 'Cuotas fijas en pesos', thumbnail_url: `${base}/img/anuncio.png`, image_url: `${base}/img/anuncio.png`, effective_object_story_id: '111_222' } });
      }
      if (/^\/9\d+$/.test(p)) {
        return json({
          id: p.slice(1), created_time: '2026-12-06T12:00:00+0000', ad_id: '2385', ad_name: 'Anuncio otoño', adset_id: '55', adset_name: 'Conjunto CABA',
          campaign_id: '44', campaign_name: 'Campaña otoño', form_id: '777',
          field_data: [
            { name: 'full_name', values: ['Ana Meta'] }, { name: 'phone_number', values: ['+5491155550123'] },
            { name: 'email', values: ['ana@meta.test'] }, { name: 'que_buscas', values: ['Departamento 2 ambientes'] },
          ],
        });
      }
      json({ error: { message: `No existe ${p}` } }, 404);
    });
    srv.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${srv.address().port}`;
      resolve({ url: base, close: () => new Promise((r) => srv.close(() => r())) });
    });
  });
}

module.exports = { iniciarGraphFalsa, crearPng, META, PNG };
