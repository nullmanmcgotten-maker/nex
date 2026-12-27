'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { simulate, lookaheadCheck } = require('./engine');
const { buildMetrics } = require('./metrics');

const H = 3600e3, T0 = Date.UTC(2024, 0, 1);
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} !~ ${b}`);

function mkData(bars) {            // bars: [o,h,l,c]
  const n = bars.length, d = { t: new Float64Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n), v: new Float64Array(n).fill(1) };
  bars.forEach((b, i) => { d.t[i] = T0 + i * H; d.o[i] = b[0]; d.h[i] = b[1]; d.l[i] = b[2]; d.c[i] = b[3]; });
  return d;
}
function mkSig(n, spec = {}) {
  const s = { enterLong: new Uint8Array(n), exitLong: new Uint8Array(n), enterShort: new Uint8Array(n), exitShort: new Uint8Array(n) };
  for (const [k, idxs] of Object.entries(spec)) idxs.forEach(i => { s[k][i] = 1; });
  return s;
}
const flat = (n, p = 100) => Array.from({ length: n }, () => [p, p, p, p]);
const RUN0 = { capital: 10000, stake: { type: 'fixed', value: 1000 }, maxOpenTrades: 3, feePct: 0, slippagePct: 0, leverage: 1, funding: false };
const go = (bars, sig, strategy, run = {}, extra = {}) => simulate({ pairs: [{ pair: 'BTC', data: mkData(bars), signals: mkSig(bars.length, sig), ...extra }], strategy, run: { ...RUN0, ...run }, tfMs: H });

test('signal on bar i enters at the OPEN of bar i+1 (never at the signal bar)', () => {
  const bars = flat(10); bars[2] = [100, 100, 100, 95];   // signal bar closes at 95
  bars[3] = [100, 100, 100, 100];
  bars[4] = [100, 111, 100, 105];
  const r = go(bars, { enterLong: [2] }, { takeProfit: 0.10 });
  assert.equal(r.trades.length, 1);
  assert.equal(r.trades[0].entry, 100); assert.equal(r.trades[0].entryT, T0 + 3 * H);
  near(r.trades[0].pnl, 100); assert.equal(r.trades[0].reason, 'take_profit');
});

test('fees are charged on both sides of notional', () => {
  const bars = flat(10); bars[4] = [100, 111, 100, 105];
  const r = go(bars, { enterLong: [2] }, { takeProfit: 0.10 }, { feePct: 0.1 });
  near(r.trades[0].pnl, 100 - 1.0 - 1.1);                  // entry fee 1000*0.001, exit fee 10*110*0.001
  near(r.trades[0].fees, 2.1);
});

test('slippage hurts both entry and market exits', () => {
  const bars = flat(10); bars[4] = [100, 100, 94, 96];
  const r = go(bars, { enterLong: [2] }, { stoploss: -0.05 }, { slippagePct: 1 });
  near(r.trades[0].entry, 101);                            // paid up
  assert.equal(r.trades[0].reason, 'stop_loss');
  near(r.trades[0].exit, 101 * 0.95 * 0.99);               // stop sits 5% under the slipped entry, then the market exit slips again
});

test('stop-loss wins when stop and target are inside the same candle', () => {
  const bars = flat(10); bars[4] = [100, 115, 90, 100];
  const r = go(bars, { enterLong: [2] }, { stoploss: -0.05, takeProfit: 0.10 });
  assert.equal(r.trades[0].reason, 'stop_loss'); near(r.trades[0].pnl, -50);
});

test('a gap through the stop fills at the open, not at the stop price', () => {
  const bars = flat(10); bars[4] = [90, 92, 88, 91];
  const r = go(bars, { enterLong: [2] }, { stoploss: -0.05 });
  assert.equal(r.trades[0].exit, 90); near(r.trades[0].pnl, -100);
});

test('shorts mirror longs', () => {
  const bars = flat(10); bars[4] = [100, 100, 89, 90];
  const r = go(bars, { enterShort: [2] }, { takeProfit: 0.10, can_short: true });
  assert.equal(r.trades[0].side, 'short'); near(r.trades[0].pnl, 100);
  const none = go(bars, { enterShort: [2] }, { takeProfit: 0.10 });
  assert.equal(none.trades.length, 0, 'shorts ignored unless can_short');
});

test('leverage: liquidation at ~1/L, loss capped at posted margin', () => {
  let bars = flat(10); bars[4] = [100, 100, 80, 85];
  let r = go(bars, { enterLong: [2] }, {}, { leverage: 10 });
  assert.equal(r.trades[0].reason, 'liquidation'); near(r.trades[0].pnl, -950);
  bars = flat(10); bars[4] = [85, 85, 80, 82];
  r = go(bars, { enterLong: [2] }, {}, { leverage: 10 });
  near(r.trades[0].pnl, -1000, 1e-9);
});

test('maxOpenTrades is enforced across pairs', () => {
  const bars = flat(10);
  const mk = name => ({ pair: name, data: mkData(bars), signals: mkSig(10, { enterLong: [2] }) });
  const r = simulate({ pairs: [mk('A'), mk('B')], strategy: {}, run: { ...RUN0, maxOpenTrades: 1 }, tfMs: H });
  assert.equal(r.trades.length, 1); assert.equal(r.skipped.maxOpen, 1);
});

test('trailing stop follows the PREVIOUS candles peak', () => {
  const bars = flat(12);
  bars[4] = [100, 120, 100, 118];     // peak 120 (not usable for this candle's own stop)
  bars[5] = [118, 119, 113, 114];     // trail 120*0.95 = 114 -> low 113 hits
  const r = go(bars, { enterLong: [2] }, { stoploss: -0.05, trailing_stop: true });
  assert.equal(r.trades[0].reason, 'trailing_stop'); near(r.trades[0].exit, 114); near(r.trades[0].pnl, 140);
});

test('ROI table tightens with age', () => {
  const bars = flat(12); bars[3] = [100, 104, 100, 103]; bars[4] = [103, 104, 100, 103]; bars[5] = [103, 106, 100, 105];
  const r = go(bars, { enterLong: [2] }, { minimal_roi: { '0': 0.2, '120': 0.05 } });
  assert.equal(r.trades[0].reason, 'roi'); near(r.trades[0].exit, 105); assert.equal(r.trades[0].entryT, T0 + 3 * H);
});

test('exit signal fires at the next open; time exit works', () => {
  const bars = flat(12); bars[6] = [100, 100, 100, 100]; bars[7] = [107, 107, 107, 107];
  let r = go(bars, { enterLong: [2], exitLong: [6] }, {});
  assert.equal(r.trades[0].reason, 'exit_signal'); near(r.trades[0].exit, 107); near(r.trades[0].pnl, 70);
  r = go(bars, { enterLong: [2] }, { timeExitBars: 2 });
  assert.equal(r.trades[0].reason, 'time_exit'); assert.equal(r.trades[0].bars, 2);
});

test('perp funding is charged to longs and credited to shorts', () => {
  const bars = flat(12);
  const funding = [{ t: T0 + 5 * H, rate: 0.01 }];
  let r = go(bars, { enterLong: [2], exitLong: [8] }, {}, { funding: true }, { funding });
  near(r.trades[0].funding, 10); near(r.trades[0].pnl, -10);
  r = go(bars, { enterShort: [2], exitShort: [8] }, { can_short: true }, { funding: true }, { funding });
  near(r.trades[0].pnl, 10);
});

test('open trades are force-closed at the end and flagged', () => {
  const r = go(flat(8), { enterLong: [2] }, {});
  assert.equal(r.trades[0].reason, 'end_of_data'); assert.ok(r.trades[0].open_at_end);
});

test('metrics reconcile: sum of trade pnl, monthly table and equity all agree', () => {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const n = 24 * 120, bars = []; let p = 100;
  for (let i = 0; i < n; i++) { const o = p; p *= 1 + (rnd() - 0.49) * 0.02; const h = Math.max(o, p) * 1.003, l = Math.min(o, p) * 0.997; bars.push([o, h, l, p]); }
  const enter = [], exit = []; for (let i = 60; i < n - 30; i += 50) { enter.push(i); exit.push(i + 20); }
  const r = go(bars, { enterLong: enter, exitLong: exit }, { stoploss: -0.03 }, { feePct: 0.05, slippagePct: 0.02, stake: { type: 'pct', value: 20 } });
  const m = buildMetrics(r);
  near(r.trades.reduce((s, t) => s + t.pnl, 0), r.config.finalBalance - 10000, 1e-6);
  near(r.equity.v[r.equity.v.length - 1], r.config.finalBalance, 1e-6);
  assert.ok(Math.abs(m.monthly.reduce((s, x) => s + x.pnl, 0) - m.summary.netProfit) < 0.06 * m.monthly.length);
  const compounded = m.monthly.reduce((a, x) => a * (1 + x.returnPct / 100), 1);
  assert.ok(Math.abs(compounded - r.config.finalBalance / 10000) < 0.01, `monthly returns compound to final: ${compounded}`);
  assert.equal(m.monthly.reduce((s, x) => s + x.trades, 0), r.trades.length);
  assert.ok(m.summary.maxDrawdownPct >= 0 && m.summary.winRate >= 0 && m.summary.winRate <= 100);
  assert.ok(m.curves.equity.length <= 1500);
});

test('lookahead guard flags a strategy that peeks at the next candle, passes a causal one', () => {
  let seed = 3; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const n = 600, bars = []; let p = 100; for (let i = 0; i < n; i++) { const o = p; p *= 1 + (rnd() - 0.5) * 0.02; bars.push([o, Math.max(o, p), Math.min(o, p), p]); }
  const data = mkData(bars);
  const causal = d => { const s = mkSig(d.t.length); for (let i = 1; i < d.t.length; i++) if (d.c[i] > d.c[i - 1]) s.enterLong[i] = 1; return s; };
  const peeking = d => { const s = mkSig(d.t.length); for (let i = 0; i < d.t.length - 1; i++) if (d.c[i + 1] > d.c[i]) s.enterLong[i] = 1; return s; };
  assert.equal(lookaheadCheck(causal, data).ok, true);
  const bad = lookaheadCheck(peeking, data); assert.equal(bad.ok, false); assert.ok(bad.problems[0].differingBars > 0);
});

test('keepOpen: positions stay open, pending entry/exit are reported for the next bar', () => {
  const n = 30, data = { t: [], o: [], h: [], l: [], c: [], v: [], n };
  for (let i = 0; i < n; i++) { data.t.push(i * 3600e3); data.o.push(100); data.h.push(101); data.l.push(99); data.c.push(100); data.v.push(1); }
  const z = () => new Uint8Array(n), sig = { enterLong: z(), exitLong: z(), enterShort: z(), exitShort: z() };
  sig.enterLong[5] = 1; sig.exitLong[n - 1] = 1;
  const r = simulate({ pairs: [{ pair: 'X', data, signals: sig }], strategy: {}, run: { capital: 1000, feePct: 0, slippagePct: 0, funding: false, keepOpen: true }, tfMs: 3600e3 });
  assert.equal(r.trades.length, 0); assert.equal(r.open.length, 1); assert.equal(r.open[0].side, 'long');
  assert.deepEqual(r.pending.map(p => [p.pair, p.action]), [['X', 'exit']]);
  const sig2 = { enterLong: z(), exitLong: z(), enterShort: z(), exitShort: z() }; sig2.enterLong[n - 1] = 1;
  const r2 = simulate({ pairs: [{ pair: 'X', data, signals: sig2 }], strategy: {}, run: { capital: 1000, feePct: 0, slippagePct: 0, funding: false, keepOpen: true }, tfMs: 3600e3 });
  assert.deepEqual(r2.pending.map(p => [p.action, p.side]), [['enter', 'long']]);
});
