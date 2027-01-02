'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAgentRecordStore } = require('./agentRecordStore');
const {
  buildClashInput, recordAutoDecision, gradeForSignal, AUTOTRADE_SOURCES,
} = require('./autoTradeBridge');
const { createAutoTrader } = require('./autoTrader');

const NOW = 10_000_000;

function makeStore(settings = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-autotrade-bridge-'));
  const store = createAgentRecordStore({ dataDir: dir, now: () => NOW, settings });
  return { dir, store };
}
function signal(id, extra = {}) {
  return {
    id, kind: 'signal', state: 'NEW', type: 'signal',
    symbol: 'SOLUSDT', side: 'long', source: 'signal-scanner',
    timeframe: '5m', reasons: ['scanner'], createdAt: NOW, expiresAt: NOW + 900000,
    ...extra,
  };
}
const candles = (lastVol = 30) => Array.from({ length: 30 }, (_, i) => ({
  c: 100, v: i === 29 ? lastVol : 10, closeTime: NOW - (30 - i) * 1000,
}));

test('buildClashInput merges mutes, shared records, pending cards, hub races, engine opens and halt', async () => {
  const { dir, store } = makeStore({ mutes: ['ethusdt'], autoApprove: true });
  store.create('agent1', signal('store-sig', { symbol: 'BTCUSDT', side: 'long' }));
  const hub = {
    list: () => [
      { id: 'hub-active', type: 'signal', directional: true, source: 'pattern-scanner', symbol: 'SOLUSDT', side: 'short', expiresAt: NOW + 900000, createdAt: NOW - 10 },
      { id: 'hub-missed', type: 'signal', directional: true, source: 'signal-scanner', symbol: 'ADAUSDT', side: 'long', missed: true, expiresAt: NOW + 900000 },
      { id: 'hub-expired', type: 'signal', directional: true, source: 'signal-scanner', symbol: 'XRPUSDT', side: 'long', expiresAt: NOW - 1 },
      { id: 'hub-arb', type: 'arbitrage', directional: false, source: 'arbitrage', symbol: 'ETHUSDT', side: null, expiresAt: NOW + 900000 },
    ],
  };
  const plans = {
    list: () => [{
      id: 'pl_store', signalId: 'store-sig', symbol: 'BTCUSDT', side: 'long',
      source: 'signal-scanner', status: 'pending', createdAt: NOW - 100, expiresAt: NOW + 900000,
    }],
  };
  const engine = {
    status: async () => ({ halted: true, open_positions: [{ symbol: 'DOGEUSDT' }] }),
  };
  const out = await buildClashInput({ store, hub, plans, engine, now: () => NOW });
  assert.equal(out.settings.autoApprove, true);
  assert.deepEqual(out.settings.mutes, ['ETHUSDT']);
  assert.deepEqual(out.openSymbols, ['DOGEUSDT']);
  assert.equal(out.engineHalted, true);
  const byId = new Map(out.records.map(r => [r.id, r]));
  // A pending plan is a CARD even if the shared record has not been advanced yet.
  assert.equal(byId.get('store-sig').state, 'CARD');
  assert.equal(byId.get('store-sig').planId, 'pl_store');
  assert.equal(byId.get('hub-active').state, 'NEW');
  assert.equal(byId.has('hub-missed'), false);
  assert.equal(byId.has('hub-expired'), false);
  assert.equal(byId.has('hub-arb'), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('buildClashInput fails closed when the engine status is unavailable or reports offline', async () => {
  const { dir, store } = makeStore();
  await assert.rejects(
    () => buildClashInput({ store, engine: { status: async () => { throw new Error('engine unreachable'); } }, now: () => NOW }),
    /engine unreachable/
  );
  await assert.rejects(
    () => buildClashInput({ store, engine: { status: async () => ({ ok: false, error: 'offline' }) }, now: () => NOW }),
    /offline/
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('recordAutoDecision records skips, blocks both opposing sides, and creates NEW for cards', () => {
  const { dir, store } = makeStore();
  store.setGrades('agent3', { 'signal-scanner||signal-scanner': { grade: 'B', n: 30 } });
  assert.equal(gradeForSignal(store, { source: 'signal-scanner' }), 'B');
  assert.equal(gradeForSignal(store, { source: 'unknown' }), 'C');

  // Skip with reason.
  let out = recordAutoDecision(store, signal('skip-1'), {
    action: 'skipped', reason: 'volume only 1.10x average', code: 'thin_volume',
  });
  assert.equal(out.ok, true);
  let rec = store.get('skip-1');
  assert.equal(rec.state, 'SKIPPED');
  assert.match(rec.reason, /volume only/);
  assert.equal(rec.grade, 'B');
  assert.equal(rec.code, 'thin_volume');
  // Repeated decision is idempotent.
  out = recordAutoDecision(store, signal('skip-1'), { action: 'skipped', reason: 'volume only 1.10x average' });
  assert.equal(out.ok, true);
  assert.equal(store.get('skip-1').history.filter(h => h.to === 'SKIPPED').length, 1);

  // Opposing pair: candidate and existing NEW both become BLOCKED.
  store.create('agent1', signal('opp-existing', { symbol: 'SOLUSDT', side: 'short' }));
  out = recordAutoDecision(store, signal('opp-candidate', { symbol: 'SOLUSDT', side: 'long' }), {
    action: 'blocked',
    code: 'opposing_signal',
    reason: 'opposing LONG/SHORT signal on SOLUSDT — both blocked until one expires',
    blockOpposing: ['opp-existing'],
  });
  assert.equal(out.ok, true);
  assert.equal(store.get('opp-candidate').state, 'BLOCKED');
  assert.equal(store.get('opp-existing').state, 'BLOCKED');
  assert.match(store.get('opp-candidate').reason, /both blocked/);
  assert.match(store.get('opp-existing').reason, /both blocked/);
  const history = store.get('opp-candidate').history.map(h => `${h.actor}:${h.to}`);
  assert.deepEqual(history, ['agent1:NEW', 'agent2:BLOCKED']);

  // A card/submitted result creates Agent 1's raw NEW record if it is missing.
  out = recordAutoDecision(store, signal('card-1', { symbol: 'BTCUSDT' }), { action: 'card', id: 'pl_card_1' });
  assert.equal(out.ok, true);
  rec = store.get('card-1');
  assert.equal(rec.state, 'NEW');
  assert.equal(rec.grade, 'B');
  out = recordAutoDecision(store, signal('card-1', { symbol: 'BTCUSDT' }), { action: 'card', id: 'pl_card_1' });
  assert.equal(out.duplicate, true);
  assert.equal(store.list({ kind: 'signal' }).filter(r => r.id === 'card-1').length, 1);

  // Other sources are never recorded by the scanner bridge.
  out = recordAutoDecision(store, signal('manual-1', { source: 'manual' }), { action: 'skipped', reason: 'x' });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'ignored');
  assert.deepEqual(AUTOTRADE_SOURCES, ['signal-scanner', 'pattern-scanner']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('autoTrader + bridge: saved /auto on auto-approves scanner cards and records clash skips', async () => {
  const { dir, store } = makeStore();
  store.patchSettings('agent2', { autoApprove: true });
  store.patchSettings('agent1', { mutes: ['SOLUSDT'] });
  const approved = [];
  const plans = {
    createPlan: async ({ signal }) => ({
      ok: true, duplicate: false,
      plan: {
        id: `pl_${signal.id}`,
        enginePreview: { ok: true, mode: 'auto_small', will_send: true },
      },
    }),
    approve: async (id) => { approved.push(id); return { ok: true }; },
  };
  const hub = { list: () => [] };
  const engine = { status: async () => ({ halted: false, open_positions: [] }) };
  const trader = createAutoTrader({
    plans,
    binance: { klines: async () => candles() },
    marketContext: async () => ({
      quoteVolume: 80_000_000, fundingRate: 0.0001,
      openInterestChangePct: 1.2, liquidations: { available: false, coverageMs: 0 },
    }),
    mode: 'cards',
    now: () => NOW,
    getClashInput: () => buildClashInput({ store, hub, plans: null, engine, now: () => NOW }),
    gradeFor: (rec) => gradeForSignal(store, rec),
    onDecision: (rec, result) => recordAutoDecision(store, rec, result),
  });
  const base = {
    type: 'signal', source: 'signal-scanner', timeframe: '5m',
    expiresAt: NOW + 1000, reasons: ['EMA cross'], createdAt: NOW,
  };

  let out = await trader.onRecord({ ...base, id: 'sol-1', symbol: 'SOLUSDT', side: 'long' });
  assert.equal(out.action, 'skipped');
  assert.equal(out.code, 'coin_muted');
  assert.equal(store.get('sol-1').state, 'SKIPPED');
  assert.match(store.get('sol-1').reason, /muted/);

  out = await trader.onRecord({ ...base, id: 'btc-1', symbol: 'BTCUSDT', side: 'long' });
  assert.equal(out.action, 'submitted');
  assert.deepEqual(approved, ['pl_btc-1']);
  assert.equal(store.get('btc-1').state, 'NEW');
  fs.rmSync(dir, { recursive: true, force: true });
});
