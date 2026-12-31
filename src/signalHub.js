'use strict';
/**
 * signalHub.js — one unified server-side signal record and notification fan-out.
 *
 * Every source (Trade Signals composite, Signal Scanner, pattern scanner,
 * Telegram, Lab strategies, arbitrage) emits the same record shape:
 *
 *   { id, type, source, symbol, side, timeframe, reasons, price, createdAt, expiresAt }
 *
 * The hub:
 *   - validates + normalises records (arbitrage is never directional),
 *   - deduplicates by id forever (bounded by retention),
 *   - applies a per-source + per-symbol cooldown,
 *   - persists recent records so the browser can poll them,
 *   - fans out to channels (in-app feed, browser push, Telegram bot) with
 *     per-source toggles stored on the server.
 *
 * This module does not execute trades. `toEngineSignal` refuses arbitrage
 * records and anything without a long/short side.
 */
const fs = require('fs');
const path = require('path');

const MAX_RECORDS = 500;
const MAX_SEEN = 5000;
const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;

const SOURCE_CATEGORIES = ['trade-signals', 'signal-scanner', 'pattern-scanner', 'arbitrage', 'telegram', 'lab'];
const SOURCE_LABELS = {
  'trade-signals': 'Trade Signals (composite)',
  'signal-scanner': 'Signal Scanner',
  'pattern-scanner': 'Pattern Scanner',
  'arbitrage': 'Arbitrage Spreads',
  telegram: 'Telegram (gated)',
  lab: 'Lab Strategies',
};

const DEFAULT_CHANNELS = {
  inApp: true,
  browserPush: true,
  telegram: true,
};

function defaultSettings() {
  const sources = {};
  for (const cat of SOURCE_CATEGORIES) sources[cat] = { ...DEFAULT_CHANNELS };
  return { cooldownMs: DEFAULT_COOLDOWN_MS, sources };
}

function categoryOf(source) {
  const s = String(source || '');
  if (s === 'trade-signals' || s === 'nexus-ta') return 'trade-signals';
  if (s === 'signal-scanner' || s.startsWith('scanner:')) return 'signal-scanner';
  if (s === 'pattern-scanner' || s.startsWith('pattern:')) return 'pattern-scanner';
  if (s === 'arbitrage' || s.startsWith('arb')) return 'arbitrage';
  if (s.startsWith('telegram')) return 'telegram';
  if (s.startsWith('strategy:') || s.startsWith('lab') || s.startsWith('session:')) return 'lab';
  return s || 'unknown';
}

function clampStr(v, max) {
  return String(v == null ? '' : v).slice(0, max);
}

