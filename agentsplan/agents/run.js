'use strict';
const fs = require('fs');
const path = require('path');
const { loadConfig } = require('./lib/config');
const { createNexus } = require('./lib/nexus');
const { createBot } = require('./lib/telegram');
const { createRuntime } = require('./lib/runtime');

const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
const env = process.env;
const cfg = loadConfig(env);
if (!cfg.ok) {
  console.error('Missing/invalid agent settings:');
  for (const e of cfg.errors) console.error('  -', e);
  process.exit(1);
}

const nexus = createNexus(env.NEXUS_URL || undefined);
const bots = {
  agent1: createBot(cfg.tokens.agent1),
  agent2: createBot(cfg.tokens.agent2),
  agent3: createBot(cfg.tokens.agent3),
  agent4: createBot(cfg.tokens.agent4),
};

(async () => {
  const usernames = {};
  for (const name of Object.keys(bots)) {
    try {
      const me = await bots[name].call('getMe', {}, 2);
      usernames[name] = me && me.username ? String(me.username) : '';
    } catch (e) {
      console.error(`[${name}] getMe failed:`, e.message);
      usernames[name] = '';
    }
  }
  const runtime = createRuntime({
    cfg, nexus, bots, usernames, env,
    dataDir: env.AGENT_DATA_DIR || path.join(__dirname, 'data'),
    log: console,
  });
  runtime.start({ intervals: true, polling: true });
  const topics = cfg.topics || {};
  console.log('NEXUS four-agent system running:');
  console.log(`  Signals -> agent1 topic=${topics.agent1 || 'general'} (@${usernames.agent1 || '?'})`);
  console.log(`  Trades  -> agent2 topic=${topics.agent2 || 'general'} (@${usernames.agent2 || '?'})`);
  console.log(`  Reviews -> agent3 topic=${topics.agent3 || 'general'} (@${usernames.agent3 || '?'})`);
  console.log(`  Arb     -> agent4 topic=${topics.agent4 || 'general'} (@${usernames.agent4 || '?'})`);
  console.log(`  Control -> topic=${topics.control || 'general'} · owner-only commands/callbacks · AI models: ${runtime.models.length}`);
  const shutdown = () => { runtime.stop(); setTimeout(() => process.exit(0), 200); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
})().catch((e) => {
  console.error('agent startup failed:', e.message);
  process.exit(1);
});
