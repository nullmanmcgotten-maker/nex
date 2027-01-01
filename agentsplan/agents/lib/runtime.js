'use strict';
// Wires the four Telegram agents to the shared NEXUS server.
//   Agent 1 (Signals)     : hub -> shared record NEW/SKIPPED -> Signals topic
//   Agent 2 (Trade)       : shared record -> cards/approvals/engine -> Trades topic
//   Agent 3 (Reports)     : CLOSED -> review/grade/proposal/opinion -> Reviews topic
//   Agent 4 (Arbitrage)   : spot/perp post-cost gaps -> shadow only -> Arbitrage topic
// One bot token per agent, one poller per token. Agent outage alerts the owner
// and leaves exchange-side stops untouched.
const fs = require('fs');
const path = require('path');
const { createAgent1 } = require('../agent1-signals');
const { createAgent2 } = require('../agent2-executor');
const { createAgent3 } = require('../agent3-supervisor');
const { createAgent4 } = require('../agent4-arb');
const { createModelsFromEnv } = require('./models');

function createRuntime(opts = {}) {
  const cfg = opts.cfg || {};
  const nexus = opts.nexus;
  if (!nexus) throw new Error('createRuntime needs a nexus client');
  const bots = opts.bots || {};
  for (const name of ['agent1', 'agent2', 'agent3', 'agent4']) {
    if (!bots[name]) throw new Error(`createRuntime needs ${name} bot`);
  }
  const log = opts.log || console;
  const now = opts.now || (() => Date.now());
  const fetchImpl = opts.fetchImpl || fetch;
  const dataDir = path.resolve(opts.dataDir || path.join(__dirname, '..', 'data'));
  const usernames = opts.usernames || {};
  const models = opts.models || createModelsFromEnv(opts.env || process.env, fetchImpl);
  fs.mkdirSync(dataDir, { recursive: true });

  const agent1 = createAgent1({ nexus, bot: bots.agent1, cfg, botUsername: usernames.agent1 || '', now, log });
  const agent2 = createAgent2({ nexus, bot: bots.agent2, cfg, botUsername: usernames.agent2 || '', now, log });
  const agent3 = createAgent3({ nexus, bot: bots.agent3, cfg, botUsername: usernames.agent3 || '', models, now, log });
  const agent4 = createAgent4({ nexus, bot: bots.agent4, cfg, botUsername: usernames.agent4 || '', fetchImpl, now, log });

  const down = new Set();
  function topicExtra() {
    const id = cfg.topics && cfg.topics.control;
    return id ? { message_thread_id: id } : undefined;
  }
  async function alert(agentName, text) {
    const bot = bots[agentName] || bots.agent2;
    try { await bot.send(cfg.chatId, text, topicExtra() || {}); } catch (e) { log.warn && log.warn('alert send failed', e.message); }
  }
  // Run one agent task; alert owner once on outage and once on recovery.
  async function watch(name, fn) {
    try {
      const out = await fn();
      if (down.delete(name)) await alert('agent2', `✅ ${name} recovered — work resumes.`);
      return out;
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 300);
      log.error && log.error(`${name} failed`, msg);
      if (!down.has(name)) {
        down.add(name);
        await alert('agent2', `⚠ <b>${name} outage</b> — this part stops new work; existing exchange stops stay in place.\n${msg.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}`);
      }
      return { error: msg, down: true };
    }
  }

  const tasks = {
    signals: () => watch('Signal Man', agent1.tick),
    trade: () => watch('Executor', agent2.tick),
    review: () => watch('Supervisor', agent3.tick),
    arb: () => watch('Arbitrage Man', agent4.tick),
  };

  // Telegram update polling with persisted offsets, one poller per bot token.
  const offsetFile = path.join(dataDir, 'telegram-offsets.json');
  function loadOffsets() {
    try { return JSON.parse(fs.readFileSync(offsetFile, 'utf8')) || {}; } catch (_) { return {}; }
  }
  function saveOffsets(offsets) {
    try {
      const tmp = `${offsetFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(offsets, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, offsetFile);
    } catch (e) { log.warn && log.warn('offset save failed', e.message); }
  }
  let stopping = false;
  function startPolling() {
    const offsets = loadOffsets();
    const map = { agent1, agent2, agent3, agent4 };
    for (const name of Object.keys(map)) {
      const bot = bots[name];
      if (!bot || typeof bot.poll !== 'function') continue;
      Promise.resolve(bot.poll((u) => map[name].onUpdate(u), {
        stop: () => stopping,
        offset: Number(offsets[name]) || 0,
        allowedUpdates: ['message', 'callback_query'],
        onOffset: (n) => { offsets[name] = n; saveOffsets(offsets); },
      })).catch((e) => log.error && log.error(`${name} poll loop ended`, e.message));
    }
  }

  const timers = [];
  function start(options = {}) {
    const runIntervals = options.intervals !== false;
    const runPolling = options.polling !== false;
    const schedules = [
      [opts.scanIntervalMs || cfg.scanIntervalMs || 5000, tasks.signals],
      [opts.tradeIntervalMs || cfg.tradeIntervalMs || 4000, tasks.trade],
      [opts.reviewIntervalMs || cfg.reviewIntervalMs || 60000, tasks.review],
      [opts.arbIntervalMs || cfg.arbIntervalMs || 300000, tasks.arb],
    ];
    if (runIntervals) {
      for (const [ms, fn] of schedules) {
        Promise.resolve(fn());
        const timer = setInterval(() => { Promise.resolve(fn()); }, Math.max(1000, ms));
        if (timer.unref) timer.unref();
        timers.push(timer);
      }
    }
    if (runPolling) startPolling();
  }
  function stop() {
    stopping = true;
    for (const t of timers) { try { clearInterval(t); } catch (_) {} }
    timers.length = 0;
  }

  return { agents: { agent1, agent2, agent3, agent4 }, tasks, watch, start, stop, startPolling, models, down };
}

module.exports = { createRuntime };
