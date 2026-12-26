/** Vigía (services/vigia.js): cuándo avisa y cuándo no. Sin base ni red. */
const { it } = require('node:test');
const assert = require('node:assert/strict');
const { comparar } = require('../services/vigia');

const num = (ok) => ({ clave: 'num:a:1', que: 'WhatsApp de Ana', ok, numero: true });
const web = (ok) => ({ clave: 'web:x', que: 'Servidor', ok });
const pasos = (lista, previo = {}) => lista.map((x) => { const r = comparar(previo, x); previo = r.nuevo; return [r.cayeron.length, r.volvieron.length]; });

it('avisa a la segunda falla, una sola vez, y avisa cuando vuelve', () => {
  assert.deepEqual(pasos([[num(true)], [num(false)], [num(false)], [num(false)], [num(true)], [num(true)]]), [[0, 0], [0, 0], [1, 0], [0, 0], [0, 1], [0, 0]]);
});
it('un corte de un minuto no avisa', () => assert.deepEqual(pasos([[num(true)], [num(false)], [num(true)]]), [[0, 0], [0, 0], [0, 0]]));
it('un número que nunca estuvo conectado no avisa; el servidor sí', () => {
  assert.deepEqual(pasos([[num(false)], [num(false)], [num(false)]]), [[0, 0], [0, 0], [0, 0]]);
  assert.deepEqual(pasos([[web(false)], [web(false)]]), [[0, 0], [1, 0]]);
});
it('con el servidor caído, los números que no se pudieron mirar quedan como estaban', () => {
  const a = comparar({}, [web(true), num(true)]).nuevo;
  const b = comparar(a, [web(false)]);
  assert.equal(b.nuevo['num:a:1'].visto, true);
  assert.equal(b.nuevo['num:a:1'].caido, false);
});
