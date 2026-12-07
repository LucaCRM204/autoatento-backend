const { test } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

/** R2/S3 falso: guarda objetos en memoria, lista con prefix/delimiter y verifica que venga la firma. */
function s3Falso() {
  const objetos = new Map();
  const pedidos = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const b = [];
    req.on('data', (c) => b.push(c));
    req.on('end', () => {
      pedidos.push({ metodo: req.method, ruta: u.pathname, auth: req.headers.authorization || '' });
      if (!/^AWS4-HMAC-SHA256 Credential=KEY\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/.test(req.headers.authorization || '')) { res.writeHead(403); return res.end('<Error><Message>firma</Message></Error>'); }
      const clave = decodeURIComponent(u.pathname.replace(/^\/bucket\/?/, ''));
      if (req.method === 'PUT') { objetos.set(clave, Buffer.concat(b)); res.writeHead(200); return res.end(); }
      if (req.method === 'DELETE') { objetos.delete(clave); res.writeHead(204); return res.end(); }
      const prefix = u.searchParams.get('prefix') || '';
      const keys = [...objetos.keys()].filter((k) => k.startsWith(prefix));
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      if (u.searchParams.get('delimiter') === '/') {
        const pref = [...new Set(keys.map((k) => k.split('/')[0]))];
        return res.end(`<ListBucketResult>${pref.map((p) => `<CommonPrefixes><Prefix>${p}/</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`);
      }
      res.end(`<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>`);
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, objetos, pedidos, url: `http://127.0.0.1:${srv.address().port}` })));
}

test('R2: sin variables no hace nada y lo avisa', async () => {
  for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_ENDPOINT']) delete process.env[k];
  const logs = [];
  const r = await require('../r2').copiar(os.tmpdir(), '2026-12-06', { log: (m) => logs.push(m) });
  assert.equal(r.ok, false);
  assert.match(logs[0], /R2 sin configurar/);
});

test('R2: sube el día firmado y deja solo los 7 días más nuevos', async () => {
  const s3 = await s3Falso();
  Object.assign(process.env, { R2_ACCESS_KEY_ID: 'KEY', R2_SECRET_ACCESS_KEY: 'SECRETO', R2_BUCKET: 'bucket', R2_ENDPOINT: s3.url });
  try {
    for (let i = 1; i <= 8; i++) s3.objetos.set(`2026-11-${String(20 + i).padStart(2, '0')}/crm_demo.sql.gz`, Buffer.from('x'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-'));
    fs.mkdirSync(path.join(dir, '2026-12-06'));
    fs.writeFileSync(path.join(dir, '2026-12-06', 'crm_demo.sql.gz'), 'gz');
    fs.writeFileSync(path.join(dir, '2026-12-06', 'resumen.json'), '{}');
    const r = await require('../r2').copiar(dir, '2026-12-06', { dias: 7, log() {} });
    assert.equal(r.ok, true, r.motivo);
    assert.equal(r.subidos, 2);
    assert.ok(s3.objetos.has('2026-12-06/crm_demo.sql.gz'));
    const dias = new Set([...s3.objetos.keys()].map((k) => k.split('/')[0]));
    assert.equal(dias.size, 7, 'retención de 7 días');
    assert.ok(!dias.has('2026-11-21') && !dias.has('2026-11-22'), 'se borraron los más viejos');
    assert.ok(s3.pedidos.every((p) => p.auth.startsWith('AWS4-HMAC-SHA256')), 'todo firmado');
  } finally {
    s3.srv.close();
  }
});

test('R2: listar agrupa por día y la retención con todos los días reales solo borra el de prueba', async () => {
  const s3 = await s3Falso();
  Object.assign(process.env, { R2_ACCESS_KEY_ID: 'KEY', R2_SECRET_ACCESS_KEY: 'SECRETO', R2_BUCKET: 'bucket', R2_ENDPOINT: s3.url });
  try {
    s3.objetos.set('2026-12-07/crm_demo.sql.gz', Buffer.from('x'));
    s3.objetos.set('2026-12-07/resumen.json', Buffer.from('{}'));
    s3.objetos.set('1999-01-01/prueba-retencion.txt', Buffer.from('x'));
    const r2 = require('../r2');
    const dias = await r2.listar();
    assert.deepEqual(dias.map((d) => [d.fecha, d.archivos]), [['2026-12-07', 2], ['1999-01-01', 1]]);
    const borrados = await r2.podarR2(1, () => {});
    assert.deepEqual(borrados, ['1999-01-01']);
    assert.ok(s3.objetos.has('2026-12-07/crm_demo.sql.gz'));
  } finally {
    s3.srv.close();
  }
});
