/**
 * Verifica la copia en R2 (sin mostrar credenciales):
 *   node r2-verificar.js                     lista los días que hay en el bucket
 *   node r2-verificar.js --probar-retencion  sube un día viejo de prueba (1999-01-01) y corre la
 *       retención dejando todos los días reales: tiene que borrar solo el de prueba.
 */
const r2 = require('./r2');

(async () => {
  if (!r2.configurado()) { console.log('R2 sin configurar en este servicio'); process.exitCode = 1; return; }
  const antes = await r2.listar();
  console.log('En R2:', antes.length ? antes.map((d) => `${d.fecha} (${d.archivos} archivos, ${d.kb} KB)`).join(' · ') : 'vacío');
  if (!process.argv.includes('--probar-retencion')) return;
  const reales = antes.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.fecha) && d.fecha !== '1999-01-01');
  await r2.pedir('PUT', '1999-01-01/prueba-retencion.txt', { cuerpo: Buffer.from('prueba de retención: se tiene que borrar sola'), tipo: 'text/plain' });
  console.log('Subido el día de prueba 1999-01-01');
  const borrados = await r2.podarR2(Math.max(1, reales.length), () => {});
  const despues = await r2.listar();
  const ok = borrados.length === 1 && borrados[0] === '1999-01-01' && !despues.some((d) => d.fecha === '1999-01-01')
    && reales.every((d) => despues.some((x) => x.fecha === d.fecha));
  console.log(`Retención: borró ${borrados.join(', ') || 'nada'} · quedan ${despues.map((d) => d.fecha).join(', ')} → ${ok ? 'OK' : 'FALLÓ'}`);
  if (!ok) process.exitCode = 1;
})().catch((e) => { console.error('ERROR', e.message); process.exitCode = 1; });
