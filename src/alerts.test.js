'use strict';
const test = require('node:test'), assert = require('node:assert');
const { createAlerts } = require('./alerts');
test('alerts on a new position, a halt and an unreachable engine', async () => {
  const sent = [];
  let st = { open_positions: [], trades: [] };
  const a = createAlerts({ status: async () => { if (!st) throw new Error('down'); return st; }, notify: async t => sent.push(t) });
  await a.check();
  st = { halted: true, open_positions: [{ id: '1', symbol: 'SOLUSDT' }], trades: [] };
  await a.check();
  st = null;
  for (let i = 0; i < 5; i++) await a.check();
  assert.strictEqual(sent.length, 3);
  assert.match(sent[2], /unreachable/);
});
