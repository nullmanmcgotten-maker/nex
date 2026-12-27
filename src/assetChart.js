/**
 * assetChart.js — Real-data asset charts (pro view).
 * Crypto  → Binance klines REST → Bybit fallback (free, no key)
 * Stocks  → Yahoo Finance chart API (free, no key)
 * Forex   → Frankfurter ECB API (free, no key)
 *
 * Data is fetched through realtime.js (apiFetch + proxy chain) and cached per
 * symbol/interval so opening the chart or switching timeframe renders from
 * memory instantly while a stale cache revalidates in the background.
 */
let _rsiInst = null, _macdInst = null, _extraCharts = [];
let _currentAsset = null, _currentCandles = [], _chartMode = 'candle', _currentInterval = '1h';
let _activeIndicators = new Set(['ema9','ema21','bb','sr','rsi','macd','vol']);
let _chartReqSeq = 0, _chartResizeTimer = null;
let _dsText = '', _dsLive = false;

const CHART_PREF_KEY = 'nexus_chart_prefs_v1';
const CHART_CACHE_TTL = { crypto: 45e3, stock: 60e3, forex: 10 * 60e3 };
const _chartCache = new Map();
const _chartInflight = new Map();

// ── INDICATOR CATALOG ─────────────────────────────────────────────────────────
// Every entry maps to a real TA.* calculation in indicators.js. Overlays draw on
// the price canvas; oscillator panes get their own Chart.js canvas below it.
const CHART_INDICATORS = [
  { id:'ema9',       group:'overlay', label:'EMA 9',                 short:'EMA9',      color:'#f5a623', hint:'fast trend' },
  { id:'ema21',      group:'overlay', label:'EMA 21',                short:'EMA21',     color:'#0096ff', hint:'trend' },
  { id:'ema50',      group:'overlay', label:'EMA 50',                short:'EMA50',     color:'#9945ff', hint:'slow trend' },
  { id:'sma20',      group:'overlay', label:'SMA 20',                short:'SMA20',     color:'#e8eaf0', hint:'mean' },
  { id:'bb',         group:'overlay', label:'Bollinger Bands (20, 2)', short:'BB',      color:'rgba(170,185,255,0.75)', hint:'volatility band' },
  { id:'keltner',    group:'overlay', label:'Keltner Channels (20, 2)', short:'Keltner', color:'rgba(0,212,170,0.75)', hint:'ATR band' },
  { id:'donchian',   group:'overlay', label:'Donchian Channels (20)', short:'Donchian',  color:'rgba(245,166,35,0.8)', hint:'breakout range' },
  { id:'sar',        group:'overlay', label:'Parabolic SAR',         short:'PSAR',      color:'#ff9f43', hint:'trailing stop dots' },
  { id:'supertrend', group:'overlay', label:'SuperTrend (10, 3)',    short:'SuperTrend',color:'#00d4aa', hint:'trend flip line' },
  { id:'sr',         group:'overlay', label:'S/R + Volume Profile POC', short:'S/R + POC', color:'#f0b90b', hint:'key levels' },
  { id:'vol',        group:'overlay', label:'Volume bars',           short:'Volume',    color:'rgba(0,212,170,0.5)', hint:'bottom 12%' },
  { id:'rsi',        group:'pane',    label:'RSI 14',                short:'RSI 14',    color:'#9945ff', hint:'momentum 0–100' },
  { id:'macd',       group:'pane',    label:'MACD 12/26/9',          short:'MACD',      color:'#0096ff', hint:'trend momentum' },
  { id:'stochrsi',   group:'pane',    label:'Stochastic RSI',        short:'StochRSI',  color:'#9945ff', hint:'fast RSI turns' },
  { id:'adx',        group:'pane',    label:'ADX / +DI / −DI (14)',  short:'ADX',       color:'#e8eaf0', hint:'trend strength' },
  { id:'cci',        group:'pane',    label:'CCI 20',                short:'CCI 20',    color:'#f5a623', hint:'±100 extremes' },
  { id:'williamsR',  group:'pane',    label:'Williams %R 14',        short:'%R 14',     color:'#0096ff', hint:'−80 / −20' },
  { id:'mfi',        group:'pane',    label:'MFI 14 (volume-weighted)', short:'MFI 14', color:'#00d4aa', hint:'20 / 80' },
  { id:'obv',        group:'pane',    label:'OBV (On-Balance Volume)', short:'OBV',     color:'#9945ff', hint:'volume flow slope' },
  { id:'cmf',        group:'pane',    label:'Chaikin Money Flow 20', short:'CMF 20',    color:'#f0b90b', hint:'accumulation' },
  { id:'roc',        group:'pane',    label:'Rate of Change 12',     short:'ROC 12',    color:'#00d4aa', hint:'% momentum' },
  { id:'aroon',      group:'pane',    label:'Aroon 25',              short:'Aroon 25',  color:'#00d4aa', hint:'trend freshness' },
];
const IND_BY_ID = Object.fromEntries(CHART_INDICATORS.map(i => [i.id, i]));

function saveChartPrefs() {
  try { localStorage.setItem(CHART_PREF_KEY, JSON.stringify({ ind: [..._activeIndicators], mode: _chartMode })); } catch (e) {}
}
function restoreChartPrefs() {
  try {
    const s = JSON.parse(localStorage.getItem(CHART_PREF_KEY) || 'null');
    if (!s) return;
    if (Array.isArray(s.ind)) _activeIndicators = new Set(s.ind.filter(id => IND_BY_ID[id]));
    if (s.mode === 'line' || s.mode === 'candle') _chartMode = s.mode;
  } catch (e) {}
}
restoreChartPrefs();

// ── DATA CACHE + BACKGROUND PREFETCH ──────────────────────────────────────────
function _chartKey(sym, type, interval) { return `${type}|${sym}|${interval}`; }

function getCachedChart(sym, type, interval = '1h') {
  const e = _chartCache.get(_chartKey(sym, type, interval));
  if (!e) return null;
  const ttl = CHART_CACHE_TTL[type] || 60e3;
  return { ...e, stale: Date.now() - e.ts > ttl };
}

