'use strict';
/** lab/metrics.js — turns simulator output into the numbers and chart series the GUI shows. */

const DAY = 86400e3;
const r2 = x => Math.round(x * 100) / 100;
const monthKey = t => { const d = new Date(t); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); };
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
const std = a => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };

function downsample(t, v, maxPts, pick) {
  const n = t.length; if (n <= maxPts) return t.map((x, i) => [x, v[i]]);
  const out = [], step = n / maxPts;
  for (let b = 0; b < maxPts; b++) {
    const a = Math.floor(b * step), e = Math.min(n, Math.floor((b + 1) * step)) || n;
    let k = e - 1;
    if (pick === 'min') { for (let i = a; i < e; i++) if (v[i] < v[k]) k = i; }
    out.push([t[k], v[k]]);
  }
  return out;
}

function buildMetrics({ trades, equity, config, skipped }) {
  const capital = config.capital;
  const eqT = equity.t, eqV = equity.v;
  const spanStart = eqT.length ? eqT[0] : null, spanEnd = eqT.length ? eqT[eqT.length - 1] : null;
  const days = spanStart == null ? 0 : Math.max(1, (spanEnd - spanStart) / DAY);
  const finalBalance = config.finalBalance;

  // ── drawdown on the full (mark-to-market) curve
  let peak = -Infinity, maxDD = 0, ddStart = null, longestUW = 0, uwStart = null;
  const dd = new Array(eqV.length);
  for (let i = 0; i < eqV.length; i++) {
    if (eqV[i] > peak) { peak = eqV[i]; if (uwStart != null) { longestUW = Math.max(longestUW, eqT[i] - uwStart); uwStart = null; } }
    else if (uwStart == null) uwStart = eqT[i - 1] != null ? eqT[i - 1] : eqT[i];
    dd[i] = peak > 0 ? (eqV[i] - peak) / peak * 100 : 0;
    if (-dd[i] > maxDD) maxDD = -dd[i];
  }
  if (uwStart != null && eqT.length) longestUW = Math.max(longestUW, spanEnd - uwStart);

  // ── daily equity -> sharpe / sortino
  const daily = new Map();
  for (let i = 0; i < eqT.length; i++) daily.set(Math.floor(eqT[i] / DAY), eqV[i]);
  const dKeys = [...daily.keys()].sort((a, b) => a - b);
  const dRets = []; let prev = capital;
  for (const k of dKeys) { const v = daily.get(k); dRets.push(prev > 0 ? v / prev - 1 : 0); prev = v; }
  const sd = std(dRets), dsd = Math.sqrt(mean(dRets.map(x => Math.min(0, x) ** 2)));
  const sharpe = sd > 0 ? mean(dRets) / sd * Math.sqrt(365) : 0;
  const sortino = dsd > 0 ? mean(dRets) / dsd * Math.sqrt(365) : 0;
  const totalRetPct = (finalBalance / capital - 1) * 100;
  const cagr = days >= 30 && finalBalance > 0 ? (Math.pow(finalBalance / capital, 365.25 / days) - 1) * 100 : null;
  const calmar = cagr != null && maxDD > 0 ? cagr / maxDD : null;

  // ── trade stats
  const wins = trades.filter(t => t.pnl > 0), losses = trades.filter(t => t.pnl < 0), flat = trades.length - wins.length - losses.length;
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0), grossLoss = -losses.reduce((s, t) => s + t.pnl, 0);
  const avgWin = wins.length ? grossWin / wins.length : 0, avgLoss = losses.length ? -grossLoss / losses.length : 0;
  const winRate = trades.length ? wins.length / trades.length * 100 : 0;
  const expectancy = trades.length ? (finalBalance - capital) / trades.length : 0;
  let wStreak = 0, lStreak = 0, cw = 0, cl = 0;
  for (const t of trades) { if (t.pnl > 0) { cw++; cl = 0; } else if (t.pnl < 0) { cl++; cw = 0; } else { cw = 0; cl = 0; } wStreak = Math.max(wStreak, cw); lStreak = Math.max(lStreak, cl); }

  // time in market = union of trade intervals
  const iv = trades.map(t => [t.entryT, t.exitT]).sort((a, b) => a[0] - b[0]); let inMkt = 0, curS = null, curE = null;
  for (const [a, b] of iv) { if (curE == null || a > curE) { if (curE != null) inMkt += curE - curS; curS = a; curE = b; } else curE = Math.max(curE, b); }
  if (curE != null) inMkt += curE - curS;

  // ── breakdowns
  const group = (keyFn) => {
    const m = new Map();
    for (const t of trades) {
      const k = keyFn(t); const g = m.get(k) || { key: k, trades: 0, wins: 0, losses: 0, pnl: 0, grossWin: 0, grossLoss: 0 };
      g.trades++; g.pnl += t.pnl; if (t.pnl > 0) { g.wins++; g.grossWin += t.pnl; } else if (t.pnl < 0) { g.losses++; g.grossLoss -= t.pnl; }
      m.set(k, g);
    }
    return [...m.values()].map(g => ({ key: g.key, trades: g.trades, wins: g.wins, losses: g.losses, winRate: r2(g.wins / g.trades * 100), pnl: r2(g.pnl), profitFactor: g.grossLoss > 0 ? r2(g.grossWin / g.grossLoss) : null })).sort((a, b) => b.pnl - a.pnl);
  };

  // ── monthly table (trades attributed to the month they CLOSED; returns from the equity curve)
  const monthly = [];
  if (eqT.length) {
    const first = new Date(spanStart), last = new Date(spanEnd);
    let y = first.getUTCFullYear(), m = first.getUTCMonth();
    const endKey = last.getUTCFullYear() * 12 + last.getUTCMonth();
    const monthEnd = new Map();
    for (let i = 0; i < eqT.length; i++) monthEnd.set(monthKey(eqT[i] - 1), eqV[i]);   // last equity inside the month
    let startEq = capital;
    while (y * 12 + m <= endKey) {
      const key = y + '-' + String(m + 1).padStart(2, '0');
      const closed = trades.filter(t => monthKey(t.exitT - 1) === key), opened = trades.filter(t => monthKey(t.entryT) === key).length;
      const endEq = monthEnd.has(key) ? monthEnd.get(key) : startEq;
      const w = closed.filter(t => t.pnl > 0).length, l = closed.filter(t => t.pnl < 0).length;
      monthly.push({ month: key, trades: closed.length, opened, wins: w, losses: l, winRate: closed.length ? r2(w / closed.length * 100) : null, pnl: r2(closed.reduce((s, t) => s + t.pnl, 0)), returnPct: r2((endEq / startEq - 1) * 100) });
      startEq = endEq; m++; if (m > 11) { m = 0; y++; }
    }
  }
  const activeMonths = monthly.filter(x => x.trades > 0).length;
  const profitableMonths = monthly.filter(x => x.returnPct > 0).length;

  // ── honest warnings
  const warnings = [];
  if (trades.length < 30) warnings.push({ level: 'high', text: `Only ${trades.length} trades — too few to trust win rate or profit factor (aim for 100+).` });
  else if (trades.length < 100) warnings.push({ level: 'mid', text: `${trades.length} trades is a small sample; expect the live result to differ.` });
  const totalPnl = finalBalance - capital;
  if (trades.length >= 5 && totalPnl > 0) { const best = Math.max(...trades.map(t => t.pnl)); if (best / totalPnl > 0.5) warnings.push({ level: 'high', text: `One trade made ${r2(best / totalPnl * 100)}% of all profit — the result depends on a single lucky move.` }); }
  if (days < 90) warnings.push({ level: 'mid', text: `Only ${Math.round(days)} days of data — it has not seen different market regimes.` });
  if (maxDD > 40) warnings.push({ level: 'high', text: `Max drawdown ${r2(maxDD)}% — most people abandon a strategy long before that.` });
  if (trades.some(t => t.reason === 'liquidation')) warnings.push({ level: 'high', text: `${trades.filter(t => t.reason === 'liquidation').length} liquidation(s) — leverage is too high for this strategy.` });
  const openEnd = trades.filter(t => t.open_at_end).length;
  if (openEnd) warnings.push({ level: 'low', text: `${openEnd} trade(s) were still open at the end of the data and were force-closed.` });
  if (skipped && skipped.noCapital > trades.length * 0.5 && skipped.noCapital > 5) warnings.push({ level: 'mid', text: `${skipped.noCapital} signals were skipped because there was no free capital.` });

  const ddSeries = downsample(eqT, dd, 1500, 'min');
  return {
    summary: {
      trades: trades.length, wins: wins.length, losses: losses.length, flat,
      winRate: r2(winRate), profitFactor: grossLoss > 0 ? r2(grossWin / grossLoss) : (grossWin > 0 ? null : 0),
      avgWin: r2(avgWin), avgLoss: r2(avgLoss), expectancy: r2(expectancy),
      avgTradePct: r2(mean(trades.map(t => t.pnlPct))), avgRetPct: r2(mean(trades.map(t => t.retPct))),
      best: trades.length ? r2(Math.max(...trades.map(t => t.pnl))) : 0, worst: trades.length ? r2(Math.min(...trades.map(t => t.pnl))) : 0,
      totalReturnPct: r2(totalRetPct), finalBalance: r2(finalBalance), startBalance: capital, netProfit: r2(finalBalance - capital),
      cagrPct: cagr == null ? null : r2(cagr), maxDrawdownPct: r2(maxDD), longestUnderwaterDays: r2(longestUW / DAY),
      sharpe: r2(sharpe), sortino: r2(sortino), calmar: calmar == null ? null : r2(calmar),
      avgBarsHeld: r2(mean(trades.map(t => t.bars))), timeInMarketPct: spanEnd ? r2(inMkt / (spanEnd - spanStart) * 100) : 0,
      totalFees: r2(trades.reduce((s, t) => s + t.fees, 0)), totalFunding: r2(trades.reduce((s, t) => s + t.funding, 0)),
      maxWinStreak: wStreak, maxLossStreak: lStreak, days: r2(days),
      tradesPerMonth: activeMonths || monthly.length ? r2(trades.length / Math.max(1, monthly.length)) : 0,
      profitableMonths, totalMonths: monthly.length,
      skipped,
    },
    monthly, byPair: group(t => t.pair), byReason: group(t => t.reason), bySide: group(t => t.side),
    curves: { equity: downsample(eqT, eqV, 1500, 'last'), drawdown: ddSeries },
    warnings,
  };
}

module.exports = { buildMetrics, monthKey };
