/**
 * server.js — Local dev server + RSS scraper API + CORS proxy
 * Run: node server.js → http://localhost:3000
 */
const http  = require('http');
const https = require('https');
const fs    = require('fs');
const path  = require('path');
const zlib  = require('zlib');
const { describeError } = require('./src/httpJson');
const { createLabApi } = require('./lab/api');
const { createResearch } = require('./src/research');
const { createEngineClient, DEFAULT_BASE_URL } = require('./src/engineClient');
const { createEngineRoutes } = require('./src/engineRoutes');
const { createSignalHub } = require('./src/signalHub');
const { createHubRoutes } = require('./src/hubRoutes');
const { createBinancePublic } = require('./src/binancePublic');
const { createScanner } = require('./src/scanner');
const { createScannerRoutes } = require('./src/scannerRoutes');
const { executionBaseUrl } = require('./src/engineEnv');
const { hotCoins } = require('./src/market/hype');
const { createAlerts } = require('./src/alerts');
const { createCollector } = require('./src/market/collector');
const { createMarketStore } = require('./src/market/store');
const { createRateLimiter } = require('./src/market/rateLimiter');
const { stageForResult } = require('./src/autoPipeline');
const { createAutoSettings } = require('./src/autoSettings');
const { createDecisionLog } = require('./src/decisionLog');
const { createMarketRoutes } = require('./src/market/routes');
const { createPerpSignalSource } = require('./src/perpSignals');
const { createPlanStore } = require('./src/planStore');
const { createPlanRoutes } = require('./src/planRoutes');
const { createTelegramApprovals } = require('./src/telegramApprovals');
const { createAutoTrader } = require('./src/autoTrader');
const { buildClashInput, recordAutoDecision, gradeForSignal } = require('./src/autoTradeBridge');
const { createUniverseSync } = require('./src/marketUniverse');
const { createLiquidationTracker } = require('./src/liquidationTracker');
const { createMarketContext } = require('./src/marketContext');
const { loadPlannerRiskSettings } = require('./src/engineRisk');
const { createSessionStore } = require('./src/sessionStore');
const { createSessionRoutes } = require('./src/sessionRoutes');
const { createReminderStore } = require('./src/reminderStore');
const { createReminderRoutes } = require('./src/reminderRoutes');
const { createAgentRecordStore } = require('./src/agentRecordStore');
const { createAgentRoutes } = require('./src/agentRoutes');
const research = createResearch({ dataDir: path.join(__dirname, 'data') });
// Four-agent Telegram ownership: Agent 1 posts signals, Agent 2 posts cards and
// polls owner callbacks. When enabled, the built-in senders stay quiet so the
// group never receives duplicate cards/alerts. Start the agents process (or
// run it alongside) with the per-bot TG_* tokens.
const FOUR_AGENTS = process.env.NEXUS_FOUR_AGENTS === '1' || process.env.NEXUS_AGENT_TELEGRAM === '1';
const agentStore = createAgentRecordStore({
  dataDir: path.join(__dirname, 'data', 'agents'),
  log: (level, msg, meta) => console.log(`[agents] ${msg}`, meta ? JSON.stringify(meta) : ''),
});
const agentRoutes = createAgentRoutes({ store: agentStore });
// The Rust engine owns order execution (engine/, 127.0.0.1:8787). Node only
// proxies status/signals/approvals/kill/modes to it; the shared secret stays
// server-side. If NEXUS_ENGINE_URL is misconfigured we keep the rest of
// Nexus running and let the engine panel report the problem.
let engineClient;
try { engineClient = createEngineClient(); } catch (e) {
  console.error('[engine] bad configuration:', e.message);
  engineClient = createEngineClient({ baseUrl: DEFAULT_BASE_URL });
}
const engineRoutes = createEngineRoutes({ client: engineClient });
const telegramNotify = async (text, opts) => {
  const token = research.vault.get('telegram.botToken', 'TELEGRAM_BOT_TOKEN');
  const chat = research.vault.get('telegram.chatId', 'TELEGRAM_CHAT_ID');
  if (!token || !chat) return false;
  await research.sendTelegram(text, opts);
  return true;
};
const getCandlesForSession = async (symbol, tf) => {
  const out = await scanner.candlesForSearch({ symbol, tf, limit: 300 });
  if (!out || !out.ok) throw new Error((out && out.error) || 'could not load candles');
  return out.candles;
};
const getPriceForSession = async (symbol) => (await binancePublic.price(symbol)).price;

