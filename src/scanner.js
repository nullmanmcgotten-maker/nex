'use strict';
/**
 * scanner.js — server-side Signal Scanner with a user-managed coin list.
 *
 * Phase 2 of NEXUS_UPGRADE_PLAN.md:
 *   - coin list persisted in data/scanner.json (add / remove / pause / timeframes)
 *   - search backed by Binance futures exchangeInfo (USDT perpetuals only)
 *   - candle history loaded when a coin is added and cached on disk
 *   - scanned on the server on every closed candle / interval, browser closed
 *   - results published through the signal hub (source signal-scanner / pattern-scanner)
 *   - capped at 50 coins; Binance requests are throttled by binancePublic.js
 */
const fs = require('fs');
const path = require('path');
const TA = require('./indicators');
const { detectPatterns } = require('./patternDetect');
const planner = require('./entryPlanner');
const { createBinancePublic } = require('./binancePublic');

const TF_MS = {
  '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
  '1h': 3_600_000, '2h': 7_200_000, '4h': 14_400_000, '6h': 21_600_000,
  '8h': 28_800_000, '12h': 43_200_000, '1d': 86_400_000,
};
const DEFAULT_MAX_COINS = 50;
const DEFAULT_TIMEFRAMES = ['1h'];
const HISTORY_LIMIT = 300;

function defaultConfig() {
  return {
    version: 1,
    coins: [],
    settings: {
      maxCoins: DEFAULT_MAX_COINS,
      defaultTimeframes: [...DEFAULT_TIMEFRAMES],
      scanIntervalMs: 60_000,
      autoStart: true,
    },
  };
}

function normalizeTf(raw) {
  const t = String(raw || '').trim().toLowerCase();
  return TF_MS[t] ? t : null;
}

function closedOnly(candles, now) {
  if (!Array.isArray(candles) || !candles.length) return [];
  const out = candles.slice();
  const last = out[out.length - 1];
  if (last && Number.isFinite(last.closeTime) && last.closeTime > now) out.pop();
  return out;
}

function mergeCandles(oldCandles, fresh) {
  const byT = new Map();
  for (const c of oldCandles || []) byT.set(Number(c.t || c.openTime), c);
  for (const c of fresh || []) byT.set(Number(c.t || c.openTime), c);
  return [...byT.values()].sort((a, b) => (a.t || a.openTime) - (b.t || b.openTime)).slice(-HISTORY_LIMIT);
}

/**
 * Feed the agent/preview pipeline: derive an entry, ATR/swing stop and targets
 * from the scanner's own closed candles using entryPlanner, so scanner and
 * pattern signals carry the same levels as Telegram plans. Missing levels
 * leave the fields out; the agents then record an explicit rejection instead
 * of silently dropping the signal.
 */
function agentLevels(symbol, side, timeframe, price, reasons, slice) {
  try {
    const out = planner.propose({ symbol, side, timeframe, price, reasons }, slice, { equity: 1000, riskPct: 0.25, leverage: 2 });
    if (!out || !out.ok || !out.plan) return {};
    const targets = (out.plan.targets || [])
      .map(t => Number(t && t.price))
      .filter(x => Number.isFinite(x) && x > 0)
      .map(x => String(x));
    if (!(Number(out.plan.stop) > 0) || !targets.length) return {};
    const plan = out.plan;
    return {
      entry: String(plan.entryPrice),
      stop: String(plan.stop),
      targets,
      entryType: plan.entry?.type === 'limit' ? 'limit' : 'market',
      exitPlan: plan.trailEnabled ? 'tiered' : 'single',
      takeProfit: targets[0],
      trailEnabled: !!plan.trailEnabled,
      split: Array.isArray(plan.split) ? plan.split : undefined,
      trailMode: plan.trail?.mode,
      atr: Number(plan.context?.atr ?? plan.atr) || undefined,
      feeRate: Number(plan.feeRate),
      slippageRate: Number(plan.slippageRate),
    };
  } catch (_) { return {}; }
}

