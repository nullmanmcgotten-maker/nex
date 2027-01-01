'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../lib/config');
const { parseCommand, isOwner, shortHash, planCardHtml, escHtml } = require('../lib/util');
const { createAgent1 } = require('../agent1-signals');
const { createAgent2 } = require('../agent2-executor');
const { createAgent3, reviewR } = require('../agent3-supervisor');
const { createAgent4 } = require('../agent4-arb');
const { makeTelegramMock, makeCfg, makeHarness, hubSignal, recordInput, clone } = require('./helpers');

const OWNER = 555;

test('config validation, command parsing, owner checks and HTML escaping', () => {
  let cfg = loadConfig({});
  assert.equal(cfg.ok, false);
  assert.ok(cfg.errors.some(e => e.includes('missing bot tokens')));
  cfg = loadConfig({
    TG_SIGNALS_TOKEN: 't1', TG_TRADE_TOKEN: 't2', TG_REPORTS_TOKEN: 't3', TG_ARB_TOKEN: 't4',
    TG_OWNER_ID: '555', TG_CHAT_ID: '-100999',
    TG_SIGNALS_TOPIC_ID: '11', TG_TRADE_TOPIC_ID: '22', TG_REPORTS_TOPIC_ID: '33', TG_ARB_TOPIC_ID: '44', TG_CONTROL_TOPIC_ID: '55',
  });
  assert.equal(cfg.ok, true, cfg.errors.join('; '));
  assert.deepEqual(cfg.topics, { agent1: '11', agent2: '22', agent3: '33', agent4: '44', control: '55' });
  assert.equal(cfg.tokens.agent2, 't2');
  // Duplicate bot tokens rejected.
  cfg = loadConfig({
    TG_SIGNALS_TOKEN: 'same', TG_TRADE_TOKEN: 'same', TG_REPORTS_TOKEN: 't3', TG_ARB_TOKEN: 't4',
    TG_OWNER_ID: '555', TG_CHAT_ID: '-100999',
  });
  assert.equal(cfg.ok, false);
  assert.ok(cfg.errors.some(e => /own BotFather token/.test(e)));
  // Positive chat id rejected unless explicitly allowed for private testing.
  cfg = loadConfig({
    TG_SIGNALS_TOKEN: 't1', TG_TRADE_TOKEN: 't2', TG_REPORTS_TOKEN: 't3', TG_ARB_TOKEN: 't4',
    TG_OWNER_ID: '555', TG_CHAT_ID: '555',
  });
  assert.equal(cfg.ok, false);
  cfg = loadConfig({
    TG_SIGNALS_TOKEN: 't1', TG_TRADE_TOKEN: 't2', TG_REPORTS_TOKEN: 't3', TG_ARB_TOKEN: 't4',
    TG_OWNER_ID: '555', TG_CHAT_ID: '555', AGENT_ALLOW_PRIVATE_CHAT: '1',
  });
  assert.equal(cfg.ok, true);

  assert.deepEqual(parseCommand('/coins@signalbot now', 'signalbot'), { name: 'coins', mention: 'signalbot', args: 'now', ignored: false });
  assert.equal(parseCommand('/coins@other', 'signalbot').ignored, true);
  assert.equal(parseCommand('/coins', 'signalbot').ignored, false);
  assert.equal(parseCommand('hello', 'signalbot'), null);
  assert.equal(parseCommand('/arb@arbbot extra args', '@ArbBot').ignored, false);

  assert.equal(isOwner({ message: { from: { id: OWNER } } }, '555'), true);
  assert.equal(isOwner({ message: { from: { id: 7 } } }, '555'), false);
  assert.equal(isOwner({ callback_query: { from: { id: OWNER } } }, '555'), true);
  assert.equal(isOwner({ callback_query: { from: { id: 7 } } }, '555'), false);
  assert.equal(isOwner({ message: { from: { id: 1 } } }, ''), false);
  assert.equal(escHtml('<b>&</b>'), '&lt;b&gt;&amp;&lt;/b&gt;');
  const html = planCardHtml({
    id: 'pl_1', symbol: 'BTCUSDT', side: 'long', source: 'manual', timeframe: '5m',
    reasons: ['a<b'], entry: { type: 'market' }, entryPrice: 100, stop: 98, rValue: 2,
    targets: [{ label: 'TP1', price: 102, pct: 40 }], trailEnabled: true, split: [40, 60],
    enginePreview: { ok: true, mode: 'approve_each', will_send: true, qty: 0.1, notional_usd: 10, risk_usd: 1, risk_pct: 1, leverage: 3 },
    qty: 0.1, positionValue: 10, leverage: 3, marginMode: 'isolated', margin: 3.3,
    balance: 500, estimatedLiquidation: 70, moneyLostIfStop: 1, riskPct: 1, costR: 0.05,
    status: 'pending', expiresAt: 1_900_000_000_000,
  }, null);
  assert.match(html, /a&lt;b/);
  assert.match(html, /Engine mode: <b>APPROVE_EACH<\/b>/);
});