async function _fetchChartSource(sym, type, interval) {
  if (type === 'crypto') {
    const binInterval = { '1h': '1h', '4h': '4h', '1d': '1d' }[interval] || '1h';
    const limit = { '1h': 150, '4h': 120, '1d': 180 }[interval] || 150;
    const candles = await fetchBinanceKlines(sym, binInterval, limit);
    return { candles, source: candles ? '● Binance klines (live)' : '⚠ Binance unavailable' };
  }
  if (type === 'stock') {
    const candles = await fetchStockOHLC(sym, interval);
    return { candles, source: candles ? '● Yahoo Finance (live)' : '⚠ Yahoo unavailable' };
  }
  if (type === 'forex') {
    const candles = await fetchForexOHLCData(sym, interval);
    return { candles, source: candles ? '● Frankfurter ECB API (live)' : '⚠ Frankfurter unavailable' };
  }
  return { candles: null, source: '⚠ Unknown asset type' };
}

/** Fetch and cache one chart series. Concurrent calls for the same key share a
 *  single request. `force` bypasses a fresh cache entry (stale revalidation). */
function prefetchChartData(sym, type, interval = '1h', opts = {}) {
  const force = !!opts.force;
  if (!sym || !type) return Promise.resolve({ candles: null, source: '⚠ Missing symbol', ts: Date.now(), error: 'Missing symbol' });
  const key = _chartKey(sym, type, interval);
  if (!force) {
    const hit = getCachedChart(sym, type, interval);
    if (hit && !hit.stale) return Promise.resolve(hit);
  }
  if (_chartInflight.has(key)) return _chartInflight.get(key);
  const p = _fetchChartSource(sym, type, interval).then(res => {
    if (res.candles && res.candles.length >= 5) {
      const entry = { candles: res.candles, source: res.source, ts: Date.now() };
      _chartCache.set(key, entry);
      return entry;
    }
    return {
      candles: null, source: res.source || '⚠ Data unavailable', ts: Date.now(),
      error: window._lastOHLCError?.[sym] || 'No usable candles returned',
    };
  }).catch(e => ({
    candles: null, source: '⚠ Data unavailable', ts: Date.now(), error: e.message || String(e),
  })).finally(() => { if (_chartInflight.get(key) === p) _chartInflight.delete(key); });
  _chartInflight.set(key, p);
  return p;
}

/** Warm chart data for the current environment's positions + watchlist in the
 *  background, one request at a time so opening a chart is instant. */
function prefetchChartsInBackground() {
  if (typeof document !== 'undefined' && document.hidden) return;
  let grepEnv = 'crypto';
  try { grepEnv = typeof getEnv === 'function' ? getEnv() : (window.NEXUS_ENV || 'crypto'); } catch (e) {}
  const seen = new Set(), targets = [];
  const add = (sym, type) => {
    if (!sym || !type) return;
    if (grepEnv === 'forex' ? type !== 'forex' : type === 'forex') return;
    const k = type + '|' + sym;
    if (seen.has(k)) return;
    seen.add(k);
    targets.push({ sym, type });
  };
  try { (typeof positions !== 'undefined' ? positions : []).forEach(p => add(p.sym, p.type)); } catch (e) {}
  try { (typeof watchlist !== 'undefined' ? watchlist : []).forEach(w => add(w.sym, w.type)); } catch (e) {}
  const list = targets.slice(0, 16);
  let i = 0;
  const step = () => {
    if (i >= list.length) return;
    const t = list[i++];
    const hit = getCachedChart(t.sym, t.type, _currentInterval);
    if (!hit || hit.stale) prefetchChartData(t.sym, t.type, _currentInterval).catch(() => {});
    setTimeout(step, 180);
  };
  setTimeout(step, 300);
}
window.prefetchChartData = prefetchChartData;
window.prefetchChartsInBackground = prefetchChartsInBackground;
window.getCachedChartData = getCachedChart;

// ── OPEN / CLOSE ──────────────────────────────────────────────────────────────
async function openAssetChart(sym, name, type) {
  const modal = document.getElementById('assetChartModal');
  if (!modal) return;
  if (!['crypto', 'stock', 'forex'].includes(type)) type = 'crypto';
  modal.classList.remove('hidden');
  document.getElementById('assetChartTitle').textContent = `${sym}  ·  ${name || sym}`;
  document.getElementById('assetSignals').innerHTML = '';
  document.getElementById('assetChartMeta').innerHTML = '';
  _currentAsset = { sym, name, type };
  _currentCandles = [];
  syncChartControls();
  resetChartView();
  await loadAndRender(sym, name, type, _currentInterval);
}

function closeAssetChart() {
  const modal = document.getElementById('assetChartModal');
  if (!modal) return;
  modal.classList.add('hidden');
  clearTimeout(_chartRenderTimer); _chartRenderTimer = null;
  toggleChartFullscreen(false);
  toggleIndicatorPanel(false);
  destroySubCharts();
  _currentAsset = null;
  _currentCandles = [];
  _chartReqSeq++;
}

