'use strict';
/**
 * lab/data.js — historical candle downloader + on-disk store for the Strategy Lab.
 *
 * Storage: one binary file per (exchange, market, symbol, timeframe):
 *   <dataDir>/candles/<exchange>__<market>__<SYMBOL>__<tf>.bin
 * Each candle is 6 little-endian float64: t(ms), o, h, l, c, v  (48 bytes).
 * Funding (perps): <dataDir>/funding/<exchange>__<SYMBOL>.json  -> [{t, rate}]
 *
 * Taker-buy flow (Volume Lab / idea.txt): Binance klines carry taker buy base
 * and quote volume plus total quote volume. They live in a sidecar so older
 * 6-column files stay readable and compatible with the Python runner:
 *   <dataDir>/candles/<exchange>__<market>__<SYMBOL>__<tf>.flow.bin
 * Each flow row is 4 little-endian float64: t(ms), takerBuyBase, takerBuyQuote, quoteVolume (32 bytes).
 * delta = 2*takerBuyBase - baseVolume. Other exchanges do not publish taker-buy
 * volume, so their flow coverage is 0 and delta/CVD are NaN in strategies.
 * Forex "volume" is only a tick-count proxy (or zero from daily ECB rates).
 *
 * Downloads are incremental and gap-aware: asking for a wider range than what is
 * stored fetches only the missing head/tail and merges. The still-forming last
 * candle is never stored (it would change after the fact and corrupt backtests).
 */
const fs = require('fs');
const path = require('path');

const TF_MS = {
  '1m': 60e3, '3m': 180e3, '5m': 300e3, '15m': 900e3, '30m': 1800e3,
  '1h': 3600e3, '2h': 7200e3, '4h': 14400e3, '6h': 21600e3, '8h': 28800e3,
  '12h': 43200e3, '1d': 86400e3,
};
const BYBIT_INTERVAL = { '1m':'1','3m':'3','5m':'5','15m':'15','30m':'30','1h':'60','2h':'120','4h':'240','6h':'360','12h':'720','1d':'D' }; // Bybit has no 8h
// Spot forex pairs (classic fiat quotes). Daily history comes from ECB via
// Frankfurter (keyless); intraday and deeper history need OANDA practice or
// Twelve Data keys configured in Settings → API keys.
const FOREX_TFS = ['1m', '5m', '15m', '30m', '1h', '2h', '4h', '1d'];
const EXCHANGES = {
  binance:     { markets: ['perp', 'spot'], timeframes: Object.keys(TF_MS), fundingMarkets: ['perp'], oi: true },
  bybit:       { markets: ['perp', 'spot'], timeframes: Object.keys(BYBIT_INTERVAL), fundingMarkets: ['perp'], oi: true },
  hyperliquid: { markets: ['perp'], timeframes: Object.keys(TF_MS), fundingMarkets: [] },
  forex:       { markets: ['spot'], timeframes: FOREX_TFS, fundingMarkets: [], oi: false, forex: true },
};
const FOREX_CCY = new Set(['USD','EUR','GBP','JPY','CHF','AUD','CAD','NZD','CNY','CNH','SEK','NOK','DKK','PLN','CZK','HUF','TRY','ZAR','MXN','BRL','INR','KRW','SGD','HKD','THB','IDR','PHP','MYR','ILS','AED','SAR','RUB','RON','BGN','ISK']);
const REC = 6;               // floats per candle
const BYTES = REC * 8;
const FLOW_REC = 4;          // floats per taker-buy flow row: t, takerBuyBase, takerBuyQuote, quoteVolume
const FLOW_BYTES = FLOW_REC * 8;

class LabDataError extends Error {}