test('Agent 1 records every signal once, posts reasons in Signals topic, and handles owner-only controls', async () => {
  const h = makeHarness({ settings: { mutes: ['ETHUSDT'] } });
  const t = h.now();
  h.state.hubSignals = [
    hubSignal('s-new', { createdAt: t - 1000, expiresAt: t + 900000 }),
    hubSignal('s-expired', { symbol: 'SOLUSDT', createdAt: t - 2000, expiresAt: t - 1 }),
    hubSignal('s-muted', { symbol: 'ETHUSDT', createdAt: t - 1500 }),
    hubSignal('s-missed', { symbol: 'DOGEUSDT', missed: true, createdAt: t - 1200 }),
    hubSignal('s-nodir', { symbol: 'XRPUSDT', side: null, createdAt: t - 900 }),
    hubSignal('s-arb', { type: 'arbitrage', directional: false, createdAt: t - 800 }),
  ];
  h.state.candles.BTCUSDT = Array.from({ length: 30 }, (_, i) => ({ v: i === 29 ? 30 : 10, c: 100, t: t - (30 - i) * 300000 }));
  const bot = makeTelegramMock();
  const agent = createAgent1({ nexus: h.nexus, bot, cfg: makeCfg(), botUsername: 'signalbot', now: h.now });
  const out = await agent.tick();
  assert.equal(out.created, 5);
  assert.equal(out.posted, 5);
  assert.equal(h.store.get('s-arb'), null, 'arbitrage records are not Agent 1 trade signals');
  assert.equal(h.store.get('s-new').state, 'NEW');
  assert.equal(h.store.get('s-new').grade, 'B'); // score 75 fallback
  assert.equal(h.store.get('s-expired').state, 'SKIPPED');
  assert.match(h.store.get('s-expired').reason, /expired/);
  assert.match(h.store.get('s-muted').reason, /muted/);
  assert.match(h.store.get('s-missed').reason, /missed/);
  assert.match(h.store.get('s-nodir').reason, /no direction/);
  assert.equal(h.store.get('s-nodir').side, null);
  // Every post goes to the Signals topic (11); NEW has Plan/Mute buttons.
  assert.equal(bot.calls.sent.length, 5);
  assert.ok(bot.calls.sent.every(m => m.extra.message_thread_id === '11'));
  const newPost = bot.calls.sent.find(m => m.text.includes('s-new'));
  assert.ok(newPost);
  assert.match(newPost.text, /NEW|Waiting for Executor/);
  assert.ok(newPost.extra.reply_markup.inline_keyboard.flat().some(b => /a1:plan:/.test(b.callback_data)));
  const skippedPost = bot.calls.sent.find(m => m.text.includes('s-muted'));
  assert.match(skippedPost.text, /SKIPPED:<\/b> coin muted/);
  // Idempotent: a second tick neither duplicates records nor reposts.
  const again = await agent.tick();
  assert.equal(again.created, 0);
  assert.equal(again.posted, 0);
  assert.equal(bot.calls.sent.length, 5);
  // Non-owner callback ignored.
  let r = await agent.onUpdate({ callback_query: { id: 'cb1', from: { id: 999 }, data: `a1:plan:${shortHash('s-new', 12)}` } });
  assert.equal(r.action, 'unauthorized');
  assert.equal(bot.calls.answers.at(-1).text, 'Not authorized');
  assert.equal(h.store.get('s-new').requestedPlanAt, null);
  // Owner Plan button marks the record for the Executor.
  r = await agent.onUpdate({ callback_query: { id: 'cb2', from: { id: OWNER }, data: `a1:plan:${shortHash('s-new', 12)}` } });
  assert.equal(r.ok, true);
  assert.ok(h.store.get('s-new').requestedPlanAt > 0);
  assert.match(bot.calls.answers.at(-1).text, /Queued for Executor/);
  // Owner Mute button updates settings (mutes are normalized/sorted).
  r = await agent.onUpdate({ callback_query: { id: 'cb3', from: { id: OWNER }, data: 'a1:mute:BTCUSDT' } });
  assert.equal(r.ok, true);
  assert.ok(h.store.getSettings().mutes.includes('BTCUSDT'));
  // Owner commands via @mention.
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/coins@signalbot', message_thread_id: 11 } });
  assert.match(bot.calls.sent.at(-1).text, /Scanner coins \(2\)/);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/volume@signalbot 2', message_thread_id: 11 } });
  assert.match(bot.calls.sent.at(-1).text, /Volume vs 5m/);
  assert.match(bot.calls.sent.at(-1).text, /BTCUSDT/);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/unmute@signalbot ETHUSDT', message_thread_id: 11 } });
  assert.equal(h.store.getSettings().mutes.includes('ETHUSDT'), false);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/mute@signalbot SOLUSDT', message_thread_id: 11 } });
  assert.ok(h.store.getSettings().mutes.includes('SOLUSDT'));
  // Commands from non-owner or addressed to another bot are ignored.
  const sentBefore = bot.calls.sent.length;
  await agent.onUpdate({ message: { from: { id: 999 }, text: '/coins@signalbot' } });
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/coins@otherbot' } });
  assert.equal(bot.calls.sent.length, sentBefore);
  // Help.
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/help@signalbot' } });
  assert.match(bot.calls.sent.at(-1).text, /Signal Man/);
});