// Phase 1: unified server-side signal hub. Phase 5 sessions subscribe below. All sources publish here and the
// hub fans out to in-app, browser push and Telegram with per-source toggles.
let sessions = null;
let autoTrader = null;
const hub = createSignalHub({
  dataDir: path.join(__dirname, 'data', 'hub'),
  log: (level, msg, meta) => console.log(`[hub] ${msg}`, meta ? JSON.stringify(meta) : ''),
  onPublish: (record) => {
    if (autoTrader) autoTrader.onRecord(record);
    if (sessions) return sessions.onRecord(record).catch(() => {});
  },
  notify: async (record, text) => {
    if (FOUR_AGENTS) return false; // Agent 1/2 own the group posts
    const token = research.vault.get('telegram.botToken', 'TELEGRAM_BOT_TOKEN');
    const chat = research.vault.get('telegram.chatId', 'TELEGRAM_CHAT_ID');
    if (!token || !chat) return false;
    await research.sendTelegram(text);
    return true;
  },
});
const hubRoutes = createHubRoutes({ hub, rejectsFile: path.join(__dirname, 'signal-bot', 'rejects.jsonl') });
const binancePublic = createBinancePublic();
const autoTradeMode = process.env.AUTOTRADE || 'off';
const engineConfigPath = process.env.NEXUS_ENGINE_CONFIG || path.join(__dirname, 'data', 'engine', 'config.json');
const plannerRiskSettings = loadPlannerRiskSettings(engineConfigPath);
const liquidationTracker = createLiquidationTracker({
  log: (level, msg) => console.log(`[liquidations] ${msg}`),
});
const scanner = createScanner({
  dataDir: path.join(__dirname, 'data', 'scanner'),
  hub,
  binance: binancePublic,
  log: (level, msg, meta) => console.log(`[scanner] ${msg}`, meta ? JSON.stringify(meta) : ''),
});
const scannerRoutes = createScannerRoutes({ scanner });
const perpSignalSource = createPerpSignalSource({
  hub,
  binance: binancePublic,
  symbols: () => scanner.getConfig().coins.filter(c => !c.paused).map(c => c.symbol),
  log: (level, msg, meta) => console.log(`[trade-signals] ${msg}`, meta ? JSON.stringify(meta) : ''),
});
// Phase 6: server-side events + reminders (fires with the browser closed).
const reminders = createReminderStore({
  dataDir: path.join(__dirname, 'data', 'reminders'),
  // When the separate reminders bot sends Telegram reminders itself, do not
  // also send from the main bot; the bot polls undelivered notifications.
  notify: process.env.NEXUS_EXTERNAL_REMINDER_BOT === '1' ? null : (text) => telegramNotify(text),
  log: (level, msg, meta) => console.log(`[reminders] ${msg}`, meta ? JSON.stringify(meta) : ''),
});
async function syncReminderEvents() {
  const out = { calendar: 0, crypto: 0, errors: [] };
  try {
    const cal = await research.getCalendar('background');
    if (cal && Array.isArray(cal.events)) {
      const r = reminders.ingestCalendar(cal.events);
      out.calendar = (r.added || 0) + (r.updated || 0);
    }
  } catch (e) { out.errors.push(`calendar: ${e && e.message ? e.message : e}`); }
  try {
    const ce = await research.getCryptoEvents('background');
    if (ce && Array.isArray(ce.events)) {
      const r = reminders.ingestCryptoEvents(ce.events);
      out.crypto = (r.added || 0) + (r.updated || 0);
    }
  } catch (e) { if (!e.noKey) out.errors.push(`crypto: ${e && e.message ? e.message : e}`); }
  try { reminders.recordSync(out); } catch (_) {}
  return out;
}

const lab = createLabApi({ forexHistory: (q) => research.getForexHistory(q), engineClient, hub });

