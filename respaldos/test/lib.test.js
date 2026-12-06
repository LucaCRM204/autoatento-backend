const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { podar, hoyAR, ES_NUESTRA } = require('../lib');

test('retención: quedan los 7 días más nuevos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bkp-'));
  for (let i = 0; i < 10; i++) fs.mkdirSync(path.join(dir, new Date(Date.UTC(2026, 11, 10 - i)).toISOString().slice(0, 10)));
  fs.mkdirSync(path.join(dir, 'otra-cosa'));
  const borradas = podar(dir, { dias: 7, log() {} });
  assert.deepEqual(borradas, ['2026-12-03', '2026-12-02', '2026-12-01']);
  assert.equal(fs.readdirSync(dir).filter((d) => /^\d{4}/.test(d)).length, 7);
  assert.ok(fs.existsSync(path.join(dir, 'otra-cosa')), 'no toca lo que no es un backup');
});

test('solo respalda la base de control y las de tenants', () => {
  assert.ok(ES_NUESTRA('autoatento_control'));
  assert.ok(ES_NUESTRA('crm_demo-inmo'));
  for (const b of ['mysql', 'sys', 'information_schema', 'performance_schema', 'railway']) assert.equal(ES_NUESTRA(b), false, b);
});

test('fecha en hora de Argentina', () => {
  assert.equal(hoyAR(new Date('2026-12-07T02:30:00Z')), '2026-12-06');
  assert.equal(hoyAR(new Date('2026-12-07T03:30:00Z')), '2026-12-07');
});
