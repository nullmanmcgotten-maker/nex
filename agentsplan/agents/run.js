'use strict';
const fs = require('fs');
const path = require('path');
const { createBot } = require('./lib/telegram');
const { createNexus } = require('./lib/nexus');
const { createJournal } = require('./lib/journal');
const { createSignalsAgent } = require('./bots/signals');
const { createTradeAgent } = require('./bots/trade');
const { createOpsAgent } = require('./bots/ops');

const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
const need = ['TG_SIGNALS_TOKEN', 'TG_TRADE_TOKEN', 'TG_OPS_TOKEN', 'TG_OWNER_ID'];
const missing = need.filter(k => !process.env[k]);
if (missing.length) { console.error('Missing settings:', missing.join(', ')); process.exit(1); }
const tokens = need.slice(0, 3).map(k => process.env[k]);
if (new Set(tokens).size !== tokens.length) { console.error('Each bot needs its own token.'); process.exit(1); }

const ownerId = process.env.TG_OWNER_ID;
const nexus = createNexus(process.env.NEXUS_URL || undefined);
const [signalsBot, tradeBot, opsBot] = tokens.map(t => createBot(t));
const journal = createJournal(path.join(__dirname, 'data', 'signals.jsonl'));
const signals = createSignalsAgent({ nexus, bot: signalsBot, journal, chatId: ownerId });
const trade = createTradeAgent({ nexus, bot: tradeBot, ownerId });
const ops = createOpsAgent({ nexus, bot: opsBot, ownerId });

function every(ms, name, fn) {
  const loop = async () => { await ops.watch(name, fn).catch(e => console.error(e.message)); setTimeout(loop, ms); };
  loop();
}
every(5_000, 'signals agent', signals.tick);
every(3_000, 'trade agent', trade.tick);
every(3600_000, 'digest', signals.flushDigest);
tradeBot.poll(trade.onUpdate);
opsBot.poll(ops.onUpdate);
console.log('NEXUS agents running');
