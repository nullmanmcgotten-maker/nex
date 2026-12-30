'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTelegramApprovals, normalizeOwnerIds, CALLBACK_RE } = require('./telegramApprovals');

const OWNER = 555001;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-tg-'));
}

function setup(opts = {}) {
  const dir = tmpDir();
  const apiCalls = [];
  let queue = [];
  const api = async (method, payload) => {
    apiCalls.push({ method, payload });
    if (method === 'getUpdates') return queue.shift() || [];
    return true;
  };
  const planCalls = [];
  const plans = opts.plans || {
    async approve(id, o) { planCalls.push({ op: 'approve', id, o }); return opts.approveResult ? opts.approveResult(id, o) : { ok: true, plan: { id, status: 'filled' } }; },
    async reject(id, o) { planCalls.push({ op: 'reject', id, o }); return { ok: true, plan: { id, status: 'rejected' } }; },
  };
  const tg = createTelegramApprovals({
    plans, api, dataDir: dir, ownerIds: [OWNER],
    pollTimeoutSec: 0, retryMs: 10,
    log: () => {},
  });
  return {
    tg, apiCalls, planCalls, dir, plans,
    pushUpdates(updates) { queue.push(updates); },
    answers() { return apiCalls.filter(c => c.method === 'answerCallbackQuery').map(c => c.payload); },
  };
}

const cbUpdate = (updateId, fromId, data, extra = {}) => ({
  update_id: updateId,
  callback_query: {
    id: 'cbq-' + updateId,
    from: { id: fromId, is_bot: false, first_name: 'Owner' },
    message: { message_id: 10, chat: { id: fromId, type: 'private' } },
    data,
    ...extra,
  },
});

test('normalizeOwnerIds and callback parsing are strict', () => {
  const ids = normalizeOwnerIds('123, 456 abc -7');
  assert.deepEqual(Array.from(ids).sort(), ['-7', '123', '456']);
  assert.equal(CALLBACK_RE.test('plan:approve:pl_abc123'), true);
  assert.equal(CALLBACK_RE.test('plan:approve:pl_abc/../x'), false);
  assert.equal(CALLBACK_RE.test('other:approve:pl_abc'), false);
  assert.equal(CALLBACK_RE.exec('plan:confirm:pl_1')[1], 'confirm');
});

test('callbacks from any user other than the owner are ignored and answered unauthorized', async () => {
  const { tg, answers, planCalls } = setup();
  const out = await tg.handleUpdate(cbUpdate(1, 999999, 'plan:approve:pl_abc'));
  assert.equal(out.action, 'unauthorized');
  assert.equal(planCalls.length, 0);
  assert.equal(answers().length, 1);
  assert.match(answers()[0].text, /Not authorized/);
  assert.equal(answers()[0].show_alert, false);
});

test('no owner configured means all callbacks are rejected', async () => {
  const dir = tmpDir();
  const planCalls = [];
  const tg = createTelegramApprovals({
    plans: { async approve() { planCalls.push('approve'); return { ok: true }; } },
    api: async () => true, dataDir: dir, ownerIds: [],
  });
  const out = await tg.handleUpdate(cbUpdate(1, OWNER, 'plan:approve:pl_abc'));
  assert.equal(out.action, 'unauthorized');
  assert.equal(planCalls.length, 0);
});

test('owner Approve calls plans.approve with source telegram and answers', async () => {
  const { tg, answers, planCalls } = setup();
  const out = await tg.handleUpdate(cbUpdate(1, OWNER, 'plan:approve:pl_abc123'));
  assert.equal(out.action, 'approve');
  assert.equal(planCalls.length, 1);
  assert.equal(planCalls[0].id, 'pl_abc123');
  assert.equal(planCalls[0].o.source, 'telegram');
  assert.equal(planCalls[0].o.confirmPriceMove, false);
  assert.match(answers()[0].text, /Approved/);
});

