'use strict';
// Read-only cross-venue (Binance spot vs USDT-perp) price monitor feeding
// Agent 4. Arbitrage decisions stay shadow-only; records are never directional
// trade signals and never reach the execution engine.
const SPOT_URL = 'https://api.binance.com/api/v3/ticker/price';
const PERP_URL = 'https://fapi.binance.com/fapi/v1/ticker/price';

function priceMap(list) {
  const map = new Map();
  if (Array.isArray(list)) for (const x of list) {
    if (x && x.symbol && Number.isFinite(Number(x.price)) && Number(x.price) > 0) map.set(String(x.symbol), Number(x.price));
  }
  return map;
}

async function fetchPriceMaps({ fetchImpl = fetch, symbols = null } = {}) {
  const get = async (url) => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`price feed HTTP ${res.status}`);
    return res.json();
  };
  const [spotRaw, perpRaw] = await Promise.all([get(SPOT_URL), get(PERP_URL)]);
  let spot = priceMap(spotRaw), perp = priceMap(perpRaw);
  if (Array.isArray(symbols) && symbols.length) {
    const wanted = new Set(symbols.map(s => String(s).toUpperCase()));
    spot = new Map([...spot].filter(([k]) => wanted.has(k)));
    perp = new Map([...perp].filter(([k]) => wanted.has(k)));
  }
  return { spot, perp };
}

function findArb({ spot, perp, symbols = null, now = Date.now, bucketMs = 300_000, maxResults = 25, costPct = 0.4, minNetPct = 0.15 } = {}) {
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
      id: `arb:${symbol}:${Math.floor(now / bucketMs)}`,
      symbol, buy, sell, grossPct, netPct, costPct,
      spotPrice: sp, perpPrice: pp,
    });
  }
  out.sort((a, b) => b.netPct - a.netPct);
  return out.slice(0, maxResults);
}

async function scanArbOpportunities(opts = {}) {
  const maps = await fetchPriceMaps(opts);
  return findArb({ ...opts, spot: maps.spot, perp: maps.perp });
}

module.exports = { scanArbOpportunities, fetchPriceMaps, findArb, priceMap, SPOT_URL, PERP_URL };
