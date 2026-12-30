'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createScanner, detectIndicatorSignals, normalizeTf, mergeCandles, closedOnly } = require('./scanner');
const { createSignalHub } = require('./signalHub');

const NOW = 1_800_000_000_000;
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'scanner-'));

function makeCandles(n = 300, start = 100) {
  const out = [];
  const step = 3_600_000;
  // declining then rebounding series gives a mix of indicators
  for (let i = 0; i < n; i++) {
    const base = start - i * 0.05 + Math.sin(i / 7) * 1.5;
    out.push({
      t: NOW - (n - i) * step,
      openTime: NOW - (n - i) * step,
      closeTime: NOW - (n - i - 1) * step,
      o: base, h: base + 0.8, l: base - 0.8, c: base + Math.sin(i) * 0.2, v: 1000 + i,
    });
  }
  return out;
}

function fakeBinance() {
  const valid = new Set(['BTCUSDT', 'ARBUSDT']);
  const calls = [];
  return {
    calls,
    async validateSymbol(raw) {
      const s = String(raw || '').toUpperCase();
      if (!valid.has(s)) return { ok: false, error: `${s} is not a trading USDT perpetual on Binance futures` };
      return { ok: true, symbol: s, info: { baseAsset: s.slice(0, -4), quoteAsset: 'USDT' } };
    },
    async search(q) { return [...valid].filter(s => s.startsWith(String(q || '').toUpperCase())).map(symbol => ({ symbol, baseAsset: symbol.slice(0, -4), quoteAsset: 'USDT' })); },
    async klines(symbol, tf, limit) { calls.push({ symbol, tf, limit }); return makeCandles(limit); },
    async premiumIndex() { return [{ symbol: 'BTCUSDT', lastFundingRate: '0.001' }]; },
  };
}

