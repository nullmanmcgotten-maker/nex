'use strict';
/**
 * marketContext.js — cached Binance context for marketFilters.
 *
 * Pulls 24h quote volume, funding rate and open-interest change from public
 * endpoints and attaches the liquidation sampler snapshot. All calls fail
 * closed upstream: autoTrader skips the signal if context cannot be fetched.
 */
const OI_PERIODS = new Set(['5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d']);

function oiPeriod(timeframe) {
  const tf = String(timeframe || '').toLowerCase();
  if (OI_PERIODS.has(tf)) return tf;
  if (tf === '1m' || tf === '3m') return '5m';
  return '5m';
}

function finite(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function createMarketContext(opts = {}) {
  const binance = opts.binance;
  const liquidations = opts.liquidations || null;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const ttlMs = Number.isFinite(opts.ttlMs) ? Math.max(0, opts.ttlMs) : 30_000;
  const oiLimit = Number.isFinite(opts.oiLimit) ? Math.max(2, Math.min(500, opts.oiLimit)) : 2;
  if (!binance) throw new Error('createMarketContext needs binance');

  const cache = new Map(); // key -> { at, promise }
  function cached(key, fn) {
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.promise;
    const at = now();
    const promise = Promise.resolve().then(fn);
    cache.set(key, { at, promise });
    // A failed fetch should be retried, not pinned for the whole TTL.
    promise.catch(() => { if (cache.get(key)?.promise === promise) cache.delete(key); });
    return promise;
  }

  function tickers() {
    return cached('tickers', async () => {
      const rows = await binance.tickers24h();
      const map = new Map();
      for (const t of Array.isArray(rows) ? rows : []) {
        const symbol = String(t && t.symbol || '').toUpperCase();
        if (!symbol) continue;
        map.set(symbol, {
          symbol,
          quoteVolume: finite(t.quoteVolume),
          priceChangePct: finite(t.priceChangePercent),
          lastPrice: finite(t.lastPrice),
        });
      }
      return map;
    });
  }

  function funding() {
    return cached('funding', async () => {
      const rows = await binance.premiumIndex();
      const map = new Map();
      for (const r of Array.isArray(rows) ? rows : []) {
        const symbol = String(r && r.symbol || '').toUpperCase();
        if (!symbol) continue;
        map.set(symbol, {
          symbol,
          fundingRate: finite(r.lastFundingRate),
          markPrice: finite(r.markPrice),
          nextFundingTime: finite(r.nextFundingTime),
        });
      }
      return map;
    });
  }

  function openInterestChange(symbol, timeframe) {
    const period = oiPeriod(timeframe);
    const key = `oi:${symbol}:${period}`;
    return cached(key, async () => {
      if (typeof binance.openInterestHist !== 'function') {
        throw new Error('openInterestHist is not available');
      }
      const rows = await binance.openInterestHist(symbol, period, oiLimit);
      const valid = (Array.isArray(rows) ? rows : [])
        .map(r => ({ oi: finite(r && (r.sumOpenInterest != null ? r.sumOpenInterest : r.openInterest)), at: finite(r && r.timestamp) }))
        .filter(r => r.oi != null && r.oi > 0)
        .sort((a, b) => (a.at == null ? 0 : a.at) - (b.at == null ? 0 : b.at));
      if (valid.length < 2) return null;
      const first = valid[0].oi;
      const last = valid[valid.length - 1].oi;
      if (!(first > 0)) return null;
      return { period, oiChangePct: ((last - first) / first) * 100, from: first, to: last };
    });
  }

  async function get(symbol, timeframe = '5m') {
    const sym = String(symbol || '').trim().toUpperCase();
    if (!sym) throw new Error('symbol is required');
    const [t, f, oi] = await Promise.all([
      tickers().then(m => m.get(sym) || null),
      funding().then(m => m.get(sym) || null),
      openInterestChange(sym, timeframe),
    ]);
    const liq = liquidations && typeof liquidations.snapshot === 'function'
      ? liquidations.snapshot(sym, now())
      : null;
    return {
      symbol: sym,
      timeframe: String(timeframe || ''),
      quoteVolume: t ? t.quoteVolume : null,
      priceChangePct: t ? t.priceChangePct : null,
      fundingRate: f ? f.fundingRate : null,
      markPrice: f ? f.markPrice : null,
      openInterestChangePct: oi ? oi.oiChangePct : null,
      openInterestPeriod: oi ? oi.period : oiPeriod(timeframe),
      liquidations: liq,
    };
  }

  function clear() { cache.clear(); }

  return { get, clear };
}

module.exports = { createMarketContext, oiPeriod };
