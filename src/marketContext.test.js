'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMarketContext, oiPeriod } = require('./marketContext');

function fakeBinance(overrides = {}) {
  const calls = { tickers: 0, funding: 0, oi: 0 };
  return {
    calls,
    async tickers24h() {
      calls.tickers++;
      return [{ symbol: 'SOLUSDT', quoteVolume: '120000000', priceChangePercent: '3.5', lastPrice: '150' }];
    },
    async premiumIndex() {
      calls.funding++;
      return [{ symbol: 'SOLUSDT', lastFundingRate: '0.0001', markPrice: '150.1' }];
    },
    async openInterestHist(symbol, period, limit) {
      calls.oi++;
      assert.equal(symbol, 'SOLUSDT');
      assert.equal(period, '5m');
      assert.equal(limit, 2);
      return [
        { timestamp: 2000, sumOpenInterest: '110' },
        { timestamp: 1000, sumOpenInterest: '100' },
      ];
    },
    ...overrides,
  };
}

test('context combines 24h volume, funding, OI change and liquidation snapshot', async () => {
  const binance = fakeBinance();
  const liquidations = { snapshot: () => ({ available: true, longUsd: 10, shortUsd: 0, coverageMs: 1000, undercounted: true }) };
  const ctxSource = createMarketContext({ binance, liquidations, now: () => 5000, ttlMs: 1000 });
  const ctx = await ctxSource.get('SOLUSDT', '5m');
  assert.equal(ctx.quoteVolume, 120_000_000);
  assert.equal(ctx.fundingRate, 0.0001);
  assert.equal(ctx.openInterestChangePct, 10);
  assert.equal(ctx.openInterestPeriod, '5m');
  assert.equal(ctx.liquidations.longUsd, 10);
  assert.equal(ctx.markPrice, 150.1);

  // Cached within TTL.
  await ctxSource.get('SOLUSDT', '5m');
  assert.equal(binance.calls.tickers, 1);
  assert.equal(binance.calls.funding, 1);
  assert.equal(binance.calls.oi, 1);
});

test('missing values stay null and a failed fetch is retried', async () => {
  let fail = true;
  const binance = fakeBinance({
    async openInterestHist() {
      if (fail) { fail = false; throw new Error('rate limited'); }
      return [{ timestamp: 1, sumOpenInterest: '100' }, { timestamp: 2, sumOpenInterest: '105' }];
    },
  });
  const ctxSource = createMarketContext({ binance, now: () => 5000, ttlMs: 10_000 });
  await assert.rejects(() => ctxSource.get('SOLUSDT', '5m'), /rate limited/);
  const ctx = await ctxSource.get('SOLUSDT', '5m');
  assert.equal(ctx.openInterestChangePct, 5);
  assert.equal(oiPeriod('1m'), '5m');
  assert.equal(oiPeriod('15m'), '15m');
  assert.equal(oiPeriod('4h'), '4h');
});

test('a ticker without volume yields null, not zero', async () => {
  const binance = fakeBinance({
    async tickers24h() { return [{ symbol: 'SOLUSDT', priceChangePercent: '1' }]; },
  });
  const ctxSource = createMarketContext({ binance, now: () => 5000 });
  const ctx = await ctxSource.get('SOLUSDT', '5m');
  assert.equal(ctx.quoteVolume, null);
});
