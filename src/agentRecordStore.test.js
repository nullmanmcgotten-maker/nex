'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAgentRecordStore } = require('./agentRecordStore');

function makeStore(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-agents-store-'));
  let t = 1_800_000_000_000;
  const store = createAgentRecordStore({ dataDir: dir, now: () => t, ...opts });
  return { dir, store, tick: (ms = 1000) => { t += ms; return t; }, now: () => t };
}
const sig = (id, extra = {}) => ({
  id, kind: 'signal', state: 'NEW', type: 'signal',
  symbol: 'BTCUSDT', side: 'long', source: 'signal-scanner',
  setup: 'breakout', timeframe: '5m', price: 100, entry: 100, stop: 98,
  targets: [103, 106], reasons: ['breakout'], createdAt: 1_800_000_000_000,
  expiresAt: 1_800_000_900_000, grade: 'B', ...extra,
});
const arb = (id, extra = {}) => ({
  id, kind: 'arb', state: 'SHADOW', type: 'arbitrage',
  symbol: 'BTCUSDT', buy: { venue: 'spot', price: 100 },
  sell: { venue: 'perp', price: 101 }, grossPct: 1, netPct: 0.6, costPct: 0.4,
  observedAt: 1_800_000_000_000, expiresAt: 1_800_001_800_000, ...extra,
});

test('create: ownership, validation, idempotency and required skip reason', () => {
  const { store } = makeStore();
  let out = store.create('agent2', sig('s1'));
  assert.equal(out.ok, false);
  assert.equal(out.code, 'forbidden_actor');
  out = store.create('agent1', sig('s1'));
  assert.equal(out.ok, true);
  assert.equal(out.created, true);
  assert.equal(out.record.kind, 'signal');
  assert.equal(out.record.directional, true);
  assert.equal(out.record.state, 'NEW');
  assert.equal(out.record.planId, null);
  assert.equal(out.record.targets[0], '103');
  assert.equal(out.record.history[0].to, 'NEW');
  assert.equal(out.record.history[0].from, null);
  // Repeated create is idempotent and never overwrites.
  out = store.create('agent1', sig('s1', { state: 'SKIPPED', reason: 'x', side: 'short' }));
  assert.equal(out.ok, true);
  assert.equal(out.duplicate, true);
  assert.equal(out.record.side, 'long');
  assert.equal(out.record.state, 'NEW');
  // Missing reason rejected for skip.
  out = store.create('agent1', sig('s2', { state: 'SKIPPED', reason: '' }));
  assert.equal(out.ok, false);
  assert.equal(out.code, 'reason_required');
  // A skipped non-directional signal can be recorded with its reason.
  out = store.create('agent1', sig('s3', { state: 'SKIPPED', reason: 'no direction', side: null }));
  assert.equal(out.ok, true);
  assert.equal(out.record.side, null);
  assert.equal(out.record.reason, 'no direction');
  // Invalid directional record still needs a side.
  out = store.create('agent1', sig('s4', { side: null }));
  assert.equal(out.ok, false);
  assert.equal(out.code, 'invalid_record');
  // Agent 2 may create CARD records only for plans.
  out = store.create('agent2', sig('p1', { state: 'CARD', planId: 'pl_1' }));
  assert.equal(out.ok, true);
  assert.equal(out.record.planId, 'pl_1');
});