// Phase 5/6 auto-mode gate: a passing backtest with fees on unseen data, then paper trading.
function normStrategyName(v) {
  return String(v || '').trim().toLowerCase().replace(/\\/g, '/').replace(/^.*\//, '').replace(/\.(py|json)$/i, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}
async function autoEligibility(input) {
  const cfg = input && typeof input === 'object' ? input : { strategy: input };
  const raw = String(cfg.strategy || '').trim();
  if (!raw) return { ok: false, reason: 'strategy is required' };
  const clean = raw.replace(/^(strategy:|lab:)/i, '');
  const key = normStrategyName(clean);
  let entry = null;
  try {
    const list = lab.library.list();
    entry = list.find(e => String(e.id).toLowerCase() === clean.toLowerCase()
      || normStrategyName(e.id) === key || normStrategyName(e.name) === key) || null;
  } catch (_) {}
  if (!entry) {
    return { ok: false, reason: `"${raw}" has no Strategy Lab backtest — pattern/scanner/manual sources need a Lab strategy that passed a backtest with fees on unseen data, then paper trading, before auto mode` };
  }
  let backtest = null, backtestFail = 'no completed backtest with fees on unseen data — run one in Strategy Lab first';
  try {
    const runs = lab.runner.listRuns().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    for (const r of runs) {
      if (r.status !== 'done' && r.status !== 'failed') continue;
      const full = lab.runner.getRun(r.id);
      if (!full || !Array.isArray(full.results)) continue;
      const res = full.results.find(x => x.strategyId === entry.id && !x.error);
      if (!res) continue;
      const reqRun = (full.request && full.request.run) || {};
      const feePct = reqRun.feePct != null ? Number(reqRun.feePct) : 0.05;
      if (!(feePct > 0)) { backtestFail = 'backtest was run with zero fees — rerun with fees'; continue; }
      const val = res.validation || {};
      if (val.lookahead && val.lookahead.ok === false) { backtestFail = 'backtest failed the no-lookahead check'; continue; }
      const checks = Array.isArray(val.checks) ? val.checks : [];
      const oosCheck = checks.find(c => /out-of-sample/i.test(c.name || ''));
      const feeCheck = checks.find(c => /double costs/i.test(c.name || ''));
      const oos = val.oos;
      const feeStress = val.feeStress;
      const oosOk = oos && oos.test && Number(oos.test.trades) >= 10 && Number(oos.test.totalReturnPct) > 0 && (!oosCheck || oosCheck.pass === true);
      const feeOk = feeStress && Number(feeStress.totalReturnPct) > 0 && (!feeCheck || feeCheck.pass === true);
      if (!oosOk || !feeOk) {
        backtestFail = 'newest backtest did not pass with fees on unseen data (need positive out-of-sample period and positive result with doubled costs)';
        continue;
      }
      backtest = {
        runId: r.id, createdAt: r.createdAt, feePct, grade: val.grade || null,
        oosReturnPct: oos.test.totalReturnPct, oosTrades: oos.test.trades,
        feeStressReturnPct: feeStress.totalReturnPct,
      };
      break;
    }
  } catch (e) { backtestFail = `backtest check failed: ${e && e.message ? e.message : e}`; }
  if (!backtest) return { ok: false, reason: backtestFail };
  let paper = null;
  try {
    const accounts = lab.paper.list().filter(a => a.strategyId === entry.id);
    for (const a of accounts) {
      const full = lab.paper.get(a.id);
      if (!full || !full.snapshot) continue;
      const summary = full.snapshot.summary || {};
      if (Number(summary.trades) >= 1) {
        paper = { accountId: a.id, name: a.name, trades: Number(summary.trades), returnPct: full.snapshot.returnPct, lastBar: full.lastBar || null };
        break;
      }
    }
  } catch (e) { /* handled below */ }
  if (!paper) return { ok: false, reason: 'backtest passed, but paper trading evidence is missing — run a paper account for this strategy until it has at least one trade' };
  return { ok: true, strategyId: entry.id, strategyName: entry.name, backtest, paper };
}

// Phase 3: entry plans + owner-only Telegram approval buttons. Plans never
// place orders; only an explicit approve() sends the plan id to the engine.
const decisions = createDecisionLog(path.join(__dirname, 'data', 'decisions.jsonl'));
const autoSettings = createAutoSettings(path.join(__dirname, 'data', 'auto.json'), autoTradeMode);
// Coins to record: NEXUS_COLLECT=BTCUSDT,ETHUSDT (default), or "off".
const collectList = (process.env.NEXUS_COLLECT || 'BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,XRPUSDT').toUpperCase().split(',').map(s => s.trim()).filter(s => /^[A-Z0-9]+USDT$/.test(s));
const marketStore = createMarketStore(path.join(__dirname, 'data', 'market-store.db'));
const marketLimiter = createRateLimiter({ max: 1000, windowMs: 300_000, minIntervalMs: 120 });
const collector = createCollector({
  file: path.join(__dirname, 'data', 'market.db'),
  symbols: async () => collectList,
  store: marketStore,
  limiter: marketLimiter,
  klineSymbols: async () => collectList,
});
collector.start();
const engineConfigModes = () => {
  try {
    const raw = JSON.parse(fs.readFileSync(engineConfigPath, 'utf8'));
    return raw && raw.modes && typeof raw.modes === 'object' ? raw.modes : {};
  } catch (_) { return {}; }
};
const marketRoutes = createMarketRoutes({
  binance: binancePublic, decisions, autoSettings, collector, store: marketStore,
  maxUsd: Number(plannerRiskSettings.maxPositionUsd) || 50,
  limits: plannerRiskSettings,
  getEngineStatus: () => engineClient.status(),
  getEngineDefaultModes: engineConfigModes,
  onLevel: (saved) => {
    try {
      const lvl = saved && saved.level;
      const anyPerSource = saved && saved.perSource && Object.values(saved.perSource).some(v => v && v !== 'off');
      if (lvl !== 'off' || anyPerSource) startAutoServices();
    } catch (_) {}
  },
});
const marketMaintTimer = setInterval(async () => {
  try {
    await collector.collectHypeReturns(async (symbol) => {
      const out = await binancePublic.price(symbol);
      return out && out.price;
    });
  } catch (_) { /* maintenance must never crash the server */ }
  try { marketStore.prune(); } catch (_) {}
}, 15 * 60 * 1000);
if (marketMaintTimer.unref) marketMaintTimer.unref();
const execBinance = createBinancePublic({ baseUrl: executionBaseUrl(engineConfigPath) });
const plans = createPlanStore({
  decisions,
  dataDir: path.join(__dirname, 'data', 'plans'),
  engine: engineClient,
  filtersProvider: async (symbol) => {
    const r = await execBinance.validateSymbol(symbol);
    return r.ok ? r.info : null;
  },
  priceProvider: async (symbol) => (await execBinance.price(symbol)).price,
  defaultSettings: plannerRiskSettings,
  notify: FOUR_AGENTS ? null : async (text, opts) => research.sendTelegram(text, { reply_markup: opts && opts.reply_markup }),
  editTelegram: FOUR_AGENTS ? null : async (messageId, text, opts) => research.editTelegram(messageId, text, { reply_markup: opts && opts.reply_markup }),
  log: (level, msg, meta) => console.log(`[plans] ${msg}`, meta ? JSON.stringify(meta) : ''),
});
const planRoutes = createPlanRoutes({
  plans,
  tradeGuard: (at) => reminders.tradeGuard(at),
  getCandles: async (symbol, tf) => {
    const out = await scanner.candlesForSearch({ symbol, tf, limit: 300 });
    if (!out || !out.ok) throw new Error((out && out.error) || 'could not load candles');
    return out.candles;
  },
  log: (level, msg, meta) => console.log(`[plans] ${msg}`, meta ? JSON.stringify(meta) : ''),
});
const telegramApprovals = createTelegramApprovals({
  plans,
  dataDir: path.join(__dirname, 'data', 'plans'),
  api: (method, payload, opts) => research.telegramApi(method, payload, opts),
  getOwnerIds: () => [
    research.vault.get('telegram.ownerId', 'TELEGRAM_OWNER_ID'),
    research.vault.get('telegram.chatId', 'TELEGRAM_CHAT_ID'),
  ],
  log: (level, msg, meta) => console.log(`[approvals] ${msg}`, meta ? JSON.stringify(meta) : ''),
});
// Scanner/pattern signals -> plan cards or auto approval. AUTOTRADE = off | cards | auto.
// The engine's own mode still decides whether an approval can send an order.
const marketContext = createMarketContext({
  binance: binancePublic,
  liquidations: liquidationTracker,
});
function getAutoTraderClashInput() {
  return buildClashInput({
    store: agentStore,
    hub,
    plans,
    engine: engineClient,
    now: Date.now,
  });
}
function onAutoTradeDecision(record, result) {
  if (!FOUR_AGENTS) return;
  try {
    const out = recordAutoDecision(agentStore, record, result);
    if (out && out.ok === false && out.code !== 'ignored') {
      console.log('[autotrade] agent decision record failed', record && record.id, out.code || out.error);
    }
  } catch (e) {
    console.log('[autotrade] agent decision callback failed', e && e.message);
  }
}
autoTrader = createAutoTrader({
  plans,
  binance: binancePublic,
  marketContext,
  tradeGuard: (at) => reminders.tradeGuard(at),
  getSettings: () => autoSettings.get(),
  onDecision: (record, result) => {
    // Funnel rows are written once by onStage below; this callback only feeds
    // the shared four-agent record store.
    onAutoTradeDecision(record, result);
  },
  onStage: (record, row) => {
    if (record && row) {
      decisions.record({
        signal_id: record.id, symbol: record.symbol, source: record.source,
        stage: row.stage, result: row.result, code: row.code || null, message: row.message || null,
      });
    }
  },
  getClashInput: getAutoTraderClashInput,
  gradeFor: (record) => gradeForSignal(agentStore, record),
  log: (...a) => console.log('[autotrade]', ...a),
});
const syncUniverse = createUniverseSync({
  scanner,
  binance: binancePublic,
  extra: async () => (await hotCoins(binancePublic, { maxUsd: Number(plannerRiskSettings.maxPositionUsd) || 50 })).filter(c => c.state !== 'Overheated').map(c => c.symbol),
  log: (...a) => console.log('[universe]', ...a),
});
// Phase 5: timed sessions (server-side timer/limits; browser closed).
sessions = createSessionStore({
  dataDir: path.join(__dirname, 'data', 'sessions'),
  plans,
  engine: engineClient,
  getCandles: (symbol, tf) => getCandlesForSession(symbol, tf),
  priceProvider: (symbol) => getPriceForSession(symbol),
  autoEligibility,
  tradeGuard: (at) => reminders.tradeGuard(at),
  notify: (text) => telegramNotify(text),
  log: (level, msg, meta) => console.log(`[sessions] ${msg}`, meta ? JSON.stringify(meta) : ''),
});
const sessionRoutes = createSessionRoutes({
  sessions,
  log: (level, msg, meta) => console.log(`[sessions] ${msg}`, meta ? JSON.stringify(meta) : ''),
});
const reminderRoutes = createReminderRoutes({
  reminders,
  syncEvents: syncReminderEvents,
  log: (level, msg, meta) => console.log(`[reminders] ${msg}`, meta ? JSON.stringify(meta) : ''),
});
let reminderSyncTimer = null;
let universeTimer = null;
// Starts coin sync and the liquidation tracker once, at boot or when auto is switched on.
function startAutoServices() {
  if (universeTimer || process.env.NEXUS_DISABLE_BACKGROUND === '1') return;
  liquidationTracker.start();
  const runUniverse = () => syncUniverse().catch((e) => console.log('[universe] failed', e.message));
  runUniverse();
  universeTimer = setInterval(runUniverse, 15 * 60_000);
  if (universeTimer.unref) universeTimer.unref();
}
if (process.env.NEXUS_DISABLE_BACKGROUND !== '1') {
  scanner.start();
  if (autoSettings.get().level !== 'off') startAutoServices();
  perpSignalSource.start(60_000);
  if (engineClient.isConfigured()) createAlerts({ status: () => engineClient.status(), notify: telegramNotify, log: (...a) => console.log('[alerts]', ...a) }).start();
  if (!FOUR_AGENTS) telegramApprovals.start();
  sessions.startScheduler(5000);
  reminders.startScheduler(15_000);
  syncReminderEvents().catch(() => {});
  reminderSyncTimer = setInterval(() => { syncReminderEvents().catch(() => {}); }, 15 * 60_000);
  if (reminderSyncTimer.unref) reminderSyncTimer.unref();
  lab.startScheduler();
}

const PORT = process.env.PORT && isNaN(Number(process.env.PORT)) ? process.env.PORT : (Number(process.env.PORT) || 3000);   // env PORT lets hosts (Passenger, PM2, Docker) choose
const ROOT = __dirname;

// ── SIGNAL ENGINE (formerly the separate signalbot Go service) ────────────
// Now runs in-process as part of this same server, if config.json turns it
// on. See src/signalEngine/ — the parsing/scoring logic there is a direct
// port of signalbot's Go code, plus a `breakdown` field for the "why did
// this score what it scored" UI. If signalEngine.enabled is false/missing,
// startSignalEngine() is a no-op and everything else in Nexus runs exactly
// as it did before this merge.
const { SignalEngine } = require('./src/signalEngine');
const signalEngine = new SignalEngine();
const auth = require('./src/auth');
const billing = require('./src/billing');
const polymarketAlpha = require('./src/polymarketAlpha');
// Everything is unlocked by default: no Pro tier, no delays, no caps, no upgrade prompts.
// Set NEXUS_PAID_TIERS=1 to bring the old free/pro gating back.
const PAID_TIERS = process.env.NEXUS_PAID_TIERS === '1';
const userIsPro = (user) => !PAID_TIERS || (!!user && user.tier === 'pro');
const perpsAlpha = require('./src/perpsAlpha');
const CONFIG_PATH = path.join(ROOT, 'config.json');
if (fs.existsSync(CONFIG_PATH)) {
  signalEngine.start(CONFIG_PATH).catch((e) => console.error('[signalEngine] fatal:', e.message));
} else {
  console.log('[signalEngine] no config.json found — signal engine off, rest of Nexus runs normally. See config.example.json.');
}

const MIME = {
  '.html':'text/html','.css':'text/css','.js':'application/javascript',
  '.json':'application/json','.png':'image/png','.svg':'image/svg+xml',
  '.ico':'image/x-icon','.webp':'image/webp','.webmanifest':'application/manifest+json',
};

// RSS news cache (avoid refetching constantly)
const _newsCache = {};
const CACHE_TTL  = 4 * 60 * 1000; // 4 minutes

function fetchUrl(targetUrl, cb) {
  let done = false; // guard: the underlying socket can fire 'end' on the stream
                     // AND a later 'error'/close on the request for the same
                     // transfer — without this guard, cb() fires twice and the
                     // second res.writeHead() throws ERR_HTTP_HEADERS_SENT,
                     // which is an uncaught exception that kills the process.
  const safeCb = (err, status, body) => {
    if (done) return;
    done = true;
    cb(err, status, body);
  };
  const opts = {
    headers: {
      'User-Agent':      'Mozilla/5.0 (compatible; NexusPortfolio/3.0)',
      'Accept':          'application/rss+xml, application/xml, text/xml, application/json, */*',
      'Accept-Encoding': 'gzip, deflate',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    timeout: 20000, // was 10000 — some upstream APIs (Binance full-universe endpoints especially) can legitimately take longer
    family: 4,      // avoid Node's Happy-Eyeballs dual-stack race throwing a blank-message AggregateError — see src/httpJson.js header
  };
  const req = https.get(targetUrl, opts, res => {
    const chunks = [];
    const encoding = res.headers['content-encoding'];
    let stream = res;
    if (encoding === 'gzip')    stream = res.pipe(zlib.createGunzip());
    if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
    stream.on('data', c => chunks.push(c));
    stream.on('end',  () => safeCb(null, res.statusCode, Buffer.concat(chunks).toString('utf8')));
    stream.on('error',e => safeCb(new Error(describeError(e))));
  });
  req.on('error',   e => safeCb(new Error(describeError(e))));
  req.on('timeout', () => { req.destroy(); safeCb(new Error('timeout')); });
}

// Writes a response exactly once, even if something upstream (e.g. fetchUrl's
// safeCb guard failing for an unforeseen reason) tries to write twice — this
// is the second layer of defense on top of fetchUrl's own done-guard.
function safeWrite(res, status, headers, body) {
  if (res.headersSent) return;
  res.writeHead(status, headers);
  res.end(body);
}

// Parse RSS XML into JSON array
function parseRSS(xmlText, source) {
  const items = [];
  const itemRx = /<item[\s>]([\s\S]*?)<\/item>/gi;
  const tagRx  = tag => new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, 'i');
  let m;
  while ((m = itemRx.exec(xmlText)) !== null) {
    const block   = m[1];
    const title   = (tagRx('title').exec(block)?.[1]||'').trim().replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&#[0-9]+;/g,'').trim();
    const link    = (tagRx('link').exec(block)?.[1]||'').trim();
    const pubDate = (tagRx('pubDate').exec(block)?.[1]||'').trim();
    const encImg  = /<enclosure[^>]+type="image[^"]*"[^>]+url="([^"]+)"/i.exec(block)?.[1] || null;
    const mediaImg= /<media:content[^>]+url="([^"]+)"/i.exec(block)?.[1] || null;
    if (title.length > 15) items.push({ title, link, pubDate, image: encImg||mediaImg, source });
  }
  return items;
}

// /api/news?url=<rssUrl> endpoint
function handleNewsAPI(req, res) {
  const parsed = new URL(req.url, `http://${req.headers.host}`);
  const feedUrl = parsed.searchParams.get('url');
  if (!feedUrl) {
    return safeWrite(res, 400, {'Content-Type':'application/json'}, JSON.stringify({ error:'Missing ?url=' }));
  }

  const cacheKey = feedUrl;
  const cached   = _newsCache[cacheKey];
  if (cached && Date.now() - cached.ts < CACHE_TTL) {
    return safeWrite(res, 200, { 'Content-Type':'application/json', 'Access-Control-Allow-Origin':'*', 'Cache-Control':'public,max-age=180' }, JSON.stringify(cached.items));
  }

  let sourceName;
  try { sourceName = new URL(feedUrl).hostname.replace(/^(www\.|feeds\.)/, ''); }
  catch (e) { return safeWrite(res, 400, {'Content-Type':'application/json'}, JSON.stringify({ error:'Invalid url=' })); }

  fetchUrl(feedUrl, (err, status, body) => {
    if (err || status !== 200) {
      return safeWrite(res, 502, {'Content-Type':'application/json','Access-Control-Allow-Origin':'*'}, JSON.stringify({ error: err?.message || 'HTTP '+status }));
    }
    const items = parseRSS(body, sourceName);
    _newsCache[cacheKey] = { items, ts: Date.now() };
    safeWrite(res, 200, { 'Content-Type':'application/json', 'Access-Control-Allow-Origin':'*', 'Cache-Control':'public,max-age=180' }, JSON.stringify(items));
  });
}

// /proxy?url=<targetUrl> — generic CORS proxy (for market data APIs)
function handleProxy(req, res) {
  let target;
  try { target = new URL(req.url, `http://${req.headers.host}`).searchParams.get('url'); }
  catch (e) { return safeWrite(res, 400, {}, 'Bad request'); }
  if (!target) return safeWrite(res, 400, {}, 'Missing ?url=');

  fetchUrl(target, (err, status, body) => {
    if (err) return safeWrite(res, 502, {}, 'Error: '+err.message);
    safeWrite(res, status, {
      'Content-Type':              'application/json',
      'Access-Control-Allow-Origin':'*',
      'Cache-Control':             'public,max-age=60',
    }, body);
  });
}

// /api/signals?limit=100 — recent parsed Telegram signals from the
// in-process signal engine. Same wire shape as standalone signalbot's
// /signals endpoint (see src/signalEngine, formerly internal/api/api.go),
// plus a `breakdown` array explaining the confidence score, and `channel`
// kept as the field name for drop-in front-end compatibility.
//
// PAYWALL: this is the flagship "pro" feature (curated + scored trade
// setups). Free-tier / logged-out users get a capped, delayed teaser so
// the tab isn't empty — full feed requires an active subscription.
const FREE_TIER_SIGNAL_LIMIT = 3;
const FREE_TIER_DELAY_MS = 30 * 60 * 1000; // 30 min delay on teaser signals

function handleSignalsAPI(req, res, user) {
  const parsed = new URL(req.url, `http://${req.headers.host}`);
  let limit = parseInt(parsed.searchParams.get('limit'), 10);
  if (!Number.isFinite(limit) || limit <= 0) limit = 100;

  const isPro = userIsPro(user);

  let recs;
  try {
    recs = signalEngine.getRecentSignals(limit);
  } catch (e) {
    return safeWrite(res, 500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }, JSON.stringify({ error: 'internal error' }));
  }

  if (!isPro) {
    const cutoff = Date.now() - FREE_TIER_DELAY_MS;
    recs = recs.filter(r => r.createdAt <= cutoff).slice(0, FREE_TIER_SIGNAL_LIMIT);
  }

  const out = recs.map(r => ({
    channel: r.channelName,
    coin: r.coin,
    pair: r.pair,
    direction: r.direction,
    entryMin: r.entryMin,
    entryMax: r.entryMax,
    takeProfits: r.takeProfits,
    stopLoss: r.stopLoss,
    leverage: r.leverage,
    timeframe: r.timeframe,
    confidence: r.confidence,
    breakdown: r.breakdown,
    rawText: r.rawText,
    createdAt: new Date(r.createdAt).toISOString(),
  }));
  safeWrite(res, 200, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  }, JSON.stringify({
    tier: isPro ? 'pro' : 'free',
    delayedMinutes: isPro ? 0 : FREE_TIER_DELAY_MS / 60000,
    limit: isPro ? null : FREE_TIER_SIGNAL_LIMIT,
    signals: out,
  }));
}

