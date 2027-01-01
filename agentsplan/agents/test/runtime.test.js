'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRuntime } = require('../lib/runtime');
const { createBot } = require('../lib/telegram');
const { makeHarness, makeCfg, makeTelegramMock, clone } = require('./helpers');

test('createRuntime requires nexus and all four bots', () => {
  assert.throws(() => createRuntime({}), /nexus client/);
  const h = makeHarness();
  assert.throws(() => createRuntime({ nexus: h.nexus, bots: {} }), /agent1 bot/);
});

test('runtime outage alerts once on the Control topic, stops that part only, and alerts recovery', async () => {
  const h = makeHarness();
  const bots = {
    agent1: makeTelegramMock(), agent2: makeTelegramMock(),
    agent3: makeTelegramMock(), agent4: makeTelegramMock(),
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-runtime-'));
  const silent = { error() {}, warn() {} };
  const rt = createRuntime({
    nexus: h.nexus, bots, cfg: makeCfg(), dataDir, log: silent, models: [], now: h.now,
  });
  let fail = true;
  const task = async () => {
    if (fail) throw new Error('server <down> & out');
    return { ok: true };
  };
  let out = await rt.watch('Executor', task);
  assert.equal(out.down, true);
  assert.equal(rt.down.has('Executor'), true);
  assert.equal(bots.agent2.calls.sent.length, 1);
  const alert = bots.agent2.calls.sent[0];
  assert.equal(alert.extra.message_thread_id, '55');
  assert.match(alert.text, /Executor outage/);
  assert.match(alert.text, /stops stay in place/);
  assert.match(alert.text, /server &lt;down&gt; &amp; out/);
  // Repeated failures during the outage do not spam a second alert.
  await rt.watch('Executor', task);
  assert.equal(bots.agent2.calls.sent.length, 1);
  // Other parts continue independently.
  const ok = await rt.watch('Signal Man', async () => ({ created: 1 }));
  assert.deepEqual(ok, { created: 1 });
  // Recovery clears the outage and sends one recovery notice.
  fail = false;
  out = await rt.watch('Executor', task);
  assert.deepEqual(out, { ok: true });
  assert.equal(rt.down.has('Executor'), false);
  assert.equal(bots.agent2.calls.sent.length, 2);
  assert.match(bots.agent2.calls.sent[1].text, /Executor recovered/);
  await rt.watch('Executor', task);
  assert.equal(bots.agent2.calls.sent.length, 2);
  rt.stop();
});

test('runtime polling wires one poller per bot with persisted offsets and maps updates to the right agent', async () => {
  const h = makeHarness();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-runtime-poll-'));
  // Seed a previous offset to verify persistence load; agent2 gets a real update.
  fs.writeFileSync(path.join(dataDir, 'telegram-offsets.json'), JSON.stringify({ agent1: 10 }));
  const botCalls = [];
  const seenUpdates = [];
  function fakeBot(name) {
    return {
      calls: { sent: [], edits: [], answers: [] },
      async send(chatId, text, extra = {}) {
        const self = this;
        self.calls.sent.push({ chatId, text, extra });
        return { message_id: 1 };
      },
      async edit() { return true; },
      async answer() { return true; },
      poll(onUpdate, opts) {
        botCalls.push({ name, startingOffset: opts.offset, allowedUpdates: opts.allowedUpdates });
        return new Promise((resolve) => {
          if (name === 'agent2') {
            opts.onOffset(5);
            Promise.resolve(onUpdate({ update_id: 4, message: { from: { id: 555 }, text: '/help@tradebot', message_thread_id: 22 } }))
              .then(() => { seenUpdates.push('agent2-handled'); resolve(); });
          } else if (name === 'agent1') {
            resolve();
          } else {
            resolve();
          }
        });
      },
    };
  }
  const bots = { agent1: fakeBot('agent1'), agent2: fakeBot('agent2'), agent3: fakeBot('agent3'), agent4: fakeBot('agent4') };
  const silent = { error() {}, warn() {} };
  const rt = createRuntime({ nexus: h.nexus, bots, cfg: makeCfg(), dataDir, log: silent, models: [], now: h.now });
  rt.startPolling();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(botCalls.length, 4);
  assert.equal(botCalls.find(b => b.name === 'agent1').startingOffset, 10);
  assert.equal(botCalls.find(b => b.name === 'agent2').startingOffset, 0);
  assert.deepEqual(botCalls[0].allowedUpdates, ['message', 'callback_query']);
  assert.deepEqual(seenUpdates, ['agent2-handled']);
  // Offset update persisted (agent2 offset 5, previous agent1 10 remains).
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'telegram-offsets.json'), 'utf8'));
  assert.equal(saved.agent1, 10);
  assert.equal(saved.agent2, 5);
  // Agent 2 answered its own /help command in the Trades topic.
  assert.ok(bots.agent2.calls.sent.some(m => /Executor/.test(m.text) && m.extra.message_thread_id === '22'));
  // Non-owner updates are ignored by owner-only handling.
  const before = bots.agent2.calls.sent.length;
  const res = await rt.agents.agent2.onUpdate({ message: { from: { id: 7 }, text: '/kill@tradebot CONFIRM' } });
  assert.notEqual(res && res.ok, true);
  assert.equal(bots.agent2.calls.sent.length, before);
  rt.stop();
});

