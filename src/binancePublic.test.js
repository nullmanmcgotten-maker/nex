'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBinancePublic } = require('./binancePublic');

test('openInterestHist validates symbol/period and parses rows', async () => {
  const seen = [];
  const binance = createBinancePublic({
    minIntervalMs: 0,
    fetchJson: async (url) => {
      seen.push(url);
      return [{ timestamp: 1, sumOpenInterest: '100' }, { timestamp: 2, sumOpenInterest: '105' }];
    },
  });
  const rows = await binance.openInterestHist('solusdt', '15m', 2);
  assert.equal(rows.length, 2);
  assert.match(seen[0], /https:\/\/fapi\.binance\.com\/futures\/data\/openInterestHist\?symbol=SOLUSDT&period=15m&limit=2$/);
  await assert.rejects(() => binance.openInterestHist('bad symbol'), /Invalid symbol/);
  await binance.openInterestHist('BTCUSDT', '1m', 2);
  assert.match(seen[seen.length - 1], /period=5m/);
});
