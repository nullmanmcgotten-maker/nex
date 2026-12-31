'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scoreSignal } = require('../lib/score');
const { createJournal } = require('../lib/journal');
const { createOutcomeStore, trackOutcomes, levelsFor } = require('../lib/outcomes');
const { createSignalsAgent, planToken } = require('../bots/signals');
const { createTradeAgent, cardText, cardButtons } = require('../bots/trade');
const { createRemindersAgent } = require('../bots/reminders');
const { createRuntime } = require('../lib/runtime');
const { createBus } = require('../lib/bus');

const OWNER = '42';
function tmpDir(prefix = 'agents-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function fakeBot() {
  const sent = [];
  const calls = [];
  return {
    sent, calls,
    async send(chatId, text, extra = {}) { sent.push({ chatId, text, extra }); return { message_id: sent.length }; },
    async call(method, payload) { calls.push({ method, payload }); return true; },
    async poll() {},
  };
}
function memJournal(rows = []) {
  const list = [...rows];
  const ids = new Set(list.map(r => r.id));
  return {
    rows: list,
    has: id => ids.has(id),
    add(row) { list.push(row); ids.add(row.id); },
  };
}
function candlesFor(createdAt, after = []) {
  const pre = [];
  for (let i = 20; i >= 1; i--) pre.push({ t: createdAt - i * 3600_000, o: 100, h: 101, l: 99, c: 100 });
  return [...pre, ...after.map(c => ({ o: 100, ...c }))];
}

test('score uses recorded source/setup outcomes instead of starting Telegram calls at B', () => {
  const sig = { id: 'telegram:-100:1', source: 'telegram:-100', symbol: 'BTCUSDT', side: 'long', timeframe: '15m', createdAt: 1000, setup: 'call' };
  const noHistory = scoreSignal(sig, [], { outcomes: [] });
  assert.equal(noHistory.grade, 'C');
  assert.equal(noHistory.tier, 'C');
  assert.ok(noHistory.score < 50);

  const many = (n, r) => Array.from({ length: n }, () => ({ source: 'telegram:-100', setup: 'call', r }));
  const gradeB = scoreSignal(sig, [], { outcomes: many(30, 1.5) });
  assert.equal(gradeB.grade, 'B');
  assert.equal(gradeB.tier, 'B');
  assert.equal(gradeB.n, 30);

  const gradeA = scoreSignal(sig, [], { outcomes: many(100, 1.5) });
  assert.equal(gradeA.grade, 'A');
  assert.equal(gradeA.tier, 'A');

  // The same chat's other setup is graded separately.
  const otherSetup = scoreSignal({ ...sig, setup: 'breakout' }, [], { outcomes: many(100, 1.5) });
  assert.equal(otherSetup.grade, 'C');
  assert.equal(otherSetup.tier, 'C');

  // Any number of Telegram groups count as one voice; scanner setups still add confluence.
  const recent = [
    { id: 'telegram:-200:2', source: 'telegram:-200', symbol: 'BTCUSDT', side: 'long', timeframe: '15m', createdAt: 1010 },
    { id: 'telegram:-300:3', source: 'telegram:-300', symbol: 'BTCUSDT', side: 'long', timeframe: '15m', createdAt: 1020 },
    { id: 'scanner:BTCUSDT:15m:ema:1', source: 'signal-scanner', symbol: 'BTCUSDT', side: 'long', timeframe: '15m', createdAt: 1030 },
  ];
  const withConfluence = scoreSignal(sig, recent, { outcomes: [] });
  assert.equal(withConfluence.agree, 1, 'only the distinct scanner setup counts, not the other Telegram groups');
});

