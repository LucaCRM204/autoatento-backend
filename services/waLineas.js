/**
 * Por qué línea de WhatsApp sale lo que se escribe en la ficha: SIEMPRE por la que escribió el cliente.
 *
 *   plataforma  bot de Alluma CRM (sesión 'pymeatenta')
 *   propio      bot de ese CRM en el servidor (sesión user_/sup_/ger_ + config.wa_bot_url)
 *   prueba      bot de ese CRM corriendo en una PC (figura en wa_lineas): se le deja el mensaje en wa_cola
 * Si la línea no está conectada no se manda por otra: se avisa.
 */
const axios = require('axios');
const pool = require('../db');
const { waBot } = require('../tenancy/settings');
const wa = require('./waBot');

const LATIDO_SEG = 25; // el bot de prueba avisa cada 4 s
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const falla = (error, status = 409) => Object.assign(new Error(error), { status });

/** { tipo, linea, conectada: true | false | null (no se sabe), aviso } de la charla con esa sesión. */
async function lineaDe(sesion) {
  const bot = waBot();
  const propia = wa.usuarioDeSesion(sesion) ? String(sesion) : null;
  if (!propia) return { tipo: bot.tipo === 'pymeatenta' ? 'plataforma' : bot.tipo, linea: null, conectada: null, aviso: null };
  if (bot.tipo === 'propio') {
    const [tabla, id] = propia.startsWith('user_') ? ['wa_instances', 'supervisor_id'] : ['wa_sessions', 'id'];
    const [r] = await pool.query(`SELECT status FROM ${tabla} WHERE ${id} = ?`, [wa.usuarioDeSesion(propia)]).catch(() => [[]]);
    const conectada = r[0] ? r[0].status === 'connected' : null;
    return { tipo: 'propio', linea: propia, conectada, aviso: conectada === false ? 'La línea por la que escribió este cliente está desconectada: no se le puede contestar desde acá.' : null };
  }
  const [r] = await pool.execute(`SELECT conectada, latido > NOW() - INTERVAL ${LATIDO_SEG} SECOND AS viva FROM wa_lineas WHERE linea = ?`, [propia]);
  if (!r[0]) return { tipo: 'propio', linea: propia, conectada: false, aviso: 'La línea por la que escribió este cliente no está conectada a este CRM: no se le puede contestar desde acá.' };
  const conectada = !!(r[0].viva && r[0].conectada);
  return {
    tipo: 'prueba', linea: propia, conectada,
    aviso: conectada ? 'Prueba conectada: lo que mandes sale por la línea de prueba.'
      : r[0].viva ? 'La prueba está abierta pero la línea se desconectó de WhatsApp. Mirá la ventana de la prueba.'
        : 'La prueba terminó: la ventana del bot se cerró. No se le puede contestar desde acá.',
  };
}

/** Manda por el bot propio (en el servidor o de prueba). Tira error con .status si no salió. */
async function mandar(linea, cuerpo) {
  if (linea.tipo === 'prueba') {
    if (!linea.conectada) throw falla(`${linea.aviso} El mensaje no se mandó.`);
    const [ins] = await pool.execute('INSERT INTO wa_cola (linea, cuerpo) VALUES (?, ?)', [linea.linea, JSON.stringify(cuerpo)]);
    const leer = async () => (await pool.execute('SELECT estado, error FROM wa_cola WHERE id = ?', [ins.insertId]))[0][0];
    const hasta = Date.now() + 20000;
    let e = await leer();
    while (['pendiente', 'enviando'].includes(e?.estado) && Date.now() < hasta) { await espera(400); e = await leer(); }
    if (e?.estado === 'pendiente') {
      // Nadie lo tomó: se anula para que no salga tarde. Si justo lo tomaron, se espera el resultado
      const [v] = await pool.execute("UPDATE wa_cola SET estado = 'vencido' WHERE id = ? AND estado = 'pendiente'", [ins.insertId]);
      if (v.affectedRows) throw falla('El bot de prueba no respondió. El mensaje no se mandó.');
    }
    for (let i = 0; i < 40 && e?.estado !== 'enviado' && e?.estado !== 'error'; i += 1) { await espera(500); e = await leer(); }
    if (e?.estado === 'enviado') return;
    if (e?.estado === 'error') throw falla(e.error || 'No se pudo enviar el mensaje');
    throw falla('El bot de prueba no confirmó el envío. Fijate en el teléfono si salió antes de repetirlo.', 502);
  }
  const bot = waBot();
  if (bot.tipo !== 'propio') throw falla(`${linea.aviso || 'El WhatsApp de esta cuenta no está conectado.'} El mensaje no se mandó.`);
  if (!bot.key) throw falla('El bot de WhatsApp no está configurado para esta cuenta (wa_bot_url / wa_bot_key)', 500);
  try {
    await axios.post(`${bot.url}/api/agent/send`, cuerpo, { headers: { 'x-agent-key': bot.key }, timeout: 45000 });
  } catch (err) {
    throw falla(err.response?.data?.error || 'El bot de WhatsApp no respondió', err.response?.status === 409 ? 409 : 502);
  }
}

module.exports = { lineaDe, mandar };
