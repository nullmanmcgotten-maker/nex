'use strict';
const fs = require('fs');
const path = require('path');
const { createBot } = require('./lib/telegram');
const { createNexus } = require('./lib/nexus');
const { createRuntime } = require('./lib/runtime');

const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
const env = process.env;
const need = ['TG_SIGNALS_TOKEN', 'TG_OPS_TOKEN', 'TG_OWNER_ID'];
const tradeBotCards = env.TRADE_BOT_APPROVALS === '1';
if (tradeBotCards) need.push('TG_TRADE_TOKEN');
const missing = need.filter(k => !env[k]);
if (missing.length) { console.error('Missing settings:', missing.join(', ')); process.exit(1); }
const tokenKeys = ['TG_SIGNALS_TOKEN', 'TG_TRADE_TOKEN', 'TG_OPS_TOKEN', 'TG_REPORTS_TOKEN', 'TG_ARB_TOKEN', 'TG_REMINDERS_TOKEN'];
const provided = tokenKeys.filter(k => env[k]);
if (new Set(provided.map(k => env[k])).size !== provided.length) {
  console.error('Each bot needs its own token.'); process.exit(1);
}

const ownerId = env.TG_OWNER_ID;
const nexus = createNexus(env.NEXUS_URL || undefined);
const signup = k => env[k] ? createBot(env[k]) : null;
const bots = {
  signals: createBot(env.TG_SIGNALS_TOKEN),
  trade: signup('TG_TRADE_TOKEN'),
  ops: createBot(env.TG_OPS_TOKEN),
  reports: signup('TG_REPORTS_TOKEN'),
  arb: signup('TG_ARB_TOKEN'),
  reminders: signup('TG_REMINDERS_TOKEN'),
};
const runtime = createRuntime({ env, bots, nexus, ownerId, dataDir: env.AGENT_DATA_DIR || path.join(__dirname, 'data'), log: console });
const { signals, trade, ops, reminders } = runtime.agents;

function every(ms, name, fn, runNow = false) {
  const loop = async () => {
    try { await ops.watch(name, fn); } catch (e) { console.error(e.message); }
    setTimeout(loop, ms);
  };
  if (runNow) loop();
  else setTimeout(loop, ms);
}

// Fast loops start immediately; hourly/daily reports wait for their interval so
// restarting the process does not resend digests, supervisor reports or weekly reviews.
every(5_000, 'signals agent', signals.tick, true);
every(15_000, 'hub-to-agents', runtime.tasks.syncHubSignals, true);
every(10 * 60_000, 'outcome tracker', runtime.tasks.runOutcomes, true);
every(3600_000, 'digest', signals.flushDigest);
every(6 * 3600_000, 'supervisor', () => runtime.tasks.runSupervisor('scheduled'));
every(7 * 86400_000, 'weekly review', runtime.tasks.runWeekly);
if (env.AGENT_ARB_ENABLED !== '0') every(5 * 60_000, 'arbitrage monitor', runtime.tasks.runArb, true);
if (reminders) every(30_000, 'reminders bot', reminders.tick, true);

signalsBotPoll:
{
  bots.signals.poll(signals.onUpdate);
  bots.ops.poll(ops.onUpdate);
  if (bots.reports) {
    const handler = async (u) => {
      const msg = u && u.message;
      if (!msg || String(msg.from && msg.from.id) !== String(ownerId)) return;
      if (msg.text === '/review') await runtime.tasks.runSupervisor('command').catch(e => bots.reports.send(ownerId, e.message));
      else if (msg.text === '/weekly') await runtime.tasks.runWeekly().catch(e => bots.reports.send(ownerId, e.message));
    };
    bots.reports.poll(handler);
  }
}

if (tradeBotCards && trade) {
  every(3_000, 'trade agent', trade.tick, true);
  bots.trade.poll(trade.onUpdate);
  console.log('Trade bot approval cards ENABLED — make sure server.js telegramApprovals.start() is removed so cards are not sent twice.');
} else {
  console.log('Trade bot approval cards disabled: built-in server approvals send the cards. Set TRADE_BOT_APPROVALS=1 only after removing telegramApprovals.start() from server.js.');
}
console.log(`NEXUS agents running (${runtime.models.length} AI judge model(s) configured)`);
