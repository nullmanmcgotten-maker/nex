'use strict';
/**
 * lab/portfolio.js — strategies that cannot be judged one pair at a time.
 *
 *  ranking  (S4)  Every N days rank all chosen pairs by their trailing return; long the top K, short the bottom K,
 *                 equal notional per leg, hold until the pair leaves its basket at the next rebalance.
 *  carry    (S6)  Market-neutral funding carry: long spot + short perp on one pair while the trailing average funding
 *                 is high; income = funding received, costs = 4 fee legs, risk = basis drift (tracked, not hidden).
 *
 * Both produce the same `{ trades, equity, skipped, config }` shape as engine.simulate(), so metrics, validation
 * and the report work unchanged. Timing rule is the same as everywhere else: decide on candle CLOSE, fill at the next OPEN.
 */
const { normalizeRun } = require('./engine');

const DAY = 86400e3, MONDAY0 = Date.UTC(1970, 0, 5);
const num = (v, d) => (v == null || v === '' || !isFinite(+v) ? d : +v);
const lowerBound = (arr, x) => { let a = 0, b = arr.length; while (a < b) { const m = (a + b) >> 1; if (arr[m] < x) a = m + 1; else b = m; } return a; };

function normalizeRanking(p = {}) {
  return {
    lookbackDays: Math.max(1, num(p.lookbackDays, 30)), rebalanceDays: Math.max(1, num(p.rebalanceDays, 7)),
    topN: Math.max(0, num(p.topN, 5) | 0), bottomN: Math.max(0, num(p.bottomN, 5) | 0),
    legPct: Math.min(100, Math.max(0.1, num(p.legPct, 10))), stoploss: Math.abs(num(p.stoploss, 0)) / 100,
  };
}
function normalizeCarry(p = {}) {
  return {
    avgDays: Math.max(1, num(p.avgDays, 7)), openAbove: num(p.openAbove, 0.0001), closeBelow: num(p.closeBelow, 0),
    maxHoldDays: Math.max(1, num(p.maxHoldDays, 30)), sizePct: Math.min(100, Math.max(1, num(p.sizePct, 50))),
  };
}

/** funding paid (+) / received (-) by a LONG of `qty` between entryT (excl) and exitT (incl). */
function fundingBetween(fund, data, qty, entryT, exitT) {
  if (!fund || !fund.t.length) return 0;
  let total = 0;
  for (let i = lowerBound(fund.t, entryT + 1); i < fund.t.length && fund.t[i] <= exitT; i++) {
    const bi = Math.max(0, lowerBound(data.t, fund.t[i] + 1) - 1);
    total += qty * data.o[bi] * fund.rate[i];
  }
  return total;
}
const fundArrays = f => ({ t: (f || []).map(x => x.t), rate: (f || []).map(x => x.rate) });

