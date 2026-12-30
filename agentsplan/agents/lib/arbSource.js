'use strict';
// Read-only cross-venue price monitor feeding Agent 4. Arbitrage decisions stay
// shadow-only; records are never directional trade signals.
const SPOT_URL = 'https://api.binance.com/api/v3/ticker/price';
const PERP_URL = 'https://fapi.binance.com/fapi/v1/ticker/price';

function priceMap(list) {
  const map = new Map();
  if (Array.isArray(list)) for (const x of list) {
    if (x && x.symbol && Number.isFinite(Number(x.price)) && Number(x.price) > 0) map.set(String(x.symbol), Number(x.price));
  }
  return map;
}

async function scanArbOpportunities({ fetchImpl = fetch, symbols = null, now = Date.now, bucketMs = 300_000, maxResults = 25, costPct = 0.4, minNetPct = 0.15 } = {}) {
  const get = async (url) => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`price feed HTTP ${res.status}`);
    return res.json();
  };
  const [spotRaw, perpRaw] = await Promise.all([get(SPOT_URL), get(PERP_URL)]);
  const spot = priceMap(spotRaw), perp = priceMap(perpRaw);
  const wanted = Array.isArray(symbols) && symbols.length ? new Set(symbols.map(s => String(s).toUpperCase())) : null;
  const out = [];
  for (const [symbol, sp] of spot) {
    if (!symbol.endsWith('USDT')) continue;
    if (wanted && !wanted.has(symbol)) continue;
    if (!perp.has(symbol)) continue;
    const pp = perp.get(symbol);
    const low = Math.min(sp, pp), high = Math.max(sp, pp);
    if (!(low > 0)) continue;
    const grossPct = ((high - low) / low) * 100;
    const netPct = grossPct - costPct;
    if (netPct < minNetPct) continue;
    const buy = sp <= pp ? { venue: 'spot', price: sp } : { venue: 'perp', price: pp };
    const sell = sp <= pp ? { venue: 'perp', price: pp } : { venue: 'spot', price: sp };
    out.push({
      id: `arb:${symbol}:${Math.floor(now() / bucketMs)}`,
      symbol, buy, sell, grossPct, netPct,
    });
  }
  out.sort((a, b) => b.netPct - a.netPct);
  return out.slice(0, maxResults);
}
module.exports = { scanArbOpportunities, priceMap, SPOT_URL, PERP_URL };