test('level extraction and outcome tracking follow entry fill, tiered exits, break-even and real fees', async () => {
  const dir = tmpDir('outcomes-');
  const created = 1_700_000_000_000;
  const row = {
    id: 'sig-1', symbol: 'BTCUSDT', side: 'long', timeframe: '1h', source: 'signal-scanner',
    setup: 'ema', entry: '100', stop: '95', targets: ['105', '110'], createdAt: created, tier: 'B',
  };
  const lv = levelsFor(row, candlesFor(created));
  assert.equal(lv.entry, 100);
  assert.equal(lv.stop, 95);
  assert.equal(lv.target, 105);
  assert.equal(lv.rewardR, 1);
  assert.equal(lv.entryType, 'market');
  assert.equal(lv.exitPlan, 'tiered');
  assert.deepEqual(lv.split, [40, 30, 30]);
  assert.equal(lv.be, 100.2, 'fee-aware break-even at 2 x (fee+slippage)');
  assert.equal(lv.feeRate, 0.0005);
  assert.equal(lv.slippageRate, 0.0005);

  // Full tiered plan: TP1 40% at 105, TP2 30% at 110, runner 30% trails at 107.
  // ATR from pre-candles is 2 -> trail distance 2 * 1.5 = 3.
  {
    const journal = memJournal([row]);
    const outcomes = createOutcomeStore(path.join(dir, 'o1.jsonl'));
    const candles = candlesFor(created, [
      { t: created + 1 * 3600_000, h: 106, l: 101, c: 105 },
      { t: created + 2 * 3600_000, h: 111, l: 101, c: 110 },
      { t: created + 3 * 3600_000, h: 108, l: 106, c: 106 },
    ]);
    const res = await trackOutcomes({ journal, outcomes, candlesFor: async () => ({ ok: true, candles }), now: () => created + 4 * 3600_000 });
    assert.equal(res.resolved, 1);
    const o = outcomes.get('sig-1');
    assert.equal(o.filled, true);
    assert.equal(o.exit, 'trail_stop');
    assert.deepEqual(o.exits.map(x => x.reason), ['tp1', 'tp2', 'trail_stop']);
    assert.deepEqual(o.exits.map(x => x.pct), [40, 30, 30]);
    // Gross: 0.4*1R + 0.3*2R + 0.3*(7/5)R = 1.42R.
    // Fees: entry 100*0.001/5 = 0.02R, exits (105*.4 + 110*.3 + 107*.3)*0.001/5 = 0.02142R.
    assert.ok(Math.abs(o.feesR - 0.04142) < 1e-6, `feesR=${o.feesR}`);
    assert.ok(Math.abs(o.r - 1.3786) < 1e-4, `r=${o.r}`);
    assert.equal(o.tier, 'B');
  }
  // TP1 then fee-aware break-even on the remaining 60%.
  {
    const journal = memJournal([row]);
    const outcomes = createOutcomeStore(path.join(dir, 'o1b.jsonl'));
    const candles = candlesFor(created, [
      { t: created + 1 * 3600_000, h: 106, l: 101, c: 105 },
      { t: created + 2 * 3600_000, h: 104, l: 100, c: 100.1 },
    ]);
    const res = await trackOutcomes({ journal, outcomes, candlesFor: async () => ({ ok: true, candles }), now: () => created + 3 * 3600_000 });
    assert.equal(res.resolved, 1);
    const o = outcomes.get('sig-1');
    assert.equal(o.exit, 'break_even');
    assert.deepEqual(o.exits.map(x => x.reason), ['tp1', 'break_even']);
    assert.ok(Math.abs(o.exits[1].price - 100.2) < 1e-9);
    assert.equal(o.filled, true);
  }
  // Stop touched in the same candle as the target: conservative stop-first.
  {
    const journal = memJournal([row]);
    const outcomes = createOutcomeStore(path.join(dir, 'o2.jsonl'));
    const candles = candlesFor(created, [{ t: created + 1 * 3600_000, h: 106, l: 94, c: 104 }]);
    const res = await trackOutcomes({ journal, outcomes, candlesFor: async () => ({ ok: true, candles }), now: () => created + 2 * 3600_000 });
    assert.equal(res.resolved, 1);
    assert.equal(outcomes.get('sig-1').exit, 'stop');
    // -1R gross minus entry 0.02R and exit 95*0.001/5 = 0.019R.
    assert.ok(Math.abs(outcomes.get('sig-1').r - (-1.039)) < 1e-6, `r=${outcomes.get('sig-1').r}`);
  }
  // No hit and older than max age: mark to last close with real exit fees.
  {
    const journal = memJournal([row]);
    const outcomes = createOutcomeStore(path.join(dir, 'o3.jsonl'));
    const candles = candlesFor(created, [{ t: created + 3600_000, h: 103, l: 98, c: 101 }]);
    const res = await trackOutcomes({ journal, outcomes, candlesFor: async () => ({ ok: true, candles }), now: () => created + 8 * 86400_000 });
    assert.equal(res.resolved, 1);
    const o = outcomes.get('sig-1');
    assert.equal(o.exit, 'expired');
    // (101-100)/5 = 0.2R gross minus 0.02R entry and 101*0.001/5 = 0.0202R exit.
    assert.ok(Math.abs(o.r - 0.1598) < 1e-4, `r=${o.r}`);
  }
  // Stored outcomes persist across restart and are not re-resolved.
  {
    const file = path.join(dir, 'persist.jsonl');
    const a = createOutcomeStore(file);
    assert.equal(a.add({ id: 'x', r: 1 }), true);
    assert.equal(a.add({ id: 'x', r: 2 }), false);
    const b = createOutcomeStore(file);
    assert.equal(b.rows.length, 1);
    assert.equal(b.get('x').r, 1);
  }
});

