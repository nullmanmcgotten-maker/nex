'use strict';
// Outcome storage and resolution (task T4): every logged signal gets an outcome,
// including skipped ones, so source/setup grades come from results, not wording.
//
// Resolution follows the real order plan instead of optimistic shortcuts:
//   - market entries fill on the first candle; limit entries only fill if the
//     market actually traded through the limit price (otherwise `unfilled`, 0R),
//   - tiered plans split TP1 / TP2 / trailing runner (planner default 40/30/30),
//     move the stop to the fee-aware break-even after TP1, and trail the runner
//     after TP2 with the same ATR/pct/swing distance as the engine,
//   - costs are the real per-side fee + slippage rates from the plan/engine
//     defaults (0.05% each per side), charged on entry and on every exit notional.
const fs = require('fs');
const path = require('path');

const TF_MS = {
  '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
  '1h': 3_600_000, '2h': 7_200_000, '4h': 14_400_000, '6h': 21_600_000,
  '8h': 28_800_000, '12h': 43_200_000, '1d': 86_400_000,
};
const DEFAULT_FEE_RATE = 0.0005;
const DEFAULT_SLIPPAGE_RATE = 0.0005;
const DEFAULT_SPLIT = [40, 30, 30];
const DEFAULT_TRAIL_ATR_MULT = 1.5;

function round(v, dp = 8) {
  if (!Number.isFinite(v)) return v;
  const p = Math.pow(10, dp);
  return Math.round(v * p) / p;
}
function finiteNonNeg(v, fallback) {
  const x = Number(v);
  return v != null && v !== '' && Number.isFinite(x) && x >= 0 ? x : fallback;
}
function validSplit(split) {
  if (!Array.isArray(split) || split.length !== 3) return null;
  const arr = split.map(Number);
  if (arr.some(x => !Number.isFinite(x) || x <= 0)) return null;
  if (Math.abs(arr.reduce((a, b) => a + b, 0) - 100) > 1e-6) return null;
  return arr;
}

function createOutcomeStore(file) {
  if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
  const rows = [];
  if (file && fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      try { if (line) rows.push(JSON.parse(line)); } catch (_) { /* half-written line */ }
    }
  }
  const done = new Set(rows.map(r => r.id));
  return {
    rows,
    has: id => done.has(id),
    get: id => rows.find(r => r.id === id) || null,
    add(row) {
      if (!row || !row.id || done.has(row.id)) return false;
      if (file) fs.appendFileSync(file, JSON.stringify(row) + '\n');
      rows.push(row); done.add(row.id);
      return true;
    },
  };
}

function atr14(candles) {
  if (!Array.isArray(candles) || candles.length < 15) return null;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h = Number(candles[i].h), l = Number(candles[i].l), pc = Number(candles[i - 1].c);
    if (![h, l, pc].every(Number.isFinite)) continue;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  if (trs.length < 14) return null;
  const last = trs.slice(-14);
  return last.reduce((a, b) => a + b, 0) / last.length;
}

function extractTargets(row) {
  const raw = Array.isArray(row.targets) ? row.targets : [];
  const out = [];
  for (const t of raw) {
    if (t && typeof t === 'object') {
      const p = Number(t.price);
      if (Number.isFinite(p) && p > 0) out.push(p);
    } else {
      const p = Number(t);
      if (Number.isFinite(p) && p > 0) out.push(p);
    }
  }
  return out;
}

function entryTypeOf(row) {
  const explicit = String(row.entryType || (row.entry && typeof row.entry === 'object' ? row.entry.type : row.entry?.type) || '').toLowerCase();
  if (explicit === 'limit' || explicit === 'market') return explicit;
  // Legacy journal rows: Telegram calls are limit orders at the gate's entry;
  // scanner/pattern/planner signals default to market entries.
  return String(row.source || '').startsWith('telegram') ? 'limit' : 'market';
}