// ── PERPS ALPHA + POLYMARKET ALPHA — same free-teaser/pro-full pattern as
// the Telegram signal feed, but for exchange/market data computed here on
// the server so gating actually works (client-side JS can't be paywalled —
// anyone can read the network tab). Both refresh on a timer and keep a
// short rolling history so the free tier can be served a genuinely-stale
// snapshot rather than just a truncated fresh one.
function makeAlphaFeed(name, fetchFn, { refreshMs, freeDelayMs, freeLimit }) {
  const history = []; // [{ ts, data }], oldest first, pruned to keep ~2x the delay window
  let lastError = null;

  async function refresh() {
    try {
      const data = await fetchFn();
      history.push({ ts: Date.now(), data });
      const cutoff = Date.now() - (freeDelayMs * 2 + refreshMs);
      while (history.length > 1 && history[0].ts < cutoff) history.shift();
      lastError = null;
    } catch (e) {
      lastError = e.message;
      console.error(`[${name}] refresh failed:`, e.message);
    }
  }

  refresh(); // fire on boot; don't block server startup on it
  setInterval(refresh, refreshMs);

  function getFor(user) {
    const isPro = userIsPro(user);
    if (isPro) {
      const latest = history[history.length - 1];
      return { tier: 'pro', delayedMinutes: 0, limit: null, updatedAt: latest ? latest.ts : null, error: latest ? null : lastError, data: latest ? latest.data : [] };
    }
    const cutoff = Date.now() - freeDelayMs;
    const snapshot = history.filter(h => h.ts <= cutoff).slice(-1)[0];
    const data = snapshot ? snapshot.data.slice(0, freeLimit) : [];
    return { tier: 'free', delayedMinutes: freeDelayMs / 60000, limit: freeLimit, updatedAt: snapshot ? snapshot.ts : null, error: snapshot ? null : (lastError || 'warming up'), data };
  }

  return { getFor };
}