test('double tap: second tap reports already acted and never calls approve twice into the engine path', async () => {
  let calls = 0;
  const { tg, answers, planCalls } = setup({
    approveResult: () => {
      calls++;
      if (calls > 1) return { ok: false, code: 'already_acted', status: 'filled', error: 'plan is filled' };
      return { ok: true, plan: { id: 'pl_x', status: 'filled' } };
    },
  });
  await tg.handleUpdate(cbUpdate(1, OWNER, 'plan:approve:pl_x'));
  const second = await tg.handleUpdate(cbUpdate(2, OWNER, 'plan:approve:pl_x'));
  assert.equal(planCalls.length, 2);
  assert.equal(second.result.ok, false);
  const last = answers()[answers().length - 1];
  assert.match(last.text, /Already/);
  assert.equal(last.show_alert, true);
});

test('price moved asks again with a confirm button; confirm resubmits with confirmPriceMove', async () => {
  const { tg, apiCalls, planCalls, answers } = setup({
    approveResult: (id, o) => (o.confirmPriceMove
      ? { ok: true, plan: { id, status: 'filled' } }
      : { ok: false, code: 'price_moved', movedR: 0.42, price: 120, entry: 116, plan: { id, symbol: 'BTCUSDT' } }),
  });
  await tg.handleUpdate(cbUpdate(1, OWNER, 'plan:approve:pl_abc'));
  const confirmMsg = apiCalls.find(c => c.method === 'sendMessage');
  assert.ok(confirmMsg);
  const buttons = confirmMsg.payload.reply_markup.inline_keyboard[0];
  assert.equal(buttons[0].callback_data, 'plan:confirm:pl_abc');
  assert.equal(buttons[1].callback_data, 'plan:reject:pl_abc');
  assert.match(answers()[0].text, /Price moved 0.42R/);

  const out = await tg.handleUpdate(cbUpdate(2, OWNER, 'plan:confirm:pl_abc'));
  assert.equal(out.action, 'confirm');
  assert.equal(planCalls[1].o.confirmPriceMove, true);
  assert.equal(out.result.ok, true);
});

test('reject and edit callbacks are handled and only the owner can use them', async () => {
  const { tg, planCalls, answers } = setup();
  const r = await tg.handleUpdate(cbUpdate(1, OWNER, 'plan:reject:pl_abc'));
  assert.equal(r.action, 'reject');
  assert.equal(planCalls[0].op, 'reject');
  assert.equal(planCalls[0].o.source, 'telegram');
  assert.match(answers()[0].text, /Rejected/);

  const e = await tg.handleUpdate(cbUpdate(2, OWNER, 'plan:edit:pl_abc'));
  assert.equal(e.action, 'edit');
  assert.match(answers()[1].text, /dashboard/);

  await tg.handleUpdate(cbUpdate(3, 123, 'plan:reject:pl_abc'));
  assert.equal(planCalls.length, 1);
});

test('owner Trail toggle flips trailEnabled on a pending plan only', async () => {
  const patched = [];
  let current = { id: 'pl_t', status: 'pending', trailEnabled: true };
  const plans = {
    async approve() { return { ok: true }; },
    async reject() { return { ok: true }; },
    get(id) { return id === current.id ? current : null; },
    async patchPlan(id, patch) {
      patched.push({ id, patch });
      current = { ...current, trailEnabled: !!patch.trailEnabled };
      return { ok: true, plan: current };
    },
  };
  const dir = tmpDir();
  const answers = [];
  const tg = createTelegramApprovals({
    plans, dataDir: dir, ownerIds: [OWNER], pollTimeoutSec: 0,
    api: async (method, payload) => {
      if (method === 'answerCallbackQuery') answers.push(payload);
      return true;
    },
  });
  const out = await tg.handleUpdate(cbUpdate(1, OWNER, 'plan:trail:pl_t'));
  assert.equal(out.action, 'trail');
  assert.deepEqual(patched[0], { id: 'pl_t', patch: { trailEnabled: false } });
  assert.match(answers[0].text, /Trail OFF/);

  // Non-owner cannot toggle.
  await tg.handleUpdate(cbUpdate(2, 999, 'plan:trail:pl_t'));
  assert.equal(patched.length, 1);

  // Settled plan is refused without patching.
  current = { id: 'pl_t', status: 'filled', trailEnabled: false };
  const again = await tg.handleUpdate(cbUpdate(3, OWNER, 'plan:trail:pl_t'));
  assert.equal(again.result.ok, false);
  assert.equal(patched.length, 1);
});

