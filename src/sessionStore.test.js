'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionStore, strategyMatches } = require('./sessionStore');

function ramp(n = 80, start = 100, step = 0.2) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = start + i * step;
    const c = o + step;
    out.push({ t: i * 15 * 60000, o, h: c + 0.2, l: o - 0.2, c, v: 100 });
  }
  return out;
}
const CANDLES = ramp();
const mkDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-sess-'));

function baseCfg(over = {}) {
  return {
    strategy: 'lab:ema_cross_simple', symbol: 'SOLUSDT', timeframe: '15m',
    durationMinutes: 30, mode: 'paper', riskPct: 0.25, leverage: 2,
    equity: 1000, maxTrades: 5, maxSessionLossPct: 1, cooldownMinutes: 0,
    ...over,
  };
}
const signal = (over = {}) => ({
  id: 'sig-1', source: 'strategy:ema_cross_simple', symbol: 'SOLUSDT', side: 'long',
  timeframe: '15m', price: '116', reasons: ['EMA cross'], ...over,
});

function setup(opts = {}) {
  const dir = opts.dir || mkDir();
  let t = opts.start || 1700000000000;
  const clock = { advance(ms) { t += ms; }, set(v) { t = v; }, now: () => t };
  const store = createSessionStore({
    dataDir: dir,
    now: () => t,
    plans: opts.plans,
    engine: opts.engine,
    getCandles: opts.getCandles || (async () => CANDLES),
    priceProvider: opts.priceProvider,
    autoEligibility: opts.autoEligibility,
    tradeGuard: opts.tradeGuard,
    notify: opts.notify,
  });
  return { store, clock, dir };
}

test('strategyMatches understands lab strategy names, sources and families', () => {
  assert.equal(strategyMatches({ strategy: 'lab:ema_cross_simple' }, { source: 'strategy:ema_cross_simple' }), true);
  assert.equal(strategyMatches({ strategy: 'ema_cross_simple' }, { source: 'strategy:ema_cross_simple' }), true);
  assert.equal(strategyMatches({ strategy: 'lab/examples/ema_cross_simple.py' }, { source: 'strategy:ema_cross_simple' }), true);
  assert.equal(strategyMatches({ strategy: 'pattern' }, { source: 'pattern-scanner' }), true);
  assert.equal(strategyMatches({ strategy: 'scanner' }, { source: 'signal-scanner', category: 'signal-scanner' }), true);
  assert.equal(strategyMatches({ strategy: 'trade-signals' }, { source: 'nexus-ta', category: 'trade-signals' }), true);
  assert.equal(strategyMatches({ strategy: 'ema_cross_simple' }, { source: 'strategy:other' }), false);
  assert.equal(strategyMatches({ strategy: 'pattern' }, { source: 'strategy:ema_cross_simple' }), false);
});

test('create validates config and auto mode requires eligibility', async () => {
  const { store } = setup();
  let out = await store.create({});
  assert.equal(out.ok, false);
  assert.equal(out.code, 'bad_config');

  out = await store.create(baseCfg({ mode: 'auto' }));
  assert.equal(out.ok, false);
  assert.equal(out.code, 'auto_not_eligible');
  assert.match(out.error, /auto mode requires/i);

  out = await store.create(baseCfg({ mode: 'weird' }));
  assert.equal(out.ok, false);

  let checked = null;
  const auto = setup({ autoEligibility: async (cfg) => { checked = cfg; return { ok: true }; } }).store;
  const ok = await auto.create(baseCfg({ mode: 'auto' }));
  assert.equal(ok.ok, true);
  assert.equal(ok.session.mode, 'auto');
  assert.equal(ok.session.status, 'running');
  assert.equal(ok.session.durationMinutes, 30);
});

