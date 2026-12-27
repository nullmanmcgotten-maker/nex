'use strict';
/** lab/ind.js — indicator library for the visual builder. Float64Array in/out, NaN during warm-up.
 *  Seeding follows TA-Lib (SMA seed for EMA, Wilder smoothing for RSI/ATR/ADX) so numbers line up
 *  with what a Python strategy using talib would compute. */
const NaNArr = n => new Float64Array(n).fill(NaN);

function sma(x, n) {
  const o = NaNArr(x.length); let s = 0, cnt = 0;
  for (let i = 0; i < x.length; i++) {
    if (!isNaN(x[i])) { s += x[i]; cnt++; } if (i >= n && !isNaN(x[i - n])) { s -= x[i - n]; cnt--; }
    if (i >= n - 1 && cnt === n) o[i] = s / n;
  }
  return o;
}
function seededRecursive(x, n, alpha) {
  const o = NaNArr(x.length); let f = 0; while (f < x.length && isNaN(x[f])) f++;
  const seedAt = f + n - 1; if (seedAt >= x.length) return o;
  let s = 0; for (let i = f; i <= seedAt; i++) s += x[i];
  o[seedAt] = s / n;
  for (let i = seedAt + 1; i < x.length; i++) o[i] = isNaN(x[i]) ? o[i - 1] : o[i - 1] + alpha * (x[i] - o[i - 1]);
  return o;
}
const ema = (x, n) => seededRecursive(x, n, 2 / (n + 1));
const wilder = (x, n) => seededRecursive(x, n, 1 / n);

function rsi(c, n = 14) {
  const g = NaNArr(c.length), l = NaNArr(c.length);
  for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g[i] = d > 0 ? d : 0; l[i] = d < 0 ? -d : 0; }
  const ag = wilder(g, n), al = wilder(l, n), o = NaNArr(c.length);
  for (let i = 0; i < c.length; i++) if (!isNaN(ag[i])) o[i] = al[i] === 0 ? 100 : 100 - 100 / (1 + ag[i] / al[i]);
  return o;
}
function macd(c, fast = 12, slow = 26, sig = 9) {
  const ef = ema(c, fast), es = ema(c, slow), line = NaNArr(c.length);
  for (let i = 0; i < c.length; i++) if (!isNaN(es[i]) && !isNaN(ef[i])) line[i] = ef[i] - es[i];
  const signal = ema(line, sig), hist = NaNArr(c.length);
  for (let i = 0; i < c.length; i++) if (!isNaN(signal[i])) hist[i] = line[i] - signal[i];
  return { line, signal, hist };
}
function bbands(c, n = 20, k = 2) {
  const mid = sma(c, n), up = NaNArr(c.length), lo = NaNArr(c.length);
  for (let i = n - 1; i < c.length; i++) {
    if (isNaN(mid[i])) continue; let v = 0; for (let j = i - n + 1; j <= i; j++) v += (c[j] - mid[i]) ** 2;
    const sd = Math.sqrt(v / n); up[i] = mid[i] + k * sd; lo[i] = mid[i] - k * sd;
  }
  return { upper: up, middle: mid, lower: lo };
}
function trueRange(h, l, c) { const o = NaNArr(c.length); for (let i = 1; i < c.length; i++) o[i] = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])); return o; }
const atr = (h, l, c, n = 14) => wilder(trueRange(h, l, c), n);
function adx(h, l, c, n = 14) {
  const pdm = NaNArr(c.length), mdm = NaNArr(c.length);
  for (let i = 1; i < c.length; i++) { const up = h[i] - h[i - 1], dn = l[i - 1] - l[i]; pdm[i] = up > dn && up > 0 ? up : 0; mdm[i] = dn > up && dn > 0 ? dn : 0; }
  const tr = wilder(trueRange(h, l, c), n), sp = wilder(pdm, n), sm = wilder(mdm, n);
  const pdi = NaNArr(c.length), mdi = NaNArr(c.length), dx = NaNArr(c.length);
  for (let i = 0; i < c.length; i++) if (!isNaN(tr[i]) && tr[i] !== 0) { pdi[i] = 100 * sp[i] / tr[i]; mdi[i] = 100 * sm[i] / tr[i]; const s = pdi[i] + mdi[i]; dx[i] = s === 0 ? 0 : 100 * Math.abs(pdi[i] - mdi[i]) / s; }
  return { adx: wilder(dx, n), plusDI: pdi, minusDI: mdi };
}
function highest(x, n) { const o = NaNArr(x.length); for (let i = n - 1; i < x.length; i++) { let m = -Infinity; for (let j = i - n + 1; j <= i; j++) if (x[j] > m) m = x[j]; o[i] = m; } return o; }
function lowest(x, n) { const o = NaNArr(x.length); for (let i = n - 1; i < x.length; i++) { let m = Infinity; for (let j = i - n + 1; j <= i; j++) if (x[j] < m) m = x[j]; o[i] = m; } return o; }
function stochrsi(c, n = 14, kLen = 3, dLen = 3, stochLen = 14) {
  const r = rsi(c, n), hh = highest(r, stochLen), ll = lowest(r, stochLen), raw = NaNArr(c.length);
  for (let i = 0; i < c.length; i++) if (!isNaN(hh[i]) && !isNaN(ll[i])) raw[i] = hh[i] === ll[i] ? 0 : 100 * (r[i] - ll[i]) / (hh[i] - ll[i]);
  const k = sma(raw, kLen); return { k, d: sma(k, dLen) };
}
function stoch(h, l, c, n = 14, kLen = 3, dLen = 3) {
  const hh = highest(h, n), ll = lowest(l, n), raw = NaNArr(c.length);
  for (let i = 0; i < c.length; i++) if (!isNaN(hh[i])) raw[i] = hh[i] === ll[i] ? 0 : 100 * (c[i] - ll[i]) / (hh[i] - ll[i]);
  const k = sma(raw, kLen); return { k, d: sma(k, dLen) };
}
function roc(c, n = 10) { const o = NaNArr(c.length); for (let i = n; i < c.length; i++) o[i] = (c[i] / c[i - n] - 1) * 100; return o; }
function vwapDaily(t, h, l, c, v) { const o = NaNArr(c.length); let day = -1, pv = 0, vv = 0; for (let i = 0; i < c.length; i++) { const d = Math.floor(t[i] / 86400e3); if (d !== day) { day = d; pv = 0; vv = 0; } const tp = (h[i] + l[i] + c[i]) / 3; pv += tp * v[i]; vv += v[i]; o[i] = vv > 0 ? pv / vv : NaN; } return o; }

