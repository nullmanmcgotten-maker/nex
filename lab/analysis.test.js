'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('./analysis');
const D = 86400e3, Y0 = Date.UTC(2021, 0, 1);

function fakeSim({ years = 5, wins = 120, losses = 180, yearRet = () => 0.10, dip = 0.05 } = {}) {
  const t = [], v = []; let val = 10000;
  for (let y = 0; y < years; y++) {
    const start = val, ret = yearRet(y);
    for (let d = 0; d < 365; d++) { const f = d / 364; let x = start * (1 + ret * f); if (d >= 100 && d <= 130) x *= (1 - dip); t.push(Date.UTC(2021 + y, 0, 1) + d * D); v.push(x); }
    val = start * (1 + ret);
  }
  const trades = []; const total = wins + losses;
  for (let i = 0; i < total; i++) { const win = i % 5 < 2 && trades.filter(x => x.pnl > 0).length < wins || trades.filter(x => x.pnl < 0).length >= losses; trades.push({ pnl: win ? 40 : -20, notional: 1000, entryT: Y0 + i * D, exitT: Y0 + i * D + 3600e3 * 8, fees: 1 }); }
  return { trades, equity: { t, v }, config: { capital: 10000, finalBalance: val, strategy: { stoploss: 0.02 } } };
}

test('stageA: passes a healthy strategy and shows every number it used', () => {
  const r = A.stageA(fakeSim(), {});
  assert.equal(r.checks.length, 5);
  assert.equal(r.netR, 0.2); assert.ok(Math.abs(r.tStat - 2.35) < 0.02, 't=' + r.tStat);
  assert.equal(r.years.length, 5); assert.ok(r.years.every(y => y.returnPct > 9 && y.returnPct < 11));
  assert.ok(r.years.every(y => y.maxDdPct >= 4 && y.maxDdPct <= 6));
  assert.equal(r.pass, true, JSON.stringify(r.checks));
});

test('stageA: each rule fails on its own', () => {
  const few = A.stageA(fakeSim({ wins: 40, losses: 60 })); assert.equal(few.checks[0].pass, false);
  const negYears = A.stageA(fakeSim({ yearRet: y => (y < 3 ? -0.05 : 0.10) })); assert.equal(negYears.checks[3].pass, false); assert.equal(negYears.checks[3].value, '2 of 5');
  const deep = A.stageA(fakeSim({ dip: 0.15 })); assert.equal(deep.checks[4].pass, false);
  const loser = A.stageA(fakeSim({ wins: 90, losses: 210 })); assert.ok(loser.netR < 0); assert.equal(loser.checks[1].pass, false);
  const custom = A.stageA(fakeSim({ wins: 40, losses: 60 }), { minTrades: 100 }); assert.equal(custom.checks[0].pass, true);
});

test('stageA scales "3 of 5 years" when fewer full years exist', () => {
  const r = A.stageA(fakeSim({ years: 3 })); assert.equal(r.years.length, 3);
  assert.match(r.checks[3].need, /≥ 2 of 3.*scaled/);
});

test('rMultiples falls back to the average loss when there is no stop', () => {
  const m = A.rMultiples([{ pnl: 30, notional: 1 }, { pnl: -10, notional: 1 }, { pnl: -10, notional: 1 }], 0);
  assert.deepEqual(m.r, [3, -1, -1]); assert.match(m.basis, /average losing trade/);
});

test('walkForward cuts rolling windows and reports consistency', () => {
  const from = Date.UTC(2021, 0, 1), to = Date.UTC(2023, 0, 1);
  const wf = A.walkForward({ fromMs: from, toMs: to, trainMonths: 12, testMonths: 3, simulateFn: (a, b) => {
    const gain = new Date(a).getUTCMonth() >= 9 ? -50 : 100;                 // Q4 test windows lose
    return { trades: [{ pnl: gain, notional: 1, entryT: a, exitT: a + D, fees: 0, funding: 0, bars: 1, pnlPct: 1, eqRetPct: 1, side: 'long', pair: 'X', reason: 'x' }], equity: { t: [a, b], v: [10000, 10000 + gain] }, config: { capital: 10000, finalBalance: 10000 + gain }, skipped: {} };
  } });
  assert.equal(wf.windows.length, 4); assert.equal(wf.summary.positive, 3); assert.equal(wf.summary.verdict, 'consistent');
  assert.equal(wf.windows[0].testFrom, Date.UTC(2022, 0, 1));
});

test('spearman and the noise hurdle behave', () => {
  assert.equal(A.spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1); assert.equal(A.spearman([1, 2, 3, 4], [4, 3, 2, 1]), -1);
  assert.equal(A.noiseTHurdle(1), 0); assert.ok(A.noiseTHurdle(100) > 3 && A.noiseTHurdle(100) < 3.1);
});