test('pollOnce processes only callback updates once and persists the offset across restart', async () => {
  const dir = tmpDir();
  const calls = [];
  const planCalls = [];
  const plans = {
    async approve(id) { planCalls.push(id); return { ok: true, plan: { id, status: 'filled' } }; },
    async reject(id) { return { ok: true }; },
  };
  const make = (dir) => createTelegramApprovals({
    plans, dataDir: dir, ownerIds: [OWNER], pollTimeoutSec: 0,
    api: async (method, payload) => {
      if (method === 'getUpdates') {
        assert.equal(payload.allowed_updates[0], 'callback_query');
        return [{ ...cbUpdate(100, OWNER, 'plan:approve:pl_1') }, { update_id: 101, message: { text: 'hello' } }];
      }
      return true;
    },
  });
  const tg = make(dir);
  const res = await tg.pollOnce();
  assert.equal(res.handled, 2);
  assert.equal(tg.offset, 102);
  assert.deepEqual(planCalls, ['pl_1']);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'telegram-offset.json'), 'utf8'));
  assert.equal(saved.offset, 102);

  // Restart loads the persisted offset so getUpdates resumes at 102.
  let seenOffset = null;
  const tg2 = createTelegramApprovals({
    plans, dataDir: dir, ownerIds: [OWNER], pollTimeoutSec: 0,
    api: async (method, payload) => {
      if (method === 'getUpdates') { seenOffset = payload.offset; return []; }
      return true;
    },
  });
  await tg2.pollOnce();
  assert.equal(seenOffset, 102);
  assert.deepEqual(planCalls, ['pl_1']);
});

test('duplicate update id inside one process is not processed twice', async () => {
  const dir = tmpDir();
  const planCalls = [];
  const plans = { async approve(id) { planCalls.push(id); return { ok: true, plan: { id } }; }, async reject() { return { ok: true }; } };
  const updates = [{ ...cbUpdate(7, OWNER, 'plan:approve:pl_x') }, { ...cbUpdate(7, OWNER, 'plan:approve:pl_x') }];
  const tg = createTelegramApprovals({
    plans, dataDir: dir, ownerIds: [OWNER], pollTimeoutSec: 0,
    api: async (method) => (method === 'getUpdates' ? updates : true),
  });
  await tg.pollOnce();
  assert.deepEqual(planCalls, ['pl_x']);
});

test('getUpdates errors propagate so the poll loop can back off', async () => {
  const dir = tmpDir();
  const tg = createTelegramApprovals({
    plans: { async approve() { return { ok: true }; } },
    api: async () => { throw new Error('network down'); },
    dataDir: dir, ownerIds: [OWNER], pollTimeoutSec: 0,
  });
  await assert.rejects(() => tg.pollOnce(), /network down/);
});

test('start/stop controls the poll loop and stop is idempotent', async () => {
  const dir = tmpDir();
  let polls = 0;
  const tg = createTelegramApprovals({
    plans: { async approve() { return { ok: true }; } },
    api: async (method) => { if (method === 'getUpdates') { polls++; return []; } return true; },
    dataDir: dir, ownerIds: [OWNER], pollTimeoutSec: 0, retryMs: 5,
  });
  tg.start();
  await new Promise(r => setTimeout(r, 30));
  tg.stop();
  const after = polls;
  await new Promise(r => setTimeout(r, 30));
  assert.ok(polls >= 1);
  assert.equal(polls, after);
  tg.stop();
});
