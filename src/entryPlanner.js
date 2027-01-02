'use strict';
/**
 * entryPlanner.js — pure entry-plan calculator (Phase 3).
 *
 * `propose(signal, candles, settings)` never places orders. It computes
 * entry, ATR-based stop, TP1/TP2/TP3, split, sizing, margin, estimated
 * liquidation and the money lost if the stop is hit, and rejects unsafe
 * plans (wrong-side stop, TP2 < 1.5R, stop beyond liquidation, a level in
 * front of 1.5R, or fees above 0.2R).
 */
const TA = require('./indicators');

const DEFAULTS = {
  equity: 1000,
  riskPct: 1,
  leverage: 3,
  feeRate: 0.0005,       // per side (taker)
  slippageRate: 0.0005,  // per side estimate
  maxCostR: 0.2,
  atrPeriod: 14,
  stopAtrMult: 0.3,      // 0.2–0.5 ATR beyond swing
  swingLookback: 2,
  swingWindow: 60,
  tp1R: 1,
  tp2R: 2,
  minTp2R: 1.5,
  trail: true,
  trailMode: 'atr',      // atr | pct | swing
  trailAtrMult: 1.5,
  split: [40, 30, 30],
  maxPositionUsd: 50,   // operator testnet cap ($25-$50 positions); null disables
  stepSize: null,
  qtyPrecision: null,
  expirySeconds: null,   // default 60 for scalps (<=5m), 300 otherwise
  minNotional: 0,
  pricePrecision: null,
};

