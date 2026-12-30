'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPlanStore, buildEngineSignal, PRICE_MOVE_CONFIRM_R } = require('./planStore');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-plans-'));
}

function ramp(n = 80, start = 100, step = 0.2) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = start + i * step;
    const c = o + step;
    out.push({ t: i * 60000, o, h: c + 0.2, l: o - 0.2, c, v: 100 });
  }
  return out;
}

function signal(extra = {}) {
  return {
    id: 'sig-1', symbol: 'BTCUSDT', side: 'long', source: 'trade-signals',
    timeframe: '1h', reasons: ['EMA cross'], price: 116, ...extra,
  };
}

const settings = {
  equity: 1000, riskPct: 0.5, leverage: 2, stepSize: 0.001, minNotional: 5,
  feeRate: 0.0002, slippageRate: 0.0001, expirySeconds: 300,
};

function fakeEngine(outcome, previewOutcome) {
  const calls = [];
  const previews = [];
  return {
    calls,
    previews,
    async previewSignal(sig) {
      previews.push(sig);
      const base = {
        id: sig.id, source: sig.source, symbol: sig.symbol, mode: 'auto', will_send: true, ok: true,
        qty: '0.4', notional_usd: '40', risk_usd: '5', entry_ref: '116', stop_distance: '10',
        equity: '1000', risk_pct: '0.5', leverage: '0.04', code: null, reason: null, rule: null,
      };
      return typeof previewOutcome === 'function' ? previewOutcome(sig, base) : { ...base, ...(previewOutcome || {}) };
    },
    async submitSignal(sig) {
      calls.push({ kind: 'engine', sig });
      await new Promise(r => setTimeout(r, 5));
      return typeof outcome === 'function' ? outcome(sig) : (outcome || { id: sig.id, status: 'PROTECTED', reason: null, qty: '0.4', duplicate: false });
    },
    async submitManualSignal(sig) {
      calls.push({ kind: 'manual', sig });
      await new Promise(r => setTimeout(r, 5));
      return typeof outcome === 'function' ? outcome(sig) : (outcome || { id: sig.id, status: 'PROTECTED', reason: null, qty: '0.4', duplicate: false });
    },
    async approve(id) { calls.push({ kind: 'approve', id }); return { id, status: 'PROTECTED' }; },
  };
}

test('createPlan persists a full approval card and survives restart', async () => {
  const dir = tmpDir();
  const notes = [];
  const store = createPlanStore({
    dataDir: dir,
    now: () => 1700000000000,
    notify: async (text, opts) => { notes.push({ text, opts }); return { messageId: 77 }; },
  });
  const out = await store.createPlan({ signal: signal(), candles: ramp(), settings });
  assert.equal(out.ok, true, out.error);
  const p = out.plan;
  assert.match(p.id, /^pl_[0-9a-f]{16}$/);
  assert.equal(p.status, 'pending');
  assert.equal(p.expiresAt, 1700000000000 + 300000);
  assert.equal(p.telegramMessageId, 77);
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /BTCUSDT/);
  assert.match(notes[0].text, /Lost if stop hit/);
  assert.match(notes[0].text, /TP1/);
  assert.deepEqual(notes[0].opts.reply_markup.inline_keyboard[0].map(b => b.callback_data.split(':')[1]), ['approve', 'edit', 'reject']);
  assert.deepEqual(notes[0].opts.reply_markup.inline_keyboard[1].map(b => b.callback_data.split(':')[1]), ['trail']);

  // Same signal id -> same deterministic plan id, no duplicate
  const again = await store.createPlan({ signal: signal(), candles: ramp(), settings });
  assert.equal(again.duplicate, true);
  assert.equal(again.plan.id, p.id);
  assert.equal(notes.length, 1);

  // Restart: plan is still there in pending state
  const store2 = createPlanStore({ dataDir: dir, now: () => 1700000001000 });
  const reloaded = store2.get(p.id);
  assert.equal(reloaded.status, 'pending');
  assert.equal(reloaded.telegramMessageId, 77);
  assert.equal(store2.list().length, 1);
});

