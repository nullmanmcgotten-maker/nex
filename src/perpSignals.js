'use strict';
/**
 * perpSignals.js — server-side Trade Signals (perps composite) source.
 *
 * Ports the core composite logic from src/perps.js so it runs with the
 * browser closed. Each strong bias is published through the signal hub with
 * a deterministic candle-scoped id (`perps:ARBUSDT:short:1h:<candle_time>`),
 * which the hub dedupes and cools down per source+symbol.
 */
const TA = require('./indicators');
const { detectPatterns } = require('./patternDetect');

const RSI_OVERBOUGHT = 70;
const RSI_OVERSOLD = 30;
const FUNDING_EXTREME_PCT = 0.05;

function classifyRSI(v) {
  if (v == null || Number.isNaN(v)) return null;
  if (v >= RSI_OVERBOUGHT) return 'overbought';
  if (v <= RSI_OVERSOLD) return 'oversold';
  return 'neutral';
}

function rsiLast(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length <= period) return null;
  const closes = candles.map(c => c.c);
  const arr = TA.rsi(closes, period);
  const v = arr[arr.length - 1];
  return v == null || Number.isNaN(v) ? null : Math.round(v * 10) / 10;
}

function rsiDirFromCloses(candles) {
  if (!Array.isArray(candles) || candles.length <= 15) return null;
  const arr = TA.rsi(candles.map(c => c.c), 14);
  const v = arr[arr.length - 1];
  if (v == null || Number.isNaN(v)) return null;
  if (v >= RSI_OVERBOUGHT) return -1;
  if (v <= RSI_OVERSOLD) return 1;
  return 0;
}

/** Simple swing-based support/resistance from recent candles. */
function computeSupportResistance(candles, lookback = 2) {
  if (!Array.isArray(candles) || candles.length < 10) return null;
  const support = [], resistance = [];
  const n = candles.length;
  for (let i = lookback; i < n - lookback; i++) {
    let isPeak = true, isTrough = true;
    for (let k = 1; k <= lookback; k++) {
      if (!(candles[i].h > candles[i - k].h && candles[i].h >= candles[i + k].h)) isPeak = false;
      if (!(candles[i].l < candles[i - k].l && candles[i].l <= candles[i + k].l)) isTrough = false;
    }
    if (isPeak) resistance.push({ price: candles[i].h, touches: 1 });
    if (isTrough) support.push({ price: candles[i].l, touches: 1 });
  }
  const merge = arr => {
    const out = [];
    for (const l of arr.slice(-20)) {
      const near = out.find(x => Math.abs(x.price - l.price) / l.price < 0.003);
      if (near) { near.price = (near.price + l.price) / 2; near.touches += 1; }
      else out.push({ ...l });
    }
    return out.slice(-5);
  };
  return { support: merge(support), resistance: merge(resistance) };
}

function findConfluence(item, proximityPct = 0.5) {
  if (!item.sr || !item.signal || item.signal === 'neutral') return null;
  const price = item.price;
  const candidates = [
    ...item.sr.support.map(l => ({ type: 'support', ...l })),
    ...item.sr.resistance.map(l => ({ type: 'resistance', ...l })),
  ];
  if (item.volProfile?.poc) candidates.push({ type: 'poc', price: item.volProfile.poc, touches: 1 });
  let nearest = null;
  for (const l of candidates) {
    const distPct = Math.abs((price - l.price) / l.price) * 100;
    if (distPct <= proximityPct && (!nearest || distPct < nearest.distPct)) nearest = { ...l, distPct };
  }
  if (!nearest) return null;
  const meaningful =
    (item.signal === 'overbought' && (nearest.type === 'resistance' || nearest.type === 'poc')) ||
    (item.signal === 'oversold' && (nearest.type === 'support' || nearest.type === 'poc'));
  return meaningful ? nearest : null;
}

