'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { createStore } = require('./data');
const { createLibrary } = require('./library');
const { createRunner } = require('./runner');
const D = 86400e3, H = 3600e3, T0 = Date.UTC(2020, 0, 6);          // a Monday, 5 years of data
const wait = async (runner, id) => { for (let i = 0; i < 900; i++) { const r = runner.getRun(id); if (r.status !== 'running') return r; await new Promise(r => setTimeout(r, 100)); } throw new Error('run did not finish'); };
function daily(n, drift, seed) { let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647; const out = []; let p = 100; for (let i = 0; i < n; i++) { const o = p; p *= 1 + drift + (rnd() - 0.5) * 0.02; out.push([T0 + i * D, o, Math.max(o, p) * 1.004, Math.min(o, p) * 0.996, p, 10]); } return out; }
function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-pf-'));
  const store = createStore({ dataDir, pauseMs: 0 }), library = createLibrary({ dataDir }), runner = createRunner({ store, library, dataDir });
  return { dataDir, store, library, runner };
}

test('ranking strategy runs through the runner with pass mark, walk-forward and a one-time Stage B', async () => {
  const { store, library, runner } = setup();
  const drifts = [0.004, 0.002, 0.001, -0.001, -0.002, -0.004];
  drifts.forEach((d, i) => store.importRows({ exchange: 'binance', market: 'perp', symbol: `C${i}USDT`, tf: '1d', rows: daily(5 * 365, d, 10 + i) }));
  const e = library.addPortfolio({ strategy: 'ranking', name: 'Weekly momentum', timeframe: '1d', params: { topN: 2, bottomN: 2, lookbackDays: 30, rebalanceDays: 7, legPct: 10 } });
  assert.equal(e.kind, 'portfolio');
  const targets = drifts.map((_, i) => ({ exchange: 'binance', market: 'perp', symbol: `C${i}USDT` }));
  const req = { strategyIds: [e.id], targets, run: { capital: 10000, feePct: 0.05, slippagePct: 0.02, funding: false }, walkForward: { trainMonths: 12, testMonths: 6 }, stageB: true, passMark: { minTrades: 20, minT: 0.5 } };
  const r1 = await wait(runner, runner.start(req)); const x = r1.results[0];
  assert.ok(!x.error, x.error);
  assert.ok(x.metrics.summary.trades > 0 && x.metrics.summary.totalReturnPct > 0, 'persistent momentum is profitable');
  assert.equal(x.validation.passMark.kind, 'stageA'); assert.equal(x.validation.passMark.rule.minTrades, 20);
  assert.ok(x.validation.walkForward.windows.length >= 4);
  assert.ok(x.window.stageBFrom && x.window.toMs === x.window.stageBFrom, 'Stage A stops where the final year begins');
  assert.equal(x.validation.passMark.pass, true, JSON.stringify(x.validation.passMark.checks));
  assert.equal(x.validation.stageB.status, 'spent'); assert.ok(x.validation.stageB.trades > 0);
  const r2 = await wait(runner, runner.start(req)); const y = r2.results[0];
  assert.equal(y.validation.stageB.status, 'already_spent', 'Stage B can be spent only once per strategy version');
  assert.equal(y.validation.stageB.returnPct, x.validation.stageB.returnPct);
});

test('Stage B stays closed when Stage A fails', async () => {
  const { store, library, runner } = setup();
  [0.001, 0, 0, 0, 0, -0.001].forEach((d, i) => store.importRows({ exchange: 'binance', market: 'perp', symbol: `C${i}USDT`, tf: '1d', rows: daily(5 * 365, d, 30 + i) }));
  const e = library.addPortfolio({ strategy: 'ranking', params: { topN: 2, bottomN: 2 } });
  const r = await wait(runner, runner.start({ strategyIds: [e.id], targets: [0, 1, 2, 3, 4, 5].map(i => ({ exchange: 'binance', market: 'perp', symbol: `C${i}USDT` })), run: { capital: 10000, funding: false }, stageB: true }));
  assert.equal(r.results[0].validation.stageB.status, 'not_run');
});

test('carry strategy needs spot data and says so; with spot + funding it runs', async () => {
  const { store, library, runner } = setup();
  const n = 24 * 200, rows = seed => { const out = []; let p = 100; for (let i = 0; i < n; i++) { const o = p; p *= 1 + Math.sin(i / 300) * 0.0004; out.push([T0 + i * H, o, Math.max(o, p), Math.min(o, p), p, 1]); } return out; };
  store.importRows({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h', rows: rows(1) });
  const e = library.addPortfolio({ strategy: 'carry', name: 'BTC carry', timeframe: '1h' });
  const tgt = [{ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT' }];
  const a = await wait(runner, runner.start({ strategyIds: [e.id], targets: tgt, run: { capital: 10000 } }));
  assert.match(a.results[0].error, /SPOT/);
  store.importRows({ exchange: 'binance', market: 'spot', symbol: 'BTCUSDT', tf: '1h', rows: rows(1) });
  const fdir = path.join(store.dataDir, 'funding'); fs.mkdirSync(fdir, { recursive: true });
  const f = []; for (let t = T0; t < T0 + n * H; t += 8 * H) f.push({ t, rate: 0.0003 });
  fs.writeFileSync(path.join(fdir, 'binance__BTCUSDT.json'), JSON.stringify(f));
  const b = await wait(runner, runner.start({ strategyIds: [e.id], targets: tgt, run: { capital: 10000, feePct: 0.05, slippagePct: 0 } }));
  const x = b.results[0]; assert.ok(!x.error, x.error);
  assert.equal(x.validation.passMark.kind, 'carry'); assert.ok(x.metrics.summary.trades >= 1);
  assert.ok(x.metrics.summary.totalReturnPct > 0, 'funding income beats fees on identical spot/perp prices');
});
