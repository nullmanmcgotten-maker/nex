'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  STAGES, DIRECTIONAL_SOURCES, isDirectionalSource, stageForResult,
  decideAutoAction, createStageTracker,
} = require('./autoPipeline');
const { effectiveLevel, normalizeLevel, engineLevel, lowerLevel } = require('./autoSettings');

test('all stages are defined and arbitrage is excluded', () => {
  for (const s of ['received', 'market_filter', 'planner', 'engine_preview', 'mode', 'approval', 'sent', 'filled', 'protected']) {
    assert.ok(STAGES.includes(s));
  }
  assert.equal(isDirectionalSource('signal-scanner'), true);
  assert.equal(isDirectionalSource('trade-signals'), true);
  assert.equal(isDirectionalSource('nexus-ta'), true);
  assert.equal(isDirectionalSource('arbitrage'), false);
  assert.equal(DIRECTIONAL_SOURCES.includes('arbitrage'), false);
});

test('effective level is the lower of Node setting and engine mode', () => {
  assert.equal(effectiveLevel({ nodeLevel: 'auto', engineMode: 'shadow' }), 'off');
  assert.equal(effectiveLevel({ nodeLevel: 'auto', engineMode: 'paper' }), 'paper');
  assert.equal(effectiveLevel({ nodeLevel: 'auto', engineMode: 'approve_each' }), 'approve');
  assert.equal(effectiveLevel({ nodeLevel: 'auto', engineMode: 'auto_small' }), 'auto_small');
  assert.equal(effectiveLevel({ nodeLevel: 'cards', engineMode: 'auto' }), 'approve');
  assert.equal(effectiveLevel({ nodeLevel: 'paper', engineMode: 'auto' }), 'paper');
  assert.equal(effectiveLevel({ nodeLevel: 'off', engineMode: 'auto' }), 'off');
  assert.equal(effectiveLevel({ nodeLevel: 'auto', perSource: { 'pattern-scanner': 'paper' }, source: 'pattern-scanner', engineMode: 'auto' }), 'paper');
  assert.equal(normalizeLevel('cards'), 'approve');
  assert.equal(engineLevel('approve_each'), 'approve');
  assert.equal(lowerLevel('auto_small', 'auto'), 'auto_small');
});

test('auto action only approves when Node and engine levels both allow it', () => {
  assert.deepEqual(decideAutoAction({ nodeLevel: 'off', engineMode: 'auto' }), { createPlan: false, approve: false, effective: 'off' });
  assert.equal(decideAutoAction({ nodeLevel: 'auto', engineMode: 'auto_small', engineWillSend: true }).approve, true);
  assert.equal(decideAutoAction({ nodeLevel: 'auto_small', engineMode: 'auto', engineWillSend: true }).approve, true);
  assert.equal(decideAutoAction({ nodeLevel: 'auto', engineMode: 'approve_each', engineWillSend: true }).approve, false);
  assert.equal(decideAutoAction({ nodeLevel: 'auto', engineMode: 'auto', engineWillSend: false }).approve, false);
  assert.equal(decideAutoAction({ nodeLevel: 'paper', engineMode: 'auto', engineWillSend: true }).approve, false);
  assert.equal(decideAutoAction({ nodeLevel: 'cards', engineMode: 'auto_small', autoApprove: true }).approve, true);
  assert.equal(decideAutoAction({ nodeLevel: 'cards', engineMode: 'auto_small', autoApprove: false }).approve, false);
  assert.equal(decideAutoAction({ nodeLevel: 'approve', engineMode: 'auto_small', autoApprove: true }).approve, true);
  assert.equal(decideAutoAction({ nodeLevel: 'auto', perSource: { 'signal-scanner': 'off' }, source: 'signal-scanner', engineMode: 'auto' }).createPlan, false);
});

test('results map to funnel stages and tracker records rows', () => {
  assert.equal(stageForResult({ action: 'submitted' }), 'sent');
  assert.equal(stageForResult({ action: 'card' }), 'mode');
  assert.equal(stageForResult({ action: 'skipped', code: 'thin_liquidity' }), 'market_filter');
  assert.equal(stageForResult({ action: 'skipped', code: 'overheated' }), 'mode');
  assert.equal(stageForResult({ action: 'error' }), 'planner');
  const t = createStageTracker({ id: 's1', symbol: 'BTCUSDT', source: 'signal-scanner' });
  t.mark('received', 'received');
  t.mark('sent', 'submitted', null, 'ok', { qty: 1 });
  assert.equal(t.rows.length, 2);
  assert.equal(t.rows[0].signal_id, 's1');
  assert.equal(t.rows[1].data.qty, 1);
});