test('outcome tracker requires limit entry fill and charges plan fee/slippage rates', async () => {
  const dir = tmpDir('outcomes-fill-');
  const created = 1_700_000_000_000;
  const base = {
    symbol: 'BTCUSDT', side: 'long', timeframe: '1h', source: 'telegram:-1', setup: 'call',
    entry: '100', stop: '95', targets: ['110'], exitPlan: 'single', takeProfit: '110',
    createdAt: created, tier: 'B',
  };
  // Limit entry never traded (low stays above 100) even though the target prints.
  {
    const journal = memJournal([{ ...base, id: 'unfilled-1' }]);
    const outcomes = createOutcomeStore(path.join(dir, 'u1.jsonl'));
    const candles = candlesFor(created, [{ t: created + 3600_000, h: 112, l: 101, c: 111 }]);
    const res = await trackOutcomes({ journal, outcomes, candlesFor: async () => ({ ok: true, candles }), now: () => created + 8 * 86400_000 });
    assert.equal(res.resolved, 1);
    const o = outcomes.get('unfilled-1');
    assert.equal(o.filled, false);
    assert.equal(o.exit, 'unfilled');
    assert.equal(o.r, 0);
    assert.equal(o.feesR, 0);
    assert.equal(o.costR, 0);
    assert.deepEqual(o.exits, []);
  }
  // Limit fills on a later retrace, then the single target pays with real costs.
  {
    const journal = memJournal([{ ...base, id: 'filled-1' }]);
    const outcomes = createOutcomeStore(path.join(dir, 'u2.jsonl'));
    const candles = candlesFor(created, [
      { t: created + 1 * 3600_000, h: 112, l: 101, c: 111 },
      { t: created + 2 * 3600_000, h: 102, l: 99, c: 102 },
      { t: created + 3 * 3600_000, h: 111, l: 101, c: 110 },
    ]);
    const res = await trackOutcomes({ journal, outcomes, candlesFor: async () => ({ ok: true, candles }), now: () => created + 4 * 3600_000 });
    assert.equal(res.resolved, 1);
    const o = outcomes.get('filled-1');
    assert.equal(o.filled, true);
    assert.equal(o.entryType, 'limit');
    assert.equal(o.exit, 'tp');
    assert.equal(o.exits[0].price, 110);
    // 2R gross minus entry 0.02R and exit 110*0.001/5 = 0.022R -> 1.958R (not flat 0.05R).
    assert.ok(Math.abs(o.r - 1.958) < 1e-4, `r=${o.r}`);
    assert.ok(Math.abs(o.feesR - 0.042) < 1e-6, `feesR=${o.feesR}`);
  }
  // Custom fee/slippage rates are honoured (and unfilled signals do not enter grades).
  {
    const journal = memJournal([{ ...base, id: 'custom-1', feeRate: 0.001, slippageRate: 0 }]);
    const outcomes = createOutcomeStore(path.join(dir, 'u3.jsonl'));
    const candles = candlesFor(created, [
      { t: created + 1 * 3600_000, h: 102, l: 99, c: 101 },
      { t: created + 2 * 3600_000, h: 111, l: 101, c: 110 },
    ]);
    await trackOutcomes({ journal, outcomes, candlesFor: async () => ({ ok: true, candles }), now: () => created + 3 * 3600_000 });
    const o = outcomes.get('custom-1');
    assert.equal(o.feeRate, 0.001);
    assert.equal(o.slippageRate, 0);
    // 2R minus entry 100*0.001/5=0.02R and exit 110*0.001/5=0.022R.
    assert.ok(Math.abs(o.r - 1.958) < 1e-4, `r=${o.r}`);
    const { gradeOf } = require('../lib/confidence');
    const rows = [
      { source: 'telegram:-1', setup: 'call', exit: 'tp', filled: true, r: 2 },
      { source: 'telegram:-1', setup: 'call', exit: 'tp', filled: true, r: 1 },
      { source: 'telegram:-1', setup: 'call', exit: 'unfilled', filled: false, r: 0 },
    ];
    const g = gradeOf(rows, 'telegram:-1', 'call');
    assert.equal(g.n, 2, 'unfilled limit signals are not trades in the grade');
    assert.equal(g.mean, 1.5);
  }
});