function levelsFor(row, candles, opts = {}) {
  const side = String(row.side || '').toLowerCase();
  const d = side === 'long' ? 1 : side === 'short' ? -1 : 0;
  const entry = Number(row.entry != null ? row.entry : row.price);
  if (!d || !(entry > 0)) return null;
  let stop = Number(row.stop);
  const targets = extractTargets(row);
  let target = targets[0];
  const refAt = Number(row.candleTime) > 0 ? Number(row.candleTime) : Number(row.createdAt || 0);
  const before = (Array.isArray(candles) ? candles : []).filter(c => Number(c.t) <= refAt);
  const atr = atr14(before.length >= 15 ? before : candles);
  if (!(stop > 0) || (d > 0 ? stop >= entry : stop <= entry)) {
    const dist = atr ? atr * 1.5 : entry * 0.02;
    stop = entry - d * dist;
  }
  const risk = Math.abs(entry - stop);
  if (!(risk > 0)) return null;
  if (!(target > 0) || (d > 0 ? target <= entry : target >= entry)) target = entry + d * risk * 2;
  if (!(Math.abs(target - entry) > 0)) return null;

  const entryType = entryTypeOf(row);
  const feeRate = finiteNonNeg(row.feeRate, finiteNonNeg(opts.feeRate, DEFAULT_FEE_RATE));
  const slippageRate = finiteNonNeg(row.slippageRate, finiteNonNeg(opts.slippageRate, DEFAULT_SLIPPAGE_RATE));
  const costRate = feeRate + slippageRate;
  const roundTripRate = costRate * 2;
  // Fee-aware break-even stop used by the engine after TP1.
  const be = entry * (1 + d * roundTripRate);

  const trailObj = row.trail && typeof row.trail === 'object' ? row.trail : {};
  const explicitTrail = row.trailEnabled !== undefined
    ? !!row.trailEnabled
    : (trailObj.enabled !== undefined ? !!trailObj.enabled : undefined);
  const single = row.exitPlan === 'single' || explicitTrail === false || targets.length < 2;
  const sentTarget = Number(row.takeProfit);
  let planTargets;
  let split;
  let trailEnabled;
  if (single) {
    let tp = sentTarget > 0 && (d > 0 ? sentTarget > entry : sentTarget < entry) ? sentTarget : targets[0];
    if (!(tp > 0) || (d > 0 ? tp <= entry : tp >= entry)) tp = entry + d * risk * 2;
    planTargets = [tp];
    split = [100];
    trailEnabled = false;
  } else {
    planTargets = targets.slice();
    split = validSplit(row.split) || validSplit(trailObj.split) || DEFAULT_SPLIT.slice();
    trailEnabled = true;
  }
  // Sanitise TP order on the profit side (nearest first).
  const profitTargets = planTargets.filter(t => Number.isFinite(t) && (d > 0 ? t > entry : t < entry));
  if (profitTargets.length !== planTargets.length) {
    planTargets = profitTargets;
    if (!planTargets.length) planTargets = [entry + d * risk * 2];
    if (planTargets.length < 2) { split = [100]; trailEnabled = false; }
  }
  if (trailEnabled && planTargets.length >= 2) {
    const a = planTargets[0], b = planTargets[1];
    if (d > 0 ? a > b : a < b) { planTargets[0] = b; planTargets[1] = a; }
  }

  const trailMode = ['atr', 'pct', 'swing'].includes(row.trailMode) ? row.trailMode
    : (['atr', 'pct', 'swing'].includes(trailObj.mode) ? trailObj.mode : 'atr');
  const trailAtrMultRaw = Number(row.trailAtrMult != null ? row.trailAtrMult : trailObj.atrMult);
  const trailAtrMult = Number.isFinite(trailAtrMultRaw) && trailAtrMultRaw > 0 ? trailAtrMultRaw : DEFAULT_TRAIL_ATR_MULT;
  const trailAtrRaw = Number(row.atr != null ? row.atr : (row.trailAtr != null ? row.trailAtr : trailObj.atr));
  const trailAtr = Number.isFinite(trailAtrRaw) && trailAtrRaw > 0 ? trailAtrRaw : atr;
  const pctRaw = Number(row.trailPct != null ? row.trailPct : trailObj.pct);
  const trailPct = Number.isFinite(pctRaw) && pctRaw > 0 ? pctRaw : null;
  const swingRaw = Number(row.trailSwingStep != null ? row.trailSwingStep : trailObj.swingStep);
  const trailSwingStep = Number.isFinite(swingRaw) && swingRaw > 0 ? swingRaw : null;

  return {
    side, entry, stop, target: planTargets[0], targets: planTargets, risk,
    rewardR: Math.abs(planTargets[0] - entry) / risk,
    entryType, exitPlan: trailEnabled ? 'tiered' : 'single',
    split, trailEnabled, trailMode, trailAtr, trailAtrMult, trailPct, trailSwingStep,
    feeRate, slippageRate, costRate, roundTripRate, be,
  };
}

