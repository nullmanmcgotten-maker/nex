'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { simulateRanking, simulateCarry } = require('./portfolio');
const { buildMetrics } = require('./metrics');
const D = 86400e3, T0 = Date.UTC(2023, 0, 2);   // a Monday

function series(n, drift, p0 = 100, step = D) {
  const t = [], o = [], h = [], l = [], c = [], v = []; let p = p0;
  for (let i = 0; i < n; i++) { const op = p; p = p * (1 + drift); t.push(T0 + i * step); o.push(op); h.push(Math.max(op, p)); l.push(Math.min(op, p)); c.push(p); v.push(1); }
  return { t, o, h, l, c, v, n };
}
const run0 = { capital: 10000, feePct: 0, slippagePct: 0, funding: false };

test('ranking: longs the strongest, shorts the weakest, equal notional, holds while they stay in the basket', () => {
  const drifts = [0.01, 0.006, 0.002, -0.002, -0.006, -0.01];
  const pairs = drifts.map((d, i) => ({ pair: 'P' + i, data: series(90, d) }));
  const sim = simulateRanking({ pairs, strategy: { lookbackDays: 10, rebalanceDays: 7, topN: 2, bottomN: 2, legPct: 10 }, run: run0, tfMs: D });
  const longs = sim.trades.filter(t => t.side === 'long').map(t => t.pair).sort(), shorts = sim.trades.filter(t => t.side === 'short').map(t => t.pair).sort();
  assert.deepEqual(longs, ['P0', 'P1']); assert.deepEqual(shorts, ['P4', 'P5']);
  assert.equal(sim.trades.length, 4);                       // no churn: ranks never change
  assert.ok(sim.trades.every(t => t.pnl > 0 && t.reason === 'end_of_data'));
  const first = sim.trades[0]; assert.ok(Math.abs(first.notional - 1000) < 1e-6, 'first legs are 10% of 10,000');
  const m = buildMetrics(sim); assert.ok(m.summary.totalReturnPct > 0); assert.equal(m.summary.trades, 4);
});

test('ranking: a pair that falls out of the basket is closed at the next rebalance open', () => {
  const flip = series(60, 0.01); for (let i = 30; i < 60; i++) { flip.o[i] = flip.c[i - 1]; flip.c[i] = flip.o[i] * 0.97; flip.h[i] = flip.o[i]; flip.l[i] = flip.c[i]; }
  const pairs = [{ pair: 'A', data: flip }, { pair: 'B', data: series(60, 0.004) }, { pair: 'C', data: series(60, -0.004) }, { pair: 'D', data: series(60, -0.006) }];
  const sim = simulateRanking({ pairs, strategy: { lookbackDays: 7, rebalanceDays: 7, topN: 1, bottomN: 1, legPct: 10 }, run: run0, tfMs: D });
  const a = sim.trades.find(t => t.pair === 'A' && t.reason === 'rebalance');
  assert.ok(a, 'A was rotated out'); assert.equal(((a.exitT - T0) / D) % 7, 0, 'exit happens on a Monday open');
});

test('ranking: stop-loss closes a leg inside the period', () => {
  const crash = series(45, 0.002); for (let i = 30; i < 45; i++) { crash.o[i] = crash.c[i - 1]; crash.c[i] = crash.o[i] * 0.9; crash.l[i] = crash.c[i]; crash.h[i] = crash.o[i]; }
  const pairs = [{ pair: 'A', data: crash }, { pair: 'B', data: series(45, -0.004) }];
  const sim = simulateRanking({ pairs, strategy: { lookbackDays: 7, rebalanceDays: 28, topN: 1, bottomN: 1, legPct: 10, stoploss: 5 }, run: run0, tfMs: D });
  assert.ok(sim.trades.some(t => t.pair === 'A' && t.reason === 'stop_loss' && t.pnl < 0));
});

test('carry: flat prices -> income is exactly funding received minus four fee legs', () => {
  const H8 = 8 * 3600e3, n = 24 * 80;
  const perp = series(n, 0, 100, 3600e3), spot = series(n, 0, 100, 3600e3);
  const funding = []; for (let t = T0; t < T0 + n * 3600e3; t += H8) funding.push({ t, rate: 0.0003 });
  const run = { capital: 10000, feePct: 0.05, slippagePct: 0, funding: true };
  const sim = simulateCarry({ pairs: [{ pair: 'X', data: perp, spot, funding }], strategy: { avgDays: 7, openAbove: 0.0001, closeBelow: 0, maxHoldDays: 30, sizePct: 50 }, run, tfMs: 3600e3 });
  assert.ok(sim.trades.length >= 1); const tr = sim.trades[0];
  assert.equal(tr.reason, 'max_hold'); assert.ok(Math.abs(tr.notional - 2500) < 1e-6);
  const prints = funding.filter(f => f.t > tr.entryT && f.t <= tr.exitT).length;
  const expected = prints * 0.0003 * 2500 - 4 * 0.0005 * 2500;
  assert.ok(Math.abs(tr.pnl - expected) < 1e-6, `pnl ${tr.pnl} vs ${expected}`);
  assert.ok(Math.abs(tr.basisPnl) < 1e-9 && tr.fundingIncome > 0);
});

test('carry: closes when the average funding fades, and refuses to run without spot or funding data', () => {
  const H8 = 8 * 3600e3, n = 24 * 60;
  const perp = series(n, 0, 100, 3600e3), spot = series(n, 0, 100, 3600e3);
  const funding = []; for (let t = T0; t < T0 + n * 3600e3; t += H8) funding.push({ t, rate: t < T0 + 25 * D ? 0.0003 : -0.0002 });
  const sim = simulateCarry({ pairs: [{ pair: 'X', data: perp, spot, funding }], strategy: { avgDays: 3, maxHoldDays: 45 }, run: { capital: 10000, feePct: 0, slippagePct: 0 }, tfMs: 3600e3 });
  assert.ok(sim.trades.some(t => t.reason === 'funding_faded'));
  assert.throws(() => simulateCarry({ pairs: [{ pair: 'X', data: perp, funding }], strategy: {}, run: {}, tfMs: 3600e3 }), /SPOT/);
  assert.throws(() => simulateCarry({ pairs: [{ pair: 'X', data: perp, spot, funding: [] }], strategy: {}, run: {}, tfMs: 3600e3 }), /funding/);
});