test('signals agent starts new Telegram groups at C, grades proven sources, and wires Plan this trade', async () => {
  const now = 1_700_000_000_000;
  const baseSig = {
    id: 'telegram:-100:7', type: 'signal', source: 'telegram:-100', symbol: 'BTCUSDT',
    side: 'long', timeframe: '15m', price: '100', entry: '100', stop: '95', targets: ['105', '110'],
    setup: 'call', reasons: ['Telegram long call'], createdAt: now - 1000, expiresAt: now + 60_000,
  };
  // No history -> C -> digest, not an immediate alert.
  {
    const journal = memJournal();
    const bot = fakeBot();
    const created = [];
    const agent = createSignalsAgent({
      nexus: { signals: async () => ({ ok: true, signals: [baseSig] }), createPlan: async (b) => { created.push(b); return { ok: true, plan: { id: 'pl_1' } }; } },
      bot, journal, chatId: OWNER, outcomes: { rows: [] }, now: () => now, startedAt: now - 1000,
    });
    await agent.tick();
    assert.equal(bot.sent.length, 0);
    assert.equal(journal.rows[0].tier, 'C');
    await agent.flushDigest();
    assert.equal(bot.sent.length, 1);
    assert.match(bot.sent[0].text, /Lower-score signals/);
  }
  // 30 positive outcomes -> B alert with a Plan this trade button.
  {
    const journal = memJournal();
    const bot = fakeBot();
    const created = [];
    const outcomes = { rows: Array.from({ length: 30 }, () => ({ source: 'telegram:-100', setup: 'call', r: 1.5 })) };
    const agent = createSignalsAgent({
      nexus: {
        signals: async () => ({ ok: true, signals: [baseSig] }),
        createPlan: async (b) => { created.push(b); return { ok: true, plan: { id: 'pl_1', enginePreview: { mode: 'shadow', will_send: false } } }; },
      },
      bot, journal, chatId: OWNER, outcomes, now: () => now, startedAt: now - 1000,
    });
    await agent.tick();
    assert.equal(journal.rows[0].tier, 'B');
    assert.equal(bot.sent.length, 1);
    const cb = bot.sent[0].extra.reply_markup.inline_keyboard[0][0].callback_data;
    assert.equal(cb, `plan:${planToken(baseSig.id)}`);

    // Non-owner taps do nothing.
    const denied = await agent.onUpdate({ callback_query: { id: 'q0', from: { id: 99 }, data: cb } });
    assert.equal(denied.action, 'unauthorized');
    assert.equal(created.length, 0);

    // Owner tap creates one plan and reports the engine's non-sending mode.
    const ok = await agent.onUpdate({ callback_query: { id: 'q1', from: { id: OWNER }, data: cb } });
    assert.equal(ok.ok, true);
    assert.deepEqual(created[0], {
      signalId: baseSig.id, symbol: 'BTCUSDT', side: 'long', source: 'telegram:-100',
      timeframe: '15m', price: '100', reasons: ['Telegram long call'],
    });
    assert.match(bot.sent.at(-1).text, /plan pl_1 created/);
    assert.match(bot.sent.at(-1).text, /no order will be sent/);
  }
  // MISSED signals are logged with no alert and cannot create a plan.
  {
    const journal = memJournal();
    const bot = fakeBot();
    const agent = createSignalsAgent({
      nexus: { signals: async () => ({ ok: true, signals: [{ ...baseSig, missed: true, candleTime: now - 3600_000 }] }) },
      bot, journal, chatId: OWNER, outcomes: { rows: [] }, now: () => now, startedAt: now - 1000,
    });
    await agent.tick();
    assert.equal(journal.rows[0].tier, 'MISSED');
    assert.equal(bot.sent.length, 0);
    const res = await agent.onUpdate({ callback_query: { id: 'q2', from: { id: OWNER }, data: `plan:${planToken(baseSig.id)}` } });
    assert.equal(res.code, 'missed');
  }
});