function n(v) {
  if (v == null || v === '') return NaN;
  if (typeof v === 'number') return v;
  const x = Number(v);
  return Number.isFinite(x) ? x : NaN;
}
function optNum(v) {
  if (v == null || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}
function round(v, dp) {
  if (!Number.isFinite(v)) return NaN;
  const p = Math.pow(10, dp == null ? 8 : dp);
  return Math.round(v * p) / p;
}
function floorStep(v, step) {
  if (!(step > 0)) return v;
  const d = Math.max(0, Math.ceil(-Math.log10(step)) + 2);
  return Math.floor((v + 1e-12) / step) * step;
}
function decimalsOfStep(step) {
  if (!(step > 0)) return null;
  const s = String(step);
  if (s.includes('e-')) return Number(s.split('e-')[1]);
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : s.length - dot - 1;
}

/** Last fractal swing high/low from candles. */
function lastSwings(candles, lookback = 2) {
  const nC = candles.length;
  let high = null, low = null;
  for (let i = nC - lookback - 1; i >= lookback; i--) {
    let isPeak = true, isTrough = true;
    for (let k = 1; k <= lookback; k++) {
      if (!(candles[i].h > candles[i - k].h && candles[i].h >= candles[i + k].h)) isPeak = false;
      if (!(candles[i].l < candles[i - k].l && candles[i].l <= candles[i + k].l)) isTrough = false;
    }
    if (isPeak && high == null) high = candles[i].h;
    if (isTrough && low == null) low = candles[i].l;
    if (high != null && low != null) break;
  }
  return { high, low };
}

function swingLevels(candles, lookback = 2) {
  const highs = [], lows = [];
  const nC = candles.length;
  for (let i = lookback; i < nC - lookback; i++) {
    let isPeak = true, isTrough = true;
    for (let k = 1; k <= lookback; k++) {
      if (!(candles[i].h > candles[i - k].h && candles[i].h >= candles[i + k].h)) isPeak = false;
      if (!(candles[i].l < candles[i - k].l && candles[i].l <= candles[i + k].l)) isTrough = false;
    }
    if (isPeak) highs.push(candles[i].h);
    if (isTrough) lows.push(candles[i].l);
  }
  return { highs: highs.slice(-12), lows: lows.slice(-12) };
}

function validateSplit(split) {
  if (!Array.isArray(split) || !split.length) return null;
  const arr = split.map(Number);
  if (arr.some(x => !Number.isFinite(x) || x <= 0)) return null;
  const sum = arr.reduce((s, x) => s + x, 0);
  if (Math.abs(sum - 100) > 1e-6) return null;
  return arr;
}

/**
 * Compute a plan. Returns { ok:true, plan } or { ok:false, code, error }.
 * `settings` overrides DEFAULTS. `signal` needs { symbol, side, source,
 * reasons, timeframe, price } and optional { id }.
 */
function propose(signal, candles, settings = {}) {
  const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  const clock = () => ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now());
  const cfg = { ...DEFAULTS, ...settings };
  const fail = (code, error) => ({ ok: false, code, error });

  if (!signal || typeof signal !== 'object') return fail('bad_signal', 'signal is required');
  const side = String(signal.side || '').toLowerCase();
  if (side !== 'long' && side !== 'short') return fail('bad_side', 'side must be long or short');
  const symbol = String(signal.symbol || '').trim().toUpperCase();
  if (!symbol) return fail('bad_symbol', 'symbol is required');
  if (!Array.isArray(candles) || candles.length < 20) return fail('no_candles', 'at least 20 candles are required');
  const clean = candles.filter(c => Number.isFinite(n(c.h)) && Number.isFinite(n(c.l)) && Number.isFinite(n(c.c)) && n(c.c) > 0);
  if (clean.length < 20) return fail('no_candles', 'candles have invalid prices');
  const last = clean[clean.length - 1];

  const atrArr = TA.atr(clean, Math.max(2, Number(cfg.atrPeriod) || 14));
  const atrVal = atrArr[atrArr.length - 1];
  const atr = Number.isFinite(atrVal) && atrVal > 0 ? atrVal : null;
  if (!atr) return fail('no_atr', 'could not compute ATR from candles');

  // Entry.
  const price = n(signal.price != null ? signal.price : last.c);
  const entryType = String(cfg.entryType || 'market').toLowerCase();
  if (entryType !== 'market' && entryType !== 'limit') return fail('bad_entry_type', 'entry type must be market or limit');
  const entry = n(cfg.entryPrice != null && cfg.entryPrice !== '' ? cfg.entryPrice : price);
  if (!(entry > 0)) return fail('bad_entry', 'entry price must be greater than zero');

  const d = side === 'long' ? 1 : -1;
  const window = clean.slice(-Math.max(20, Number(cfg.swingWindow) || 60));
  const swings = lastSwings(window, Math.max(1, Number(cfg.swingLookback) || 2));
  const levels = swingLevels(window, Math.max(1, Number(cfg.swingLookback) || 2));

  // Stop: beyond last swing (or window extreme) plus 0.2–0.5 ATR.
  const stopMult = Math.min(0.5, Math.max(0.2, Number(cfg.stopAtrMult) || 0.3));
  let stop;
  if (cfg.stopPrice != null && cfg.stopPrice !== '') {
    stop = n(cfg.stopPrice);
  } else {
    const extreme = side === 'long'
      ? (swings.low != null ? Math.min(swings.low, entry) : Math.min(...window.map(c => c.l)))
      : (swings.high != null ? Math.max(swings.high, entry) : Math.max(...window.map(c => c.h)));
    stop = side === 'long' ? extreme - stopMult * atr : extreme + stopMult * atr;
  }
  if (!(stop > 0)) return fail('bad_stop', 'stop price must be greater than zero');
  if (side === 'long' && !(stop < entry)) return fail('stop_wrong_side', 'LONG stop must be below entry');
  if (side === 'short' && !(stop > entry)) return fail('stop_wrong_side', 'SHORT stop must be above entry');

  const R = Math.abs(entry - stop);
  if (!(R > 0)) return fail('zero_risk', 'stop distance must be greater than zero');

  // Leverage / liquidation estimate. Isolated margin approximation: liq at 1/leverage adverse move.
  const leverage = n(cfg.leverage);
  if (!(leverage >= 1)) return fail('bad_leverage', 'leverage must be at least 1');
  const liqBuffer = 1 / leverage;
  const estimatedLiquidation = side === 'long' ? entry * (1 - liqBuffer) : entry * (1 + liqBuffer);
  if (side === 'long' && stop <= estimatedLiquidation) return fail('stop_beyond_liquidation', 'stop is beyond the estimated liquidation price');
  if (side === 'short' && stop >= estimatedLiquidation) return fail('stop_beyond_liquidation', 'stop is beyond the estimated liquidation price');

  // Blocking support/resistance before 1.5R.
  const minTp2R = Number(cfg.minTp2R) || 1.5;
  const blocking = side === 'long'
    ? levels.highs.filter(lv => lv > entry && lv < entry + minTp2R * R).sort((a, b) => a - b)[0]
    : levels.lows.filter(lv => lv < entry && lv > entry - minTp2R * R).sort((a, b) => b - a)[0];
  if (blocking != null && !cfg.ignoreLevels) {
    return fail('level_before_1_5R', `a ${side === 'long' ? 'resistance' : 'support'} level near ${round(blocking, 8)} sits before 1.5R — skipping the trade`);
  }

  // Targets and split.
  const trail = cfg.trail !== false;
  let split;
  if (!trail) {
    split = [100];
  } else {
    if (cfg.split != null && !validateSplit(cfg.split)) return fail('bad_split', 'split percentages must total 100');
    split = validateSplit(cfg.split) || [40, 30, 30];
  }

  let tp1, tp2, tp3 = null;
  if (!trail) {
    const tpR = n(cfg.takeProfitR != null ? cfg.takeProfitR : cfg.tp2R);
    const tpPrice = cfg.takeProfitPrice != null && cfg.takeProfitPrice !== '' ? n(cfg.takeProfitPrice) : entry + d * tpR * R;
    if (!(tpPrice > 0)) return fail('bad_take_profit', 'take profit must be greater than zero');
    if ((side === 'long' && !(tpPrice > entry)) || (side === 'short' && !(tpPrice < entry))) {
      return fail('take_profit_wrong_side', 'take profit must be on the profit side');
    }
    const achievedR = Math.abs(tpPrice - entry) / R;
    tp1 = tpPrice; tp2 = null; tp3 = null;
    if (achievedR < 1.5) {
      // Typed TP below 1.5R is allowed with a warning (Phase 3.3).
    }
  } else {
    tp1 = cfg.tp1Price != null && cfg.tp1Price !== '' ? n(cfg.tp1Price) : entry + d * (Number(cfg.tp1R) || 1) * R;
    tp2 = cfg.tp2Price != null && cfg.tp2Price !== '' ? n(cfg.tp2Price) : entry + d * (Number(cfg.tp2R) || 2) * R;
    if ((side === 'long' && !(tp2 > entry && tp1 > entry)) || (side === 'short' && !(tp2 < entry && tp1 < entry))) {
      return fail('take_profit_wrong_side', 'take profits must be on the profit side');
    }
    if (side === 'long' && !(tp1 < tp2)) return fail('tp1_beyond_tp2', 'TP1 must be below TP2 for a long');
    if (side === 'short' && !(tp1 > tp2)) return fail('tp1_beyond_tp2', 'TP1 must be above TP2 for a short');
    const tp2R = Math.abs(tp2 - entry) / R;
    if (tp2R < minTp2R) return fail('tp2_below_1_5R', `TP2 is ${tp2R.toFixed(2)}R — must be at least 1.5R`);
    tp3 = null; // runner exits on trail
  }

  // Fees / slippage. Round-trip cost per unit; reject when it consumes >0.2R.
  const feeRate = Number.isFinite(Number(cfg.feeRate)) ? Math.max(0, Number(cfg.feeRate)) : DEFAULTS.feeRate;
  const slipRate = Number.isFinite(Number(cfg.slippageRate)) ? Math.max(0, Number(cfg.slippageRate)) : DEFAULTS.slippageRate;
  const roundTripPct = (feeRate + slipRate) * 2;
  const costPerUnit = entry * roundTripPct;
  const costR = costPerUnit / R;
  if (costR > (Number(cfg.maxCostR) || 0.2)) {
    return fail('cost_too_high', `round-trip cost is ${costR.toFixed(2)}R — above the ${cfg.maxCostR}R limit`);
  }

  // Sizing: risk budget / (R + costs per unit).
  const equity = n(cfg.equity);
  const riskPct = n(cfg.riskPct);
  if (!(equity > 0)) return fail('bad_equity', 'equity must be greater than zero');
  if (!(riskPct > 0)) return fail('bad_risk', 'risk % must be greater than zero');
  if (riskPct > 100) return fail('bad_risk', 'risk % is too large');
  const riskBudget = equity * riskPct / 100;
  let qty = riskBudget / (R + costPerUnit);
  const priceAcct = entry;
  let maxNotional = equity * leverage;
  if (cfg.maxPositionUsd != null && Number(cfg.maxPositionUsd) > 0) maxNotional = Math.min(maxNotional, Number(cfg.maxPositionUsd));
  if (maxNotional > 0) qty = Math.min(qty, maxNotional / priceAcct);
  const step = Number(cfg.stepSize);
  if (step > 0) qty = floorStep(qty, step);
  const qtyDp = optNum(cfg.qtyPrecision) != null ? optNum(cfg.qtyPrecision) : (step > 0 ? decimalsOfStep(step) : 6);
  qty = round(qty, qtyDp);
  const needed = Math.max(Number(cfg.minNotional) || 0, Math.max(Number(cfg.minQty) || 0, step > 0 ? step : 0) * entry);
  if (!(qty > 0) || (Number(cfg.minQty) > 0 && qty < Number(cfg.minQty))) {
    return fail('size_below_minimum', `this coin needs at least ${round(needed, 2)} USDT; current risk/cap settings allow less`);
  }
  const positionValue = qty * entry;
  const minNotional = Number(cfg.minNotional) || 0;
  if (minNotional > 0 && positionValue < minNotional) return fail('size_below_minimum', `position value ${round(positionValue, 2)} is below venue minimum ${minNotional}`);
  const margin = positionValue / leverage;
  const estLiq = estimatedLiquidation;
  const maxLoss = qty * (R + costPerUnit);
  const warnings = [];
  if (maxLoss > riskBudget * 1.05) warnings.push('max loss (including costs) is slightly above risk budget');
  if (!trail && tp1 != null) {
    const tpR = Math.abs(tp1 - entry) / R;
    if (tpR < 1.5) warnings.push(`take profit is only ${tpR.toFixed(2)}R (below 1.5R)`);
  }

  const priceDpRaw = optNum(cfg.pricePrecision);
  const priceDp = priceDpRaw != null ? priceDpRaw : Math.max(4, Math.min(10, Math.ceil(-Math.log10(Math.min(entry, R))) + 2));

  const tp1R = Math.abs(tp1 - entry) / R;
  const tp2R = trail ? Math.abs(tp2 - entry) / R : null;
  const targets = trail
    ? [
        { label: 'TP1', price: round(tp1, priceDp), pct: split[0], r: round(tp1R, 3) },
        { label: 'TP2', price: round(tp2, priceDp), pct: split[1], r: round(tp2R, 3) },
        { label: 'TP3', price: null, pct: split[2] || 0, r: null, runner: true },
      ]
    : [{ label: 'TP', price: round(tp1, priceDp), pct: 100, r: round(Math.abs(tp1 - entry) / R, 3) }];

  const now = Number.isFinite(Number(cfg.now)) ? Number(cfg.now) : Date.now();
  const tf = String(signal.timeframe || '').toLowerCase();
  const isScalp = ['1m', '3m', '5m'].includes(tf);
  const expirySeconds = Number(cfg.expirySeconds) || (isScalp ? 60 : 300);

  const plan = {
    id: null,
    signalId: signal.id || null,
    symbol,
    side,
    source: String(signal.source || 'manual'),
    reasons: Array.isArray(signal.reasons) ? signal.reasons.slice(0, 8) : [],
    timeframe: tf || null,
    createdAt: now,
    expiresAt: now + expirySeconds * 1000,
    entry: { type: entryType, price: round(entry, priceDp) },
    entryPrice: round(entry, priceDp),
    stop: round(stop, priceDp),
    rValue: round(R, priceDp),
    r: round(R, priceDp),
    atr: round(atr, priceDp),
    targets,
    split,
    trail: trail ? {
      enabled: true,
      mode: cfg.trailMode || 'atr',
      atrMult: Number(cfg.trailAtrMult) || 1.5,
      pct: cfg.trailPct != null ? Number(cfg.trailPct) : null,
      swingStep: cfg.trailSwingStep != null ? Number(cfg.trailSwingStep) : null,
    } : { enabled: false },
    trailEnabled: trail,
    qty,
    positionValue: round(positionValue, 4),
    leverage,
    marginMode: 'isolated',
    margin: round(margin, 4),
    estimatedLiquidation: round(estLiq, priceDp),
    balance: round(equity, 2),
    riskPct,
    riskBudget: round(riskBudget, 4),
    moneyLostIfStop: round(maxLoss, 4),
    maxLoss: round(maxLoss, 4),
    costR: round(costR, 4),
    roundTripCostPct: round(roundTripPct * 100, 4),
    feeRate,
    slippageRate: slipRate,
    minNotional,
    warnings,
    context: {
      atr: round(atr, priceDp),
      swingHigh: swings.high,
      swingLow: swings.low,
      supportLevels: levels.lows,
      resistanceLevels: levels.highs,
      lastPrice: last.c,
    },
    calcMs: Math.max(0, clock() - t0),
  };
  return { ok: true, plan };
}

