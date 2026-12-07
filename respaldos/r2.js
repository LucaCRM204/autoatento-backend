/**
 * Copia de los backups en Cloudflare R2 (API compatible con S3, firma SigV4,
 * sin dependencias). Variables: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID,
 * R2_SECRET_ACCESS_KEY, R2_BUCKET (R2_ENDPOINT pisa la URL, para tests).
 * Sin variables no hace nada: el backup sigue en el volumen y lo avisa en el log.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const conf = () => ({
  cuenta: process.env.R2_ACCOUNT_ID,
  key: process.env.R2_ACCESS_KEY_ID,
  secreto: process.env.R2_SECRET_ACCESS_KEY,
  bucket: process.env.R2_BUCKET,
  endpoint: process.env.R2_ENDPOINT || (process.env.R2_ACCOUNT_ID ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : ''),
});
const configurado = () => { const c = conf(); return !!(c.key && c.secreto && c.bucket && c.endpoint); };

const sha = (d) => crypto.createHash('sha256').update(d).digest('hex');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

/** Request firmado (SigV4, región "auto", servicio "s3"). */
async function pedir(metodo, clave = '', { query = {}, cuerpo = null, tipo = 'application/octet-stream' } = {}) {
  const c = conf();
  const url = new URL(c.endpoint);
  const ruta = `/${c.bucket}${clave ? `/${clave.split('/').map(enc).join('/')}` : ''}`;
  const qs = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(query[k])}`).join('&');
  const ahora = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dia = ahora.slice(0, 8);
  const hashCuerpo = sha(cuerpo || '');
  const headers = { host: url.host, 'x-amz-content-sha256': hashCuerpo, 'x-amz-date': ahora };
  if (cuerpo) headers['content-type'] = tipo;
  const firmados = Object.keys(headers).sort();
  const canonico = [metodo, ruta, qs, ...firmados.map((h) => `${h}:${headers[h]}`), '', firmados.join(';'), hashCuerpo].join('\n');
  const alcance = `${dia}/auto/s3/aws4_request`;
  const aFirmar = ['AWS4-HMAC-SHA256', ahora, alcance, sha(canonico)].join('\n');
  const kFirma = hmac(hmac(hmac(hmac(`AWS4${c.secreto}`, dia), 'auto'), 's3'), 'aws4_request');
  const firma = crypto.createHmac('sha256', kFirma).update(aFirmar).digest('hex');
  const auth = `AWS4-HMAC-SHA256 Credential=${c.key}/${alcance}, SignedHeaders=${firmados.join(';')}, Signature=${firma}`;
  const r = await fetch(`${url.origin}${ruta}${qs ? `?${qs}` : ''}`, { method: metodo, headers: { ...headers, Authorization: auth }, body: cuerpo || undefined, signal: AbortSignal.timeout(120000) });
  const texto = await r.text();
  if (!r.ok) throw new Error(`R2 ${metodo} ${clave || '/'}: ${r.status} ${(/<Message>([^<]*)/.exec(texto) || [])[1] || texto.slice(0, 120)}`);
  return texto;
}

/** Sube la carpeta del día (<fecha>/*.sql.gz y resumen.json). */
async function subirDia(dir, fecha, log = console.log) {
  const carpeta = path.join(dir, fecha);
  let n = 0;
  for (const f of fs.readdirSync(carpeta)) {
    await pedir('PUT', `${fecha}/${f}`, { cuerpo: fs.readFileSync(path.join(carpeta, f)), tipo: f.endsWith('.json') ? 'application/json' : 'application/gzip' });
    n++;
  }
  log(`[backup] R2: subidos ${n} archivos de ${fecha}`);
  return n;
}

/** Deja en el bucket solo los `dias` días más nuevos. */
async function podarR2(dias = 7, log = console.log) {
  const xml = await pedir('GET', '', { query: { 'list-type': '2', delimiter: '/' } });
  const fechas = [...xml.matchAll(/<Prefix>(\d{4}-\d{2}-\d{2})\/<\/Prefix>/g)].map((m) => m[1]).sort().reverse();
  const viejas = fechas.slice(Math.max(1, dias));
  for (const f of viejas) {
    const lista = await pedir('GET', '', { query: { 'list-type': '2', prefix: `${f}/` } });
    for (const [, k] of lista.matchAll(/<Key>([^<]+)<\/Key>/g)) await pedir('DELETE', k);
    log(`[backup] R2: borrado el backup viejo ${f}`);
  }
  return viejas;
}

/** Qué hay en el bucket: [{ fecha, archivos, kb }] (más nuevo primero). */
async function listar() {
  const xml = await pedir('GET', '', { query: { 'list-type': '2' } });
  const dias = new Map();
  for (const [, cont] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const clave = (/<Key>([^<]+)<\/Key>/.exec(cont) || [])[1] || '';
    const bytes = Number((/<Size>(\d+)<\/Size>/.exec(cont) || [])[1] || 0);
    const fecha = clave.split('/')[0];
    const d = dias.get(fecha) || { fecha, archivos: 0, kb: 0 };
    d.archivos += 1;
    d.kb += bytes / 1024;
    dias.set(fecha, d);
  }
  return [...dias.values()].map((d) => ({ ...d, kb: Math.round(d.kb) })).sort((a, b) => (a.fecha < b.fecha ? 1 : -1));
}

/** Copia del día a R2 + retención. Nunca tira: si falla, el backup del volumen ya está. */
async function copiar(dir, fecha, { dias = 7, log = console.log } = {}) {
  if (!configurado()) { log('[backup] R2 sin configurar (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET): el backup queda solo en el volumen'); return { ok: false, motivo: 'sin_configurar' }; }
  try {
    const subidos = await subirDia(dir, fecha, log);
    const borrados = await podarR2(dias, log);
    return { ok: true, subidos, borrados };
  } catch (e) {
    log(`[backup] R2 ERROR: ${e.message} (el backup quedó en el volumen)`);
    return { ok: false, motivo: e.message };
  }
}

module.exports = { copiar, configurado, pedir, podarR2, listar };
