'use strict';
const test = require('node:test'), assert = require('node:assert');
const { createCollector } = require('./collector');
test('stores a row and backs off on 429', async () => {
  let limited = false, calls = 0;
  const fetchJson = async () => {
    calls++;
    if (limited) throw Object.assign(new Error('limit'), { status: 429 });
    return [{ sumOpenInterest: '5', longShortRatio: '1.5', buySellRatio: '0.9' }];
  };
  const c = createCollector({ file: ':memory:', symbols: async () => ['BTCUSDT'], fetchJson, pauseMs: 0 });
  assert.strictEqual(await c.collectOnce(), 1);
  assert.strictEqual(c.history('BTCUSDT')[0].ls_global, 1.5);
  assert.strictEqual(c.history('BTCUSDT')[0].basis, null);
  limited = true;
  await c.collectOnce();
  const before = calls;
  await c.collectOnce();
  assert.strictEqual(calls, before);
});
