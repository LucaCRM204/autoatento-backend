/**
 * Marca: la plataforma es Alluma CRM. Falla si el nombre anterior aparece en cualquier texto del backend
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

describe('marca Alluma CRM', () => {
  it('ningún texto del backend dice el nombre anterior (mensajes, mails, PDFs, cobranzas, bot)', () => {
    const encontrados = [];
    for (const f of archivos(RAIZ)) {
      if (path.basename(f) === 'marca.js' && path.dirname(f) === RAIZ) continue; // define el reemplazo
      fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => { if (VIEJA.test(l)) encontrados.push(`${path.relative(RAIZ, f)}:${i + 1}: ${l.trim().slice(0, 120)}`); });
    }
    assert.deepEqual(encontrados, [], `Quedó el nombre anterior en:\n${encontrados.join('\n')}`);
  });

  it('el texto que va al bot de ventas nunca lleva el nombre más viejo', () => {
    const marca = require('../marca');
    assert.equal(marca.sinMarcaVieja('Somos el equipo de Pyme' + 'Atenta, escribinos'), 'Somos el equipo de Sando Call, escribinos');
    assert.equal(marca.sinMarcaVieja('slug pymeatenta y PYMEATENTA_BOT_URL quedan'), 'slug pymeatenta y PYMEATENTA_BOT_URL quedan', 'identificadores técnicos intactos');
    assert.equal(marca.publica().nombre, 'Alluma CRM');
    assert.equal(marca.ATIENDEX, 'Atiendex');
    assert.equal(marca.LLAMADAS, 'Llamadas con IA');
  });

  it('"Sando Call" solo queda en el bot de ventas del número propio (services/casa), nunca en lo que ve una concesionaria', () => {
    const permitidos = new Set(['marca.js', 'services/casa/config.js', 'services/casa/spam.js', 'services/casa/avisos.js', 'services/casa/turno.js', 'services/casa/contacto.js', 'services/waCasa.js', 'superadmin/casa.js']);
    const hallados = [];
    for (const f of archivos(RAIZ)) {
      const rel = path.relative(RAIZ, f).replace(/\\/g, '/');
      // control/*.sql: comentarios de esquemas viejos (no se ven); respaldos: servicio aparte
      if (permitidos.has(rel) || rel.startsWith('respaldos/') || /^control\/.*\.sql$/.test(rel)) continue;
      fs.readFileSync(f, 'utf8').split('\n').forEach((l, i) => { if (/Sando Call/.test(l)) hallados.push(`${rel}:${i + 1}`); });
    }
    assert.deepEqual(hallados, []);
  });

  it('el bot de ventas sigue siendo Sando Call, con SITIO_URL (por defecto el sitio actual)', () => {
    const marca = require('../marca');
    const antes = process.env.SITIO_URL;
    try {
      delete process.env.SITIO_URL;
      assert.equal(marca.sitioUrl(), 'https://sando-call.vercel.app');
      process.env.SITIO_URL = 'https://sandocall.com.ar/';
      assert.equal(marca.casaPublica().sitio_url, 'https://sandocall.com.ar');
      assert.equal(marca.casaPublica().nombre, 'Sando Call');
    } finally {
      if (antes === undefined) delete process.env.SITIO_URL; else process.env.SITIO_URL = antes;
    }
  });

  it('mails: remitente "Alluma CRM" sin tocar MAIL_FROM, y la plantilla con la marca', () => {
    const mailer = require('../services/mailer');
    const antes = process.env.MAIL_FROM;
    try {
      process.env.MAIL_FROM = 'Pyme' + 'Atenta <no-responder@dominio.test>';
      assert.equal(mailer.remitente(), 'Alluma CRM <no-responder@dominio.test>');
      process.env.MAIL_FROM = 'avisos@dominio.test';
      assert.equal(mailer.remitente(), 'Alluma CRM <avisos@dominio.test>');
    } finally {
      if (antes === undefined) delete process.env.MAIL_FROM; else process.env.MAIL_FROM = antes;
    }
    const html = mailer.plantilla({ titulo: 'Hola', parrafos: ['Texto'], link: 'https://x.test', boton: 'Entrar' });
    assert.match(html, /Alluma <span style="color:#1E6BFF">CRM<\/span>/);
    assert.match(html, /alluma-mark\.png/);
    assert.doesNotMatch(html, VIEJA);
    assert.doesNotMatch(html, /Sando/);
  });

  it('Atiendex y Llamadas con IA quedan apagados para las concesionarias aunque el flag diga otra cosa', () => {
    const { aplicarOcultos } = require('../tenancy/modules');
    const antes = process.env.LLAMADOR_HABILITADO;
    try {
      delete process.env.LLAMADOR_HABILITADO;
      const m = aplicarOcultos({ agenda: true, llamador: true, crm_ventas: true }, { producto: 'crm' });
      assert.equal(m.agenda, false);
      assert.equal(m.llamador, false);
      assert.equal(m.crm_ventas, true);
      assert.equal(aplicarOcultos({ agenda: true }, { producto: 'atiendex' }).agenda, true, 'las cuentas Atiendex viejas siguen andando');
    } finally {
      if (antes === undefined) delete process.env.LLAMADOR_HABILITADO; else process.env.LLAMADOR_HABILITADO = antes;
    }
  });
});
