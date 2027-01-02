'use strict';
/**
 * binancePublic.js — rate-limited public Binance USDⓈ-M futures REST helpers.
 *
 * Used by server-side scanners so they work with the browser closed. Requests
 * are serialised through one queue with a minimum spacing (default 120 ms —
 * well inside Binance's futures weight budget) and exchangeInfo is cached.
 */
const { fetchJson: defaultFetchJson } = require('./httpJson');

const FAPI = 'https://fapi.binance.com/fapi/v1';
const EXCHANGE_INFO_TTL_MS = 60 * 60 * 1000;

function normalizeSymbol(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!s || s.length < 4 || s.length > 24) return '';
  return /^[A-Z0-9]+USDT$/.test(s) ? s : `${s}USDT`;
}

function createBinancePublic(opts = {}) {
  const fetchJson = opts.fetchJson || defaultFetchJson;
  const api = opts.baseUrl ? `${opts.baseUrl}/fapi/v1` : FAPI;
  const minIntervalMs = Number.isFinite(opts.minIntervalMs) ? opts.minIntervalMs : 120;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  let lastCall = 0;
  let queue = Promise.resolve();
  let infoCache = null; // { at, symbols: Map<symbol, info>, list }

  function throttled(url, rf = fetchJson) {
    const run = async () => {
      const wait = minIntervalMs - (Date.now() - lastCall);
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      lastCall = Date.now();
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          return await rf(url, { timeoutMs: 20000 });
        } catch (e) {
          const msg = String((e && e.message) || e);
          if ((/429|418|rate/i.test(msg)) && attempt < 2) {
            await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
            continue;
          }
          throw e;
        }
      }
    };
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  }

  async function loadExchangeInfo(force = false) {
    if (!force && infoCache && now() - infoCache.at < EXCHANGE_INFO_TTL_MS) return infoCache;
    const j = await throttled(`${api}/exchangeInfo`);
    const raw = Array.isArray(j && j.symbols) ? j.symbols : [];
    const list = raw
      .filter(s => s && s.status === 'TRADING'
        && String(s.contractType || '').toUpperCase() === 'PERPETUAL'
        && String(s.quoteAsset || '').toUpperCase() === 'USDT')
      .map(s => ({
        symbol: String(s.symbol).toUpperCase(),
        baseAsset: String(s.baseAsset || '').toUpperCase(),
        quoteAsset: String(s.quoteAsset || '').toUpperCase(),
        contractType: String(s.contractType || ''),
        pricePrecision: Number(s.pricePrecision) || 4,
        onboardDate: Number(s.onboardDate) || 0,
        filters: Array.isArray(s.filters) ? s.filters : [],
      }));
    const symbols = new Map(list.map(s => [s.symbol, s]));
    infoCache = { at: now(), list, symbols };
    return infoCache;
  }

  async function search(query, limit = 20) {
    const q = String(query || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const info = await loadExchangeInfo();
    if (!q) {
      return info.list.slice(0, Math.min(limit, 50)).map(s => ({ symbol: s.symbol, baseAsset: s.baseAsset, quoteAsset: s.quoteAsset }));
    }
    const qBase = q.endsWith('USDT') ? q.slice(0, -4) : q;
    const out = info.list
      .filter(s => s.symbol.startsWith(q) || s.symbol.startsWith(`${qBase}USDT`) || s.baseAsset.startsWith(qBase))
      .sort((a, b) => {
        if (a.symbol === q || a.symbol === `${qBase}USDT`) return -1;
        if (b.symbol === q || b.symbol === `${qBase}USDT`) return 1;
        return a.symbol.length - b.symbol.length || a.symbol.localeCompare(b.symbol);
      })
      .slice(0, Math.min(limit, 50))
      .map(s => ({ symbol: s.symbol, baseAsset: s.baseAsset, quoteAsset: s.quoteAsset }));
    return out;
  }

  async function validateSymbol(raw) {
    const symbol = String(raw || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,24}$/.test(symbol) || !symbol.endsWith('USDT')) {
      return { ok: false, error: `Unknown symbol: enter a Binance USDT perpetual, e.g. BTCUSDT (got "${raw || ''}")` };
    }
    const info = await loadExchangeInfo();
    const found = info.symbols.get(symbol);
    if (!found) return { ok: false, error: `${symbol} is not a trading USDT perpetual on Binance futures` };
    const stepSize = (found.filters.find(f => f.filterType === 'LOT_SIZE') || {}).stepSize;
    const tickSize = (found.filters.find(f => f.filterType === 'PRICE_FILTER') || {}).tickSize;
    const minQty = (found.filters.find(f => f.filterType === 'LOT_SIZE') || {}).minQty;
    const minNotional = (found.filters.find(f => f.filterType === 'MIN_NOTIONAL') || {}).notional;
    return { ok: true, symbol, info: { minQty, minNotional, baseAsset: found.baseAsset, quoteAsset: found.quoteAsset, stepSize, tickSize } };
  }

  async function klines(symbol, interval = '1h', limit = 300) {
    const url = `${api}/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${Math.max(1, Math.min(1500, limit))}`;
    const raw = await throttled(url);
    if (!Array.isArray(raw)) throw new Error((raw && raw.msg) || 'unexpected klines response');
    return raw.map(k => ({
      t: Number(k[0]), openTime: Number(k[0]), closeTime: Number(k[6]),
      o: Number(k[1]), h: Number(k[2]), l: Number(k[3]), c: Number(k[4]), v: Number(k[5]),
      quoteVolume: Number(k[7]), trades: Number(k[8]), takerBuyBase: Number(k[9]), takerBuyQuote: Number(k[10]),
      buyPct: Number(k[7]) > 0 ? Number(k[10]) / Number(k[7]) * 100 : null,
      sellPct: Number(k[7]) > 0 ? 100 - Number(k[10]) / Number(k[7]) * 100 : null,
    })).filter(k => Number.isFinite(k.c) && k.c > 0);
  }

  async function premiumIndex() {
    const j = await throttled(`${api}/premiumIndex`);
    return Array.isArray(j) ? j : [];
  }

  const OI_PERIODS = new Set(['5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d']);
  async function openInterestHist(symbol, period = '5m', limit = 2) {
    const sym = String(symbol || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{1,24}USDT$/.test(sym)) throw new Error('Invalid symbol');
    const per = OI_PERIODS.has(String(period)) ? String(period) : '5m';
    const n = Math.max(1, Math.min(500, Number(limit) || 2));
    const url = `https://fapi.binance.com/futures/data/openInterestHist?symbol=${encodeURIComponent(sym)}&period=${encodeURIComponent(per)}&limit=${n}`;
    const j = await throttled(url);
    return Array.isArray(j) ? j : [];
  }

  async function price(rawSymbol) {
    const symbol = String(rawSymbol || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,24}$/.test(symbol)) throw new Error('Invalid symbol');
    const j = await throttled(`${api}/ticker/price?symbol=${encodeURIComponent(symbol)}`);
    const p = Number(j && j.price);
    if (!Number.isFinite(p) || p <= 0) throw new Error('No price for ' + symbol);
    return { symbol, price: p };
  }

  async function tickers24h() {
    const j = await throttled(`${api}/ticker/24hr`);
    return Array.isArray(j) ? j : [];
  }

  async function ticker24h(rawSymbol) {
    const symbol = String(rawSymbol || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,24}$/.test(symbol)) throw new Error('Invalid symbol');
    const j = await throttled(`${api}/ticker/24hr?symbol=${encodeURIComponent(symbol)}`);
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  }

  async function depth(rawSymbol, limit = 100) {
    const symbol = String(rawSymbol || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,24}$/.test(symbol)) throw new Error('Invalid symbol');
    const j = await throttled(`${api}/depth?symbol=${encodeURIComponent(symbol)}&limit=${Math.max(5, Math.min(1000, Number(limit) || 100))}`);
    return {
      lastUpdateId: Number(j && j.lastUpdateId) || 0,
      bids: Array.isArray(j && j.bids) ? j.bids : [],
      asks: Array.isArray(j && j.asks) ? j.asks : [],
    };
  }

  async function aggTrades(rawSymbol, limit = 1000) {
    const symbol = String(rawSymbol || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,24}$/.test(symbol)) throw new Error('Invalid symbol');
    const j = await throttled(`${api}/aggTrades?symbol=${encodeURIComponent(symbol)}&limit=${Math.max(1, Math.min(1000, Number(limit) || 1000))}`);
    return Array.isArray(j) ? j : [];
  }

  async function fundingRate(rawSymbol, limit = 100) {
    const symbol = String(rawSymbol || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,24}$/.test(symbol)) throw new Error('Invalid symbol');
    const j = await throttled(`${api}/fundingRate?symbol=${encodeURIComponent(symbol)}&limit=${Math.max(1, Math.min(1000, Number(limit) || 100))}`);
    return Array.isArray(j) ? j : [];
  }

  return {
    normalizeSymbol, loadExchangeInfo, search, validateSymbol, klines, price,
    premiumIndex, openInterestHist, tickers24h, ticker24h, depth, aggTrades,
    fundingRate, _throttled: throttled,
  };
}

module.exports = { createBinancePublic, normalizeSymbol, FAPI };