/** Composite score from RSI/structure, MACD, Bollinger, funding, MTF. */
function computeCompositeSignal(item, candles1h) {
  if (!Array.isArray(candles1h) || candles1h.length < 30) return null;
  const closes = candles1h.map(c => c.c);
  const factors = [];

  if (item.confluence) {
    const dir = item.signal === 'oversold' ? 1 : item.signal === 'overbought' ? -1 : 0;
    factors.push({ name: 'RSI+Structure', direction: dir, weight: 3, detail: `${item.signal} at ${item.confluence.type}` });
  } else if (item.signal === 'overbought' || item.signal === 'oversold') {
    const dir = item.signal === 'oversold' ? 1 : -1;
    factors.push({ name: 'RSI', direction: dir, weight: 1, detail: `${item.signal}, no structure confirmation` });
  }

  const macd = TA.macd(closes);
  const hist = macd.histogram.filter(v => v !== null);
  if (hist.length >= 3) {
    const [h3, h2, h1] = hist.slice(-3);
    const rising = h1 > h2 && h2 > h3;
    const falling = h1 < h2 && h2 < h3;
    if (h1 > 0 && rising) factors.push({ name: 'MACD', direction: 1, weight: 2, detail: 'bullish momentum building' });
    else if (h1 < 0 && falling) factors.push({ name: 'MACD', direction: -1, weight: 2, detail: 'bearish momentum building' });
    else if (h1 > 0) factors.push({ name: 'MACD', direction: 1, weight: 1, detail: 'positive but fading' });
    else if (h1 < 0) factors.push({ name: 'MACD', direction: -1, weight: 1, detail: 'negative but fading' });
  }

  const bb = TA.bollinger(closes);
  const lastClose = closes[closes.length - 1];
  const bbUpper = bb.upper[bb.upper.length - 1], bbLower = bb.lower[bb.lower.length - 1];
  if (bbUpper && bbLower) {
    if (lastClose > bbUpper) factors.push({ name: 'Bollinger', direction: -1, weight: 1, detail: 'price above upper band — stretched' });
    if (lastClose < bbLower) factors.push({ name: 'Bollinger', direction: 1, weight: 1, detail: 'price below lower band — stretched' });
  }

  if (item.fundingRate != null && Math.abs(item.fundingRate) >= FUNDING_EXTREME_PCT) {
    factors.push({ name: 'Funding', direction: item.fundingRate > 0 ? -1 : 1, weight: 1, detail: `extreme ${item.fundingRate > 0 ? 'positive' : 'negative'} funding, contrarian` });
  }

  if (item.mtf) {
    const dirs = Object.values(item.mtf).filter(v => v !== null);
    const bull = dirs.filter(d => d === 1).length;
    const bear = dirs.filter(d => d === -1).length;
    if (dirs.length >= 2 && bull >= 2) factors.push({ name: 'MTF Alignment', direction: 1, weight: 2, detail: `${bull}/${dirs.length} timeframes bullish` });
    else if (dirs.length >= 2 && bear >= 2) factors.push({ name: 'MTF Alignment', direction: -1, weight: 2, detail: `${bear}/${dirs.length} timeframes bearish` });
  }

  const stoch = TA.stochRsi(closes);
  const kLast = stoch.k[stoch.k.length - 1], kPrev = stoch.k[stoch.k.length - 2];
  const dLast = stoch.d[stoch.d.length - 1], dPrev = stoch.d[stoch.d.length - 2];
  if (kLast != null && kPrev != null && dLast != null && dPrev != null) {
    if (kPrev <= dPrev && kLast > dLast && kLast < 30) factors.push({ name: 'StochRSI', direction: 1, weight: 2, detail: `%K crossed up from oversold (${kLast.toFixed(0)})` });
    else if (kPrev >= dPrev && kLast < dLast && kLast > 70) factors.push({ name: 'StochRSI', direction: -1, weight: 2, detail: `%K crossed down from overbought (${kLast.toFixed(0)})` });
  }

  if (!factors.length) return null;
  const totalWeight = factors.reduce((s, f) => s + f.weight, 0);
  const score = factors.reduce((s, f) => s + f.direction * f.weight, 0) / totalWeight;
  const agreeing = factors.filter(f => Math.sign(f.direction) === Math.sign(score) && f.direction !== 0).length;
  let label;
  if (score >= 0.5 && agreeing >= 3) label = 'strong_bullish';
  else if (score >= 0.25) label = 'bullish';
  else if (score <= -0.5 && agreeing >= 3) label = 'strong_bearish';
  else if (score <= -0.25) label = 'bearish';
  else label = 'mixed';
  return { score: Math.round(score * 100) / 100, label, factors, agreeing, totalFactors: factors.length };
}

/**
 * Scan one symbol and return { item, record } for strong directional bias.
 * `candlesByTf` may be supplied directly in tests, otherwise fetched.
 */