/**
 * Recalculate after a user edit. The edit object may override entry type/price,
 * stop, targets, split, trail switch, risk %, leverage, and trail settings.
 */
function replan(plan, patch = {}, settings = {}) {
  if (!plan) return { ok: false, code: 'not_found', error: 'plan is required' };
  const p = patch || {};
  const trail = p.trailEnabled !== undefined ? !!p.trailEnabled : (p.trail !== undefined ? !!p.trail : plan.trailEnabled);

  // Start from the original plan's market context; rebuild candle-free via
  // a synthetic candle array is not needed — use explicit fields.
  return replanFromContext(plan, p, settings, trail);
}

function replanFromContext(plan, p, settings, trail) {
  const cfg = { ...DEFAULTS, ...settings, now: settings.now != null ? settings.now : plan.createdAt };
  const side = plan.side;
  const d = side === 'long' ? 1 : -1;
  const entryType = String(p.entryType || p.entry?.type || plan.entry.type || 'market').toLowerCase();
  const entryPrice = n(p.entryPrice != null ? p.entryPrice : (p.entry?.price != null ? p.entry.price : plan.entry.price));
  const stop = n(p.stop != null ? p.stop : plan.stop);
  const R = Math.abs(entryPrice - stop);
  const fail = (code, error) => ({ ok: false, code, error });
  if (!(entryPrice > 0)) return fail('bad_entry', 'entry price must be greater than zero');
  if (!(stop > 0)) return fail('bad_stop', 'stop price must be greater than zero');
  if (side === 'long' && !(stop < entryPrice)) return fail('stop_wrong_side', 'LONG stop must be below entry');
  if (side === 'short' && !(stop > entryPrice)) return fail('stop_wrong_side', 'SHORT stop must be above entry');
  if (!(R > 0)) return fail('zero_risk', 'stop distance must be greater than zero');
  const leverage = n(p.leverage != null ? p.leverage : (settings.leverage != null ? settings.leverage : plan.leverage));
  if (!(leverage >= 1)) return fail('bad_leverage', 'leverage must be at least 1');
  const liq = side === 'long' ? entryPrice * (1 - 1 / leverage) : entryPrice * (1 + 1 / leverage);
  if ((side === 'long' && stop <= liq) || (side === 'short' && stop >= liq)) return fail('stop_beyond_liquidation', 'stop is beyond the estimated liquidation price');

  const split = trail
    ? (validateSplit(p.split) || validateSplit(plan.split) || [40, 30, 30])
    : [100];
  if (trail && Array.isArray(p.split) && !validateSplit(p.split)) return fail('bad_split', 'split percentages must total 100');

  const context = plan.context || {};
  const levels = { highs: context.resistanceLevels || [], lows: context.supportLevels || [] };
  const minTp2R = Number(cfg.minTp2R) || 1.5;
  if (!p.ignoreLevels && !p.tp2Price && !p.takeProfitPrice) {
    const blocking = side === 'long'
      ? levels.highs.filter(lv => lv > entryPrice && lv < entryPrice + minTp2R * R).sort((a, b) => a - b)[0]
      : levels.lows.filter(lv => lv < entryPrice && lv > entryPrice - minTp2R * R).sort((a, b) => b - a)[0];
    if (blocking != null) return fail('level_before_1_5R', `a ${side === 'long' ? 'resistance' : 'support'} level near ${round(blocking, 8)} sits before 1.5R`);
  }

  let targets;
  if (!trail) {
    const tpRaw = n(p.takeProfitPrice != null ? p.takeProfitPrice : (p.targets?.[0]?.price != null ? p.targets[0].price : (plan.targets?.[0]?.price)));
    const tp = Number.isFinite(tpRaw) ? tpRaw : entryPrice + d * (Number(p.takeProfitR) || 2) * R;
    if (!(tp > 0)) return fail('bad_take_profit', 'take profit must be greater than zero');
    if ((side === 'long' && !(tp > entryPrice)) || (side === 'short' && !(tp < entryPrice))) return fail('take_profit_wrong_side', 'take profit must be on the profit side');
    targets = [{ label: 'TP', price: round(tp, 8), pct: 100, r: round(Math.abs(tp - entryPrice) / R, 3) }];
  } else {
    const tp1 = n(p.tp1Price != null ? p.tp1Price : p.targets?.[0]?.price != null ? p.targets[0].price : entryPrice + d * R);
    const tp2 = n(p.tp2Price != null ? p.tp2Price : p.targets?.[1]?.price != null ? p.targets[1].price : entryPrice + d * 2 * R);
    if (!(tp1 > 0) || !(tp2 > 0)) return fail('bad_take_profit', 'take profits must be greater than zero');
    if ((side === 'long' && !(tp1 > entryPrice && tp2 > entryPrice)) || (side === 'short' && !(tp1 < entryPrice && tp2 < entryPrice))) {
      return fail('take_profit_wrong_side', 'take profits must be on the profit side');
    }
    if (side === 'long' && !(tp1 < tp2)) return fail('tp1_beyond_tp2', 'TP1 must be below TP2 for a long');
    if (side === 'short' && !(tp1 > tp2)) return fail('tp1_beyond_tp2', 'TP1 must be above TP2 for a short');
    if (Math.abs(tp2 - entryPrice) / R < minTp2R) return fail('tp2_below_1_5R', 'TP2 must be at least 1.5R');
    targets = [
      { label: 'TP1', price: round(tp1, 8), pct: split[0], r: round(Math.abs(tp1 - entryPrice) / R, 3) },
      { label: 'TP2', price: round(tp2, 8), pct: split[1], r: round(Math.abs(tp2 - entryPrice) / R, 3) },
      { label: 'TP3', price: null, pct: split[2] || 0, r: null, runner: true },
    ];
  }

  const feeRate = Number.isFinite(Number(p.feeRate)) ? Number(p.feeRate) : Math.max(0, Number(cfg.feeRate ?? DEFAULTS.feeRate));
  const slipRate = Number.isFinite(Number(p.slippageRate)) ? Number(p.slippageRate) : Math.max(0, Number(cfg.slippageRate ?? DEFAULTS.slippageRate));
  const costPerUnit = entryPrice * (feeRate + slipRate) * 2;
  const costR = costPerUnit / R;
  if (costR > (Number(cfg.maxCostR) || 0.2)) return fail('cost_too_high', `round-trip cost is ${costR.toFixed(2)}R — above the ${cfg.maxCostR}R limit`);

  const setVal = (v) => (v !== undefined && v !== null && v !== '' ? n(v) : undefined);
  const equity = n(p.balance != null ? p.balance : (p.equity != null ? p.equity
    : (setVal(settings.equity) ?? setVal(settings.balance) ?? plan.balance)));
  const riskPct = n(p.riskPct != null ? p.riskPct
    : (setVal(settings.riskPct) ?? plan.riskPct));
  if (!(equity > 0)) return fail('bad_equity', 'equity must be greater than zero');
  if (!(riskPct > 0) || riskPct > 100) return fail('bad_risk', 'risk % must be between 0 and 100');
  const riskBudget = equity * riskPct / 100;
  let qty = riskBudget / (R + costPerUnit);
  let maxNotional = equity * leverage;
  if (cfg.maxPositionUsd != null && Number(cfg.maxPositionUsd) > 0) maxNotional = Math.min(maxNotional, Number(cfg.maxPositionUsd));
  if (maxNotional > 0) qty = Math.min(qty, maxNotional / entryPrice);
  const step = Number(p.stepSize ?? plan.stepSize ?? cfg.stepSize);
  if (step > 0) qty = floorStep(qty, step);
  const qtyDp = optNum(cfg.qtyPrecision) != null ? optNum(cfg.qtyPrecision) : (step > 0 ? decimalsOfStep(step) : 6);
  qty = round(qty, qtyDp);
  if (!(qty > 0)) return fail('size_below_minimum', 'position size rounds to zero');
  const positionValue = qty * entryPrice;
  if (Number(cfg.minNotional) > 0 && positionValue < Number(cfg.minNotional)) return fail('size_below_minimum', 'position value is below venue minimum');

  const warnings = [];
  if (!trail && targets[0].r < 1.5) warnings.push(`take profit is only ${targets[0].r.toFixed(2)}R (below 1.5R)`);

  return {
    ok: true,
    plan: {
      ...plan,
      entry: { type: entryType, price: round(entryPrice, 8) },
      entryPrice: round(entryPrice, 8),
      stop: round(stop, 8),
      rValue: round(R, 8),
      r: round(R, 8),
      targets,
      split,
      trailEnabled: !!trail,
      trail: trail ? {
        ...(plan.trail || {}),
        enabled: true,
        mode: p.trailMode || plan.trail?.mode || 'atr',
        atrMult: p.trailAtrMult != null ? Number(p.trailAtrMult) : (plan.trail?.atrMult ?? 1.5),
        pct: p.trailPct != null ? Number(p.trailPct) : (plan.trail?.pct ?? null),
        swingStep: p.trailSwingStep != null ? Number(p.trailSwingStep) : (plan.trail?.swingStep ?? null),
      } : { enabled: false },
      qty,
      positionValue: round(positionValue, 4),
      leverage,
      marginMode: plan.marginMode || 'isolated',
      margin: round(positionValue / leverage, 4),
      estimatedLiquidation: round(liq, 8),
      balance: round(equity, 2),
      riskPct,
      riskBudget: round(riskBudget, 4),
      moneyLostIfStop: round(qty * (R + costPerUnit), 4),
      maxLoss: round(qty * (R + costPerUnit), 4),
      costR: round(costR, 4),
      roundTripCostPct: round((feeRate + slipRate) * 200, 4),
      feeRate,
      slippageRate: slipRate,
      minNotional: Number(cfg.minNotional) || Number(plan.minNotional) || 0,
      stepSize: plan.stepSize || null,
      warnings,
    },
  };
}

module.exports = { propose, replan, DEFAULTS, validateSplit, lastSwings, swingLevels, floorStep, decimalsOfStep, optNum };