const perpsAlphaFeed = makeAlphaFeed('perpsAlpha', () => perpsAlpha.fetchTopMovers(100), {
  refreshMs: 5 * 60 * 1000,      // recompute every 5 min
  freeDelayMs: 60 * 60 * 1000,   // free tier sees a snapshot >= 1hr old
  freeLimit: 5,
});

const polymarketAlphaFeed = makeAlphaFeed('polymarketAlpha', () => polymarketAlpha.fetchTopMovers(100), {
  refreshMs: 10 * 60 * 1000,     // recompute every 10 min (Gamma API is heavier)
  freeDelayMs: 60 * 60 * 1000,
  freeLimit: 5,
});

function handlePerpsAlphaAPI(req, res, user) {
  const out = perpsAlphaFeed.getFor(user);
  safeWrite(res, 200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }, JSON.stringify(out));
}

function handlePolymarketAlphaAPI(req, res, user) {
  const out = polymarketAlphaFeed.getFor(user);
  safeWrite(res, 200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }, JSON.stringify(out));
}

// ── AUTH + BILLING ROUTES ───────────────────────────────────────────────
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', c => {
      raw += c;
      if (raw.length > 1e6) req.destroy(); // 1MB guard
    });
    req.on('end', () => {
      if (!raw) return resolve({ json: {}, raw: '' });
      try { resolve({ json: JSON.parse(raw), raw }); }
      catch (e) { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

async function handleSignup(req, res) {
  try {
    const { json } = await readJsonBody(req);
    const user = auth.createUser(json.email, json.password);
    const token = auth.createSession(user.email);
    auth.setSessionCookie(res, token);
    safeWrite(res, 200, { 'Content-Type': 'application/json' }, JSON.stringify({ user: auth.publicUser(user) }));
  } catch (e) {
    safeWrite(res, 400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: e.message }));
  }
}

async function handleLogin(req, res) {
  try {
    const { json } = await readJsonBody(req);
    const user = auth.authenticate(json.email, json.password);
    const token = auth.createSession(user.email);
    auth.setSessionCookie(res, token);
    safeWrite(res, 200, { 'Content-Type': 'application/json' }, JSON.stringify({ user: auth.publicUser(user) }));
  } catch (e) {
    safeWrite(res, 401, { 'Content-Type': 'application/json' }, JSON.stringify({ error: e.message }));
  }
}

function handleLogout(req, res) {
  const cookies = auth.parseCookies(req);
  const token = cookies[auth.SESSION_COOKIE];
  if (token) auth.destroySession(token);
  auth.clearSessionCookie(res);
  safeWrite(res, 200, { 'Content-Type': 'application/json' }, JSON.stringify({ ok: true }));
}

function handleMe(req, res, user) {
  safeWrite(res, 200, { 'Content-Type': 'application/json' }, JSON.stringify({ user: auth.publicUser(user) }));
}

async function handleCheckout(req, res, user) {
  if (!user) return safeWrite(res, 401, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'Log in first' }));
  try {
    const url = await billing.createCheckoutSession(user.email, user.stripeCustomerId);
    safeWrite(res, 200, { 'Content-Type': 'application/json' }, JSON.stringify({ url }));
  } catch (e) {
    safeWrite(res, 400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: e.message }));
  }
}