test('signal lifecycle enforces per-edge ownership and is restart-persistent', () => {
  const { store, dir, tick } = makeStore();
  store.create('agent1', sig('s1'));
  const attempts = [
    ['agent3', 'CARD'],
    ['agent1', 'CARD'],
  ];
  for (const [actor, to] of attempts) {
    const r = store.advance(actor, 's1', to, { reason: 'nope' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'forbidden_actor');
  }
  let r = store.advance('agent2', 's1', 'CARD', { reason: 'card ready', patch: { planId: 'pl_abc' } });
  assert.equal(r.ok, true);
  assert.equal(r.record.state, 'CARD');
  assert.equal(r.record.planId, 'pl_abc');
  assert.equal(r.record.engineSignalId, 'pl_abc');
  tick();
  r = store.advance('agent2', 's1', 'CARD', { reason: 'tap again' });
  assert.equal(r.ok, true);
  assert.equal(r.duplicate, true);
  assert.equal(r.record.history.filter(h => h.to === 'CARD').length, 1);
  r = store.advance('agent2', 's1', 'APPROVED', { reason: 'owner approved' });
  assert.equal(r.ok, true);
  r = store.advance('agent2', 's1', 'SENT', { reason: 'engine submitted', patch: { engine: { status: 'FILLED', avgFillPrice: 100.1 } } });
  assert.equal(r.ok, true);
  assert.equal(r.record.engine.status, 'FILLED');
  // Agent 3 cannot advance trade states.
  r = store.advance('agent3', 's1', 'PROTECTED', { reason: 'x' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'forbidden_actor');
  r = store.advance('agent2', 's1', 'PROTECTED', { reason: 'stop live' });
  assert.equal(r.ok, true);
  assert.equal(r.record.state, 'PROTECTED');
  // Stale engine update is a no-op, not an error.
  r = store.advance('agent2', 's1', 'SENT', { reason: 'stale fill update' });
  assert.equal(r.ok, true);
  assert.equal(r.duplicate, true);
  assert.equal(r.stale, true);
  assert.equal(r.record.state, 'PROTECTED');
  r = store.advance('agent2', 's1', 'TP1', { reason: 'TP1 filled' });
  assert.equal(r.ok, true);
  r = store.advance('agent2', 's1', 'CLOSED', { reason: 'closed manually' });
  assert.equal(r.ok, true);
  assert.equal(r.record.state, 'CLOSED');
  // Closed can only be reviewed by Agent 3.
  r = store.advance('agent2', 's1', 'REVIEWED', { reason: 'self review' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'forbidden_actor');
  tick();
  r = store.advance('agent3', 's1', 'REVIEWED', {
    reason: 'reviewed (+1.2R)',
    patch: { outcome: { r: 1.2 }, sourceGrade: { grade: 'B', n: 12 }, opinion: { answers: [], advisory: true } },
  });
  assert.equal(r.ok, true);
  assert.equal(r.record.state, 'REVIEWED');
  assert.equal(r.record.outcome.r, 1.2);
  assert.equal(r.record.opinion.advisory, true);
  // Persisted snapshot reloads identically.
  const reloaded = createAgentRecordStore({ dataDir: dir });
  assert.equal(reloaded.get('s1').state, 'REVIEWED');
  assert.equal(reloaded.get('s1').history.some(h => h.to === 'REVIEWED'), true);
  assert.equal(reloaded.get('s1').history.some(h => h.action === 'annotate' || h.action === 'request_plan'), false);
});

test('reason is required for blocking/rejecting/expiring and illegal transitions fail', () => {
  const { store } = makeStore();
  store.create('agent1', sig('s1'));
  let r = store.advance('agent2', 's1', 'BLOCKED');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'reason_required');
  r = store.advance('agent2', 's1', 'BLOCKED', { reason: 'high-impact event' });
  assert.equal(r.ok, true);
  assert.equal(r.record.state, 'BLOCKED');
  r = store.advance('agent2', 's1', 'CARD', { reason: 'event passed' });
  assert.equal(r.ok, true);
  r = store.advance('agent2', 's1', 'CLOSED', { reason: 'skip stages' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'invalid_transition');
  r = store.advance('agent2', 's1', 'NOPE', { reason: 'x' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'invalid_state');
  r = store.advance('agent2', 's1', 'REJECTED');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'reason_required');
  r = store.advance('agent2', 's1', 'REJECTED', { reason: 'owner rejected' });
  assert.equal(r.ok, true);
  r = store.advance('agent2', 's1', 'CLOSED', { reason: 'after reject' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'invalid_transition');
});

test('requestPlan is agent1/2 only, idempotent, and rejects terminal records', () => {
  const { store } = makeStore();
  store.create('agent1', sig('s1'));
  assert.equal(store.requestPlan('agent3', 's1').code, 'forbidden_actor');
  let r = store.requestPlan('agent1', 's1');
  assert.equal(r.ok, true);
  assert.equal(r.duplicate, false);
  assert.equal(store.get('s1').requestedPlanAt > 0, true);
  r = store.requestPlan('agent1', 's1');
  assert.equal(r.ok, true);
  assert.equal(r.duplicate, true);
  store.create('agent1', sig('s2', { state: 'SKIPPED', reason: 'muted' }));
  r = store.requestPlan('agent1', 's2');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'not_available');
  r = store.requestPlan('agent1', 'missing');
  assert.equal(r.code, 'not_found');
});

test('annotate enforces per-agent field ownership', () => {
  const { store } = makeStore();
  store.create('agent1', sig('s1'));
  assert.equal(store.annotate('agent1', 's1', { signalPost: { messageId: 10 } }).ok, true);
  // agent1 cannot touch agent2/3/4 fields
  let r = store.annotate('agent1', 's1', { card: { messageId: 1 } });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'nothing_to_update');
  assert.equal(store.annotate('agent2', 's1', { card: { messageId: 20 }, planId: 'x' }).ok, true);
  assert.equal(store.get('s1').planId, null, 'annotate does not accept arbitrary fields');
  assert.equal(store.get('s1').card.messageId, 20);
  r = store.annotate('agent2', 's1', { card: { messageId: 20 } });
  assert.equal(r.ok, true);
  assert.equal(r.duplicate, true);
  assert.equal(store.annotate('agent3', 's1', { opinion: { answers: [{ model: 'm', text: 'good' }] } }).ok, true);
  assert.equal(store.get('s1').opinion.answers[0].model, 'm');
  assert.equal(store.annotate('agent4', 's1', { shadow: {} }).code, 'forbidden_actor');
});

test('arbitrage records are never directional, track SHADOW -> EXPIRED, and keep from/to history', () => {
  const { store, tick } = makeStore();
  let r = store.create('agent2', arb('a1'));
  assert.equal(r.ok, false);
  r = store.create('agent4', arb('a1'));
  assert.equal(r.ok, true);
  assert.equal(r.record.kind, 'arb');
  assert.equal(r.record.directional, false);
  assert.equal(r.record.side, null);
  r = store.create('agent4', arb('a1', { directional: true, side: 'long' }));
  assert.equal(r.duplicate, true);
  assert.equal(r.record.directional, false);
  assert.equal(r.record.side, null);
  // Cannot be advanced into a trade state.
  r = store.advance('agent4', 'a1', 'CARD', { reason: 'x' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'invalid_state');
  r = store.advance('agent4', 'a1', 'EXPIRED', { reason: 'window ended' });
  assert.equal(r.ok, true);
  tick();
  const rec = store.get('a1');
  const last = rec.history[rec.history.length - 1];
  assert.equal(last.from, 'SHADOW');
  assert.equal(last.to, 'EXPIRED');
  assert.equal(last.actor, 'agent4');
  r = store.advance('agent4', 'a1', 'EXPIRED', { reason: 'again' });
  assert.equal(r.duplicate, true);
  // Other agents can never annotate or advance arb records.
  assert.equal(store.annotate('agent2', 'a1', { card: {} }).code, 'forbidden_actor');
  assert.equal(store.create('agent4', arb('a2')).ok, true);
  let bad = store.advance('agent1', 'a2', 'EXPIRED', { reason: 'x' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'forbidden_actor');
  bad = store.annotate('agent2', 'a2', { card: {} });
  assert.equal(bad.code, 'forbidden_actor');
});

test('grades, settings and proposals have strict owners and persist', () => {
  const { store, dir } = makeStore();
  assert.equal(store.setGrades('agent2', { 'x||y': { grade: 'A', n: 100 } }).code, 'forbidden_actor');
  let r = store.setGrades('agent3', { 'signal-scanner||breakout': { grade: 'B', n: 30, mean: 0.4, lowerBound: 0.05 } });
  assert.equal(r.ok, true);
  assert.equal(store.gradeOf('signal-scanner', 'breakout').grade, 'B');
  assert.equal(store.gradeOf('unknown', 'unknown').grade, 'C');
  // Settings ownership.
  assert.equal(store.patchSettings('agent1', { autoApprove: true }).code, 'forbidden_actor');
  assert.equal(store.patchSettings('agent3', { mutes: ['BTCUSDT'] }).code, 'forbidden_actor');
  assert.equal(store.patchSettings('agent2', { arbMutes: ['ETHUSDT'] }).code, 'forbidden_actor');
  assert.equal(store.patchSettings('agent2', { autoApprove: true }).ok, true);
  assert.equal(store.patchSettings('agent1', { mutes: ['xrpusdt', 'BTCUSDT', 'btcusdt'] }).ok, true);
  assert.equal(store.patchSettings('agent4', { arbMutes: ['solusdt'] }).ok, true);
  const st = store.getSettings();
  assert.equal(st.autoApprove, true);
  assert.deepEqual(st.mutes, ['BTCUSDT', 'XRPUSDT']);
  assert.deepEqual(st.arbMutes, ['SOLUSDT']);
  // Proposals.
  assert.equal(store.createProposal('agent2', { action: 'promote_candidate' }).code, 'forbidden_actor');
  r = store.createProposal('agent3', { id: 'p1', source: 'signal-scanner', setup: 'breakout', action: 'promote_candidate', grade: 'B', n: 30, mean: 0.4 });
  assert.equal(r.ok, true);
  assert.equal(r.created, true);
  assert.equal(r.proposal.state, 'PENDING');
  assert.equal(store.createProposal('agent3', { id: 'p1', action: 'demote_or_pause' }).duplicate, true);
  assert.equal(store.respondProposal('agent2', 'p1', 'ACCEPTED').code, 'forbidden_actor');
  r = store.respondProposal('agent3', 'p1', 'ACCEPTED', 'owner tap');
  assert.equal(r.ok, true);
  assert.equal(r.proposal.state, 'ACCEPTED');
  assert.equal(store.respondProposal('agent3', 'p1', 'ACCEPTED').duplicate, true);
  assert.equal(store.respondProposal('agent3', 'p1', 'DECLINED').code, 'already_decided');
  // Accepting records only; settings remain untouched.
  assert.equal(store.getSettings().autoApprove, true);
  const reloaded = createAgentRecordStore({ dataDir: dir });
  assert.equal(reloaded.getGrades()['signal-scanner||breakout'].grade, 'B');
  assert.equal(reloaded.getSettings().autoApprove, true);
  assert.equal(reloaded.listProposals({ state: 'ACCEPTED' }).length, 1);
});

test('list filters, counts, and malformed saved state do not crash', () => {
  const { store, dir } = makeStore();
  store.create('agent1', sig('s1'));
  store.create('agent1', sig('s2', { state: 'SKIPPED', reason: 'muted' }));
  store.create('agent2', sig('s3', { state: 'CARD', planId: 'pl_9' }));
  store.create('agent4', arb('a1'));
  assert.equal(store.list({ kind: 'signal' }).length, 3);
  assert.equal(store.list({ state: 'NEW' }).length, 1);
  assert.equal(store.list({ states: ['NEW', 'CARD'] }).length, 2);
  assert.equal(store.list({ planId: 'pl_9' })[0].id, 's3');
  assert.equal(store.list({ symbol: 'btcusdt' }).length, 4);
  const counts = store.counts();
  assert.equal(counts.total, 4);
  assert.equal(counts.byKind.signal, 3);
  assert.equal(counts.byKind.arb, 1);
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-agents-bad-'));
  fs.writeFileSync(path.join(badDir, 'agent-state.json'), '{not json');
  const s2 = createAgentRecordStore({ dataDir: badDir });
  assert.equal(s2.counts().total, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