function trailDistance(levels, watermark) {
  if (levels.trailMode === 'atr') {
    if (levels.trailAtr > 0 && levels.trailAtrMult > 0) return levels.trailAtr * levels.trailAtrMult;
  } else if (levels.trailMode === 'pct') {
    if (levels.trailPct > 0) return watermark * levels.trailPct / 100;
  } else if (levels.trailMode === 'swing') {
    if (levels.trailSwingStep > 0) return levels.trailSwingStep;
  }
  return 0;
}

/** Simulate a signal against candles after its close. Returns null while unresolved. */
function simulateLevels(levels, after, nowMs, refAt, maxAgeMs) {
  const d = levels.side === 'long' ? 1 : -1;
  const { entry, risk, split, targets } = levels;
  const validAfter = (Array.isArray(after) ? after : []).filter(c =>
    c && Number.isFinite(Number(c.h)) && Number.isFinite(Number(c.l)) &&
    Number(c.h) > 0 && Number(c.l) > 0 && Number.isFinite(Number(c.c)));
  if (!validAfter.length) return null;

  let filled = levels.entryType === 'market';
  let sawCandle = false;
  const state = {
    remaining: 1, tp1Done: false, tp2Done: false,
    stop: levels.stop, watermark: null, trailActive: false, exits: [],
  };
  const exitTranche = (price, frac, reason) => {
    if (!(frac > 0) || !(state.remaining > 1e-12)) return;
    const f = Math.min(frac, state.remaining);
    state.exits.push({ reason, price, frac: f });
    state.remaining = Math.max(0, state.remaining - f);
    if (state.remaining < 1e-9) state.remaining = 0;
  };
  const stopReason = () => state.tp2Done ? 'trail_stop' : (state.tp1Done ? 'break_even' : 'stop');
  const improveStop = (candidate) => {
    if (!Number.isFinite(candidate) || !(candidate > 0)) return;
    if (d > 0 ? candidate > state.stop : candidate < state.stop) state.stop = candidate;
  };
  const hitStop = (c) => d > 0 ? Number(c.l) <= state.stop : Number(c.h) >= state.stop;
  const hitPrice = (c, px) => d > 0 ? Number(c.h) >= px : Number(c.l) <= px;
  const trailStop = (watermark) => {
    const dist = trailDistance(levels, watermark);
    if (!(dist > 0)) return null;
    const raw = watermark - d * dist;
    return d > 0 ? Math.max(raw, levels.be) : Math.min(raw, levels.be);
  };

  let finalReason = null;
  for (const c of validAfter) {
    sawCandle = true;
    if (!filled) {
      if (levels.entryType === 'market') filled = true;
      else {
        // Limit entry: long buys at limit when low trades through; short sells at limit when high trades through.
        const reached = d > 0 ? Number(c.l) <= entry : Number(c.h) >= entry;
        if (!reached) continue;
        filled = true;
      }
    }
    if (state.trailActive && state.remaining > 0) {
      const w = d > 0
        ? Math.max(state.watermark != null ? state.watermark : entry, Number(c.h))
        : Math.min(state.watermark != null ? state.watermark : entry, Number(c.l));
      state.watermark = w;
      const ts = trailStop(w);
      if (ts != null) improveStop(ts);
      if (hitStop(c)) {
        exitTranche(state.stop, state.remaining, 'trail_stop');
        finalReason = 'trail_stop';
        break;
      }
      continue;
    }
    // Stop is assumed before targets when both are touched in the same candle.
    if (hitStop(c)) {
      const reason = stopReason();
      exitTranche(state.stop, state.remaining, reason);
      finalReason = reason;
      break;
    }
    if (!levels.trailEnabled) {
      if (hitPrice(c, targets[0])) {
        exitTranche(targets[0], state.remaining, 'tp');
        finalReason = 'tp';
        break;
      }
      continue;
    }
    // TP1 partial -> fee-aware break-even on the rest. The new stop applies from
    // the next candle; the fill candle's low may predate the target touch.
    if (!state.tp1Done && hitPrice(c, targets[0])) {
      exitTranche(targets[0], split[0] / 100, 'tp1');
      state.tp1Done = true;
      improveStop(levels.be);
      if (!(state.remaining > 0)) { finalReason = 'tp1'; break; }
    }
    // TP2 partial -> start trailing the runner (trail active from the next candle).
    if (state.tp1Done && !state.tp2Done && hitPrice(c, targets[1])) {
      exitTranche(targets[1], split[1] / 100, 'tp2');
      state.tp2Done = true;
      state.watermark = targets[1];
      if (!(state.remaining > 0)) { finalReason = 'tp2'; break; }
      const ts = trailStop(state.watermark);
      if (ts != null) improveStop(ts);
      state.trailActive = true;
    }
  }

  if (!finalReason) {
    const age = nowMs - refAt;
    if (!(age > maxAgeMs) || !sawCandle) return null;
    if (!filled) {
      return { filled: false, exit: 'unfilled', exits: [], r: 0, feesR: 0, exitPrice: null };
    }
    const last = validAfter[validAfter.length - 1];
    const px = Number(last.c);
    if (!(px > 0)) return null;
    if (state.remaining > 0) exitTranche(px, state.remaining, 'expired');
    finalReason = 'expired';
  }

  const grossR = state.exits.reduce((s, x) => s + (d * (x.price - entry) / risk) * x.frac, 0);
  // Entry fee + slippage on the full filled quantity, exit fee + slippage on each exit notional.
  const entryCostR = filled ? (entry * levels.costRate) / risk : 0;
  const exitCostR = state.exits.reduce((s, x) => s + (x.price * levels.costRate * x.frac) / risk, 0);
  const feesR = entryCostR + exitCostR;
  const netR = filled ? grossR - feesR : 0;
  return {
    filled,
    exit: finalReason,
    exits: state.exits.map(x => ({
      reason: x.reason, price: round(x.price, 8), pct: round(x.frac * 100, 4),
      r: round((d * (x.price - entry) / risk) * x.frac, 6),
    })),
    exitPrice: state.exits.length ? round(state.exits[state.exits.length - 1].price, 8) : null,
    grossR: round(grossR, 6),
    feesR: round(feesR, 6),
    r: round(netR, 4),
  };
}

