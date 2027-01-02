'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buySellPct, rollup, cvdSeries, bookImbalance, tradesFlow, computeFlow } = require('./flow');

test('buy/sell % uses taker buy quote volume', () => {
  const p = buySellPct({ quoteVolume: 1000, takerBuyQuote: 620 });
  assert.ok(Math.abs(p.buyPct - 62) < 1e-9);
  assert.ok(Math.abs(p.sellPct - 38) < 1e-9);
  assert.equal(p.delta, 240);
  assert.equal(buySellPct({ quoteVolume: 0 }).buyPct, null);
});

test('1m candles roll up to 5m and preserve taker buy weighting', () => {
  const base = 60_000 * 10;
  const bars = [];
  for (let i = 0; i < 5; i++) {
    bars.push({
      t: base + i * 60_000, o: 100 + i, h: 103 + i, l: 99 + i, c: 102 + i,
      quoteVolume: 100, takerBuyQuote: 60, trades: 2,
    });
  }
  const r = rollup(bars, 300_000);
  assert.equal(r.length, 1);
  assert.equal(r[0].o, 100);
  assert.equal(r[0].c, 106);
  assert.equal(r[0].h, 107);
  assert.equal(r[0].l, 99);
  assert.equal(r[0].quoteVolume, 500);
  assert.equal(r[0].takerBuyQuote, 300);
  assert.equal(r[0].trades, 10);
  assert.ok(Math.abs(r[0].buyPct - 60) < 1e-9);
  assert.equal(r[0].delta, 100);
});

test('CVD is the running sum of taker delta', () => {
  const series = cvdSeries([
    { t: 1, quoteVolume: 100, takerBuyQuote: 70 },
    { t: 2, quoteVolume: 100, takerBuyQuote: 40 },
    { t: 3, quoteVolume: 100, takerBuyQuote: 60 },
  ]);
  assert.deepEqual(series.map(x => x.delta), [40, -20, 20]);
  assert.deepEqual(series.map(x => x.cvd), [40, 20, 40]);
});

test('book imbalance sums bids and asks within basis-point bands', () => {
  const depth = {
    bids: [['100', '10'], ['99.8', '10'], ['98', '100']],
    asks: [['100.1', '5'], ['100.3', '5'], ['102', '100']],
  };
  const b = bookImbalance(depth, 50); // 0.5% band around 100.05: 99.55..100.55
  assert.ok(Math.abs(b.bidUsd - (1000 + 998)) < 1e-6);
  assert.ok(Math.abs(b.askUsd - (500.5 + 501.5)) < 1e-6);
  assert.ok(b.bidPct > 50);
  assert.equal(bookImbalance({ bids: [], asks: [] }).available, false);
});

test('aggTrade flow treats maker-buy trades as aggressive sells', () => {
  const f = tradesFlow([
    { p: '100', q: '2', m: false }, // taker buys
    { p: '101', q: '1', m: true },  // taker sells
  ]);
  assert.equal(f.count, 2);
  assert.equal(f.buyQuote, 200);
  assert.equal(f.sellQuote, 101);
  assert.ok(f.buyPct > 60);
  assert.equal(f.delta, 99);
});

test('computeFlow returns all timeframes, CVD, book and trade flow', () => {
  const now = 60_000 * 100;
  const klines = Array.from({ length: 120 }, (_, i) => ({
    t: now - (119 - i) * 60_000, o: 100, h: 101, l: 99, c: 100 + i * 0.01,
    quoteVolume: 1000, takerBuyQuote: i % 2 ? 600 : 400, trades: 5,
  }));
  const out = computeFlow({ klines, depth: { bids: [['100', '5']], asks: [['100.1', '5']] }, aggTrades: [{ p: '100', q: '1', m: false }] });
  for (const tf of ['5m', '15m', '1h', '4h', '24h']) assert.ok(out.timeframes[tf], tf);
  assert.ok(Number.isFinite(out.cvd));
  assert.ok(out.book.bps05.bidPct > 0);
  assert.equal(out.trades.buyPct, 100);
  assert.equal(out.cvdSeries.length, 120);
});
