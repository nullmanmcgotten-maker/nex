'use strict';
/**
 * sessionStore.js — timed strategy sessions (Phase 5).
 *
 * A session runs server-side (browser closed) for one strategy + symbol +
 * timeframe for a fixed duration and enforces:
 *   - paper | approve_each | auto mode,
 *   - risk per trade (passed to the entry planner),
 *   - maximum trades, maximum session loss and cooldown between entries,
 *   - global engine kill switch / halt always wins,
 *   - auto mode only with verified backtest (fees + unseen data) + paper evidence.
 *
 * Ending a session stops new entries; open trades keep their stops/targets
 * unless the operator stops with closeAll (paper trades are closed at the
 * latest price; pending approval plans are rejected).
 *
 * Session state persists to data/sessions/sessions.json so a 30-minute paper
 * session survives a restart without exceeding its limits or ending early.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const planner = require('./entryPlanner');
const { buildEngineSignal } = require('./planStore');

const MAX_SESSIONS = 200;
const MAX_EVENTS = 200;
const MAX_SEEN = 2000;
const TFS = new Set(['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d']);
const MODES = new Set(['paper', 'approve_each', 'auto']);
const MODE_ALIASES = { 'approve-each': 'approve_each', 'approveeach': 'approve_each', 'paper-trade': 'paper' };
const OPEN_PAPER = new Set(['open']);
const BLOCKING = new Set(['pending_plan', 'pending_engine_approval', 'submitted', 'open', 'closed']);
const COMMITTED = new Set(['submitted', 'open', 'closed']);
const DEFAULTS = {
  timeframe: '15m',
  durationMinutes: 30,
  mode: 'paper',
  riskPct: 0.25,
  leverage: 2,
  equity: 1000,
  maxTrades: 5,
  maxSessionLossPct: 1,
  cooldownMinutes: 0,
  trail: true,
  feeRate: 0.0005,
  slippageRate: 0.0005,
  closeAllOnEnd: false,
};

function num(v, fallback) {
  if (v === '' || v == null) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}
function round(v, dp = 8) {
  if (!Number.isFinite(v)) return v;
  const p = Math.pow(10, dp);
  return Math.round(v * p) / p;
}
function hashId(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
}
function normSymbol(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
}
function normName(v) {
  return String(v || '').trim().toLowerCase()
    .replace(/\\/g, '/')
    .replace(/^.*\//, '')
    .replace(/\.(py|json)$/i, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}
function strategyMatches(session, record) {
  const rawWant = String(session.strategy || '').trim().toLowerCase();
  if (!rawWant) return false;
  const want = rawWant.replace(/\\/g, '/').replace(/^(lab|strategy):/, '');
  const src = String(record.source || '').trim().toLowerCase();
  const cat = String(record.category || '').trim().toLowerCase();
  if (rawWant === src || rawWant === cat || want === src || want === cat) return true;
  if ((want === 'pattern' || want === 'pattern-scanner' || want === 'pattern_scanner') && (src === 'pattern-scanner' || src.startsWith('pattern:') || cat === 'pattern-scanner')) return true;
  if ((want === 'scanner' || want === 'signal-scanner' || want === 'signal_scanner') && (src === 'signal-scanner' || src.startsWith('scanner:') || cat === 'signal-scanner')) return true;
  if ((want === 'trade-signals' || want === 'trade_signals') && (cat === 'trade-signals' || src === 'trade-signals' || src === 'nexus-ta')) return true;
  const base = normName(rawWant.replace(/^(strategy|lab):/, ''));
  const srcBase = normName(src.replace(/^(strategy|lab):/, ''));
  if (src === `strategy:${want}` || src === `lab:${want}` || src === `strategy:${base}` || src === `lab:${base}`) return true;
  if (rawWant.startsWith('strategy:') || rawWant.startsWith('lab:')) return srcBase === base;
  // A bare name (e.g. lab strategy id/slug) matches its source family.
  if (src.startsWith('strategy:') || src.startsWith('lab:')) return srcBase === base;
  return srcBase === base;
}

function createSessionStore(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || path.join(__dirname, '..', 'data', 'sessions'));
  const file = path.join(dataDir, 'sessions.json');
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const plans = opts.plans || null;
  const engine = opts.engine || null;
  const getCandles = typeof opts.getCandles === 'function' ? opts.getCandles : null;
  const priceProvider = typeof opts.priceProvider === 'function' ? opts.priceProvider : null;
  const autoEligibility = typeof opts.autoEligibility === 'function' ? opts.autoEligibility : null;
  const tradeGuard = typeof opts.tradeGuard === 'function' ? opts.tradeGuard : null;
  const notify = typeof opts.notify === 'function' ? opts.notify : null;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const maxSessions = Number.isFinite(opts.maxSessions) && opts.maxSessions > 0 ? opts.maxSessions : MAX_SESSIONS;

  let state = { version: 1, sessions: [] };
  let timer = null;
  let busyTick = false;

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && Array.isArray(raw.sessions)) {
        state.sessions = raw.sessions
          .filter(s => s && typeof s === 'object' && typeof s.id === 'string')
          .slice(0, maxSessions)
          .map(s => normalizeLoaded(s));
      }
    } catch (_) { /* fresh */ }
  }

  function normalizeLoaded(s) {
    s.status = ['running', 'paused', 'ended'].includes(s.status) ? s.status : 'ended';
    if (!Array.isArray(s.trades)) s.trades = [];
    if (!Array.isArray(s.events)) s.events = [];
    if (!s.seenSignals || typeof s.seenSignals !== 'object') s.seenSignals = {};
    if (!Number.isFinite(s.remainingMs)) s.remainingMs = null;
    if (s.status === 'running' && !Number.isFinite(s.endsAt)) {
      s.status = 'ended'; s.endReason = 'state_error'; s.endedAt = Number(s.updatedAt) || now();
    }
    if (s.status === 'paused' && !Number.isFinite(s.remainingMs)) {
      s.remainingMs = Math.max(0, (Number(s.endsAt) || now()) - now());
      s.endsAt = null;
    }
    return s;
  }

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) { log('error', 'session store save failed', { err: e.message }); }
  }

  function clone(v) { return v == null ? null : JSON.parse(JSON.stringify(v)); }
  function find(id) { return state.sessions.find(s => s.id === id) || null; }

  function event(s, type, detail = {}) {
    s.events = Array.isArray(s.events) ? s.events : [];
    s.events.push({ at: now(), type, ...detail });
    if (s.events.length > MAX_EVENTS) s.events.splice(0, s.events.length - MAX_EVENTS);
    s.updatedAt = now();
  }

  function rememberSeen(s, signalId) {
    s.seenSignals[signalId] = now();
    const keys = Object.keys(s.seenSignals);
    if (keys.length > MAX_SEEN) {
      keys.sort((a, b) => s.seenSignals[a] - s.seenSignals[b]);
      for (const k of keys.slice(0, keys.length - MAX_SEEN)) delete s.seenSignals[k];
    }
  }

  function slotsUsed(s) {
    return s.trades.filter(t => BLOCKING.has(t.status)).length;
  }
  function committedCount(s) {
    return s.trades.filter(t => COMMITTED.has(t.status)).length;
  }
  function openPaperTrades(s) {
    return s.trades.filter(t => t.mode === 'paper' && t.status === 'open');
  }

  function paperRates(t) {
    const fee = Number(t.feeRate);
    const slip = Number(t.slippageRate);
    return {
      fee: Number.isFinite(fee) ? Math.max(0, fee) : DEFAULTS.feeRate,
      slip: Number.isFinite(slip) ? Math.max(0, slip) : DEFAULTS.slippageRate,
    };
  }

  // One paper exit fill: gross PnL minus exit fee+slippage on the filled qty.
  // Entry fee+slippage is charged once when the paper trade opens.
  function applyPaperExit(t, price, qty) {
    const q = Number(qty);
    if (!(q > 0)) return 0;
    const d = t.side === 'short' ? -1 : 1;
    const rates = paperRates(t);
    const rate = rates.fee + rates.slip;
    const gross = (price - t.entry) * d * q;
    const exitCost = price * rate * q;
    t.realizedPnl = round((Number(t.realizedPnl) || 0) + gross - exitCost, 8);
    t.fees = round((Number(t.fees) || 0) + exitCost, 8);
    t.exitCost = round((Number(t.exitCost) || 0) + exitCost, 8);
    return gross - exitCost;
  }

  function tradePnl(t) {
    if (typeof t.realizedPnl !== 'number' && typeof t.realized_pnl === 'number') return t.realized_pnl;
    if (Number.isFinite(t.pnl) && t.status === 'closed') return t.pnl;
    const realized = Number(t.realizedPnl) || 0;
    if (t.status !== 'open') return realized;
    if (t.mode === 'paper') {
      if (!Number.isFinite(t.lastPrice)) return realized;
      const d = t.side === 'short' ? -1 : 1;
      const rem = Number(t.remainingQty);
      if (!(rem > 0)) return realized;
      const rates = paperRates(t);
      const rate = rates.fee + rates.slip;
      return realized + (t.lastPrice - t.entry) * d * rem - t.lastPrice * rate * rem;
    }
    // Live: engine realized PnL plus a simple mark-to-market on the remaining qty.
    if (!Number.isFinite(t.lastPrice) || !Number.isFinite(t.entry) || !Number.isFinite(t.qty)) return realized;
    const d = t.side === 'short' ? -1 : 1;
    let rem = Number(t.remainingQty != null ? t.remainingQty : t.qty);
    if (!(rem > 0)) return realized;
    return realized + (t.lastPrice - (Number(t.avgFill) || t.entry)) * d * rem;
  }

  function computeStats(s) {
    const trades = Array.isArray(s.trades) ? s.trades : [];
    const pnl = round(trades.reduce((sum, t) => sum + tradePnl(t), 0), 8);
    const closed = trades.filter(t => t.status === 'closed');
    const open = trades.filter(t => t.status === 'open' || t.status === 'submitted' || t.status === 'pending_engine_approval');
    const wins = closed.filter(t => (Number(t.pnl) || 0) > 0).length;
    const losses = closed.filter(t => (Number(t.pnl) || 0) < 0).length;
    const equityStart = Number(s.equity) || DEFAULTS.equity;
    const pnlPct = equityStart > 0 ? round((pnl / equityStart) * 100, 4) : 0;
    return {
      pnl,
      pnlPct,
      equity: round(equityStart + pnl, 2),
      tradesUsed: slotsUsed(s),
      tradesCommitted: committedCount(s),
      openCount: open.length,
      closedCount: closed.length,
      wins,
      losses,
    };
  }

  function timeLeft(s) {
    if (s.status === 'ended') return 0;
    if (s.status === 'paused') return Math.max(0, Number(s.remainingMs) || 0);
    return Math.max(0, (Number(s.endsAt) || 0) - now());
  }

  function view(s) {
    if (!s) return null;
    const v = clone(s);
    v.timeLeftMs = timeLeft(s);
    v.stats = computeStats(s);
    v.pnl = v.stats.pnl;
    v.pnlPct = v.stats.pnlPct;
    v.tradesUsed = v.stats.tradesUsed;
    v.remainingMs = s.status === 'paused' ? Math.max(0, Number(s.remainingMs) || 0) : undefined;
    return v;
  }

  function finish(s, reason, at = now()) {
    if (s.status === 'ended') return false;
    s.status = 'ended';
    s.endReason = reason;
    s.endedAt = at;
    s.remainingMs = 0;
    s.pausedAt = null;
    // A plan still awaiting approval belongs to a finished session: never let it open later.
    for (const t of s.trades || []) {
      if (t.status === 'pending_plan' && t.planId && plans && typeof plans.reject === 'function') {
        t.status = 'cancelled';
        t.cancelReason = `session_ended:${reason}`;
        try { Promise.resolve(plans.reject(t.planId, { source: 'session' })).catch(() => {}); } catch (_) {}
      }
    }
    event(s, 'ended', { reason });
    s.updatedAt = at;
    return true;
  }

  function sweepTime(s, at = now()) {
    if (s.status === 'running' && Number.isFinite(s.endsAt) && at >= s.endsAt) {
      return finish(s, 'time', at);
    }
    return false;
  }

  function sweepAll() {
    let dirty = false;
    const at = now();
    for (const s of state.sessions) if (sweepTime(s, at)) dirty = true;
    if (dirty) save();
  }

  function checkLimits(s, at = now()) {
    if (!s || s.status === 'ended') return false;
    const stats = computeStats(s);
    const maxLossPct = Number(s.maxSessionLossPct) || DEFAULTS.maxSessionLossPct;
    const lossLimit = -(Number(s.equity) || DEFAULTS.equity) * maxLossPct / 100;
    if (stats.pnl <= lossLimit + 1e-9) return finish(s, 'loss_limit', at);
    if (committedCount(s) >= Number(s.maxTrades)) return finish(s, 'trade_limit', at);
    return false;
  }

  function validateConfig(input, at) {
    const b = input && typeof input === 'object' ? input : {};
    const strategy = String(b.strategy || '').trim();
    if (!strategy || strategy.length > 120) return { error: 'strategy is required' };
    const symbol = normSymbol(b.symbol);
    if (!/^[A-Z0-9_]{4,24}$/.test(symbol)) return { error: 'symbol must look like SOLUSDT' };
    const timeframe = String(b.timeframe || DEFAULTS.timeframe).trim().toLowerCase();
    if (!TFS.has(timeframe)) return { error: 'unknown timeframe' };
    let durationMinutes = num(b.durationMinutes, num(b.durationMin, null));
    if (durationMinutes == null && b.durationMs != null) durationMinutes = Number(b.durationMs) / 60_000;
    if (durationMinutes == null) durationMinutes = DEFAULTS.durationMinutes;
    if (!Number.isFinite(durationMinutes) || durationMinutes <= 0 || durationMinutes > 7 * 24 * 60) {
      return { error: 'durationMinutes must be between 0 and 10080' };
    }
    let mode = String(b.mode || DEFAULTS.mode).trim().toLowerCase();
    mode = MODE_ALIASES[mode] || mode;
    if (!MODES.has(mode)) return { error: 'mode must be paper, approve_each or auto' };
    const riskPct = num(b.riskPct, DEFAULTS.riskPct);
    if (!Number.isFinite(riskPct) || riskPct <= 0 || riskPct > 100) return { error: 'riskPct must be between 0 and 100' };
    const leverage = num(b.leverage, DEFAULTS.leverage);
    if (!Number.isFinite(leverage) || leverage < 1 || leverage > 125) return { error: 'leverage must be between 1 and 125' };
    const equity = num(b.equity, DEFAULTS.equity);
    if (!Number.isFinite(equity) || equity <= 0) return { error: 'equity must be greater than zero' };
    const maxTrades = Math.floor(num(b.maxTrades, DEFAULTS.maxTrades));
    if (!Number.isFinite(maxTrades) || maxTrades < 1 || maxTrades > 1000) return { error: 'maxTrades must be between 1 and 1000' };
    const maxSessionLossPct = num(b.maxSessionLossPct, num(b.maxLossPct, DEFAULTS.maxSessionLossPct));
    if (!Number.isFinite(maxSessionLossPct) || maxSessionLossPct <= 0 || maxSessionLossPct > 100) {
      return { error: 'maxSessionLossPct must be between 0 and 100' };
    }
    const cooldownMinutes = num(b.cooldownMinutes, num(b.cooldownMin, 0));
    if (!Number.isFinite(cooldownMinutes) || cooldownMinutes < 0 || cooldownMinutes > 1440) {
      return { error: 'cooldownMinutes must be between 0 and 1440' };
    }
    const trail = b.trail !== undefined ? !!b.trail : DEFAULTS.trail;
    return {
      cfg: {
        strategy, symbol, timeframe,
        durationMs: Math.round(durationMinutes * 60_000),
        durationMinutes: Math.round(durationMinutes * 100) / 100,
        mode, riskPct, leverage, equity, maxTrades, maxSessionLossPct,
        cooldownMs: Math.round(cooldownMinutes * 60_000),
        cooldownMinutes: Math.round(cooldownMinutes * 100) / 100,
        trail,
        feeRate: num(b.feeRate, DEFAULTS.feeRate),
        slippageRate: num(b.slippageRate, DEFAULTS.slippageRate),
        closeAllOnEnd: !!b.closeAllOnEnd,
        notes: b.notes ? String(b.notes).slice(0, 300) : '',
      },
    };
  }

  async function checkAutoEligibility(strategy) {
    if (!autoEligibility) return { ok: false, reason: 'auto mode requires backtest evidence with fees on unseen data and paper trading — no verifier is configured' };
    try {
      const out = await autoEligibility(strategy);
      if (out && out.ok === true) return out;
      return { ok: false, reason: (out && out.reason) || 'auto mode requires a passing backtest (fees + unseen data) followed by paper trading' };
    } catch (e) {
      return { ok: false, reason: `auto eligibility check failed: ${e && e.message ? e.message : e}` };
    }
  }

  async function create(input) {
    const at = now();
    const checked = validateConfig(input, at);
    if (checked.error) return { ok: false, code: 'bad_config', error: checked.error };
    const cfg = checked.cfg;
    if (cfg.mode === 'auto') {
      const elig = await checkAutoEligibility(cfg);
      if (!elig.ok) return { ok: false, code: 'auto_not_eligible', error: elig.reason, eligibility: elig };
    } else if (cfg.mode === 'paper' && /^(strategy:|lab:|[a-z0-9_]+$)/i.test(cfg.strategy) && cfg.strategy !== 'pattern-scanner' && cfg.strategy !== 'signal-scanner' && cfg.strategy !== 'trade-signals' && cfg.strategy !== 'pattern' && cfg.strategy !== 'scanner') {
      // paper/approve_each are always allowed; nothing to verify
    }
    const id = `ses_${at.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const s = {
      version: 1,
      id,
      ...cfg,
      status: 'running',
      createdAt: at,
      startedAt: at,
      endsAt: at + cfg.durationMs,
      remainingMs: null,
      pausedAt: null,
      endedAt: null,
      endReason: null,
      updatedAt: at,
      lastEntryAt: null,
      lastPrice: null,
      trades: [],
      events: [{ at, type: 'started', detail: `${cfg.mode} · ${cfg.strategy} · ${cfg.symbol} ${cfg.timeframe}` }],
      seenSignals: {},
    };
    state.sessions.unshift(s);
    if (state.sessions.length > maxSessions) state.sessions.length = maxSessions;
    save();
    if (notify) { try { Promise.resolve(notify(`▶️ Session started: ${s.symbol} ${s.mode} · ${s.strategy} · ${s.durationMinutes}min · max ${s.maxTrades} trades / ${s.maxSessionLossPct}% loss`)).catch(() => {}); } catch (_) {} }
    return { ok: true, session: view(s) };
  }

  function get(id) {
    const at = now();
    const s = find(id);
    if (!s) return null;
    if (sweepTime(s, at)) save();
    return view(s);
  }

  function list(filter = {}) {
    sweepAll();
    let out = state.sessions.slice();
    if (filter.status) out = out.filter(s => s.status === filter.status);
    if (filter.mode) out = out.filter(s => s.mode === filter.mode);
    return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(view);
  }

  function pause(id) {
    const at = now();
    const s = find(id);
    if (!s) return { ok: false, code: 'not_found', error: 'session not found' };
    if (sweepTime(s, at)) save();
    if (s.status === 'ended') return { ok: false, code: 'ended', error: `session already ended (${s.endReason})`, session: view(s) };
    if (s.status === 'paused') return { ok: true, session: view(s), duplicate: true };
    s.remainingMs = Math.max(0, s.endsAt - at);
    s.pausedAt = at;
    s.endsAt = null;
    s.status = 'paused';
    event(s, 'paused', { remainingMs: s.remainingMs });
    save();
    return { ok: true, session: view(s) };
  }

  function resume(id) {
    const at = now();
    const s = find(id);
    if (!s) return { ok: false, code: 'not_found', error: 'session not found' };
    if (s.status === 'ended') return { ok: false, code: 'ended', error: `session already ended (${s.endReason})`, session: view(s) };
    if (s.status === 'running') return { ok: true, session: view(s), duplicate: true };
    const remaining = Math.max(0, Number(s.remainingMs) || 0);
    if (remaining <= 0) {
      finish(s, 'time', at); save();
      return { ok: false, code: 'ended', error: 'no time left in session', session: view(s) };
    }
    s.endsAt = at + remaining;
    s.remainingMs = null;
    s.pausedAt = null;
    s.status = 'running';
    event(s, 'resumed', { remainingMs: remaining });
    save();
    return { ok: true, session: view(s) };
  }

  function priceFromPrices(prices, symbol) {
    if (!prices || typeof prices !== 'object') return undefined;
    const v = prices[symbol] != null ? prices[symbol] : prices[String(symbol).toUpperCase()];
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  }

  function closePaperTrade(t, price, reason, at) {
    if (t.status !== 'open') return false;
    const rem = Number(t.remainingQty);
    if (rem > 0) applyPaperExit(t, price, rem);
    t.remainingQty = 0;
    t.exitPrice = price;
    t.closedAt = at;
    t.exitReason = reason;
    t.pnl = round(Number(t.realizedPnl) || 0, 8);
    t.status = 'closed';
    t.lastPrice = price;
    return true;
  }

  function trailStopFor(t, watermark) {
    const d = t.side === 'short' ? -1 : 1;
    const mode = t.trailMode || 'atr';
    let dist = 0;
    if (mode === 'atr') dist = (Number(t.trailAtr) || 0) * (Number(t.trailAtrMult) || 1.5);
    else if (mode === 'pct') dist = watermark * (Number(t.trailPct) || 0) / 100;
    else if (mode === 'swing') dist = Number(t.trailSwingStep) || 0;
    if (!(dist > 0)) return null;
    const raw = watermark - d * dist;
    const be = t.entry;
    return d > 0 ? Math.max(raw, be) : Math.min(raw, be);
  }

  function tickPaperTrade(t, price, at) {
    if (t.status !== 'open' || t.mode !== 'paper' || !(price > 0)) return false;
    const prev = JSON.stringify([t.status, t.stopPrice, t.realizedPnl, t.remainingQty, t.tp1Done, t.tp2Done, t.lastPrice]);
    const d = t.side === 'short' ? -1 : 1;
    t.lastPrice = price;
    const stop = Number(t.stopPrice);
    const stopped = d > 0 ? price <= stop : price >= stop;
    if (stopped) {
      closePaperTrade(t, stop, t.tp2Done ? 'trail_stop' : (t.tp1Done ? 'break_even' : 'stop'), at);
      return prev !== JSON.stringify([t.status, t.stopPrice, t.realizedPnl, t.remainingQty, t.tp1Done, t.tp2Done, t.lastPrice]);
    }
    if (!t.trailEnabled) {
      const tp = Number(t.tp1);
      if (tp > 0 && (d > 0 ? price >= tp : price <= tp)) {
        closePaperTrade(t, tp, 'take_profit', at);
        return true;
      }
      return prev !== JSON.stringify([t.status, t.stopPrice, t.realizedPnl, t.remainingQty, t.tp1Done, t.tp2Done, t.lastPrice]);
    }
    if (!t.tp1Done) {
      const tp1 = Number(t.tp1);
      if (tp1 > 0 && (d > 0 ? price >= tp1 : price <= tp1)) {
        const pct = Array.isArray(t.split) && Number(t.split[0]) > 0 ? Number(t.split[0]) : 40;
        const fillQty = Math.min(Number(t.remainingQty), Number(t.qty) * pct / 100);
        applyPaperExit(t, tp1, fillQty);
        t.remainingQty = Math.max(0, Number(t.remainingQty) - fillQty);
        t.tp1Done = true;
        t.tp1FilledAt = at;
        t.stopPrice = t.entry; // break-even, profit direction only
      }
    }
    if (t.tp1Done && !t.tp2Done) {
      const tp2 = Number(t.tp2);
      if (tp2 > 0 && (d > 0 ? price >= tp2 : price <= tp2)) {
        const pct = Array.isArray(t.split) && Number(t.split[1]) > 0 ? Number(t.split[1]) : 30;
        const fillQty = Math.min(Number(t.remainingQty), Number(t.qty) * pct / 100);
        applyPaperExit(t, tp2, fillQty);
        t.remainingQty = Math.max(0, Number(t.remainingQty) - fillQty);
        t.tp2Done = true;
        t.tp2FilledAt = at;
        t.watermark = tp2;
      }
    }
    if (t.tp2Done && Number(t.remainingQty) > 0) {
      if (!Number.isFinite(t.watermark)) t.watermark = price;
      t.watermark = d > 0 ? Math.max(t.watermark, price) : Math.min(t.watermark, price);
      const next = trailStopFor(t, t.watermark);
      if (next != null) {
        const better = d > 0 ? next > t.stopPrice : next < t.stopPrice;
        if (better) t.stopPrice = round(next, 10);
      }
      const trailHit = d > 0 ? price <= t.stopPrice : price >= t.stopPrice;
      if (trailHit) closePaperTrade(t, t.stopPrice, 'trail_stop', at);
    }
    return prev !== JSON.stringify([t.status, t.stopPrice, t.realizedPnl, t.remainingQty, t.tp1Done, t.tp2Done, t.lastPrice]);
  }

  function paperTradeFromPlan(s, plan, record, planId, ruleId, at) {
    const split = plan.trailEnabled ? (Array.isArray(plan.split) ? plan.split.map(Number) : [40, 30, 30]) : [100];
    const trail = plan.trailEnabled ? (plan.trail || {}) : {};
    const entry = Number(plan.entryPrice);
    const qty = Number(plan.qty);
    const feeRate = Number.isFinite(Number(plan.feeRate)) ? Number(plan.feeRate) : Number.isFinite(Number(s.feeRate)) ? Number(s.feeRate) : DEFAULTS.feeRate;
    const slippageRate = Number.isFinite(Number(plan.slippageRate)) ? Number(plan.slippageRate) : Number.isFinite(Number(s.slippageRate)) ? Number(s.slippageRate) : DEFAULTS.slippageRate;
    const entryCost = round(entry * (feeRate + slippageRate) * qty, 8);
    return {
      id: ruleId,
      signalId: record.id,
      planId: planId || planId,
      tradeId: null,
      mode: 'paper',
      source: plan.source || record.source || s.strategy,
      strategy: s.strategy,
      symbol: plan.symbol,
      side: plan.side,
      timeframe: plan.timeframe || s.timeframe,
      status: 'open',
      entry,
      avgFill: entry,
      stopPrice: Number(plan.stop),
      initialStop: Number(plan.stop),
      tp1: plan.targets?.[0]?.price != null ? Number(plan.targets[0].price) : null,
      tp2: plan.targets?.[1]?.price != null ? Number(plan.targets[1].price) : null,
      split,
      trailEnabled: !!plan.trailEnabled,
      trailMode: trail.mode || 'atr',
      trailAtr: Number(trail.atr != null ? trail.atr : (plan.context?.atr ?? plan.atr)) || null,
      trailAtrMult: Number(trail.atrMult) || 1.5,
      trailPct: trail.pct != null ? Number(trail.pct) : null,
      trailSwingStep: trail.swingStep != null ? Number(trail.swingStep) : null,
      qty,
      remainingQty: qty,
      notional: Number(plan.positionValue),
      riskUsd: Number(plan.moneyLostIfStop),
      rValue: Number(plan.rValue),
      feeRate,
      slippageRate,
      fees: entryCost,
      entryCost,
      exitCost: 0,
      openedAt: at,
      tp1Done: false,
      tp2Done: false,
      tp1FilledAt: null,
      tp2FilledAt: null,
      watermark: null,
      realizedPnl: -entryCost,
      pnl: 0,
      exitPrice: null,
      closedAt: null,
      exitReason: null,
      lastPrice: entry,
      reasons: Array.isArray(record.reasons) ? record.reasons.slice(0, 4) : [],
      createdAt: at,
      updatedAt: at,
    };
  }

  function allocateRuleId(s, record) {
    return `sx_${hashId(`${s.id}|${record.id}`)}`;
  }
  function engineSignalIdFor(s, record, ruleId) {
    const raw = `session:${s.id.slice(-8)}:${ruleId}`;
    return raw.length <= 200 ? raw : `session:${hashId(raw)}`;
  }

  function planSettings(s) {
    return {
      equity: Number(s.equity) || DEFAULTS.equity,
      riskPct: Number(s.riskPct) || DEFAULTS.riskPct,
      leverage: Number(s.leverage) || DEFAULTS.leverage,
      trail: s.trail !== false,
      feeRate: Number(s.feeRate ?? DEFAULTS.feeRate),
      slippageRate: Number(s.slippageRate ?? DEFAULTS.slippageRate),
    };
  }

  async function checkGlobalHalt() {
    if (!engine) return null;
    try {
      let st;
      if (typeof engine.health === 'function') st = await engine.health();
      else if (typeof engine.status === 'function') st = await engine.status();
      if (st && (st.halted === true || st.kill_file === true)) return 'engine_halted';
    } catch (_) { /* engine offline is not a kill; paper sessions can still run */ }
    return null;
  }

  function ensureNotEndedByLimits(s, at) {
    if (s.status === 'ended') return false;
    return checkLimits(s, at);
  }

  async function createEntry(s, record, plan, candles, at) {
    const ruleId = allocateRuleId(s, record);
    const signalId = engineSignalIdFor(s, record, ruleId);
    const src = record.source || s.strategy;
    const planSource = plan.source || src;
    const basePlan = {
      ...plan,
      id: signalId,
      source: planSource,
      venue: record.venue || 'binance-perp',
      createdAt: at,
      updatedAt: at,
      status: 'pending',
      signalId: record.id,
      timeframe: record.timeframe || s.timeframe,
      reasons: Array.isArray(record.reasons) ? record.reasons.slice(0, 6) : (plan.reasons || []),
    };
    s.lastEntryAt = at;

    if (s.mode === 'paper') {
      const t = paperTradeFromPlan(s, basePlan, record, null, ruleId, at);
      s.trades.push(t);
      event(s, 'paper_entry', { tradeId: t.id, signalId: record.id, side: t.side, entry: t.entry, stop: t.stopPrice, qty: t.qty });
      if (notify) { try { Promise.resolve(notify(`📄 Paper entry ${t.symbol} ${String(t.side).toUpperCase()} @ ${t.entry} · stop ${t.stopPrice} · qty ${t.qty}`)).catch(() => {}); } catch (_) {} }
      save();
      checkLimits(s, at);
      return { ok: true, status: t.status, tradeId: t.id };
    }

    if (s.mode === 'approve_each') {
      if (!plans || typeof plans.createPlan !== 'function') {
        return { ok: false, code: 'plans_unavailable', error: 'approval plan store is not configured' };
      }
      const out = await plans.createPlan({
        signal: { ...record, id: signalId, source: planSource, timeframe: basePlan.timeframe },
        candles,
        settings: planSettings(s),
        venue: basePlan.venue,
      });
      if (!out || !out.ok) return { ok: false, code: (out && out.code) || 'plan_failed', error: (out && out.error) || 'could not create entry plan' };
      const t = {
        id: ruleId,
        signalId: record.id,
        planId: out.plan.id,
        tradeId: null,
        mode: 'approve_each',
        source: planSource,
        strategy: s.strategy,
        symbol: basePlan.symbol,
        side: basePlan.side,
        timeframe: basePlan.timeframe,
        status: 'pending_plan',
        entry: Number(out.plan.entryPrice),
        avgFill: null,
        stopPrice: Number(out.plan.stop),
        initialStop: Number(out.plan.stop),
        tp1: out.plan.targets?.[0]?.price != null ? Number(out.plan.targets[0].price) : null,
        tp2: out.plan.targets?.[1]?.price != null ? Number(out.plan.targets[1].price) : null,
        split: Array.isArray(out.plan.split) ? out.plan.split : [40, 30, 30],
        trailEnabled: !!out.plan.trailEnabled,
        trailMode: out.plan.trail?.mode || 'atr',
        trailAtr: Number(out.plan.trail?.atr != null ? out.plan.trail.atr : (out.plan.context?.atr ?? out.plan.atr)) || null,
        trailAtrMult: Number(out.plan.trail?.atrMult) || 1.5,
        trailPct: out.plan.trail?.pct != null ? Number(out.plan.trail.pct) : null,
        trailSwingStep: out.plan.trail?.swingStep != null ? Number(out.plan.trail.swingStep) : null,
        qty: Number(out.plan.qty),
        remainingQty: Number(out.plan.qty),
        openedAt: null,
        createdAt: at,
        updatedAt: at,
        realizedPnl: 0,
        pnl: 0,
        exitPrice: null,
        closedAt: null,
        exitReason: null,
        lastPrice: null,
        reasons: Array.isArray(record.reasons) ? record.reasons.slice(0, 4) : [],
      };
      s.trades.push(t);
      event(s, 'plan_created', { tradeId: t.id, planId: t.planId, side: t.side, entry: t.entry, stop: t.stopPrice });
      save();
      return { ok: true, status: t.status, planId: t.planId, tradeId: t.id };
    }

    // auto: submit to the Rust engine; the engine still decides per-source mode,
    // global risk limits and kill switch.
    if (!engine || typeof engine.submitSignal !== 'function') {
      return { ok: false, code: 'engine_not_configured', error: 'engine client is not available' };
    }
    const built = buildEngineSignal(basePlan, at);
    let outcome;
    try {
      outcome = await engine.submitSignal(built);
    } catch (e) {
      event(s, 'engine_error', { signalId: record.id, error: String((e && e.message) || e).slice(0, 200) });
      save();
      return { ok: false, code: (e && e.code) || 'engine_error', error: String((e && e.message) || e) };
    }
    const st = String((outcome && outcome.status) || '').toUpperCase();
    const reason = outcome && outcome.reason ? String(outcome.reason) : null;
    let status = 'open';
    if (st === 'REJECTED' || st === 'FAILED') status = 'rejected';
    else if (st === 'SHADOW' || st === 'PAPER') status = 'tracked';
    else if (st === 'RECEIVED' && reason === 'awaiting_approval') status = 'pending_engine_approval';
    else if (st === 'RECEIVED' || st === 'APPROVED' || st === 'SENDING' || st === 'UNKNOWN') status = 'submitted';
    else if (st === 'FILLED' || st === 'PROTECTED' || st === 'TP1_DONE' || st === 'TP2_DONE' || st === 'CLOSED') status = st === 'CLOSED' ? 'closed' : 'open';
    const t = {
      id: ruleId,
      signalId: record.id,
      planId: null,
      tradeId: (outcome && outcome.id) || signalId,
      mode: 'auto',
      source: planSource,
      strategy: s.strategy,
      symbol: basePlan.symbol,
      side: basePlan.side,
      timeframe: basePlan.timeframe,
      status,
      entry: Number(basePlan.entryPrice),
      avgFill: Number(basePlan.entryPrice),
      stopPrice: Number(basePlan.stop),
      initialStop: Number(basePlan.stop),
      tp1: basePlan.targets?.[0]?.price != null ? Number(basePlan.targets[0].price) : null,
      tp2: basePlan.targets?.[1]?.price != null ? Number(basePlan.targets[1].price) : null,
      split: Array.isArray(basePlan.split) ? basePlan.split : [40, 30, 30],
      trailEnabled: !!basePlan.trailEnabled,
      trailMode: basePlan.trail?.mode || 'atr',
      trailAtr: Number(basePlan.trail?.atr != null ? basePlan.trail.atr : (basePlan.context?.atr ?? basePlan.atr)) || null,
      trailAtrMult: Number(basePlan.trail?.atrMult) || 1.5,
      trailPct: basePlan.trail?.pct != null ? Number(basePlan.trail.pct) : null,
      trailSwingStep: basePlan.trail?.swingStep != null ? Number(basePlan.trail.swingStep) : null,
      qty: Number(outcome && outcome.qty != null && Number(outcome.qty) > 0 ? outcome.qty : basePlan.qty),
      remainingQty: Number(outcome && outcome.qty != null && Number(outcome.qty) > 0 ? outcome.qty : basePlan.qty),
      openedAt: status === 'open' || status === 'submitted' ? at : null,
      createdAt: at,
      updatedAt: at,
      realizedPnl: 0,
      pnl: 0,
      exitPrice: null,
      closedAt: null,
      exitReason: null,
      lastPrice: null,
      engineStatus: st || null,
      engineReason: reason,
      reasons: Array.isArray(record.reasons) ? record.reasons.slice(0, 4) : [],
    };
    if (status === 'closed' && outcome && outcome.realized_pnl != null) {
      t.pnl = Number(outcome.realized_pnl) || 0;
      t.realizedPnl = t.pnl;
      t.closedAt = at;
    }
    s.trades.push(t);
    event(s, status === 'rejected' ? 'engine_rejected' : 'auto_entry', {
      tradeId: t.id, signalId: record.id, status, engineStatus: st || null, reason,
    });
    if (status === 'rejected' || status === 'tracked') s.lastEntryAt = at;
    save();
    if (status === 'open' || status === 'submitted' || status === 'closed') checkLimits(s, at);
    if (notify && status === 'open') {
      try { Promise.resolve(notify(`⚡ Auto entry ${t.symbol} ${String(t.side).toUpperCase()} · session ${s.id.slice(-6)}`)).catch(() => {}); } catch (_) {}
    }
    return { ok: true, status, tradeId: t.id, engineStatus: st || null, reason };
  }

  async function ingestSignal(id, record, options = {}) {
    const at = Number.isFinite(options.now) ? options.now : now();
    const s = find(id);
    if (!s) return { ok: false, code: 'not_found', error: 'session not found' };
    sweepTime(s, at);
    if (s.status === 'ended') return { ok: false, code: 'ended', error: `session ended (${s.endReason})`, session: view(s) };
    if (s.status === 'paused') return { ok: false, code: 'paused', error: 'session is paused', session: view(s) };
    if (!record || typeof record !== 'object') return { ok: false, code: 'bad_signal', error: 'signal record is required' };
    if (record.type === 'arbitrage' || record.directional === false) return { ok: false, code: 'arbitrage', error: 'arbitrage is not a directional signal' };
    const symbol = normSymbol(record.symbol);
    if (symbol !== s.symbol) return { ok: false, code: 'symbol_mismatch', error: `session trades ${s.symbol}` };
    if (!strategyMatches(s, record)) return { ok: false, code: 'strategy_mismatch', error: `signal source ${record.source} does not match ${s.strategy}` };
    if (record.timeframe && s.timeframe && String(record.timeframe).toLowerCase() !== String(s.timeframe).toLowerCase()) {
      return { ok: false, code: 'timeframe_mismatch', error: `session timeframe is ${s.timeframe}` };
    }
    const side = String(record.side || '').toLowerCase();
    if (side !== 'long' && side !== 'short') return { ok: false, code: 'bad_side', error: 'side must be long or short' };
    const signalId = String(record.id || '').trim();
    if (!signalId) return { ok: false, code: 'bad_signal', error: 'signal id is required' };
    if (s.seenSignals[signalId] != null || s.trades.some(t => t.signalId === signalId && !['rejected', 'cancelled'].includes(t.status))) {
      return { ok: false, code: 'duplicate_signal', error: 'signal already processed by this session' };
    }
    if (sweepTime(s, at)) { save(); return { ok: false, code: 'ended', error: `session ended (${s.endReason})`, session: view(s) }; }

    // Global engine halt always wins over a session.
    const halt = await checkGlobalHalt();
    if (halt) {
      finish(s, halt, at); save();
      return { ok: false, code: halt, error: 'engine is halted — session stopped', session: view(s) };
    }
    if (checkLimits(s, at)) { save(); return { ok: false, code: 'ended', error: `session ended (${s.endReason})`, session: view(s) }; }
    if (slotsUsed(s) >= Number(s.maxTrades)) {
      event(s, 'skipped', { signalId, reason: 'max_trades_reserved' });
      save();
      return { ok: false, code: 'max_trades', error: 'maximum trades for this session is reserved or reached', session: view(s) };
    }
    if (s.lastEntryAt != null && at - s.lastEntryAt < (Number(s.cooldownMs) || 0)) {
      event(s, 'skipped', { signalId, reason: 'cooldown' });
      save();
      return { ok: false, code: 'cooldown', error: 'session cooldown is active', session: view(s) };
    }
    // One open/pending trade per symbol within the session.
    if (s.trades.some(t => t.symbol === s.symbol && BLOCKING.has(t.status) && t.status !== 'closed')) {
      event(s, 'skipped', { signalId, reason: 'symbol_busy' });
      save();
      return { ok: false, code: 'symbol_busy', error: 'a trade for this symbol is already open or pending in this session', session: view(s) };
    }

    // Optional high-impact event guard: block new entries around the event.
    if (tradeGuard) {
      try {
        const g = await tradeGuard(at, { symbol: s.symbol, side, source: record.source, mode: s.mode });
        if (g && g.blocked) {
          rememberSeen(s, signalId);
          event(s, 'skipped', { signalId, reason: 'high_impact_event', detail: g.event ? `${g.event.title} @ ${new Date(g.event.startsAt).toISOString()}` : 'trade guard' });
          save();
          return { ok: false, code: 'high_impact_event', error: g.reason || 'blocked around high-impact event', guard: g, session: view(s) };
        }
      } catch (_) { /* a guard failure must not silently block trading */ }
    }

    let candles = Array.isArray(options.candles) ? options.candles : null;
    if (!candles) {
      if (!getCandles) return { ok: false, code: 'no_candles', error: 'candles are required' };
      try {
        const fetched = await getCandles(s.symbol, s.timeframe);
        candles = Array.isArray(fetched) ? fetched : (fetched && Array.isArray(fetched.candles) ? fetched.candles : null);
      } catch (e) {
        event(s, 'error', { signalId, error: `candles: ${e && e.message ? e.message : e}` });
        save();
        return { ok: false, code: 'candles_unavailable', error: `could not load candles: ${e && e.message ? e.message : e}` };
      }
    }
    if (!candles) return { ok: false, code: 'no_candles', error: 'candles are unavailable' };

    // Use the live price at signal time for the market entry.
    let sig = { ...record, symbol, side, timeframe: s.timeframe, source: record.source };
    if (options.price != null && Number(options.price) > 0) sig.price = String(options.price);
    if (sig.price == null || !Number.isFinite(Number(sig.price))) {
      const p = priceFromPrices(options.prices, s.symbol);
      if (p != null) sig.price = String(p);
    }
    const proposed = planner.propose(sig, candles, planSettings(s));
    if (!proposed.ok) {
      event(s, 'skipped', { signalId, reason: proposed.code, error: proposed.error });
      rememberSeen(s, signalId);
      save();
      return { ok: false, code: proposed.code, error: proposed.error, session: view(s) };
    }
    rememberSeen(s, signalId);
    let out;
    try {
      out = await createEntry(s, sig, proposed.plan, candles, at);
    } catch (e) {
      event(s, 'error', { signalId, error: String((e && e.message) || e) });
      save();
      return { ok: false, code: 'entry_error', error: String((e && e.message) || e) };
    }
    if (!out.ok && (out.code === 'engine_error' || out.code === 'plans_unavailable' || out.code === 'plan_failed')) {
      // Failed submission should not consume the one-symbol slot or cooldown.
      s.lastEntryAt = null;
    }
    save();
    return { ...out, session: view(s) };
  }

  function syncPlanTrade(s, t, plan, at) {
    if (!plan) return false;
    const prev = `${t.status}|${t.entry}|${t.avgFill}|${t.stopPrice}`;
    if (t.status === 'pending_plan') {
      if (plan.status === 'pending' || plan.status === 'approving') {
        // keep
      } else if (plan.status === 'filled' || plan.status === 'sent') {
        t.status = plan.status === 'filled' ? 'open' : 'submitted';
        t.tradeId = plan.id;
        t.avgFill = Number(plan.entryPrice);
        t.entry = Number(plan.entryPrice);
        t.stopPrice = Number(plan.stop);
        t.tp1 = plan.targets?.[0]?.price != null ? Number(plan.targets[0].price) : t.tp1;
        t.tp2 = plan.targets?.[1]?.price != null ? Number(plan.targets[1].price) : t.tp2;
        t.split = Array.isArray(plan.split) ? plan.split : t.split;
        t.trailEnabled = !!plan.trailEnabled;
        t.qty = Number(plan.qty) || t.qty;
        t.remainingQty = t.qty;
        t.openedAt = plan.completedAt || at;
        t.updatedAt = at;
        event(s, 'plan_approved', { tradeId: t.id, planId: t.planId, status: t.status });
      } else if (plan.status === 'rejected' || plan.status === 'expired' || plan.status === 'failed') {
        t.status = 'cancelled';
        t.cancelReason = plan.status;
        t.updatedAt = at;
        event(s, 'plan_closed', { tradeId: t.id, planId: t.planId, status: plan.status });
      }
    }
    return prev !== `${t.status}|${t.entry}|${t.avgFill}|${t.stopPrice}`;
  }

  function syncEngineTrade(s, t, et, at) {
    if (!et) return false;
    const prev = `${t.status}|${t.engineStatus}|${t.realizedPnl}|${t.pnl}`;
    const st = String(et.status || '').toUpperCase();
    t.engineStatus = st || t.engineStatus;
    t.engineReason = et.reason != null ? String(et.reason) : t.engineReason;
    if (et.avg_fill_price != null) t.avgFill = Number(et.avg_fill_price);
    if (et.filled_qty != null) t.qty = Number(et.filled_qty);
    if (et.realized_pnl != null) t.realizedPnl = Number(et.realized_pnl) || 0;
    if (et.exit_price != null) t.exitPrice = Number(et.exit_price);
    if (et.stop != null) t.stopPrice = Number(et.stop);
    // remaining qty estimate from tier fills
    let rem = Number(t.qty) || 0;
    if (et.exit) {
      if (et.exit.tp1_filled_at && et.exit.tp1_qty != null) rem -= Number(et.exit.tp1_qty) || 0;
      if (et.exit.tp2_filled_at && et.exit.tp2_qty != null) rem -= Number(et.exit.tp2_qty) || 0;
    }
    t.remainingQty = Math.max(0, rem);
    if (st === 'PROTECTED' || st === 'FILLED' || st === 'TP1_DONE' || st === 'TP2_DONE') {
      if (t.status === 'pending_engine_approval' || t.status === 'submitted') {
        t.status = 'open';
        t.openedAt = t.openedAt || at;
        event(s, 'engine_open', { tradeId: t.id, engineStatus: st });
      }
    } else if (st === 'CLOSED') {
      if (t.status !== 'closed') {
        t.status = 'closed';
        t.closedAt = et.closed_at || at;
        t.exitReason = et.reason || 'closed';
        t.pnl = Number(t.realizedPnl) || 0;
        event(s, 'engine_closed', { tradeId: t.id, pnl: t.pnl, reason: t.exitReason });
      }
    } else if (st === 'REJECTED' || st === 'FAILED') {
      if (t.status !== 'rejected') {
        t.status = 'rejected';
        event(s, 'engine_rejected', { tradeId: t.id, reason: t.engineReason });
      }
    } else if (st === 'SHADOW' || st === 'PAPER') {
      t.status = 'tracked';
    } else if (st === 'RECEIVED' && et.reason === 'awaiting_approval') {
      t.status = 'pending_engine_approval';
    } else if (st === 'RECEIVED' || st === 'APPROVED' || st === 'SENDING' || st === 'UNKNOWN') {
      t.status = t.status === 'closed' ? 'closed' : 'submitted';
    }
    t.updatedAt = at;
    return prev !== `${t.status}|${t.engineStatus}|${t.realizedPnl}|${t.pnl}`;
  }

  async function tickSession(id, options = {}) {
    const at = Number.isFinite(options.now) ? options.now : now();
    const s = find(id);
    if (!s) return null;
    let changed = false;
    if (sweepTime(s, at)) changed = true;

    // Global kill/halt stops running sessions, even paper ones.
    if (s.status === 'running') {
      const halt = await checkGlobalHalt();
      if (halt) { if (finish(s, halt, at)) changed = true; }
    }

    // Sync approval plans.
    if (plans && typeof plans.get === 'function') {
      for (const t of s.trades) {
        if (t.status === 'pending_plan' && t.planId) {
          const plan = plans.get(t.planId);
          if (syncPlanTrade(s, t, plan, at)) changed = true;
        }
      }
    }

    // Sync engine trades in one status call (auto and approved approve_each trades).
    const engineTrades = s.trades.filter(t => t.tradeId && (t.mode === 'auto' || t.mode === 'approve_each'));
    if (engine && engineTrades.length && typeof engine.status === 'function') {
      try {
        const st = await engine.status();
        if (st && (st.halted === true || st.kill_file === true) && s.status === 'running') {
          if (finish(s, 'engine_halted', at)) changed = true;
        }
        const byId = new Map(((st && st.trades) || []).map(x => [String(x.id), x]));
        for (const t of engineTrades) {
          const et = byId.get(String(t.tradeId));
          if (syncEngineTrade(s, t, et, at)) changed = true;
        }
      } catch (_) { /* engine offline; retry on later tick */ }
    }

    // Update paper trades with live prices (keeps managing open trades even after the session ends).
    for (const t of s.trades) {
      if (t.status !== 'open' || t.mode !== 'paper') continue;
      let price = priceFromPrices(options.prices, t.symbol);
      if (price === undefined && priceProvider) {
        try { const p = Number(await priceProvider(t.symbol)); if (Number.isFinite(p) && p > 0) price = p; } catch (_) {}
      }
      if (price === undefined) continue;
      t.lastPrice = price;
      if (tickPaperTrade(t, price, at)) changed = true;
      if (t.status === 'closed') event(s, 'paper_closed', { tradeId: t.id, exitPrice: t.exitPrice, pnl: t.pnl, reason: t.exitReason });
      t.updatedAt = at;
    }

    // Update live trade marks for loss/drawdown checks where possible.
    if (priceProvider) {
      for (const t of s.trades) {
        if (t.status !== 'open' && t.status !== 'submitted') continue;
        if (t.mode === 'paper') continue;
        if (!Number.isFinite(t.lastPrice)) {
          try { const p = Number(await priceProvider(t.symbol)); if (Number.isFinite(p) && p > 0) t.lastPrice = p; } catch (_) {}
        }
      }
    }

    if (s.status !== 'ended') {
      if (checkLimits(s, at)) changed = true;
      else if (s.mode === 'paper' && s.status === 'running') {
        // keep stats updated (no persisted field needed)
      }
    }
    if (changed) { s.updatedAt = at; save(); }
    return view(s);
  }

  async function tickAll(options = {}) {
    const ids = state.sessions
      .filter(s => s.status !== 'ended' || s.trades.some(t => t.mode === 'paper' && t.status === 'open'))
      .map(s => s.id);
    const results = [];
    for (const id of ids) results.push(await tickSession(id, options));
    return results.filter(Boolean);
  }

  async function stop(id, options = {}) {
    const at = now();
    const s = find(id);
    if (!s) return { ok: false, code: 'not_found', error: 'session not found' };
    sweepTime(s, at);
    const closeAll = options.closeAll === true || (options.closeAll == null && !!s.closeAllOnEnd);
    let changed = false;
    if (s.status !== 'ended') {
      // Stop manual/limit actions cancel pending plans inside finish().
      changed = finish(s, options.reason || (closeAll ? 'stopped_close_all' : 'stopped'), at);
    }
    if (closeAll && s.status === 'ended') {
      // Pending approval plans are always cancelled on stop.
      for (const t of s.trades) {
        if (t.status === 'pending_plan' && t.planId && plans && typeof plans.reject === 'function') {
          t.status = 'cancelled'; t.cancelReason = 'close_all';
          try { Promise.resolve(plans.reject(t.planId, { source: 'session' })).catch(() => {}); } catch (_) {}
          changed = true;
        }
        if (t.mode === 'paper' && t.status === 'open') {
          let price = Number.isFinite(t.lastPrice) ? t.lastPrice : Number(t.entry);
          if (priceProvider) {
            try { const p = Number(await priceProvider(t.symbol)); if (Number.isFinite(p) && p > 0) price = p; } catch (_) {}
          }
          if (closePaperTrade(t, price, 'close_all', at)) {
            event(s, 'paper_closed', { tradeId: t.id, exitPrice: price, pnl: t.pnl, reason: 'close_all' });
            changed = true;
          }
        }
        if (t.mode !== 'paper' && (t.status === 'open' || t.status === 'submitted') && t.tradeId) {
          t.closeAllRequested = true;
          event(s, 'close_all_pending', { tradeId: t.id, note: 'live positions keep their exchange stop/target; close them via the engine/exchange' });
          changed = true;
        }
      }
    }
    s.updatedAt = at;
    if (changed) save();
    return { ok: true, session: view(s) };
  }

  async function tickPaperOpen() { return tickAll(); }

  /** Feed a hub record to every running session that matches it. */
  async function onRecord(record, options = {}) {
    if (!record || typeof record !== 'object') return [];
    if (record.missed === true) return [];
    const symbol = normSymbol(record.symbol);
    const targets = state.sessions.filter(s => s.status === 'running' && s.symbol === symbol && strategyMatches(s, record));
    const results = [];
    for (const s of targets) {
      let out;
      try { out = await ingestSignal(s.id, record, options); }
      catch (e) { out = { ok: false, code: 'error', error: String((e && e.message) || e) }; }
      results.push(out);
    }
    return results;
  }

  async function eligibilityFor(strategy) {
    return checkAutoEligibility(strategy);
  }

  let tickBusy = false;
  function startScheduler(intervalMs = 5000) {
    if (timer) return;
    timer = setInterval(async () => {
      if (tickBusy) return;
      tickBusy = true;
      try { await tickAll(); } catch (e) { log('warn', 'session tick failed', { err: e && e.message }); }
      finally { tickBusy = false; }
    }, Math.max(1000, intervalMs));
    if (timer.unref) timer.unref();
  }
  function stopScheduler() { if (timer) { clearInterval(timer); timer = null; } }

  load();
  return {
    file, dataDir,
    create, get, list, pause, resume, stop,
    ingestSignal, onRecord, eligibilityFor, tickSession, tickAll, startScheduler, stopScheduler,
    _validateConfig: validateConfig,
    _state: state,
  };
}

module.exports = { createSessionStore, strategyMatches, DEFAULTS };