test('paper session opens one trade, simulates TP1/TP2/trail and survives limits', async () => {
  const { store, clock } = setup();
  const created = await store.create(baseCfg());
  const id = created.session.id;

  let out = await store.ingestSignal(id, signal({ price: undefined }), { candles: CANDLES });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.status, 'open');
  const trade = out.session.trades[0];
  assert.equal(trade.entry, 116);
  assert.ok(trade.stopPrice < 116);
  assert.ok(trade.tp1 > 116 && trade.tp2 > trade.tp1);
  assert.equal(trade.remainingQty, trade.qty);

  // Duplicate and symbol-busy protections.
  out = await store.ingestSignal(id, signal(), { candles: CANDLES });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'duplicate_signal');
  out = await store.ingestSignal(id, signal({ id: 'sig-2' }), { candles: CANDLES });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'symbol_busy');

  // TP1 then TP2 then trailing stop on a remaining runner.
  await store.tickSession(id, { prices: { SOLUSDT: 130 } });
  let s = store.get(id);
  assert.equal(s.trades[0].tp1Done, true);
  assert.equal(s.trades[0].tp2Done, false);
  assert.equal(s.trades[0].stopPrice, trade.entry); // break-even after TP1
  const tp2 = s.trades[0].tp2;
  await store.tickSession(id, { prices: { SOLUSDT: tp2 + 1 } });
  s = store.get(id);
  assert.equal(s.trades[0].tp2Done, true);
  assert.ok(s.trades[0].remainingQty > 0);
  assert.ok(s.trades[0].realizedPnl > 0);
  // Price drops to hit the trailing stop; runner exits.
  await store.tickSession(id, { prices: { SOLUSDT: tp2 - 20 } });
  s = store.get(id);
  assert.equal(s.trades[0].status, 'closed');
  assert.match(s.trades[0].exitReason, /stop/);

  // Session ends at exactly its duration.
  clock.advance(30 * 60000);
  s = store.get(id);
  assert.equal(s.status, 'ended');
  assert.equal(s.endReason, 'time');
  assert.equal(s.timeLeftMs, 0);
});

test('paper PnL, results and loss limits include fees and slippage', async () => {
  const { store } = setup();
  const id = (await store.create(baseCfg({ feeRate: 0.001, slippageRate: 0.001 }))).session.id;
  let out = await store.ingestSignal(id, signal(), { candles: CANDLES });
  assert.equal(out.ok, true, out.error);
  const t = out.session.trades[0];
  const expectedEntryCost = t.entry * 0.002 * t.qty;
  assert.ok(expectedEntryCost > 0);
  assert.ok(Math.abs(t.realizedPnl + expectedEntryCost) < 1e-6);
  assert.ok(Math.abs(t.fees - expectedEntryCost) < 1e-6);
  // Full TP (trail disabled) nets gross minus entry and exit costs.
  const id2 = (await store.create(baseCfg({ trail: false, feeRate: 0.001, slippageRate: 0.001, maxTrades: 5 }))).session.id;
  out = await store.ingestSignal(id2, signal({ id: 'sig-fee' }), { candles: CANDLES });
  const t2 = out.session.trades[0];
  const tp = t2.tp1;
  await store.tickSession(id2, { prices: { SOLUSDT: tp } });
  const closed = store.get(id2).trades[0];
  assert.equal(closed.status, 'closed');
  const gross = (tp - closed.entry) * closed.qty;
  const fees = closed.entry * 0.002 * closed.qty + tp * 0.002 * closed.qty;
  assert.ok(Math.abs(closed.pnl - (gross - fees)) < 1e-5, `${closed.pnl} vs ${gross - fees}`);
  assert.ok(closed.pnl < gross);
});

