'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { createStore, oiPeriodFor } = require('./data');
const bridge = require('./pybridge');
const { simulate } = require('./engine');
const EX = path.join(__dirname, 'examples');
const H = 3600e3, T0 = Date.UTC(2023, 0, 1), N = 24 * 150;
const target = { exchange: 'binance', market: 'perp', symbol: 'BTCUSDT' };

function rows(n, step, seed = 9) {
  let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const out = []; let p = 100;
  for (let i = 0; i < n; i++) { const o = p; p *= 1 + (rnd() - 0.5) * 0.02; out.push([T0 + i * step, o, Math.max(o, p) * 1.004, Math.min(o, p) * 0.996, p, 10]); }
  return out;
}
const mockFetch = async url => {
  if (url.includes('fundingRate')) {
    const m = /startTime=(\d+)/.exec(url), start = +m[1], list = [];
    for (let t = Math.ceil(start / (8 * H)) * 8 * H; t < T0 + N * H && list.length < 1000; t += 8 * H) list.push({ fundingTime: t, fundingRate: String(0.0001 + 0.0004 * Math.sin(t / 3e8)) });
    return list;
  }
  if (url.includes('open-interest')) {
    const first = !url.includes('cursor=');
    const list = []; for (let k = 0; k < 150; k++) list.push({ timestamp: String(T0 + (first ? k : k + 150) * 4 * H), openInterest: String(1000 + 200 * Math.sin((first ? k : k + 150) / 7)) });
    return { result: { list, nextPageCursor: first ? 'c2' : '' } };
  }
  throw new Error('unexpected url ' + url);
};
function setup() {
  const store = createStore({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'lab-x-')), pauseMs: 0, fetchJson: mockFetch });
  store.importRows({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h', rows: rows(N, H) });
  store.importRows({ exchange: 'bybit', market: 'perp', symbol: 'BTCUSDT', tf: '4h', rows: rows(N / 4, 4 * H) });
  return store;
}

test('oiPeriodFor picks the closest supported period not slower than the timeframe', () => {
  assert.equal(oiPeriodFor('1m'), '5m'); assert.equal(oiPeriodFor('1h'), '1h'); assert.equal(oiPeriodFor('2h'), '1h'); assert.equal(oiPeriodFor('4h'), '4h'); assert.equal(oiPeriodFor('1d'), '1d');
});

test('funding download also fills history BEFORE what is already stored', async () => {
  const store = setup();
  await store.downloadFunding({ exchange: 'binance', symbol: 'BTCUSDT', startMs: T0 + 40 * H * 24 * 0 + 100 * H, endMs: T0 + N * H });
  const a = store.loadFunding({ exchange: 'binance', symbol: 'BTCUSDT' });
  await store.downloadFunding({ exchange: 'binance', symbol: 'BTCUSDT', startMs: T0, endMs: T0 + N * H });
  const b = store.loadFunding({ exchange: 'binance', symbol: 'BTCUSDT' });
  assert.ok(b[0].t < a[0].t, 'earlier history was fetched'); assert.ok(b.length > a.length);
});

test('bybit open interest pages with the cursor and is stored', async () => {
  const store = setup();
  const r = await store.downloadOI({ exchange: 'bybit', symbol: 'BTCUSDT', period: '4h', startMs: T0, endMs: T0 + N * H });
  assert.equal(r.total, 300); assert.equal(store.listOI().length, 1);
});

test('python sees funding_rate and open_interest; OI is visible only a full period later; warns on thin coverage', async () => {
  const store = setup();
  await store.downloadFunding({ exchange: 'binance', symbol: 'BTCUSDT', startMs: T0, endMs: T0 + N * H });
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lab-xs-')), 'probe.py');
  fs.writeFileSync(tmp, 'import numpy as np\nfrom freqtrade.strategy import IStrategy\nclass Probe(IStrategy):\n  timeframe="1h"\n  def populate_indicators(self, df, metadata):\n    df["x"] = df["funding_rate"]; return df\n  def populate_entry_trend(self, df, metadata):\n    df.loc[df["funding_rate"].notna() & (df["funding_rate"] > 0.0003), "enter_long"] = 1; return df\n  def populate_exit_trend(self, df, metadata):\n    df["exit_long"] = df["open_interest"].notna(); return df\n');
  const res = await bridge.generateSignals({ store, file: tmp, className: 'Probe', targets: [target], tf: '1h' });
  const sig = res.pairs['BTC/USDT:USDT'].signals;
  assert.ok(sig.enterLong.some(v => v === 1), 'funding_rate column reached the strategy');
  assert.ok(!sig.exitLong.some(v => v === 1), 'no OI downloaded for this pair -> column is all NaN');
  const warn = res.warnings.join(' ');
  assert.match(warn, /open_interest/);
});

test('S5 funding fade and S7 OI divergence run end to end through the simulator', async () => {
  const store = setup();
  await store.downloadFunding({ exchange: 'binance', symbol: 'BTCUSDT', startMs: T0, endMs: T0 + N * H });
  const s5 = await bridge.generateSignals({ store, file: path.join(EX, 's5_funding_fade.py'), className: 'FundingFade', targets: [target], tf: '1h' });
  assert.equal(s5.config.timeframe, '1h'); assert.ok(s5.pairs['BTC/USDT:USDT'].n === N);
  const t7 = { exchange: 'bybit', market: 'perp', symbol: 'BTCUSDT' };
  await store.downloadOI({ exchange: 'bybit', symbol: 'BTCUSDT', period: '4h', startMs: T0, endMs: T0 + N * H });
  const s7 = await bridge.generateSignals({ store, file: path.join(EX, 's7_oi_divergence.py'), className: 'OiDivergence', targets: [t7], tf: '4h' });
  const sig = s7.pairs['BTC/USDT:USDT'].signals;
  assert.ok([...sig.enterLong, ...sig.enterShort].some(v => v === 1), 'S7 produced entries');
  const d = store.load({ ...t7, tf: '4h' });
  const sim = simulate({ pairs: [{ pair: 'BTC/USDT:USDT', data: d, signals: sig }], strategy: s7.config, run: { capital: 10000, stake: { type: 'pct', value: 10 }, feePct: 0.05, funding: false }, tfMs: 4 * H });
  assert.ok(sim.trades.length > 0);
  assert.ok(sim.trades.some(t => t.reason === 'roi'), 'time exit via ROI table works');
});
