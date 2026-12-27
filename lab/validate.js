'use strict';
/** lab/validate.js — tests that tell you whether a good-looking backtest is likely to survive contact with reality. */
const { simulate } = require('./engine');
const { buildMetrics } = require('./metrics');

function lcg(seed) { let s = seed >>> 0 || 1; return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296; }
const pct = (a, p) => a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : 0;
const r2 = x => Math.round(x * 100) / 100;

/** Reshuffle the order of trades (as % of equity at entry) to see how much of the result is just sequence luck. */
function monteCarlo(trades, { runs = 1000, seed = 42 } = {}) {
  if (trades.length < 10) return null;
  const rets = trades.map(t => t.eqRetPct / 100), rnd = lcg(seed), finals = [], dds = [];
  for (let r = 0; r < runs; r++) {
    const a = rets.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    let eq = 1, peak = 1, dd = 0;
    for (const x of a) { eq *= 1 + x; if (eq > peak) peak = eq; dd = Math.max(dd, (peak - eq) / peak); }
    finals.push((eq - 1) * 100); dds.push(dd * 100);
  }
  finals.sort((x, y) => x - y); dds.sort((x, y) => x - y);
  return { runs, returnP5: r2(pct(finals, 0.05)), returnP50: r2(pct(finals, 0.5)), returnP95: r2(pct(finals, 0.95)), maxDdP50: r2(pct(dds, 0.5)), maxDdP95: r2(pct(dds, 0.95)), probLoss: r2(finals.filter(x => x < 0).length / runs * 100) };
}

function summarize(sim) { const m = buildMetrics(sim); const s = m.summary; return { trades: s.trades, winRate: s.winRate, profitFactor: s.profitFactor, totalReturnPct: s.totalReturnPct, maxDrawdownPct: s.maxDrawdownPct, sharpe: s.sharpe, netProfit: s.netProfit }; }

/**
 * @param base  { pairs, strategy, run, tfMs, window:{fromMs,toMs} }
 */
function runValidation(base, sim, metrics, opts) {
  const out = { checks: [] };
  const add = (name, pass, detail) => out.checks.push({ name, pass, detail });
  const { window } = base;

  if (opts.oos > 0 && window.fromMs != null && window.toMs != null) {
    const split = Math.floor(window.fromMs + (window.toMs - window.fromMs) * (1 - opts.oos));
    const simFn = base.simFn || simulate;
    const a = summarize(simFn({ ...base, run: { ...base.run, fromMs: window.fromMs, toMs: split } }));
    const b = summarize(simFn({ ...base, run: { ...base.run, fromMs: split, toMs: window.toMs } }));
    out.oos = { splitMs: split, fraction: opts.oos, train: a, test: b };
    if (b.trades < 10) add('Out-of-sample', false, `Only ${b.trades} trades in the unseen ${Math.round(opts.oos * 100)}% — too few to judge.`);
    else add('Out-of-sample', b.totalReturnPct > 0 && (b.profitFactor == null || b.profitFactor >= 1), `Unseen period: ${b.totalReturnPct}% return, profit factor ${b.profitFactor ?? '∞'} (training period: ${a.totalReturnPct}%).`);
  }
  if (opts.feeStress) {
    const f = summarize((base.simFn || simulate)({ ...base, run: { ...base.run, feePct: base.run.feePct * 2, slippagePct: base.run.slippagePct * 2 } }));
    out.feeStress = f;
    add('Survives double costs', f.totalReturnPct > 0, `With fees and slippage doubled: ${f.totalReturnPct}% return, profit factor ${f.profitFactor ?? '∞'}.`);
  }
  if (opts.monteCarlo) {
    const mc = monteCarlo(sim.trades); out.monteCarlo = mc;
    if (mc) add('Not just lucky ordering', mc.returnP5 > 0, `Shuffling trade order 1,000 times: 5th-percentile return ${mc.returnP5}%, ${mc.probLoss}% of shuffles lose money, worst-case drawdown (95th pct) ${mc.maxDdP95}%.`);
  }
  const s = metrics.summary;
  add('Enough trades', s.trades >= 100, `${s.trades} trades${s.trades < 100 ? ' (aim for 100+)' : ''}.`);
  add('Profit factor above 1.2', s.profitFactor == null || s.profitFactor >= 1.2, `Profit factor ${s.profitFactor ?? '∞'}.`);
  regrade(out);
  return out;
}
/** score and grade from the checks (called again after extra checks are added). */
function regrade(out) {
  const passed = out.checks.filter(c => c.pass).length;
  out.score = `${passed}/${out.checks.length}`;
  out.grade = passed === out.checks.length ? 'robust' : passed >= out.checks.length - 1 ? 'promising' : passed >= Math.ceil(out.checks.length / 2) ? 'weak' : 'fails';
  return out;
}
module.exports = { runValidation, monteCarlo, regrade };