/**
 * Resolve logged signals against closed candles from the local NEXUS app.
 * Conservative: stop first when a candle touches both stop and target.
 */
async function trackOutcomes({ journal, outcomes, candlesFor, now = Date.now, feeRate, slippageRate, maxPerRun = 20, maxAgeMs = 7 * 86400_000, log = console }) {
  const cache = new Map();
  let resolved = 0, checked = 0;
  async function getCandles(symbol, tf) {
    const key = `${symbol}:${tf}`;
    if (!cache.has(key)) {
      try {
        const res = await candlesFor(symbol, tf, 300);
        const arr = res && Array.isArray(res.candles) ? res.candles : (Array.isArray(res) ? res : []);
        cache.set(key, { candles: arr });
      } catch (e) {
        cache.set(key, { error: e });
      }
    }
    const v = cache.get(key);
    if (v.error) throw v.error;
    return v.candles;
  }
  for (const row of journal.rows) {
    if (!row || !row.id || outcomes.has(row.id)) continue;
    if (!row.symbol || !['long', 'short'].includes(String(row.side || '').toLowerCase())) continue;
    if (checked >= maxPerRun) break;
    checked++;
    const refAt = Number(row.candleTime) > 0 ? Number(row.candleTime) : Number(row.createdAt || 0);
    const tf = TF_MS[row.timeframe] ? row.timeframe : '1h';
    let candles;
    try { candles = await getCandles(row.symbol, tf); }
    catch (e) { if (log && log.warn) log.warn('outcome candles failed', row.symbol, e.message); continue; }
    if (!candles.length) continue;
    const levels = levelsFor(row, candles, { feeRate, slippageRate });
    if (!levels) continue;
    const after = candles.filter(c => Number(c.t) > refAt);
    const result = simulateLevels(levels, after, now(), refAt, maxAgeMs);
    if (!result) continue;
    const entry = {
      id: row.id, signalId: row.id, source: row.source, setup: row.setup || row.source,
      symbol: row.symbol, side: row.side, timeframe: tf, tier: row.tier,
      entry: levels.entry, entryType: levels.entryType, stop: levels.stop,
      target: levels.target, targets: levels.targets, exitPlan: levels.exitPlan,
      split: levels.split, trailEnabled: levels.trailEnabled,
      signalAt: refAt, filled: result.filled, exit: result.exit, exitPrice: result.exitPrice,
      exits: result.exits, r: result.r, feesR: result.feesR, costR: result.feesR,
      feeRate: levels.feeRate, slippageRate: levels.slippageRate,
      resolvedAt: now(),
    };
    if (outcomes.add(entry)) resolved++;
  }
  return { checked, resolved };
}

module.exports = {
  createOutcomeStore, trackOutcomes, levelsFor, atr14, simulateLevels,
  DEFAULT_FEE_RATE, DEFAULT_SLIPPAGE_RATE, DEFAULT_SPLIT,
};