test('time, trade and loss limits end a session and never allow extra entries', async () => {
  // Pause/resume keeps remaining time.
  {
    const { store, clock } = setup();
    const id = (await store.create(baseCfg({ durationMinutes: 30 }))).session.id;
    clock.advance(10 * 60000);
    let out = store.pause(id);
    assert.equal(out.ok, true);
    assert.equal(out.session.status, 'paused');
    const remaining = out.session.timeLeftMs;
    assert.ok(remaining > 19 * 60000 && remaining <= 20 * 60000);
    clock.advance(60 * 60000); // wall clock moves while paused
    assert.equal(store.get(id).status, 'paused');
    out = store.resume(id);
    assert.equal(out.ok, true);
    assert.equal(out.session.status, 'running');
    assert.ok(out.session.timeLeftMs > 19 * 60000);
    clock.advance(20 * 60000 + 1);
    assert.equal(store.get(id).status, 'ended');
    assert.equal(store.get(id).endReason, 'time');
    const late = await store.ingestSignal(id, signal({ id: 'late' }), { candles: CANDLES });
    assert.equal(late.ok, false);
    assert.equal(late.code, 'ended');
  }

  // Trade limit: 1 trade max; close it, then no second entry.
  {
    const { store } = setup();
    const id = (await store.create(baseCfg({ maxTrades: 1 }))).session.id;
    let out = await store.ingestSignal(id, signal(), { candles: CANDLES });
    assert.equal(out.ok, true);
    // Stop out then try a new signal.
    await store.tickSession(id, { prices: { SOLUSDT: 100 } });
    const s = store.get(id);
    assert.equal(s.trades[0].status, 'closed');
    assert.equal(s.status, 'ended');
    assert.equal(s.endReason, 'trade_limit');
    out = await store.ingestSignal(id, signal({ id: 'sig-2' }), { candles: CANDLES });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'ended');
  }

  // Loss limit ends on stop loss.
  {
    const { store } = setup();
    const id = (await store.create(baseCfg({ maxSessionLossPct: 0.2 }))).session.id;
    await store.ingestSignal(id, signal(), { candles: CANDLES });
    await store.tickSession(id, { prices: { SOLUSDT: 100 } }); // stop hit, loss ~0.25%
    const s = store.get(id);
    assert.equal(s.status, 'ended');
    assert.equal(s.endReason, 'loss_limit');
  }

  // Cooldown blocks immediate second entry after a closed trade.
  {
    const { store, clock } = setup();
    const id = (await store.create(baseCfg({ maxTrades: 5, cooldownMinutes: 10 }))).session.id;
    await store.ingestSignal(id, signal(), { candles: CANDLES });
    await store.tickSession(id, { prices: { SOLUSDT: 100 } });
    const s = store.get(id);
    assert.equal(s.trades[0].status, 'closed');
    let out = await store.ingestSignal(id, signal({ id: 'sig-2' }), { candles: CANDLES });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'cooldown');
    clock.advance(10 * 60000);
    out = await store.ingestSignal(id, signal({ id: 'sig-2' }), { candles: CANDLES });
    assert.equal(out.ok, true, out.error);
  }
});

test('session persists across restart and still ends on time without exceeding limits', async () => {
  const dir = mkDir();
  const start = 1700000000000;
  const first = setup({ dir, start });
  const id = (await first.store.create(baseCfg({ durationMinutes: 30, maxTrades: 2 }))).session.id;
  await first.store.ingestSignal(id, signal(), { candles: CANDLES });
  const remaining = first.store.get(id).timeLeftMs;
  assert.ok(remaining > 29 * 60000);

  // Restart 20 minutes later on the same data directory.
  const later = start + 20 * 60000;
  const second = setup({ dir, start: later });
  let s = second.store.get(id);
  assert.equal(s.status, 'running');
  assert.equal(s.trades.length, 1);
  assert.ok(s.timeLeftMs > 9 * 60000 && s.timeLeftMs <= 10 * 60000);
  // Duplicate signal after restart is still rejected.
  let out = await second.store.ingestSignal(id, signal(), { candles: CANDLES });
  assert.equal(out.ok, false);
  // Restart again 15 minutes later: ended by time, no new entry.
  const third = setup({ dir, start: later + 15 * 60000 });
  s = third.store.get(id);
  assert.equal(s.status, 'ended');
  assert.equal(s.endReason, 'time');
  out = await third.store.ingestSignal(id, signal({ id: 'late' }), { candles: CANDLES });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'ended');
});