function buildItem({ symbol, candles1h, candles4h, candles2h, candles8h, fundingRate = 0 }) {
  const price = candles1h[candles1h.length - 1].c;
  const rsi = rsiLast(candles1h);
  const rsi4h = rsiLast(candles4h);
  const c1 = classifyRSI(rsi), c4 = classifyRSI(rsi4h);
  let signal = 'neutral';
  if (c1 && c4) signal = c1 === c4 ? c1 : 'divergent';
  else if (c1) signal = c1;
  else if (c4) signal = c4;
  const item = {
    symbol, price, rsi, rsi4h, signal, fundingRate,
    mtf: {
      '8h': rsiDirFromCloses(candles8h),
      '4h': rsiDirFromCloses(candles4h),
      '2h': rsiDirFromCloses(candles2h),
      '1h': rsiDirFromCloses(candles1h),
    },
  };
  item.sr = computeSupportResistance(candles1h);
  item.confluence = item.sr ? findConfluence(item) : null;
  item.composite = computeCompositeSignal(item, candles1h);
  return item;
}

function recordFromItem(item, candles1h, opts = {}) {
  if (!item.composite) return null;
  const label = item.composite.label;
  if (label !== 'strong_bullish' && label !== 'strong_bearish') return null;
  const side = label === 'strong_bullish' ? 'long' : 'short';
  const last = candles1h[candles1h.length - 1];
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const tf = opts.timeframe || '1h';
  const tfMs = tf === '1h' ? 3_600_000 : 3_600_000;
  return {
    id: `perps:${item.symbol}:${side}:${tf}:${last.t}`,
    type: 'signal',
    source: 'trade-signals',
    sourceLabel: 'Trade Signals · perps composite',
    symbol: item.symbol,
    side,
    timeframe: tf,
    reasons: item.composite.factors.slice(0, 6).map(f => `${f.name}: ${f.detail}`),
    price: String(item.price),
    score: item.composite.score,
    createdAt: now,
    expiresAt: now + tfMs,
  };
}

function createPerpSignalSource(opts = {}) {
  const hub = opts.hub;
  const binance = opts.binance;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const symbolsFn = typeof opts.symbols === 'function' ? opts.symbols : () => (Array.isArray(opts.symbols) ? opts.symbols : ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'ARBUSDT']);
  let timer = null, scanning = false, lastScanAt = null, lastError = null;

  async function scanSymbol(symbol) {
    const sym = String(symbol).toUpperCase();
    const [c1, c4, c2, c8] = await Promise.all([
      binance.klines(sym, '1h', 200),
      binance.klines(sym, '4h', 100),
      binance.klines(sym, '2h', 100),
      binance.klines(sym, '8h', 80),
    ]);
    let fundingRate = 0;
    try {
      const p = await binance.premiumIndex();
      const hit = p.find(x => String(x.symbol).toUpperCase() === sym);
      if (hit && Number.isFinite(Number(hit.lastFundingRate))) fundingRate = Number(hit.lastFundingRate) * 100;
    } catch (_) {}
    const item = buildItem({ symbol: sym, candles1h: c1, candles4h: c4, candles2h: c2, candles8h: c8, fundingRate });
    const record = recordFromItem(item, c1, { now: now() });
    if (record && hub) await hub.publish(record);
    return { item, record };
  }

  async function scanOnce() {
    if (scanning) return { ok: false, error: 'scan already running' };
    scanning = true;
    try {
      const out = [];
      for (const s of symbolsFn() || []) {
        try { out.push({ symbol: s, ...(await scanSymbol(s)) }); }
        catch (e) { lastError = e.message; out.push({ symbol: s, error: e.message }); }
      }
      lastScanAt = now();
      return { ok: true, results: out, scannedAt: lastScanAt };
    } finally { scanning = false; }
  }

  function start(intervalMs = 60_000) {
    if (timer) return;
    timer = setInterval(() => { scanOnce().catch(e => { lastError = e.message; log('error', 'perp signals scan failed', { err: e.message }); }); }, Math.max(5000, intervalMs));
    timer.unref?.();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  return { scanSymbol, scanOnce, start, stop, getState: () => ({ lastScanAt, lastError, scanning }) };
}

module.exports = {
  computeCompositeSignal, computeSupportResistance, findConfluence, buildItem,
  recordFromItem, createPerpSignalSource, classifyRSI, rsiLast,
};
