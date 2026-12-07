/**
 * Tareas automáticas de cobranzas (bandera COBRANZAS_AUTOMATICAS=1):
 *   cada hora: genera los abonos del día, aplica vencimientos / recargos / mora,
 *              aplica los ajustes de IPC que llegaron a su fecha y revisa el tope de monotributo;
 *   cada 30 min: concilia transferencias con Mercado Pago (MP_CONCILIAR_TRANSFERENCIAS=1).
 * Aparte, con Mercado Pago habilitado (aunque COBRANZAS_AUTOMATICAS esté apagada):
 *   cada 10 min: verifica en MP los pagos de los cobros abiertos (respaldo del webhook).
 * Todo es idempotente: correrlo de más no duplica cobros, recargos ni pagos.
 */
const cobros = require('./cobros');
const mora = require('./mora');
const panel = require('./panel');
const transferencias = require('./transferencias');
const verificar = require('./verificar');
const mp = require('./mercadopago');
const { hoyAR, flag } = require('./util');

async function diario({ hoy = hoyAR() } = {}) {
  const out = {};
  out.abonos = await cobros.generarAbonos({ hoy }).catch((e) => { console.error('[cobranzas] abonos:', e.message); return []; });
  out.ipc = await panel.aplicarIPC({ hoy }).catch((e) => { console.error('[cobranzas] IPC:', e.message); return []; });
  out.mora = await mora.procesar({ hoy }).catch((e) => { console.error('[cobranzas] mora:', e.message); return []; });
  out.monotributo = await panel.monotributo({ hoy, avisar: true }).catch((e) => { console.error('[cobranzas] monotributo:', e.message); return null; });
  return out;
}

let timers = [];
function iniciarVerificacion() {
  if (!mp.habilitado()) return;
  const cada = Number(process.env.MP_VERIFICAR_MS ?? 600000);
  if (!(cada > 0)) { console.log('💳 Verificación automática de pagos de Mercado Pago apagada (MP_VERIFICAR_MS=0)'); return; }
  const correr = () => verificar.verificarPendientes()
    .then((r) => { if (r.pagados.length) console.log(`[cobranzas] verificación MP: ${r.pagados.length} cobro(s) pagado(s): #${r.pagados.join(', #')}`); })
    .catch((e) => console.error('[cobranzas] verificación MP:', e.message));
  timers.push(setTimeout(correr, 30000).unref(), setInterval(correr, cada).unref());
  console.log(`💳 Verificación de pagos de Mercado Pago cada ${Math.round(cada / 60000)} min · avisos en ${mp.urlWebhook() || '(sin URL pública: solo verificación)'}`);
}

function iniciar() {
  iniciarVerificacion();
  if (!flag('COBRANZAS_AUTOMATICAS')) { console.log('💳 Cobranzas automáticas apagadas (COBRANZAS_AUTOMATICAS=1 para prenderlas)'); return; }
  const cada = Number(process.env.COBRANZAS_JOB_MS || 3600000);
  const correr = () => diario().then((r) => { if (r.abonos?.length) console.log(`[cobranzas] ${r.abonos.length} abono(s) generado(s)`); }).catch(() => {});
  timers.push(setTimeout(correr, 20000).unref(), setInterval(correr, cada).unref());
  timers.push(setInterval(() => transferencias.conciliar().catch((e) => console.error('[cobranzas] conciliar:', e.message)), 30 * 60000).unref());
  console.log(`💳 Cobranzas automáticas cada ${Math.round(cada / 60000)} min`);
}
function detener() { timers.forEach(clearInterval); timers = []; }

module.exports = { diario, iniciar, detener };