test('approve submits the plan id to the engine exactly once on concurrent double tap', async () => {
  const dir = tmpDir();
  const engine = fakeEngine();
  const store = createPlanStore({ dataDir: dir, engine, now: () => 1700000000000 });
  const created = await store.createPlan({ signal: signal(), candles: ramp(), settings, venue: 'binance-perp' });
  const id = created.plan.id;

  const [a, b] = await Promise.all([
    store.approve(id, { source: 'dashboard' }),
    store.approve(id, { source: 'telegram' }),
  ]);
  const oks = [a, b].filter(x => x.ok);
  assert.equal(oks.length, 1);
  const bad = [a, b].find(x => !x.ok);
  assert.equal(bad.code, 'in_progress');
  assert.equal(engine.calls.length, 1);
  assert.equal(engine.calls[0].sig.id, id);

  const third = await store.approve(id);
  assert.equal(third.ok, false);
  assert.equal(third.code, 'already_acted');
  assert.equal(engine.calls.length, 1);
  assert.equal(store.get(id).status, 'filled');
  assert.equal(store.get(id).engineStatus, 'PROTECTED');

  // Stays actioned after restart
  const store2 = createPlanStore({ dataDir: dir, engine, now: () => 1700000002000 });
  const again = await store2.approve(id);
  assert.equal(again.code, 'already_acted');
  assert.equal(engine.calls.length, 1);
});

test('expired plans cannot be approved or rejected', async () => {
  let clock = 1700000000000;
  const dir = tmpDir();
  const engine = fakeEngine();
  const store = createPlanStore({ dataDir: dir, engine, now: () => clock });
  const created = await store.createPlan({ signal: signal(), candles: ramp(), settings: { ...settings, expirySeconds: 60 } });
  clock += 61_000;
  const res = await store.approve(created.plan.id);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'expired');
  const rej = await store.reject(created.plan.id);
  assert.equal(rej.ok, false);
  assert.equal(rej.code, 'expired');
  assert.equal(engine.calls.length, 0);
});

test('price moving more than 0.25R asks for confirmation before sending', async () => {
  const dir = tmpDir();
  const engine = fakeEngine();
  let price = 116;
  const store = createPlanStore({
    dataDir: dir, engine, now: () => 1700000000000,
    priceProvider: async () => price,
  });
  const created = await store.createPlan({ signal: signal(), candles: ramp(), settings });
  const p = created.plan;
  // At entry: no confirm needed
  price = p.entryPrice + p.rValue * (PRICE_MOVE_CONFIRM_R + 0.1);
  const moved = await store.approve(p.id);
  assert.equal(moved.ok, false);
  assert.equal(moved.code, 'price_moved');
  assert.equal(moved.needsConfirm, true);
  assert.equal(engine.calls.length, 0);
  assert.equal(store.get(p.id).status, 'pending');

  const confirmed = await store.approve(p.id, { confirmPriceMove: true });
  assert.equal(confirmed.ok, true, confirmed.error);
  assert.equal(engine.calls.length, 1);
});

test('price inside 0.25R approves without confirmation; price failure blocks', async () => {
  const dir = tmpDir();
  const engine = fakeEngine();
  let price = null;
  let fail = false;
  const store = createPlanStore({
    dataDir: dir, engine, now: () => 1700000000000,
    priceProvider: async () => { if (fail) throw new Error('down'); return price; },
  });
  const created = await store.createPlan({ signal: signal(), candles: ramp(), settings });
  price = created.plan.entryPrice + created.plan.rValue * 0.1;
  const ok = await store.approve(created.plan.id);
  assert.equal(ok.ok, true, ok.error);
  assert.equal(engine.calls.length, 1);

  const created2 = await store.createPlan({ signal: signal({ id: 'sig-2' }), candles: ramp(), settings });
  fail = true;
  const out = await store.approve(created2.plan.id);
  assert.equal(out.ok, false);
  assert.equal(out.code, 'price_unavailable');
  assert.equal(engine.calls.length, 1);
  assert.equal(store.get(created2.plan.id).status, 'pending');
});

test('reject closes the plan and blocks a later approve', async () => {
  const dir = tmpDir();
  const engine = fakeEngine();
  const store = createPlanStore({ dataDir: dir, engine, now: () => 1700000000000 });
  const created = await store.createPlan({ signal: signal(), candles: ramp(), settings });
  const rej = await store.reject(created.plan.id, { source: 'telegram' });
  assert.equal(rej.ok, true);
  assert.equal(store.get(created.plan.id).status, 'rejected');
  const ap = await store.approve(created.plan.id);
  assert.equal(ap.code, 'already_acted');
  assert.equal(engine.calls.length, 0);
});

test('failed engine response marks the plan failed and edits the card without buttons', async () => {
  const dir = tmpDir();
  const edits = [];
  const engine = fakeEngine({ id: 'x', status: 'REJECTED', reason: 'drawdown limit', duplicate: false });
  const store = createPlanStore({
    dataDir: dir, engine, now: () => 1700000000000,
    notify: async () => ({ messageId: 99 }),
    editTelegram: async (msgId, text, opts) => { edits.push({ msgId, text, opts }); },
  });
  const created = await store.createPlan({ signal: signal(), candles: ramp(), settings });
  const out = await store.approve(created.plan.id);
  assert.equal(out.ok, true);
  const p = store.get(created.plan.id);
  assert.equal(p.status, 'failed');
  assert.equal(p.engineReason, 'drawdown limit');
  assert.equal(edits.length, 1);
  assert.deepEqual(edits[0].opts.reply_markup, { inline_keyboard: [] });
  assert.match(edits[0].text, /Failed/i);
});

