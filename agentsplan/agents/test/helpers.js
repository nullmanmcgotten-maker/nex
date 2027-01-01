'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createAgentRecordStore } = require('../../../src/agentRecordStore');

const clone = v => v == null ? v : JSON.parse(JSON.stringify(v));

function makeTelegramMock() {
  const calls = { sent: [], edits: [], answers: [] };
  let nextId = 100;
  const bot = {
    calls,
    async send(chatId, text, extra = {}) {
      const m = { chatId, text, extra: clone(extra), message_id: ++nextId };
      calls.sent.push(m);
      return { message_id: m.message_id };
    },
    async edit(chatId, messageId, text, extra = {}) {
      calls.edits.push({ chatId, messageId, text, extra: clone(extra) });
      return true;
    },
    async answer(id, text, alert = false) {
      calls.answers.push({ id, text, alert });
      return true;
    },
    async poll() { return { stopped: true }; },
  };
  return bot;
}

function makeCfg(extra = {}) {
  return {
    chatId: '-100123456',
    ownerId: '555',
    topics: { agent1: '11', agent2: '22', agent3: '33', agent4: '44', control: '55' },
    arbCostPct: 0.4,
    arbMinNetPct: 0.15,
    scanIntervalMs: 5000,
    tradeIntervalMs: 4000,
    reviewIntervalMs: 60000,
    arbIntervalMs: 300000,
    ...extra,
  };
}

function buildPlan(signal, state, mode) {
  const id = 'pl_' + crypto.createHash('sha256').update(String(signal.id)).digest('hex').slice(0, 16);
  const side = signal.side;
  const dir = side === 'short' ? -1 : 1;
  const entry = Number(signal.entry != null ? signal.entry : (signal.price != null ? signal.price : 100));
  const stop = Number(signal.stop != null ? signal.stop : entry - dir * 2);
  const r = Math.abs(entry - stop) || 1;
  const previewMode = mode || state.nextPreviewMode || 'approve_each';
  const preview = previewMode === 'offline'
    ? { ok: false, code: 'engine_offline', error: 'engine offline', will_send: false }
    : {
      ok: true, mode: previewMode, will_send: previewMode === 'auto' || previewMode === 'auto_small',
      qty: 0.1, notional_usd: 10, risk_usd: 1, risk_pct: 1, leverage: 3,
    };
  return {
    id,
    signalId: signal.id,
    symbol: signal.symbol,
    side: signal.side,
    source: signal.source,
    timeframe: signal.timeframe || '5m',
    reasons: Array.isArray(signal.reasons) ? signal.reasons : [],
    entry: { type: 'market', price: entry },
    entryPrice: entry,
    stop,
    rValue: r,
    targets: [
      { label: 'TP1', price: entry + dir * r, pct: 40, r: 1 },
      { label: 'TP2', price: entry + dir * r * 2, pct: 30, r: 2 },
      { label: 'Runner', price: null, pct: 30 },
    ],
    trailEnabled: signal.trailEnabled !== false,
    split: [40, 30, 30],
    trailMode: 'atr',
    enginePreview: preview,
    qty: 0.1,
    positionValue: 10,
    leverage: 3,
    marginMode: 'isolated',
    margin: 3.33,
    balance: 500,
    estimatedLiquidation: side === 'short' ? 130 : 70,
    moneyLostIfStop: 1,
    riskPct: 1,
    costR: 0.05,
    status: 'pending',
    createdAt: Date.now(),
    expiresAt: Number(signal.expiresAt) || Date.now() + 600000,
    actionLog: [],
    engineStatus: null,
    engineReason: null,
  };
}