function safeToken(v, what) {
  if (!/^[A-Za-z0-9_]{1,24}$/.test(v)) throw new LabDataError(`Invalid ${what}: ${JSON.stringify(v)}`);
  return v;
}
function normalizeSymbol(exchange, input) {
  if (exchange === 'forex') {
    const raw = String(input || '').trim().toUpperCase().replace(/[\/\-_: ]/g, '');
    if (!/^[A-Z]{6}$/.test(raw)) throw new LabDataError(`Forex pair must look like EUR/USD or EURUSD (got ${JSON.stringify(input)})`);
    const base = raw.slice(0, 3), quote = raw.slice(3);
    if (!FOREX_CCY.has(base) || !FOREX_CCY.has(quote)) throw new LabDataError(`Unknown currency in ${JSON.stringify(input)} — use a pair like EUR/USD, GBP/JPY or AUD/USD`);
    if (base === quote) throw new LabDataError('Base and quote currency must differ');
    return base + quote;
  }
  let s = String(input || '').trim().replace(/[\/\-_: ]/g, '');
  if (exchange === 'hyperliquid') {
    s = s.replace(/perp$/i, '').replace(/(usdc|usdt|usd)$/i, '');
    // Hyperliquid coin names are case-sensitive: "kPEPE", "kBONK" keep their lowercase k.
    return safeToken(/^k[A-Z0-9]+$/.test(s) ? s : s.toUpperCase(), 'symbol');
  }
  s = s.toUpperCase();
  if (s && !/(USDT|USDC|USD|BUSD)$/.test(s)) s += 'USDT';
  return safeToken(s, 'symbol');
}
function checkSpec(exchange, market, tf) {
  const ex = EXCHANGES[exchange];
  if (!ex) throw new LabDataError(`Unknown exchange "${exchange}"`);
  if (!ex.markets.includes(market)) throw new LabDataError(`${exchange} has no "${market}" market here`);
  if (!TF_MS[tf]) throw new LabDataError(`Unknown timeframe "${tf}"`);
  if (!ex.timeframes.includes(tf)) throw new LabDataError(`${exchange} does not offer ${tf} candles (use another timeframe or exchange)`);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function defaultFetchJson(url, opts = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs || 20000);
  try {
    const res = await fetch(url, { method: opts.method || 'GET', headers: opts.headers, body: opts.body, signal: ctl.signal });
    const text = await res.text();
    if (!res.ok) { const e = new Error(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 160)}`); e.status = res.status; throw e; }
    return JSON.parse(text);
  } finally { clearTimeout(timer); }
}

async function withRetry(fn, { tries = 5, baseMs = 600 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      if (e.status === 451 || e.status === 403) throw new LabDataError(`${e.message} — this exchange blocks your region/IP; try another exchange (e.g. Bybit).`);
      if (e.status && e.status >= 400 && e.status < 500 && e.status !== 429) throw e;
      await sleep(baseMs * 2 ** i);
    }
  }
  throw last;
}

// ── per-exchange range fetchers: return candles ascending [[t,o,h,l,c,v],...] ──
async function fetchBinance(ctx, market, symbol, tf, startMs, endMs, onPage) {
  const base = market === 'perp' ? 'https://fapi.binance.com/fapi/v1/klines' : 'https://api.binance.com/api/v3/klines';
  const limit = market === 'perp' ? 1500 : 1000;
  const out = []; let cursor = startMs;
  while (cursor <= endMs) {          // <= so a span of exactly one candle is fetched
    const url = `${base}?symbol=${symbol}&interval=${tf}&startTime=${cursor}&endTime=${endMs}&limit=${limit}`;
    const rows = await withRetry(() => ctx.fetchJson(url));
    if (!Array.isArray(rows) || !rows.length) break;
    for (const r of rows) {
      const c = [+r[0], +r[1], +r[2], +r[3], +r[4], +r[5]];
      // Full Binance kline has 12 columns: [7]=quote volume, [9]=taker buy base, [10]=taker buy quote.
      // Keep those three (when present) so the store can persist taker-buy flow for delta/CVD.
      if (r.length >= 11) c.push(+(r[7] || 0), +(r[9] || 0), +(r[10] || 0));
      out.push(c);
    }
    const lastT = +rows[rows.length - 1][0];
    onPage && onPage(out.length, lastT);
    if (lastT < cursor) break;
    cursor = lastT + TF_MS[tf];
    if (rows.length < limit) break;
    await sleep(ctx.pauseMs);
  }
  return out;
}
async function fetchBybit(ctx, market, symbol, tf, startMs, endMs, onPage) {
  const category = market === 'perp' ? 'linear' : 'spot';
  const out = []; let end = endMs;
  while (end >= startMs) {           // >= so a span of exactly one candle is fetched
    const url = `https://api.bybit.com/v5/market/kline?category=${category}&symbol=${symbol}&interval=${BYBIT_INTERVAL[tf]}&start=${startMs}&end=${end}&limit=1000`;
    const json = await withRetry(() => ctx.fetchJson(url));
    if (json.retCode !== 0) throw new LabDataError(`Bybit: ${json.retMsg || 'error'} (${symbol})`);
    const rows = json.result && json.result.list || [];
    if (!rows.length) break;
    for (const r of rows) out.push([+r[0], +r[1], +r[2], +r[3], +r[4], +r[5]]);
    const oldest = Math.min(...rows.map(r => +r[0]));
    onPage && onPage(out.length, oldest);
    if (oldest >= end) break;
    end = oldest - 1;
    if (rows.length < 1000) break;
    await sleep(ctx.pauseMs);
  }
  return out.sort((a, b) => a[0] - b[0]);
}
async function fetchHyperliquid(ctx, market, coin, tf, startMs, endMs, onPage) {
  const out = []; let cursor = startMs;
  while (cursor <= endMs) {
    const rows = await withRetry(() => ctx.fetchJson('https://api.hyperliquid.xyz/info', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: tf, startTime: cursor, endTime: endMs } }),
    }));
    if (!Array.isArray(rows) || !rows.length) break;
    for (const r of rows) out.push([+r.t, +r.o, +r.h, +r.l, +r.c, +r.v]);
    const lastT = +rows[rows.length - 1].t;
    onPage && onPage(out.length, lastT);
    if (lastT < cursor) break;
    cursor = lastT + TF_MS[tf];
    if (rows.length < 5000) break;
    await sleep(ctx.pauseMs);
  }
  return out;
}
async function fetchForex(ctx, market, symbol, tf, startMs, endMs, onPage) {
  if (!ctx.forexFetch) throw new LabDataError('Forex data is not configured on this server (no market data source available).');
  const rows = await ctx.forexFetch({ base: symbol.slice(0, 3), quote: symbol.slice(3), tf, startMs, endMs });
  if (!Array.isArray(rows) || !rows.length) return [];
  const out = rows.map(r => [r.t, r.o, r.h, r.l, r.c, r.v || 0]).filter(r => r.every(x => isFinite(x))).sort((a, b) => a[0] - b[0]);
  onPage && onPage(out.length, out.length ? out[out.length - 1][0] : null);
  return out;
}
const FETCHERS = { binance: fetchBinance, bybit: fetchBybit, hyperliquid: fetchHyperliquid, forex: fetchForex };

