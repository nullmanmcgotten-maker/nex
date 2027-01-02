'use strict';
// Hot coins and taker buy/sell %. Factors use fixed scales with untested weights.
// It ranks coins; it never opens trades.
const clamp = x => Math.max(0, Math.min(1, x));
function scoreCoin(bars, { oiChange1h = 0, oiChange4h = 0, change24h = 0, trending = false } = {}) {
  if (!bars || bars.length < 49) return null;
  const done = bars.slice(0, -1), last = done[done.length - 1]; // drop the forming candle
  const same = [];
  for (let i = done.length - 25; i >= 0; i -= 24) same.push(done[i]);
  const mean = key => same.reduce((a, b) => a + (b[key] || 0), 0) / same.length;
  const avg = mean('quoteVolume'), avgTrades = mean('trades');
  const atr = done.slice(-24).reduce((a, k) => a + (k.h - k.l), 0) / 24;
  if (!(avg > 0) || !(atr > 0) || !Number.isFinite(last.buyPct)) return null;
  const atrPct = atr / last.c * 100;
  const volume = clamp((last.quoteVolume / avg - 1) / 4);
  const move = (clamp(Math.abs(last.c - last.o) / atr / 3) + clamp(Math.abs(change24h) / atrPct / 10)) / 2;
  const oi = (clamp(oiChange1h / 5) + clamp(oiChange4h / 10)) / 2;
  const trades = avgTrades > 0 ? clamp((last.trades / avgTrades - 1) / 4) : 0;
  const imbalance = clamp(Math.abs(last.buyPct - 50) / 10);
  const score = Math.round(30 * volume + 20 * move + 15 * oi + 10 * trades + 15 * imbalance + (trending ? 10 : 0));
  const up = last.c >= last.o;
  let state = 'Fading';
  if (Math.abs(change24h) / atrPct > 10) state = 'Overheated';
  else if (volume >= 0.5 && move >= 0.4) state = 'Breakout';
  else if (volume > 0 && oiChange1h > 0 && (up ? last.buyPct > 50 : last.buyPct < 50)) state = 'Building';
  return {
    score, state, side: up ? 'up' : 'down', trending,
    buyPct: +last.buyPct.toFixed(1), sellPct: +(100 - last.buyPct).toFixed(1),
    oiChange1h: +oiChange1h.toFixed(2),
    volumeScore: Math.round(30 * volume), moveScore: Math.round(20 * move),
    oiScore: Math.round(15 * oi), tradesScore: Math.round(10 * trades),
    imbalanceScore: Math.round(15 * imbalance),
  };
}
// Eligibility: old enough, tight spread, and the exchange minimum fits the cap.
function eligible(info, ticker, book, { maxUsd = 50, now = Date.now() } = {}) {
  if (!info || !book) return false;
  if (info.onboardDate && now - info.onboardDate < 7 * 86400000) return false;
  const bid = Number(book.bidPrice), ask = Number(book.askPrice);
  if (!(bid > 0) || !(ask > 0) || (ask - bid) / ((ask + bid) / 2) * 100 > 0.10) return false;
  const f = type => (info.filters || []).find(x => x.filterType === type) || {};
  return Math.max(Number(f('MIN_NOTIONAL').notional) || 0, (Number(f('LOT_SIZE').minQty) || 0) * Number(ticker.lastPrice)) <= maxUsd;
}
async function trendingSet(bin) {
  try {
    const j = await bin._throttled('https://api.coingecko.com/api/v3/search/trending');
    return new Set((j.coins || []).map(c => String(c.item.symbol).toUpperCase()));
  } catch (_) { return new Set(); }
}
async function hotCoins(bin, { minVolume = 50e6, scan = 30, top = 10, maxUsd = 50 } = {}) {
  const info = await bin.loadExchangeInfo();
  const books = new Map((await bin._throttled('https://fapi.binance.com/fapi/v1/ticker/bookTicker')).map(b => [b.symbol, b]));
  const trend = await trendingSet(bin);
  const rows = (await bin.tickers24h())
    .filter(t => Number(t.quoteVolume) >= minVolume && eligible(info.symbols.get(t.symbol), t, books.get(t.symbol), { maxUsd }))
    .sort((a, b) => Math.abs(b.priceChangePercent) - Math.abs(a.priceChangePercent))
    .slice(0, scan);
  const out = [];
  for (const t of rows) {
    try {
      let oiChange1h = 0, oiChange4h = 0;
      try {
        const h = (await bin.openInterestHist(t.symbol, '1h', 5)).map(x => Number(x.sumOpenInterest));
        const end = h[h.length - 1];
        if (h.length === 5 && h[0] > 0 && h[3] > 0) { oiChange1h = (end / h[3] - 1) * 100; oiChange4h = (end / h[0] - 1) * 100; }
      } catch (_) { /* score without open interest */ }
      const change24h = Number(t.priceChangePercent);
      const s = scoreCoin(await bin.klines(t.symbol, '1h', 169), { oiChange1h, oiChange4h, change24h, trending: trend.has(info.symbols.get(t.symbol).baseAsset) });
      if (s) {
        out.push({
          symbol: t.symbol, change24h, price: Number(t.lastPrice) || null,
          factors: { volume: s.volumeScore, move: s.moveScore, oi: s.oiScore, trades: s.tradesScore, imbalance: s.imbalanceScore, trending: trend.has(info.symbols.get(t.symbol).baseAsset) },
          ...s,
        });
      }
    } catch (_) { /* skip this coin */ }
  }
  return out.sort((a, b) => b.score - a.score).slice(0, top);
}
module.exports = { scoreCoin, eligible, hotCoins };
