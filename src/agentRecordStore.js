'use strict';
/**
 * agentRecordStore.js — shared server-side trade/signal record for the four
 * Telegram agents.
 *
 * One record per signal, keyed by the original hub signal id. Each stage has
 * exactly one owning agent (edge-owned transitions), so Agent 1 cannot create
 * or approve cards, Agent 2 cannot review, and Agent 3 cannot alter trades.
 *
 * Signal flow:
 *   agent1: NEW | SKIPPED
 *   agent2: NEW -> CARD -> APPROVED|REJECTED|EXPIRED -> SENT -> PROTECTED -> TP1 -> TP2 -> CLOSED
 *   agent3: CLOSED -> REVIEWED
 *
 * Arbitrage records are a separate kind (`kind: 'arb'`, type `arbitrage`),
 * always `directional: false` and never carry a directional side. They can
 * never enter the trade state machine or be sent to the execution engine.
 *
 * Repeated creates/advances with the same id and target state are idempotent.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SIGNAL_STATES = [
  'NEW', 'SKIPPED', 'BLOCKED', 'CARD', 'APPROVED', 'REJECTED', 'EXPIRED',
  'FAILED', 'SENT', 'PROTECTED', 'TP1', 'TP2', 'CLOSED', 'SHADOW', 'PAPER', 'REVIEWED',
];
const ARB_STATES = ['SHADOW', 'EXPIRED'];

// Each edge names the actor allowed to take that step (the owner of the step).
const SIGNAL_TRANSITIONS = {
  NEW: { SKIPPED: ['agent1', 'agent2'], BLOCKED: ['agent2'], CARD: ['agent2'], FAILED: ['agent2'], EXPIRED: ['agent1', 'agent2'] },
  BLOCKED: { CARD: ['agent2'], SKIPPED: ['agent2', 'agent1'], EXPIRED: ['agent2', 'agent1'], FAILED: ['agent2'] },
  CARD: { APPROVED: ['agent2'], REJECTED: ['agent2'], EXPIRED: ['agent2'], FAILED: ['agent2'] },
  APPROVED: { SENT: ['agent2'], FAILED: ['agent2'], SHADOW: ['agent2'], PAPER: ['agent2'] },
  SENT: { PROTECTED: ['agent2'], TP1: ['agent2'], TP2: ['agent2'], CLOSED: ['agent2'], FAILED: ['agent2'] },
  PROTECTED: { TP1: ['agent2'], TP2: ['agent2'], CLOSED: ['agent2'] },
  TP1: { TP2: ['agent2'], CLOSED: ['agent2'] },
  TP2: { CLOSED: ['agent2'] },
  CLOSED: { REVIEWED: ['agent3'] },
  SKIPPED: {}, REJECTED: {}, EXPIRED: {}, FAILED: {}, SHADOW: {}, PAPER: {}, REVIEWED: {},
};
const ARB_TRANSITIONS = {
  SHADOW: { EXPIRED: ['agent4'] },
  EXPIRED: {},
};
const CREATE_STATES = {
  signal: { agent1: ['NEW', 'SKIPPED'], agent2: ['CARD', 'FAILED'] },
  arb: { agent4: ['SHADOW'] },
};
const ANNOTATE_FIELDS = {
  agent1: ['signalPost'],
  agent2: ['card', 'engine'],
  agent3: ['opinion', 'reviewPost'],
  agent4: ['shadow', 'arbPost'],
};
const TERMINAL_SIGNAL_STATES = new Set(['SKIPPED', 'REJECTED', 'EXPIRED', 'FAILED', 'SHADOW', 'PAPER', 'REVIEWED']);
const MAX_RECORDS = 5000;
const MAX_PROPOSALS = 1000;
const MAX_HISTORY = 200;

function clampStr(v, max) {
  return String(v == null ? '' : v).slice(0, max);
}
function cleanSymbol(v) {
  return clampStr(v, 32).trim().toUpperCase().replace(/[^A-Z0-9_.\-/]/g, '');
}
function cleanKeyPart(v, max = 80) {
  return clampStr(v, max).trim();
}
function nowMs(v) {
  return Number.isFinite(Number(v)) ? Number(v) : Date.now();
}
function clone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}
function sameJson(a, b) {
  try { return JSON.stringify(a) === JSON.stringify(b); } catch (_) { return false; }
}
function gradeKey(source, setup) {
  return `${cleanKeyPart(source, 120)}||${cleanKeyPart(setup || source || 'signal', 80)}`;
}

function defaultSettings(opts = {}) {
  const initial = opts.settings && typeof opts.settings === 'object' ? opts.settings : {};
  return {
    autoApprove: initial.autoApprove === true,
    mutes: normalizeSymbolList(initial.mutes),
    arbMutes: normalizeSymbolList(initial.arbMutes),
  };
}
function normalizeSymbolList(v) {
  const arr = Array.isArray(v) ? v : [];
  return [...new Set(arr.map(cleanSymbol).filter(Boolean))].slice(0, 300).sort();
}

function normalizeSignalRecord(input, actor, state) {
  if (!input || typeof input !== 'object') return { error: 'record object is required' };
  const id = clampStr(input.id, 200).trim();
  if (!id) return { error: 'id is required' };
  const symbol = cleanSymbol(input.symbol);
  if (!symbol) return { error: 'symbol is required' };
  const sideRaw = String(input.side || '').trim().toLowerCase();
  const side = sideRaw || null;
  if (!(side === 'long' || side === 'short') && !(state === 'SKIPPED' && !side)) {
    return { error: 'side must be long or short' };
  }
  const source = cleanKeyPart(input.source || 'unknown', 120) || 'unknown';
  const type = input.type === 'arbitrage' ? 'arbitrage' : 'signal';
  if (type === 'arbitrage') return { error: 'arbitrage records use kind=arb' };
  const createdAt = nowMs(input.createdAt);
  const expiresAt = Number.isFinite(Number(input.expiresAt)) && Number(input.expiresAt) > 0
    ? Number(input.expiresAt) : createdAt + 3_600_000;
  const out = {
    id,
    kind: 'signal',
    type: 'signal',
    directional: true,
    state,
    symbol,
    side,
    source,
    sourceLabel: clampStr(input.sourceLabel || '', 100),
    setup: cleanKeyPart(input.setup || source, 80),
    timeframe: clampStr(input.timeframe || '', 16),
    price: input.price != null && Number.isFinite(Number(input.price)) ? String(input.price) : null,
    entry: input.entry != null && Number.isFinite(Number(input.entry)) ? String(input.entry) : null,
    stop: input.stop != null && Number.isFinite(Number(input.stop)) ? String(input.stop) : null,
    targets: Array.isArray(input.targets) ? input.targets.map(t => Number(t)).filter(t => Number.isFinite(t) && t > 0).slice(0, 8).map(String) : [],
    reasons: Array.isArray(input.reasons) ? input.reasons.map(r => clampStr(r, 300)).filter(Boolean).slice(0, 12) : [],
    planReasons: Array.isArray(input.planReasons) ? input.planReasons.map(r => clampStr(r, 300)).filter(Boolean).slice(0, 16) : null,
    createdAt,
    expiresAt,
    receivedAt: Date.now(),
    updatedAt: Date.now(),
    reason: input.reason ? clampStr(input.reason, 500) : null,
    code: input.code ? clampStr(input.code, 80) : null,
    grade: ['A', 'B', 'C'].includes(String(input.grade || '').toUpperCase()) ? String(input.grade).toUpperCase() : 'C',
    volumeJump: Number.isFinite(Number(input.volumeJump)) ? Number(input.volumeJump) : null,
    volumeLastUsd: Number.isFinite(Number(input.volumeLastUsd)) ? Number(input.volumeLastUsd) : null,
    evaluation: input.evaluation && typeof input.evaluation === 'object' ? clone(input.evaluation) : null,
    plans: {
      entryType: input.entryType === 'limit' ? 'limit' : (input.entryType === 'market' ? 'market' : null),
      exitPlan: input.exitPlan === 'single' || input.exitPlan === 'tiered' ? input.exitPlan : null,
      takeProfit: input.takeProfit != null && Number.isFinite(Number(input.takeProfit)) ? String(input.takeProfit) : null,
      trailEnabled: typeof input.trailEnabled === 'boolean' ? input.trailEnabled : null,
      split: Array.isArray(input.split) ? input.split.map(Number).filter(x => Number.isFinite(x)) : null,
      trailMode: ['atr', 'pct', 'swing'].includes(input.trailMode) ? input.trailMode : null,
      atr: Number.isFinite(Number(input.atr)) ? Number(input.atr) : null,
      feeRate: Number.isFinite(Number(input.feeRate)) ? Number(input.feeRate) : null,
      slippageRate: Number.isFinite(Number(input.slippageRate)) ? Number(input.slippageRate) : null,
    },
    planId: input.planId ? clampStr(input.planId, 80) : null,
    engineSignalId: input.engineSignalId ? clampStr(input.engineSignalId, 80) : null,
    requestedPlanAt: null,
    history: [{ at: Date.now(), actor, from: null, to: state, reason: input.reason ? clampStr(input.reason, 500) : null }],
  };
  if (input.missed === true) out.missed = true;
  if (input.candleTime != null && Number.isFinite(Number(input.candleTime))) out.candleTime = Number(input.candleTime);
  if (!out.planReasons) out.planReasons = out.reasons.slice();
  return { record: out };
}

function normalizeArbRecord(input, actor, state) {
  if (!input || typeof input !== 'object') return { error: 'record object is required' };
  const id = clampStr(input.id, 200).trim();
  if (!id) return { error: 'id is required' };
  const symbol = cleanSymbol(input.symbol);
  if (!symbol) return { error: 'symbol is required' };
  const buy = input.buy && typeof input.buy === 'object' ? {
    venue: cleanKeyPart(input.buy.venue || '', 40),
    price: Number(input.buy.price),
  } : null;
  const sell = input.sell && typeof input.sell === 'object' ? {
    venue: cleanKeyPart(input.sell.venue || '', 40),
    price: Number(input.sell.price),
  } : null;
  if (!buy || !sell || !(buy.price > 0) || !(sell.price > 0)) return { error: 'buy and sell prices are required' };
  const observedAt = nowMs(input.observedAt != null ? input.observedAt : input.createdAt);
  const expiresAt = Number.isFinite(Number(input.expiresAt)) && Number(input.expiresAt) > 0
    ? Number(input.expiresAt) : observedAt + 300_000;
  const out = {
    id,
    kind: 'arb',
    type: 'arbitrage',
    directional: false,
    side: null,
    state,
    symbol,
    source: cleanKeyPart(input.source || 'arbitrage', 120),
    buy,
    sell,
    grossPct: Number.isFinite(Number(input.grossPct)) ? Number(input.grossPct) : null,
    netPct: Number.isFinite(Number(input.netPct)) ? Number(input.netPct) : null,
    costPct: Number.isFinite(Number(input.costPct)) ? Number(input.costPct) : null,
    observedAt,
    createdAt: observedAt,
    expiresAt,
    updatedAt: Date.now(),
    reason: input.reason ? clampStr(input.reason, 500) : null,
    shadow: input.shadow && typeof input.shadow === 'object' ? clone(input.shadow) : null,
    history: [{ at: Date.now(), actor, from: null, to: state, reason: input.reason ? clampStr(input.reason, 500) : null }],
  };
  return { record: out };
}

function createAgentRecordStore(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || path.join(__dirname, '..', 'data', 'agents'));
  const file = path.join(dataDir, 'agent-state.json');
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const maxRecords = Number.isFinite(opts.maxRecords) && opts.maxRecords > 0 ? opts.maxRecords : MAX_RECORDS;

  let state = { version: 1, records: [], grades: {}, proposals: [], settings: defaultSettings(opts), meta: {} };

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      if (Array.isArray(raw.records)) state.records = raw.records.filter(r => r && typeof r === 'object' && typeof r.id === 'string');
      if (raw.grades && typeof raw.grades === 'object') state.grades = raw.grades;
      if (Array.isArray(raw.proposals)) state.proposals = raw.proposals.filter(p => p && typeof p === 'object' && typeof p.id === 'string');
      if (raw.meta && typeof raw.meta === 'object') state.meta = raw.meta;
      const defaults = defaultSettings(opts);
      const rs = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
      state.settings = {
        autoApprove: typeof rs.autoApprove === 'boolean' ? rs.autoApprove : defaults.autoApprove,
        mutes: rs.mutes !== undefined ? normalizeSymbolList(rs.mutes) : defaults.mutes,
        arbMutes: rs.arbMutes !== undefined ? normalizeSymbolList(rs.arbMutes) : defaults.arbMutes,
      };
    } catch (_) { /* fresh store */ }
  }

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      log('error', 'agent record store save failed', { err: e.message });
    }
  }

  function findIndex(id) {
    return state.records.findIndex(r => r.id === String(id));
  }
  function get(id) {
    const i = findIndex(id);
    return i < 0 ? null : clone(state.records[i]);
  }
  function trimRecords() {
    if (state.records.length <= maxRecords) return;
    // Keep active/non-terminal records plus the newest history.
    const keepActive = state.records.filter(r => r.kind === 'arb' ? r.state === 'SHADOW' : !TERMINAL_SIGNAL_STATES.has(r.state));
    const others = state.records.filter(r => !keepActive.includes(r))
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    const room = Math.max(0, maxRecords - keepActive.length);
    const kept = new Set([...keepActive, ...others.slice(0, room)]);
    state.records = state.records.filter(r => kept.has(r));
  }
  function pushHistory(rec, entry) {
    rec.history = Array.isArray(rec.history) ? rec.history : [];
    rec.history.push(entry);
    if (rec.history.length > MAX_HISTORY) rec.history = rec.history.slice(-MAX_HISTORY);
  }

  function create(actor, input) {
    if (!actor || typeof actor !== 'string') return { ok: false, code: 'actor_required', error: 'actor is required' };
    if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_record', error: 'record object is required' };
    const id = clampStr(input.id, 200).trim();
    if (!id) return { ok: false, code: 'invalid_record', error: 'id is required' };
    const existingIndex = findIndex(id);
    if (existingIndex >= 0) {
      return { ok: true, created: false, duplicate: true, record: clone(state.records[existingIndex]) };
    }
    const kind = input.kind === 'arb' || input.type === 'arbitrage' ? 'arb' : 'signal';
    const wantedState = String(input.state || (kind === 'arb' ? 'SHADOW' : 'NEW')).trim().toUpperCase();
    const allowedStates = (CREATE_STATES[kind] || {})[actor] || [];
    if (!allowedStates.includes(wantedState)) {
      return { ok: false, code: 'forbidden_actor', error: `${actor} cannot create ${kind} records in state ${wantedState}` };
    }
    const norm = kind === 'arb'
      ? normalizeArbRecord(input, actor, wantedState)
      : normalizeSignalRecord(input, actor, wantedState);
    if (norm.error) return { ok: false, code: 'invalid_record', error: norm.error };
    const rec = norm.record;
    if (kind === 'signal' && wantedState === 'SKIPPED' && !rec.reason) {
      return { ok: false, code: 'reason_required', error: 'SKIPPED records need a reason' };
    }
    const t = now();
    rec.createdAt = Number.isFinite(Number(rec.createdAt)) ? rec.createdAt : t;
    rec.receivedAt = t;
    rec.updatedAt = t;
    rec.history = rec.history.map(h => ({ ...h, at: t }));
    state.records.unshift(rec);
    trimRecords();
    save();
    return { ok: true, created: true, duplicate: false, record: clone(rec) };
  }

  function canReach(kind, from, to) {
    const graph = kind === 'arb' ? ARB_TRANSITIONS : SIGNAL_TRANSITIONS;
    if (from === to) return true;
    const seen = new Set();
    const stack = [from];
    while (stack.length) {
      const cur = stack.pop();
      for (const next of Object.keys(graph[cur] || {})) {
        if (next === to) return true;
        if (!seen.has(next)) { seen.add(next); stack.push(next); }
      }
    }
    return false;
  }

  function advance(actor, id, toRaw, options = {}) {
    if (!actor || typeof actor !== 'string') return { ok: false, code: 'actor_required', error: 'actor is required' };
    const i = findIndex(id);
    if (i < 0) return { ok: false, code: 'not_found', error: 'record not found' };
    const rec = state.records[i];
    const to = String(toRaw || '').trim().toUpperCase();
    const graph = rec.kind === 'arb' ? ARB_TRANSITIONS : SIGNAL_TRANSITIONS;
    const states = rec.kind === 'arb' ? ARB_STATES : SIGNAL_STATES;
    if (!states.includes(to)) return { ok: false, code: 'invalid_state', error: `unknown state ${to}` };
    if (rec.state === to) {
      return { ok: true, duplicate: true, unchanged: true, record: clone(rec) };
    }
    // Stale status updates from the engine (already past this state) are no-ops.
    if (canReach(rec.kind, to, rec.state)) {
      return { ok: true, duplicate: true, stale: true, unchanged: true, record: clone(rec) };
    }
    const owners = (graph[rec.state] || {})[to] || [];
    if (!owners.length) {
      return { ok: false, code: 'invalid_transition', error: `${rec.state} -> ${to} is not allowed` };
    }
    if (!owners.includes(actor)) {
      return { ok: false, code: 'forbidden_actor', error: `${actor} may not advance ${rec.state} -> ${to}` };
    }
    const reason = options.reason != null ? clampStr(options.reason, 500) : null;
    if (['SKIPPED', 'REJECTED', 'EXPIRED', 'FAILED', 'BLOCKED'].includes(to) && !reason) {
      return { ok: false, code: 'reason_required', error: `${to} needs a reason` };
    }
    if (rec.kind === 'arb') {
      // Arbitrage can only be shadow-tracked; never directional.
      const from = rec.state;
      rec.state = to;
      rec.updatedAt = now();
      if (reason) rec.reason = reason;
      pushHistory(rec, { at: rec.updatedAt, actor, from, to, reason });
      save();
      return { ok: true, duplicate: false, record: clone(rec) };
    }
    const from = rec.state;
    const t = now();
    rec.state = to;
    rec.updatedAt = t;
    if (reason) rec.reason = reason;
    const patch = options.patch && typeof options.patch === 'object' && !Array.isArray(options.patch) ? options.patch : {};
    applySignalPatch(rec, patch, actor);
    pushHistory(rec, {
      at: t, actor, from, to, reason,
      ...(options.detail && typeof options.detail === 'object' ? { detail: clone(options.detail) } : {}),
    });
    save();
    return { ok: true, duplicate: false, record: clone(rec) };
  }

  function applySignalPatch(rec, patch, actor) {
    if (patch.planId != null) {
      rec.planId = clampStr(patch.planId, 80);
      rec.engineSignalId = rec.planId;
    }
    if (patch.reason !== undefined && patch.reason != null) rec.reason = clampStr(patch.reason, 500);
    if (patch.code !== undefined && patch.code != null) rec.code = clampStr(patch.code, 80);
    if (patch.engine && typeof patch.engine === 'object') rec.engine = clone(patch.engine);
    if (patch.review && typeof patch.review === 'object') rec.review = clone(patch.review);
    if (patch.outcome && typeof patch.outcome === 'object') rec.outcome = clone(patch.outcome);
    if (patch.sourceGrade && typeof patch.sourceGrade === 'object') rec.sourceGrade = clone(patch.sourceGrade);
    if (patch.opinion && typeof patch.opinion === 'object') rec.opinion = clone(patch.opinion);
    if (patch.reviewPost && typeof patch.reviewPost === 'object') rec.reviewPost = clone(patch.reviewPost);
    if (patch.card && typeof patch.card === 'object' && actor === 'agent2') rec.card = clone(patch.card);
    if (patch.grade && ['A', 'B', 'C'].includes(String(patch.grade).toUpperCase())) rec.grade = String(patch.grade).toUpperCase();
    if (patch.volumeJump != null && Number.isFinite(Number(patch.volumeJump))) rec.volumeJump = Number(patch.volumeJump);
    if (patch.meta && typeof patch.meta === 'object') {
      rec.meta = { ...(rec.meta || {}), ...clone(patch.meta) };
    }
  }

  function requestPlan(actor, id) {
    if (actor !== 'agent1' && actor !== 'agent2') return { ok: false, code: 'forbidden_actor', error: `${actor} cannot request a plan` };
    const i = findIndex(id);
    if (i < 0) return { ok: false, code: 'not_found', error: 'record not found' };
    const rec = state.records[i];
    if (rec.kind !== 'signal') return { ok: false, code: 'wrong_kind', error: 'not a signal record' };
    if (rec.state === 'SKIPPED' || TERMINAL_SIGNAL_STATES.has(rec.state)) {
      return { ok: false, code: 'not_available', state: rec.state, error: `record is ${rec.state}${rec.reason ? ': ' + rec.reason : ''}` };
    }
    if (rec.state !== 'NEW' && rec.state !== 'BLOCKED') {
      return { ok: true, duplicate: true, record: clone(rec) };
    }
    if (rec.requestedPlanAt) return { ok: true, duplicate: true, record: clone(rec) };
    rec.requestedPlanAt = now();
    rec.updatedAt = rec.requestedPlanAt;
    pushHistory(rec, { at: rec.updatedAt, actor, action: 'request_plan' });
    save();
    return { ok: true, duplicate: false, record: clone(rec) };
  }

  function annotate(actor, id, patch) {
    const i = findIndex(id);
    if (i < 0) return { ok: false, code: 'not_found', error: 'record not found' };
    const rec = state.records[i];
    const allowed = ANNOTATE_FIELDS[actor] || [];
    if (!allowed.length) return { ok: false, code: 'forbidden_actor', error: `${actor} cannot annotate records` };
    if (rec.kind === 'arb' && actor !== 'agent4') return { ok: false, code: 'forbidden_actor', error: 'only agent4 annotates arbitrage records' };
    if (rec.kind === 'signal' && actor === 'agent4') return { ok: false, code: 'forbidden_actor', error: 'agent4 cannot annotate signal records' };
    const p = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const filtered = {};
    for (const k of allowed) if (p[k] !== undefined) filtered[k] = p[k];
    if (!Object.keys(filtered).length) return { ok: false, code: 'nothing_to_update', error: 'no allowed fields in patch' };
    let changed = false;
    for (const [k, v] of Object.entries(filtered)) {
      if (k === 'opinion') {
        const next = v && typeof v === 'object' ? clone(v) : null;
        if (!sameJson(rec.opinion || null, next)) { rec.opinion = next; changed = true; }
      } else if (k === 'shadow') {
        const next = v && typeof v === 'object' ? clone(v) : null;
        if (!sameJson(rec.shadow || null, next)) { rec.shadow = next; changed = true; }
      } else if (k === 'card') {
        const next = v && typeof v === 'object' ? clone(v) : null;
        if (!sameJson(rec.card || null, next)) { rec.card = next; changed = true; }
      } else if (k === 'engine') {
        const next = v && typeof v === 'object' ? clone(v) : null;
        if (!sameJson(rec.engine || null, next)) { rec.engine = next; changed = true; }
      } else {
        const next = v != null && typeof v === 'object' ? clone(v) : v;
        if (!sameJson(rec[k] == null ? null : rec[k], next)) { rec[k] = next; changed = true; }
      }
    }
    if (!changed) return { ok: true, duplicate: true, unchanged: true, record: clone(rec) };
    rec.updatedAt = now();
    pushHistory(rec, { at: rec.updatedAt, actor, action: 'annotate', fields: Object.keys(filtered) });
    save();
    return { ok: true, duplicate: false, record: clone(rec) };
  }

  function list(filter = {}) {
    let out = state.records;
    const limit = Math.min(Math.max(Number(filter.limit) || 200, 1), maxRecords);
    if (filter.kind) out = out.filter(r => r.kind === filter.kind);
    if (filter.state) out = out.filter(r => r.state === String(filter.state).toUpperCase());
    if (Array.isArray(filter.states) && filter.states.length) {
      const set = new Set(filter.states.map(s => String(s).toUpperCase()));
      out = out.filter(r => set.has(r.state));
    }
    if (filter.excludeStates && Array.isArray(filter.excludeStates)) {
      const set = new Set(filter.excludeStates.map(s => String(s).toUpperCase()));
      out = out.filter(r => !set.has(r.state));
    }
    if (filter.symbol) out = out.filter(r => r.symbol === cleanSymbol(filter.symbol));
    if (filter.source) out = out.filter(r => r.source === String(filter.source));
    if (filter.planId) out = out.filter(r => r.planId === String(filter.planId));
    if (filter.since != null && Number.isFinite(Number(filter.since))) out = out.filter(r => (r.updatedAt || r.createdAt || 0) > Number(filter.since));
    return out.slice(0, limit).map(clone);
  }
  function counts() {
    const byState = {};
    const byKind = {};
    for (const r of state.records) {
      byState[r.state] = (byState[r.state] || 0) + 1;
      byKind[r.kind] = (byKind[r.kind] || 0) + 1;
    }
    return { total: state.records.length, byState, byKind };
  }

  // ---- source grades (owned by agent3) ----
  function getGrades() { return clone(state.grades || {}); }
  function setGrades(actor, patch) {
    if (actor !== 'agent3') return { ok: false, code: 'forbidden_actor', error: 'only agent3 may change source grades' };
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, code: 'invalid_grades', error: 'grades object required' };
    let changed = 0;
    for (const [key, g] of Object.entries(patch)) {
      if (!g || typeof g !== 'object') continue;
      const grade = ['A', 'B', 'C'].includes(String(g.grade || '').toUpperCase()) ? String(g.grade).toUpperCase() : 'C';
      const next = {
        key,
        grade,
        n: Number.isFinite(Number(g.n)) ? Number(g.n) : 0,
        mean: Number.isFinite(Number(g.mean)) ? Number(g.mean) : null,
        lowerBound: Number.isFinite(Number(g.lowerBound)) ? Number(g.lowerBound) : null,
        updatedAt: now(),
      };
      if (!sameJson(state.grades[key], next)) { state.grades[key] = next; changed++; }
    }
    if (changed) save();
    return { ok: true, changed, grades: getGrades() };
  }
  function gradeOf(source, setup) {
    const key = gradeKey(source, setup);
    const g = state.grades[key] || state.grades[`${source}||${source}`];
    return g ? clone(g) : { key, grade: 'C', n: 0, mean: null, lowerBound: null };
  }

  // ---- settings (autoApprove owned by agent2; mutes agent1; arbMutes agent4) ----
  function getSettings() { return clone(state.settings); }
  function patchSettings(actor, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, code: 'invalid_settings', error: 'settings object required' };
    const s = state.settings;
    let changed = false;
    if (patch.autoApprove !== undefined) {
      if (actor !== 'agent2' && actor !== 'server') return { ok: false, code: 'forbidden_actor', error: 'only agent2 may change auto approval' };
      const next = !!patch.autoApprove;
      if (s.autoApprove !== next) { s.autoApprove = next; changed = true; }
    }
    if (patch.mutes !== undefined) {
      if (actor !== 'agent1' && actor !== 'server') return { ok: false, code: 'forbidden_actor', error: 'only agent1 may change muted coins' };
      const next = normalizeSymbolList(patch.mutes);
      if (!sameJson(s.mutes, next)) { s.mutes = next; changed = true; }
    }
    if (patch.arbMutes !== undefined) {
      if (actor !== 'agent4' && actor !== 'server') return { ok: false, code: 'forbidden_actor', error: 'only agent4 may change muted arb coins' };
      const next = normalizeSymbolList(patch.arbMutes);
      if (!sameJson(s.arbMutes, next)) { s.arbMutes = next; changed = true; }
    }
    if (changed) save();
    return { ok: true, changed, settings: getSettings() };
  }

  // ---- proposals (agent3 creates/responds; accepting never changes settings) ----
  function listProposals(filter = {}) {
    let out = state.proposals;
    if (filter.state) out = out.filter(p => p.state === String(filter.state).toUpperCase());
    if (filter.source) out = out.filter(p => p.source === filter.source);
    if (filter.setup) out = out.filter(p => p.setup === filter.setup);
    const limit = Math.min(Math.max(Number(filter.limit) || 100, 1), MAX_PROPOSALS);
    return out.slice(0, limit).map(clone);
  }
  function createProposal(actor, input) {
    if (actor !== 'agent3') return { ok: false, code: 'forbidden_actor', error: 'only agent3 may create proposals' };
    if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_proposal', error: 'proposal object required' };
    const id = clampStr(input.id || `prop_${crypto.randomBytes(6).toString('hex')}`, 120);
    const existing = state.proposals.find(p => p.id === id);
    if (existing) return { ok: true, created: false, duplicate: true, proposal: clone(existing) };
    const p = {
      id,
      state: 'PENDING',
      source: cleanKeyPart(input.source || '', 120),
      setup: cleanKeyPart(input.setup || input.source || '', 80),
      action: cleanKeyPart(input.action || 'keep', 120),
      reason: clampStr(input.reason || '', 500),
      grade: ['A', 'B', 'C'].includes(String(input.grade || '').toUpperCase()) ? String(input.grade).toUpperCase() : null,
      n: Number.isFinite(Number(input.n)) ? Number(input.n) : null,
      mean: Number.isFinite(Number(input.mean)) ? Number(input.mean) : null,
      createdAt: now(),
      updatedAt: now(),
    };
    state.proposals.unshift(p);
    if (state.proposals.length > MAX_PROPOSALS) state.proposals.length = MAX_PROPOSALS;
    save();
    return { ok: true, created: true, duplicate: false, proposal: clone(p) };
  }
  function respondProposal(actor, id, decision, note = '') {
    if (actor !== 'agent3') return { ok: false, code: 'forbidden_actor', error: 'only agent3 may record proposal decisions' };
    const i = state.proposals.findIndex(p => p.id === String(id));
    if (i < 0) return { ok: false, code: 'not_found', error: 'proposal not found' };
    const p = state.proposals[i];
    const d = String(decision || '').trim().toUpperCase();
    if (d !== 'ACCEPTED' && d !== 'DECLINED') return { ok: false, code: 'invalid_decision', error: 'decision must be accepted or declined' };
    if (p.state === d) return { ok: true, duplicate: true, unchanged: true, proposal: clone(p) };
    if (p.state !== 'PENDING') return { ok: false, code: 'already_decided', state: p.state, proposal: clone(p), error: `proposal is already ${p.state}` };
    p.state = d;
    p.updatedAt = now();
    p.decidedAt = p.updatedAt;
    p.note = clampStr(note || '', 300);
    save();
    return { ok: true, duplicate: false, proposal: clone(p) };
  }

  load();
  return {
    file, dataDir,
    create, get, advance, annotate, requestPlan, list, counts,
    getGrades, setGrades, gradeOf,
    getSettings, patchSettings,
    listProposals, createProposal, respondProposal,
    gradeKey,
    _state: state,
  };
}

module.exports = {
  createAgentRecordStore, defaultSettings,
  SIGNAL_STATES, ARB_STATES, SIGNAL_TRANSITIONS, ARB_TRANSITIONS,
  CREATE_STATES, ANNOTATE_FIELDS, TERMINAL_SIGNAL_STATES,
  gradeKey, normalizeSymbolList,
};