test('trade bot card shows engine sizing, Shadow warning, Trail and Edit, and owner-only actions', async () => {
  const base = {
    id: 'pl_t', symbol: 'BTCUSDT', side: 'long', source: 'telegram:-1', timeframe: '15m',
    status: 'pending', entry: { type: 'market', price: 100 }, entryPrice: 100, stop: 95, rValue: 5,
    targets: [{ label: 'TP1', price: 105, pct: 40, r: 1 }, { label: 'TP2', price: 110, pct: 30, r: 2 }, { label: 'TP3', price: null, pct: 30, r: null, runner: true }],
    split: [40, 30, 30], trailEnabled: true, qty: 1, positionValue: 100, leverage: 2, margin: 50,
    moneyLostIfStop: 5, riskPct: 0.5, costR: 0.05, expiresAt: Date.now() + 60_000, updatedAt: 1,
    enginePreview: { ok: true, mode: 'shadow', will_send: false, qty: '0.25', notional_usd: '25', risk_usd: '1.25', risk_pct: '0.125', leverage: '2' },
  };
  let current = { ...base };
  const patches = [];
  const approvals = [];
  const rejects = [];
  const nexus = {
    async pendingPlans() { return { ok: true, plans: [current] }; },
    async refreshPreview(id) { return { ok: true, plan: { ...current, enginePreview: { ...current.enginePreview, qty: '0.30' } } }; },
    async getPlan(id) { return { ok: true, plan: current }; },
    async patchPlan(id, patch) { patches.push(patch); current = { ...current, ...patch, updatedAt: 2 }; return { ok: true, plan: current }; },
    async approve(id, opts) {
      approvals.push(opts);
      if (!opts.confirmPriceMove && approvals.length === 1) return { ok: false, code: 'price_moved', movedR: 0.4, entry: 100, price: 102 };
      return { ok: true, plan: { ...current, status: 'filled' } };
    },
    async reject(id, opts) { rejects.push(opts); return { ok: true, plan: { ...current, status: 'rejected' } }; },
  };
  const bot = fakeBot();
  const agent = createTradeAgent({ nexus, bot, ownerId: OWNER });

  await agent.tick();
  await agent.tick(); // no second card for the same plan revision
  assert.equal(bot.sent.length, 1);
  const text = bot.sent[0].text;
  assert.match(text, /Engine sizing: Qty 0\.3 /);
  assert.match(text, /SHADOW — approving records the plan but sends NO order/);
  assert.match(text, /Planner estimate: Qty 1/);
  const buttons = bot.sent[0].extra.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  assert.deepEqual(buttons.map(b => b.split(':')[0]), ['a', 'e', 'r', 't']);
  assert.match(cardText({ ...base, enginePreview: { ok: false, mode: 'approve_each', code: 'engine_offline', reason: 'down' } }), /WARNING Engine preview/);
  assert.equal(cardButtons(base).inline_keyboard[1][0].text, '🔁 Trail: ON');

  // Non-owner taps are refused without touching the plan.
  await agent.onUpdate({ callback_query: { id: 'q0', from: { id: 7 }, data: 't:pl_t' } });
  assert.equal(patches.length, 0);

  // Owner Trail toggles and sends the refreshed card.
  await agent.onUpdate({ callback_query: { id: 'q1', from: { id: OWNER }, data: 't:pl_t' } });
  assert.deepEqual(patches[0], { trailEnabled: false });
  assert.match(bot.sent.at(-1).text, /Trail OFF/);

  // Owner Approve hits price_moved and gets a confirm card; Confirm sends confirmPriceMove.
  await agent.onUpdate({ callback_query: { id: 'q2', from: { id: OWNER }, data: 'a:pl_t' } });
  assert.match(bot.sent.at(-1).text, /price moved 0\.4R/);
  const confirmButtons = bot.sent.at(-1).extra.reply_markup.inline_keyboard[0].map(b => b.callback_data);
  assert.deepEqual(confirmButtons, ['c:pl_t', 'r:pl_t']);
  await agent.onUpdate({ callback_query: { id: 'q3', from: { id: OWNER }, data: 'c:pl_t' } });
  assert.deepEqual(approvals.at(-1), { confirmPriceMove: true });

  // Owner Reject.
  await agent.onUpdate({ callback_query: { id: 'q4', from: { id: OWNER }, data: 'r:pl_t' } });
  assert.deepEqual(rejects[0], { source: 'telegram' });

  // Edit points the owner to the dashboard without changing anything.
  const patchesBefore = patches.length;
  await agent.onUpdate({ callback_query: { id: 'q5', from: { id: OWNER }, data: 'e:pl_t' } });
  assert.equal(patches.length, patchesBefore);
  assert.match(bot.sent.at(-1).text, /edit this plan in the NEXUS dashboard/);
});

