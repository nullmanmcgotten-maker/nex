'use strict';
/**
 * flow.js — pure buy/sell %, rollups, CVD and order-book imbalance maths.
 *
 * Every trade has a buyer and a seller, so "buy/sell %" here means aggressive
 * (taker) volume:
 *   buyPct  = takerBuyQuote / quoteVolume * 100
 *   sellPct = 100 - buyPct
 *   delta   = takerBuyQuote - (quoteVolume - takerBuyQuote)
 *   CVD     = running sum of delta
 */

const TF_MS = {
  '1m': 60_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
  '1h': 3_600_000, '4h': 14_400_000, '24h': 86_400_000,
};

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function takerBuyQuote(k) {
  if (!k) return 0;
  if (Number.isFinite(Number(k.takerBuyQuote)) && Number(k.takerBuyQuote) >= 0) return Number(k.takerBuyQuote);
  const qv = num(k.quoteVolume);
  if (Number.isFinite(Number(k.buyPct)) && Number(k.buyPct) >= 0) return qv * Number(k.buyPct) / 100;
  return 0;
}

function buySellPct(k) {
  const quoteVolume = num(k && k.quoteVolume);
  const taker = takerBuyQuote(k);
  if (!(quoteVolume > 0)) return { buyPct: null, sellPct: null, delta: 0, quoteVolume: 0, takerBuyQuote: 0 };
  const buyPct = Math.max(0, Math.min(100, taker / quoteVolume * 100));
  return {
    buyPct,
    sellPct: 100 - buyPct,
    delta: taker - (quoteVolume - taker),
    quoteVolume,
    takerBuyQuote: taker,
  };
}

function rollup(klines, tfMs) {
  const rows = (Array.isArray(klines) ? klines : [])
    .map(k => ({
      t: Number(k.t != null ? k.t : k.openTime),
      o: num(k.o != null ? k.o : k.open),
      h: num(k.h != null ? k.h : k.high),
      l: num(k.l != null ? k.l : k.low),
      c: num(k.c != null ? k.c : k.close),
      quoteVolume: num(k.quoteVolume != null ? k.quoteVolume : k.q),
      takerBuyQuote: takerBuyQuote(k),
      trades: num(k.trades),
      closeTime: Number(k.closeTime != null ? k.closeTime : (Number(k.t != null ? k.t : k.openTime) + tfMs - 1)),
    }))
    .filter(k => Number.isFinite(k.t) && k.c > 0)
    .sort((a, b) => a.t - b.t);
  if (!rows.length) return [];
  const step = Number(tfMs) > 0 ? Number(tfMs) : TF_MS['1m'];
  const buckets = new Map();
  for (const k of rows) {
    const b = Math.floor(k.t / step) * step;
    let cur = buckets.get(b);
    if (!cur) {
      cur = {
        t: b, openTime: b, o: k.o, h: k.h, l: k.l, c: k.c,
        quoteVolume: 0, takerBuyQuote: 0, trades: 0,
        closeTime: b + step - 1,
      };
      buckets.set(b, cur);
    }
    cur.h = Math.max(cur.h, k.h);
    cur.l = cur.l > 0 ? Math.min(cur.l, k.l) : k.l;
    cur.c = k.c;
    cur.closeTime = Math.max(cur.closeTime, b + step - 1);
    cur.quoteVolume += k.quoteVolume;
    cur.takerBuyQuote += Math.min(k.takerBuyQuote, k.quoteVolume || k.takerBuyQuote);
    cur.trades += k.trades;
  }
  return [...buckets.values()].sort((a, b) => a.t - b.t).map(b => {
    const pct = buySellPct(b);
    return {
      ...b,
      buyPct: pct.buyPct,
      sellPct: pct.sellPct,
      delta: pct.delta,
    };
  });
}

function cvdSeries(klines) {
  const rows = (Array.isArray(klines) ? klines : []).slice().sort((a, b) => num(a.t != null ? a.t : a.openTime) - num(b.t != null ? b.t : b.openTime));
  let running = 0;
  return rows.map(k => {
    const pct = buySellPct(k);
    running += pct.delta;
    return {
      t: Number(k.t != null ? k.t : k.openTime),
      delta: pct.delta,
      cvd: running,
      buyPct: pct.buyPct,
      sellPct: pct.sellPct,
    };
  });
}

