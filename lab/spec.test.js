'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const I = require('./ind');
const { compileSpec, validateSpec, warmupOf } = require('./spec');
const { simulate, lookaheadCheck } = require('./engine');

const M15 = 900e3, T0 = Date.UTC(2024, 0, 1);
function series(n, step = M15, seed = 11) {
  let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const d = { t: new Float64Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n), v: new Float64Array(n) };
  let p = 100;
  for (let i = 0; i < n; i++) { const o = p; p *= 1 + Math.sin(i / 40) * 0.004 + (rnd() - 0.5) * 0.01; d.t[i] = T0 + i * step; d.o[i] = o; d.c[i] = p; d.h[i] = Math.max(o, p) * 1.002; d.l[i] = Math.min(o, p) * 0.998; d.v[i] = 100 + rnd() * 50; }
  return d;
}
const rule = (left, cmp, right) => ({ left, cmp, right });

test('indicators: sanity values', () => {
  const up = Float64Array.from({ length: 40 }, (_, i) => 100 + i);
  assert.equal(I.rsi(up, 14)[39], 100);
  const s = I.sma(Float64Array.from([1, 2, 3, 4, 5]), 3); assert.deepEqual([...s].map(x => isNaN(x) ? null : x), [null, null, 2, 3, 4]);
  const e = I.ema(Float64Array.from([1, 2, 3, 4, 5, 6]), 3); assert.equal(e[2], 2); assert.equal(e[3], 3); // seed = SMA(1,2,3)=2, alpha .5 -> 3
  const b = I.bbands(Float64Array.from([1, 2, 3, 4, 5]), 5, 2); assert.equal(b.middle[4], 3); assert.ok(Math.abs(b.upper[4] - (3 + 2 * Math.sqrt(2))) < 1e-12);
});

test('volume lab indicators: delta, CVD, rvol, absorption, profile and anchored VWAP', () => {
  const n = 60;
  const d = series(n);
  d.v = Float64Array.from({ length: n }, (_, i) => 10 + (i % 5));
  d.takerBuy = new Float64Array(n);     // flips from mostly selling to buying at bar 30
  for (let i = 0; i < n; i++) d.takerBuy[i] = i < 30 ? 2 : 8;
  d.quoteVol = Float64Array.from(d.v, v => v * 100);
  const delta = I.deltaSeries(d);
  assert.equal(delta[0], 2 * 2 - 10); assert.equal(delta[35], 2 * 8 - (10 + 35 % 5));
  const cvd = I.cvdSeries(d);
  assert.equal(cvd[1], delta[0] + delta[1]);
  assert.ok(cvd[30] > cvd[29], 'CVD rises on net buying');
  // same time-of-day slot: 24 bars apart on 15m bars = 6h; feed identical volume at two sessions
  const t = Float64Array.from({ length: 4 * 96 }, (_, i) => T0 + i * M15);
  const v = Float64Array.from(t, () => 10);
  for (let i = 3 * 96; i < 4 * 96; i++) v[i] = 20;       // day 4 doubles vs the prior 3 sessions
  const rv = I.rvolSeries(t, v, 20);
  assert.ok(Math.abs(rv[3 * 96 + 10] - 2) < 1e-12);
  assert.ok(Number.isNaN(rv[10]), 'no baseline on the first session');
  // absorption: big volume + one-sided flow + inside-ish range
  const ab = { t: Float64Array.from({ length: 30 }, (_, i) => T0 + i * M15), o: new Float64Array(30).fill(100), h: new Float64Array(30).fill(101), l: new Float64Array(30).fill(99), c: new Float64Array(30).fill(100), v: new Float64Array(30).fill(10) };
  ab.h[29] = 100.2; ab.l[29] = 99.9; ab.v[29] = 30; ab.takerBuy = new Float64Array(30); ab.takerBuy[29] = 27; ab.quoteVol = Float64Array.from(ab.v, x => x * 100);
  assert.equal(I.absorptionSeries(ab, 20)[29], 1);
  // volume profile: POC sits inside [val, vah], value area around the POC
  const vp = I.volumeProfile(ab, 20, 24);
  assert.ok(vp.poc[29] >= vp.val[29] && vp.poc[29] <= vp.vah[29]);
  assert.ok(vp.val[29] <= 100 && vp.vah[29] >= 100);
  // anchored VWAP: resets on a 2x volume spike; plain average of typical price when volume is steady
  const av = { t: Float64Array.from({ length: 30 }, (_, i) => T0 + i * M15), h: new Float64Array(30).fill(102), l: new Float64Array(30).fill(98), c: new Float64Array(30).fill(100), v: new Float64Array(30).fill(10) };
  const anchor = I.anchoredVwap(av.t, av.h, av.l, av.c, av.v, 20);
  assert.ok(Math.abs(anchor[25] - 100) < 1e-12);
  av.v[29] = 1000; av.c[29] = 200; av.h[29] = 200; av.l[29] = 200;   // spike resets the anchor at bar 29
  const a2 = I.anchoredVwap(av.t, av.h, av.l, av.c, av.v, 20);
  assert.ok(Math.abs(a2[29] - 200) < 1e-9, 'reset on high-volume bar');
});