// ── funding history ──
async function fetchFundingRange(ctx, exchange, symbol, startMs, endMs) {
  const out = [];
  if (exchange === 'binance') {
    let cursor = startMs;
    while (cursor < endMs) {
      const rows = await withRetry(() => ctx.fetchJson(`https://fapi.binance.com/fapi/v1/fundingRate?symbol=${symbol}&startTime=${cursor}&endTime=${endMs}&limit=1000`));
      if (!rows.length) break;
      rows.forEach(r => out.push({ t: +r.fundingTime, rate: +r.fundingRate }));
      const lastT = +rows[rows.length - 1].fundingTime;
      if (lastT < cursor || rows.length < 1000) break;
      cursor = lastT + 1; await sleep(ctx.pauseMs);
    }
  } else if (exchange === 'bybit') {
    let end = endMs;
    while (end > startMs) {
      const json = await withRetry(() => ctx.fetchJson(`https://api.bybit.com/v5/market/funding/history?category=linear&symbol=${symbol}&startTime=${startMs}&endTime=${end}&limit=200`));
      const rows = json.result && json.result.list || [];
      if (!rows.length) break;
      rows.forEach(r => out.push({ t: +r.fundingRateTimestamp, rate: +r.fundingRate }));
      const oldest = Math.min(...rows.map(r => +r.fundingRateTimestamp));
      if (oldest >= end || rows.length < 200) break;
      end = oldest - 1; await sleep(ctx.pauseMs);
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

// ── open interest history ──
// Binance only keeps ~30 days of openInterestHist; Bybit keeps much longer. Rows: {t, v} (v = open interest in base-coin units).
const OI_PERIODS = { '5m': 300e3, '15m': 900e3, '30m': 1800e3, '1h': 3600e3, '4h': 14400e3, '1d': 86400e3 };
const BYBIT_OI = { '5m': '5min', '15m': '15min', '30m': '30min', '1h': '1h', '4h': '4h', '1d': '1d' };
/** Closest supported open-interest period that is not slower than the candle timeframe. */
function oiPeriodFor(tf) {
  const ms = TF_MS[tf]; let best = '5m';
  for (const [k, v] of Object.entries(OI_PERIODS)) if (v <= ms) best = k;
  return best;
}
async function fetchOiRange(ctx, exchange, symbol, period, startMs, endMs) {
  const out = [];
  if (exchange === 'binance') {
    const earliest = ctx.now() - 29 * 86400e3;          // API limit
    let cursor = Math.max(startMs, earliest);
    while (cursor < endMs) {
      const to = Math.min(endMs, cursor + 500 * OI_PERIODS[period]);
      const rows = await withRetry(() => ctx.fetchJson(`https://fapi.binance.com/futures/data/openInterestHist?symbol=${symbol}&period=${period}&startTime=${cursor}&endTime=${to}&limit=500`));
      if (Array.isArray(rows)) rows.forEach(r => out.push({ t: +r.timestamp, v: +r.sumOpenInterest }));
      cursor = to + 1; await sleep(ctx.pauseMs);
    }
  } else if (exchange === 'bybit') {
    let cursor = '', guard = 0;
    for (;;) {
      const url = `https://api.bybit.com/v5/market/open-interest?category=linear&symbol=${symbol}&intervalTime=${BYBIT_OI[period]}&startTime=${startMs}&endTime=${endMs}&limit=200${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`;
      const json = await withRetry(() => ctx.fetchJson(url));
      const rows = json.result && json.result.list || [];
      rows.forEach(r => out.push({ t: +r.timestamp, v: +r.openInterest }));
      cursor = json.result && json.result.nextPageCursor || '';
      if (!cursor || !rows.length || ++guard > 2000) break;
      await sleep(ctx.pauseMs);
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

// ── binary store ──
function createStore(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || process.env.NEXUS_DATA || path.join(__dirname, '..', 'data', 'lab'));
  const ctx = { fetchJson: opts.fetchJson || defaultFetchJson, pauseMs: opts.pauseMs == null ? 120 : opts.pauseMs, now: opts.now || (() => Date.now()), forexFetch: opts.forexFetch || null };
  const candleDir = path.join(dataDir, 'candles');
  const fundingDir = path.join(dataDir, 'funding');
  const oiDir = path.join(dataDir, 'oi');

  const fileFor = (ex, mk, sym, tf) => path.join(candleDir, `${ex}__${mk}__${sym}__${tf}.bin`);
  const flowFileFor = file => file.replace(/\.bin$/, '.flow.bin');

  function readAll(file) {
    if (!fs.existsSync(file)) return null;
    const buf = fs.readFileSync(file);
    const n = Math.floor(buf.length / BYTES);
    return new Float64Array(buf.buffer, buf.byteOffset, n * REC).slice();
  }
  function writeAll(file, arr) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength));
    fs.renameSync(tmp, file);
  }
  function merge(existing, fresh) {
    const map = new Map();
    if (existing) for (let i = 0; i < existing.length; i += REC) map.set(existing[i], Array.from(existing.subarray(i, i + REC)));
    for (const r of fresh) map.set(r[0], r);        // fresh wins (exchange may correct data)
    const ts = [...map.keys()].sort((a, b) => a - b);
    const out = new Float64Array(ts.length * REC);
    ts.forEach((t, i) => out.set(map.get(t), i * REC));
    return out;
  }
  // Flow sidecar helpers — same merge semantics, FLOW_REC floats per row.
  function readFlow(file) {
    if (!fs.existsSync(file)) return null;
    const buf = fs.readFileSync(file);
    const n = Math.floor(buf.length / FLOW_BYTES);
    return new Float64Array(buf.buffer, buf.byteOffset, n * FLOW_REC).slice();
  }
  function writeFlow(file, arr) { if (arr && arr.length) writeAll(file, arr); }
  function mergeFlow(existing, fresh) {
    const map = new Map();
    if (existing) for (let i = 0; i < existing.length; i += FLOW_REC) map.set(existing[i], Array.from(existing.subarray(i, i + FLOW_REC)));
    for (const r of fresh) map.set(r[0], r);
    const ts = [...map.keys()].sort((a, b) => a - b);
    const out = new Float64Array(ts.length * FLOW_REC);
    ts.forEach((t, i) => out.set(map.get(t), i * FLOW_REC));
    return out;
  }
  /** How many stored candles have a matching taker-buy flow row. */
  function flowStats(file) {
    const arr = readAll(file), flow = readFlow(flowFileFor(file));
    if (!arr || !arr.length) return { flowCandles: 0, flowPct: 0, hasFlow: false };
    if (!flow || !flow.length) return { flowCandles: 0, flowPct: 0, hasFlow: false };
    let i = 0, j = 0, matched = 0;
    const nc = arr.length / REC, nf = flow.length / FLOW_REC;
    while (i < nc && j < nf) {
      const ct = arr[i * REC], ft = flow[j * FLOW_REC];
      if (ct === ft) { matched++; i++; j++; }
      else if (ct < ft) i++; else j++;
    }
    const candles = nc;
    return { flowCandles: matched, flowPct: candles ? Math.round(matched / candles * 100) : 0, hasFlow: matched > 0 };
  }
  /** Split fetched rows into 6-float candles and (Binance only) 4-float flow rows. */
  function splitRows(rows) {
    const candles = [], flows = [];
    for (const r of rows) {
      candles.push([r[0], r[1], r[2], r[3], r[4], r[5]]);
      if (r.length >= 9) flows.push([r[0], r[7], r[8], r[6]]); // t, takerBuyBase, takerBuyQuote, quoteVolume
    }
    return { candles, flows };
  }

  /** Download [startMs, endMs] (endMs defaults to now). Only fetches what is missing. */
  async function download({ exchange, market, symbol, tf, startMs, endMs, onProgress }) {
    checkSpec(exchange, market, tf);
    const sym = normalizeSymbol(exchange, symbol);
    const step = TF_MS[tf];
    const now = ctx.now();
    const lastClosedOpen = Math.floor(now / step) * step - step;   // open time of newest CLOSED candle
    const wantStart = Math.floor((startMs == null ? now - 365 * 86400e3 : startMs) / step) * step;
    const wantEnd = Math.min(endMs == null ? lastClosedOpen : endMs, lastClosedOpen);
    if (wantStart > wantEnd) throw new LabDataError('Start date is after the last closed candle.');
    const file = fileFor(exchange, market, sym, tf);
    const have = readAll(file);
    const haveFirst = have && have.length ? have[0] : null;
    const haveLast = have && have.length ? have[have.length - REC] : null;
    const spans = [];
    if (haveFirst == null) spans.push([wantStart, wantEnd]);
    else {
      if (wantStart < haveFirst) spans.push([wantStart, haveFirst - step]);
      if (wantEnd > haveLast) spans.push([haveLast + step, wantEnd]);
    }
    let fetched = 0, newFlowRows = 0;
    const flowFile = flowFileFor(file);
    for (const [a, b] of spans) {
      const rows = await FETCHERS[exchange](ctx, market, sym, tf, a, b, (n, t) => onProgress && onProgress({ phase: 'candles', fetched: fetched + n, upTo: t }));
      const closed = rows.filter(r => r[0] <= lastClosedOpen);
      fetched += closed.length;
      const { candles, flows } = splitRows(closed);
      const merged = merge(readAll(file), candles);
      if (merged.length) writeAll(file, merged);
      if (flows.length) { writeFlow(flowFile, mergeFlow(readFlow(flowFile), flows)); newFlowRows += flows.length; }
    }
    let fundingRows = 0;
    if (market === 'perp' && EXCHANGES[exchange].fundingMarkets.includes('perp')) {
      try { fundingRows = await downloadFunding({ exchange, symbol: sym, startMs: wantStart, endMs: wantEnd }); }
      catch (e) { if (onProgress) onProgress({ phase: 'funding-warning', message: e.message }); }
    }
    let oiRows = 0;
    if (market === 'perp' && EXCHANGES[exchange].oi) {
      try { oiRows = (await downloadOI({ exchange, symbol: sym, period: oiPeriodFor(tf), startMs: wantStart, endMs: wantEnd })).fresh; }
      catch (e) { if (onProgress) onProgress({ phase: 'oi-warning', message: e.message }); }
    }
    return { exchange, market, symbol: sym, tf, newCandles: fetched, newFlowRows, fundingRows, oiRows, ...coverageOf(file, tf, exchange) };
  }

  /**
   * Backfill the taker-buy flow sidecar for candles that were downloaded before
   * flow storage existed (or from an exchange that doesn't publish it).
   * Fetches Binance klines again for the stored range — candles themselves are
   * left untouched. Returns how many flow rows were added.
   */
  async function backfillFlow({ exchange, market, symbol, tf, onProgress }) {
    checkSpec(exchange, market, tf);
    if (exchange !== 'binance') throw new LabDataError(`${exchange} does not publish taker-buy volume — delta/CVD is only available for Binance candles.`);
    const sym = normalizeSymbol(exchange, symbol);
    const file = fileFor(exchange, market, sym, tf);
    const arr = readAll(file);
    if (!arr || !arr.length) throw new LabDataError(`No ${exchange} ${market} ${sym} ${tf} data to backfill — download the candles first.`);
    const flowFile = flowFileFor(file);
    const haveFlow = readFlow(flowFile);
    const haveSet = new Set();
    if (haveFlow) for (let i = 0; i < haveFlow.length; i += FLOW_REC) haveSet.add(haveFlow[i]);
    // Missing stored candles → contiguous runs of open times to fetch.
    const missing = [];
    const nc = arr.length / REC;
    for (let i = 0; i < nc; i++) if (!haveSet.has(arr[i * REC])) missing.push(arr[i * REC]);
    if (!missing.length) return { exchange, market, symbol: sym, tf, fetchedFlow: 0, ...coverageOf(file, tf, exchange) };
  // (reported fetchedFlow counts the flow rows re-read for stored candles; current coverage is flowCandles)
    let cursor = 0;
    while (cursor < missing.length) {
      let end = cursor;
      const step = TF_MS[tf];
      while (end + 1 < missing.length && missing[end + 1] - missing[end] === step) end++;
      const a = missing[cursor], b = missing[end];
      const rows = await FETCHERS[exchange](ctx, market, sym, tf, a, b, (n, t) => onProgress && onProgress({ fetched: n, upTo: t }));
      const { flows } = splitRows(rows.filter(r => r[0] >= a && r[0] <= b));
      if (flows.length) writeFlow(flowFile, mergeFlow(readFlow(flowFile), flows));
      cursor = end + 1;
      if (rowCount(flows)) await sleep(ctx.pauseMs);
    }
    return { exchange, market, symbol: sym, tf, fetchedFlow: flowStats(file).flowCandles, ...coverageOf(file, tf, exchange) };
  }
  function rowCount(arr) { return arr ? arr.length : 0; }

  /** Open price of the candle that is forming right now (never stored; used only to show where a pending order would fill). */
  async function formingOpen({ exchange, market, symbol, tf }) {
    checkSpec(exchange, market, tf);
    const sym = normalizeSymbol(exchange, symbol), step = TF_MS[tf], cur = Math.floor(ctx.now() / step) * step;
    const rows = await FETCHERS[exchange](ctx, market, sym, tf, cur, cur + step - 1, null);
    const r = rows.find(x => x[0] === cur);
    return r ? { t: cur, open: r[1], last: r[4] } : null;
  }

  async function downloadFunding({ exchange, symbol, startMs, endMs }) {
    const file = path.join(fundingDir, `${exchange}__${symbol}.json`);
    let have = [];
    try { have = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
    let fresh = [];
    if (!have.length) { if (startMs < endMs) fresh = await fetchFundingRange(ctx, exchange, symbol, startMs, endMs); }
    else {
      if (startMs < have[0].t - 1) fresh = fresh.concat(await fetchFundingRange(ctx, exchange, symbol, startMs, have[0].t - 1));   // earlier history
      const from = Math.max(startMs, have[have.length - 1].t + 1);
      if (from < endMs) fresh = fresh.concat(await fetchFundingRange(ctx, exchange, symbol, from, endMs));
    }
    const map = new Map(have.map(r => [r.t, r])); fresh.forEach(r => map.set(r.t, r));
    const all = [...map.values()].sort((a, b) => a.t - b.t);
    fs.mkdirSync(fundingDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(all));
    return fresh.length;
  }

  async function downloadOI({ exchange, symbol, period, startMs, endMs }) {
    if (!EXCHANGES[exchange] || !EXCHANGES[exchange].oi) throw new LabDataError(`${exchange} open-interest history is not supported.`);
    if (!OI_PERIODS[period]) throw new LabDataError(`Unknown open-interest period "${period}".`);
    const sym = normalizeSymbol(exchange, symbol);
    const file = path.join(oiDir, `${exchange}__${sym}__${period}.json`);
    let have = []; try { have = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
    const from = have.length ? Math.max(startMs, have[have.length - 1].t + 1) : startMs;
    const fresh = from < endMs ? await fetchOiRange(ctx, exchange, sym, period, from, endMs) : [];
    const map = new Map(have.map(r => [r.t, r])); fresh.forEach(r => map.set(r.t, r));
    const all = [...map.values()].sort((a, b) => a.t - b.t);
    if (all.length) { fs.mkdirSync(oiDir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(all)); }
    return { fresh: fresh.length, total: all.length, first: all.length ? all[0].t : null, last: all.length ? all[all.length - 1].t : null };
  }
  function oiFile({ exchange, symbol, period }) { const f = path.join(oiDir, `${exchange}__${normalizeSymbol(exchange, symbol)}__${period}.json`); return fs.existsSync(f) ? f : null; }
  function loadOI(q) { const f = oiFile(q); if (!f) return []; try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return []; } }
  function listOI() {
    try { return fs.readdirSync(oiDir).filter(f => f.endsWith('.json')).map(f => { const [exchange, symbol, period] = f.slice(0, -5).split('__'); const rows = loadOI({ exchange, symbol, period }); return { exchange, symbol, period, rows: rows.length, first: rows[0] ? rows[0].t : null, last: rows.length ? rows[rows.length - 1].t : null }; }); }
    catch (_) { return []; }
  }
  function fundingFile({ exchange, symbol }) { const f = path.join(fundingDir, `${exchange}__${normalizeSymbol(exchange, symbol)}.json`); return fs.existsSync(f) ? f : null; }

  // Forex trades 24/5, so Friday→Monday holes are normal market closures and do
  // not count as missing data. Count only missing slots that fall Mon–Fri UTC.
  function countWeekdaySlots(startMs, step, n) {
    let count = 0, k = 1;
    const slotsPerDay = Math.round(86400e3 / step);
    if (slotsPerDay >= 1 && Math.abs(slotsPerDay * step - 86400e3) < 1) {
      while (k <= n) {
        const t = startMs + k * step;
        const dayEnd = Math.floor(t / 86400e3) * 86400e3 + 86400e3;
        const take = Math.min(Math.max(1, Math.round((dayEnd - t) / step)), n - k + 1);
        const wd = new Date(t).getUTCDay();
        if (wd !== 0 && wd !== 6) count += take;
        k += take;
      }
    } else {
      for (; k <= n; k++) { const wd = new Date(startMs + k * step).getUTCDay(); if (wd !== 0 && wd !== 6) count++; }
    }
    return count;
  }
  function coverageOf(file, tf, exchange) {
    const arr = readAll(file);
    if (!arr || !arr.length) return { candles: 0, first: null, last: null, gaps: 0, missingCandles: 0 };
    const step = TF_MS[tf], forex = exchange === 'forex'; let gaps = 0, missing = 0;
    for (let i = REC; i < arr.length; i += REC) {
      const d = arr[i] - arr[i - REC];
      if (d > step) {
        const n = Math.round(d / step) - 1;
        const miss = forex ? countWeekdaySlots(arr[i - REC], step, n) : n;
        if (miss > 0) { gaps++; missing += miss; }
      }
    }
    return { candles: arr.length / REC, first: arr[0], last: arr[arr.length - REC], gaps, missingCandles: missing,
      volumeKind: exchange === 'forex' ? 'proxy' : 'real', ...flowStats(file) };
  }

  function list() {
    if (!fs.existsSync(candleDir)) return [];
    return fs.readdirSync(candleDir).filter(f => f.endsWith('.bin') && !f.endsWith('.flow.bin')).map(f => {
      const [exchange, market, symbol, tfx] = f.replace(/\.bin$/, '').split('__');
      return { exchange, market, symbol, tf: tfx, ...coverageOf(path.join(candleDir, f), tfx, exchange) };
    }).sort((a, b) => (a.symbol + a.tf).localeCompare(b.symbol + b.tf));
  }

  /** Load candles as column arrays, optionally clipped to [fromMs, toMs]. */
  function load({ exchange, market, symbol, tf, fromMs, toMs }) {
    checkSpec(exchange, market, tf);
    const sym = normalizeSymbol(exchange, symbol);
    const arr = readAll(fileFor(exchange, market, sym, tf));
    if (!arr || !arr.length) throw new LabDataError(`No data for ${exchange} ${market} ${sym} ${tf} — download it in the Data tab first.`);
    let lo = 0, hi = arr.length / REC;
    const tAt = i => arr[i * REC];
    if (fromMs != null) { let a = 0, b = hi; while (a < b) { const m = (a + b) >> 1; if (tAt(m) < fromMs) a = m + 1; else b = m; } lo = a; }
    if (toMs != null) { let a = lo, b = hi; while (a < b) { const m = (a + b) >> 1; if (tAt(m) <= toMs) a = m + 1; else b = m; } hi = a; }
    const n = Math.max(0, hi - lo);
    const t = new Float64Array(n), o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n), v = new Float64Array(n);
    const takerBuy = new Float64Array(n), takerBuyQuote = new Float64Array(n), quoteVol = new Float64Array(n);
    for (let i = 0; i < n; i++) { const k = (lo + i) * REC; t[i] = arr[k]; o[i] = arr[k + 1]; h[i] = arr[k + 2]; l[i] = arr[k + 3]; c[i] = arr[k + 4]; v[i] = arr[k + 5]; }
    const flow = readFlow(flowFileFor(fileFor(exchange, market, sym, tf)));
    let matched = 0;
    if (flow && flow.length) {
      let j = 0; const nf = flow.length / FLOW_REC;
      for (let i = lo; i < hi; i++) {
        const ts = arr[i * REC];
        while (j < nf && flow[j * FLOW_REC] < ts) j++;
        if (j < nf && flow[j * FLOW_REC] === ts) {
          const k = i - lo; takerBuy[k] = flow[j * FLOW_REC + 1]; takerBuyQuote[k] = flow[j * FLOW_REC + 2]; quoteVol[k] = flow[j * FLOW_REC + 3]; matched++;
        }
      }
    }
    return { exchange, market, symbol: sym, tf, n, t, o, h, l, c, v, takerBuy, takerBuyQuote, quoteVol,
      hasFlow: matched > 0, flowMatched: matched, volumeKind: exchange === 'forex' ? 'proxy' : 'real' };
  }
  function loadFunding({ exchange, symbol }) {
    try { return JSON.parse(fs.readFileSync(path.join(fundingDir, `${exchange}__${normalizeSymbol(exchange, symbol)}.json`), 'utf8')); }
    catch (_) { return []; }
  }
  function remove({ exchange, market, symbol, tf }) {
    const f = fileFor(exchange, market, normalizeSymbol(exchange, symbol), tf);
    if (fs.existsSync(f)) {
      fs.unlinkSync(f);
      const ff = flowFileFor(f); if (fs.existsSync(ff)) { try { fs.unlinkSync(ff); } catch (_) {} }
      return true;
    }
    return false;
  }
  /** Delete every downloaded file: candles, taker-buy flow sidecars, funding and OI history.
   *  Strategies, results and paper/live state live elsewhere and are kept. */
  function removeAll() {
    let datasets = 0, files = 0, bytes = 0;
    const wipe = (dir, isCandles) => {
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        let st; try { st = fs.lstatSync(p); } catch (_) { continue; }
        if (!st.isFile()) continue;
        try {
          fs.unlinkSync(p); files++; bytes += st.size;
          if (isCandles && name.endsWith('.bin') && !name.endsWith('.flow.bin')) datasets++;
        } catch (_) {}
      }
    };
    wipe(candleDir, true); wipe(fundingDir, false); wipe(oiDir, false);
    return { removed: datasets, files, bytes };
  }
  /** Write candles directly (used by tests and by CSV import). rows: [[t,o,h,l,c,v],...]; flows: [[t,takerBuyBase,takerBuyQuote,quoteVol],...] */
  function importRows({ exchange, market, symbol, tf, rows, flows }) {
    checkSpec(exchange, market, tf);
    const file = fileFor(exchange, market, normalizeSymbol(exchange, symbol), tf);
    writeAll(file, merge(readAll(file), rows));
    if (flows && flows.length) writeFlow(flowFileFor(file), mergeFlow(readFlow(flowFileFor(file)), flows));
    return coverageOf(file, tf, exchange);
  }
  /** Absolute path of a stored candle file (or null) — handed to the Python runner. */
  function pathFor({ exchange, market, symbol, tf }) {
    const f = fileFor(exchange, market, normalizeSymbol(exchange, symbol), tf);
    return fs.existsSync(f) ? f : null;
  }
  /** Absolute path of the taker-buy flow sidecar (or null). */
  function flowPathFor({ exchange, market, symbol, tf }) {
    const f = flowFileFor(fileFor(exchange, market, normalizeSymbol(exchange, symbol), tf));
    return fs.existsSync(f) ? f : null;
  }
  return { dataDir, download, backfillFlow, formingOpen, downloadFunding, downloadOI, loadOI, oiFile, listOI, fundingFile, list, load, loadFunding, remove, removeAll, importRows, coverageOf, pathFor, flowPathFor };
}

module.exports = { oiPeriodFor, OI_PERIODS, createStore, TF_MS, EXCHANGES, normalizeSymbol, LabDataError };
