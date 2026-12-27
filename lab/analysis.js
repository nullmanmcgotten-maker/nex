'use strict';
/**
 * lab/analysis.js — honest-testing tools that sit on top of any simulation result:
 *   yearlyStats   calendar-year return / drawdown / trades
 *   stageA        the user's frozen pass mark (trades, net R, t-stat, positive years, drawdown per year)
 *   carryMark     pass mark for the market-neutral carry strategy
 *   walkForward   rolling train/test windows with a stability read-out
 *   spearman, tCritical… small statistics helpers used by the sweep
 */
const { buildMetrics } = require('./metrics');

const DAY = 86400e3, H8 = 8 * 3600e3;
const r2 = x => Math.round(x * 100) / 100;
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
const std = a => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const median = a => { if (!a.length) return 0; const b = [...a].sort((x, y) => x - y), k = b.length >> 1; return b.length % 2 ? b[k] : (b[k - 1] + b[k]) / 2; };
const tStat = a => { const s = std(a); return a.length >= 2 && s > 0 ? mean(a) / (s / Math.sqrt(a.length)) : 0; };

const DEFAULT_PASS_MARK = { minTrades: 300, minNetR: 0, minT: 2, minPositiveYears: 3, ofYears: 5, maxDdPerYearPct: 10 };
function normalizePassMark(p = {}) {
  const n = (v, d) => (v == null || v === '' || !isFinite(+v) ? d : +v), D = DEFAULT_PASS_MARK;
  return { minTrades: n(p.minTrades, D.minTrades), minNetR: n(p.minNetR, D.minNetR), minT: n(p.minT, D.minT), minPositiveYears: n(p.minPositiveYears, D.minPositiveYears), ofYears: Math.max(1, n(p.ofYears, D.ofYears)), maxDdPerYearPct: n(p.maxDdPerYearPct, D.maxDdPerYearPct) };
}

/** Per calendar year: return on the equity at the start of the year, max drawdown inside the year, trades closed. */
function yearlyStats(trades, equity, capital) {
  const { t, v } = equity; if (!t.length) return [];
  const yearOf = ms => new Date(ms).getUTCFullYear();
  const years = [...new Set(t.map(yearOf))];
  const out = [];
  for (const y of years) {
    const from = Date.UTC(y, 0, 1), to = Date.UTC(y + 1, 0, 1);
    let startV = capital, k0 = -1;
    for (let i = 0; i < t.length; i++) { if (t[i] < from) startV = v[i]; else { k0 = i; break; } }
    if (k0 < 0) continue;
    let peak = startV, maxDd = 0, endV = startV, firstT = null, lastT = null;
    for (let i = k0; i < t.length && t[i] < to; i++) {
      if (firstT == null) firstT = t[i];
      lastT = t[i]; endV = v[i];
      if (v[i] > peak) peak = v[i];
      const dd = peak > 0 ? (peak - v[i]) / peak * 100 : 0; if (dd > maxDd) maxDd = dd;
    }
    const days = (lastT - Math.max(firstT, from)) / DAY;
    out.push({ year: y, returnPct: r2((endV / startV - 1) * 100), maxDdPct: r2(maxDd), trades: trades.filter(x => yearOf(x.exitT) === y).length, days: Math.round(days), partial: days < 360 });
  }
  return out;
}

/** 1R = the stop distance on the position's notional; with no stop, the average losing trade. */
function rMultiples(trades, stoploss) {
  if (!trades.length) return { r: [], basis: 'none' };
  if (stoploss > 0) return { r: trades.map(t => t.pnl / (t.notional * stoploss)), basis: `stop distance (${r2(stoploss * 100)}% of notional)` };
  const losses = trades.filter(t => t.pnl < 0).map(t => -t.pnl), unit = losses.length ? mean(losses) : 0;
  return { r: unit > 0 ? trades.map(t => t.pnl / unit) : trades.map(() => 0), basis: 'average losing trade (strategy has no fixed stop)' };
}

function stageA(sim, rule = {}) {
  const P = normalizePassMark(rule), trades = sim.trades, cap = sim.config.capital;
  const stop = sim.config.strategy && (sim.config.strategy.stoploss || 0);
  const { r, basis } = rMultiples(trades, stop);
  const netR = mean(r), t = tStat(r);
  const years = yearlyStats(trades, sim.equity, cap), counted = years.filter(y => y.days >= 90);
  const need = Math.max(1, Math.ceil(P.minPositiveYears / P.ofYears * counted.length - 1e-9));
  const posYears = counted.filter(y => y.returnPct > 0).length, worstDd = counted.length ? Math.max(...counted.map(y => y.maxDdPct)) : 0;
  const checks = [
    { name: 'Enough trades', pass: trades.length >= P.minTrades, value: trades.length, need: `≥ ${P.minTrades}` },
    { name: 'Net R per trade after fees', pass: netR > P.minNetR, value: r2(netR), need: `> ${P.minNetR}`, note: `1R = ${basis}` },
    { name: 't-stat', pass: t >= P.minT, value: r2(t), need: `≥ ${P.minT}` },
    { name: 'Positive years', pass: counted.length > 0 && posYears >= need, value: `${posYears} of ${counted.length}`, need: counted.length === P.ofYears ? `≥ ${P.minPositiveYears} of ${P.ofYears}` : `≥ ${need} of ${counted.length} (scaled from ${P.minPositiveYears} of ${P.ofYears}: only ${counted.length} full years of data)` },
    { name: 'Worst drawdown inside any year', pass: counted.length > 0 && worstDd <= P.maxDdPerYearPct, value: `${worstDd}%`, need: `≤ ${P.maxDdPerYearPct}%` },
  ];
  return { rule: P, pass: checks.every(c => c.pass), passed: checks.filter(c => c.pass).length, total: checks.length, checks, years, netR: r2(netR), tStat: r2(t), rBasis: basis };
}

