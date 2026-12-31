'use strict';
// Wires every agent and helper together:
//   Agent 1 / 1B -> bus signal.raw -> Agent 2 -> engine risk preview (no orders)
//   outcomes -> bus trade.outcome -> Agent 3 supervisor
//   spot/perp prices -> Agent 4 -> Agent 6 shadow decision + Agent 7C opinion
//   Agent 7 router -> Agent 7B opinions / weekly review (only if model keys exist)
//   signals / trade / ops / reminders bots
// Fixed programs only; AI replies never submit, approve, resize or block.
const fs = require('fs');
const path = require('path');
const { createBus } = require('./bus');
const { createJournal } = require('./journal');
const { createOutcomeStore, trackOutcomes } = require('./outcomes');
const { createModelsFromEnv } = require('./models');
const { scanArbOpportunities } = require('./arbSource');
const { createAgent1 } = require('../agent1-nexus');
const { createAgent1b } = require('../agent1b-groups');
const { createAgent2 } = require('../agent2-processor');
const { createAgent3 } = require('../agent3-supervisor');
const { createAgent4 } = require('../agent4-arb');
const { createAgent6 } = require('../agent6-arb-exec');
const { createRouter } = require('../agent7-router');
const { createAgent7b } = require('../agent7b-perp-judge');
const { createAgent7c } = require('../agent7c-arb-judge');
const { createSignalsAgent } = require('../bots/signals');
const { createTradeAgent } = require('../bots/trade');
const { createOpsAgent } = require('../bots/ops');
const { createRemindersAgent } = require('../bots/reminders');

const TF_MS = {
  '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
  '1h': 3_600_000, '2h': 7_200_000, '4h': 14_400_000, '6h': 21_600_000,
  '8h': 28_800_000, '12h': 43_200_000, '1d': 86_400_000,
};
function hubKind(sig) {
  const parts = String(sig.id || '').split(':');
  if (parts.length >= 4 && ['scanner', 'pattern'].includes(parts[0])) return parts[3];
  return sig.setup || sig.source || 'signal';
}
function idTailNumber(id) {
  const parts = String(id || '').split(':');
  const last = parts[parts.length - 1];
  return /^\d{10,16}$/.test(last) ? Number(last) : 0;
}
function toEngineSignal(s, now) {
  const nowMs = typeof now === 'function' ? now : () => Number(now) || Date.now();
  const targets = Array.isArray(s.targets) ? s.targets.filter(x => Number.isFinite(Number(x))) : [];
  const tp = targets.length ? targets[targets.length > 1 ? 1 : 0] : null;
  const sig = {
    id: String(s.id).slice(0, 200),
    source: s.source || 'nexus',
    venue: 'binance-perp',
    symbol: s.symbol,
    side: String(s.side || '').toUpperCase(),
    entry: { type: 'market' },
    stop: String(s.stop),
    created_at: Number(s.createdAt) || nowMs(),
    expires_at: Number(s.expiresAt) || nowMs() + 60_000,
  };
  if (tp != null) sig.take_profit = String(tp);
  return sig;
}
function formatReview(report) {
  const rejected = Object.entries(report.rejected || {}).sort((a, b) => b[1] - a[1])
    .map(([reason, n]) => `${reason}: ${n}`).join(', ') || 'none';
  const lines = [`Supervisor report ${report.id}`, `Rejected / not submitted: ${rejected}`];
  for (const s of report.sources || []) {
    lines.push(`${s.source} / ${s.setup}: grade ${s.grade} n=${s.n} avg=${s.mean == null ? '—' : Number(s.mean).toFixed(2)}R${s.unfilled ? ` unfilled=${s.unfilled}` : ''} → ${s.proposal}`);
  }
  if (!report.sources || !report.sources.length) lines.push('No resolved outcomes yet — sources stay C until results accrue.');
  return lines.join('\n').slice(0, 3500);
}