function escHtml(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function decPrice(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return String(v);
}

/** Validate + normalise an incoming record. Returns { record } or { error }. */
function normalizeRecord(input, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  if (!input || typeof input !== 'object') return { error: 'record must be an object' };
  const id = clampStr(input.id, 200).trim();
  if (!id) return { error: 'id is required' };
  const source = clampStr(input.source, 120).trim();
  if (!source) return { error: 'source is required' };
  const type = clampStr(input.type || 'signal', 32).trim().toLowerCase();
  const symbol = clampStr(input.symbol, 32).trim().toUpperCase();
  if (!symbol) return { error: 'symbol is required' };

  const rawSide = input.side == null ? '' : String(input.side).trim().toLowerCase();
  const side = rawSide === 'long' || rawSide === 'short' ? rawSide : null;
  if (type !== 'arbitrage' && !side) return { error: 'side must be long or short' };
  // Arbitrage is a spread alert, never a directional trade.
  const finalSide = type === 'arbitrage' ? null : side;

  const reasons = Array.isArray(input.reasons)
    ? input.reasons.map(r => clampStr(r, 300)).filter(Boolean).slice(0, 12)
    : (input.reason ? [clampStr(input.reason, 300)] : []);
  const createdAt = Number.isFinite(Number(input.createdAt)) && Number(input.createdAt) > 0 ? Number(input.createdAt) : now;
  const expiresAt = Number.isFinite(Number(input.expiresAt)) && Number(input.expiresAt) > 0
    ? Number(input.expiresAt)
    : createdAt + 60 * 60 * 1000;
  const price = decPrice(input.price);
  const timeframe = clampStr(input.timeframe || '', 16);

  const record = {
    id,
    type,
    directional: type !== 'arbitrage',
    source,
    category: categoryOf(source),
    symbol,
    side: finalSide,
    timeframe,
    reasons,
    price,
    createdAt,
    expiresAt,
  };
  // Optional extra fields are kept but bounded.
  if (input.score != null && Number.isFinite(Number(input.score))) record.score = Number(input.score);
  if (input.venue) record.venue = clampStr(input.venue, 32);
  if (input.sourceLabel) record.sourceLabel = clampStr(input.sourceLabel, 80);
  if (input.missed === true) record.missed = true;
  if (Number.isFinite(Number(input.candleTime)) && Number(input.candleTime) > 0) record.candleTime = Number(input.candleTime);
  if (input.setup) record.setup = clampStr(input.setup, 60);
  if (input.entry != null && Number.isFinite(Number(input.entry)) && Number(input.entry) > 0) record.entry = String(input.entry);
  if (input.stop != null && Number.isFinite(Number(input.stop)) && Number(input.stop) > 0) record.stop = String(input.stop);
  if (Array.isArray(input.targets)) {
    const targets = input.targets.map(t => Number(t)).filter(t => Number.isFinite(t) && t > 0).slice(0, 8);
    if (targets.length) record.targets = targets.map(String);
  }
  // Exit-plan metadata for the outcome tracker (same levels the engine receives).
  if (input.entryType === 'limit' || input.entryType === 'market') record.entryType = input.entryType;
  if (input.exitPlan === 'single' || input.exitPlan === 'tiered') record.exitPlan = input.exitPlan;
  if (input.takeProfit != null && Number.isFinite(Number(input.takeProfit)) && Number(input.takeProfit) > 0) {
    record.takeProfit = String(input.takeProfit);
  }
  if (typeof input.trailEnabled === 'boolean') record.trailEnabled = input.trailEnabled;
  if (Array.isArray(input.split)) {
    const split = input.split.map(Number);
    if (split.length === 3 && split.every(x => Number.isFinite(x) && x > 0) &&
        Math.abs(split.reduce((a, b) => a + b, 0) - 100) < 1e-6) record.split = split;
  }
  if (['atr', 'pct', 'swing'].includes(input.trailMode)) record.trailMode = input.trailMode;
  for (const k of ['atr', 'feeRate', 'slippageRate']) {
    if (input[k] != null && Number.isFinite(Number(input[k])) && Number(input[k]) >= 0) record[k] = Number(input[k]);
  }
  return { record };
}

function formatTelegram(record) {
  const icon = record.type === 'arbitrage' ? '⚡' : record.side === 'long' ? '▲' : record.side === 'short' ? '▼' : '●';
  const sideText = record.type === 'arbitrage' ? 'ARBITRAGE' : `${String(record.side || '').toUpperCase()} bias`;
  const head = `${icon} <b>${escHtml(record.symbol)}: ${escHtml(sideText)}</b>`;
  const meta = [];
  if (record.sourceLabel || record.source) meta.push(escHtml(record.sourceLabel || record.source));
  if (record.timeframe) meta.push(escHtml(record.timeframe));
  if (record.price != null) meta.push(`$${escHtml(record.price)}`);
  const lines = [head];
  if (meta.length) lines.push(`<i>${meta.join(' · ')}</i>`);
  if (record.reasons && record.reasons.length) {
    lines.push(record.reasons.slice(0, 5).map(r => `• ${escHtml(r)}`).join('\n'));
  }
  lines.push(`<i>id: ${escHtml(record.id)}</i>`);
  return lines.join('\n');
}

function createSignalHub(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || path.join(__dirname, '..', 'data', 'hub'));
  const file = path.join(dataDir, 'hub.json');
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const notify = typeof opts.notify === 'function' ? opts.notify : null;
  const onPublish = typeof opts.onPublish === 'function' ? opts.onPublish : null;
  const log = typeof opts.log === 'function' ? opts.log : () => {};

  let state = { version: 1, settings: defaultSettings(), records: [], seen: {} };

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') {
        state.records = Array.isArray(raw.records) ? raw.records.slice(0, MAX_RECORDS) : [];
        state.seen = raw.seen && typeof raw.seen === 'object' ? raw.seen : {};
        const ds = defaultSettings();
        const rs = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
        if (Number.isFinite(Number(rs.cooldownMs)) && Number(rs.cooldownMs) >= 0) ds.cooldownMs = Number(rs.cooldownMs);
        if (rs.sources && typeof rs.sources === 'object') {
          for (const cat of Object.keys(rs.sources)) {
            ds.sources[cat] = { ...DEFAULT_CHANNELS, ...(rs.sources[cat] || {}) };
            for (const k of ['inApp', 'browserPush', 'telegram']) ds.sources[cat][k] = !!ds.sources[cat][k];
          }
        }
        state.settings = ds;
      }
    } catch (_) { /* fresh store */ }
  }

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      log('error', 'hub save failed', { err: e.message });
    }
  }

  function pruneSeen() {
    const keys = Object.keys(state.seen);
    if (keys.length <= MAX_SEEN) return;
    keys.sort((a, b) => (state.seen[a] || 0) - (state.seen[b] || 0));
    for (const k of keys.slice(0, keys.length - MAX_SEEN)) delete state.seen[k];
  }

  function settings() {
    return JSON.parse(JSON.stringify(state.settings));
  }

  function updateSettings(patch = {}) {
    if (Number.isFinite(Number(patch.cooldownMs)) && Number(patch.cooldownMs) >= 0) {
      state.settings.cooldownMs = Math.min(Number(patch.cooldownMs), 24 * 60 * 60 * 1000);
    }
    if (patch.sources && typeof patch.sources === 'object') {
      for (const [cat, ch] of Object.entries(patch.sources)) {
        if (!SOURCE_CATEGORIES.includes(cat) || !ch || typeof ch !== 'object') continue;
        const cur = state.settings.sources[cat] || { ...DEFAULT_CHANNELS };
        for (const k of ['inApp', 'browserPush', 'telegram']) {
          if (ch[k] !== undefined) cur[k] = !!ch[k];
        }
        state.settings.sources[cat] = cur;
      }
    }
    save();
    return settings();
  }

  function channelFor(record) {
    const cat = record.category || categoryOf(record.source);
    return state.settings.sources[cat] || state.settings.sources['trade-signals'] || { ...DEFAULT_CHANNELS };
  }

  /**
   * Publish a signal record.
   * @returns {Promise<{accepted:boolean, reason?:string, record?:object, delivered?:object}>}
   */
  async function publish(input) {
    const t = now();
    const norm = normalizeRecord(input, { now: t });
    if (norm.error) return { accepted: false, reason: norm.error };
    const record = norm.record;

    if (state.seen[record.id] != null) {
      return { accepted: false, reason: 'duplicate_id', record };
    }
    if (record.expiresAt <= t) {
      return { accepted: false, reason: 'expired', record };
    }

    const cooldownMs = state.settings.cooldownMs;
    if (cooldownMs > 0 && !record.missed) {
      // Cool down one setup (symbol, timeframe, kind, side), not everything on a coin.
      const keyOf = r => {
        const kind = /^(scanner|pattern):/.test(r.id) ? r.id.split(':').slice(0, -1).join(':') : '';
        return `${r.source}::${r.symbol}::${r.timeframe}::${r.side}::${kind}`;
      };
      const key = keyOf(record);
      const last = state.records.find(r => keyOf(r) === key);
      if (last && t - last.createdAt < cooldownMs) {
        return { accepted: false, reason: 'cooldown', record, lastAt: last.createdAt };
      }
    }

    const ch = channelFor(record);
    // Missed candles are recorded for review only: never alerted or routed to
    // sessions/trading as a fresh signal.
    const effectiveCh = record.missed
      ? { inApp: true, browserPush: false, telegram: false }
      : ch;
    const delivered = { inApp: !!effectiveCh.inApp, browserPush: !!effectiveCh.browserPush, telegram: false };
    record.createdAt = t;
    record.channels = { ...effectiveCh };

    state.records.unshift(record);
    if (state.records.length > MAX_RECORDS) state.records.length = MAX_RECORDS;
    state.seen[record.id] = t;
    pruneSeen();
    save();

    // Server-side subscribers (e.g. timed sessions) see every accepted record
    // except MISSED ones, which are history only.
    if (onPublish && !record.missed) {
      try { Promise.resolve(onPublish({ ...record })).catch(() => {}); } catch (_) {}
    }

    if (effectiveCh.telegram && notify) {
      try {
        const formatted = formatTelegram(record);
        const out = await notify(record, formatted);
        delivered.telegram = out !== false;
      } catch (e) {
        delivered.telegram = false;
        record.deliveryError = clampStr(e && e.message ? e.message : String(e), 200);
        log('warn', 'hub telegram delivery failed', { id: record.id, err: record.deliveryError });
      }
    }
    record.delivered = delivered;
    save();
    return { accepted: true, record, delivered };
  }

  function list(opts = {}) {
    const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), MAX_RECORDS);
    const since = Number.isFinite(Number(opts.since)) ? Number(opts.since) : null;
    let out = state.records;
    if (opts.source) {
      const cat = categoryOf(opts.source);
      out = out.filter(r => r.source === opts.source || r.category === cat);
    }
    if (opts.type) out = out.filter(r => r.type === opts.type);
    if (opts.symbol) out = out.filter(r => r.symbol === String(opts.symbol).toUpperCase());
    if (since != null) out = out.filter(r => r.createdAt > since);
    return out.slice(0, limit).map(r => ({ ...r }));
  }

  function get(id) {
    const r = state.records.find(x => x.id === id);
    return r ? { ...r } : null;
  }

  load();
  return {
    file,
    settings,
    updateSettings,
    publish,
    list,
    get,
    formatTelegram,
    _state: state,
  };
}