test('reminders bot sends Telegram reminders once, persists dedupe across restart, and acks', async () => {
  const dir = tmpDir('reminders-');
  const stateFile = path.join(dir, 'sent.json');
  const notifications = [
    { id: 'n1', at: 1, text: 'CPI in 1 hour', channels: { inApp: true, telegram: true }, delivered: { telegram: false } },
    { id: 'n2', at: 2, text: 'app only', channels: { inApp: true, telegram: false }, delivered: { telegram: false } },
  ];
  const acks = [];
  const nexus = {
    async remindersNotifications() { return { ok: true, notifications }; },
    async reminderAck(id, channel) { acks.push({ id, channel }); return { ok: true }; },
  };
  const bot = fakeBot();
  const agent = createRemindersAgent({ nexus, bot, ownerId: OWNER, stateFile });
  assert.deepEqual(await agent.tick(), { sent: 1 });
  assert.equal(bot.sent.length, 1);
  assert.equal(bot.sent[0].text, 'CPI in 1 hour');
  assert.deepEqual(acks, [{ id: 'n1', channel: 'telegram' }]);

  // Restart with the same state file: n1 is never resent even if the ack was lost.
  const bot2 = fakeBot();
  const agent2 = createRemindersAgent({ nexus, bot: bot2, ownerId: OWNER, stateFile });
  await agent2.tick();
  assert.equal(bot2.sent.length, 0);

  // A new notification is delivered.
  notifications.push({ id: 'n3', at: 3, text: 'FOMC now', channels: { telegram: true }, delivered: { telegram: false } });
  assert.deepEqual(await agent2.tick(), { sent: 1 });
  assert.equal(bot2.sent[0].text, 'FOMC now');

  // Send failure leaves the id unsent for retry.
  const bot3 = { sent: [], async send() { throw new Error('rate limited'); } };
  notifications.push({ id: 'n4', at: 4, text: 'Retry me', channels: { telegram: true }, delivered: { telegram: false } });
  const agent3 = createRemindersAgent({ nexus, bot: bot3, ownerId: OWNER, stateFile: path.join(dir, 's2.json'), log: { error() {} } });
  assert.deepEqual(await agent3.tick(), { sent: 0 });
  assert.equal(agent3.sentIds().includes('n4'), false);
});