/** Detect fresh indicator events on the last two closed candles. */
function detectIndicatorSignals(candles) {
  if (!Array.isArray(candles) || candles.length < 22) return [];
  const closes = candles.map(c => c.c);
  const n = closes.length;
  const out = [];
  const rsi = TA.rsi(closes, 14);
  const rv = rsi[n - 1], rp = rsi[n - 2];
  if (rv != null && rp != null) {
    if (rp >= 30 && rv < 30) out.push({ kind: 'rsi_oversold', side: 'long', label: 'RSI OVERSOLD', detail: `RSI ${rv.toFixed(1)} crossed below 30` });
    if (rp <= 70 && rv > 70) out.push({ kind: 'rsi_overbought', side: 'short', label: 'RSI OVERBOUGHT', detail: `RSI ${rv.toFixed(1)} crossed above 70` });
  }
  const macd = TA.macd(closes);
  const h = macd.histogram;
  const hv = h[n - 1], hp = h[n - 2];
  if (hv != null && hp != null) {
    if (hp <= 0 && hv > 0) out.push({ kind: 'macd_bull', side: 'long', label: 'MACD CROSS ▲', detail: 'Bullish MACD crossover' });
    if (hp >= 0 && hv < 0) out.push({ kind: 'macd_bear', side: 'short', label: 'MACD CROSS ▼', detail: 'Bearish MACD crossover' });
  }
  const bb = TA.bollinger(closes, 20);
  const bu = bb.upper[n - 1], bl = bb.lower[n - 1], bup = bb.upper[n - 2], blp = bb.lower[n - 2];
  const price = closes[n - 1], prev = closes[n - 2];
  if (bu != null && bl != null) {
    if (bup != null && prev <= bup && price > bu) out.push({ kind: 'bb_breakout', side: 'short', label: 'BB BREAKOUT ▲', detail: `Closed above upper band ${bu.toFixed(4)} — stretched` });
    if (blp != null && prev >= blp && price < bl) out.push({ kind: 'bb_breakdown', side: 'long', label: 'BB BREAKDOWN ▼', detail: `Closed below lower band ${bl.toFixed(4)} — stretched` });
  }
  const e9 = TA.ema(closes, 9), e21 = TA.ema(closes, 21);
  if (e9[n - 1] != null && e21[n - 1] != null && e9[n - 2] != null && e21[n - 2] != null) {
    if (e9[n - 2] <= e21[n - 2] && e9[n - 1] > e21[n - 1]) out.push({ kind: 'ema_bull', side: 'long', label: 'EMA 9×21 ▲', detail: 'EMA 9 crossed above EMA 21' });
    if (e9[n - 2] >= e21[n - 2] && e9[n - 1] < e21[n - 1]) out.push({ kind: 'ema_bear', side: 'short', label: 'EMA 9×21 ▼', detail: 'EMA 9 crossed below EMA 21' });
  }
  return out;
}