test('Agent 2 conflicts: opposing signals block both without stalling other coins; open coin skipped; one card per tick by grade', async () => {
  const h = makeHarness();
  const t = h.now();
  h.store.create('agent1', recordInput('opp-l', { symbol: 'BTCUSDT', side: 'long', expiresAt: t + 900000 }));
  h.store.create('agent1', recordInput('opp-s', { symbol: 'BTCUSDT', side: 'short', expiresAt: t + 900000 }));
  h.store.create('agent1', recordInput('eth-1', { symbol: 'ETHUSDT', side: 'long', grade: 'B', expiresAt: t + 900000 }));
  h.store.create('agent1', recordInput('sol-a', { symbol: 'SOLUSDT', side: 'long', grade: 'A', volumeJump: 3, expiresAt: t + 900000 }));
  h.store.create('agent1', recordInput('sol-b', { symbol: 'AVAXUSDT', side: 'short', grade: 'B', expiresAt: t + 900000 }));
  h.state.engineStatus.open_positions = [{ symbol: 'DOGEUSDT', side: 'long', status: 'PROTECTED' }];
  h.store.create('agent1', recordInput('doge-open', { symbol: 'DOGEUSDT', side: 'long', expiresAt: t + 900000 }));
  const bot = makeTelegramMock();
  const agent = createAgent2({ nexus: h.nexus, bot, cfg: makeCfg(), botUsername: 'tradebot', now: h.now });
  await agent.tick();
  assert.equal(h.store.get('opp-l').state, 'BLOCKED');
  assert.equal(h.store.get('opp-s').state, 'BLOCKED');
  assert.match(h.store.get('opp-l').reason, /opposing/);
  assert.equal(h.store.get('doge-open').state, 'SKIPPED');
  assert.match(h.store.get('doge-open').reason, /open trade/);
  // Highest grade signal (sol-a) gets the one card on this tick; lower/other coins wait.
  assert.equal(h.store.get('sol-a').state, 'CARD');
  assert.equal(h.store.get('eth-1').state, 'NEW');
  assert.equal(h.store.get('sol-b').state, 'NEW');
  const plan = [...h.state.plans.values()][0];
  assert.equal(h.state.plans.size, 1);
  assert.equal(plan.signalId, 'sol-a');
  assert.equal(h.store.get('sol-a').planId, plan.id);
  const cardMsg = bot.calls.sent.find(m => m.extra.reply_markup && m.extra.reply_markup.inline_keyboard.flat().some(b => /a2:approve:/.test(b.callback_data)));
  assert.ok(cardMsg, 'card with Approve/Reject buttons sent');
  assert.equal(cardMsg.extra.message_thread_id, '22');
  assert.match(cardMsg.text, /SOLUSDT/);
  // Next tick creates the next pending card (one per tick), opposing pair still blocked.
  await agent.tick();
  assert.equal(h.state.plans.size, 2);
  assert.equal(h.store.get('opp-l').state, 'BLOCKED');
});

