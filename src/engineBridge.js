'use strict';
/**
 * engineBridge.js — turns Lab paper signals and NEXUS TA proposals into
 * engine Signals (prices as strings) and posts them to the Rust engine.
 *
 * Failure policy: a missing/offline engine never breaks Lab or TA; every
 * push swallows errors and returns a small summary. Engine dedupe by signal
 * id is authoritative; a tiny in-memory remembered set just avoids spamming
 * the same pending candle every 30 seconds. Failed network calls are not
 * remembered so the next pass retries them.
 */
const { TF_MS } = require('../lab/data');

function decStr(v) {
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t || !Number.isFinite(Number(t))) return null;
    return decStr(Number(t));
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  let s = String(v);
  if (/e/i.test(s)) s = v.toFixed(16);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}

function normalizeSymbol(venue, raw) {
  const text = String(raw || '').trim().toUpperCase();
  if (!text) return '';
  if (venue === 'oanda') {
    if (/^[A-Z]{3}_[A-Z]{3}$/.test(text)) return text;
    const m = /^([A-Z]{3})[\/\-]?([A-Z]{3})$/.exec(text);
    return m ? `${m[1]}_${m[2]}` : '';
  }
  if (venue === 'binance-perp') {
    // BTC/USDT:USDT -> BTCUSDT ; BTC-USDT -> BTCUSDT ; BTCUSDT -> BTCUSDT
    const noSettle = text.replace(/:[A-Z0-9]+$/, '');
    const cleaned = noSettle.replace(/[\/\-_:]/g, '');
    return /^[A-Z0-9]{4,24}$/.test(cleaned) ? cleaned : '';
  }
  return '';
}