// ── Volume Lab (idea.txt) indicators ───────────────────────────────────────
/** Taker-buy flow is only valid on bars that have a quote volume (Binance klines). */
function hasFlowAt(d, i) { return !!(d.quoteVol && d.quoteVol.length > i && d.quoteVol[i] > 0); }
/** Per-bar taker delta in base units: buy-aggressor volume minus sell-aggressor volume. */
function deltaSeries(d) {
  const n = d.v.length, o = NaNArr(n);
  for (let i = 0; i < n; i++) if (hasFlowAt(d, i)) o[i] = 2 * (d.takerBuy ? d.takerBuy[i] : 0) - d.v[i];
  return o;
}
/** Cumulative volume delta, starting at the first bar with taker-buy flow. */
function cvdSeries(d) {
  const n = d.v.length, o = NaNArr(n); let run = 0;
  for (let i = 0; i < n; i++) if (hasFlowAt(d, i)) { run += 2 * (d.takerBuy ? d.takerBuy[i] : 0) - d.v[i]; o[i] = run; }
  return o;
}
/** Volume relative to the average volume at the same time of day (slot) over prior sessions. */
function rvolSeries(t, v, period = 20) {
  const n = v.length, o = NaNArr(n), slots = new Map();
  for (let i = 0; i < n; i++) {
    const vol = v[i]; if (!(vol > 0) || !isFinite(vol)) continue;
    const slot = ((t[i] % 86400e3) + 86400e3) % 86400e3;
    const arr = slots.get(slot) || [];
    if (arr.length >= 2) {
      let s = 0; for (const x of arr) s += x;
      const avg = s / arr.length;
      if (avg > 0) o[i] = vol / avg;
    }
    arr.push(vol); if (arr.length > period) arr.shift(); slots.set(slot, arr);
  }
  return o;
}
/** Effort vs result: high volume + one-sided taker flow + unusually small range.
 *  Returns 1 = buy-absorbed (sellers absorbing), -1 = sell-absorbed (buyers absorbing), NaN when no signal/flow. */