test('manual source uses the manual engine credential', async () => {
  const dir = tmpDir();
  const engine = fakeEngine();
  const store = createPlanStore({ dataDir: dir, engine, now: () => 1700000000000 });
  const created = await store.createPlan({ signal: signal({ source: 'manual' }), candles: ramp(), settings });
  const out = await store.approve(created.plan.id);
  assert.equal(out.ok, true, out.error);
  assert.equal(engine.calls.length, 1);
  assert.equal(engine.calls[0].kind, 'manual');
});

test('awaiting_approval from the engine auto-approves the operator click', async () => {
  const dir = tmpDir();
  const engine = fakeEngine({ id: 'x', status: 'RECEIVED', reason: 'awaiting_approval', duplicate: false });
  const store = createPlanStore({ dataDir: dir, engine, now: () => 1700000000000 });
  const created = await store.createPlan({ signal: signal(), candles: ramp(), settings });
  const out = await store.approve(created.plan.id);
  assert.equal(out.ok, true);
  assert.equal(engine.calls.filter(c => c.kind === 'approve').length, 1);
  assert.equal(engine.calls.find(c => c.kind === 'approve').id, created.plan.id);
});

test('interrupted submission becomes failed on restart and is never retried', async () => {
  const dir = tmpDir();
  const engine = fakeEngine();
  const store = createPlanStore({ dataDir: dir, engine, now: () => 1700000000000 });
  const created = await store.createPlan({ signal: signal(), candles: ramp(), settings });
  const file = store.file;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.plans[0].status = 'approving';
  fs.writeFileSync(file, JSON.stringify(data));
  const store2 = createPlanStore({ dataDir: dir, engine, now: () => 1700000001000 });
  const p = store2.get(created.plan.id);
  assert.equal(p.status, 'failed');
  assert.match(p.error, /interrupted/);
  const again = await store2.approve(created.plan.id);
  assert.equal(again.code, 'already_acted');
  assert.equal(engine.calls.length, 0);
});

test('patchPlan recalcs, keeps the id and cannot edit after action', async () => {
  const dir = tmpDir();
  const store = createPlanStore({ dataDir: dir, now: () => 1700000000000 });
  const created = await store.createPlan({ signal: signal(), candles: ramp(), settings });
  const id = created.plan.id;
  const out = await store.patchPlan(id, { trailEnabled: false, takeProfitPrice: 122, riskPct: 1 }, {});
  assert.equal(out.ok, true, out.error);
  assert.equal(out.plan.id, id);
  assert.equal(out.plan.trailEnabled, false);
  assert.equal(out.plan.targets.length, 1);
  assert.equal(out.plan.status, 'pending');
  assert.equal(store.get(id).targets.length, 1);
  assert.ok(out.plan.qty > created.plan.qty);

  const bad = await store.patchPlan(id, { stop: 200 });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'stop_wrong_side');

  await store.reject(id);
  const after = await store.patchPlan(id, { riskPct: 0.5 });
  assert.equal(after.ok, false);
  assert.equal(after.code, 'not_pending');
});

test('buildEngineSignal maps trail on/off fields for the engine', () => {
  const base = {
    id: 'pl_abc', source: 'trade-signals', venue: 'binance-perp', symbol: 'BTCUSDT', side: 'long',
    entry: { type: 'market' }, entryPrice: 100, stop: 90, createdAt: 123, targets: [{ price: 110 }, { price: 120 }, { price: null }],
    split: [40, 30, 30], trailEnabled: true, trail: { mode: 'atr', atrMult: 1.5, atr: 2 },
  };
  const s = buildEngineSignal(base, 1000);
  assert.equal(s.id, 'pl_abc');
  assert.equal(s.side, 'LONG');
  assert.equal(s.entry.type, 'market');
  assert.equal(s.stop, '90');
  assert.equal(s.expires_at, 61000);
  assert.equal(s.trail, true);
  assert.equal(s.tp1, '110');
  assert.equal(s.tp2, '120');
  assert.deepEqual(s.split, [40, 30, 30]);
  assert.equal(s.trail_atr_mult, '1.5');
  assert.equal(s.trail_atr, '2');

  const off = buildEngineSignal({ ...base, trailEnabled: false, trail: undefined, targets: [{ price: 118 }] }, 1000);
  assert.equal(off.trail, undefined);
  assert.equal(off.take_profit, '118');
  assert.equal(off.tp1, undefined);
});

