'use strict';
/**
 * lab/spec.js — the visual strategy format and its compiler.
 *
 * A spec is plain JSON (what the GUI's rule builder edits and what is stored — no .py is generated):
 * {
 *   version: 1, name, timeframe: '15m',           // the BASE timeframe: entries/exits are evaluated on its candles
 *   entryLong / exitLong / entryShort / exitShort: Group | null
 *   risk: { stoploss: 0.04, takeProfit: 0.08 | rr: 2, trailing:{positive,offset,onlyOffset}, timeExitBars, canShort }
 * }
 * Group   = { op:'and'|'or', rules:[Rule|Group,...] }
 * Rule    = { left:Operand, cmp:'>'|'<'|'>='|'<='|'crosses_above'|'crosses_below', right:Operand }
 * Operand = { value:30 } | { ind:'rsi', period:14, tf:'4h', field:'k', ago:1, std:2 }
 * Operands may carry tf (a HIGHER timeframe than the base). Higher-timeframe values are computed on
 * candles resampled from the base data and only become visible once that higher candle has CLOSED.
 */
const I = require('./ind');
const { TF_MS } = require('./data');

const INDICATORS = {
  price:    { fields: ['close', 'open', 'high', 'low', 'hl2', 'hlc3'], defaults: { field: 'close' } },
  volume:   { fields: [], defaults: {} },
  sma:      { params: ['period'], fields: [], defaults: { period: 20, field: 'close' }, warm: p => p.period },
  ema:      { params: ['period'], fields: [], defaults: { period: 20, field: 'close' }, warm: p => p.period * 3 },
  rsi:      { params: ['period'], fields: [], defaults: { period: 14 }, warm: p => p.period * 4 },
  macd:     { params: ['fast', 'slow', 'signal'], fields: ['line', 'signal', 'hist'], defaults: { fast: 12, slow: 26, signal: 9, field: 'hist' }, warm: p => (p.slow + p.signal) * 3 },
  bb:       { params: ['period', 'std'], fields: ['upper', 'middle', 'lower'], defaults: { period: 20, std: 2, field: 'lower' }, warm: p => p.period },
  stochrsi: { params: ['period'], fields: ['k', 'd'], defaults: { period: 14, field: 'k' }, warm: p => p.period * 5 },
  stoch:    { params: ['period'], fields: ['k', 'd'], defaults: { period: 14, field: 'k' }, warm: p => p.period + 6 },
  atr:      { params: ['period'], fields: [], defaults: { period: 14 }, warm: p => p.period * 4 },
  adx:      { params: ['period'], fields: ['adx', 'plusDI', 'minusDI'], defaults: { period: 14, field: 'adx' }, warm: p => p.period * 6 },
  highest:  { params: ['period'], fields: [], defaults: { period: 20, field: 'high' }, warm: p => p.period },
  lowest:   { params: ['period'], fields: [], defaults: { period: 20, field: 'low' }, warm: p => p.period },
  roc:      { params: ['period'], fields: [], defaults: { period: 10 }, warm: p => p.period },
  vwap:     { fields: [], defaults: {} },
  volume_sma: { params: ['period'], fields: [], defaults: { period: 20 }, warm: p => p.period },
  // Volume Lab (idea.txt): real taker flow from Binance klines + profile/effort indicators.
  delta:    { fields: [], defaults: {} },
  cvd:      { fields: [], defaults: {} },
  rvol:     { params: ['period'], fields: [], defaults: { period: 20 }, warm: p => p.period * 2 },
  volume_profile: { params: ['period', 'buckets'], fields: ['poc', 'vah', 'val'], defaults: { period: 20, buckets: 24, field: 'poc' }, warm: p => p.period },
  absorption: { params: ['period'], fields: [], defaults: { period: 20 }, warm: p => p.period * 2 },
  vwap_anchor: { params: ['period'], fields: [], defaults: { period: 20 }, warm: p => p.period },
};
// Indicators that need Binance taker-buy flow (delta/CVD/absorption); NaN on other sources.
const FLOW_INDICATORS = ['delta', 'cvd', 'absorption'];
const CMPS = ['>', '<', '>=', '<=', 'crosses_above', 'crosses_below'];