function syncChartControls() {
  document.querySelectorAll('.chart-int-btn[data-int]').forEach(b => {
    const on = b.dataset.int === _currentInterval;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const modeBtn = document.getElementById('chartModeBtn');
  if (modeBtn) modeBtn.textContent = _chartMode === 'candle' ? '🕯 Candle' : '📈 Line';
  syncIndicatorButtons();
}

// ── DATA FETCHERS (wrappers kept for compatibility) ───────────────────────────
async function fetchStockOHLC(sym, interval = '1h') {
  if (typeof fetchYahooOHLC === 'function') {
    const candles = await fetchYahooOHLC(sym, interval);
    if (candles && candles.length >= 5) return candles;
  }
  return null;
}

async function fetchForexOHLCData(sym, interval = '1h') {
  if (typeof fetchForexOHLC === 'function') {
    const days = { '1h': 30, '4h': 90, '1d': 365 }[interval] || 30;
    const candles = await fetchForexOHLC(sym, days);
    if (candles && candles.length >= 5) return candles;
  }
  return null;
}

// ── LOAD & RENDER ─────────────────────────────────────────────────────────────
async function loadAndRender(sym, name, type, interval, opts = {}) {
  const reqId = ++_chartReqSeq;
  const isCurrent = () => reqId === _chartReqSeq && _currentAsset && _currentAsset.sym === sym && _currentInterval === interval;
  const cached = getCachedChart(sym, type, interval);

  // 1. Instant paint from cache (stale-while-revalidate).
  if (cached && cached.candles) {
    applyChartData(sym, cached.candles, type, cached.source, true);
    if (!cached.stale && !opts.force) return;
    const entry = await prefetchChartData(sym, type, interval, { force: true });
    if (!isCurrent()) return;
    if (entry.candles && entry.candles.length >= 5) {
      applyChartData(sym, entry.candles, type, entry.source, false);
    } else {
      showChartError(sym, entry, true);
    }
    return;
  }

  // 2. Cold fetch — show the modal immediately with a loading overlay.
  showChartLoading(true, `Loading ${sym} ${interval.toUpperCase()} data…`);
  const entry = await prefetchChartData(sym, type, interval, { force: !!opts.force });
  if (!isCurrent()) return;
  if (!entry.candles || entry.candles.length < 5) {
    showChartError(sym, entry, false);
    return;
  }
  applyChartData(sym, entry.candles, type, entry.source, false);
}

function applyChartData(sym, candles, type, source, cached) {
  _currentCandles = candles;
  showChartLoading(false);
  setDataSource(source + (cached ? ' · cached' : ''), true);
  document.getElementById('assetChartMeta').innerHTML = '';
  renderAll(sym, candles, type);
}

function showChartError(sym, entry, hadCached) {
  showChartLoading(false);
  const reason = entry?.error || window._lastOHLCError?.[sym];
  setDataSource((entry?.source || '⚠ Data unavailable') + (hadCached ? ' · cached' : ''), false);
  const msg = reason
    ? `⚠ Could not load chart data for ${sym}: ${reason}`
    : `⚠ Could not fetch live data for ${sym}. The exchange/data API may be rate-limiting or unreachable right now.`;
  document.getElementById('assetChartMeta').innerHTML =
    `<span style="color:var(--amber);font-family:var(--mono);font-size:12px;">${esc(msg)}${hadCached ? ' — showing last cached candles.' : ''}</span>`;
  if (!hadCached) {
    _currentCandles = [];
    destroySubCharts();
    clearMainCanvas();
    document.getElementById('assetSignals').innerHTML = '';
    document.getElementById('pane-rsi').hidden = true;
    document.getElementById('pane-macd').hidden = true;
    const extra = document.getElementById('assetExtraPanes'); if (extra) extra.innerHTML = '';
  }
}

function resetChartView() {
  destroySubCharts();
  clearMainCanvas();
  showChartLoading(false);
  const extra = document.getElementById('assetExtraPanes'); if (extra) extra.innerHTML = '';
  setDataSource('', false);
  const rsi = document.getElementById('pane-rsi'); if (rsi) rsi.hidden = true;
  const macd = document.getElementById('pane-macd'); if (macd) macd.hidden = true;
}

function clearMainCanvas() {
  const canvas = document.getElementById('assetMainChart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
}

function renderAll(sym, candles, type) {
  _currentCandles = candles;
  const closes = candles.map(c => safeNum(c.c));
  drawCandleChart(sym, candles, closes);
  renderRsiPane(closes);
  renderMacdPane(closes);
  renderExtraPanes(candles, closes);
  renderChartMeta(sym, candles, closes);
  renderSignals(closes, candles);
  renderLegend();
}

function redrawMainChart() {
  if (!_currentAsset || !_currentCandles.length) return;
  const canvas = document.getElementById('assetMainChart');
  if (!canvas || !canvas.clientWidth || !canvas.clientHeight) return;
  drawCandleChart(_currentAsset.sym, _currentCandles, _currentCandles.map(c => safeNum(c.c)));
}

// ── NATIVE CANVAS CANDLESTICK RENDERER ───────────────────────────────────────
function drawCandleChart(sym, candles, closes) {
  const canvas = document.getElementById('assetMainChart');
  if (!canvas) return;
  const W = canvas.clientWidth || 800, H = canvas.clientHeight || 320;
  if (!W || !H) return;
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  const n = candles.length;
  if (!n) return;

  const PAD_L = 10, PAD_R = 70, PAD_T = 18, PAD_B = 28;
  const cW = Math.max(10, W - PAD_L - PAD_R), cH = Math.max(10, H - PAD_T - PAD_B);
  const need = id => _activeIndicators.has(id);
  const validNum = v => v != null && typeof v === 'number' && isFinite(v) && v > 0;

  // Compute active overlays once; also used for auto price-range scaling.
  const e9  = need('ema9')  ? TA.ema(closes, 9)  : null;
  const e21 = need('ema21') ? TA.ema(closes, 21) : null;
  const e50 = need('ema50') ? TA.ema(closes, 50) : null;
  const sma20 = need('sma20') ? TA.sma(closes, 20) : null;
  const bb = need('bb') ? TA.bollinger(closes, 20) : null;
  const kelt = need('keltner') ? TA.keltner(candles, 20, 2) : null;
  const donch = need('donchian') ? TA.donchian(candles, 20) : null;
  const sar = need('sar') ? TA.parabolicSar(candles) : null;
  const st = need('supertrend') ? TA.superTrend(candles) : null;

  let allP = [];
  candles.forEach(c => { if (validNum(safeNum(c.h))) allP.push(safeNum(c.h)); if (validNum(safeNum(c.l))) allP.push(safeNum(c.l)); });
  const addRange = arr => { if (Array.isArray(arr)) for (const v of arr) if (validNum(v)) allP.push(v); };
  addRange(e9); addRange(e21); addRange(e50); addRange(sma20);
  if (bb) { addRange(bb.upper); addRange(bb.lower); }
  if (kelt) { addRange(kelt.upper); addRange(kelt.lower); }
  if (donch) { addRange(donch.upper); addRange(donch.lower); }
  if (sar) addRange(sar);
  if (st) addRange(st.line);
  if (!allP.length) allP = closes.filter(validNum);
  if (!allP.length) return;
  let pMin = Math.min(...allP), pMax = Math.max(...allP);
  if (pMin === pMax) { pMin *= 0.995; pMax *= 1.005; }
  const padP = (pMax - pMin) * 0.04;
  pMin -= padP; pMax += padP;
  const pRng = pMax - pMin || 1;

  const xS = i => PAD_L + (n > 1 ? (i / (n - 1)) * cW : cW / 2);
  const yS = p => PAD_T + cH - ((p - pMin) / pRng) * cH;

  // Grid
  ctx.strokeStyle = 'rgba(255,255,255,0.04)'; ctx.lineWidth = 1;
  for (let j = 0; j <= 5; j++) { const y = PAD_T + (j / 5) * cH; ctx.beginPath(); ctx.moveTo(PAD_L, y); ctx.lineTo(W - PAD_R, y); ctx.stroke(); }
  for (let j = 0; j <= 6; j++) { const x = PAD_L + (j / 6) * cW; ctx.beginPath(); ctx.moveTo(x, PAD_T); ctx.lineTo(x, PAD_T + cH); ctx.stroke(); }

  // Y-axis labels — decimals follow the visible range so FX charts stay readable.
  const priceDec = pRng < 0.005 ? 5 : pRng < 0.05 ? 4 : pRng < 1 ? 3 : pRng < 100 ? 2 : 0;
  const fmtAxis = p => '$' + p.toFixed(priceDec);
  ctx.fillStyle = '#5a6880'; ctx.font = '10px IBM Plex Mono,monospace'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  for (let j = 0; j <= 5; j++) {
    const p = pMin + (1 - j / 5) * pRng, y = PAD_T + (j / 5) * cH;
    ctx.fillText(fmtAxis(p), W - PAD_R + 4, y);
  }

  // X-axis labels
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  const lstep = Math.max(1, Math.floor(n / 6));
  for (let i = 0; i < n; i += lstep) {
    const d = new Date(candles[i].t);
    const lbl = _currentInterval === '1d'
      ? `${d.getMonth() + 1}/${d.getDate()}`
      : `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    ctx.fillText(lbl, xS(i), PAD_T + cH + 5);
  }

  const drawLine = (arr, col, width = 1.3, dash = []) => {
    if (!Array.isArray(arr)) return;
    ctx.beginPath(); ctx.strokeStyle = col; ctx.lineWidth = width; ctx.setLineDash(dash);
    let started = false;
    for (let i = 0; i < arr.length && i < n; i++) {
      const v = arr[i];
      if (v == null || !isFinite(v)) { started = false; continue; }
      const x = xS(i), y = yS(v);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke(); ctx.setLineDash([]);
  };
  const drawBand = (upper, lower, fillCol, lineCol, dash = [4, 4]) => {
    if (!Array.isArray(upper) || !Array.isArray(lower)) return;
    const vi = [];
    for (let i = 0; i < n; i++) if (upper[i] != null && lower[i] != null && isFinite(upper[i]) && isFinite(lower[i])) vi.push(i);
    if (vi.length > 1) {
      ctx.beginPath();
      ctx.moveTo(xS(vi[0]), yS(upper[vi[0]]));
      vi.forEach(i => ctx.lineTo(xS(i), yS(upper[i])));
      vi.slice().reverse().forEach(i => ctx.lineTo(xS(i), yS(lower[i])));
      ctx.closePath(); ctx.fillStyle = fillCol; ctx.fill();
    }
    drawLine(upper, lineCol, 1, dash);
    drawLine(lower, lineCol, 1, dash);
  };

  // Bollinger Bands
  if (bb) {
    drawBand(bb.upper, bb.lower, 'rgba(120,140,255,0.06)', 'rgba(170,185,255,0.55)');
    drawLine(bb.middle, 'rgba(170,185,255,0.25)', 1, [2, 5]);
  }
  // Keltner Channels
  if (kelt) {
    drawBand(kelt.upper, kelt.lower, 'rgba(0,212,170,0.045)', 'rgba(0,212,170,0.5)');
    drawLine(kelt.middle, 'rgba(0,212,170,0.22)', 1, [2, 5]);
  }
  // Donchian Channels
  if (donch) {
    drawLine(donch.upper, 'rgba(245,166,35,0.65)', 1, [5, 3]);
    drawLine(donch.lower, 'rgba(245,166,35,0.65)', 1, [5, 3]);
    drawLine(donch.middle, 'rgba(245,166,35,0.22)', 1, [2, 5]);
  }
  // SuperTrend segments coloured by trend direction
  if (st && Array.isArray(st.line)) {
    for (let i = 1; i < n; i++) {
      const a = st.line[i - 1], b = st.line[i];
      if (a == null || b == null || !isFinite(a) || !isFinite(b)) continue;
      ctx.beginPath(); ctx.strokeStyle = st.trend[i] === 1 ? 'rgba(0,212,170,0.85)' : 'rgba(255,77,106,0.85)';
      ctx.lineWidth = 1.8; ctx.setLineDash([]);
      ctx.moveTo(xS(i - 1), yS(a)); ctx.lineTo(xS(i), yS(b)); ctx.stroke();
    }
  }
  // Parabolic SAR dots
  if (Array.isArray(sar)) {
    for (let i = 0; i < n; i++) {
      const v = sar[i]; if (v == null || !isFinite(v)) continue;
      ctx.beginPath(); ctx.fillStyle = v < safeNum(candles[i].c) ? '#00d4aa' : '#ff4d6a';
      ctx.arc(xS(i), yS(v), 2, 0, Math.PI * 2); ctx.fill();
    }
  }
  // Moving averages
  if (e9)  drawLine(e9, '#f5a623', 1.3);
  if (e21) drawLine(e21, '#0096ff', 1.3);
  if (e50) drawLine(e50, '#9945ff', 1.3);
  if (sma20) drawLine(sma20, 'rgba(232,234,240,0.75)', 1.2, [4, 3]);

  // Volume bars (bottom 12%)
  if (need('vol')) {
    const maxV = Math.max(...candles.map(c => safeNum(c.v))) || 0;
    const cw = Math.max(1, Math.min(12, (cW / n) * 0.7));
    const vH = cH * 0.12;
    if (maxV > 0) {
      candles.forEach((c, i) => {
        const vol = safeNum(c.v); if (!vol) return;
        const x = xS(i), vh = (vol / maxV) * vH;
        ctx.fillStyle = safeNum(c.c) >= safeNum(c.o) ? 'rgba(0,212,170,0.25)' : 'rgba(255,77,106,0.25)';
        ctx.fillRect(x - cw / 2, PAD_T + cH - vh, cw, vh);
      });
    }
  }

  // Candles or Line
  if (_chartMode === 'candle') {
    const cw = Math.max(1.5, Math.min(13, (cW / n) * 0.68));
    candles.forEach((c, i) => {
      const x = xS(i), isUp = safeNum(c.c) >= safeNum(c.o);
      const col = isUp ? '#00d4aa' : '#ff4d6a';
      const yO = yS(safeNum(c.o)), yC = yS(safeNum(c.c)), yH = yS(safeNum(c.h)), yL = yS(safeNum(c.l));
      const top = Math.min(yO, yC), bot = Math.max(yO, yC), bH = Math.max(1, bot - top);
      ctx.strokeStyle = col; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, yH); ctx.lineTo(x, yL); ctx.stroke();
      ctx.fillStyle = isUp ? 'rgba(0,212,170,0.8)' : 'rgba(255,77,106,0.8)';
      ctx.fillRect(x - cw / 2, top, cw, bH);
      ctx.strokeStyle = col; ctx.lineWidth = 0.5; ctx.strokeRect(x - cw / 2, top, cw, bH);
    });
  } else {
    const isUp = closes[closes.length - 1] >= closes[0], lc = isUp ? '#00d4aa' : '#ff4d6a';
    const grad = ctx.createLinearGradient(0, PAD_T, 0, PAD_T + cH);
    grad.addColorStop(0, isUp ? 'rgba(0,212,170,0.18)' : 'rgba(255,77,106,0.18)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.beginPath();
    closes.forEach((p, i) => { i === 0 ? ctx.moveTo(xS(i), yS(p)) : ctx.lineTo(xS(i), yS(p)); });
    ctx.strokeStyle = lc; ctx.lineWidth = 2; ctx.stroke();
    ctx.lineTo(xS(n - 1), PAD_T + cH); ctx.lineTo(PAD_L, PAD_T + cH); ctx.closePath();
    ctx.fillStyle = grad; ctx.fill();
  }

  // Last price line + tag
  const lp = closes[closes.length - 1], ly = yS(lp);
  ctx.beginPath(); ctx.strokeStyle = 'rgba(255,255,255,0.2)'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
  ctx.moveTo(PAD_L, ly); ctx.lineTo(W - PAD_R, ly); ctx.stroke(); ctx.setLineDash([]);
  const isUp2 = closes[closes.length - 1] >= closes[0];
  ctx.fillStyle = isUp2 ? '#00d4aa' : '#ff4d6a'; ctx.font = 'bold 11px IBM Plex Mono,monospace'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText(fmtAxis(lp), W - PAD_R + 4, ly);

  // Support/Resistance + Volume Profile POC
  if (need('sr') && typeof computeSupportResistance === 'function') {
    const sr = computeSupportResistance(candles);
    const vp = typeof computeVolumeProfile === 'function' ? computeVolumeProfile(candles) : null;
    const drawLevel = (price, color, label, dash) => {
      if (price < pMin || price > pMax) return;
      const y = yS(price);
      ctx.beginPath(); ctx.strokeStyle = color; ctx.lineWidth = 1; ctx.setLineDash(dash);
      ctx.moveTo(PAD_L, y); ctx.lineTo(W - PAD_R, y); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = color; ctx.font = '9px IBM Plex Mono,monospace'; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
      ctx.fillText(label, PAD_L + 4, y - 2);
    };
    if (sr) {
      (sr.resistance || []).forEach(l => drawLevel(l.price, 'rgba(255,77,106,0.55)', `R ${fmtAxis(l.price)} (${l.touches}x)`, [6, 4]));
      (sr.support || []).forEach(l => drawLevel(l.price, 'rgba(0,212,170,0.55)', `S ${fmtAxis(l.price)} (${l.touches}x)`, [6, 4]));
    }
    if (vp) drawLevel(vp.poc, 'rgba(240,185,11,0.7)', `POC ${fmtAxis(vp.poc)}`, [2, 3]);
  }
}

// ── RSI / MACD / EXTRA PANES (Chart.js) ───────────────────────────────────────
function _destroyInst(inst) { if (inst) { try { inst.destroy(); } catch (e) {} } return null; }
function destroySubCharts() {
  _rsiInst = _destroyInst(_rsiInst);
  _macdInst = _destroyInst(_macdInst);
  _extraCharts.forEach(c => _destroyInst(c));
  _extraCharts = [];
}

function _paneScales(min, max) {
  const y = {
    position: 'right', grid: { color: 'rgba(255,255,255,0.03)' },
    ticks: { color: '#5a6880', font: { family: "'IBM Plex Mono'", size: 9 } },
  };
  if (min != null) y.min = min;
  if (max != null) y.max = max;
  return { x: { display: false }, y };
}

function _paneOptions(min, max) {
  return {
    responsive: true, maintainAspectRatio: false, animation: { duration: 160 },
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: { backgroundColor: '#131920', titleFont: { size: 10 }, bodyFont: { size: 10 } },
    },
    scales: _paneScales(min, max),
  };
}

function _paneLineStyle(ds) {
  return {
    borderWidth: 1.5, pointRadius: 0, fill: false, tension: 0.25, spanGaps: true,
    borderColor: ds.color, backgroundColor: ds.color, ...ds.extra,
  };
}

function _guideDatasets(n, guides) {
  if (!guides || !guides.length) return [];
  return guides.map(([value, color]) => ({
    label: 'guide', data: new Array(n).fill(value),
    borderColor: color, borderWidth: 1, borderDash: [4, 4], pointRadius: 0, fill: false, tension: 0, spanGaps: true,
  }));
}

function renderRsiPane(closes) {
  const pane = document.getElementById('pane-rsi');
  if (!pane) return;
  if (!_activeIndicators.has('rsi')) {
    pane.hidden = true;
    _rsiInst = _destroyInst(_rsiInst);
    return;
  }
  pane.hidden = false;
  if (!closes.length) return;
  drawRsiChart(TA.rsi(closes, 14));
}

function renderMacdPane(closes) {
  const pane = document.getElementById('pane-macd');
  if (!pane) return;
  if (!_activeIndicators.has('macd')) {
    pane.hidden = true;
    _macdInst = _destroyInst(_macdInst);
    return;
  }
  pane.hidden = false;
  if (!closes.length) return;
  drawMacdChart(TA.macd(closes));
}

function drawRsiChart(rsiV) {
  const rc = document.getElementById('assetRsiChart'); if (!rc) return;
  _rsiInst = _destroyInst(_rsiInst);
  _rsiInst = new Chart(rc.getContext('2d'), {
    type: 'line',
    data: { labels: rsiV.map((_, i) => i), datasets: [
      { data: rsiV, borderColor: '#9945ff', borderWidth: 1.5, pointRadius: 0, fill: false, tension: 0.3, spanGaps: true },
      { data: new Array(rsiV.length).fill(70), borderColor: 'rgba(255,77,106,0.4)', borderWidth: 1, borderDash: [4, 4], pointRadius: 0, fill: false },
      { data: new Array(rsiV.length).fill(30), borderColor: 'rgba(0,212,170,0.4)', borderWidth: 1, borderDash: [4, 4], pointRadius: 0, fill: false },
    ] },
    options: _paneOptions(0, 100),
  });
}

function drawMacdChart(macdR) {
  const xc = document.getElementById('assetMacdChart'); if (!xc) return;
  _macdInst = _destroyInst(_macdInst);
  _macdInst = new Chart(xc.getContext('2d'), {
    type: 'bar',
    data: { labels: macdR.histogram.map((_, i) => i), datasets: [
      { type: 'bar', data: macdR.histogram, backgroundColor: macdR.histogram.map(v => v >= 0 ? 'rgba(0,212,170,0.6)' : 'rgba(255,77,106,0.6)'), borderWidth: 0.5 },
      { type: 'line', data: macdR.macd, borderColor: '#0096ff', borderWidth: 1.5, pointRadius: 0, fill: false, tension: 0.3, spanGaps: true },
      { type: 'line', data: macdR.signal, borderColor: '#f5a623', borderWidth: 1.5, pointRadius: 0, fill: false, tension: 0.3, spanGaps: true },
    ] },
    options: _paneOptions(null, null),
  });
}

function _oscSeries(id, candles, closes) {
  const n = closes.length;
  const spec = (label, data, color, extra) => ({ label, data: (data || []).map(v => (v == null || !isFinite(v)) ? null : v), color, extra });
  switch (id) {
    case 'stochrsi': {
      if (n < 30) return null;
      const r = TA.stochRsi(closes, 14, 14, 3, 3);
      return { series: [spec('K', r.k, '#9945ff'), spec('D', r.d, '#f5a623')], min: 0, max: 100, guides: [[80, 'rgba(255,77,106,0.4)'], [20, 'rgba(0,212,170,0.4)']] };
    }
    case 'adx': {
      if (n < 30) return null;
      const r = TA.adx(candles, 14);
      return { series: [spec('ADX', r.adx, '#e8eaf0', { borderWidth: 1.8 }), spec('+DI', r.plusDI, '#00d4aa'), spec('−DI', r.minusDI, '#ff4d6a')], min: 0, max: null, guides: [[25, 'rgba(245,166,35,0.4)']] };
    }
    case 'cci':
      if (n < 25) return null;
      return { series: [spec('CCI 20', TA.cci(candles, 20), '#f5a623')], min: null, max: null, guides: [[100, 'rgba(255,77,106,0.4)'], [-100, 'rgba(0,212,170,0.4)']] };
    case 'williamsR':
      if (n < 18) return null;
      return { series: [spec('%R 14', TA.williamsR(candles, 14), '#0096ff')], min: -100, max: 0, guides: [[-20, 'rgba(255,77,106,0.4)'], [-80, 'rgba(0,212,170,0.4)']] };
    case 'mfi':
      if (n < 18) return null;
      return { series: [spec('MFI 14', TA.mfi(candles, 14), '#00d4aa')], min: 0, max: 100, guides: [[80, 'rgba(255,77,106,0.4)'], [20, 'rgba(0,212,170,0.4)']] };
    case 'obv':
      if (n < 5) return null;
      return { series: [spec('OBV', TA.obv(candles), '#9945ff')], min: null, max: null, guides: [] };
    case 'cmf':
      if (n < 25) return null;
      return { series: [spec('CMF 20', TA.cmf(candles, 20), '#f0b90b')], min: null, max: null, guides: [[0, 'rgba(255,255,255,0.18)']] };
    case 'roc':
      if (n < 16) return null;
      return { series: [spec('ROC 12', TA.roc(closes, 12), '#00d4aa')], min: null, max: null, guides: [[0, 'rgba(255,255,255,0.18)']] };
    case 'aroon': {
      if (n < 28) return null;
      const r = TA.aroon(candles, 25);
      return { series: [spec('Aroon Up', r.up, '#00d4aa'), spec('Aroon Down', r.down, '#ff4d6a')], min: 0, max: 100, guides: [[70, 'rgba(245,166,35,0.22)']] };
    }
  }
  return null;
}

function renderExtraPanes(candles, closes) {
  const wrap = document.getElementById('assetExtraPanes'); if (!wrap) return;
  _extraCharts.forEach(c => _destroyInst(c));
  _extraCharts = [];
  wrap.innerHTML = '';
  const defs = CHART_INDICATORS.filter(i => i.group === 'pane' && i.id !== 'rsi' && i.id !== 'macd' && _activeIndicators.has(i.id));
  if (!defs.length) return;
  const labels = closes.map((_, i) => i);
  defs.forEach(def => {
    const pane = document.createElement('div');
    pane.className = 'chart-pane';
    pane.dataset.indPane = def.id;
    const lbl = document.createElement('div');
    lbl.className = 'chart-pane-lbl';
    lbl.innerHTML = `<span style="color:var(--muted);letter-spacing:.1em;">${esc(def.label)}</span>`;
    const sub = document.createElement('div');
    sub.className = 'chart-sub-wrap';
    const canvas = document.createElement('canvas');
    sub.appendChild(canvas);
    pane.appendChild(lbl); pane.appendChild(sub); wrap.appendChild(pane);

    const data = _oscSeries(def.id, candles, closes);
    const hasValues = data && data.series.some(s => s.data.some(v => v != null));
    if (!hasValues) {
      sub.innerHTML = `<div class="chart-pane-empty">Need more candles for ${esc(def.label)} on this timeframe.</div>`;
      return;
    }
    // Legend chips in the pane header
    data.series.forEach(s => {
      const chip = document.createElement('span');
      chip.style.color = s.color;
      chip.textContent = '━ ' + s.label;
      lbl.appendChild(chip);
    });
    const datasets = data.series.map(s => ({ label: s.label, data: s.data, ..._paneLineStyle(s) }));
    _guideDatasets(closes.length, data.guides).forEach(g => datasets.push(g));
    try {
      const chart = new Chart(canvas.getContext('2d'), {
        type: 'line',
        data: { labels, datasets },
        options: _paneOptions(data.min, data.max),
      });
      _extraCharts.push(chart);
    } catch (e) {
      sub.innerHTML = `<div class="chart-pane-empty">Could not render ${esc(def.label)}: ${esc(e.message)}</div>`;
    }
  });
}

function resizeSubCharts() {
  [_rsiInst, _macdInst, ..._extraCharts].forEach(c => { try { c && c.resize(); } catch (e) {} });
}

// ── META / SIGNALS / LEGEND ───────────────────────────────────────────────────
function renderChartMeta(sym, candles, closes) {
  const last = closes[closes.length - 1], first = closes[0];
  const high = Math.max(...candles.map(c => safeNum(c.h))), low = Math.min(...candles.map(c => safeNum(c.l)));
  const chgPct = first ? ((last - first) / first * 100) : 0, isUp = chgPct >= 0;
  const atrArr = TA.atr(candles, 14).filter(v => v != null && isFinite(v));
  const atr = atrArr.length ? atrArr[atrArr.length - 1] : 0;
  const dec = last >= 1 ? 2 : 5;
  document.getElementById('assetChartMeta').innerHTML = `
    <div style="display:flex;align-items:center;gap:18px;flex-wrap:wrap;">
      <span style="font-family:var(--mono);font-size:19px;font-weight:700;color:${isUp ? 'var(--green)' : 'var(--red)'};">
        ${last >= 1 ? '$' + fmtNum(last, 2) : '$' + last.toFixed(5)} &nbsp;${isUp ? '▲' : '▼'}${Math.abs(chgPct).toFixed(2)}%
      </span>
      <span style="font-family:var(--mono);font-size:12px;color:var(--muted);">
        H:${'$' + high.toFixed(dec)} &nbsp;L:${'$' + low.toFixed(dec)}
      </span>
      <span style="font-family:var(--mono);font-size:12px;color:var(--amber);">ATR(14): ${'$' + atr.toFixed(dec)}</span>
      <span style="font-family:var(--mono);font-size:11px;color:var(--muted);">${candles.length} bars · ${_currentInterval.toUpperCase()}</span>
    </div>`;
}

function renderSignals(closes, candles) {
  const signals = TA.generateSignals(closes, candles);
  const C = { buy: 'var(--green)', sell: 'var(--red)', neut: 'var(--muted)', green: 'var(--green)', red: 'var(--red)', amber: 'var(--amber)', info: 'var(--muted)' };
  document.getElementById('assetSignals').innerHTML = signals.map(s => `
    <div style="display:flex;align-items:flex-start;gap:10px;padding:8px 0;border-bottom:1px solid var(--border);color:${C[s.type] || 'var(--muted)'};${s.bold ? 'font-weight:700;font-size:13px;' : 'font-size:12.5px;'}font-family:var(--mono);line-height:1.45;">
      <span style="width:14px;flex:0 0 14px;">${s.type === 'buy' ? '▲' : s.type === 'sell' ? '▼' : '●'}</span><span>${esc(s.text)}</span>
    </div>`).join('');
}

function renderLegend() {
  const el = document.getElementById('chartLegend'); if (!el) return;
  const active = CHART_INDICATORS.filter(i => _activeIndicators.has(i.id));
  el.innerHTML = active.map(i => {
    const isPane = i.group === 'pane';
    const sw = isPane
      ? `<span style="background:none;border-top:2px solid ${i.color};height:0;width:18px;"></span>`
      : `<span style="background:${i.color};${i.id === 'vol' ? 'height:8px;border-radius:2px;' : ''}"></span>`;
    return `<div class="ind-dot" title="${esc(i.label)}">${sw}${esc(i.short)}</div>`;
  }).join('') + `<div id="chartDataSource" class="chart-ds-slot"></div>`;
  paintDataSource();
}

function setDataSource(text, live) {
  _dsText = text || ''; _dsLive = !!live;
  paintDataSource();
}
function paintDataSource() {
  const el = document.getElementById('chartDataSource'); if (!el) return;
  el.innerHTML = _dsText ? `<span class="data-source-badge ${_dsLive ? 'live' : ''}">${esc(_dsText)}</span>` : '';
}

function showChartLoading(show, msg) {
  const el = document.getElementById('chartLoading'); if (!el) return;
  el.hidden = !show;
  if (show) el.innerHTML = `<span class="chart-spinner" aria-hidden="true"></span><span>${esc(msg || 'Loading…')}</span>`;
}

// ── CONTROLS ──────────────────────────────────────────────────────────────────
async function changeChartInterval(interval, btn) {
  if (!_currentAsset) return;
  if (!['1h', '4h', '1d'].includes(interval)) return;
  _currentInterval = interval;
  document.querySelectorAll('.chart-int-btn[data-int]').forEach(b => {
    const on = b.dataset.int === interval;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  await loadAndRender(_currentAsset.sym, _currentAsset.name, _currentAsset.type, interval);
}

function toggleChartMode() {
  _chartMode = _chartMode === 'candle' ? 'line' : 'candle';
  saveChartPrefs();
  const btn = document.getElementById('chartModeBtn');
  if (btn) btn.textContent = _chartMode === 'candle' ? '🕯 Candle' : '📈 Line';
  redrawMainChart();
}

function syncIndicatorButtons() {
  document.querySelectorAll('#chartIndPanel [data-ind]').forEach(b => {
    const on = _activeIndicators.has(b.dataset.ind);
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const btn = document.getElementById('chartIndBtn');
  if (btn) btn.textContent = `ƒ Indicators (${_activeIndicators.size})`;
  const panel = document.getElementById('chartIndPanel');
  const count = panel && panel.querySelector('.ind-panel-hd span');
  if (count) count.textContent = `Click to add/remove · saved in this browser · ${_activeIndicators.size} active`;
}

function renderIndicatorPanel() {
  const el = document.getElementById('chartIndPanel'); if (!el) return;
  const btns = group => CHART_INDICATORS.filter(i => i.group === group).map(i => {
    const on = _activeIndicators.has(i.id);
    return `<button type="button" class="ind-opt ${on ? 'active' : ''}" data-ind="${i.id}" aria-pressed="${on ? 'true' : 'false'}" onclick="toggleIndicator('${i.id}')">
      <span class="ind-swatch" style="background:${i.color};"></span><span class="ind-opt-name">${esc(i.label)}</span><small>${esc(i.hint || '')}</small></button>`;
  }).join('');
  el.innerHTML = `
    <div class="ind-panel-hd"><b>Chart indicators</b><span>Click to add/remove · saved in this browser · ${_activeIndicators.size} active</span></div>
    <div class="ind-group"><div class="ind-group-t">Overlays — drawn on price</div><div class="ind-opts">${btns('overlay')}</div></div>
    <div class="ind-group"><div class="ind-group-t">Oscillator panes — drawn below price</div><div class="ind-opts">${btns('pane')}</div></div>`;
  el.dataset.built = '1';
}

function toggleIndicatorPanel(force) {
  const p = document.getElementById('chartIndPanel'), b = document.getElementById('chartIndBtn');
  if (!p) return;
  if (!p.dataset.built) renderIndicatorPanel();
  const show = force != null ? !!force : p.hidden;
  p.hidden = !show;
  if (b) { b.setAttribute('aria-expanded', show ? 'true' : 'false'); b.classList.toggle('active', show); }
}

let _chartRenderTimer = null;
function scheduleChartRender(delay = 45) {
  clearTimeout(_chartRenderTimer);
  _chartRenderTimer = setTimeout(() => {
    _chartRenderTimer = null;
    if (_currentAsset && _currentCandles.length) renderAll(_currentAsset.sym, _currentCandles, _currentAsset.type);
    else renderLegend();
  }, delay);
}

function toggleIndicator(name) {
  const def = IND_BY_ID[name]; if (!def) return;
  if (_activeIndicators.has(name)) _activeIndicators.delete(name); else _activeIndicators.add(name);
  saveChartPrefs();
  syncIndicatorButtons();
  // Debounced so rapid multi-toggle (or "select several") only rebuilds
  // the panes once, after the user is done clicking.
  scheduleChartRender();
}

function toggleChartFullscreen(force) {
  const modal = document.getElementById('assetChartModal'); if (!modal) return;
  const on = force != null ? !!force : !modal.classList.contains('chart-fullscreen');
  modal.classList.toggle('chart-fullscreen', on);
  const btn = document.getElementById('chartFullBtn');
  if (btn) {
    btn.classList.toggle('active', on);
    btn.textContent = on ? '⤢ Exit full screen' : '⛶ Full screen';
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  requestAnimationFrame(() => {
    redrawMainChart();
    setTimeout(() => { redrawMainChart(); resizeSubCharts(); }, 80);
  });
}

// ── GLOBAL LISTENERS ──────────────────────────────────────────────────────────
window.addEventListener('resize', () => {
  if (!_currentAsset || !_currentCandles.length) return;
  const modal = document.getElementById('assetChartModal');
  if (!modal || modal.classList.contains('hidden')) return;
  clearTimeout(_chartResizeTimer);
  _chartResizeTimer = setTimeout(() => { redrawMainChart(); resizeSubCharts(); }, 60);
});

document.addEventListener('click', ev => {
  const p = document.getElementById('chartIndPanel'), b = document.getElementById('chartIndBtn');
  if (p && !p.hidden && !p.contains(ev.target) && !(b && b.contains(ev.target))) toggleIndicatorPanel(false);
});

document.addEventListener('keydown', ev => {
  const modal = document.getElementById('assetChartModal');
  if (!modal || modal.classList.contains('hidden')) return;
  if (ev.key === 'Escape') {
    const p = document.getElementById('chartIndPanel');
    if (p && !p.hidden) toggleIndicatorPanel(false); else closeAssetChart();
    return;
  }
  const tag = (ev.target && ev.target.tagName) || '';
  if ((ev.key === 'f' || ev.key === 'F') && !/INPUT|TEXTAREA|SELECT/.test(tag) && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    ev.preventDefault();
    toggleChartFullscreen();
  }
});

document.getElementById('assetChartModal')?.addEventListener('click', ev => {
  if (ev.target && ev.target.id === 'assetChartModal') closeAssetChart();
});