function createScanner(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || path.join(__dirname, '..', 'data', 'scanner'));
  const file = path.join(dataDir, 'scanner.json');
  const stateFile = path.join(dataDir, 'scan-state.json');
  const candleDir = path.join(dataDir, 'candles');
  const hub = opts.hub || null;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const binance = opts.binance || createBinancePublic(opts.binanceOpts || {});
  const timerMs = Number.isFinite(opts.timerMs) ? opts.timerMs : null;

  let cfg = defaultConfig();
  const history = new Map(); // `${symbol}:${tf}` -> candles
  // Last evaluated closed-candle open time per `${symbol}:${tf}` so a restart
  // or outage resumes at the next candle instead of only checking the newest.
  const lastScanned = new Map();
  let timer = null;
  let scanning = false;
  let lastScanAt = null;
  let lastError = null;

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') {
        const coins = Array.isArray(raw.coins) ? raw.coins : [];
        cfg.coins = coins
          .filter(c => c && /^[A-Z0-9]{4,24}$/.test(String(c.symbol || '')) && String(c.symbol).endsWith('USDT'))
          .slice(0, DEFAULT_MAX_COINS)
          .map(c => ({
            symbol: String(c.symbol).toUpperCase(),
            timeframes: [...new Set((Array.isArray(c.timeframes) ? c.timeframes : DEFAULT_TIMEFRAMES).map(normalizeTf).filter(Boolean))],
            paused: !!c.paused,
            addedAt: Number.isFinite(c.addedAt) ? c.addedAt : now(),
          }))
          .filter(c => c.timeframes.length);
        const s = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
        cfg.settings = {
          ...cfg.settings,
          maxCoins: Math.min(DEFAULT_MAX_COINS, Math.max(1, Number(s.maxCoins) || DEFAULT_MAX_COINS)),
          scanIntervalMs: Math.max(5000, Number(s.scanIntervalMs) || cfg.settings.scanIntervalMs),
          autoStart: s.autoStart !== false,
        };
      }
    } catch (_) { /* fresh */ }
    try {
      const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (st && typeof st === 'object' && st.lastScanned && typeof st.lastScanned === 'object') {
        for (const [k, v] of Object.entries(st.lastScanned)) {
          if (Number.isFinite(Number(v)) && Number(v) > 0) lastScanned.set(k, Number(v));
        }
      }
    } catch (_) { /* no scan state yet */ }
    for (const c of cfg.coins) {
      for (const tf of c.timeframes) loadCandleFile(c.symbol, tf);
    }
  }

  function saveScanState() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, lastScanned: Object.fromEntries(lastScanned) }), { mode: 0o600 });
      fs.renameSync(tmp, stateFile);
    } catch (e) { log('warn', 'scanner scan-state save failed', { err: e.message }); }
  }

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) { log('error', 'scanner config save failed', { err: e.message }); }
  }

  function candleFile(symbol, tf) { return path.join(candleDir, `${symbol}_${tf}.json`); }
  function loadCandleFile(symbol, tf) {
    try {
      const raw = JSON.parse(fs.readFileSync(candleFile(symbol, tf), 'utf8'));
      if (Array.isArray(raw)) history.set(`${symbol}:${tf}`, raw.slice(-HISTORY_LIMIT));
    } catch (_) { /* none cached */ }
  }
  function saveCandleFile(symbol, tf, candles) {
    try {
      fs.mkdirSync(candleDir, { recursive: true });
      fs.writeFileSync(candleFile(symbol, tf), JSON.stringify(candles.slice(-HISTORY_LIMIT)));
    } catch (e) { log('warn', 'scanner candle cache write failed', { symbol, tf, err: e.message }); }
  }

  function publicCoins() {
    return cfg.coins.map(c => ({
      ...c,
      timeframes: [...c.timeframes],
      history: Object.fromEntries(c.timeframes.map(tf => [tf, (history.get(`${c.symbol}:${tf}`) || []).length])),
    }));
  }
  function getConfig() {
    return { ...cfg, coins: publicCoins(), lastScanAt, lastError, maxCoins: cfg.settings.maxCoins };
  }

  async function refreshHistory(symbol, tf) {
    const key = `${symbol}:${tf}`;
    const existing = history.get(key) || [];
    let fresh = [];
    try {
      // Only pull the most recent candles when we already have history; full load otherwise.
      // Fetch everything since the last cached candle, so a restart or outage leaves no hole.
      const last = existing[existing.length - 1];
      const behind = last ? Math.ceil((now() - Number(last.t || last.openTime)) / (TF_MS[tf] || 3_600_000)) + 2 : HISTORY_LIMIT;
      const limit = Math.min(HISTORY_LIMIT, Math.max(3, behind));
      fresh = await binance.klines(symbol, tf, limit);
      if (behind > HISTORY_LIMIT) existing.length = 0;
    } catch (e) {
      lastError = e.message;
      throw e;
    }
    const merged = mergeCandles(existing, fresh);
    history.set(key, merged);
    if (!existing.length) saveCandleFile(symbol, tf, merged);
    return merged;
  }

  async function addCoin(input = {}) {
    const raw = input.symbol != null ? input.symbol : input.sym;
    const v = await binance.validateSymbol(String(raw || '').trim().toUpperCase());
    if (!v.ok) return { ok: false, error: v.error };
    const symbol = v.symbol;
    if (cfg.coins.some(c => c.symbol === symbol)) {
      return { ok: false, error: `${symbol} is already in the scanner` };
    }
    if (cfg.coins.length >= cfg.settings.maxCoins) {
      return { ok: false, error: `Scanner coin list is full (max ${cfg.settings.maxCoins})` };
    }
    let tfs = Array.isArray(input.timeframes) ? input.timeframes : (input.timeframe ? [input.timeframe] : cfg.settings.defaultTimeframes);
    tfs = [...new Set(tfs.map(normalizeTf).filter(Boolean))];
    if (!tfs.length) return { ok: false, error: 'Pick at least one valid timeframe (1m, 5m, 15m, 1h, 4h, 1d…)' };
    if (tfs.length > 6) return { ok: false, error: 'At most 6 timeframes per coin' };

    // Load candle history before adding so the scanner works immediately.
    const loaded = {};
    try {
      for (const tf of tfs) {
        const candles = await refreshHistory(symbol, tf);
        loaded[tf] = candles.length;
      }
    } catch (e) {
      return { ok: false, error: `Could not load candles for ${symbol}: ${e.message}` };
    }
    const coin = { symbol, timeframes: tfs, paused: !!input.paused, addedAt: now() };
    cfg.coins.push(coin);
    save();
    log('info', 'scanner coin added', { symbol, timeframes: tfs, loaded });
    return { ok: true, coin: { ...coin, history: loaded } };
  }

  function removeCoin(rawSymbol) {
    const symbol = String(rawSymbol || '').trim().toUpperCase();
    const idx = cfg.coins.findIndex(c => c.symbol === symbol);
    if (idx === -1) return { ok: false, error: `${symbol} is not in the scanner` };
    const [removed] = cfg.coins.splice(idx, 1);
    for (const tf of removed.timeframes) {
      history.delete(`${symbol}:${tf}`);
      lastScanned.delete(`${symbol}:${tf}`);
      try { fs.unlinkSync(candleFile(symbol, tf)); } catch (_) {}
    }
    save();
    saveScanState();
    return { ok: true, removed: symbol };
  }

  function setPaused(rawSymbol, paused) {
    const symbol = String(rawSymbol || '').trim().toUpperCase();
    const coin = cfg.coins.find(c => c.symbol === symbol);
    if (!coin) return { ok: false, error: `${symbol} is not in the scanner` };
    coin.paused = !!paused;
    save();
    return { ok: true, coin: publicCoins().find(c => c.symbol === symbol) };
  }

  function setTimeframes(rawSymbol, timeframes) {
    const symbol = String(rawSymbol || '').trim().toUpperCase();
    const coin = cfg.coins.find(c => c.symbol === symbol);
    if (!coin) return { ok: false, error: `${symbol} is not in the scanner` };
    const tfs = [...new Set((Array.isArray(timeframes) ? timeframes : [timeframes]).map(normalizeTf).filter(Boolean))];
    if (!tfs.length) return { ok: false, error: 'Pick at least one valid timeframe' };
    if (tfs.length > 6) return { ok: false, error: 'At most 6 timeframes per coin' };
    // Preserve existing history for unchanged timeframes; new ones load on next scan / now.
    for (const old of coin.timeframes) {
      if (!tfs.includes(old)) {
        history.delete(`${symbol}:${old}`);
        lastScanned.delete(`${symbol}:${old}`);
        try { fs.unlinkSync(candleFile(symbol, old)); } catch (_) {}
      }
    }
    coin.timeframes = tfs;
    save();
    saveScanState();
    return { ok: true, coin: publicCoins().find(c => c.symbol === symbol) };
  }

  function getCandles(rawSymbol, tf = '1h', limit = 200) {
    const symbol = String(rawSymbol || '').trim().toUpperCase();
    const t = normalizeTf(tf) || '1h';
    const arr = history.get(`${symbol}:${t}`) || [];
    return closedOnly(arr, now()).slice(-Math.max(1, Math.min(500, Number(limit) || 200)));
  }

  async function scanCoin(coin) {
    const results = [];
    for (const tf of coin.timeframes) {
      let candles;
      try { candles = await refreshHistory(coin.symbol, tf); }
      catch (e) { results.push({ symbol: coin.symbol, tf, error: e.message }); continue; }
      const closed = closedOnly(candles, now());
      if (closed.length < 22) { results.push({ symbol: coin.symbol, tf, skipped: 'warming_up', bars: closed.length }); continue; }
      const tfMs = TF_MS[tf] || 3_600_000;
      const key = `${coin.symbol}:${tf}`;
      const prev = lastScanned.get(key);
      // First scan after adding a coin: only the newest closed candle, so the
      // initial 300-bar history load does not emit a burst of old signals.
      const baseline = !Number.isFinite(prev);
      const indexes = baseline
        ? [closed.length - 1]
        : closed.map((c, i) => (Number(c.t) > prev ? i : -1)).filter(i => i >= 0);
      if (!indexes.length) continue;
      const newestClosedT = Number(closed[closed.length - 1].t);
      for (const i of indexes) {
        const candle = closed[i];
        const candleT = Number(candle.t);
        const isNewest = candleT === newestClosedT;
        // A closed candle older than the newest one happened while we were not
        // watching (outage/restart). Record it as MISSED, never as a fresh alert.
        const missed = !isNewest;
        const expiresAt = now() + Math.min(tfMs, 24 * 3_600_000);
        const price = String(candle.c);
        const slice = closed.slice(0, i + 1).map(c => ({ t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v }));
        const common = missed ? { missed: true, candleTime: candleT } : {};
        const indicators = detectIndicatorSignals(slice);
        for (const s of indicators) {
          if (hub) {
            const reasons = [`${s.label}: ${s.detail}`, `Candle close ${candle.c}`];
            await hub.publish({
              id: `scanner:${coin.symbol}:${tf}:${s.kind}:${candleT}`,
              type: 'signal',
              source: 'signal-scanner',
              sourceLabel: `Signal Scanner · ${tf}`,
              symbol: coin.symbol,
              side: s.side,
              timeframe: tf,
              reasons,
              price,
              createdAt: now(),
              expiresAt,
              ...agentLevels(coin.symbol, s.side, tf, Number(candle.c), reasons, slice),
              ...common,
            });
          }
          results.push({ symbol: coin.symbol, tf, kind: s.kind, side: s.side, candleTime: candleT, missed });
        }
        const patterns = detectPatterns(slice.slice(-60));
        for (const p of patterns) {
          const side = p.type === 'bullish' ? 'long' : p.type === 'bearish' ? 'short' : null;
          if (!side) continue;
          if (hub) {
            const reasons = [`${p.pattern} (${p.confidence})`, p.desc];
            await hub.publish({
              id: `pattern:${coin.symbol}:${tf}:${p.pattern.replace(/\s+/g, '_')}:${candleT}`,
              type: 'signal',
              source: 'pattern-scanner',
              sourceLabel: `Pattern Scanner · ${tf}`,
              symbol: coin.symbol,
              side,
              timeframe: tf,
              reasons,
              price,
              createdAt: now(),
              expiresAt,
              ...agentLevels(coin.symbol, side, tf, Number(candle.c), reasons, slice),
              ...common,
            });
          }
          results.push({ symbol: coin.symbol, tf, pattern: p.pattern, side, candleTime: candleT, missed });
        }
      }
      lastScanned.set(key, newestClosedT);
      saveScanState();
    }
    return results;
  }

  async function scanOnce() {
    if (scanning) return { ok: false, error: 'scan already running' };
    scanning = true;
    const startedAt = now();
    const all = [];
    const errors = [];
    try {
      for (const coin of cfg.coins) {
        if (coin.paused) continue;
        try {
          const r = await scanCoin(coin);
          for (const x of r) {
            if (x.error) errors.push(x);
            else all.push(x);
          }
        } catch (e) {
          errors.push({ symbol: coin.symbol, error: e.message });
          lastError = e.message;
        }
      }
      lastScanAt = now();
      return { ok: true, scanned: cfg.coins.filter(c => !c.paused).length, results: all, errors, durationMs: lastScanAt - startedAt };
    } finally {
      scanning = false;
    }
  }

  async function searchCoins(query, limit = 20) {
    return binance.search(query, limit);
  }

  async function candlesForSearch(params = {}) {
    const symbol = String(params.symbol || '').trim().toUpperCase();
    const v = await binance.validateSymbol(symbol);
    if (!v.ok) return { ok: false, error: v.error };
    const tf = normalizeTf(params.tf || params.timeframe) || '1h';
    const limit = Math.max(30, Math.min(500, Number(params.limit) || 200));
    let candles = history.get(`${v.symbol}:${tf}`);
    if (!candles || candles.length < limit) {
      try {
        candles = await binance.klines(v.symbol, tf, limit);
        history.set(`${v.symbol}:${tf}`, mergeCandles(candles, []));
      } catch (e) { return { ok: false, error: e.message }; }
    }
    const closed = closedOnly(candles, now());
    const closes = closed.map(c => c.c);
    const rsi = TA.rsi(closes, 14);
    const macd = TA.macd(closes);
    const bb = TA.bollinger(closes, 20);
    const last = closed.length - 1;
    const price = last >= 0 ? closes[last] : null;
    const patterns = detectPatterns(closed.slice(-60));
    const signals = detectIndicatorSignals(closed).map(s => ({ ...s }));
    return {
      ok: true,
      symbol: v.symbol,
      tf,
      candles: closed.map(c => ({ t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v })),
      ta: {
        price,
        rsi: last >= 0 ? rsi[last] : null,
        macd: last >= 0 ? { line: macd.MACD ? macd.MACD[last] : macd.macd?.[last], signal: macd.signal ? macd.signal[last] : macd.signal?.[last], histogram: macd.histogram?.[last] } : null,
        bb: last >= 0 ? { upper: bb.upper[last], middle: bb.middle[last], lower: bb.lower[last] } : null,
      },
      signals,
      patterns,
    };
  }

  function start() {
    if (timer) return;
    const ms = timerMs || cfg.settings.scanIntervalMs;
    let lastRun = 0;
    // Align scanning roughly to candle closes; timerMs can override in tests.
    timer = setInterval(() => {
      if (!cfg.settings.autoStart && !timerMs) return;
      if (scanning) return;
      if (Date.now() - lastRun < ms) return;
      lastRun = Date.now();
      scanOnce().catch(e => { lastError = e.message; log('error', 'scanner cycle failed', { err: e.message }); });
    }, Math.min(ms, 30_000));
    timer.unref?.();
    if (cfg.coins.some(c => !c.paused)) setTimeout(() => { scanOnce().catch(() => {}); }, 1500).unref?.();
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  load();
  return {
    file, addCoin, removeCoin, setPaused, setTimeframes, scanOnce, getConfig,
    searchCoins, candlesForSearch, getCandles, start, stop,
    _binance: binance, _history: history,
  };
}

module.exports = { createScanner, detectIndicatorSignals, mergeCandles, closedOnly, normalizeTf, TF_MS, DEFAULT_MAX_COINS };