function absorptionSeries(d, period = 20) {
  const n = d.v.length, o = NaNArr(n), delta = deltaSeries(d);
  const vAvg = sma(d.v, period), rng = NaNArr(n);
  for (let i = 0; i < n; i++) rng[i] = d.h[i] - d.l[i];
  const rAvg = sma(rng, period);
  for (let i = 0; i < n; i++) {
    if (isNaN(delta[i]) || isNaN(vAvg[i]) || isNaN(rAvg[i]) || !(d.v[i] > 0) || !(rAvg[i] > 0)) continue;
    if (d.v[i] > 1.5 * vAvg[i] && Math.abs(delta[i]) / d.v[i] > 0.3 && rng[i] < 0.6 * rAvg[i]) o[i] = delta[i] > 0 ? 1 : -1;
  }
  return o;
}
/** Rolling volume profile: point of control, value-area high/low (70% of volume around the POC). */
function volumeProfile(d, period = 20, buckets = 24) {
  const n = d.v.length, poc = NaNArr(n), vah = NaNArr(n), val = NaNArr(n);
  const b = Math.max(4, Math.min(100, Math.round(buckets || 24)));
  for (let i = period - 1; i < n; i++) {
    let lo = Infinity, hi = -Infinity, total = 0;
    const start = i - period + 1;
    for (let j = start; j <= i; j++) { if (d.l[j] < lo) lo = d.l[j]; if (d.h[j] > hi) hi = d.h[j]; total += d.v[j] || 0; }
    if (!(total > 0) || !(hi > lo)) continue;
    const bins = new Float64Array(b);
    for (let j = start; j <= i; j++) {
      const vol = d.v[j] || 0; if (!(vol > 0)) continue;
      const tp = (d.h[j] + d.l[j] + d.c[j]) / 3;
      let k = Math.floor((tp - lo) / (hi - lo) * b); if (k < 0) k = 0; if (k >= b) k = b - 1;
      bins[k] += vol;
    }
    let peak = 0; for (let k = 1; k < b; k++) if (bins[k] > bins[peak]) peak = k;
    // Expand the value area around the POC (always taking the heavier adjacent bin) until 70% of volume.
    let a = peak, c = peak, acc = bins[peak];
    while (acc < 0.7 * total && (a > 0 || c < b - 1)) {
      const left = a > 0 ? bins[a - 1] : -1, right = c < b - 1 ? bins[c + 1] : -1;
      if (right >= left) { c++; acc += bins[c]; } else { a--; acc += bins[a]; }
    }
    const step = (hi - lo) / b;
    poc[i] = lo + (peak + 0.5) * step; val[i] = lo + a * step; vah[i] = lo + (c + 1) * step;
  }
  return { poc, vah, val };
}
/** Anchored VWAP stack: resets at each high-volume bar (> period-average volume × 2); otherwise runs from the start. */
function anchoredVwap(t, h, l, c, v, period = 20) {
  const n = c.length, o = NaNArr(n), vAvg = sma(v, period);
  let pv = 0, vv = 0;
  for (let i = 0; i < n; i++) {
    const spike = !isNaN(vAvg[i]) && vAvg[i] > 0 && v[i] > 2 * vAvg[i];
    if (spike) { pv = 0; vv = 0; }
    const vol = v[i] || 0; if (!(vol > 0)) { o[i] = vv > 0 ? pv / vv : NaN; continue; }
    pv += ((h[i] + l[i] + c[i]) / 3) * vol; vv += vol; o[i] = vv > 0 ? pv / vv : NaN;
  }
  return o;
}

module.exports = { sma, ema, wilder, rsi, macd, bbands, trueRange, atr, adx, highest, lowest, stochrsi, stoch, roc, vwapDaily,
  deltaSeries, cvdSeries, rvolSeries, absorptionSeries, volumeProfile, anchoredVwap, hasFlowAt };
