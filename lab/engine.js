'use strict';
/**
 * lab/engine.js — event-driven backtest simulator shared by every strategy source
 * (Python files and the visual rule builder both reduce to the same signal arrays).
 *
 * Contract
 *   pair.signals.{enterLong,exitLong,enterShort,exitShort}: Uint8Array(n)
 *     Signal at index i is computed from candle i's CLOSE, so it can only act at the
 *     OPEN of candle i+1. There is no way to trade on the candle that produced the signal.
 *
 * Intrabar order of events inside one candle (conservative):
 *   1. a gap through a level fills at the OPEN (stops and take-profits alike)
 *   2. otherwise stop-loss / trailing / liquidation are assumed to hit BEFORE take-profit / ROI
 *   3. trailing stops use the PREVIOUS candles' peak (the current high only counts for later candles)
 *
 * All percentages (stoploss, takeProfit, roi, trailing) are PRICE moves, not leveraged P&L.
 * P&L on margin = price move x leverage. Fees are charged per side on notional.
 */
const MAINT_MARGIN = 0.005;

function num(v, d) { return typeof v === 'number' && isFinite(v) ? v : d; }

function normalizeStrategy(s = {}) {
  const roi = Array.isArray(s.roi) ? s.roi.slice()
    : s.minimal_roi ? Object.entries(s.minimal_roi).map(([m, p]) => ({ minutes: +m, profit: +p })) : [];
  roi.sort((a, b) => a.minutes - b.minutes);
  const sl = s.stoploss == null ? null : Math.abs(+s.stoploss);        // accept -0.04 or 0.04
  return {
    stoploss: sl && sl > 0 ? sl : null,
    takeProfit: s.takeProfit > 0 ? +s.takeProfit : null,
    roi,
    trailing: s.trailing_stop || s.trailing ? {
      positive: s.trailing_stop_positive != null ? +s.trailing_stop_positive : (s.trailing && s.trailing.positive != null ? +s.trailing.positive : null),
      offset: num(s.trailing_stop_positive_offset, num(s.trailing && s.trailing.offset, 0)),
      onlyOffset: !!(s.trailing_only_offset_is_reached || (s.trailing && s.trailing.onlyOffset)),
    } : null,
    timeExitBars: s.timeExitBars > 0 ? +s.timeExitBars : null,
    useExitSignal: s.use_exit_signal !== false && s.useExitSignal !== false,
    exitProfitOnly: !!(s.exit_profit_only || s.exitProfitOnly),
    canShort: !!(s.can_short || s.canShort),
    startupCandles: Math.max(0, num(s.startup_candle_count, num(s.startupCandles, 0)) | 0),
  };
}

function normalizeRun(r = {}) {
  const run = {
    capital: num(r.capital, 10000),
    stake: r.stake && r.stake.type ? r.stake : { type: 'pct', value: 10 },   // pct of equity | fixed quote | risk pct of equity
    maxOpenTrades: Math.max(1, num(r.maxOpenTrades, 3) | 0),
    feePct: num(r.feePct, 0.05) / 100,
    slippagePct: num(r.slippagePct, 0.02) / 100,
    leverage: Math.max(1, num(r.leverage, 1)),
    funding: r.funding !== false,
    keepOpen: !!r.keepOpen,                 // live/paper replay: leave positions open at the end and report pending orders
    fromMs: r.fromMs == null ? null : +r.fromMs,
    toMs: r.toMs == null ? null : +r.toMs,
  };
  return run;
}

function lowerBound(arr, x) { let a = 0, b = arr.length; while (a < b) { const m = (a + b) >> 1; if (arr[m] < x) a = m + 1; else b = m; } return a; }

/** funding paid (+) / received (-) by a LONG of `qty` between entryT (excl) and exitT (incl). */
function fundingForTrade(funding, data, qty, entryT, exitT) {
  if (!funding || !funding.length) return 0;
  let total = 0;
  let i = lowerBound(funding.map ? funding.map(f => f.t) : [], entryT + 1);
  for (; i < funding.length && funding[i].t <= exitT; i++) {
    const bi = Math.max(0, lowerBound(data.t, funding[i].t + 1) - 1);
    total += qty * data.o[bi] * funding[i].rate;
  }
  return total;
}

/**
 * @param pairs [{ pair, data:{t,o,h,l,c,v}, signals, funding?:[{t,rate}] }]
 * @returns { trades, equity:{t:[],v:[]}, skipped, config }
 */