function bookImbalance(depth, bps = 50) {
  const bids = Array.isArray(depth && depth.bids) ? depth.bids : [];
  const asks = Array.isArray(depth && depth.asks) ? depth.asks : [];
  const bestBid = num(bids[0] && bids[0][0]);
  const bestAsk = num(asks[0] && asks[0][0]);
  if (!(bestBid > 0) || !(bestAsk > 0)) return { available: false, bps, bidUsd: 0, askUsd: 0, bidPct: null, askPct: null };
  const mid = (bestBid + bestAsk) / 2;
  const band = mid * bps / 10_000;
  let bidUsd = 0;
  for (const row of bids) {
    const p = num(row && row[0]), q = num(row && row[1]);
    if (p > 0 && p >= mid - band) bidUsd += p * q;
  }
  let askUsd = 0;
  for (const row of asks) {
    const p = num(row && row[0]), q = num(row && row[1]);
    if (p > 0 && p <= mid + band) askUsd += p * q;
  }
  const total = bidUsd + askUsd;
  return {
    available: total > 0,
    bps,
    bidUsd,
    askUsd,
    bidPct: total > 0 ? bidUsd / total * 100 : null,
    askPct: total > 0 ? askUsd / total * 100 : null,
    imbalance: total > 0 ? (bidUsd - askUsd) / total : null,
    mid,
  };
}

function bookPercents(depth) {
  return {
    bps05: bookImbalance(depth, 50),
    bps1: bookImbalance(depth, 100),
  };
}

function tradesFlow(aggTrades) {
  // aggTrade `m` true => buyer is maker, so the aggressor was the seller.
  let buyQuote = 0, sellQuote = 0, count = 0;
  for (const tr of Array.isArray(aggTrades) ? aggTrades : []) {
    const price = num(tr && tr.p);
    const qty = num(tr && tr.q);
    if (!(price > 0) || !(qty > 0)) continue;
    const usd = price * qty;
    if (tr.m === true) sellQuote += usd; else buyQuote += usd;
    count++;
  }
  const total = buyQuote + sellQuote;
  return {
    count, buyQuote, sellQuote,
    buyPct: total > 0 ? buyQuote / total * 100 : null,
    sellPct: total > 0 ? sellQuote / total * 100 : null,
    delta: buyQuote - sellQuote,
  };
}

function computeFlow({ klines = [], depth = null, aggTrades = null } = {}) {
  const rows = klines.map(k => ({
    openTime: Number(k.t != null ? k.t : k.openTime),
    t: Number(k.t != null ? k.t : k.openTime),
    o: num(k.o), h: num(k.h), l: num(k.l), c: num(k.c),
    quoteVolume: num(k.quoteVolume), takerBuyQuote: takerBuyQuote(k),
    trades: num(k.trades), closeTime: Number(k.closeTime != null ? k.closeTime : Number(k.t != null ? k.t : k.openTime) + 59_999),
  })).filter(k => Number.isFinite(k.t) && k.c > 0);
  const timeframes = {};
  for (const tf of ['5m', '15m', '1h', '4h', '24h']) {
    const roll = rollup(rows, TF_MS[tf]);
    const last = roll[roll.length - 1] || null;
    if (last) {
      const patched = { ...last, closeTime: last.t + TF_MS[tf] - 1 };
      // Recompute buy/sell from aggregated taker buy quote.
      const pct = buySellPct({ quoteVolume: last.quoteVolume, takerBuyQuote: last.takerBuyQuote });
      timeframes[tf] = {
        t: last.t, c: last.c, quoteVolume: last.quoteVolume, takerBuyQuote: last.takerBuyQuote,
        buyPct: pct.buyPct, sellPct: pct.sellPct, delta: pct.delta, trades: last.trades,
      };
    }
  }
  const series = cvdSeries(rows);
  return {
    buySell: lastTimestampBuySell(series),
    timeframes,
    cvd: series.length ? series[series.length - 1].cvd : 0,
    cvdSeries: series.slice(-240),
    book: depth ? bookPercents(depth) : null,
    trades: aggTrades ? tradesFlow(aggTrades) : null,
    updatedAt: Date.now(),
  };
}

function lastTimestampBuySell(series) {
  const last = series[series.length - 1];
  if (!last) return { buyPct: null, sellPct: null, delta: 0 };
  return { t: last.t, buyPct: last.buyPct, sellPct: last.sellPct, delta: last.delta };
}

module.exports = {
  TF_MS, buySellPct, takerBuyQuote, rollup, cvdSeries, bookImbalance,
  bookPercents, tradesFlow, computeFlow,
};