class SpecError extends Error {}

function validateSpec(spec) {
  const errs = [];
  if (!spec || typeof spec !== 'object') return ['Strategy is empty.'];
  if (!TF_MS[spec.timeframe]) errs.push(`Unknown base timeframe "${spec.timeframe}".`);
  const walk = (g, where) => {
    if (!g) return;
    if (g.rules) { if (!['and', 'or'].includes(g.op)) errs.push(`${where}: group needs AND/OR`); (g.rules || []).forEach((r, i) => walk(r, `${where}.${i + 1}`)); return; }
    if (!CMPS.includes(g.cmp)) errs.push(`${where}: unknown comparison "${g.cmp}"`);
    for (const side of ['left', 'right']) {
      const o = g[side]; if (!o) { errs.push(`${where}: missing ${side} side`); continue; }
      if ('value' in o) { if (typeof o.value !== 'number' || !isFinite(o.value)) errs.push(`${where}: ${side} value must be a number`); continue; }
      if (!INDICATORS[o.ind]) { errs.push(`${where}: unknown indicator "${o.ind}"`); continue; }
      if (o.tf) {
        if (!TF_MS[o.tf]) errs.push(`${where}: unknown timeframe "${o.tf}"`);
        else if (TF_MS[spec.timeframe] && (TF_MS[o.tf] < TF_MS[spec.timeframe] || TF_MS[o.tf] % TF_MS[spec.timeframe] !== 0))
          errs.push(`${where}: ${o.tf} must be the base timeframe (${spec.timeframe}) or a whole multiple of it`);
      }
      for (const k of INDICATORS[o.ind].params || []) { const v = o[k] ?? INDICATORS[o.ind].defaults[k]; if (!(v > 0) || v > 5000) errs.push(`${where}: ${o.ind} ${k} must be between 1 and 5000`); }
    }
  };
  for (const k of ['entryLong', 'exitLong', 'entryShort', 'exitShort']) walk(spec[k], k);
  if (!spec.entryLong && !(spec.risk && spec.risk.canShort && spec.entryShort)) errs.push('Add at least one entry rule.');
  const r = spec.risk || {};
  if (r.stoploss != null && !(r.stoploss > 0 && r.stoploss < 1)) errs.push('Stop-loss must be a fraction between 0 and 1 (0.04 = 4%).');
  if (r.takeProfit != null && !(r.takeProfit > 0)) errs.push('Take-profit must be positive.');
  if (r.rr != null && !(r.rr > 0 && r.stoploss)) errs.push('A reward:risk ratio needs a stop-loss.');
  return errs;
}

