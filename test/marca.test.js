/**
 * Marca: la plataforma es Sando Call. Falla si el nombre anterior aparece en cualquier texto del backend
 * (mensajes, mails, PDFs, avisos de cobranza, prompts, notificaciones) o en lo que se le pasa al bot.
 * Quedan permitidos los identificadores técnicos en minúscula o con guion bajo (slug "pymeatenta",
 * PYMEATENTA_BOT_URL, servicio pymeatenta-bot, dominio pymeatenta-app.vercel.app): no se ven y cambiarlos
 * obligaría a reconectar cosas.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
// El nombre anterior como lo leería una persona
const VIEJA = /Pyme\s?Atenta|PYME\s?ATENTA(?!_)|(?<![A-Za-z_])Pymeatenta(?![A-Za-z_])/;
const IGNORAR = new Set(['node_modules', '.git', 'migrations', 'test', 'coverage', 'uploads']);
const EXT = /\.(js|json|sql|html)$/;

function archivos(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORAR.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) archivos(p, out);
    else if (EXT.test(e.name) && e.name !== 'package-lock.json') out.push(p);
  }
  return out;
}

describe('marca Sando Call', () => {
  it('ningún texto del backend dice el nombre anterior (mensajes, mails, PDFs, cobranzas, bot)', () => {
    const encontrados = [];
    for (const f of archivos(RAIZ)) {
      if (path.basename(f) === 'marca.js' && path.dirname(f) === RAIZ) continue; // define el reemplazo
      fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => { if (VIEJA.test(l)) encontrados.push(`${path.relative(RAIZ, f)}:${i + 1}: ${l.trim().slice(0, 120)}`); });
    }
    assert.deepEqual(encontrados, [], `Quedó el nombre anterior en:\n${encontrados.join('\n')}`);
  });

  it('el texto que va al bot o a una persona nunca lleva el nombre anterior', () => {
    const marca = require('../marca');
    assert.equal(marca.sinMarcaVieja('Somos el equipo de Pyme' + 'Atenta, escribinos'), 'Somos el equipo de Sando Call, escribinos');
    assert.equal(marca.sinMarcaVieja('PYME' + 'ATENTA te avisa'), 'Sando Call te avisa');
    assert.equal(marca.sinMarcaVieja('slug pymeatenta y PYMEATENTA_BOT_URL quedan'), 'slug pymeatenta y PYMEATENTA_BOT_URL quedan', 'identificadores técnicos intactos');
    assert.equal(marca.publica().nombre, 'Sando Call');
    assert.equal(marca.ATIENDEX, 'Atiendex, de Sando Call');
    assert.equal(marca.LLAMADAS, 'Sando Call · Llamadas con IA');
  });

  it('SITIO_URL: una sola variable para los links al sitio (por defecto el actual)', () => {
    const marca = require('../marca');
    const antes = process.env.SITIO_URL;
    try {
      delete process.env.SITIO_URL;
      assert.equal(marca.sitioUrl(), 'https://sando-call.vercel.app');
      process.env.SITIO_URL = 'https://sandocall.com.ar/';
      assert.equal(marca.sitioUrl(), 'https://sandocall.com.ar');
      assert.equal(marca.publica().sitio_url, 'https://sandocall.com.ar');
    } finally {
      if (antes === undefined) delete process.env.SITIO_URL; else process.env.SITIO_URL = antes;
    }
  });

  it('mails: remitente "Sando Call" sin tocar MAIL_FROM, y la plantilla con la marca', () => {
    const mailer = require('../services/mailer');
    const antes = process.env.MAIL_FROM;
    try {
      process.env.MAIL_FROM = 'Pyme' + 'Atenta <no-responder@dominio.test>';
      assert.equal(mailer.remitente(), 'Sando Call <no-responder@dominio.test>');
      process.env.MAIL_FROM = 'avisos@dominio.test';
      assert.equal(mailer.remitente(), 'Sando Call <avisos@dominio.test>');
    } finally {
      if (antes === undefined) delete process.env.MAIL_FROM; else process.env.MAIL_FROM = antes;
    }
    const html = mailer.plantilla({ titulo: 'Hola', parrafos: ['Texto'], link: 'https://x.test', boton: 'Entrar' });
    assert.match(html, /Sando <span style="color:#0057FF">Call<\/span>/);
    assert.match(html, /sando-mark\.png/);
    assert.doesNotMatch(html, VIEJA);
  });

  it('el producto de llamadas se llama "Sando Call · Llamadas con IA"', () => {
    assert.equal(require('../tenancy/modules').MODULOS.llamador.nombre, 'Sando Call · Llamadas con IA');
  });
});
