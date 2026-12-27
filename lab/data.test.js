'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { createStore, normalizeSymbol } = require('./data');

const H = 3600e3;
const T0 = Date.UTC(2024, 0, 1);
function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'lab-data-')); }
// mock exchange: candle i has open time T0+i*H, close = 100+i
const candle = i => [T0 + i * H, 100 + i, 101 + i, 99 + i, 100 + i + 0.5, 10];

function mockFetch(calls) {
  return async (url, opts) => {
    calls.push(url);
    const u = new URL(url);
    if (u.host === 'fapi.binance.com' && u.pathname === '/fapi/v1/klines') {
      const s = +u.searchParams.get('startTime'), e = +u.searchParams.get('endTime'), lim = +u.searchParams.get('limit');
      const rows = []; for (let i = 0; i < 100000 && rows.length < lim; i++) { const c = candle(i); if (c[0] >= s && c[0] <= e) rows.push(c.map(String)); if (c[0] > e) break; }
      // Full 12-column Binance kline: quote vol, trades, taker-buy base, taker-buy quote, ignore.
      return rows.map(r => [r[0], r[1], r[2], r[3], r[4], r[5], r[5], String(+r[5] * +r[4]), '20', '6', String(6 * +r[4]), '0']);
    }
    if (u.host === 'api.bybit.com' && u.pathname === '/v5/market/kline') {
      const s = +u.searchParams.get('start'), e = +u.searchParams.get('end');
      const rows = []; for (let i = 0; i < 5000; i++) { const c = candle(i); if (c[0] >= s && c[0] <= e) rows.push(c.map(String)); }
      rows.sort((a, b) => b[0] - a[0]);
      return { retCode: 0, result: { list: rows.slice(0, 1000) } };
    }
    if (u.host === 'api.hyperliquid.xyz') {
      const r = JSON.parse(opts.body).req; const rows = [];
      for (let i = 0; i < 12000 && rows.length < 5000; i++) { const c = candle(i); if (c[0] >= r.startTime && c[0] <= r.endTime) rows.push({ t: c[0], o: c[1], h: c[2], l: c[3], c: c[4], v: c[5] }); }
      return rows;
    }
    if (u.pathname === '/fapi/v1/fundingRate') return [{ fundingTime: T0, fundingRate: '0.0001' }, { fundingTime: T0 + 8 * H, fundingRate: '-0.0002' }];
    throw new Error('unmocked ' + url);
  };
}

test('normalizeSymbol and path-traversal rejection', () => {
  assert.equal(normalizeSymbol('binance', 'btc/usdt'), 'BTCUSDT');
  assert.equal(normalizeSymbol('binance', 'eth'), 'ETHUSDT');
  assert.equal(normalizeSymbol('hyperliquid', 'BTC-PERP'), 'BTC');
  assert.equal(normalizeSymbol('hyperliquid', 'kPEPE'), 'kPEPE');
  assert.throws(() => normalizeSymbol('binance', 'BTC.USDT'));
  assert.throws(() => normalizeSymbol('binance', '../../etc/passwd'));
  assert.throws(() => normalizeSymbol('binance', 'A'.repeat(40)));
});