function makeHarness(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-agents-test-'));
  let clock = opts.now || 1_800_000_000_000;
  const now = () => clock;
  const store = createAgentRecordStore({ dataDir: dir, now, settings: opts.settings || {} });
  const state = {
    hubSignals: [],
    coins: [{ symbol: 'BTCUSDT', paused: false, timeframes: ['5m', '15m'] }, { symbol: 'ETHUSDT', paused: true, timeframes: ['5m'] }],
    candles: {},
    plans: new Map(),
    nextPreviewMode: opts.previewMode || 'approve_each',
    engineOnline: true,
    engineStatus: { halted: false, venue: 'binance-perp', mode: 'testnet', open_positions: [], awaiting_approval: [], trades: [], modes: [{ source: 'manual', mode: 'auto' }] },
    guard: { blocked: false },
    approveCalls: [],
    rejectCalls: [],
    patchCalls: [],
    modeCalls: [],
    killCalls: [],
    closeCalls: [],
    resumeCalls: [],
    killResult: { halted: true, closed: ['t1'], errors: [] },
    closeResult: { ok: true, closed: ['t1'], errors: [], symbol: null },
    resumeResult: { halted: false, kill_file_removed: true, reason: 'ok' },
    plansFilters: [],
  };
  const clonePlan = p => clone(p);
  const findPlanBySignal = id => [...state.plans.values()].find(p => p.signalId === id);
  const nexus = {
    state, store,
    async signals(since) {
      const list = state.hubSignals.filter(s => !(Number(s.createdAt) < Number(since || 0)));
      return { ok: true, signals: clone(list) };
    },
    async hubSettings() { return { ok: true, settings: { categories: [] } }; },
    async scannerConfig() { return { ok: true, coins: clone(state.coins) }; },
    async tradeGuard() { return clone(state.guard); },
    async candles(symbol) { return { ok: true, candles: clone(state.candles[symbol] || []), symbol }; },
    async plans(filter = {}) {
      let list = [...state.plans.values()];
      if (filter.status) list = list.filter(p => p.status === filter.status);
      return { ok: true, plans: clone(list) };
    },
    async pendingPlans() { return { ok: true, plans: clone([...state.plans.values()].filter(p => p.status === 'pending')) }; },
    async getPlan(id) {
      const p = state.plans.get(id);
      return p ? { ok: true, plan: clonePlan(p) } : { ok: false, code: 'not_found', error: 'plan not found' };
    },
    async createPlan(body) {
      const signal = body.signal || body;
      const existing = findPlanBySignal(signal.id);
      if (existing) return { ok: true, duplicate: true, plan: clonePlan(existing) };
      const plan = buildPlan(signal, state);
      state.plans.set(plan.id, plan);
      return { ok: true, duplicate: false, plan: clonePlan(plan) };
    },
    async approve(id, o = {}) {
      const p = state.plans.get(id);
      state.approveCalls.push({ id, opts: clone(o) });
      if (!p) return { ok: false, code: 'not_found', error: 'plan not found' };
      if (p.status !== 'pending') return { ok: false, code: 'already_acted', status: p.status, error: `already ${p.status}` };
      p.status = 'sent';
      p.engineStatus = 'FILLED';
      p.updatedAt = now();
      return { ok: true, plan: clonePlan(p) };
    },
    async reject(id, o = {}) {
      const p = state.plans.get(id);
      state.rejectCalls.push({ id, opts: clone(o) });
      if (!p) return { ok: false, code: 'not_found', error: 'plan not found' };
      if (p.status !== 'pending') return { ok: false, code: 'already_acted', status: p.status, error: `already ${p.status}` };
      p.status = 'rejected';
      p.engineStatus = 'REJECTED';
      p.updatedAt = now();
      return { ok: true, plan: clonePlan(p) };
    },
    async patchPlan(id, patch) {
      const p = state.plans.get(id);
      state.patchCalls.push({ id, patch: clone(patch) });
      if (!p) return { ok: false, code: 'not_found', error: 'plan not found' };
      if (p.status !== 'pending') return { ok: false, code: 'not_pending', error: `plan is ${p.status}` };
      Object.assign(p, patch, { updatedAt: now() });
      return { ok: true, plan: clonePlan(p) };
    },
    async refreshPreview(id) {
      const p = state.plans.get(id);
      if (!p) return { ok: false, code: 'not_found' };
      p.enginePreview = buildPlan(p, state).enginePreview;
      return { ok: true, plan: clonePlan(p) };
    },
    async engineStatus() {
      if (!state.engineOnline) return { ok: false, online: false, error: 'engine offline' };
      return { ok: true, online: true, status: clone(state.engineStatus) };
    },
    async engineModes() { return { ok: true, modes: clone(state.engineStatus.modes) }; },
    async setMode(source, mode, reason) {
      state.modeCalls.push({ source, mode, reason });
      state.engineStatus.modes = state.engineStatus.modes.filter(m => m.source !== source).concat([{ source, mode }]);
      return { ok: true, source, mode };
    },
    async kill(reason) { state.killCalls.push(reason); return clone(state.killResult); },
    async close(symbol, reason) { state.closeCalls.push({ symbol, reason }); return clone(state.closeResult); },
    async resume(reason) { state.resumeCalls.push(reason); return clone(state.resumeResult); },
    async agentRecords(filter = {}) {
      const f = { ...filter };
      if (typeof f.states === 'string') f.states = f.states.split(',').map(x => x.trim()).filter(Boolean);
      if (typeof f.excludeStates === 'string') f.excludeStates = f.excludeStates.split(',').map(x => x.trim()).filter(Boolean);
      return { ok: true, records: store.list(f) };
    },
    async getAgentRecord(id) {
      const r = store.get(id);
      return r ? { ok: true, record: r } : { ok: false, code: 'not_found', error: 'record not found' };
    },
    async createAgentRecord(actor, record) { return store.create(actor, record); },
    async advanceRecord(actor, id, to, o = {}) { return store.advance(actor, id, to, o); },
    async requestPlan(actor, id) { return store.requestPlan(actor, id); },
    async annotateRecord(actor, id, patch) { return store.annotate(actor, id, patch); },
    async getGrades() { return { ok: true, grades: store.getGrades() }; },
    async setGrades(actor, patch) { return store.setGrades(actor, patch); },
    async getSettings() { return { ok: true, settings: store.getSettings() }; },
    async patchSettings(actor, patch) { return store.patchSettings(actor, patch); },
    async listProposals(filter = {}) { return { ok: true, proposals: store.listProposals(filter) }; },
    async createProposal(actor, proposal) { return store.createProposal(actor, proposal); },
    async respondProposal(actor, id, decision, note) { return store.respondProposal(actor, id, decision, note); },
    async agentSummary() {
      return {
        ok: true,
        counts: store.counts(),
        settings: store.getSettings(),
        grades: store.getGrades(),
        pendingProposals: store.listProposals({ state: 'PENDING' }).length,
      };
    },
  };
  return { dir, store, nexus, state, now, clockRef: { set: v => { clock = v; }, get: () => clock } };
}

function hubSignal(id, extra = {}) {
  const t = extra.createdAt != null ? extra.createdAt : 1_800_000_000_000;
  return {
    id, type: 'signal', directional: true, source: 'trade-signals', sourceLabel: 'Trade Signals',
    symbol: 'BTCUSDT', side: 'long', timeframe: '15m',
    price: '100', entry: '100', stop: '98', targets: ['103', '106'],
    reasons: ['breakout'], createdAt: t, expiresAt: t + 900_000, score: 75,
    ...extra,
  };
}

function recordInput(id, extra = {}) {
  const t = 1_800_000_000_000;
  return {
    id, kind: 'signal', state: 'NEW', type: 'signal',
    symbol: 'BTCUSDT', side: 'long', source: 'manual', sourceLabel: 'Manual',
    setup: 'manual', timeframe: '5m', price: '100', entry: 100, stop: 98,
    targets: [103, 106], reasons: ['test'], createdAt: t, expiresAt: t + 900_000,
    grade: 'B', volumeJump: 2, ...extra,
  };
}

module.exports = { makeTelegramMock, makeCfg, buildPlan, makeHarness, hubSignal, recordInput, clone };
