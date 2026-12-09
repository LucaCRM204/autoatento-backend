/**
 * Teléfonos argentinos para el Llamador IA: todo se guarda como 549 + código de área + número
 * (13 dígitos, sin "0" ni "15"), que es como se disca un celular desde cualquier lado (+54 9 …).
 *
 *   normalizar('011 15 4444-5555')     -> { ok: true, tel: '5491144445555' }
 *   normalizar('+54 9 351 555-1234')   -> { ok: true, tel: '5493515551234' }
 *   normalizar('15 4444 5555')         -> { ok: false, motivo: 'sin código de área' }
 *
 * Los leads que alguna vez escribieron o compraron son casi siempre celulares (WhatsApp), así que
 * los 10 dígitos nacionales se toman como celular (+54 9).
 */

// Códigos de área de 3 dígitos (el resto, salvo el 11, son de 4)
const AREA3 = new Set(['220', '221', '223', '230', '236', '237', '249', '260', '261', '263', '264', '266', '280', '291', '294', '297', '298', '299',
  '341', '342', '343', '345', '348', '351', '353', '358', '362', '364', '370', '376', '379', '380', '381', '383', '385', '387', '388']);

function largoArea(n) {
  if (n.startsWith('11')) return 2;
  if (AREA3.has(n.slice(0, 3))) return 3;
  return 4;
}

/** @returns {{ok: true, tel: string} | {ok: false, motivo: string}} */
function normalizar(valor) {
  let d = String(valor ?? '').replace(/\D/g, '');
  if (!d) return { ok: false, motivo: 'vacío' };
  if (d.startsWith('00')) d = d.slice(2);
  let pais = false;
  if (d.startsWith('54') && d.length >= 12) { d = d.slice(2); pais = true; }
  if (pais && d.startsWith('9') && d.length === 11) d = d.slice(1);
  if (d.startsWith('0')) d = d.slice(1);
  // 15 después del código de área (11 15 4444 5555 -> 11 4444 5555)
  if (d.length === 12) {
    const k = largoArea(d);
    if (d.slice(k, k + 2) === '15') d = d.slice(0, k) + d.slice(k + 2);
  }
  if (d.length === 8 || (d.length === 10 && d.startsWith('15'))) return { ok: false, motivo: 'sin código de área' };
  if (d.length !== 10) return { ok: false, motivo: 'largo inválido' };
  if (!/^(11|2|3)/.test(d)) return { ok: false, motivo: 'código de área inválido' };
  if (/^(\d)\1+$/.test(d.slice(-8))) return { ok: false, motivo: 'número inválido' };
  return { ok: true, tel: `549${d}` };
}

/** 5491144445555 -> "+54 9 11 4444-5555" */
function formato(tel) {
  const d = String(tel || '').replace(/\D/g, '');
  if (!/^549\d{10}$/.test(d)) return tel ? `+${d}` : '';
  const n = d.slice(3);
  const k = largoArea(n);
  const area = n.slice(0, k);
  const resto = n.slice(k);
  return `+54 9 ${area} ${resto.slice(0, resto.length - 4)}-${resto.slice(-4)}`;
}

/** E.164 para el proveedor: +5491144445555 */
const e164 = (tel) => `+${String(tel || '').replace(/\D/g, '')}`;

/** Número saliente o de transferencia: acepta formatos argentinos (fijos incluidos) o E.164 de otro país. */
function numeroLinea(valor) {
  const d = String(valor ?? '').replace(/\D/g, '');
  if (!d) return null;
  if (String(valor).trim().startsWith('+') && !d.startsWith('54')) return d.length >= 8 && d.length <= 15 ? d : null;
  if (/^54\d{10}$/.test(d)) return d; // fijo con código de país (sin 9)
  const n = normalizar(valor);
  return n.ok ? n.tel : null;
}

module.exports = { normalizar, formato, e164, numeroLinea, largoArea };
