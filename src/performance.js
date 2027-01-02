'use strict';
/**
 * performance.js — trade result reports by source, coin, hour and exit type
 * (spec §4.7/§7). Pure function over engine ledger rows and fills so it can be
 * tested without the engine or exchange.
 */

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function exitTypeOf(t) {
  const reason = String((t && t.reason) || '').toLowerCase();
  if (reason.includes('time stop')) return 'time_stop';
  if (reason.includes('manual close')) return 'manual';
  if (reason.includes('opposite signal')) return 'opposite_signal';
  if (reason.includes('kill')) return 'kill';
  if (reason.includes('breakeven') || reason.includes('break-even')) return 'breakeven';
  if (reason.includes('tp2')) return 'tp2';
  if (reason.includes('tp1')) return 'tp1';
  if (reason.includes('trail')) return 'trail';
  if (reason.includes('stop')) return 'stop';
  if (reason.includes('take-profit') || reason.includes('take profit')) return 'take_profit';
  const ex = t && t.exit ? t.exit : {};
  if (ex.trail) {
    if (ex.tp2_filled_at) return 'tp2';
    if (ex.tp1_filled_at) return 'tp1';
    return 'trail';
  }
  return t && t.take_profit != null ? 'take_profit' : 'stop';
}

function summarize(rows) {
  const wins = rows.filter(r => r.net > 0);
  const losses = rows.filter(r => r.net < 0);
  const grossWin = wins.reduce((a, r) => a + r.net, 0);
  const grossLoss = Math.abs(losses.reduce((a, r) => a + r.net, 0));
  const totalNet = rows.reduce((a, r) => a + r.net, 0);
  const withR = rows.filter(r => Number.isFinite(r.r));
  return {
    count: rows.length,
    wins: wins.length,
    losses: losses.length,
    winRate: rows.length ? wins.length / rows.length : null,
    totalNet,
    avgNet: rows.length ? totalNet / rows.length : null,
    avgR: withR.length ? withR.reduce((a, r) => a + r.r, 0) / withR.length : null,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? null : 0),
    grossWin,
    grossLoss,
    fees: rows.reduce((a, r) => a + r.fees, 0),
    funding: rows.reduce((a, r) => a + r.funding, 0),
  };
}

function groupBy(rows, keyFn) {
  const map = new Map();
  for (const r of rows) {
    const k = String(keyFn(r));
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  const out = {};
  for (const [k, list] of map) out[k] = summarize(list);
  return out;
}

function maxDrawdown(rows) {
  const sorted = rows.slice().sort((a, b) => (a.closedAt || 0) - (b.closedAt || 0));
  let equity = 0, peak = 0, dd = 0, ddPct = 0;
  for (const r of sorted) {
    equity += r.net;
    if (equity > peak) peak = equity;
    if (peak > 0) {
      const cur = (peak - equity) / peak;
      if (cur > ddPct) ddPct = cur;
    }
    if (peak - equity > dd) dd = peak - equity;
  }
  return { maxDrawdownUsd: dd, maxDrawdownPct: ddPct * 100, cumulativeNet: equity };
}

function computePerformance({ trades = [], fills = [], now = Date.now() } = {}) {
  const closed = (Array.isArray(trades) ? trades : [])
    .filter(t => t && (t.status === 'CLOSED' || (t.closed_at && t.realized_pnl != null)))
    .filter(t => t.status !== 'SHADOW' && t.status !== 'PAPER' && t.source !== 'shadow');
  const fillsByTrade = new Map();
  for (const f of Array.isArray(fills) ? fills : []) {
    if (!f || !f.trade_id) continue;
    const id = String(f.trade_id);
    if (!fillsByTrade.has(id)) fillsByTrade.set(id, []);
    fillsByTrade.get(id).push(f);
  }
  const rows = closed.map(t => {
    const fs = fillsByTrade.get(String(t.id)) || [];
    const fees = fs.reduce((a, f) => a + num(f.fee), 0);
    const funding = fs.reduce((a, f) => a + num(f.funding), 0);
    const qty = num(t.filled_qty != null ? t.filled_qty : t.qty);
    const entry = num(t.avg_fill_price != null ? t.avg_fill_price : t.entry_price);
    const direction = String(t.side || '').toLowerCase() === 'short' ? -1 : 1;
    const gross = t.realized_pnl != null
      ? num(t.realized_pnl)
      : (t.exit_price != null && entry > 0 && qty > 0
        ? (num(t.exit_price) - entry) * direction * qty
        : 0);
    const net = gross - fees + funding;
    const riskUsd = Math.abs(entry - num(t.stop)) * Math.abs(qty);
    const r = riskUsd > 0 ? net / riskUsd : null;
    const closedAt = t.closed_at || t.updated_at || 0;
    return {
      id: t.id, source: t.source || 'unknown', symbol: t.symbol || '?', side: t.side || '?',
      net, gross, fees, funding, riskUsd, r,
      exitType: exitTypeOf(t), closedAt,
      hour: (() => { const d = new Date(closedAt || 0); return String(d.getUTCHours()).padStart(2, '0'); })(),
    };
  }).sort((a, b) => a.closedAt - b.closedAt);
  const dd = maxDrawdown(rows);
  return {
    ok: true,
    generatedAt: typeof now === 'function' ? now() : now,
    overall: { ...summarize(rows), ...dd },
    bySource: groupBy(rows, r => r.source),
    byCoin: groupBy(rows, r => r.symbol),
    byHour: groupBy(rows, r => r.hour),
    byExitType: groupBy(rows, r => r.exitType),
    trades: rows.slice(-200),
  };
}

module.exports = { computePerformance, exitTypeOf, summarize, maxDrawdown };