async function handlePortal(req, res, user) {
  if (!user || !user.stripeCustomerId) return safeWrite(res, 400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: 'No active subscription' }));
  try {
    const url = await billing.createPortalSession(user.stripeCustomerId);
    safeWrite(res, 200, { 'Content-Type': 'application/json' }, JSON.stringify({ url }));
  } catch (e) {
    safeWrite(res, 400, { 'Content-Type': 'application/json' }, JSON.stringify({ error: e.message }));
  }
}

// Stripe webhook: upgrades/downgrades a user's tier based on subscription
// lifecycle events. Must read the RAW body (not parsed JSON) for signature
// verification, so this bypasses readJsonBody.
function handleWebhook(req, res) {
  let raw = '';
  req.on('data', c => raw += c);
  req.on('end', () => {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    // FAIL CLOSED: if the webhook secret isn't configured, refuse to
    // process anything rather than silently trusting an unverified POST
    // body. The old `if (secret && !verify(...))` pattern skipped
    // verification entirely when `secret` was falsy — meaning an
    // unconfigured webhook secret (an easy setup mistake) let ANYONE POST
    // a fake "checkout.session.completed" event and grant themselves Pro
    // for free, no payment required. This endpoint has no other auth by
    // design (Stripe calls it without a session cookie), so signature
    // verification is the ONLY thing standing between "paid" and "free".
    if (!secret) {
      console.error('[billing] STRIPE_WEBHOOK_SECRET is not set — refusing to process webhook. Set it before going live; see MONETIZATION.md.');
      return safeWrite(res, 500, {}, 'Webhook not configured');
    }
    const sig = req.headers['stripe-signature'];
    if (!billing.verifyWebhookSignature(raw, sig, secret)) {
      return safeWrite(res, 400, {}, 'Invalid signature');
    }
    let event;
    try { event = JSON.parse(raw); } catch (e) { return safeWrite(res, 400, {}, 'Bad JSON'); }

    const obj = event.data && event.data.object;
    if (event.type === 'checkout.session.completed' && obj) {
      const email = obj.customer_details?.email || obj.metadata?.nexus_email;
      if (email) auth.setTier(email, 'pro', { stripeCustomerId: obj.customer, subscriptionStatus: 'active' });
    } else if (event.type === 'customer.subscription.deleted' && obj) {
      // Downgrade whichever local user owns this Stripe customer id.
      let all = [];
      try { all = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'users.json'), 'utf8')).users; } catch (e) { /* no users yet */ }
      const match = all.find(u => u.stripeCustomerId === obj.customer);
      if (match) auth.setTier(match.email, 'free', { subscriptionStatus: 'canceled' });
    }
    safeWrite(res, 200, { 'Content-Type': 'application/json' }, JSON.stringify({ received: true }));
  });
}