test('volume lab spec indicators compile, validate, and reject nothing that is valid', () => {
  const spec = { timeframe: '15m', entryLong: { op: 'and', rules: [
    rule({ ind: 'delta' }, '>', { value: 0 }),
    rule({ ind: 'cvd' }, '>', { ind: 'ema', period: 10, tf: '4h' }),
  ] }, exitLong: { op: 'or', rules: [rule({ ind: 'volume_profile', period: 20, field: 'poc' }, 'crosses_below', { ind: 'price', field: 'close' })] } };
  assert.deepEqual(validateSpec(spec), []);
  assert.ok(warmupOf(spec) > 0);
  const d = series(45 * 96);
  d.takerBuy = Float64Array.from(d.v, x => x * 0.7); d.quoteVol = Float64Array.from(d.v, x => x * 100);
  const c = compileSpec(spec);
  const s = c.generate(d);
  assert.equal(typeof s.enterLong[0], 'number');
  // no flow → delta/CVD are NaN so the delta rule never fires
  const dNoFlow = series(200);
  const sNoFlow = compileSpec({ timeframe: '15m', entryLong: { op: 'and', rules: [rule({ ind: 'delta' }, '>', { value: -1e9 })] } }).generate(dNoFlow);
  assert.ok([...sNoFlow.enterLong].every(x => !x));
});

test('validation produces human-readable errors', () => {
  assert.ok(validateSpec({ timeframe: '7m', entryLong: null }).length >= 2);
  const bad = validateSpec({ timeframe: '15m', entryLong: { op: 'and', rules: [rule({ ind: 'ema', period: 50, tf: '5m' }, '>', { value: 1 })] } });
  assert.ok(bad.some(e => /whole multiple|base timeframe/.test(e)), bad.join('|'));
  assert.ok(validateSpec({ timeframe: '1h', entryLong: { op: 'and', rules: [rule({ ind: 'rsi', period: 0 }, '<', { value: 30 })] } }).some(e => /period/.test(e)));
  assert.ok(validateSpec({ timeframe: '1h', entryLong: { op: 'and', rules: [rule({ ind: 'rsi' }, '<', { value: 30 })] }, risk: { rr: 2 } }).some(e => /stop-loss/i.test(e)));
  assert.deepEqual(validateSpec({ timeframe: '1h', entryLong: { op: 'and', rules: [rule({ ind: 'rsi' }, '<', { value: 30 })] } }), []);
});

test('crossing operators fire exactly on the crossing bar', () => {
  const d = series(10); [10, 10, 10, 12, 12, 9, 9, 9, 9, 9].forEach((x, i) => { d.c[i] = x; d.o[i] = x; d.h[i] = x; d.l[i] = x; });
  const c = compileSpec({ timeframe: '15m', entryLong: { op: 'and', rules: [rule({ ind: 'price', field: 'close' }, 'crosses_above', { value: 11 })] }, exitLong: { op: 'and', rules: [rule({ ind: 'price' }, 'crosses_below', { value: 10 })] } });
  const s = c.generate(d);
  assert.deepEqual([...s.enterLong].map((x, i) => x ? i : -1).filter(i => i >= 0), [3]);
  assert.deepEqual([...s.exitLong].map((x, i) => x ? i : -1).filter(i => i >= 0), [5]);
});

test('higher-timeframe operand = last CLOSED higher candle (no lookahead)', () => {
  const d = series(16 * 4 * 3);                                             // 12 hours of 15m data = three 4h candles
  const c = compileSpec({ timeframe: '15m', entryLong: { op: 'and', rules: [rule({ ind: 'price', field: 'close', tf: '4h' }, '>', { value: 0 })] } });
  const s = c.generate(d);
  const firstFire = [...s.enterLong].findIndex(x => x);
  assert.equal(firstFire, 15, 'first 4h candle (16 x 15m bars) is only usable once its last bar has closed');
  // during the SECOND 4h candle the 4h close seen must be the close of base bar 15 (end of candle one)
  const above = compileSpec({ timeframe: '15m', entryLong: { op: 'and', rules: [rule({ ind: 'price', field: 'close', tf: '4h' }, '>', { value: d.c[15] - 1e-9 })] } }).generate(d);
  const below = compileSpec({ timeframe: '15m', entryLong: { op: 'and', rules: [rule({ ind: 'price', field: 'close', tf: '4h' }, '<', { value: d.c[15] + 1e-9 })] } }).generate(d);
  assert.equal(above.enterLong[20], 1); assert.equal(below.enterLong[20], 1);
  assert.equal(above.enterLong[14], 0, 'bar 14 is still inside candle one: nothing visible yet');
  const lc = lookaheadCheck(c.generate, d, { cuts: [0.37, 0.52, 0.81] }); assert.ok(lc.ok, JSON.stringify(lc.problems));
});

test('compiled multi-timeframe strategy is causal on long data (4h trend filter + 15m RSI entry)', () => {
  const d = series(45 * 96);
  const spec = { timeframe: '15m',
    entryLong: { op: 'and', rules: [rule({ ind: 'ema', period: 12, tf: '4h' }, '>', { ind: 'ema', period: 30, tf: '4h' }), rule({ ind: 'rsi', period: 14 }, '<', { value: 35 })] },
    exitLong: { op: 'or', rules: [rule({ ind: 'rsi', period: 14 }, '>', { value: 60 })] },
    risk: { stoploss: 0.02, rr: 2 } };
  const c = compileSpec(spec);
  assert.equal(c.strategy.takeProfit, 0.04); assert.equal(c.strategy.stoploss, -0.02);
  assert.ok(c.strategy.startup_candle_count >= 30 * 3 * 16, 'warm-up accounts for the 4h EMA');
  const lc = lookaheadCheck(c.generate, d); assert.ok(lc.ok, JSON.stringify(lc.problems));
  const sig = c.generate(d);
  const r = simulate({ pairs: [{ pair: 'X', data: d, signals: sig }], strategy: c.strategy, run: { capital: 10000, stake: { type: 'pct', value: 20 }, feePct: 0.05, slippagePct: 0.02 }, tfMs: M15 });
  assert.ok(r.trades.length > 0, 'strategy traded');
  const warm = c.strategy.startup_candle_count; assert.ok(r.trades.every(t => t.entryT >= d.t[warm]), 'no trade before indicators are warm');
});