test('addCoin validates, loads history, persists across restart, and remove deletes it', async () => {
  const dataDir = dir();
  const hub = createSignalHub({ dataDir: dir(), now: () => NOW, notify: async () => true });
  const b = fakeBinance();
  const scanner = createScanner({ dataDir, hub, binance: b, now: () => NOW });
  const bad = await scanner.addCoin({ symbol: 'NOPEUSDT' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /not a trading/);

  const ok = await scanner.addCoin({ symbol: 'ARBUSDT', timeframes: ['1h', '4h'] });
  assert.equal(ok.ok, true);
  assert.equal(ok.coin.history['1h'], 300);
  assert.equal(b.calls.length, 2, 'loads candle history when coin is added');

  // restart
  const scanner2 = createScanner({ dataDir, hub, binance: b, now: () => NOW });
  const cfg = scanner2.getConfig();
  assert.equal(cfg.coins.length, 1);
  assert.equal(cfg.coins[0].symbol, 'ARBUSDT');
  assert.deepEqual(cfg.coins[0].timeframes, ['1h', '4h']);
  assert.equal(cfg.coins[0].history['1h'], 300, 'candle cache survives restart');

  const dup = await scanner2.addCoin({ symbol: 'ARBUSDT' });
  assert.equal(dup.ok, false);
  assert.match(dup.error, /already in the scanner/);

  const paused = scanner2.setPaused('ARBUSDT', true);
  assert.equal(paused.ok, true);
  assert.equal(paused.coin.paused, true);

  const removed = scanner2.removeCoin('ARBUSDT');
  assert.equal(removed.ok, true);
  assert.equal(createScanner({ dataDir, hub, binance: b, now: () => NOW }).getConfig().coins.length, 0);
});

test('coin cap of 50 is enforced', async () => {
  const dataDir = dir();
  const b = fakeBinance();
  b.validateSymbol = async () => ({ ok: true, symbol: 'XUSDT' });
  const btc = fakeBinance();
  const scanner = createScanner({ dataDir, binance: b, now: () => NOW });
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const coins = Array.from({ length: 50 }, (_, i) => ({ symbol: `C${i}USDT`, timeframes: ['1h'], paused: false, addedAt: NOW }));
  fs.writeFileSync(path.join(dataDir, 'scanner.json'), JSON.stringify({ version: 1, coins, settings: { maxCoins: 50 } }));
  const full = createScanner({ dataDir, binance: btc, now: () => NOW });
  const res = await full.addCoin({ symbol: 'BTCUSDT' });
  assert.equal(res.ok, false);
  assert.match(res.error, /full \(max 50\)/);
});

test('candlesForSearch returns TA and patterns from server candles', async () => {
  const scanner = createScanner({ dataDir: dir(), binance: fakeBinance(), now: () => NOW });
  const out = await scanner.candlesForSearch({ symbol: 'BTCUSDT', tf: '1h', limit: 120 });
  assert.equal(out.ok, true);
  assert.equal(out.symbol, 'BTCUSDT');
  assert.ok(out.candles.length > 50);
  assert.ok(out.ta.price > 0);
  assert.ok(Array.isArray(out.signals));
  assert.ok(Array.isArray(out.patterns));
});

test('detectIndicatorSignals fires on RSI crossing below 30 and closes-only filtering works', () => {
  const closes = new Array(40).fill(100);
  closes[closes.length - 1] = 70; // single sharp drop crosses RSI below 30 on the latest closed bar
  const candles = closes.map((c, i) => ({ t: i, o: c, h: c + 0.1, l: c - 0.1, c, v: 10 }));
  const sigs = detectIndicatorSignals(candles);
  const kinds = sigs.map(s => s.kind);
  assert.ok(kinds.includes('rsi_oversold') || kinds.includes('macd_bear'), `expected momentum signal, got ${kinds.join(',')}`);
  assert.equal(normalizeTf('1H'), '1h');
  assert.equal(normalizeTf('bogus'), null);
  const merged = mergeCandles([{ t: 1, c: 1 }, { t: 2, c: 2 }], [{ t: 2, c: 3 }, { t: 3, c: 4 }]);
  assert.deepEqual(merged.map(c => c.c), [1, 3, 4]);
  const unclosed = [{ t: 1, closeTime: 50, c: 1 }, { t: 2, closeTime: 200, c: 2 }];
  assert.equal(closedOnly(unclosed, 100).length, 1);
});

test('scanOnce publishes scanner events to the hub with full symbol and dedupes by candle id', async () => {
  const dataDir = dir();
  const hub = createSignalHub({ dataDir: dir(), now: () => NOW, notify: async () => true });
  const b = fakeBinance();
  // Force a deterministic indicator event by returning the oversold series for ARB.
  const baseK = b.klines.bind(b);
  b.klines = async (symbol, tf, limit) => {
    if (symbol === 'ARBUSDT' && tf === '1h') {
      const closes = new Array(280).fill(100);
      closes[closes.length - 1] = 70; // crosses RSI below 30 on the latest bar only
      return closes.map((c, i) => ({ t: NOW - (280 - i) * 3_600_000, closeTime: NOW - (279 - i) * 3_600_000, o: c, h: c + 0.2, l: c - 0.2, c, v: 10 }));
    }
    return baseK(symbol, tf, limit);
  };
  const scanner = createScanner({ dataDir, hub, binance: b, now: () => NOW });
  await scanner.addCoin({ symbol: 'ARBUSDT', timeframes: ['1h'] });
  const r = await scanner.scanOnce();
  assert.equal(r.ok, true);
  assert.ok(r.results.length >= 1);
  const recs = hub.list({ limit: 50 });
  assert.ok(recs.length >= 1);
  assert.equal(recs[0].symbol, 'ARBUSDT');
  assert.match(recs[0].id, /^(scanner|pattern):ARBUSDT:1h:/);
  // Scanner/pattern records carry entry/stop/targets derived by entryPlanner so
  // the agents and engine preview can evaluate them like Telegram calls.
  assert.ok(Number(recs[0].entry) > 0);
  assert.ok(Number(recs[0].stop) > 0);
  assert.ok(recs[0].stop !== recs[0].entry);
  assert.ok(Array.isArray(recs[0].targets) && recs[0].targets.length >= 1);
  assert.ok(recs[0].targets.every(t => Number(t) > 0));
  // A second scan over the same closed candle must not duplicate.
  const before = hub.list({ limit: 50 }).length;
  await scanner.scanOnce();
  assert.equal(hub.list({ limit: 50 }).length, before);
});

test('scanOnce evaluates candles missed during an outage and marks them MISSED, not fresh', async () => {
  const dataDir = dir();
  const step = 3_600_000;
  const series = [];
  for (let i = 0; i < 280; i++) {
    const close = i === 278 ? 70 : 100; // RSI oversold event on candle 278, recovers on 279
    series.push({
      t: NOW - (280 - i) * step,
      closeTime: NOW - (279 - i) * step,
      o: 100, h: 101, l: 69, c: close, v: 10,
    });
  }
  // Seed the candle cache and last-scanned state as if the app stopped before
  // candle 278 closed.
  fs.mkdirSync(path.join(dataDir, 'candles'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'candles', 'ARBUSDT_1h.json'), JSON.stringify(series));
  fs.writeFileSync(path.join(dataDir, 'scan-state.json'), JSON.stringify({
    version: 1, lastScanned: { 'ARBUSDT:1h': series[277].t },
  }));
  fs.writeFileSync(path.join(dataDir, 'scanner.json'), JSON.stringify({
    version: 1, coins: [{ symbol: 'ARBUSDT', timeframes: ['1h'], paused: false, addedAt: NOW }],
  }));

  const hub = createSignalHub({ dataDir: dir(), now: () => NOW, notify: async () => { throw new Error('missed must not notify'); } });
  const b = fakeBinance();
  b.klines = async () => series;
  const scanner = createScanner({ dataDir, hub, binance: b, now: () => NOW });
  const r = await scanner.scanOnce();
  assert.equal(r.ok, true);
  const recs = hub.list({ limit: 50 });
  assert.ok(recs.length >= 1, 'missed candle signal is logged to the hub');
  const missed = recs.find(x => x.id.endsWith(`:${series[278].t}`));
  assert.ok(missed, 'signal from the missed candle is present');
  assert.equal(missed.missed, true);
  assert.equal(missed.channels.telegram, false);
  assert.ok(r.results.some(x => x.candleTime === series[278].t && x.missed === true));

  // Restart/scans do not re-emit the same missed candle.
  const before = hub.list({ limit: 50 }).length;
  const scanner2 = createScanner({ dataDir, hub, binance: b, now: () => NOW });
  await scanner2.scanOnce();
  assert.equal(hub.list({ limit: 50 }).length, before);
});
