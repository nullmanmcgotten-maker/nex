'use strict';
// Records Binance "Trading Data" every 5 minutes for a short list of coins
// (open interest, long/short ratios, taker ratio, basis, funding) and stores
// 1m candles in market/store for buy/sell %, CVD and rollups. One shared rate
// limiter and 429/418 backoff protect the whole process.
const fs = require('fs'), path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { createRateLimiter } = require('./rateLimiter');
const { createMarketStore } = require('./store');

const BASE = 'https://fapi.binance.com';
const q = (s, extra = '') => `symbol=${s}&period=5m&limit=1${extra}`;
const METRICS = {
  oi: [s => `/futures/data/openInterestHist?${q(s)}`, 'sumOpenInterest'],
  ls_global: [s => `/futures/data/globalLongShortAccountRatio?${q(s)}`, 'longShortRatio'],
  ls_top_acct: [s => `/futures/data/topLongShortAccountRatio?${q(s)}`, 'longShortRatio'],
  ls_top_pos: [s => `/futures/data/topLongShortPositionRatio?${q(s)}`, 'longShortRatio'],
  taker_ratio: [s => `/futures/data/takerlongshortRatio?${q(s)}`, 'buySellRatio'],
  basis: [s => `/futures/data/basis?pair=${s}&contractType=PERPETUAL&period=5m&limit=1`, 'basisRate'],
  funding: [s => `/fapi/v1/premiumIndex?symbol=${s}`, 'lastFundingRate'],
};

async function defaultFetch(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return res.json();
}

function createCollector({
  file, symbols, fetchJson = defaultFetch, now = Date.now, pauseMs = 300,
  baseUrl = BASE, store = null, limiter = null, klineSymbols = null,
} = {}) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  const cols = Object.keys(METRICS);
  db.exec(`CREATE TABLE IF NOT EXISTS metrics_5m(symbol TEXT, ts INTEGER, ${cols.map(c => c + ' REAL').join(', ')}, PRIMARY KEY(symbol, ts))`);
  const insert = db.prepare(`INSERT OR REPLACE INTO metrics_5m(symbol, ts, ${cols.join(', ')}) VALUES (?, ?, ${cols.map(() => '?').join(', ')})`);
  const klineStore = store || createMarketStore(':memory:');
  const ownStore = !store;
  const rate = limiter || createRateLimiter({ max: 1000, windowMs: 300_000 });
  let blockedUntil = 0, busy = false, klineBusy = false, timer = null, klineTimer = null;
  const intervals = [];

  function noteBackoff(e) {
    const status = Number(e && (e.status || e.statusCode));
    if (status === 429 || status === 418) {
      blockedUntil = now() + 10 * 60000;
      rate.noteStatus(status);
      return true;
    }
    return false;
  }

  async function fetchOne(url) {
    if (rate && typeof rate.run === 'function') return rate.run(() => fetchJson(url));
    return fetchJson(url);
  }

  async function collectOnce() {
    if (busy || now() < blockedUntil || (rate && rate.isBlocked && rate.isBlocked())) return 0;
    busy = true;
    let saved = 0;
    try {
      for (const symbol of await symbols()) {
        const row = [];
        for (const [url, field] of Object.values(METRICS)) {
          let value = null;
          try {
            const j = await fetchOne(baseUrl + url(symbol));
            const item = Array.isArray(j) ? j[j.length - 1] : j;
            const n = item && item[field] !== undefined && item[field] !== '' ? Number(item[field]) : NaN;
            if (Number.isFinite(n)) value = n;
          } catch (e) {
            if (noteBackoff(e)) return saved;
          }
          row.push(value);
          if (pauseMs) await new Promise(r => setTimeout(r, pauseMs));
        }
        if (row.some(v => v !== null)) { insert.run(symbol, Math.floor(now() / 300000) * 300000, ...row); saved++; }
      }
    } finally { busy = false; }
    return saved;
  }

  /** Fetch the latest 1m candles (two so the closed bar is always included). */
  async function collectKlinesOnce() {
    if (klineBusy || now() < blockedUntil || (rate && rate.isBlocked && rate.isBlocked())) return 0;
    klineBusy = true;
    let saved = 0;
    try {
      const list = klineSymbols ? await klineSymbols() : await symbols();
      for (const symbol of list) {
        try {
          const j = await fetchOne(`${baseUrl}/fapi/v1/klines?symbol=${encodeURIComponent(symbol)}&interval=1m&limit=2`);
          if (!Array.isArray(j)) continue;
          const rows = j.filter(r => Array.isArray(r) && r.length > 10).map(r => ({
            t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]),
            quoteVolume: Number(r[7]), trades: Number(r[8]), takerBuyQuote: Number(r[10]),
          })).filter(r => Number.isFinite(r.t) && Number.isFinite(r.c) && r.c > 0);
          if (rows.length) saved += klineStore.saveKlines1m(symbol, rows);
        } catch (e) {
          if (noteBackoff(e)) return saved;
        }
        if (pauseMs) await new Promise(r => setTimeout(r, pauseMs));
      }
    } finally { klineBusy = false; }
    return saved;
  }

  async function collectHypeReturns(priceFor) {
    if (!store && ownStore) return 0;
    try {
      const syms = klineStore.symbols ? klineStore.symbols() : [];
      const prices = {};
      for (const s of syms) {
        try {
          const p = await priceFor(s);
          const n = Number(p && p.price != null ? p.price : p);
          if (Number.isFinite(n) && n > 0) prices[s] = n;
        } catch (_) { /* skip */ }
      }
      return klineStore.updateHypeReturns({ prices, now });
    } catch (_) { return 0; }
  }

  return {
    collectOnce,
    collectKlinesOnce,
    collectHypeReturns,
    stats() {
      let metricsRows = 0;
      try { metricsRows = Number(db.prepare('SELECT COUNT(*) AS n FROM metrics_5m').get().n) || 0; } catch (_) {}
      return {
        running: !!timer,
        blocked: now() < blockedUntil,
        metricsRows,
        symbols: typeof symbols === 'function' ? undefined : Array.isArray(symbols) ? symbols.length : null,
        store: klineStore && typeof klineStore.counts === 'function' ? klineStore.counts() : null,
      };
    },
    history: (symbol, limit = 288) => db.prepare('SELECT * FROM metrics_5m WHERE symbol = ? ORDER BY ts DESC LIMIT ?').all(symbol, limit).reverse(),
    start() {
      if (timer) return;
      const run = () => collectOnce().catch(() => {});
      run();
      timer = setInterval(run, 300000);
      if (timer.unref) timer.unref();
      const runK = () => collectKlinesOnce().catch(() => {});
      runK();
      klineTimer = setInterval(runK, 60000);
      if (klineTimer.unref) klineTimer.unref();
      intervals.push(timer, klineTimer);
    },
    stop() {
      for (const t of intervals) clearInterval(t);
      intervals.length = 0;
      timer = null;
      klineTimer = null;
      if (ownStore) klineStore.close();
    },
    close() { this.stop(); try { db.close(); } catch (_) {} },
  };
}
module.exports = { createCollector, METRICS };