/** Resample base candles to `tf`; returns series aligned to base bars with NO lookahead. */
function htfView(data, baseMs, tf, compute) {
  const n = data.t.length, mult = TF_MS[tf] / baseMs;
  const bucket = i => Math.floor(data.t[i] / TF_MS[tf]);
  const H = { t: [], o: [], h: [], l: [], c: [], v: [], takerBuy: [], quoteVol: [] };
  const completeAt = [];                                     // base index at which each HTF candle becomes known
  let i = 0;
  while (i < n) {
    const b = bucket(i); let j = i;
    let o = data.o[i], h = data.h[i], l = data.l[i], c = data.c[i], v = data.v[i], tb = 0, qv = 0;
    while (j + 1 < n && bucket(j + 1) === b) { j++; h = Math.max(h, data.h[j]); l = Math.min(l, data.l[j]); c = data.c[j]; v += data.v[j]; tb += (data.takerBuy ? data.takerBuy[j] : 0); qv += (data.quoteVol ? data.quoteVol[j] : 0); }
    tb += (data.takerBuy ? data.takerBuy[i] : 0); qv += (data.quoteVol ? data.quoteVol[i] : 0);
    const bucketEnd = (b + 1) * TF_MS[tf];
    const closesInside = data.t[j] + baseMs >= bucketEnd;   // last base bar closes exactly at bucket end
    const known = closesInside ? j : (j + 1 < n ? j + 1 : -1);
    if (known >= 0) { H.t.push(b * TF_MS[tf]); H.o.push(o); H.h.push(h); H.l.push(l); H.c.push(c); H.v.push(v); H.takerBuy.push(tb); H.quoteVol.push(qv); completeAt.push(known); }
    i = j + 1;
  }
  const hd = { t: Float64Array.from(H.t), o: Float64Array.from(H.o), h: Float64Array.from(H.h), l: Float64Array.from(H.l), c: Float64Array.from(H.c), v: Float64Array.from(H.v), takerBuy: Float64Array.from(H.takerBuy), quoteVol: Float64Array.from(H.quoteVol) };
  const series = compute(hd), out = new Float64Array(n).fill(NaN);
  let k = -1;
  for (let b = 0; b < n; b++) { while (k + 1 < completeAt.length && completeAt[k + 1] <= b) k++; if (k >= 0) out[b] = series[k]; }
  return out;
}

function operandSeries(o, data, baseMs, cache) {
  if ('value' in o) return null;
  const key = JSON.stringify(o);
  if (cache.has(key)) return cache.get(key);
  const def = INDICATORS[o.ind];
  const p = { ...def.defaults, ...o };
  const compute = d => {
    const price = f => f === 'open' ? d.o : f === 'high' ? d.h : f === 'low' ? d.l : f === 'hl2' ? d.h.map((x, i) => (x + d.l[i]) / 2) : f === 'hlc3' ? d.h.map((x, i) => (x + d.l[i] + d.c[i]) / 3) : d.c;
    switch (o.ind) {
      case 'price': return price(p.field);
      case 'volume': return d.v;
      case 'volume_sma': return I.sma(d.v, p.period);
      case 'sma': return I.sma(price(p.field), p.period);
      case 'ema': return I.ema(price(p.field), p.period);
      case 'rsi': return I.rsi(d.c, p.period);
      case 'macd': return I.macd(d.c, p.fast, p.slow, p.signal)[p.field];
      case 'bb': return I.bbands(d.c, p.period, p.std)[p.field];
      case 'stochrsi': return I.stochrsi(d.c, p.period)[p.field];
      case 'stoch': return I.stoch(d.h, d.l, d.c, p.period)[p.field];
      case 'atr': return I.atr(d.h, d.l, d.c, p.period);
      case 'adx': return I.adx(d.h, d.l, d.c, p.period)[p.field];
      case 'highest': return I.highest(price(p.field), p.period);
      case 'lowest': return I.lowest(price(p.field), p.period);
      case 'roc': return I.roc(d.c, p.period);
      case 'vwap': return I.vwapDaily(d.t, d.h, d.l, d.c, d.v);
      case 'delta': return I.deltaSeries(d);
      case 'cvd': return I.cvdSeries(d);
      case 'rvol': return I.rvolSeries(d.t, d.v, p.period);
      case 'volume_profile': return I.volumeProfile(d, p.period, p.buckets)[p.field];
      case 'absorption': return I.absorptionSeries(d, p.period);
      case 'vwap_anchor': return I.anchoredVwap(d.t, d.h, d.l, d.c, d.v, p.period);
    }
    throw new SpecError('unknown indicator ' + o.ind);
  };
  let s = o.tf && TF_MS[o.tf] !== baseMs ? htfView(data, baseMs, o.tf, compute) : compute(data);
  const ago = o.ago | 0;
  if (ago > 0) { const sh = new Float64Array(s.length).fill(NaN); for (let i = ago; i < s.length; i++) sh[i] = s[i - ago]; s = sh; }
  cache.set(key, s); return s;
}

