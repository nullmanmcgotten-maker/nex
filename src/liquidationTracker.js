'use strict';
/**
 * liquidationTracker.js — rolling sampler of Binance's all-market forceOrder feed.
 *
 * Binance documents that this stream sends at most one liquidation order per
 * symbol per second. A total built from it is a LOWER BOUND, never a true 24h
 * liquidation total. We still keep a rolling 24h sample because large forced
 * flows are useful as a caution filter; every snapshot says `undercounted: true`.
 *
 * Events are bucketed per symbol in 5-minute blocks so a busy market cannot
 * grow memory without bound. No order is ever placed from this module.
 */
const DEFAULT_URL = 'wss://fstream.binance.com/market/ws/!forceOrder@arr';
const RETENTION_MS = 24 * 3600_000;

function parseForceOrders(raw) {
  let data = raw;
  if (typeof raw === 'string' || Buffer.isBuffer(raw) || raw instanceof ArrayBuffer) {
    try {
      const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
      data = JSON.parse(text);
    } catch (_) { return []; }
  }
  const list = Array.isArray(data) ? data : [data];
  return list;
}

function orderFields(ev) {
  const o = ev && typeof ev === 'object' ? (ev.o || ev) : null;
  if (!o) return null;
  const symbol = String(o.s || o.symbol || '').toUpperCase();
  const side = String(o.S || o.side || '').toUpperCase();
  if (!symbol || (side !== 'BUY' && side !== 'SELL')) return null;
  const qty = Number(o.z != null ? o.z : (o.q != null ? o.q : o.quantity));
  const price = Number(o.ap != null ? o.ap : (o.p != null ? o.p : (o.price != null ? o.price : o.avgPrice)));
  if (!(qty > 0) || !(price > 0)) return null;
  return { symbol, side, usd: qty * price };
}

function createLiquidationTracker(opts = {}) {
  const streamUrl = opts.streamUrl || DEFAULT_URL;
  const WebSocketImpl = opts.WebSocketImpl !== undefined ? opts.WebSocketImpl : (typeof WebSocket !== 'undefined' ? WebSocket : null);
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const retentionMs = Number.isFinite(opts.retentionMs) ? Math.max(1000, opts.retentionMs) : RETENTION_MS;
  const bucketMs = Number.isFinite(opts.bucketMs) ? Math.max(100, opts.bucketMs) : 5 * 60_000;
  const reconnectMs = Number.isFinite(opts.reconnectMs) ? Math.max(10, opts.reconnectMs) : 5_000;
  const log = typeof opts.log === 'function' ? opts.log : () => {};

  const buckets = new Map(); // symbol -> Map(bucketStart -> { long, short })
  let startedAt = null;
  let lastEventAt = null;
  let received = 0;
  let running = false;
  let connected = false;
  let socket = null;
  let reconnectTimer = null;

  function prune(at = now()) {
    const cutoff = at - retentionMs;
    for (const [symbol, byBucket] of buckets) {
      for (const start of byBucket.keys()) {
        if (start + bucketMs <= cutoff) byBucket.delete(start);
      }
      if (!byBucket.size) buckets.delete(symbol);
    }
    if (lastEventAt != null && lastEventAt < cutoff) lastEventAt = null;
  }

  /** Record one parsed or raw forceOrder event. Exposed for tests and replay. */
  function record(raw, at = now()) {
    const t = Number.isFinite(Number(at)) ? Number(at) : now();
    for (const ev of parseForceOrders(raw)) {
      const f = orderFields(ev);
      if (!f) continue;
      const start = Math.floor(t / bucketMs) * bucketMs;
      let byBucket = buckets.get(f.symbol);
      if (!byBucket) { byBucket = new Map(); buckets.set(f.symbol, byBucket); }
      let bucket = byBucket.get(start);
      if (!bucket) { bucket = { long: 0, short: 0 }; byBucket.set(start, bucket); }
      // SELL fills are long liquidations; BUY fills are short liquidations.
      if (f.side === 'SELL') bucket.long += f.usd;
      else bucket.short += f.usd;
      received++;
      lastEventAt = t;
    }
    prune(t);
  }

  function snapshot(symbol, at = now()) {
    const sym = String(symbol || '').toUpperCase();
    const t = Number.isFinite(Number(at)) ? Number(at) : now();
    prune(t);
    const cutoff = t - retentionMs;
    let longUsd = 0, shortUsd = 0, events = 0;
    const byBucket = buckets.get(sym);
    if (byBucket) {
      for (const [start, b] of byBucket) {
        if (start + bucketMs <= cutoff) continue;
        if (start > t) continue;
        longUsd += b.long;
        shortUsd += b.short;
        if (b.long || b.short) events++;
      }
    }
    const coverageMs = startedAt != null ? Math.max(0, Math.min(t - startedAt, retentionMs)) : 0;
    const totalUsd = longUsd + shortUsd;
    return {
      symbol: sym,
      longUsd,
      shortUsd,
      totalUsd,
      events,
      coverageMs,
      available: received > 0,
      connected,
      undercounted: true, // one order per symbol per second, per Binance docs
      streamUrl,
      lastEventAt,
    };
  }

  function scheduleReconnect() {
    if (!running || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, reconnectMs);
    if (reconnectTimer.unref) reconnectTimer.unref();
  }

  function connect() {
    if (!running) return;
    if (!WebSocketImpl) {
      log('error', 'liquidation tracker: WebSocket is unavailable; liquidation filter will stay inactive');
      return;
    }
    let ws;
    try {
      ws = new WebSocketImpl(streamUrl);
    } catch (e) {
      log('error', `liquidation tracker connect failed: ${e && e.message ? e.message : e}`);
      scheduleReconnect();
      return;
    }
    socket = ws;
    ws.onopen = () => {
      if (socket !== ws) return;
      connected = true;
      if (startedAt == null) startedAt = now();
      log('info', 'liquidation tracker connected (sampled feed, undercounts by design)');
    };
    ws.onmessage = (msg) => {
      if (socket !== ws) return;
      const data = msg && Object.prototype.hasOwnProperty.call(msg, 'data') ? msg.data : msg;
      record(data, now());
    };
    ws.onerror = () => {
      if (socket !== ws) return;
      log('error', 'liquidation tracker stream error');
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      connected = false;
      socket = null;
      scheduleReconnect();
    };
  }

  function start() {
    if (running) return;
    running = true;
    if (startedAt == null) startedAt = now();
    connect();
  }

  function stop() {
    running = false;
    connected = false;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (socket) {
      const ws = socket;
      socket = null;
      try { ws.close(); } catch (_) { /* ignore */ }
    }
  }

  function status() {
    return { running, connected, startedAt, received, lastEventAt, symbols: buckets.size, undercounted: true };
  }

  return { start, stop, record, snapshot, status, prune };
}

module.exports = { createLiquidationTracker, parseForceOrders, DEFAULT_URL };