test('Agent 2 approval flow, idempotent double tap, reject, trail, and owner-only callbacks', async () => {
  const h = makeHarness();
  const bot = makeTelegramMock();
  const agent = createAgent2({ nexus: h.nexus, bot, cfg: makeCfg(), botUsername: 'tradebot', now: h.now });
  h.store.create('agent1', recordInput('sig-1', { symbol: 'ETHUSDT', expiresAt: h.now() + 900000 }));
  await agent.tick();
  const plan = [...h.state.plans.values()][0];
  assert.equal(h.store.get('sig-1').state, 'CARD');
  // Non-owner tap is rejected before touching the plan.
  let r = await agent.onUpdate({ callback_query: { id: 'c0', from: { id: 999 }, data: `a2:approve:${plan.id}` } });
  assert.equal(r.action, 'unauthorized');
  assert.equal(h.state.approveCalls.length, 0);
  // Trail toggle edits the pending plan and card.
  r = await agent.onUpdate({ callback_query: { id: 'c1', from: { id: OWNER }, data: `a2:trail:${plan.id}` } });
  assert.equal(r.ok, true);
  assert.equal(h.state.plans.get(plan.id).trailEnabled, false);
  assert.match(bot.calls.answers.at(-1).text, /Trail OFF/);
  // Owner approve submits once.
  r = await agent.onUpdate({ callback_query: { id: 'c2', from: { id: OWNER }, data: `a2:approve:${plan.id}` } });
  assert.equal(r.ok, true);
  assert.equal(h.state.approveCalls.length, 1);
  assert.equal(h.state.approveCalls[0].opts.source, 'telegram');
  assert.equal(h.store.get('sig-1').state, 'SENT');
  assert.match(bot.calls.answers.at(-1).text, /Approved/);
  // Double tap reports already acted and does not create a second order.
  r = await agent.onUpdate({ callback_query: { id: 'c3', from: { id: OWNER }, data: `a2:approve:${plan.id}` } });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'already_acted');
  assert.equal(bot.calls.answers.at(-1).alert, true);
  assert.equal(h.store.get('sig-1').state, 'SENT');
  // Reject on a fresh signal.
  h.store.create('agent1', recordInput('sig-rej', { symbol: 'ADAUSDT', expiresAt: h.now() + 900000 }));
  await agent.tick();
  const plan2 = [...h.state.plans.values()].find(p => p.signalId === 'sig-rej');
  assert.ok(plan2);
  assert.equal(h.store.get('sig-rej').state, 'CARD');
  r = await agent.onUpdate({ callback_query: { id: 'c4', from: { id: OWNER }, data: `a2:reject:${plan2.id}` } });
  assert.equal(r.ok, true);
  assert.equal(h.store.get('sig-rej').state, 'REJECTED');
  assert.equal(h.state.rejectCalls.length, 1);
  assert.match(bot.calls.answers.at(-1).text, /Rejected/);
  // Edit button just points to the dashboard.
  r = await agent.onUpdate({ callback_query: { id: 'c5', from: { id: OWNER }, data: `a2:edit:${plan2.id}` } });
  assert.equal(r.action, 'edit');
  assert.match(bot.calls.answers.at(-1).text, /dashboard/);
});