test('binance download pages past the 1500 limit, drops the forming candle, and stores ascending data', async () => {
  const calls = []; const dir = tmp();
  const now = T0 + 3200 * H + 1800e3;                       // mid-candle 3200
  const store = createStore({ dataDir: dir, fetchJson: mockFetch(calls), pauseMs: 0, now: () => now });
  const r = await store.download({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h', startMs: T0, endMs: null });
  assert.equal(r.candles, 3200, 'candles 0..3199 closed; 3200 is still forming');
  assert.ok(calls.filter(u => u.includes('/klines')).length >= 3, 'paged');
  const d = store.load({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h' });
  assert.equal(d.n, 3200); assert.equal(d.t[0], T0); assert.equal(d.t[d.n - 1], T0 + 3199 * H);
  for (let i = 1; i < d.n; i++) assert.ok(d.t[i] > d.t[i - 1]);
  assert.equal(r.gaps, 0);
  assert.ok(store.loadFunding({ exchange: 'binance', symbol: 'BTCUSDT' }).length >= 2);
});

test('second download is incremental (fetches only the new tail) and head backfill works', async () => {
  const calls = []; const dir = tmp(); let now = T0 + 500 * H;
  const store = createStore({ dataDir: dir, fetchJson: mockFetch(calls), pauseMs: 0, now: () => now });
  await store.download({ exchange: 'binance', market: 'perp', symbol: 'BTC', tf: '1h', startMs: T0 + 100 * H });
  calls.length = 0; now = T0 + 520 * H;
  const r2 = await store.download({ exchange: 'binance', market: 'perp', symbol: 'BTC', tf: '1h', startMs: T0 + 100 * H });
  assert.equal(r2.newCandles, 20);
  const startTimes = calls.filter(u => u.includes('/klines')).map(u => +new URL(u).searchParams.get('startTime'));
  assert.ok(startTimes.every(s => s >= T0 + 499 * H), 'did not re-download history');
  const r3 = await store.download({ exchange: 'binance', market: 'perp', symbol: 'BTC', tf: '1h', startMs: T0 + 50 * H });
  assert.equal(r3.newCandles, 50);
  assert.equal(r3.candles, 470); assert.equal(r3.gaps, 0);
});

test('bybit pages backwards and returns ascending; hyperliquid pages forward past 5000', async () => {
  const dir = tmp(); const now = T0 + 6000 * H + 1;
  const store = createStore({ dataDir: dir, fetchJson: mockFetch([]), pauseMs: 0, now: () => now });
  const b = await store.download({ exchange: 'bybit', market: 'perp', symbol: 'ETHUSDT', tf: '1h', startMs: T0 });
  assert.equal(b.candles, 5000);
  const bd = store.load({ exchange: 'bybit', market: 'perp', symbol: 'ETHUSDT', tf: '1h' });
  assert.ok(bd.n >= 4999); for (let i = 1; i < bd.n; i++) assert.ok(bd.t[i] > bd.t[i - 1]);
  const h = await store.download({ exchange: 'hyperliquid', market: 'perp', symbol: 'SOL', tf: '1h', startMs: T0 });
  assert.ok(h.candles >= 5000, 'hyperliquid paged beyond one 5000 page: ' + h.candles);
});

test('forex: pair normalization, weekend-aware gaps, and injected candle source', async () => {
  const D = 86400e3;
  assert.equal(normalizeSymbol('forex', 'EUR/USD'), 'EURUSD');
  assert.equal(normalizeSymbol('forex', 'eurusd'), 'EURUSD');
  assert.equal(normalizeSymbol('forex', 'GBP-JPY'), 'GBPJPY');
  assert.throws(() => normalizeSymbol('forex', 'BTC/USDT'), /Forex pair must look like/);
  assert.throws(() => normalizeSymbol('forex', 'EUR/EUR'), /must differ/);
  assert.throws(() => normalizeSymbol('forex', 'XYZ/USD'), /Unknown currency/);

  // Weekdays Mon 2024-01-01 .. Fri 2024-01-12 (10 trading days)
  const weekdays = [1, 2, 3, 4, 5, 8, 9, 10, 11, 12].map(d => Date.UTC(2024, 0, d));
  const fxFetch = async ({ base, quote, tf, startMs, endMs }) => {
    assert.equal(base, 'EUR'); assert.equal(quote, 'USD'); assert.equal(tf, '1d');
    return weekdays.filter(t => t >= startMs && t <= endMs).map((t, i) => ({ t, o: 1.1 + i * 0.001, h: 1.2 + i * 0.001, l: 1.0 + i * 0.001, c: 1.15 + i * 0.001, v: 0 }));
  };
  const now = Date.UTC(2024, 0, 15, 12);
  const dir = tmp();
  const store = createStore({ dataDir: dir, pauseMs: 0, now: () => now, forexFetch: fxFetch });
  const r = await store.download({ exchange: 'forex', market: 'spot', symbol: 'EUR/USD', tf: '1d', startMs: Date.UTC(2024, 0, 1) });
  assert.equal(r.symbol, 'EURUSD');
  assert.equal(r.newCandles, 10);
  assert.equal(r.candles, 10);
  assert.equal(r.gaps, 0, 'weekend closures are not gaps for forex');
  assert.equal(r.missingCandles, 0);
  assert.equal(r.fundingRows, 0);
  const d = store.load({ exchange: 'forex', market: 'spot', symbol: 'eurusd', tf: '1d' });
  assert.equal(d.n, 10);
  assert.equal(d.c[0], 1.15);

  // A missing weekday is still reported as a gap
  const dir2 = tmp();
  const partial = async (q) => (await fxFetch(q)).filter(x => x.t !== Date.UTC(2024, 0, 3));
  const store2 = createStore({ dataDir: dir2, pauseMs: 0, now: () => now, forexFetch: partial });
  const r2 = await store2.download({ exchange: 'forex', market: 'spot', symbol: 'EUR/USD', tf: '1d', startMs: Date.UTC(2024, 0, 1) });
  assert.equal(r2.gaps, 1); assert.equal(r2.missingCandles, 1);

  // Intraday forming candle lookup uses the same forex source
  const h = 3600e3, h0 = Date.UTC(2024, 0, 2, 10);
  const store3 = createStore({ dataDir: tmp(), pauseMs: 0, now: () => h0 + 20 * 60e3, forexFetch: async ({ startMs }) => startMs === h0 ? [{ t: h0, o: 1.11, h: 1.12, l: 1.1, c: 1.115, v: 3 }] : [] });
  const fo = await store3.formingOpen({ exchange: 'forex', market: 'spot', symbol: 'EUR/USD', tf: '1h' });
  assert.equal(fo.open, 1.11); assert.equal(fo.last, 1.115);

  await assert.rejects(store3.download({ exchange: 'forex', market: 'perp', symbol: 'EUR/USD', tf: '1d', startMs: now - D }), /no "perp" market/);
  const noSource = createStore({ dataDir: tmp(), pauseMs: 0, now: () => now });
  await assert.rejects(noSource.download({ exchange: 'forex', market: 'spot', symbol: 'EUR/USD', tf: '1d', startMs: Date.UTC(2024, 0, 1) }), /not configured/);
});

test('gap detection, unsupported combos and missing data errors are explicit', async () => {
  const dir = tmp(); const store = createStore({ dataDir: dir, fetchJson: mockFetch([]), pauseMs: 0 });
  const rows = [0, 1, 2, 5, 6].map(candle);
  const cov = store.importRows({ exchange: 'binance', market: 'perp', symbol: 'XYZUSDT', tf: '1h', rows });
  assert.equal(cov.gaps, 1); assert.equal(cov.missingCandles, 2);
  await assert.rejects(store.download({ exchange: 'bybit', market: 'perp', symbol: 'BTC', tf: '8h' }), /does not offer 8h/);
  await assert.rejects(store.download({ exchange: 'hyperliquid', market: 'spot', symbol: 'BTC', tf: '1h' }), /no "spot" market/);
  assert.throws(() => store.load({ exchange: 'binance', market: 'perp', symbol: 'NOPEUSDT', tf: '1h' }), /Download it/i);
  const w = store.load({ exchange: 'binance', market: 'perp', symbol: 'XYZUSDT', tf: '1h', fromMs: T0 + 2 * H, toMs: T0 + 5 * H });
  assert.deepEqual([...w.t].map(t => (t - T0) / H), [2, 5]);
  assert.equal(store.list().length, 1);
});

test('taker-buy flow sidecar: stored on Binance download, exposed by load/list, removed and backfilled', async () => {
  const calls = []; const dir = tmp(); const now = T0 + 50 * H;
  const store = createStore({ dataDir: dir, fetchJson: mockFetch(calls), pauseMs: 0, now: () => now });
  const r = await store.download({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h', startMs: T0, endMs: null });
  assert.ok(r.flowCandles >= 40, 'flow rows stored for the closed candles');
  assert.ok(r.newFlowRows >= 40);
  const list = store.list();
  assert.equal(list.length, 1, 'the sidecar is not listed as a separate dataset');
  assert.equal(list[0].volumeKind, 'real');
  assert.ok(list[0].flowPct > 0);
  assert.ok(store.flowPathFor({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h' }), 'flow path exposed for the Python runner');
  const d = store.load({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h' });
  assert.equal(d.hasFlow, true);
  assert.equal(d.takerBuy.length, d.n);
  assert.equal(d.takerBuy[0], 6); assert.ok(Math.abs(d.quoteVol[0] - 10 * 100.5) < 1e-9);
  assert.ok(Math.abs(d.takerBuyQuote[0] - 6 * 100.5) < 1e-9);
  assert.equal(d.n - d.flowMatched, 0, 'every stored closed candle has flow');
  // fresh download now stores flow for new candles too
  const d2 = store.load({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h', fromMs: T0 + 10 * H, toMs: T0 + 12 * H });
  assert.equal(d2.n, 3); assert.ok(d2.takerBuy.every(x => x === 6));

  // A legacy dataset (6-float candles only) reports zero flow, backfill fills it, other exchanges refuse.
  const legacy = tmp();
  const store2 = createStore({ dataDir: legacy, fetchJson: mockFetch(calls), pauseMs: 0, now: () => now });
  const rows = [0, 1, 2, 3, 4].map(candle);
  store2.importRows({ exchange: 'binance', market: 'perp', symbol: 'ETHUSDT', tf: '1h', rows });
  let cov = store2.list()[0];
  assert.equal(cov.flowCandles, 0); assert.equal(cov.flowPct, 0);
  const b = await store2.backfillFlow({ exchange: 'binance', market: 'perp', symbol: 'ETHUSDT', tf: '1h' });
  assert.equal(b.flowCandles, 5); assert.equal(b.flowPct, 100);
  assert.equal(b.fetchedFlow, 5);
  const d3 = store2.load({ exchange: 'binance', market: 'perp', symbol: 'ETHUSDT', tf: '1h' });
  assert.equal(d3.hasFlow, true); assert.equal(d3.flowMatched, 5);
  // backfill again is a no-op
  const b2 = await store2.backfillFlow({ exchange: 'binance', market: 'perp', symbol: 'ETHUSDT', tf: '1h' });
  assert.equal(b2.fetchedFlow, 0); assert.equal(b2.flowCandles, 5);
  // delete removes the sidecar too
  assert.equal(store2.remove({ exchange: 'binance', market: 'perp', symbol: 'ETHUSDT', tf: '1h' }), true);
  assert.equal(store2.list().length, 0);
  assert.equal(store2.flowPathFor({ exchange: 'binance', market: 'perp', symbol: 'ETHUSDT', tf: '1h' }), null);

  // Non-Binance stores no flow and importRows accepts explicit flows.
  const dir3 = tmp();
  const store3 = createStore({ dataDir: dir3, fetchJson: mockFetch([]), pauseMs: 0, now: () => now });
  store3.importRows({ exchange: 'binance', market: 'perp', symbol: 'SOLUSDT', tf: '1h', rows: [candle(0), candle(1)], flows: [[T0, 4, 400, 1000]] });
  const s = store3.load({ exchange: 'binance', market: 'perp', symbol: 'SOLUSDT', tf: '1h' });
  assert.equal(s.flowMatched, 1); assert.equal(s.takerBuy[0], 4); assert.equal(s.takerBuy[1], 0);
  await assert.rejects(store3.backfillFlow({ exchange: 'bybit', market: 'perp', symbol: 'BTCUSDT', tf: '1h' }), /Binance/);
});

test('removeAll deletes candles, flow sidecars, funding and OI history but keeps strategies/results', () => {
  const dir = tmp();
  const store = createStore({ dataDir: dir, fetchJson: mockFetch([]), pauseMs: 0 });
  store.importRows({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h', rows: [candle(0), candle(1), candle(2)], flows: [[T0, 2, 200, 1000]] });
  store.importRows({ exchange: 'binance', market: 'perp', symbol: 'ETHUSDT', tf: '1h', rows: [candle(0), candle(1), candle(2)] });
  fs.mkdirSync(path.join(dir, 'funding'), { recursive: true }); fs.writeFileSync(path.join(dir, 'funding', 'binance__BTCUSDT.json'), '[]');
  fs.mkdirSync(path.join(dir, 'oi'), { recursive: true }); fs.writeFileSync(path.join(dir, 'oi', 'binance__BTCUSDT__1h.json'), '[]');
  fs.mkdirSync(path.join(dir, 'results'), { recursive: true }); fs.writeFileSync(path.join(dir, 'results', 'keep.json'), '{}');
  assert.equal(store.list().length, 2);
  const r = store.removeAll();
  assert.equal(r.removed, 2); assert.equal(r.files, 5); assert.ok(r.bytes > 0);
  assert.equal(store.list().length, 0);
  assert.equal(fs.readdirSync(path.join(dir, 'candles')).length, 0);
  assert.equal(fs.readdirSync(path.join(dir, 'funding')).length, 0);
  assert.equal(fs.readdirSync(path.join(dir, 'oi')).length, 0);
  assert.ok(fs.existsSync(path.join(dir, 'results', 'keep.json')), 'strategies/results untouched');
  const again = store.removeAll();
  assert.equal(again.removed, 0); assert.equal(again.files, 0);
});
