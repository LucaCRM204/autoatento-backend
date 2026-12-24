/**
 * Convierte lo que graba el navegador (webm en Chrome, mp4 en iPhone, ogg en Firefox) a nota de voz
 * de WhatsApp: ogg con opus, mono. Sin archivos temporales a la vista: carpeta propia que se borra.
 */
const { execFile } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

async function aNotaDeVoz(datos) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'voz-'));
  try {
    const de = path.join(dir, 'de'); const a = path.join(dir, 'a.ogg');
    await fs.writeFile(de, datos);
    await new Promise((ok, no) => {
      execFile(require('ffmpeg-static'), ['-v', 'error', '-y', '-protocol_whitelist', 'file', '-i', de, '-vn', '-map_metadata', '-1', '-t', '900', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', '-f', 'ogg', a],
        { timeout: 40000 }, (e, _o, err) => (e ? no(new Error(String(err || e.message).slice(0, 200))) : ok()));
    });
    return await fs.readFile(a);
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
module.exports = { aNotaDeVoz };