test('ending a session leaves open trades alone unless Close all is chosen', async () => {
  const { store, clock } = setup();
  const id = (await store.create(baseCfg({ durationMinutes: 30 }))).session.id;
  await store.ingestSignal(id, signal(), { candles: CANDLES });
  const out = await store.stop(id, {});
  assert.equal(out.ok, true);
  assert.equal(out.session.status, 'ended');
  assert.equal(out.session.trades[0].status, 'open');
  // Open trade still managed after the session ends.
  const tp2 = out.session.trades[0].tp2;
  await store.tickSession(id, { prices: { SOLUSDT: tp2 + 1 } });
  assert.equal(store.get(id).trades[0].tp2Done, true);

  const id2 = (await store.create(baseCfg({ durationMinutes: 30 }))).session.id;
  await store.ingestSignal(id2, signal({ id: 'sig-b' }), { candles: CANDLES });
  clock.advance(60000);
  const closed = await store.stop(id2, { closeAll: true });
  assert.equal(closed.session.trades[0].status, 'closed');
  assert.equal(closed.session.trades[0].exitReason, 'close_all');
});

test('approve_each creates plans, never opens before approval, and cancels pending plans on stop', async () => {
  const created = [];
  const rejected = [];
  const plan = {
    id: 'plan-1', status: 'pending', entryPrice: 116, stop: 110,
    targets: [{ price: 122 }, { price: 128 }], split: [40, 30, 30],
    trailEnabled: true, qty: 0.2, source: 'strategy:ema_cross_simple',
  };
  const plans = {
    async createPlan(args) {
      created.push(args);
      return { ok: true, plan: { ...plan, id: `plan-${created.length}` } };
    },
    get(id) { return this._status && this._status[id] ? { ...plan, id, status: this._status[id] } : null; },
    async reject(id) { rejected.push(id); return { ok: true }; },
    _status: {},
  };
  const { store } = setup({ plans });
  const id = (await store.create(baseCfg({ mode: 'approve_each' }))).session.id;
  let out = await store.ingestSignal(id, signal(), { candles: CANDLES });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.status, 'pending_plan');
  assert.equal(created.length, 1);
  assert.equal(store.get(id).trades[0].status, 'pending_plan');

  // Plan approved and filled later → trade opens.
  plans._status['plan-1'] = 'filled';
  await store.tickSession(id, {});
  let s = store.get(id);
  assert.equal(s.trades[0].status, 'open');

  // Second signal while first is open is symbol-busy.
  out = await store.ingestSignal(id, signal({ id: 'sig-2' }), { candles: CANDLES });
  assert.equal(out.code, 'symbol_busy');

  // Pending plan is rejected if the session is stopped before approval.
  await store.tickSession(id, { prices: { SOLUSDT: 140 } });
  // (TP hit/closed is fine; ensure symbol slot free)
  const id2 = (await store.create(baseCfg({ mode: 'approve_each' }))).session.id;
  out = await store.ingestSignal(id2, signal({ id: 'sig-b' }), { candles: CANDLES });
  assert.equal(out.ok, true, out.error);
  await store.stop(id2, {});
  assert.ok(rejected.length >= 1);
  assert.equal(store.get(id2).trades[0].status, 'cancelled');
});