function evalGroup(g, data, baseMs, cache, n) {
  const out = new Uint8Array(n);
  if (g.rules) {
    const parts = g.rules.map(r => evalGroup(r, data, baseMs, cache, n));
    if (!parts.length) return out;
    for (let i = 0; i < n; i++) { let v = g.op === 'and' ? 1 : 0; for (const p of parts) { if (g.op === 'and') { if (!p[i]) { v = 0; break; } } else if (p[i]) { v = 1; break; } } out[i] = v; }
    return out;
  }
  const L = operandSeries(g.left, data, baseMs, cache), R = operandSeries(g.right, data, baseMs, cache);
  const lv = i => L ? L[i] : g.left.value, rv = i => R ? R[i] : g.right.value;
  for (let i = 0; i < n; i++) {
    const a = lv(i), b = rv(i); if (isNaN(a) || isNaN(b)) continue;
    switch (g.cmp) {
      case '>': out[i] = a > b ? 1 : 0; break; case '<': out[i] = a < b ? 1 : 0; break;
      case '>=': out[i] = a >= b ? 1 : 0; break; case '<=': out[i] = a <= b ? 1 : 0; break;
      case 'crosses_above': { if (i > 0) { const pa = lv(i - 1), pb = rv(i - 1); out[i] = !isNaN(pa) && !isNaN(pb) && pa <= pb && a > b ? 1 : 0; } break; }
      case 'crosses_below': { if (i > 0) { const pa = lv(i - 1), pb = rv(i - 1); out[i] = !isNaN(pa) && !isNaN(pb) && pa >= pb && a < b ? 1 : 0; } break; }
    }
  }
  return out;
}

function warmupOf(spec) {
  const base = TF_MS[spec.timeframe]; let w = 0;
  const walk = g => { if (!g) return; if (g.rules) return g.rules.forEach(walk);
    for (const o of [g.left, g.right]) if (o && o.ind) { const d = INDICATORS[o.ind], p = { ...d.defaults, ...o }; const bars = (d.warm ? d.warm(p) : 1) + (o.ago | 0); w = Math.max(w, bars * (o.tf ? TF_MS[o.tf] / base : 1)); } };
  ['entryLong', 'exitLong', 'entryShort', 'exitShort'].forEach(k => walk(spec[k]));
  return Math.ceil(w);
}

/** @returns { generate(data)->signals, strategy: engine strategy config, errors } */
function compileSpec(spec) {
  const errors = validateSpec(spec);
  if (errors.length) throw new SpecError(errors.join(' '));
  const baseMs = TF_MS[spec.timeframe];
  const risk = spec.risk || {};
  const stoploss = risk.stoploss || null;
  const takeProfit = risk.takeProfit || (risk.rr && stoploss ? stoploss * risk.rr : null);
  const strategy = {
    stoploss: stoploss ? -stoploss : null, takeProfit, can_short: !!risk.canShort,
    trailing_stop: !!risk.trailing, trailing_stop_positive: risk.trailing && risk.trailing.positive != null ? risk.trailing.positive : null,
    trailing_stop_positive_offset: risk.trailing && risk.trailing.offset || 0, trailing_only_offset_is_reached: !!(risk.trailing && risk.trailing.onlyOffset),
    timeExitBars: risk.timeExitBars || null, startup_candle_count: warmupOf(spec),
    use_exit_signal: !!(spec.exitLong || spec.exitShort),
  };
  const generate = data => {
    const n = data.t.length, cache = new Map();
    const g = k => spec[k] ? evalGroup(spec[k], data, baseMs, cache, n) : new Uint8Array(n);
    return { enterLong: g('entryLong'), exitLong: g('exitLong'), enterShort: risk.canShort ? g('entryShort') : new Uint8Array(n), exitShort: risk.canShort ? g('exitShort') : new Uint8Array(n) };
  };
  return { generate, strategy, timeframe: spec.timeframe };
}

module.exports = { compileSpec, validateSpec, INDICATORS, FLOW_INDICATORS, CMPS, SpecError, warmupOf };