function createRuntime(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || (() => Date.now());
  const log = opts.log || console;
  const fetchImpl = opts.fetchImpl || fetch;
  const dataDir = path.resolve(opts.dataDir || path.join(__dirname, '..', 'data'));
  const ownerId = String(opts.ownerId || env.TG_OWNER_ID || '');
  const bots = opts.bots || {};
  const nexus = opts.nexus;
  if (!nexus) throw new Error('createRuntime needs nexus');
  if (!bots.signals || !bots.ops) throw new Error('createRuntime needs signals and ops bots');

  fs.mkdirSync(dataDir, { recursive: true });
  const journal = opts.journal || createJournal(path.join(dataDir, 'signals.jsonl'));
  const outcomes = opts.outcomes || createOutcomeStore(path.join(dataDir, 'outcomes.jsonl'));
  const bus = opts.bus || createBus(path.join(dataDir, 'bus.jsonl'));
  const models = opts.models || createModelsFromEnv(env, fetchImpl);
  const router = createRouter(models, { timeoutMs: Number(env.AGENT_AI_TIMEOUT_MS) || 20_000 });
  const reportsBot = bots.reports || bots.ops;
  const arbBot = bots.arb || bots.ops;

  const agent1 = createAgent1(bus);
  const agent1b = createAgent1b(bus);
  const engine = opts.engineBridge || {
    async submit(s) {
      if (typeof nexus.previewAgentSignal !== 'function') return { status: 'shadow', ok: true };
      const res = await nexus.previewAgentSignal(toEngineSignal(s, now));
      if (res && res.error && res.ok === undefined) throw new Error(res.error);
      return res;
    },
  };
  const agent2 = createAgent2(bus, engine);
  const agent4 = createAgent4(bus);
  const agent6 = createAgent6(bus, { mode: 'shadow' });
  const agent3 = createAgent3(bus);
  const agent7b = createAgent7b(bus, router);
  const agent7c = createAgent7c(bus, router);

  async function sendOpinion(answers, header) {
    const lines = (answers || []).map(a => a.error ? `${a.model}: unavailable (${a.error})` : `${a.model}: ${a.text}`);
    if (!lines.length) return;
    await reportsBot.send(ownerId, `${header}\nAI opinion is information only — it never submits, approves or resizes.\n${lines.join('\n')}`.slice(0, 3500));
  }

  async function onAlert(sig, row) {
    if (!models.length) return;
    const signal = {
      id: sig.id, symbol: sig.symbol, side: sig.side, timeframe: sig.timeframe,
      entry: Number(row.entry != null ? row.entry : row.price), stop: Number(row.stop) || undefined,
      targets: Array.isArray(row.targets) ? row.targets : undefined, setup: row.setup,
    };
    const answers = await agent7b.opine(signal);
    await sendOpinion(answers, `AI opinion on ${sig.symbol} ${String(sig.side).toUpperCase()} (${row.tier})`);
  }

  const signals = createSignalsAgent({ nexus, bot: bots.signals, journal, chatId: ownerId, outcomes, onAlert, now, log });
  const trade = bots.trade ? createTradeAgent({ nexus, bot: bots.trade, ownerId, log }) : null;
  const reminders = bots.reminders
    ? createRemindersAgent({ nexus, bot: bots.reminders, ownerId, stateFile: path.join(dataDir, 'reminders-sent.json'), log })
    : null;

  async function runSupervisor(label = 'manual') {
    const report = await agent3.review(`supervisor:${label}:${now()}`);
    await reportsBot.send(ownerId, formatReview(report)).catch(e => log.error('supervisor send failed', e.message));
    return report;
  }

  async function runWeekly() {
    const outcomesRows = outcomes.rows;
    const weekId = new Date(now()).toISOString().slice(0, 10);
    if (!models.length) {
      const stats = { trades: outcomesRows.length, wins: outcomesRows.filter(o => o.r > 0).length, totalR: outcomesRows.reduce((a, o) => a + o.r, 0) };
      await reportsBot.send(ownerId, `Weekly numbers (no AI models configured): ${stats.trades} resolved, ${stats.wins} wins, ${stats.totalR.toFixed(2)}R total`).catch(() => {});
      return { stats, answers: [] };
    }
    const out = await agent7b.weekly(weekId, outcomesRows);
    const answers = (out.answers || []).map(a => a.error ? `${a.model}: unavailable (${a.error})` : `${a.model}: ${a.text}`);
    await reportsBot.send(ownerId, `Weekly review — ${out.stats.trades} resolved, ${out.stats.wins} wins, ${out.stats.totalR.toFixed(2)}R total\n${answers.join('\n')}`.slice(0, 3500));
    return out;
  }

  async function syncHubSignals() {
    if (typeof nexus.signals !== 'function') return { emitted: 0 };
    const res = await nexus.signals(now() - 24 * 3600_000);
    if (!res || !res.ok || !Array.isArray(res.signals)) throw new Error((res && res.error) || 'hub unavailable');
    let emitted = 0;
    for (const sig of [...res.signals].sort((a, b) => a.createdAt - b.createdAt)) {
      if (!sig || sig.type !== 'signal' || sig.missed) continue;
      const entry = Number(sig.entry != null ? sig.entry : sig.price);
      const stop = Number(sig.stop);
      const targets = Array.isArray(sig.targets) ? sig.targets.map(Number).filter(x => Number.isFinite(x)) : [];
      const expiresAt = Number(sig.expiresAt) || Number(sig.createdAt) + 3_600_000;
      let ok = false;
      const extra = {};
      for (const k of ['entryType', 'exitPlan', 'takeProfit', 'split', 'trailEnabled', 'trailMode', 'atr', 'feeRate', 'slippageRate']) {
        if (sig[k] !== undefined) extra[k] = sig[k];
      }
      if (String(sig.source).startsWith('telegram')) {
        const parts = String(sig.id).split(':');
        const chatId = String(sig.source).replace(/^telegram:/, '') || parts[1];
        const messageId = parts[2] || sig.id;
        const rev = parts[3] && /^e\d+$/.test(parts[3]) ? parts[3] : 0;
        ok = await agent1b.emit({ chatId, messageId, revision: rev, symbol: sig.symbol, side: sig.side, entry, stop, targets, expiresAt, ...extra });
      } else {
        const setup = sig.setup || hubKind(sig);
        const candleTime = Number(sig.candleTime) || idTailNumber(sig.id) || Number(sig.createdAt);
        ok = await agent1.emit({
          symbol: sig.symbol, timeframe: sig.timeframe, side: sig.side, setup, candleTime,
          entry, stop, targets, expiresAt, source: sig.source, createdAt: Number(sig.createdAt) || now(),
          ...extra,
        });
      }
      if (ok) emitted++;
    }
    return { emitted };
  }

  async function runOutcomes() {
    const res = await trackOutcomes({
      journal, outcomes, now,
      candlesFor: (symbol, tf, limit) => nexus.candles(symbol, tf, limit),
      log: { warn: (...a) => log.error(...a) },
    });
    const published = new Set(bus.read('trade.outcome').map(o => o.id));
    for (const o of outcomes.rows) {
      if (!published.has(o.id)) await agent2.recordOutcome(o);
    }
    return res;
  }

  bus.on('arb.opportunity', async (o) => {
    const side = `buy ${o.buy.venue} ${o.buy.price} / sell ${o.sell.venue} ${o.sell.price}`;
    await arbBot.send(ownerId, `Arbitrage (shadow only, never a directional order)\n${o.symbol}: ${side}\ngross ${o.grossPct.toFixed(3)}% · net ${o.netPct.toFixed(3)}%`).catch(e => log.error('arb alert failed', e.message));
    if (models.length) {
      try { const answers = await agent7c.opine(o); await sendOpinion(answers, `AI opinion on arbitrage ${o.symbol}`); }
      catch (e) { log.error('arb judge failed', e.message); }
    }
  });

  async function runArb() {
    const opps = await scanArbOpportunities({ fetchImpl, now, minNetPct: 0.15 });
    let found = 0;
    for (const o of opps) {
      const opp = await agent4.check(o);
      if (opp) found++;
    }
    return { opportunities: opps.length, published: found };
  }

  const commands = {
    '/review': () => runSupervisor('command'),
    '/weekly': () => runWeekly(),
  };
  const ops = createOpsAgent({ nexus, bot: bots.ops, ownerId, commands });

  return {
    bus, journal, outcomes, models, bots, agents: { signals, trade, ops, reminders, agent1, agent1b, agent2, agent3, agent4, agent6, agent7b, agent7c },
    tasks: { syncHubSignals, runOutcomes, runSupervisor, runWeekly, runArb },
    onAlert,
  };
}
module.exports = { createRuntime, toEngineSignal, formatReview, hubKind };