/** Map a Lab paper target/signal to { venue, symbol } or null when the engine cannot trade it. */
function resolveVenueSymbol(s) {
  if (!s) return null;
  const ex = String(s.exchange || '').toLowerCase();
  const mk = String(s.market || '').toLowerCase();
  const pair = String(s.pair || '').toUpperCase();
  const rawSym = String(s.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (ex === 'forex' || (!ex && /^[A-Z]{3}\/[A-Z]{3}$/.test(pair))) {
    if (/^[A-Z]{3}\/[A-Z]{3}$/.test(pair)) return { venue: 'oanda', symbol: pair.replace('/', '_') };
    if (/^[A-Z]{6}$/.test(rawSym)) return { venue: 'oanda', symbol: `${rawSym.slice(0, 3)}_${rawSym.slice(3)}` };
    return null;
  }
  if (ex === 'binance' && (mk === 'perp' || !mk)) {
    const viaSym = normalizeSymbol('binance-perp', s.symbol || '');
    if (viaSym) return { venue: 'binance-perp', symbol: viaSym };
    if (/^[A-Z0-9]+\/(USDT|USDC|BUSD)(?::[A-Z0-9]+)?$/.test(pair)) {
      const viaPair = normalizeSymbol('binance-perp', pair);
      if (viaPair) return { venue: 'binance-perp', symbol: viaPair };
    }
    return null;
  }
  if (!ex) {
    const m = /^([A-Z0-9]+)\/(USDT|USDC|BUSD)(?::(USDT|USDC|BUSD))?$/.exec(pair);
    if (m) return { venue: 'binance-perp', symbol: `${m[1]}${m[2]}` };
  }
  return null;
}

const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'unknown';

/**
 * Lab pending entry (`paper.js` liveSignals() row) -> engine Signal.
 * Entry is a LIMIT at the next-open/reference price the paper account shows;
 * stop is required; take-profit optional; expiry comes from the paper row.
 */
function paperSignalToEngine(row, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  if (!row || typeof row !== 'object') return { signal: null, skipped: 'bad_signal' };
  const vs = resolveVenueSymbol(row);
  if (!vs) return { signal: null, skipped: 'unsupported_venue' };
  const side = String(row.side || '').toUpperCase();
  if (side !== 'LONG' && side !== 'SHORT') return { signal: null, skipped: 'bad_side' };
  const entry = decStr(row.entry);
  if (!entry || Number(entry) <= 0) return { signal: null, skipped: 'entry_missing' };
  const stop = decStr(row.stop);
  if (!stop || Number(stop) <= 0) return { signal: null, skipped: 'stop_missing' };
  const tp = row.takeProfit == null ? null : decStr(row.takeProfit);
  const created = Number.isFinite(row.signalT) && row.signalT > 0 ? Math.round(row.signalT) : Math.round(now);
  const expires = Number.isFinite(row.expiresAt) && row.expiresAt > 0
    ? Math.round(row.expiresAt)
    : Math.round(created + 15 * 60_000);
  if (expires <= now) return { signal: null, skipped: 'expired' };
  const strat = slug(row.strategyId || row.strategy || row.account);
  const source = `strategy:${strat}`;
  const tf = String(row.tf || '');
  const step = TF_MS[tf];
  const id = `${source}:${tf}:${vs.symbol}:${row.signalT != null ? row.signalT : created}`;
  const signal = {
    id: id.slice(0, 200),
    source,
    venue: vs.venue,
    symbol: vs.symbol,
    side,
    entry: { type: 'limit', price: entry },
    stop,
    created_at: created,
    expires_at: expires,
  };
  if (tp && Number(tp) > 0) signal.take_profit = tp;
  if (step) signal.candle_close_at = Math.round(created + step);
  return { signal, skipped: null };
}

/** NEXUS TA proposal (`taSignalSource.js` store row) -> engine Signal. */
function taSignalToEngine(sig, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : 15 * 60_000;
  if (!sig || typeof sig !== 'object') return { signal: null, skipped: 'bad_signal' };
  const rawCoin = String(sig.coin || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!rawCoin) return { signal: null, skipped: 'bad_symbol' };
  const symbol = /USDT$/.test(rawCoin) ? rawCoin : `${rawCoin}USDT`;
  const side = String(sig.direction || '').toUpperCase();
  if (side !== 'LONG' && side !== 'SHORT') return { signal: null, skipped: 'bad_side' };
  const entry = decStr(sig.entryMax != null ? sig.entryMax : sig.entryMin);
  if (!entry || Number(entry) <= 0) return { signal: null, skipped: 'entry_missing' };
  const stop = decStr(sig.stopLoss);
  if (!stop || Number(stop) <= 0) return { signal: null, skipped: 'stop_missing' };
  const tps = Array.isArray(sig.takeProfits) ? sig.takeProfits : [];
  const tp = decStr(tps.length ? tps[0] : sig.takeProfit);
  const created = Number.isFinite(sig.createdAt) && sig.createdAt > 0 ? Math.round(sig.createdAt) : Math.round(now);
  const expires = Number.isFinite(sig.expiresAt) && sig.expiresAt > 0 ? Math.round(sig.expiresAt) : Math.round(created + ttlMs);
  if (expires <= now) return { signal: null, skipped: 'expired' };
  const tf = String(sig.timeframe || '');
  const signal = {
    id: `nexus-ta:${rawCoin}:${tf || 'na'}:${created}`.slice(0, 200),
    source: 'nexus-ta',
    venue: 'binance-perp',
    symbol,
    side,
    entry: { type: 'limit', price: entry },
    stop,
    created_at: created,
    expires_at: expires,
  };
  if (tp && Number(tp) > 0) signal.take_profit = tp;
  if (Number.isFinite(sig.candleCloseAt) && sig.candleCloseAt > 0) signal.candle_close_at = Math.round(sig.candleCloseAt);
  else if (TF_MS[tf]) signal.candle_close_at = Math.round(created + TF_MS[tf]);
  return { signal, skipped: null };
}

function createEngineBridge({ client, log = () => {}, now = () => Date.now(), ttlMs = 15 * 60_000, maxRemembered = 500 } = {}) {
  const remembered = new Map();
  const remember = id => {
    remembered.set(id, now());
    while (remembered.size > maxRemembered) remembered.delete(remembered.keys().next().value);
  };

  async function pushSignals(signals) {
    const out = { sent: 0, duplicates: 0, skipped: 0, failed: 0, errors: [], offline: false };
    if (!client || !Array.isArray(signals) || !signals.length) return out;
    const pending = [];
    for (const sig of signals) {
      if (!sig || !sig.id || remembered.has(sig.id)) { out.skipped++; continue; }
      pending.push(sig);
    }
    if (!pending.length) return out;
    let health;
    try { health = await client.health(); } catch (e) {
      out.failed = pending.length;
      out.offline = true;
      out.errors.push(String((e && e.message) || e));
      return out;
    }
    const venue = health && health.venue;
    for (const sig of pending) {
      if (venue && sig.venue !== venue) { out.skipped++; continue; }
      try {
        const res = await client.submitSignal(sig);
        remember(sig.id);
        if (res && res.duplicate) out.duplicates++; else out.sent++;
      } catch (e) {
        out.failed++;
        const msg = String((e && e.message) || e);
        if (out.errors.length < 5) out.errors.push(`${sig.id}: ${msg}`);
        if (e && typeof e.status === 'number' && e.status >= 400 && e.status < 500 && e.status !== 429) remember(sig.id);
      }
    }
    if (out.failed && typeof log === 'function') log('warn', 'engine bridge push had failures', { failed: out.failed, errors: out.errors.slice(0, 3) });
    return out;
  }

  async function pushPaperSignals(labSignals) {
    const out = { mapped: 0, skipped: 0, sent: 0, duplicates: 0, failed: 0, errors: [], offline: false };
    try {
      if (!Array.isArray(labSignals) || !labSignals.length) return out;
      const signals = [];
      for (const row of labSignals) {
        const { signal, skipped } = paperSignalToEngine(row, { now: now() });
        if (signal) { signals.push(signal); out.mapped++; }
        else if (skipped) out.skipped++;
      }
      if (!signals.length) return out;
      const r = await pushSignals(signals);
      return { ...out, sent: r.sent, duplicates: r.duplicates, failed: r.failed, errors: r.errors, offline: r.offline, skipped: out.skipped + r.skipped };
    } catch (e) {
      out.failed++;
      out.errors.push(String((e && e.message) || e));
      return out;
    }
  }

  async function pushTaSignal(sig) {
    try {
      const { signal, skipped } = taSignalToEngine(sig, { now: now(), ttlMs });
      if (!signal) return { mapped: 0, skipped: 1, sent: 0, duplicates: 0, failed: 0, errors: [], offline: false, reason: skipped };
      const r = await pushSignals([signal]);
      return { mapped: 1, ...r };
    } catch (e) {
      return { mapped: 0, skipped: 0, sent: 0, duplicates: 0, failed: 1, errors: [String((e && e.message) || e)], offline: false };
    }
  }

  return { pushSignals, pushPaperSignals, pushTaSignal, _remembered: remembered };
}

module.exports = {
  decStr,
  normalizeSymbol,
  resolveVenueSymbol,
  paperSignalToEngine,
  taSignalToEngine,
  createEngineBridge,
};