function simulate({ pairs, strategy, run, tfMs }) {
  const S = normalizeStrategy(strategy), R = normalizeRun(run);
  const tfMin = tfMs / 60000;
  const fundingTs = new Map(pairs.map(p => [p.pair, p.funding && p.funding.length ? p.funding.map(f => f.t) : null]));

  // unified timeline of bar open times inside [fromMs, toMs]
  const tset = new Set();
  for (const p of pairs) for (let i = 0; i < p.data.t.length; i++) {
    const t = p.data.t[i];
    if ((R.fromMs == null || t >= R.fromMs) && (R.toMs == null || t <= R.toMs)) tset.add(t);
  }
  const timeline = [...tset].sort((a, b) => a - b);
  const ptr = new Map(pairs.map(p => [p.pair, R.fromMs == null ? 0 : lowerBound(p.data.t, R.fromMs)]));

  let balance = R.capital;
  const open = new Map();                       // pair -> trade
  const trades = [], skipped = { noCapital: 0, maxOpen: 0 };
  const eqT = [], eqV = [];
  const L = R.leverage;

  const slipBuy = p => p * (1 + R.slippagePct), slipSell = p => p * (1 - R.slippagePct);

  function closeTrade(tr, px, t, reason, marketOrder, barIdx) {
    const dirLong = tr.side === 'long';
    let fill = px;
    if (marketOrder) fill = dirLong ? slipSell(px) : slipBuy(px);
    const grossRet = dirLong ? fill / tr.entry - 1 : 1 - fill / tr.entry;
    let pnl = tr.notional * grossRet;
    const exitFee = tr.qty * fill * R.feePct;
    let funding = 0;
    if (R.funding && fundingTs.get(tr.pair)) {
      const pr = pairs.find(p => p.pair === tr.pair);
      funding = fundingForTrade(pr.funding, pr.data, tr.qty, tr.entryT, t) * (dirLong ? 1 : -1);
    }
    pnl -= exitFee + tr.entryFee + funding;
    if (pnl < -tr.margin) pnl = -tr.margin;                       // cannot lose more than posted margin
    balance += pnl;
    open.delete(tr.pair);
    trades.push({
      pair: tr.pair, side: tr.side, entryT: tr.entryT, exitT: t, entry: tr.entry, exit: fill,
      margin: tr.margin, notional: tr.notional, pnl, pnlPct: pnl / tr.margin * 100, eqRetPct: pnl / tr.equityAtEntry * 100,
      retPct: grossRet * 100, fees: exitFee + tr.entryFee, funding, bars: barIdx - tr.entryIdx, reason,
      mfePct: tr.mfe * 100, maePct: tr.mae * 100,
    });
  }

  function unrealized(tr, px) { return tr.notional * (tr.side === 'long' ? px / tr.entry - 1 : 1 - px / tr.entry); }
  const equityNow = (px) => { let e = balance; for (const tr of open.values()) e += unrealized(tr, px.get(tr.pair) ?? tr.entry); return e; };

  for (const T of timeline) {
    const cur = new Map();                                   // pair -> bar index at this timestamp
    for (const p of pairs) {
      let i = ptr.get(p.pair);
      while (i < p.data.t.length && p.data.t[i] < T) i++;
      ptr.set(p.pair, i);
      if (i < p.data.t.length && p.data.t[i] === T) cur.set(p.pair, i);
    }

    // (a) signal / time exits at this bar's open (signal was produced on the previous bar's close)
    for (const p of pairs) {
      const i = cur.get(p.pair); const tr = open.get(p.pair);
      if (i == null || !tr || i === tr.entryIdx) continue;
      const prev = i - 1; if (prev < 0) continue;
      let exitNow = null;
      const sig = p.signals;
      if (S.useExitSignal) {
        if (tr.side === 'long' && (sig.exitLong[prev] || (S.canShort && sig.enterShort[prev]))) exitNow = 'exit_signal';
        if (tr.side === 'short' && (sig.exitShort[prev] || sig.enterLong[prev])) exitNow = 'exit_signal';
      }
      if (exitNow && S.exitProfitOnly && unrealized(tr, p.data.o[i]) <= 0) exitNow = null;
      if (!exitNow && S.timeExitBars && i - tr.entryIdx >= S.timeExitBars) exitNow = 'time_exit';
      if (exitNow) closeTrade(tr, p.data.o[i], T, exitNow, true, i);
    }

    // (b) entries at this bar's open
    for (const p of pairs) {
      const i = cur.get(p.pair);
      if (i == null || open.has(p.pair)) continue;
      const prev = i - 1; if (prev < Math.max(0, S.startupCandles)) continue;
      if (R.fromMs != null && p.data.t[prev] < R.fromMs && p.data.t[i] < R.fromMs) continue;
      let side = null;
      if (p.signals.enterLong[prev]) side = 'long';
      else if (S.canShort && p.signals.enterShort[prev]) side = 'short';
      if (!side) continue;
      if (open.size >= R.maxOpenTrades) { skipped.maxOpen++; continue; }
      const px = new Map(); for (const q of pairs) { const k = cur.get(q.pair); if (k != null) px.set(q.pair, q.data.o[k]); }
      const equity = equityNow(px);
      const usedMargin = [...open.values()].reduce((a, t) => a + t.margin, 0);
      const free = balance - usedMargin;
      const entry = side === 'long' ? slipBuy(p.data.o[i]) : slipSell(p.data.o[i]);
      let margin;
      if (R.stake.type === 'fixed') margin = R.stake.value;
      else if (R.stake.type === 'risk' && S.stoploss) margin = (equity * R.stake.value / 100) / S.stoploss / L;
      else margin = equity * (R.stake.type === 'pct' ? R.stake.value : 10) / 100;
      if (!(margin > 0) || free < margin * 0.999) { skipped.noCapital++; continue; }
      const notional = margin * L, qty = notional / entry, entryFee = notional * R.feePct;
      open.set(p.pair, { pair: p.pair, side, entry, entryT: T, entryIdx: i, margin, notional, qty, entryFee, equityAtEntry: equity, peak: entry, trough: entry, mfe: 0, mae: 0 });
    }

    // (c) intrabar checks on every open trade
    for (const p of pairs) {
      const i = cur.get(p.pair); const tr = open.get(p.pair);
      if (i == null || !tr) continue;
      const o = p.data.o[i], h = p.data.h[i], l = p.data.l[i];
      const long = tr.side === 'long', E = tr.entry;
      const profitAt = px => long ? px / E - 1 : 1 - px / E;
      // levels (price) -------------------------------------------------------------
      const stops = [];                                         // [price, reason]  - evaluated first
      const fixedStop = S.stoploss ? (long ? E * (1 - S.stoploss) : E * (1 + S.stoploss)) : null;
      let stopLevel = fixedStop, stopReason = 'stop_loss';
      if (S.trailing) {
        const peakProfit = long ? tr.peak / E - 1 : 1 - tr.trough / E;
        const reached = peakProfit >= (S.trailing.offset || 0);
        let dist = null;
        if (S.trailing.positive != null && reached) dist = S.trailing.positive;
        else if (!S.trailing.onlyOffset || reached) dist = S.stoploss != null ? S.stoploss : null;
        if (dist != null) {
          const tl = long ? tr.peak * (1 - dist) : tr.trough * (1 + dist);
          if (stopLevel == null || (long ? tl > stopLevel : tl < stopLevel)) { stopLevel = tl; stopReason = 'trailing_stop'; }
        }
      }
      if (L > 1) {
        const liq = long ? E * (1 - 1 / L + MAINT_MARGIN) : E * (1 + 1 / L - MAINT_MARGIN);
        if (stopLevel == null || (long ? liq > stopLevel : liq < stopLevel)) { stopLevel = liq; stopReason = 'liquidation'; }
      }
      // take-profit candidates (limit orders): explicit TP and ROI table
      const age = (i - tr.entryIdx) * tfMin;
      let target = null, targetReason = 'take_profit';
      const cand = [];
      if (S.takeProfit) cand.push([long ? E * (1 + S.takeProfit) : E * (1 - S.takeProfit), 'take_profit']);
      if (S.roi.length) { let thr = null; for (const r of S.roi) if (r.minutes <= age) thr = r.profit; if (thr != null) cand.push([long ? E * (1 + thr) : E * (1 - thr), 'roi']); }
      for (const c of cand) if (target == null || (long ? c[0] < target : c[0] > target)) { target = c[0]; targetReason = c[1]; }

      let done = false;
      // 1) gaps at the open
      if (stopLevel != null && (long ? o <= stopLevel : o >= stopLevel)) { closeTrade(tr, o, T + tfMs, stopReason, true, i); done = true; }
      else if (target != null && (long ? o >= target : o <= target)) { closeTrade(tr, o, T + tfMs, targetReason, false, i); done = true; }
      // 2) stop before target inside the same candle
      if (!done && stopLevel != null && (long ? l <= stopLevel : h >= stopLevel)) { closeTrade(tr, stopLevel, T + tfMs, stopReason, true, i); done = true; }
      if (!done && target != null && (long ? h >= target : l <= target)) { closeTrade(tr, target, T + tfMs, targetReason, false, i); done = true; }
      if (!done) {
        if (long) { if (h > tr.peak) tr.peak = h; tr.mfe = Math.max(tr.mfe, h / E - 1); tr.mae = Math.min(tr.mae, l / E - 1); }
        else { if (l < tr.trough) tr.trough = l; tr.mfe = Math.max(tr.mfe, 1 - l / E); tr.mae = Math.min(tr.mae, 1 - h / E); }
      }
    }

    // (d) mark-to-market at the bar's close
    const cl = new Map(); for (const p of pairs) { const k = cur.get(p.pair); if (k != null) cl.set(p.pair, p.data.c[k]); }
    eqT.push(T + tfMs); eqV.push(equityNow(cl));
  }

  let openOut = null, pendingOut = null;
  if (R.keepOpen) {
    // paper/live replay: nothing is force-closed. Report what would happen at the NEXT bar's open.
    pendingOut = []; openOut = [];
    for (const p of pairs) {
      let last = p.data.t.length - 1; if (R.toMs != null) last = Math.max(0, lowerBound(p.data.t, R.toMs + 1) - 1);
      const tr = open.get(p.pair), sg = p.signals;
      if (tr) {
        const px = p.data.c[last];
        openOut.push({ pair: tr.pair, side: tr.side, entryT: tr.entryT, entry: tr.entry, qty: tr.qty, margin: tr.margin, notional: tr.notional, lastPrice: px, unrealizedPnl: unrealized(tr, px), peak: tr.peak, trough: tr.trough });
        const ex = tr.side === 'long' ? (sg.exitLong[last] || (S.canShort && sg.enterShort[last])) : (sg.exitShort[last] || sg.enterLong[last]);
        if (S.useExitSignal && ex) pendingOut.push({ pair: p.pair, action: 'exit', side: tr.side, signalT: p.data.t[last], refPrice: px });
      } else if (last >= Math.max(0, S.startupCandles)) {
        const side = sg.enterLong[last] ? 'long' : (S.canShort && sg.enterShort[last]) ? 'short' : null;
        if (side) pendingOut.push({ pair: p.pair, action: 'enter', side, signalT: p.data.t[last], refPrice: p.data.c[last] });
      }
    }
  }
  // force-close anything still open at the last available close (flagged so it is visible)
  for (const tr of R.keepOpen ? [] : [...open.values()]) {
    const p = pairs.find(q => q.pair === tr.pair);
    let last = p.data.t.length - 1;
    if (R.toMs != null) last = Math.max(0, lowerBound(p.data.t, R.toMs + 1) - 1);
    closeTrade(tr, p.data.c[last], p.data.t[last] + tfMs, 'end_of_data', true, last);
    trades[trades.length - 1].open_at_end = true;
    if (eqV.length) eqV[eqV.length - 1] = balance;
  }
  trades.sort((a, b) => a.exitT - b.exitT);
  return { trades, equity: { t: eqT, v: eqV }, skipped, open: openOut, pending: pendingOut, config: { strategy: S, run: R, tfMs, capital: R.capital, finalBalance: balance } };
}

