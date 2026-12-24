/**
 * Funciones que usaban los CRMs viejos y la plataforma suma para no perderlas:
 *   - registrar una llamada al lead (resultado, duración, notas) y verla en la ficha
 *   - mandar un audio por el chat del lead, a través del bot propio de la concesionaria
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const request = require('supertest');

let srv;
let E;
let bot;
const recibidos = [];
const api = () => request(srv.base);

describe('llamadas y audios desde la ficha', () => {
  let A;
  const tok = {};
  const como = (quien) => (m, ruta) => api()[m](ruta).set('X-Tenant', A.slug).set('Authorization', `Bearer ${tok[quien]}`);
  let ow; let v1; let v2;

  before(async () => {
    // Bot falso: guarda lo que le llega a /api/agent/send
    bot = http.createServer((req, res) => {
      const partes = [];
      req.on('data', (c) => partes.push(c));
      req.on('end', () => {
        recibidos.push({ url: req.url, body: JSON.parse(Buffer.concat(partes).toString() || '{}') });
        res.setHeader('Content-Type', 'application/json');
        res.end('{"ok":true}');
      });
    });
    await new Promise((r) => bot.listen(0, '127.0.0.1', r));
    E = require('../testing/entorno');
    await E.preparar();
    A = await E.crearTenant('llam', { config: { wa_bot_url: `http://127.0.0.1:${bot.address().port}` } });
    await require('../tenancy/provision').actualizarTenant(A.id, { config: { wa_bot_key: 'k'.repeat(30) } });
    const { levantarServer } = require('../scripts/lib/test-server');
    srv = await levantarServer({ TENANTS_SOLO_PREFIJO: E.PREFIJO, TENANT_CACHE_TTL_MS: '500', AGENT_DISABLED: '1', RESEND_API_KEY: '' });
    for (const [k, email] of [['ow', 'owner@test.local'], ['v1', 'vend1@test.local'], ['v2', 'vend2@test.local']]) {
      const r = await api().post('/api/auth/login').set('X-Tenant', A.slug).send({ email, password: E.PASSWORD });
      tok[k] = r.body.token;
    }
    ow = como('ow'); v1 = como('v1'); v2 = como('v2');
  });

  after(async () => {
    if (srv) await srv.stop();
    if (bot) bot.close();
    if (E) await E.limpiar();
  });

  it('el vendedor registra una llamada a su lead y aparece en la ficha', async () => {
    const r = await v1('post', `/api/leads/${A.ids.lead}/llamadas`).send({ resultado: 'no_atiende', duracion_segundos: 75, notas: 'Probar a la tarde' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const f = await ow('get', `/api/leads/${A.ids.lead}/ficha`);
    assert.equal(f.body.llamadas.length, 1);
    assert.equal(f.body.llamadas[0].resultado, 'no_atiende');
    const ev = f.body.eventos.find((e) => e.tipo === 'llamada');
    assert.match(ev.texto, /No atiende \(1:15\) — Probar a la tarde/);
  });

  it('valida el resultado y no deja registrar en leads ajenos', async () => {
    assert.equal((await v1('post', `/api/leads/${A.ids.lead}/llamadas`).send({ resultado: 'cualquiera' })).status, 400);
    const ajeno = await v2('post', `/api/leads/${A.ids.lead}/llamadas`).send({ resultado: 'contactado' });
    assert.ok([403, 404].includes(ajeno.status), `status ${ajeno.status}`);
  });

  it('el audio grabado se convierte en nota de voz y se manda por el bot propio', async () => {
    const charla = await v1('get', `/api/whatsapp/leads/${A.ids.lead}`);
    assert.equal(charla.body.puedeAudio, true);
    // Un segundo de audio de verdad, como lo graba Chrome
    const audio = require('child_process').execFileSync(require('ffmpeg-static'), ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libopus', '-f', 'webm', 'pipe:1']).toString('base64');
    const r = await v1('post', `/api/whatsapp/leads/${A.ids.lead}/send-audio`).send({ base64: audio, mimetype: 'audio/webm;codecs=opus' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const ult = recibidos.at(-1);
    assert.equal(ult.url, '/api/agent/send');
    assert.equal(ult.body.sentBy, 'vendedor');
    const [m] = await E.enBase(A, 'SELECT * FROM wa_media WHERE token = ?', [ult.body.media.replace('wa-media:', '')]);
    assert.equal(m.mime, 'audio/ogg; codecs=opus');
    assert.equal(m.datos.subarray(0, 4).toString(), 'OggS');
    assert.ok(m.datos.includes('OpusHead'));
    assert.equal((await v1('post', `/api/whatsapp/leads/${A.ids.lead}/send-audio`).send({ base64: Buffer.alloc(2048, 7).toString('base64'), mimetype: 'audio/webm' })).status, 400, 'algo que no es un audio');
    assert.equal((await v1('post', `/api/whatsapp/leads/${A.ids.lead}/send-audio`).send({ base64: audio, mimetype: 'text/plain' })).status, 400);
    const ajeno = await v2('post', `/api/whatsapp/leads/${A.ids.lead}/send-audio`).send({ base64: audio, mimetype: 'audio/ogg' });
    assert.ok([403, 404].includes(ajeno.status), `status ${ajeno.status}`);
  });
});