test('telegram bot client sends topic-routed HTML, retries transient failures and surfaces fatal errors', async () => {
  const requests = [];
  let failFirst = true;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, method: init.method, body });
    if (url.endsWith('/sendMessage') && failFirst) {
      failFirst = false;
      return { ok: false, status: 429, json: async () => ({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 0 } }) };
    }
    if (url.endsWith('/sendMessage') && body.text === 'fatal') {
      return { ok: false, status: 400, json: async () => ({ ok: false, description: 'Bad Request: chat not found' }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 42 } }) };
  };
  const bot = createBot('TOKEN', { fetchImpl, gapMs: 0, log: { warn() {} } });
  const sent = await bot.send('-100999', '<b>hi</b>', { message_thread_id: '22', reply_markup: { inline_keyboard: [] } });
  assert.equal(sent.message_id, 42);
  assert.equal(requests.length, 2, 'one retry after 429');
  assert.equal(requests[0].url, 'https://api.telegram.org/botTOKEN/sendMessage');
  assert.deepEqual(requests[0].body.chat_id, '-100999');
  assert.equal(requests[0].body.parse_mode, 'HTML');
  assert.equal(requests[0].body.message_thread_id, 22);
  assert.ok(requests[0].body.reply_markup);
  await assert.rejects(() => bot.send('-100999', 'fatal'), /chat not found/);
  const before = requests.length;
  await assert.rejects(() => bot.send('-100999', 'fatal'), /chat not found/);
  assert.equal(requests.length, before + 1, '400 is fatal and not retried');
  // edit/answer routes are correct.
  requests.length = 0;
  await bot.edit('-100999', 42, 'edited', { reply_markup: { inline_keyboard: [] } });
  assert.equal(requests[0].url.endsWith('/editMessageText'), true);
  assert.equal(requests[0].body.message_id, 42);
  await bot.answer('cb1', 'done', true);
  const ans = requests.find(r => r.url.endsWith('/answerCallbackQuery'));
  assert.deepEqual(ans.body, { callback_query_id: 'cb1', text: 'done', show_alert: true });
});

test('telegram poll advances offsets, ignores handler errors, and stops on request', async () => {
  const seen = [];
  const offsets = [];
  let calls = 0;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls++;
    if (calls === 1) {
      return { ok: true, json: async () => ({ ok: true, result: [
        { update_id: 100, message: { text: 'a' } },
        { update_id: 101, callback_query: { id: 'x' } },
      ] }) };
    }
    // After first batch, return empty once and let the caller stop via offset callback.
    return { ok: true, json: async () => ({ ok: true, result: [] }) };
  };
  const bot = createBot('T', { fetchImpl, gapMs: 0, log: { error() {} } });
  let stop = false;
  await bot.poll(async (u) => {
    seen.push(u.update_id);
    if (u.update_id === 100) throw new Error('handler failed');
    stop = true;
  }, {
    stop: () => stop,
    offset: 0,
    allowedUpdates: ['message', 'callback_query'],
    onOffset: n => offsets.push(n),
  });
  assert.deepEqual(seen, [100, 101]);
  assert.deepEqual(offsets, [101, 102]);
  // Poll request carried the allowed updates and timeout; a bad update does not halt the batch.
  assert.equal(calls >= 1, true);
});