/**
 * Lookahead guard. `generate(data) -> signals` is run on the full series and on truncated
 * prefixes; a causal strategy produces the same signal at index j no matter how much data
 * after j exists. Any difference means the strategy peeked at the future (e.g. shift(-1)).
 */
function lookaheadCheck(generate, data, { cuts = [0.4, 0.6, 0.8], keys = ['enterLong', 'exitLong', 'enterShort', 'exitShort'] } = {}) {
  const n = data.t.length;
  const full = generate(data);
  const slice = k => ({ t: data.t.slice(0, k), o: data.o.slice(0, k), h: data.h.slice(0, k), l: data.l.slice(0, k), c: data.c.slice(0, k), v: data.v.slice(0, k) });
  const problems = [];
  for (const frac of cuts) {
    const k = Math.floor(n * frac); if (k < 50) continue;
    const part = generate(slice(k));
    for (const key of keys) {
      let diffs = 0, first = -1;
      for (let j = 0; j < k; j++) if ((full[key][j] | 0) !== (part[key][j] | 0)) { diffs++; if (first < 0) first = j; }
      if (diffs) problems.push({ key, cutAt: k, differingBars: diffs, firstBar: first });
    }
  }
  return { ok: problems.length === 0, problems };
}

module.exports = { simulate, lookaheadCheck, normalizeStrategy, normalizeRun };