test('Agent 2 auto gating, halted/event blocks, engine trade progression and resume', async () => {
  const h = makeHarness();
  const bot = makeTelegramMock();
  const agent = createAgent2({ nexus: h.nexus, bot, cfg: makeCfg(), botUsername: 'tradebot', now: h.now });
  // /auto on sets agent2 autoApprove and engine modes to auto_small.
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/auto@tradebot on' } });
  assert.equal(h.store.getSettings().autoApprove, true);
  assert.deepEqual(h.state.modeCalls.map(c => [c.source, c.mode]), [
    ['signal-scanner', 'auto_small'], ['pattern-scanner', 'auto_small'],
  ]);
  // Engine preview approve_each => card only, never auto-approved.
  h.state.nextPreviewMode = 'approve_each';
  h.store.create('agent1', recordInput('a1', { symbol: 'ADAUSDT', expiresAt: h.now() + 900000 }));
  await agent.tick();
  let plan = [...h.state.plans.values()].find(p => p.signalId === 'a1');
  assert.ok(plan);
  assert.equal(h.store.get('a1').state, 'CARD');
  assert.equal(h.state.approveCalls.length, 0);
  // Engine preview auto_small => approval happens only with auto enabled.
  h.state.nextPreviewMode = 'auto_small';
  h.store.create('agent1', recordInput('a2', { symbol: 'LTCUSDT', expiresAt: h.now() + 900000 }));
  await agent.tick();
  plan = [...h.state.plans.values()].find(p => p.signalId === 'a2');
  assert.ok(plan);
  assert.equal(h.store.get('a2').state, 'SENT');
  assert.equal(h.state.approveCalls.length, 1);
  assert.equal(h.state.approveCalls[0].opts.source, 'agent2-auto');
  assert.ok(bot.calls.sent.some(m => /Auto-approved/.test(m.text)));
  // /auto off turns off autoApprove and sets engine modes approve_each.
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/auto@tradebot off' } });
  assert.equal(h.store.getSettings().autoApprove, false);
  assert.deepEqual(h.state.modeCalls.slice(-2).map(c => [c.source, c.mode]), [
    ['signal-scanner', 'approve_each'], ['pattern-scanner', 'approve_each'],
  ]);
  // Guard blocked => new signal BLOCKED with reason, no plan.
  h.state.guard = { blocked: true, reason: 'CPI in 10m' };
  h.store.create('agent1', recordInput('a3', { symbol: 'XRPUSDT', expiresAt: h.now() + 900000 }));
  await agent.tick();
  assert.equal(h.store.get('a3').state, 'BLOCKED');
  assert.match(h.store.get('a3').reason, /CPI/);
  assert.equal([...h.state.plans.values()].some(p => p.signalId === 'a3'), false);
  h.state.guard = { blocked: false };
  // Engine halted => new signal BLOCKED and one halted alert; resume clears.
  h.state.engineStatus.halted = true;
  h.store.create('agent1', recordInput('a4', { symbol: 'DOTUSDT', expiresAt: h.now() + 900000 }));
  await agent.tick();
  assert.equal(h.store.get('a4').state, 'BLOCKED');
  assert.match(h.store.get('a4').reason, /halted/);
  assert.equal(bot.calls.sent.filter(m => /Engine is HALTED/.test(m.text)).length, 1);
  await agent.tick();
  assert.equal(bot.calls.sent.filter(m => /Engine is HALTED/.test(m.text)).length, 1, 'halt alert is not repeated');
  h.state.engineStatus.halted = false;
  await agent.tick();
  assert.ok(bot.calls.sent.some(m => /Engine resumed/.test(m.text)));
  // Engine trade progression for the auto-submitted trade a2.
  const a2Plan = plan;
  const rec = h.store.get('a2');
  assert.equal(rec.state, 'SENT');
  assert.equal(rec.planId, a2Plan.id);
  const trades = [{ id: a2Plan.id, status: 'PROTECTED', qty: 0.1, filled_qty: 0.1, avg_fill_price: 100, stop: 98, take_profit: 104, realized_pnl: 0 }];
  h.state.engineStatus.trades = clone(trades);
  await agent.tick();
  assert.equal(h.store.get('a2').state, 'PROTECTED');
  h.state.engineStatus.trades = [{ ...trades[0], status: 'TP1_DONE' }];
  await agent.tick();
  assert.equal(h.store.get('a2').state, 'TP1');
  h.state.engineStatus.trades = [{ ...trades[0], status: 'TP2_DONE' }];
  await agent.tick();
  assert.equal(h.store.get('a2').state, 'TP2');
  h.state.engineStatus.trades = [{ ...trades[0], status: 'CLOSED', exit_price: 105, realized_pnl: 5 }];
  await agent.tick();
  assert.equal(h.store.get('a2').state, 'CLOSED');
  assert.equal(h.store.get('a2').engine.status, 'CLOSED');
  // Commands: positions/status/kill/resume/close (owner-only guarded elsewhere).
  h.state.engineStatus.open_positions = [{ symbol: 'BTCUSDT', side: 'long', status: 'PROTECTED', qty: 0.1, avg_fill_price: 100, stop: 98 }];
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/positions@tradebot' } });
  assert.match(bot.calls.sent.at(-1).text, /Open positions/);
  assert.match(bot.calls.sent.at(-1).text, /BTCUSDT/);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/status@tradebot' } });
  assert.match(bot.calls.sent.at(-1).text, /Engine: <b>ONLINE<\/b>/);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/kill@tradebot' } });
  assert.equal(h.state.killCalls.length, 0);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/kill@tradebot CONFIRM' } });
  assert.equal(h.state.killCalls.length, 1);
  assert.match(bot.calls.sent.at(-1).text, /KILL executed/);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/resume@tradebot CONFIRM' } });
  assert.equal(h.state.resumeCalls.length, 1);
  assert.match(bot.calls.sent.at(-1).text, /Engine resumed/);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/close@tradebot BTCUSDT' } });
  assert.deepEqual(h.state.closeCalls.at(-1).symbol, 'BTCUSDT');
  assert.match(bot.calls.sent.at(-1).text, /closed/i);
  // Non-owner kill is ignored.
  const beforeKills = h.state.killCalls.length;
  await agent.onUpdate({ message: { from: { id: 999 }, text: '/kill@tradebot CONFIRM' } });
  assert.equal(h.state.killCalls.length, beforeKills);
  // Help.
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/help@tradebot' } });
  assert.match(bot.calls.sent.at(-1).text, /Executor/);
});

