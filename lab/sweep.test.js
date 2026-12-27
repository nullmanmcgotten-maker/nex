'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { analyse, describe, grid, applyEngine, specLeaves } = require('./sweep');
const { createStore } = require('./data'); const { createLibrary } = require('./library'); const { createSweeper } = require('./sweep');
const EX = path.join(__dirname, 'examples');
const H = 3600e3, T0 = Date.UTC(2022, 0, 1);

const mk = (isR, oosR, t = 3) => ({ is: { returnPct: isR, sharpe: isR / 10, t }, oos: { returnPct: oosR, sharpe: oosR / 10, t: 1 } });
const dim = { key: 'eng:stoploss', label: 'x', values: [1, 2, 3, 4, 5, 6, 7] };

test('analyse: a smooth plateau whose ranking carries over to unseen data is "stable"', () => {
  const is = [10, 14, 18, 20, 19, 15, 11], oos = [4, 6, 8, 9, 8, 6, 5];
  const res = is.map((v, i) => ({ params: { 'eng:stoploss': i + 1 }, ...mk(v, oos[i], 5) }));
  const a = analyse(res, [dim], 'return');
  assert.equal(a.best, 3); assert.ok(a.plateau >= 0.9, 'plateau ' + a.plateau); assert.equal(a.verdict, 'stable'); assert.ok(a.spearman > 0.9);
});

test('analyse: a lone spike that does not survive unseen data is flagged', () => {
  const is = [2, 3, 2, 30, 3, 2, 3], oos = [3, -2, 4, -8, 1, -3, 2];
  const res = is.map((v, i) => ({ params: { 'eng:stoploss': i + 1 }, ...mk(v, oos[i], 2.2) }));
  const a = analyse(res, [dim], 'return');
  assert.equal(a.best, 3); assert.ok(a.plateau < 0.2); assert.equal(a.verdict, 'overfit');
  assert.ok(a.notes.some(n => /lone spike/.test(n)));
});

test('analyse: needs a few cells, and the noise hurdle grows with the number of trials', () => {
  assert.equal(analyse([{ params: { 'eng:stoploss': 1 }, ...mk(5, 5) }], [{ key: 'eng:stoploss', values: [1] }], 'return').verdict, 'too_few');
  const big = Array.from({ length: 100 }, (_, i) => ({ params: { 'eng:stoploss': i + 1 }, ...mk(10 - Math.abs(i - 50) * 0.1, 8 - Math.abs(i - 50) * 0.1, 2.5) }));
  const a = analyse(big, [{ key: 'eng:stoploss', values: big.map((_, i) => i + 1) }], 'return'); assert.ok(a.noiseHurdleT > 3); assert.equal(a.verdict, 'fragile');
});

test('grid, engine overrides and spec leaves', () => {
  assert.equal(grid([{ key: 'a', values: [1, 2] }, { key: 'b', values: [3, 4, 5] }]).length, 6);
  const c = applyEngine({ stoploss: -0.05, takeProfit: 0.1 }, { 'eng:stoploss': 2, 'eng:takeProfit': 0, 'eng:timeExitBars': 24 });
  assert.equal(c.stoploss, -0.02); assert.equal(c.takeProfit, null); assert.equal(c.timeExitBars, 24);
  const spec = { version: 1, entryLong: { op: 'and', rules: [{ left: { ind: 'rsi', period: 14 }, cmp: '<', right: { value: 30 } }] }, risk: { stoploss: 0.03, rr: 2 } };
  const keys = specLeaves(spec).map(l => l.key); assert.ok(keys.includes('spec:entryLong.rules.0.left.period') && keys.includes('spec:entryLong.rules.0.right.value') && keys.includes('spec:risk.stoploss'));
});

function rows(n, seed) { let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647; const out = []; let p = 100; for (let i = 0; i < n; i++) { const o = p; p *= 1 + Math.sin(i / 90) * 0.0035 + (rnd() - 0.495) * 0.013; out.push([T0 + i * H, o, Math.max(o, p) * 1.003, Math.min(o, p) * 0.997, p, 100]); } return out; }
const wait = async (sw, id) => { for (let i = 0; i < 1200; i++) { const s = sw.getSweep(id); if (s.status !== 'running') return s; await new Promise(r => setTimeout(r, 100)); } throw new Error('timeout'); };

test('end to end: sweep a visual strategy, and a Python parameter (re-runs the strategy code per value)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-sw-'));
  const store = createStore({ dataDir, pauseMs: 0 }), library = createLibrary({ dataDir }), sweeper = createSweeper({ store, library, dataDir });
  store.importRows({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h', rows: rows(9000, 5) });
  const targets = [{ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT' }];
  const v = library.addVisual({ version: 1, name: 'rsi dip', timeframe: '1h', entryLong: { op: 'and', rules: [{ left: { ind: 'rsi', period: 14 }, cmp: '<', right: { value: 30 } }] }, exitLong: { op: 'and', rules: [{ left: { ind: 'rsi', period: 14 }, cmp: '>', right: { value: 55 } }] }, risk: { stoploss: 0.03, rr: 2 } });
  const d = sweeper.describe(v.id); assert.ok(d.dims.some(x => x.key === 'spec:risk.stoploss') && d.dims.some(x => x.key === 'eng:timeExitBars'));
  const id = sweeper.start({ strategyId: v.id, targets, run: { capital: 10000 }, dims: [{ key: 'spec:entryLong.rules.0.right.value', values: [20, 25, 30, 35] }, { key: 'spec:risk.stoploss', values: [0.02, 0.03, 0.05] }] });
  const s = await wait(sweeper, id); assert.equal(s.status, 'done', s.error); assert.equal(s.results.length, 12); assert.ok(s.analysis.verdict);
  assert.ok(new Set(s.results.map(r => r.full.returnPct)).size > 3, 'different settings give different results');
  const py = await library.addPython('rsi_dip_freqtrade.py', fs.readFileSync(path.join(EX, 'rsi_dip_freqtrade.py'), 'utf8'));
  const dp = sweeper.describe(py[0].id); assert.ok(dp.dims.find(x => x.key === 'py:rsi_buy'));
  const id2 = sweeper.start({ strategyId: py[0].id, targets, run: { capital: 10000 }, dims: [{ key: 'py:rsi_buy', values: [22, 32, 42] }] });
  const s2 = await wait(sweeper, id2); assert.equal(s2.status, 'done', s2.error);
  const trades = s2.results.map(r => r.full.trades); assert.ok(new Set(trades).size > 1, 'the Python parameter really changed the signals: ' + trades);
  assert.throws(() => sweeper.start({ strategyId: v.id, targets, dims: [{ key: 'eng:stoploss', values: Array.from({ length: 200 }, (_, i) => i + 1) }] }), /max 150/);
});