test('runtime wires hub/agents, preview-only engine check, outcomes, supervisor, AI opinions, arbitrage and reminders', async () => {
  const dir = tmpDir('runtime-');
  const now = Date.now();
  const previews = [];
  const hubSignals = [
    {
      id: 'telegram:-100:7', type: 'signal', source: 'telegram:-100', symbol: 'BTCUSDT', side: 'long',
      timeframe: '15m', price: '100', entry: '100', stop: '95', targets: ['105', '110'], setup: 'call',
      reasons: ['call'], createdAt: now, expiresAt: now + 3_600_000,
    },
    {
      id: `scanner:ETHUSDT:15m:ema:${now}`, type: 'signal', source: 'signal-scanner', symbol: 'ETHUSDT', side: 'long',
      timeframe: '15m', price: '200', entry: '200', stop: '190', targets: ['210', '220'],
      reasons: ['EMA cross'], createdAt: now, expiresAt: now + 3_600_000,
    },
    {
      id: `pattern:SOLUSDT:15m:Double_Bottom:${now}`, type: 'signal', source: 'pattern-scanner', symbol: 'SOLUSDT', side: 'long',
      timeframe: '15m', price: '50', reasons: ['Double bottom'], createdAt: now, expiresAt: now + 3_600_000,
    },
  ];
  const nexus = {
    async signals() { return { ok: true, signals: hubSignals }; },
    async previewAgentSignal(sig) { previews.push(sig); return { ok: true, mode: 'shadow', will_send: false }; },
    async candles() {
      return { ok: true, candles: candlesFor(1_700_000_000_000, [{ t: 1_700_000_000_000 + 3600_000, h: 106, l: 99, c: 105 }]) };
    },
    async remindersNotifications() { return { ok: true, notifications: [{ id: 'r1', text: 'Reminder', channels: { telegram: true }, delivered: { telegram: false } }] }; },
    async reminderAck() { return { ok: true }; },
    async engineStatus() { return { online: true }; },
    async kill() { return { halted: true }; },
  };
  const bots = { signals: fakeBot(), ops: fakeBot(), reports: fakeBot(), arb: fakeBot(), reminders: fakeBot(), trade: fakeBot() };
  let reply = 'support';
  const models = [{ name: 'fake-judge', ask: async () => reply }];
  const arbFetch = async (url) => ({
    ok: true,
    async json() {
      return String(url).includes('//api.binance.com/')
        ? [{ symbol: 'BTCUSDT', price: '100' }]
        : [{ symbol: 'BTCUSDT', price: '101' }];
    },
  });
  const rt = createRuntime({ env: {}, bots, nexus, ownerId: OWNER, dataDir: dir, models, fetchImpl: arbFetch, now: () => now, log: { error() {}, warn() {} } });

  // 1) Hub -> Agent 1/1B -> Agent 2 previews through the engine; invalid levels are recorded, not dropped.
  assert.equal((await rt.tasks.syncHubSignals()).emitted, 3);
  assert.equal((await rt.tasks.syncHubSignals()).emitted, 0, 'bus dedupes repeats');
  assert.equal(previews.length, 2);
  const btcPrev = previews.find(p => p.symbol === 'BTCUSDT');
  assert.equal(btcPrev.take_profit, '110');
  const ethPrev = previews.find(p => p.symbol === 'ETHUSDT');
  assert.equal(ethPrev.take_profit, '220');
  const decisions = rt.bus.read('signal.decision');
  assert.equal(decisions.length, 3);
  const okDec = decisions.find(d => d.source === 'telegram:-100');
  assert.equal(okDec.action, 'submitted');
  assert.match(okDec.detail, /preview shadow \(no order\)/);
  const scannerDec = decisions.find(d => d.source === 'signal-scanner');
  assert.equal(scannerDec.action, 'submitted');
  const badDec = decisions.find(d => d.source === 'pattern-scanner');
  assert.equal(badDec.action, 'rejected');
  assert.match(badDec.detail, /entry_or_stop_missing/);

  // 2) Outcome tracker publishes trade.outcome and the supervisor report reaches the Reports bot.
  rt.journal.add({
    id: 'out-1', symbol: 'BTCUSDT', side: 'long', timeframe: '1h', source: 'telegram:-100', setup: 'call',
    entry: '100', stop: '95', targets: ['105', '110'], createdAt: 1_700_000_000_000, tier: 'B',
  });
  assert.equal((await rt.tasks.runOutcomes()).resolved, 1);
  assert.equal(rt.bus.read('trade.outcome').length, 1);
  const report = await rt.tasks.runSupervisor('test');
  assert.equal(report.sources.length, 1);
  assert.equal(report.sources[0].source, 'telegram:-100');
  assert.match(bots.reports.sent.at(-1).text, /Supervisor report/);
  assert.match(bots.reports.sent.at(-1).text, /Supervisor report[\s\S]*telegram:-100 \/ call: grade C n=1/);

  // 3) AI judge is advisory only: it gets structured fields and replies to the Reports bot.
  await rt.onAlert(hubSignals[0], { tier: 'B', entry: 100, stop: 95, targets: [105, 110], setup: 'call' });
  const opinionMsg = bots.reports.sent.at(-1).text;
  assert.match(opinionMsg, /fake-judge: support/);
  assert.match(opinionMsg, /never submits, approves or resizes/);
  assert.equal(rt.bus.read('opinion').length, 1);

  // 4) Arbitrage scan stays shadow: an opportunity and a shadow decision, never an engine preview/order.
  const prevCount = previews.length;
  const arb = await rt.tasks.runArb();
  assert.equal(arb.opportunities, 1);
  assert.equal(arb.published, 1);
  assert.equal(rt.bus.read('arb.decision')[0].action, 'shadow');
  assert.match(bots.arb.sent.at(-1).text, /shadow only, never a directional order/);
  assert.equal(previews.length, prevCount, 'arbitrage never reaches the perp engine path');

  // 5) Reminders bot sends its own reminder once.
  const rem = await rt.agents.reminders.tick();
  assert.equal(rem.sent, 1);
  assert.equal(bots.reminders.sent[0].text, 'Reminder');
  assert.equal(rt.agents.trade !== null, true);
  // No API on the fake nexus submits orders at all; engine preview is the only trading path used.
  assert.equal(typeof nexus.submitSignal, 'undefined');
});