test('Agent 2 leaves scanner/pattern signals to the server autoTrader path', async () => {
  const h = makeHarness();
  const bot = makeTelegramMock();
  const agent = createAgent2({ nexus: h.nexus, bot, cfg: makeCfg(), now: h.now });
  h.store.create('agent1', recordInput('scan-1', { source: 'signal-scanner', symbol: 'BTCUSDT', expiresAt: h.now() + 900000 }));
  await agent.tick();
  assert.equal(h.store.get('scan-1').state, 'NEW');
  assert.equal(h.state.plans.size, 0, 'Agent 2 must not bypass autoTrader volume/liquidity filters');
  // Once autoTrader has created the plan, Agent 2 links it and sends the only card.
  const plan = {
    id: 'pl_scan_1', signalId: 'scan-1', symbol: 'BTCUSDT', side: 'long', source: 'signal-scanner',
    timeframe: '5m', reasons: ['Volume 2x'], entry: { type: 'market', price: 100 }, entryPrice: 100,
    stop: 98, rValue: 2, targets: [{ label: 'TP1', price: 102, pct: 40 }, { label: 'TP2', price: 104, pct: 30 }, { label: 'Runner', price: null, pct: 30 }],
    trailEnabled: true, split: [40, 30, 30], enginePreview: { ok: true, mode: 'approve_each', will_send: false, qty: 0.1, notional_usd: 10, risk_usd: 1, risk_pct: 1, leverage: 3 },
    qty: 0.1, positionValue: 10, leverage: 3, marginMode: 'isolated', margin: 3.3, balance: 500,
    estimatedLiquidation: 70, moneyLostIfStop: 1, riskPct: 1, costR: 0.05, status: 'pending', expiresAt: h.now() + 300000, createdAt: h.now(),
  };
  h.state.plans.set(plan.id, plan);
  await agent.tick();
  assert.equal(h.store.get('scan-1').state, 'CARD');
  assert.equal(h.store.get('scan-1').planId, plan.id);
  assert.ok(bot.calls.sent.some(m => /BTCUSDT/.test(m.text)));
});

test('Agent 3 reviews closed trades, grades sources, proposes changes, attaches advice and changes nothing itself', async () => {
  const h = makeHarness();
  const t = h.now();
  // 30 prior reviewed outcomes for signal-scanner/breakout.
  for (let i = 0; i < 30; i++) {
    const id = `old-${i}`;
    h.store.create('agent1', recordInput(id, { source: 'signal-scanner', setup: 'breakout', symbol: 'BTCUSDT', expiresAt: t + 900000 }));
    for (const to of ['CARD', 'APPROVED', 'SENT', 'PROTECTED', 'TP1', 'TP2', 'CLOSED']) {
      h.store.advance('agent2', id, to, { reason: 'seed' });
    }
    h.store.advance('agent3', id, 'REVIEWED', { reason: 'seed', patch: { outcome: { r: 0.5 }, review: { at: t } } });
  }
  h.store.create('agent1', recordInput('closed-1', { source: 'signal-scanner', setup: 'breakout', symbol: 'ETHUSDT', side: 'long', expiresAt: t + 900000 }));
  h.store.advance('agent2', 'closed-1', 'CARD', { reason: 'card' });
  h.store.advance('agent2', 'closed-1', 'APPROVED', { reason: 'approved' });
  h.store.annotate('agent2', 'closed-1', { engine: { avgFillPrice: 100, filledQty: 1, exitPrice: 104, realizedPnl: 4, status: 'CLOSED' } });
  h.store.advance('agent2', 'closed-1', 'SENT', { reason: 'sent' });
  h.store.advance('agent2', 'closed-1', 'CLOSED', { reason: 'closed' });
  // Direct R math.
  const r = reviewR(h.store.get('closed-1'));
  assert.equal(r.r, 2);
  // A test model that records prompts and returns advice.
  const prompts = [];
  const models = [{ name: 'test-model', ask: async (p) => { prompts.push(p); return 'Supportive setup; keep risk fixed.'; } }];
  const bot = makeTelegramMock();
  const agent = createAgent3({ nexus: h.nexus, bot, cfg: makeCfg(), botUsername: 'reportsbot', models, now: h.now });
  const out = await agent.tick();
  assert.equal(out.reviewed, 1);
  const rec = h.store.get('closed-1');
  assert.equal(rec.state, 'REVIEWED');
  assert.equal(rec.outcome.r, 2);
  assert.equal(rec.sourceGrade.grade, 'B');
  assert.equal(rec.sourceGrade.n, 31);
  assert.equal(rec.review.action, 'promote_candidate');
  assert.ok(rec.opinion && rec.opinion.advisory === true);
  assert.ok(rec.reviewPost && rec.reviewPost.messageId);
  assert.equal(rec.sourceGrade.grade, h.store.gradeOf('signal-scanner', 'breakout').grade);
  const props = h.store.listProposals({ state: 'PENDING' });
  assert.equal(props.length, 1);
  assert.equal(props[0].action, 'promote_candidate');
  assert.equal(props[0].source, 'signal-scanner');
  const post = bot.calls.sent.find(m => m.extra.message_thread_id === '33' && /Review/.test(m.text));
  assert.ok(post);
  assert.match(post.text, /Proposal/);
  assert.ok(post.extra.reply_markup.inline_keyboard.flat().some(b => /a3:accept:/.test(b.callback_data)));
  assert.ok(bot.calls.sent.filter(m => m.extra.message_thread_id === '33').some(m => /AI/.test(m.text) && /advisory/i.test(m.text)));
  // Second tick does not review the same record twice.
  const out2 = await agent.tick();
  assert.equal(out2.reviewed, 0);
  // Owner accepts proposal: recorded only, settings and engine untouched.
  const settingsBefore = clone(h.store.getSettings());
  const modesBefore = clone(h.state.modeCalls);
  const propId = props[0].id;
  let res = await agent.onUpdate({ callback_query: { id: 'a1', from: { id: 999 }, data: `a3:accept:${propId}` } });
  assert.equal(res.action, 'unauthorized');
  assert.equal(h.store.listProposals({ state: 'PENDING' }).length, 1);
  res = await agent.onUpdate({ callback_query: { id: 'a2', from: { id: OWNER }, data: `a3:accept:${propId}` } });
  assert.equal(res.ok, true);
  assert.equal(h.store.listProposals({ state: 'ACCEPTED' }).length, 1);
  assert.deepEqual(h.store.getSettings(), settingsBefore);
  assert.deepEqual(h.state.modeCalls, modesBefore);
  assert.equal(h.state.approveCalls.length, 0);
  assert.ok(bot.calls.sent.at(-1).text.includes('does not change settings or trades'));
  // Decline path on another pending proposal.
  h.store.createProposal('agent3', { id: 'p-decline', source: 'manual', setup: 'manual', action: 'demote_or_pause' });
  res = await agent.onUpdate({ callback_query: { id: 'a3', from: { id: OWNER }, data: 'a3:decline:p-decline' } });
  assert.equal(res.ok, true);
  assert.equal(h.store.listProposals({ state: 'DECLINED' }).length, 1);
  // Weekly and /review commands post in Reviews topic.
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/weekly@reportsbot' } });
  assert.match(bot.calls.sent.at(-1).text, /Weekly review/);
  assert.match(bot.calls.sent.at(-1).text, /Reviewed trades: 31/);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/review@reportsbot' } });
  assert.match(bot.calls.sent.at(-1).text, /Review complete/);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/help@reportsbot' } });
  assert.match(bot.calls.sent.at(-1).text, /Supervisor/);
});