function handleSignalsHealthAPI(req, res) {
  safeWrite(res, 200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }, JSON.stringify(signalEngine.getHealth()));
}

// Static file server
// Only the browser app itself is public. Everything else in the project folder (config.json with your
// Telegram credentials, server.js, the lab/ and data/ folders, databases, session files, .env) is never served.
const PUBLIC_FILES = new Set(['index.html', 'sw.js', 'manifest.json', 'icon-192.png', 'icon-512.png', 'favicon.ico', 'hot.html']);
function publicPath(urlPath) {
  let rel;
  try { rel = decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath); } catch (_) { return null; }
  if (rel.includes('\0') || rel.includes('\\')) return null;
  const parts = rel.split('/').filter(Boolean);
  if (!parts.length || parts.some(x => x === '..' || x.startsWith('.'))) return null;
  const ok = parts.length === 1 ? PUBLIC_FILES.has(parts[0]) : parts[0] === 'src' && !/\.test\.js$/.test(parts[parts.length - 1]);
  if (!ok) return null;
  const fp = path.join(ROOT, ...parts);
  return fp.startsWith(ROOT + path.sep) ? fp : null;
}
function handleStatic(req, res) {
  const fp = publicPath(req.url.split('?')[0]);
  if (!fp) return safeWrite(res, 404, {}, '404: ' + req.url.split('?')[0]);
  const ext  = path.extname(fp);
  const mime = MIME[ext] || 'application/octet-stream';
  fs.readFile(fp, (err, data) => {
    if (err) return safeWrite(res, 404, {}, '404: ' + req.url);
    // No-cache on the app's own source files — this project's .js/.css/.html
    // change constantly during development, and browsers will otherwise
    // happily serve a stale cached copy under the same URL indefinitely,
    // which looks exactly like "a feature stopped working" when it's really
    // just running old code. Third-party assets (fonts etc.) aren't served
    // from here, so this only affects files that are actually being edited.
    const headers = { 'Content-Type': mime };
    if (['.js', '.css', '.html'].includes(ext)) {
      headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
    }
    safeWrite(res, 200, headers, data);
  });
}