/**
 * Convert a hub record into a Rust engine Signal. Arbitrage and any record
 * without a long/short side is refused — arbitrage never becomes an order.
 */
function toEngineSignal(record, opts = {}) {
  if (!record || record.type === 'arbitrage' || record.directional === false) return null;
  const side = String(record.side || '').toUpperCase();
  if (side !== 'LONG' && side !== 'SHORT') return null;
  const symbol = String(record.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!symbol) return null;
  const entryPrice = opts.entryPrice != null ? String(opts.entryPrice) : (record.price != null ? String(record.price) : null);
  if (!entryPrice || !Number.isFinite(Number(entryPrice)) || Number(entryPrice) <= 0) return null;
  const stop = opts.stop != null ? String(opts.stop) : null;
  if (!stop || !Number.isFinite(Number(stop)) || Number(stop) <= 0) return null;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const sig = {
    id: `hub:${record.id}`.slice(0, 200),
    source: record.category === 'trade-signals' ? 'trade-signals'
      : record.category === 'signal-scanner' ? 'signal-scanner'
      : record.category === 'pattern-scanner' ? 'pattern-scanner'
      : record.source,
    venue: opts.venue || 'binance-perp',
    symbol,
    side,
    entry: opts.entryType === 'market' ? { type: 'market' } : { type: 'limit', price: entryPrice },
    stop,
    created_at: now,
    expires_at: Number.isFinite(record.expiresAt) ? record.expiresAt : now + 15 * 60 * 1000,
  };
  if (opts.takeProfit != null && Number.isFinite(Number(opts.takeProfit)) && Number(opts.takeProfit) > 0) {
    sig.take_profit = String(opts.takeProfit);
  }
  return sig;
}

module.exports = {
  createSignalHub,
  normalizeRecord,
  formatTelegram,
  toEngineSignal,
  categoryOf,
  defaultSettings,
  SOURCE_CATEGORIES,
  SOURCE_LABELS,
  DEFAULT_COOLDOWN_MS,
};
