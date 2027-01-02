'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMarketStore } = require('./store');

test('market store keeps 1m candles, hype snapshots and forward returns', () => {
  const store = createMarketStore(':memory:');
  const t0 = 1_700_000_000_000;
  assert.equal(store.saveKlines1m('btcusdt', [
    { t: t0, o: 100, h: 101, l: 99, c: 100.5, quoteVolume: 1000, takerBuyQuote: 600, trades: 12 },
    { t: t0 + 60_000, o: 100.5, h: 102, l: 100, c: 101, quoteVolume: 1200, takerBuyQuote: 700, trades: 15 },
  ]), 2);
  // Upsert same ts rather than duplicate.
  store.saveKlines1m('BTCUSDT', [{ t: t0, o: 100, h: 101, l: 99, c: 100.7, quoteVolume: 1000, takerBuyQuote: 600, trades: 13 }]);
  const rows = store.history1m('BTCUSDT', 10);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].c, 100.7);
  assert.equal(rows[1].takerBuyQuote, 700);

  store.saveHype('BTCUSDT', t0, { score: 72, state: 'Breakout', factors: { volume: 22 }, price: 100, buyPct: 61 });
  store.saveHype('BTCUSDT', t0 + 20 * 60_000, { score: 65, state: 'Building', factors: { volume: 18 }, price: 102 });
  assert.equal(store.hypeHistory('BTCUSDT').length, 2);
  assert.equal(store.latestHype()[0].symbol, 'BTCUSDT');
  const updated = store.updateHypeReturns({ prices: { BTCUSDT: 110 }, now: t0 + 2 * 3600_000 });
  assert.ok(updated >= 2);
  const hist = store.hypeHistory('BTCUSDT');
  assert.ok(Math.abs(hist[0].ret_15m - 10) < 1e-9);
  assert.ok(Math.abs(hist[0].ret_1h - 10) < 1e-9);
  assert.equal(hist[0].ret_24h, null); // not 24h later yet
  store.saveHype('BTCUSDT', t0 - 400 * 86_400_000, { score: 1, state: 'Fading' });
  const pruned = store.prune({ now: t0 + 2 * 3600_000 });
  assert.equal(pruned.hype, 1);
  store.close();
});
