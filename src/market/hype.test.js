'use strict';
const test = require('node:test'), assert = require('node:assert');
const { scoreCoin, eligible } = require('./hype');
test('volume surge with taker buying scores high', () => {
  const bars = Array.from({ length: 169 }, () => ({ o: 100, h: 101, l: 99, c: 100, quoteVolume: 10, buyPct: 50 }));
  bars[167] = { o: 100, h: 108, l: 99, c: 107, quoteVolume: 60, buyPct: 62 };
  const s = scoreCoin(bars);
  assert.strictEqual(s.state, 'Breakout');
  assert.ok(s.score > 50 && s.score < 100);
  assert.strictEqual(s.sellPct, 38);
});
test('wide spread or a minimum above the cap is not eligible', () => {
  const info = { onboardDate: 0, filters: [{ filterType: 'MIN_NOTIONAL', notional: '50' }] };
  const tight = { bidPrice: '100', askPrice: '100.01' };
  assert.strictEqual(eligible(info, { lastPrice: '100' }, tight), true);
  assert.strictEqual(eligible(info, { lastPrice: '100' }, tight, { maxUsd: 20 }), false);
  assert.strictEqual(eligible(info, { lastPrice: '100' }, { bidPrice: '100', askPrice: '101' }), false);
});
