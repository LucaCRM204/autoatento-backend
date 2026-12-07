#!/usr/bin/env node
/**
 * Crea un usuario del panel superadmin o le cambia la contraseña.
 *
 *   npm run superadmin:add -- --email vos@pymeatenta.com.ar [--nombre "Luca"]
 *   npm run superadmin:add -- --email vos@pymeatenta.com.ar --desactivar
 *
 * La contraseña se pide en la terminal sin mostrarla, dos veces. Nunca va por
 * argumento, así no queda en el historial. Sin terminal interactiva se puede
 * pasar en SUPERADMIN_PASSWORD. Mínimo 12 caracteres.
 */
require('../tenancy/env');
const { parseArgs } = require('util');
const bcrypt = require('bcrypt');
const { ensureControlSchema, getControlPool, closeControlPool } = require('../tenancy/control');

const { values: a } = parseArgs({
  options: { email: { type: 'string' }, nombre: { type: 'string' }, desactivar: { type: 'boolean' } },
});

/** Lee una línea de la terminal sin mostrar lo que se escribe. */
function pedirOculta(pregunta) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) return reject(new Error('No hay terminal interactiva: pasá la contraseña en SUPERADMIN_PASSWORD'));
    stdout.write(pregunta);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    let s = '';
    const fin = (err) => {
      stdin.removeListener('data', alTipear);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      if (err) reject(err); else resolve(s);
    };
    function alTipear(texto) {
      for (const c of texto) {
        if (c === '\r' || c === '\n') return fin();
        if (c === '\u0003') return fin(new Error('Cancelado, no se cambió nada'));
        if (c === '\u007f' || c === '\b') s = s.slice(0, -1);
        else if (c >= ' ') s += c;
      }
    }
    stdin.on('data', alTipear);
  });
}

async function pedirContrasena() {
  if (process.env.SUPERADMIN_PASSWORD) return process.env.SUPERADMIN_PASSWORD;
  const p1 = await pedirOculta('Contraseña nueva (mínimo 12 caracteres, no se muestra): ');
  if (p1.length < 12) throw new Error('La contraseña tiene que tener al menos 12 caracteres, no se cambió nada');
  const p2 = await pedirOculta('Repetila: ');
  if (p1 !== p2) throw new Error('Las contraseñas no coinciden, no se cambió nada');
  return p1;
}

async function main() {
  const email = String(a.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Falta --email válido');
  const password = a.desactivar ? null : await pedirContrasena();
  await ensureControlSchema();
  const pool = getControlPool();

  if (a.desactivar) {
    const [r] = await pool.execute('UPDATE superadmins SET activo = 0 WHERE email = ?', [email]);
    console.log(r.affectedRows ? `✅ ${email} desactivado` : `⚠️  ${email} no existe`);
    return;
  }

  if (password.length < 12) throw new Error('La contraseña tiene que tener al menos 12 caracteres');
  const hash = await bcrypt.hash(password, 12);
  const [r] = await pool.execute(
    `INSERT INTO superadmins (email, password, nombre, activo) VALUES (?, ?, ?, 1)
     ON DUPLICATE KEY UPDATE password = VALUES(password), activo = 1, nombre = COALESCE(VALUES(nombre), nombre)`,
    [email, hash, a.nombre || null]);
  console.log(r.affectedRows === 1 ? `✅ Superadmin creado: ${email}` : `✅ Contraseña actualizada: ${email}`);
}

main()
  .catch((e) => { console.error('❌', e.message); process.exitCode = 1; })
  .finally(() => closeControlPool());