test('sweepExpired expires old pending plans and leaves actioned ones alone', async () => {
  let clock = 1700000000000;
  const dir = tmpDir();
  const store = createPlanStore({ dataDir: dir, now: () => clock });
  const a = await store.createPlan({ signal: signal({ id: 'a' }), candles: ramp(), settings: { ...settings, expirySeconds: 60 } });
  const b = await store.createPlan({ signal: signal({ id: 'b' }), candles: ramp(), settings: { ...settings, expirySeconds: 60 } });
  await store.reject(b.plan.id);
  clock += 120_000;
  assert.equal(store.sweepExpired(), true);
  assert.equal(store.get(a.plan.id).status, 'expired');
  assert.equal(store.get(b.plan.id).status, 'rejected');
  assert.equal(store.sweepExpired(), false);
});


test('approval card shows engine sizing preview and approval uses fresh preview without sending qty', async () => {
  const dir = tmpDir();
  const notes = [];
  let preview = {
    mode: 'approve_each', will_send: true, ok: true,
    qty: '0.25', notional_usd: '25', risk_usd: '2.5', risk_pct: '0.25', leverage: '0.02',
    equity: '1000', entry_ref: '116', stop_distance: '10', code: null, reason: null,
  };
  const engine = fakeEngine(undefined, () => preview);
  const store = createPlanStore({
    dataDir: dir, engine, now: () => 1700000000000,
    notify: async (text, opts) => { notes.push({ text, opts }); return { messageId: 55 }; },
  });
  const created = await store.createPlan({ signal: signal(), candles: ramp(), settings });
  assert.equal(created.ok, true, created.error);
  assert.equal(created.plan.enginePreview.ok, true);
  assert.equal(created.plan.enginePreview.qty, '0.25');
  assert.equal(created.plan.enginePreview.risk_usd, '2.5');
  assert.match(notes[0].text, /Engine sizing: Qty 0\.25/);
  assert.match(notes[0].text, /Risk 2\.5 \(0\.25%\)/);
  assert.match(notes[0].text, /Engine mode: <b>APPROVE_EACH<\/b> — approval will send an order/);
  assert.equal(engine.previews[0].id, created.plan.id);

  preview = { ...preview, qty: '0.2', risk_usd: '2.0' };
  const refreshed = await store.refreshPreview(created.plan.id);
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.plan.enginePreview.qty, '0.2');
  assert.equal(store.get(created.plan.id).enginePreview.qty, '0.2');

  preview = { ...preview, qty: '0.21' };
  const beforeApprove = engine.previews.length;
  const out = await store.approve(created.plan.id);
  assert.equal(out.ok, true, out.error);
  assert.equal(engine.previews.length, beforeApprove + 1, 'approve refreshes the engine preview');
  assert.equal(engine.calls[0].sig.qty, undefined, 'approval sends levels only; the engine sizes the order');
  const finalPlan = store.get(created.plan.id);
  assert.equal(finalPlan.enginePreview.qty, '0.21');
  assert.equal(finalPlan.submittedQty, '0.4');
  assert.match(store.formatPlanCard(finalPlan), /Engine submitted qty: <b>0\.4<\/b>/);
});

test('approval card warns when engine source is shadow/paper and shows engine rejection', async () => {
  const dir = tmpDir();
  const notes = [];
  const engine = fakeEngine(undefined, (sig, base) => sig.id && base && {
    ...base, mode: 'shadow', will_send: false, ok: true, qty: '0.5', risk_usd: '1.25', risk_pct: '0.125',
  });
  const store = createPlanStore({
    dataDir: dir, engine, now: () => 1700000000000,
    notify: async (text, opts) => { notes.push({ text, opts }); return { messageId: 56 }; },
  });
  const created = await store.createPlan({ signal: signal({ id: 'sig-shadow' }), candles: ramp(), settings });
  assert.equal(created.plan.enginePreview.mode, 'shadow');
  assert.match(notes[0].text, /approving records the plan but sends NO order/);

  const rejEngine = fakeEngine(undefined, () => ({
    mode: 'auto', will_send: true, ok: false, qty: null, notional_usd: null, risk_usd: null,
    risk_pct: null, leverage: null, equity: null, code: 'max_open', reason: 'max open trades reached', rule: 5,
  }));
  const store2 = createPlanStore({ dataDir: dir, engine: rejEngine, now: () => 1700000000000 });
  const rej = await store2.createPlan({ signal: signal({ id: 'sig-rej' }), candles: ramp(), settings });
  assert.equal(rej.plan.enginePreview.ok, false);
  assert.equal(rej.plan.enginePreview.code, 'max_open');
  const card = store2.formatPlanCard(rej.plan);
  assert.match(card, /Engine preview: AUTO · max_open/);
  assert.match(card, /max open trades reached/);
  assert.match(card, /Planner estimate: Qty/);
});