function carryMark(sim) {
  const trades = sim.trades, cap = sim.config.capital;
  const periods = trades.reduce((s, t) => s + (t.exitT - t.entryT) / H8, 0);
  const t = sim.equity.t, v = sim.equity.v, rets = [];
  for (let i = 0, last = null, lastT = null; i < t.length; i++) { if (lastT == null) { lastT = t[i]; last = cap; } if (t[i] - lastT >= H8) { rets.push(v[i] / last - 1); last = v[i]; lastT = t[i]; } }
  const ts = tStat(rets), basis = trades.reduce((s, x) => s + (x.basisPnl || 0), 0), income = trades.reduce((s, x) => s + (x.fundingIncome || 0), 0), fees = trades.reduce((s, x) => s + x.fees, 0);
  const checks = [
    { name: 'Net positive after fees and basis drift', pass: sim.config.finalBalance > cap, value: r2(sim.config.finalBalance - cap), need: '> 0', note: `funding ${r2(income)} + basis ${r2(basis)} − fees ${r2(fees)}` },
    { name: 'Funding periods held', pass: periods >= 100, value: Math.round(periods), need: '≥ 100' },
    { name: 't-stat (per 8h of equity returns)', pass: ts >= 2, value: r2(ts), need: '≥ 2' },
  ];
  return { rule: { minPeriods: 100, minT: 2 }, pass: checks.every(c => c.pass), passed: checks.filter(c => c.pass).length, total: checks.length, checks, years: yearlyStats(trades, sim.equity, cap), fundingIncome: r2(income), basisPnl: r2(basis), fees: r2(fees) };
}

function addMonths(ms, k) { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k, d.getUTCDate()); }
const brief = sim => { const s = buildMetrics(sim).summary; return { trades: s.trades, winRate: s.winRate, profitFactor: s.profitFactor, returnPct: s.totalReturnPct, maxDdPct: s.maxDrawdownPct }; };

/**
 * Rolling windows over the whole test range. For a fixed rule set nothing is fitted, so every TEST window is a
 * fresh out-of-sample slice; the question answered is "does it work in most slices, not just in one lucky stretch".
 * simulateFn(fromMs, toMs) -> sim result.
 */
function walkForward({ fromMs, toMs, trainMonths = 12, testMonths = 3, simulateFn }) {
  const windows = [];
  for (let s = fromMs; ; s = addMonths(s, testMonths)) {
    const mid = addMonths(s, trainMonths), end = addMonths(mid, testMonths);
    if (end > toMs + DAY) break;
    windows.push({ trainFrom: s, testFrom: mid, testTo: end });
    if (windows.length > 120) break;
  }
  const rows = windows.map(w => ({ ...w, train: brief(simulateFn(w.trainFrom, w.testFrom)), test: brief(simulateFn(w.testFrom, w.testTo)) }));
  const live = rows.filter(r => r.test.trades > 0), rets = live.map(r => r.test.returnPct);
  return {
    trainMonths, testMonths, windows: rows,
    summary: rows.length ? {
      windows: rows.length, withTrades: live.length, positive: rets.filter(x => x > 0).length, positivePct: live.length ? r2(rets.filter(x => x > 0).length / live.length * 100) : 0,
      medianReturnPct: r2(median(rets)), worstReturnPct: rets.length ? r2(Math.min(...rets)) : 0, bestReturnPct: rets.length ? r2(Math.max(...rets)) : 0,
      worstDdPct: rows.length ? Math.max(...rows.map(r => r.test.maxDdPct)) : 0,
      verdict: !live.length ? 'no trades' : rets.filter(x => x > 0).length / live.length >= 0.7 ? 'consistent' : rets.filter(x => x > 0).length / live.length >= 0.5 ? 'mixed' : 'inconsistent',
    } : null,
  };
}

function rank(a) { const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]), out = new Array(a.length); for (let i = 0; i < idx.length;) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; const rk = (i + j) / 2 + 1; for (let k = i; k <= j; k++) out[idx[k][1]] = rk; i = j + 1; } return out; }
function spearman(a, b) {
  if (a.length < 3) return null; const ra = rank(a), rb = rank(b), ma = mean(ra), mb = mean(rb);
  let num = 0, da = 0, db = 0; for (let i = 0; i < ra.length; i++) { num += (ra[i] - ma) * (rb[i] - mb); da += (ra[i] - ma) ** 2; db += (rb[i] - mb) ** 2; }
  return da > 0 && db > 0 ? r2(num / Math.sqrt(da * db)) : null;
}
/** Expected best t-stat from N pure-noise trials (Bonferroni-style approximation): a winner of a sweep must beat this. */
const noiseTHurdle = n => n <= 1 ? 0 : r2(Math.sqrt(2 * Math.log(n)));

module.exports = { DEFAULT_PASS_MARK, normalizePassMark, yearlyStats, rMultiples, stageA, carryMark, walkForward, spearman, noiseTHurdle, tStat, mean, std, median, addMonths };