test('Agent 3 AI opinion on a pending card is advisory and shown on the Agent 2 card', async () => {
  const h = makeHarness();
  const bot3 = makeTelegramMock();
  const models = [{ name: 'advisor', ask: async () => 'Caution: choppy session.' }];
  const a3 = createAgent3({ nexus: h.nexus, bot: bot3, cfg: makeCfg(), models, now: h.now });
  h.store.create('agent2', recordInput('card-open', {
    state: 'CARD', planId: 'pl_open', expiresAt: h.now() + 900000,
  }));
  h.store.annotate('agent2', 'card-open', { card: { messageId: 77, planId: 'pl_open', chatId: '-100123456', topicId: '22', text: 'CARD BODY', planStatus: 'pending', trailEnabled: false, statusNote: null } });
  const out = await a3.tick();
  assert.equal(out.opinions, 1);
  const rec = h.store.get('card-open');
  assert.equal(rec.opinion.advisory, true);
  assert.match(rec.opinion.answers[0].text, /Caution/);
  assert.ok(bot3.calls.sent.some(m => /AI opinion/.test(m.text)));
  // Agent 2 sees the opinion and edits the card (never resizing/approving).
  const bot2 = makeTelegramMock();
  const a2 = createAgent2({ nexus: h.nexus, bot: bot2, cfg: makeCfg(), now: h.now });
  await a2.tick();
  assert.equal(h.state.approveCalls.length, 0);
  assert.equal(h.store.get('card-open').state, 'CARD');
  const edit = bot2.calls.edits.find(e => e.messageId === 77);
  assert.ok(edit, 'card edited with opinion');
  assert.match(edit.text, /AI opinion \(advisory only/);
  assert.match(edit.text, /Caution: choppy session/);
});

test('Agent 4 tracks post-cost gaps in shadow only, updates marks, expires, and never becomes directional', async () => {
  const h = makeHarness();
  let spot = [{ symbol: 'BTCUSDT', price: '100' }, { symbol: 'ETHUSDT', price: '200' }];
  let perp = [{ symbol: 'BTCUSDT', price: '102' }, { symbol: 'ETHUSDT', price: '200.1' }];
  const fetchImpl = async (url) => {
    const u = String(url);
    const body = u.includes('/fapi/') ? perp : spot;
    return { ok: true, json: async () => clone(body) };
  };
  const bot = makeTelegramMock();
  const agent = createAgent4({ nexus: h.nexus, bot, cfg: makeCfg(), botUsername: 'arbbot', fetchImpl, now: h.now });
  const t = h.now();
  const bucket = Math.floor(t / 300000);
  let out = await agent.tick();
  assert.equal(out.posted, 1, 'only the BTC post-cost gap clears the threshold');
  const id = `arb:BTCUSDT:${bucket}`;
  const rec = h.store.get(id);
  assert.ok(rec);
  assert.equal(rec.kind, 'arb');
  assert.equal(rec.type, 'arbitrage');
  assert.equal(rec.directional, false);
  assert.equal(rec.side, null);
  assert.equal(rec.state, 'SHADOW');
  assert.equal(rec.buy.venue, 'spot');
  assert.equal(rec.sell.venue, 'perp');
  assert.ok(Math.abs(rec.netPct - 1.6) < 1e-6);
  assert.equal(h.store.list({ kind: 'signal' }).length, 0, 'arbitrage never enters the trade signal store');
  assert.equal(h.state.plans.size, 0);
  assert.equal(bot.calls.sent.length, 1);
  assert.equal(bot.calls.sent[0].extra.message_thread_id, '44');
  assert.match(bot.calls.sent[0].text, /shadow only/);
  assert.match(bot.calls.sent[0].text, /never a directional order/);
  // Same bucket/prices: no duplicate record or post.
  out = await agent.tick();
  assert.equal(out.posted, 0);
  assert.equal(h.store.list({ kind: 'arb' }).length, 1);
  assert.equal(bot.calls.sent.length, 1);
  // Shadow mark updates as the perp price converges.
  h.clockRef.set(t + 5000);
  perp = [{ symbol: 'BTCUSDT', price: '100.6' }, { symbol: 'ETHUSDT', price: '200.1' }];
  out = await agent.tick();
  assert.equal(out.updated, 1);
  const marked = h.store.get(id);
  assert.ok(marked.shadow.updates >= 1);
  assert.ok(marked.shadow.markNetPct < marked.shadow.entryNetPct);
  assert.ok(Number.isFinite(marked.shadow.hypotheticalPnlPct));
  // Expiry closes the shadow record with a final summary post.
  h.clockRef.set(marked.expiresAt + 1);
  out = await agent.tick();
  assert.equal(out.expired, 1);
  assert.equal(h.store.get(id).state, 'EXPIRED');
  assert.ok(bot.calls.sent.some(m => /Arb shadow ended/.test(m.text)));
  // Could never advance to a trade state; owner callback mutes and non-owner is ignored.
  assert.equal(h.store.advance('agent4', id, 'CARD', { reason: 'x' }).ok, false);
  let r = await agent.onUpdate({ callback_query: { id: 'm0', from: { id: 999 }, data: 'a4:mute:ETHUSDT' } });
  assert.equal(r.action, 'unauthorized');
  r = await agent.onUpdate({ callback_query: { id: 'm1', from: { id: OWNER }, data: 'a4:mute:ETHUSDT' } });
  assert.equal(r.ok, true);
  assert.ok(h.store.getSettings().arbMutes.includes('ETHUSDT'));
  // Commands.
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/arb@arbbot' } });
  assert.match(bot.calls.sent.at(-1).text, /Arbitrage shadow monitor/);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/mute_arb@arbbot SOLUSDT' } });
  assert.ok(h.store.getSettings().arbMutes.includes('SOLUSDT'));
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/mute_arb@arbbot' } });
  assert.match(bot.calls.sent.at(-1).text, /Muted arb coins/);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/unmute_arb@arbbot ETHUSDT' } });
  assert.equal(h.store.getSettings().arbMutes.includes('ETHUSDT'), false);
  await agent.onUpdate({ message: { from: { id: OWNER }, text: '/help@arbbot' } });
  assert.match(bot.calls.sent.at(-1).text, /Arbitrage Man/);
});

test('Agent 4 does not create records when post-cost gap is below threshold or feed fails', async () => {
  const h = makeHarness();
  let fail = false;
  const fetchImpl = async (url) => {
    if (fail) throw new Error('feed down');
    const body = String(url).includes('/fapi/')
      ? [{ symbol: 'BTCUSDT', price: '100.1' }]
      : [{ symbol: 'BTCUSDT', price: '100' }];
    return { ok: true, json: async () => body };
  };
  const bot = makeTelegramMock();
  const agent = createAgent4({ nexus: h.nexus, bot, cfg: makeCfg(), fetchImpl, now: h.now });
  let out = await agent.tick();
  assert.equal(out.opportunities, 0);
  assert.equal(h.store.list({ kind: 'arb' }).length, 0);
  fail = true;
  await assert.rejects(() => agent.tick(), /feed down/);
  assert.match(agent._internal.lastScan().error, /feed down/);
});
