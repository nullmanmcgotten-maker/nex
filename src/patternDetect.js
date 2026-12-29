'use strict';
/**
 * patternDetect.js — pure candle-pattern detector shared by the server-side
 * scanner and tests (ported from the browser patterns.js so both compute the
 * same results from our own candles).
 */
const TA = require('./indicators');

function fmt(v) {
  if (!Number.isFinite(v)) return '—';
  if (Math.abs(v) >= 100) return v.toFixed(2);
  if (Math.abs(v) >= 1) return v.toFixed(3);
  return v.toFixed(5);
}

function detectPatterns(candles) {
  if (!Array.isArray(candles) || candles.length < 20) return [];
  const signals = [];
  const h = candles.map(c => c.h), l = candles.map(c => c.l), cl = candles.map(c => c.c);
  const n = candles.length, last = n - 1;

  const peaks = [], troughs = [];
  for (let i = 2; i < n - 2; i++) {
    if (h[i] > h[i - 1] && h[i] > h[i - 2] && h[i] > h[i + 1] && h[i] > h[i + 2]) peaks.push({ i, v: h[i] });
    if (l[i] < l[i - 1] && l[i] < l[i - 2] && l[i] < l[i + 1] && l[i] < l[i + 2]) troughs.push({ i, v: l[i] });
  }

  if (peaks.length >= 2) {
    const p1 = peaks[peaks.length - 2], p2 = peaks[peaks.length - 1];
    if (Math.abs(p1.v - p2.v) / p1.v < 0.02 && p2.i - p1.i >= 5) {
      signals.push({ pattern: 'Double Top', type: 'bearish', confidence: 'High', desc: `Two peaks near $${fmt(p1.v)} — bearish reversal signal`, idx: p2.i });
    }
  }
  if (troughs.length >= 2) {
    const t1 = troughs[troughs.length - 2], t2 = troughs[troughs.length - 1];
    if (Math.abs(t1.v - t2.v) / t1.v < 0.02 && t2.i - t1.i >= 5) {
      signals.push({ pattern: 'Double Bottom', type: 'bullish', confidence: 'High', desc: `Two troughs near $${fmt(t1.v)} — bullish reversal signal`, idx: t2.i });
    }
  }
  if (peaks.length >= 3) {
    const [left, head, right] = [peaks[peaks.length - 3], peaks[peaks.length - 2], peaks[peaks.length - 1]];
    if (head.v > left.v && head.v > right.v && Math.abs(left.v - right.v) / left.v < 0.04) {
      signals.push({ pattern: 'Head & Shoulders', type: 'bearish', confidence: 'Medium', desc: `Head at $${fmt(head.v)}, shoulders at $${fmt(left.v)}/$${fmt(right.v)}`, idx: right.i });
    }
  }
  if (troughs.length >= 3) {
    const [left, head, right] = [troughs[troughs.length - 3], troughs[troughs.length - 2], troughs[troughs.length - 1]];
    if (head.v < left.v && head.v < right.v && Math.abs(left.v - right.v) / left.v < 0.04) {
      signals.push({ pattern: 'Inv. Head & Shoulders', type: 'bullish', confidence: 'Medium', desc: `Head at $${fmt(head.v)}, shoulders at $${fmt(left.v)}/$${fmt(right.v)}`, idx: right.i });
    }
  }

  const recentH = cl.slice(-10), recentPre = cl.slice(-25, -10);
  if (recentH.length && recentPre.length) {
    const preMove = (recentPre[recentPre.length - 1] - recentPre[0]) / recentPre[0] * 100;
    const consolidation = Math.max(...recentH) / Math.min(...recentH) - 1;
    if (preMove > 8 && consolidation < 0.04) {
      signals.push({ pattern: 'Bull Flag', type: 'bullish', confidence: 'Medium', desc: `+${preMove.toFixed(1)}% pole, tight ${(consolidation * 100).toFixed(1)}% flag — continuation likely`, idx: last });
    }
    if (preMove < -8 && consolidation < 0.04) {
      signals.push({ pattern: 'Bear Flag', type: 'bearish', confidence: 'Medium', desc: `${preMove.toFixed(1)}% pole, tight ${(consolidation * 100).toFixed(1)}% flag — breakdown likely`, idx: last });
    }
  }

  if (troughs.length >= 3) {
    const lastTroughs = troughs.slice(-3);
    const risingLows = lastTroughs[2].v > lastTroughs[1].v && lastTroughs[1].v > lastTroughs[0].v;
    const flatResist = Math.abs(h[last] - h[last - 5]) / h[last] < 0.015;
    if (risingLows && flatResist) {
      signals.push({ pattern: 'Ascending Triangle', type: 'bullish', confidence: 'Medium', desc: `Rising lows + flat resistance at $${fmt(h[last])} — bullish breakout setup`, idx: last });
    }
  }

  const rsi = TA.rsi(cl, 14);
  if (peaks.length >= 2 && rsi[peaks[peaks.length - 1].i] !== null && rsi[peaks[peaks.length - 2].i] !== null) {
    const p1 = peaks[peaks.length - 2], p2 = peaks[peaks.length - 1];
    const priceHigher = p2.v > p1.v, rsiLower = rsi[p2.i] < rsi[p1.i];
    if (priceHigher && rsiLower) signals.push({ pattern: 'Bearish RSI Divergence', type: 'bearish', confidence: 'High', desc: 'Price made higher high but RSI lower — momentum weakening', idx: last });
    if (!priceHigher && !rsiLower) signals.push({ pattern: 'Bullish RSI Divergence', type: 'bullish', confidence: 'High', desc: 'Price made lower high but RSI higher — hidden strength', idx: last });
  }

  // Only report patterns whose confirming point is recent.
  return signals.filter(s => last - s.idx <= 3);
}

module.exports = { detectPatterns };