// ─────────────────────────────────────────────────────────── ranking
function simulateRanking({ pairs, strategy, run, tfMs }) {
  const P = normalizeRanking(strategy), R = normalizeRun(run);
  const LB = Math.max(1, Math.round(P.lookbackDays * DAY / tfMs)), period = P.rebalanceDays * DAY;
  const slipBuy = p => p * (1 + R.slippagePct), slipSell = p => p * (1 - R.slippagePct);
  const fund = new Map(pairs.map(p => [p.pair, fundArrays(p.funding)]));
  const tset = new Set();
  for (const p of pairs) for (const t of p.data.t) if ((R.fromMs == null || t >= R.fromMs) && (R.toMs == null || t <= R.toMs)) tset.add(t);
  const timeline = [...tset].sort((a, b) => a - b);
  const idxOf = new Map(pairs.map(p => [p.pair, new Map(Array.from(p.data.t, (t, i) => [t, i]))]));   // t -> bar index
  const byName = new Map(pairs.map(p => [p.pair, p]));

  let balance = R.capital, lastPeriod = null;
  const open = new Map(), trades = [], skipped = { noCapital: 0, maxOpen: 0 }, eqT = [], eqV = [];
  const px = (name, field, T) => { const i = idxOf.get(name).get(T); return i == null ? null : byName.get(name).data[field][i]; };
  const mark = T => { let e = balance; for (const tr of open.values()) { const c = px(tr.pair, 'c', T) ?? tr.lastPx; tr.lastPx = c; e += tr.notional * (tr.side === 'long' ? c / tr.entry - 1 : 1 - c / tr.entry); } return e; };

  function close(tr, price, T, reason, market, barT) {
    const long = tr.side === 'long', fill = market ? (long ? slipSell(price) : slipBuy(price)) : price;
    const gross = long ? fill / tr.entry - 1 : 1 - fill / tr.entry;
    const exitFee = tr.qty * fill * R.feePct;
    let funding = 0;
    if (R.funding) funding = fundingBetween(fund.get(tr.pair), byName.get(tr.pair).data, tr.qty, tr.entryT, T) * (long ? 1 : -1);
    let pnl = tr.notional * gross - exitFee - tr.entryFee - funding;
    if (pnl < -tr.margin) pnl = -tr.margin;
    balance += pnl; open.delete(tr.pair);
    trades.push({ pair: tr.pair, side: tr.side, entryT: tr.entryT, exitT: T, entry: tr.entry, exit: fill, margin: tr.margin, notional: tr.notional, pnl, pnlPct: pnl / tr.margin * 100,
      eqRetPct: pnl / tr.equityAtEntry * 100, retPct: gross * 100, fees: exitFee + tr.entryFee, funding, bars: Math.round((barT - tr.entryT) / tfMs), reason, mfePct: 0, maePct: 0 });
  }

  for (const T of timeline) {
    const per = Math.floor((T - MONDAY0) / period);
    if (lastPeriod == null) lastPeriod = per - 1;
    if (per !== lastPeriod) {                       // first candle of a new rebalance period
      lastPeriod = per;
      const ranks = [];
      for (const p of pairs) {
        const i = idxOf.get(p.pair).get(T); if (i == null || i - 1 - LB < 0) continue;
        if (p.data.t[i - 1] !== T - tfMs) continue;               // need the candle that just closed
        ranks.push({ pair: p.pair, ret: p.data.c[i - 1] / p.data.c[i - 1 - LB] - 1 });
      }
      if (ranks.length >= Math.max(1, P.topN + P.bottomN)) {
        ranks.sort((a, b) => b.ret - a.ret);
        const want = new Map();
        ranks.slice(0, P.topN).forEach(r => want.set(r.pair, 'long'));
        if (P.bottomN) ranks.slice(-P.bottomN).forEach(r => { if (!want.has(r.pair)) want.set(r.pair, 'short'); });
        for (const tr of [...open.values()]) if (want.get(tr.pair) !== tr.side) close(tr, px(tr.pair, 'o', T) ?? tr.lastPx, T, 'rebalance', true, T);
        const eq = mark(T);
        for (const [name, side] of want) {
          if (open.has(name)) continue;
          const o = px(name, 'o', T); if (o == null) continue;
          const notional = eq * P.legPct / 100;
          const used = [...open.values()].reduce((s, t) => s + t.margin, 0);
          if (balance - used < notional) { skipped.noCapital++; continue; }
          const entry = side === 'long' ? slipBuy(o) : slipSell(o), qty = notional / entry;
          open.set(name, { pair: name, side, entryT: T, entry, qty, notional, margin: notional, entryFee: qty * entry * R.feePct, equityAtEntry: eq, lastPx: o });
        }
      }
    }
    if (P.stoploss > 0) {
      for (const tr of [...open.values()]) {
        const i = idxOf.get(tr.pair).get(T); if (i == null) continue;
        const d = byName.get(tr.pair).data, long = tr.side === 'long', lvl = long ? tr.entry * (1 - P.stoploss) : tr.entry * (1 + P.stoploss);
        if (long ? d.l[i] <= lvl : d.h[i] >= lvl) close(tr, lvl, T + tfMs, 'stop_loss', true, T);
      }
    }
    eqT.push(T + tfMs); eqV.push(mark(T));
  }
  for (const tr of [...open.values()]) {
    const d = byName.get(tr.pair).data, j = d.t.length - 1;
    close(tr, d.c[j], d.t[j] + tfMs, 'end_of_data', true, d.t[j]); trades[trades.length - 1].open_at_end = true;
    if (eqV.length) eqV[eqV.length - 1] = balance;
  }
  trades.sort((a, b) => a.exitT - b.exitT);
  return { trades, equity: { t: eqT, v: eqV }, skipped, config: { strategy: P, run: R, tfMs, capital: R.capital, finalBalance: balance } };
}

