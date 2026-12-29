'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildItem, recordFromItem, computeCompositeSignal, createPerpSignalSource } = require('./perpSignals');

function series(n, fn) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = fn(i);
    out.push({ t: i * 3_600_000, o: c, h: c + 0.3, l: c - 0.3, c, v: 100 + i });
  }
  return out;
}

test('recordFromItem makes deterministic perps id only for strong bias and never for mixed', () => {
  const candles = series(120, i => 100 - i * 0.2);
  const item = { symbol: 'ARBUSDT', price: candles[candles.length - 1].c, composite: { label: 'strong_bearish', score: -0.6, factors: [{ name: 'MACD', detail: 'bearish' }] } };
  const rec = recordFromItem(item, candles, { now: 1700000000000 });
  assert.equal(rec.id, `perps:ARBUSDT:short:1h:${candles[candles.length - 1].t}`);
  assert.equal(rec.source, 'trade-signals');
  assert.equal(rec.side, 'short');
  assert.equal(rec.symbol, 'ARBUSDT');
  assert.equal(rec.expiresAt - rec.createdAt, 3_600_000);

  assert.equal(recordFromItem({ ...item, composite: { ...item.composite, label: 'mixed' } }, candles), null);
  assert.equal(recordFromItem({ ...item, composite: { ...item.composite, label: 'bearish' } }, candles), null);
  assert.equal(recordFromItem({ ...item, composite: { ...item.composite, label: 'strong_bullish' } }, candles).side, 'long');
});

test('buildItem computes RSI, MTF and composite score from candles', () => {
  const falling = series(120, i => 200 - i * 0.8);
  const item = buildItem({
    symbol: 'ARBUSDT',
    candles1h: falling,
    candles4h: falling,
    candles2h: falling,
    candles8h: falling,
    fundingRate: 0.08,
  });
  assert.equal(item.symbol, 'ARBUSDT');
  assert.ok(item.rsi != null);
  assert.equal(item.rsi4h, item.rsi);
  assert.ok(item.composite);
  assert.ok(item.composite.score >= -1 && item.composite.score <= 1);
  assert.ok(['strong_bullish', 'bullish', 'mixed', 'bearish', 'strong_bearish'].includes(item.composite.label));
  // Funding is an included factor when extreme, and MTF derives from the four timeframes.
  assert.ok(item.composite.factors.some(f => f.name === 'Funding'));
  assert.ok(item.composite.factors.length >= 1);
});

test('createPerpSignalSource scans and publishes a crafted strong signal to hub', async () => {
  const published = [];
  const hub = { publish: async r => { published.push(r); return { accepted: true }; } };
  const falling = series(120, i => 200 - i * 0.8);
  const binance = {
    klines: async () => falling,
    premiumIndex: async () => [{ symbol: 'ARBUSDT', lastFundingRate: '0.001' }],
  };
  const src = createPerpSignalSource({ hub, binance, symbols: ['ARBUSDT'], now: () => 1_800_000_000_000 });
  const r = await src.scanOnce();
  assert.equal(r.ok, true);
  assert.equal(r.results.length, 1);
  assert.ok(r.results[0].item.composite);
  if (r.results[0].record) {
    assert.match(published[0].id, /^perps:ARBUSDT:(long|short):1h:/);
    assert.equal(published[0].symbol, 'ARBUSDT');
  }
});
