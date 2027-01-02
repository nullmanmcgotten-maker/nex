'use strict';
// Picks the most traded USDT perps and measures volume changes, so the scanner
// is not limited to hand-added coins.

function rankByVolume(tickers, { minQuoteVolume = 50e6, size = 20 } = {}) {
  return (Array.isArray(tickers) ? tickers : [])
    .map(t => ({
      symbol: String(t && t.symbol || '').toUpperCase(),
      quoteVolume: Number(t && t.quoteVolume),
      priceChangePct: Number(t && t.priceChangePercent),
    }))
    .filter(t => /^[A-Z0-9]+USDT$/.test(t.symbol) && Number.isFinite(t.quoteVolume) && t.quoteVolume >= minQuoteVolume)
    .sort((a, b) => b.quoteVolume - a.quoteVolume)
    .slice(0, Math.max(0, Number(size) || 0));
}

/** Last closed candle's volume (in USDT) against the average of the 20 before it. */
function volumeChange(candles, now = Date.now()) {
  const closed = (candles || []).filter(c => c.closeTime < now);
  if (closed.length < 21) return null;
  const usd = c => c.v * c.c;
  const last = usd(closed[closed.length - 1]);
  const avg = closed.slice(-21, -1).reduce((a, c) => a + usd(c), 0) / 20;
  if (!(avg > 0)) return null;
  return { lastUsd: last, avgUsd: avg, ratio: last / avg };
}

/** Keeps the scanner list topped up. Coins you added yourself are never removed. */
function createUniverseSync({ scanner, binance, timeframes = ['5m', '15m'], size = 20, minQuoteVolume = 50e6, extra = null, log = () => {} }) {
  const added = new Set(); // coins this run added; after a restart they count as yours
  return async function sync() {
    const ranked = rankByVolume(await binance.tickers24h(), { size, minQuoteVolume });
    if (!ranked.length) return { added: 0, removed: 0 }; // bad feed: keep the list
    const wanted = new Set(ranked.map(r => r.symbol));
    if (extra) {
      try { for (const s of await extra()) wanted.add(s); }
      catch (e) { log('hot coins unavailable', e.message); }
    }
    let removed = 0;
    for (const symbol of [...added]) {
      if (wanted.has(symbol)) continue;
      await scanner.removeCoin(symbol);
      added.delete(symbol);
      removed++;
    }
    const have = new Set(scanner.getConfig().coins.map(c => c.symbol));
    let count = 0;
    for (const symbol of wanted) {
      if (have.has(symbol)) continue;
      const out = await scanner.addCoin({ symbol, timeframes });
      if (out && out.ok) { added.add(symbol); count++; } else log('coin not added', symbol, out && out.error);
    }
    return { added: count, removed };
  };
}

module.exports = { rankByVolume, volumeChange, createUniverseSync };