// ─────────────────────────────────────────────────────────── carry
/** pairs[0] = { pair, data (perp candles), spot (spot candles, same symbol), funding }. */
function simulateCarry({ pairs, strategy, run, tfMs }) {
  const P = normalizeCarry(strategy), R = normalizeRun(run);
  const p0 = pairs[0], perp = p0.data, spot = p0.spot;
  if (!spot || !spot.t.length) throw new Error('Funding carry needs SPOT candles for the same pair (download the spot market too).');
  const fund = fundArrays(p0.funding);
  if (!fund.t.length) throw new Error('Funding carry needs funding history (perp download includes it on Binance and Bybit).');
  const spotIdx = new Map(Array.from(spot.t, (t, i) => [t, i]));
  const slipBuy = p => p * (1 + R.slippagePct), slipSell = p => p * (1 - R.slippagePct);
  const avgAt = T => {                                  // average of funding prints in the trailing window ending at T
    const hi = lowerBound(fund.t, T + 1), lo = lowerBound(fund.t, T - P.avgDays * DAY + 1);
    if (hi - lo < Math.max(3, P.avgDays)) return null;  // not enough history yet
    let s = 0; for (let i = lo; i < hi; i++) s += fund.rate[i]; return s / (hi - lo);
  };
  let balance = R.capital, pos = null, pending = null, pendingReason = null;
  const trades = [], eqT = [], eqV = [], skipped = { noCapital: 0, maxOpen: 0 };
  const inWin = T => (R.fromMs == null || T >= R.fromMs) && (R.toMs == null || T <= R.toMs);
  const n = perp.t.length;

  const closePos = (T, i, si, reason) => {
    const sOut = slipSell(spot.o[si]), pOut = slipBuy(perp.o[i]);
    const spotPnl = pos.qty * (sOut - pos.spotEntry), perpPnl = pos.qty * (pos.perpEntry - pOut);
    let funding = 0; for (let k = lowerBound(fund.t, pos.entryT + 1); k < fund.t.length && fund.t[k] <= T; k++) funding += -pos.qty * perp.o[Math.max(0, lowerBound(perp.t, fund.t[k] + 1) - 1)] * fund.rate[k];
    // `funding` is negative when received (same sign convention as the single-pair engine: + = paid by a long)
    const fees = pos.entryFees + pos.qty * (sOut + pOut) * R.feePct;
    const pnl = spotPnl + perpPnl - funding - fees;
    balance += pnl;
    trades.push({ pair: p0.pair, side: 'carry', entryT: pos.entryT, exitT: T, entry: pos.spotEntry, exit: sOut, margin: pos.capitalUsed, notional: pos.notional, pnl, pnlPct: pnl / pos.capitalUsed * 100,
      eqRetPct: pnl / pos.equityAtEntry * 100, retPct: (spotPnl + perpPnl) / pos.notional * 100, fees, funding, bars: Math.round((T - pos.entryT) / tfMs), reason, mfePct: 0, maePct: 0,
      basisPnl: spotPnl + perpPnl, fundingIncome: -funding });
    pos = null;
  };

  for (let i = 0; i < n; i++) {
    const T = perp.t[i]; if (!inWin(T)) continue;
    const si = spotIdx.get(T);
    if (si != null && pending) {                           // decision from the previous close executes at this open
      if (pending === 'open' && !pos) {
        const eq = balance, notional = eq * P.sizePct / 100 / 2;          // half the stake buys spot, half is perp margin (1x)
        const sIn = slipBuy(spot.o[si]), pIn = slipSell(perp.o[i]), qty = notional / sIn;
        pos = { entryT: T, qty, notional, capitalUsed: notional * 2, spotEntry: sIn, perpEntry: pIn, entryFees: qty * (sIn + pIn) * R.feePct, equityAtEntry: eq };
      } else if (pending === 'close' && pos) closePos(T, i, si, pendingReason);
      pending = null;
    }
    if (i > 0) {                                           // decide on the candle that just closed
      const a = avgAt(T);
      if (!pos && a != null && a > P.openAbove) { pending = 'open'; }
      if (pos) {
        const age = T - pos.entryT;
        if (age >= P.maxHoldDays * DAY) { pending = 'close'; pendingReason = 'max_hold'; }
        else if (a != null && a < P.closeBelow) { pending = 'close'; pendingReason = 'funding_faded'; }
      }
    }
    // mark-to-market at this candle's close (basis P&L only; funding is booked at close of the hedge)
    let eq = balance;
    if (pos && si != null) eq += pos.qty * (spot.c[si] - pos.spotEntry) + pos.qty * (pos.perpEntry - perp.c[i]);
    eqT.push(T + tfMs); eqV.push(eq);
  }
  if (pos) { const j = n - 1, sj = spotIdx.get(perp.t[j]) ?? spot.t.length - 1; closePos(perp.t[j] + tfMs, j, sj, 'end_of_data'); trades[trades.length - 1].open_at_end = true; if (eqV.length) eqV[eqV.length - 1] = balance; }
  return { trades, equity: { t: eqT, v: eqV }, skipped, config: { strategy: P, run: R, tfMs, capital: R.capital, finalBalance: balance } };
}

/** Carry over several pairs: capital is split equally, each pair is hedged on its own, curves are summed. */
function simulateCarryMany({ pairs, strategy, run, tfMs }) {
  const R = normalizeRun(run), per = R.capital / pairs.length;
  const sims = pairs.map(p => simulateCarry({ pairs: [p], strategy, run: { ...run, capital: per }, tfMs }));
  if (sims.length === 1) return sims[0];
  const ts = new Set(); sims.forEach(s => s.equity.t.forEach(t => ts.add(t)));
  const timeline = [...ts].sort((a, b) => a - b), ptr = sims.map(() => 0), last = sims.map(() => per), v = [];
  for (const T of timeline) { let tot = 0; sims.forEach((s, k) => { while (ptr[k] < s.equity.t.length && s.equity.t[ptr[k]] <= T) last[k] = s.equity.v[ptr[k]++]; tot += last[k]; }); v.push(tot); }
  const trades = sims.flatMap(s => s.trades).sort((a, b) => a.exitT - b.exitT);
  return { trades, equity: { t: timeline, v }, skipped: { noCapital: 0, maxOpen: 0 }, config: { strategy: sims[0].config.strategy, run: R, tfMs, capital: R.capital, finalBalance: sims.reduce((s, x) => s + x.config.finalBalance, 0) } };
}

module.exports = { simulateRanking, simulateCarry, simulateCarryMany, normalizeRanking, normalizeCarry };