test('auto mode submits to the engine, syncs results, and global halt stops sessions', async () => {
  const submitted = [];
  let halted = false;
  let engineStatus = 'PROTECTED';
  let realized = 0;
  const engine = {
    async submitSignal(sig) {
      submitted.push(sig);
      return { id: sig.id, status: engineStatus, qty: '0.1', reason: null };
    },
    async health() { return { status: 'ok', halted }; },
    async status() {
      return {
        halted,
        trades: submitted.map((sig, i) => ({
          id: sig.id, status: engineStatus, avg_fill_price: 116, filled_qty: 0.1,
          realized_pnl: realized, reason: engineStatus === 'CLOSED' ? 'trail_stop' : null,
        })),
      };
    },
  };
  const { store } = setup({ engine, autoEligibility: async () => ({ ok: true }) });
  const id = (await store.create(baseCfg({ mode: 'auto' }))).session.id;
  let out = await store.ingestSignal(id, signal(), { candles: CANDLES });
  assert.equal(out.ok, true, out.error);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].symbol, 'SOLUSDT');
  assert.equal(store.get(id).trades[0].status, 'open');

  engineStatus = 'TP1_DONE';
  await store.tickSession(id, {});
  assert.equal(store.get(id).trades[0].engineStatus, 'TP1_DONE');
  engineStatus = 'CLOSED';
  realized = 2.5;
  await store.tickSession(id, {});
  const s = store.get(id);
  assert.equal(s.trades[0].status, 'closed');
  assert.equal(s.trades[0].pnl, 2.5);

  // approve_each trades also sync tiered results from the engine once approved.
  const plan = {
    id: 'plan-sync-1', status: 'pending', entryPrice: 116, stop: 110,
    targets: [{ price: 122 }, { price: 128 }], split: [40, 30, 30],
    trailEnabled: true, qty: 0.2, source: 'strategy:ema_cross_simple',
  };
  const plans = {
    async createPlan() { return { ok: true, plan: { ...plan } }; },
    get() { return { ...plan, status: planStatus }; },
    async reject() { return { ok: true }; },
  };
  let planStatus = 'pending';
  const engine2 = {
    async status() {
      return { halted: false, trades: [{
        id: 'plan-sync-1', status: 'CLOSED', avg_fill_price: '116', filled_qty: '0.2',
        realized_pnl: '1.75', exit_price: '125', stop: '116', closed_at: 1700000100000,
        reason: 'trail_stop', exit: { tp1_filled_at: 1, tp1_qty: '0.08', tp2_filled_at: 2, tp2_qty: '0.06' },
      }] };
    },
  };
  const s3 = setup({ plans, engine: engine2 });
  const id3 = (await s3.store.create(baseCfg({ mode: 'approve_each' }))).session.id;
  out = await s3.store.ingestSignal(id3, signal({ id: 'sig-plan' }), { candles: CANDLES });
  assert.equal(out.ok, true, out.error);
  planStatus = 'filled';
  await s3.store.tickSession(id3, {});
  const st3 = s3.store.get(id3);
  assert.equal(st3.trades[0].status, 'closed');
  assert.equal(st3.trades[0].pnl, 1.75);
  assert.equal(st3.trades[0].engineStatus, 'CLOSED');
  assert.equal(st3.trades[0].exitReason, 'trail_stop');

  // Engine kill switch ends a running session on the next tick.
  await store.resume(id);
  halted = true;
  await store.tickSession(id, {});
  assert.equal(store.get(id).status, 'ended');
  assert.equal(store.get(id).endReason, 'engine_halted');
});

test('hub records route to matching running sessions and trade guard blocks new entries', async () => {
  const { store } = setup({ tradeGuard: async () => ({ blocked: true, reason: 'High-impact event CPI' }) });
  const id = (await store.create(baseCfg())).session.id;
  let out = await store.onRecord({ id: 'hub-1', source: 'strategy:ema_cross_simple', symbol: 'SOLUSDT', side: 'long', timeframe: '15m', price: '116' }, { candles: CANDLES });
  assert.equal(out.length, 1);
  assert.equal(out[0].code, 'high_impact_event');
  assert.equal(store.get(id).status, 'running');
  assert.equal(store.get(id).trades.length, 0);

  // Non-matching records are ignored.
  out = await store.onRecord({ id: 'hub-2', source: 'signal-scanner', symbol: 'BTCUSDT', side: 'short', timeframe: '1h' }, { candles: CANDLES });
  assert.equal(out.length, 0);
});