const server = http.createServer((req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      return safeWrite(res, 204, { 'Access-Control-Allow-Origin':'*', 'Access-Control-Allow-Methods':'GET' }, undefined);
    }
    const p = new URL(req.url, `http://${req.headers.host}`).pathname;

    // Webhook must see the raw body before any auth lookup.
    if (p === '/api/billing/webhook' && req.method === 'POST') return handleWebhook(req, res);

    if (p.startsWith('/api/research/')) return research.handle(req, res, p);  // loopback-only; see src/research.js
    if (p.startsWith('/api/market/') || p.startsWith('/api/auto/') || p === '/api/performance') return marketRoutes.handle(req, res, p); // loopback-only
    if (p.startsWith('/api/lab/')) return lab.handle(req, res, p);   // loopback-only; see lab/api.js
    if (p.startsWith('/api/hub/')) return hubRoutes.handle(req, res, p);       // loopback-only; see src/hubRoutes.js
    if (p.startsWith('/api/scanner/')) return scannerRoutes.handle(req, res, p); // loopback-only; see src/scannerRoutes.js
    if (p.startsWith('/api/engine/') || p.startsWith('/api/trades/')) return engineRoutes.handle(req, res, p);  // loopback-only; see src/engineRoutes.js
    if (p === '/api/plans' || p.startsWith('/api/plans/') || p.startsWith('/api/approve/') || p.startsWith('/api/reject/')) return planRoutes.handle(req, res, p); // loopback-only; see src/planRoutes.js
    if (p === '/api/sessions' || p.startsWith('/api/sessions/')) return sessionRoutes.handle(req, res, p); // loopback-only; see src/sessionRoutes.js
    if (p === '/api/reminders' || p.startsWith('/api/reminders/')) return reminderRoutes.handle(req, res, p); // loopback-only; see src/reminderRoutes.js
    if (p === '/api/agents' || p.startsWith('/api/agents/')) return agentRoutes.handle(req, res, p); // loopback-only; see src/agentRoutes.js

    const user = auth.attachUser(req); // null if not logged in / session expired

    if (p === '/api/news')           return handleNewsAPI(req, res);
    if (p === '/api/signals')        return handleSignalsAPI(req, res, user);
    if (p === '/api/signals/health') return handleSignalsHealthAPI(req, res);
    if (p === '/api/perps-alpha')      return handlePerpsAlphaAPI(req, res, user);
    if (p === '/api/polymarket-alpha') return handlePolymarketAlphaAPI(req, res, user);
    if (p === '/proxy')              return handleProxy(req, res);

    if (p === '/api/auth/signup' && req.method === 'POST') return handleSignup(req, res);
    if (p === '/api/auth/login'  && req.method === 'POST') return handleLogin(req, res);
    if (p === '/api/auth/logout' && req.method === 'POST') return handleLogout(req, res);
    if (p === '/api/auth/me')                              return handleMe(req, res, user);
    if (p === '/api/billing/checkout' && req.method === 'POST') return handleCheckout(req, res, user);
    if (p === '/api/billing/portal'   && req.method === 'POST') return handlePortal(req, res, user);

    return handleStatic(req, res);
  } catch (e) {
    // Last-resort catch — a malformed request should return 500, not crash
    // the process. This is the same class of bug as the ERR_HTTP_HEADERS_SENT
    // crash: one bad request killing every other open connection.
    console.error('[server] request handler error:', e.message);
    safeWrite(res, 500, {}, 'Internal error');
  }
});

// Belt-and-suspenders: if anything still slips past the guards above (a bug
// we haven't seen yet), log it and keep the server alive instead of letting
// Node's default behavior — crashing the whole process — take down every
// other in-flight request too.
process.on('uncaughtException', (err) => {
  console.error('[server] uncaught exception (server stays up):', err.message);
});
process.on('unhandledRejection', (err) => {
  console.error('[server] unhandled rejection (server stays up):', err?.message || err);
});

function shutdown() {
  try {
    scanner.stop(); perpSignalSource.stop(); telegramApprovals.stop();
    if (collector && typeof collector.stop === 'function') collector.stop();
    if (marketStore && typeof marketStore.close === 'function') marketStore.close();
    liquidationTracker.stop();
    if (universeTimer) clearInterval(universeTimer);
    if (lab && typeof lab.stopScheduler === 'function') lab.stopScheduler();
    if (sessions) sessions.stopScheduler();
    reminders.stopScheduler();
    if (reminderSyncTimer) clearInterval(reminderSyncTimer);
  } catch (_) {}
  signalEngine.stop().finally(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, () => {
  console.log(`
  ╔═══════════════════════════════════════════════════════╗
  ║   NEXUS Portfolio v4.1 + Strategy Lab  —  http://localhost:${PORT}      ║
  ║                                                       ║
  ║   /api/news?url=<rss>   RSS scraper (server-side)    ║
  ║   /api/research/*       Key vault, sources, data     ║
  ║   /api/engine/*         Rust execution engine proxy  ║
  ║   /proxy?url=<api>      Generic CORS proxy           ║
  ║   PWA installable via browser address bar            ║
  ╚═══════════════════════════════════════════════════════╝`);
});
