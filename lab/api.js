'use strict';
/**
 * lab/api.js — HTTP API for the Strategy Lab.
 *
 * SECURITY: these endpoints download data, store files and EXECUTE user-supplied Python, so they are
 *   1. loopback-only (the socket peer must be this machine, and no proxy forwarding headers may be present),
 *   2. protected against DNS rebinding (Host must be localhost / 127.0.0.1 / [::1]),
 *   3. protected against cross-site requests (state-changing calls need the X-Nexus-Lab header, which a
 *      third-party web page cannot send without a CORS preflight that this server never approves).
 */
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const { createStore, EXCHANGES, TF_MS, LabDataError } = require('./data');
const { createLibrary } = require('./library');
const { createRunner } = require('./runner');
const { validateSpec, INDICATORS, CMPS } = require('./spec');
const bridge = require('./pybridge');
const { createSweeper } = require('./sweep');
const { createPaper } = require('./paper');
const { createLive } = require('./live');
const { createEngineClient } = require('../src/engineClient');
const { createEngineBridge } = require('../src/engineBridge');

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const HOST_OK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const MAX_BODY = 40 * 1024 * 1024;

function createLabApi(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || process.env.NEXUS_DATA || path.join(__dirname, '..', 'data', 'lab'));
  const forexHistory = typeof opts.forexHistory === 'function' ? opts.forexHistory : null;
  const store = opts.store || createStore({
    dataDir, fetchJson: opts.fetchJson, pauseMs: opts.pauseMs,
    forexFetch: forexHistory ? async ({ base, quote, tf, startMs, endMs }) => {
      const r = await forexHistory({ symbol: `${base}/${quote}`, tf, startMs, endMs });
      return r && r.candles ? r.candles : [];
    } : null,
  });
  const library = createLibrary({ dataDir: store.dataDir });
  const runner = createRunner({ store, library, dataDir: store.dataDir });
  const jobs = new Map();
  const sweeper = opts.sweeper || createSweeper({ store, library, dataDir: store.dataDir });
  const paper = opts.paper || createPaper({ store, library, runner, dataDir: store.dataDir });
  // Legacy direct-order executor is retired (lab/live.js). Fresh paper
  // signals are bridged to the Rust engine instead; engine failures never
  // break the Lab scheduler.
  const live = opts.live || createLive({ paper, dataDir: store.dataDir, env: opts.env });
  let engineClient = opts.engineClient;
  if (engineClient === undefined) {
    try { engineClient = process.env.NEXUS_ENGINE_BRIDGE === '0' ? null : createEngineClient(); } catch (_) { engineClient = null; }
  }
  const engineBridge = opts.engineBridge !== undefined ? opts.engineBridge
    : (engineClient && process.env.NEXUS_ENGINE_BRIDGE !== '0' ? createEngineBridge({ client: engineClient }) : null);
  const hub = opts.hub || null;
  async function publishPaperSignalsToHub(signals) {
    if (!hub || !Array.isArray(signals)) return;
    for (const s of signals) {
      try {
        const symRaw = String(s.symbol || s.pair || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!symRaw) continue;
        const symbol = /USDT$/.test(symRaw) ? symRaw : `${symRaw}USDT`;
        const side = String(s.side || '').toLowerCase() === 'short' ? 'short' : 'long';
        const strat = String(s.strategy || s.strategyId || 'lab').toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 40);
        await hub.publish({
          id: `lab:${s.id}`,
          type: 'signal',
          source: `strategy:${strat}`,
          sourceLabel: `Lab · ${s.strategy || s.strategyId || 'strategy'}`,
          symbol,
          side,
          timeframe: s.tf || '',
          reasons: [`${s.strategy || s.strategyId || 'Lab strategy'} ${side} setup`, `entry ${s.entry} · stop ${s.stop}`],
          price: s.entry != null ? String(s.entry) : null,
          createdAt: Date.now(),
          expiresAt: Number.isFinite(Number(s.expiresAt)) ? Number(s.expiresAt) : Date.now() + 15 * 60_000,
        });
      } catch (_) { /* hub failure never breaks paper trading */ }
    }
  }
  const pushPaperToEngine = () => {
    if (!engineBridge) return;
    try { Promise.resolve(engineBridge.pushPaperSignals(paper.liveSignals())).catch(() => {}); } catch (_) {}
  };
  async function paperPass() {
    await paper.schedulerPass();
    if (engineBridge) { try { await engineBridge.pushPaperSignals(paper.liveSignals()); } catch (_) {} }
    try { await publishPaperSignalsToHub(paper.liveSignals()); } catch (_) {}
  }
  let paperTimer = null;
  const startScheduler = () => { if (paperTimer) return; paperTimer = setInterval(() => { paperPass().catch(() => {}); }, 30e3); if (paperTimer.unref) paperTimer.unref(); };
  const stopScheduler = () => { if (paperTimer) { clearInterval(paperTimer); paperTimer = null; } };

  function send(res, code, body) {
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []; let n = 0;
      req.on('data', c => { n += c.length; if (n > MAX_BODY) { reject(Object.assign(new Error('Upload is larger than 40MB'), { code: 413 })); req.destroy(); } else chunks.push(c); });
      req.on('end', () => { if (!n) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (_) { reject(Object.assign(new Error('Invalid JSON body'), { code: 400 })); } });
      req.on('error', reject);
    });
  }
  function guard(req) {
    const peer = req.socket.remoteAddress;
    if (!LOOPBACK.has(peer)) return 'The Strategy Lab is only available from the computer running NEXUS.';
    if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['forwarded']) return 'The Strategy Lab cannot be used through a proxy.';
    if (!HOST_OK.test(req.headers.host || '')) return 'Unexpected Host header.';
    if (req.headers.origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.origin)) return 'Cross-site request blocked.';
    if (req.method !== 'GET' && req.headers['x-nexus-lab'] !== '1') return 'Missing X-Nexus-Lab header.';
    return null;
  }

  // ── data download jobs ─────────────────────────────────────────────
  function startDownload(list) {
    const id = crypto.randomBytes(4).toString('hex');
    const job = { id, status: 'running', items: list.map(j => ({ ...j, status: 'queued', fetched: 0 })), startedAt: Date.now() };
    jobs.set(id, job);
    (async () => {
      for (const it of job.items) {
        it.status = 'running';
        try {
          const r = await store.download({ exchange: it.exchange, market: it.market, symbol: it.symbol, tf: it.tf, startMs: it.fromMs, endMs: it.toMs, onProgress: p => { if (p.phase === 'candles') { it.fetched = p.fetched; it.upTo = p.upTo; } else if (p.message) it.warning = p.message; } });
          it.status = 'done'; it.result = r;
        } catch (e) { it.status = 'error'; it.error = e.message; }
      }
      job.status = 'done';
    })();
    return id;
  }

  // ── taker-buy flow backfill jobs (Binance klines re-read for existing data) ──
  function startFlowBackfill(list) {
    const id = crypto.randomBytes(4).toString('hex');
    const job = { id, status: 'running', kind: 'flow', items: list.map(j => ({ ...j, status: 'queued', fetched: 0 })), startedAt: Date.now() };
    jobs.set(id, job);
    (async () => {
      for (const it of job.items) {
        it.status = 'running';
        try {
          const r = await store.backfillFlow({ exchange: it.exchange, market: it.market, symbol: it.symbol, tf: it.tf, onProgress: p => { it.fetched = p.fetched || 0; it.upTo = p.upTo; } });
          it.status = 'done'; it.result = r;
        } catch (e) { it.status = 'error'; it.error = e.message; }
      }
      job.status = 'done';
    })();
    return id;
  }

  const EXAMPLES_DIR = path.join(__dirname, 'examples');
  async function handle(req, res, p) {
    const denied = guard(req);
    if (denied) return send(res, 403, { error: denied });
    try {
      const m = req.method;
      if (p === '/api/lab/status' && m === 'GET') {
        return send(res, 200, { python: bridge.findPython(true), dataDir: store.dataDir, exchanges: EXCHANGES, timeframes: Object.keys(TF_MS),
          indicators: Object.fromEntries(Object.entries(INDICATORS).map(([k, v]) => [k, { params: v.params || [], fields: v.fields || [], defaults: v.defaults }])), comparators: CMPS });
      }
      if (p === '/api/lab/data' && m === 'GET') return send(res, 200, { datasets: store.list() });
      if (p === '/api/lab/data/download' && m === 'POST') {
        const b = await readBody(req); const list = Array.isArray(b.jobs) ? b.jobs : [];
        if (!list.length) return send(res, 400, { error: 'Nothing to download.' });
        if (list.length > 200) return send(res, 400, { error: 'Too many downloads at once (max 200).' });
        return send(res, 200, { jobId: startDownload(list) });
      }
      if (p.startsWith('/api/lab/jobs/') && m === 'GET') { const j = jobs.get(p.split('/').pop()); return j ? send(res, 200, j) : send(res, 404, { error: 'Unknown job' }); }
      if (p === '/api/lab/data/flow' && m === 'POST') {
        const b = await readBody(req); const list = Array.isArray(b.jobs) ? b.jobs : [];
        if (!list.length) return send(res, 400, { error: 'Nothing to backfill.' });
        if (list.length > 200) return send(res, 400, { error: 'Too many backfills at once (max 200).' });
        return send(res, 200, { jobId: startFlowBackfill(list) });
      }
      if (p === '/api/lab/data/delete' && m === 'POST') { const b = await readBody(req); return send(res, 200, { removed: store.remove(b) }); }
      if (p === '/api/lab/data/delete-all' && m === 'POST') {
        if ([...jobs.values()].some(j => j.status === 'running')) return send(res, 409, { error: 'A download or backfill is still running — wait for it to finish before deleting all data.' });
        return send(res, 200, store.removeAll());
      }

      if (p === '/api/lab/strategies' && m === 'GET') return send(res, 200, { strategies: library.list() });
      if (p === '/api/lab/strategies/upload' && m === 'POST') { const b = await readBody(req); if (!Array.isArray(b.files) || !b.files.length) return send(res, 400, { error: 'No files.' }); return send(res, 200, { results: await library.addFiles(b.files), strategies: library.list() }); }
      if (p === '/api/lab/strategies/visual' && m === 'POST') {
        const b = await readBody(req);
        try { const e = library.addVisual(b.spec, { replaceId: b.id }); return send(res, 200, { strategy: e }); }
        catch (e) { return send(res, 400, { error: e.message, validation: e.validation || [e.message] }); }
      }
      if (p === '/api/lab/strategies/portfolio' && m === 'POST') { const b = await readBody(req); try { return send(res, 200, { strategy: library.addPortfolio(b.spec, { replaceId: b.id }) }); } catch (e) { return send(res, 400, { error: e.message }); } }
      if (p === '/api/lab/strategies/validate' && m === 'POST') { const b = await readBody(req); return send(res, 200, { errors: validateSpec(b.spec) }); }
      if (p === '/api/lab/strategies/delete' && m === 'POST') { const b = await readBody(req); return send(res, 200, { removed: library.remove(String(b.id)) }); }
      if (p.startsWith('/api/lab/strategies/') && m === 'GET') {
        const e = library.get(decodeURIComponent(p.split('/').pop())); if (!e) return send(res, 404, { error: 'Unknown strategy' });
        return send(res, 200, e.kind === 'visual' ? { strategy: e, spec: library.readSpec(e) } : { strategy: e, source: library.readSource(e) });
      }
      if (p === '/api/lab/examples' && m === 'GET') return send(res, 200, { examples: fs.readdirSync(EXAMPLES_DIR).filter(f => f.endsWith('.py') && !f.startsWith('_')) });
      if (p === '/api/lab/examples/add' && m === 'POST') {
        const b = await readBody(req); const names = fs.readdirSync(EXAMPLES_DIR).filter(f => f.endsWith('.py') && !f.startsWith('_'));
        const picks = (b.names && b.names.length ? b.names : names).filter(n => names.includes(n));
        return send(res, 200, { results: await library.addFiles(picks.map(n => ({ name: n, text: fs.readFileSync(path.join(EXAMPLES_DIR, n), 'utf8') }))), strategies: library.list() });
      }

      if (p === '/api/lab/backtest' && m === 'POST') {
        const b = await readBody(req);
        try { return send(res, 200, { runId: runner.start(b) }); } catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (p === '/api/lab/runs' && m === 'GET') return send(res, 200, { runs: runner.listRuns() });
      if (p.startsWith('/api/lab/runs/') && m === 'GET') { const r = runner.getRun(p.split('/').pop()); return r ? send(res, 200, r) : send(res, 404, { error: 'Unknown run' }); }
      if (p === '/api/lab/runs/delete' && m === 'POST') { const b = await readBody(req); return send(res, 200, { removed: runner.deleteRun(String(b.id)) }); }
      // ── sweeps ──
      if (p === '/api/lab/sweeps' && m === 'GET') return send(res, 200, { sweeps: sweeper.listSweeps() });
      if (p === '/api/lab/sweeps/describe' && m === 'POST') { const b = await readBody(req); try { return send(res, 200, sweeper.describe(String(b.strategyId))); } catch (e) { return send(res, 400, { error: e.message }); } }
      if (p === '/api/lab/sweeps/start' && m === 'POST') { const b = await readBody(req); try { return send(res, 200, { sweepId: sweeper.start(b) }); } catch (e) { return send(res, 400, { error: e.message }); } }
      if (p === '/api/lab/sweeps/delete' && m === 'POST') { const b = await readBody(req); return send(res, 200, { removed: sweeper.deleteSweep(String(b.id)) }); }
      if (p.startsWith('/api/lab/sweeps/') && m === 'GET') { const s = sweeper.getSweep(p.split('/').pop()); return s ? send(res, 200, s) : send(res, 404, { error: 'Unknown sweep' }); }
      // ── paper trading ──
      if (p === '/api/lab/paper' && m === 'GET') return send(res, 200, { accounts: paper.list() });
      if (p === '/api/lab/paper/start' && m === 'POST') {
        const b = await readBody(req); let a; try { a = paper.create(b); } catch (e) { return send(res, 400, { error: e.message }); }
        paper.tick(a.id).then(() => pushPaperToEngine()).catch(() => {}); return send(res, 200, { id: a.id });
      }
      if (p === '/api/lab/paper/status' && m === 'POST') { const b = await readBody(req); if (!['running', 'paused'].includes(b.status)) return send(res, 400, { error: 'status must be running or paused' }); const a = paper.setStatus(String(b.id), b.status); return a ? send(res, 200, { ok: true }) : send(res, 404, { error: 'Unknown account' }); }
      if (p === '/api/lab/paper/delete' && m === 'POST') { const b = await readBody(req); live.disarm(String(b.id)); return send(res, 200, { removed: paper.remove(String(b.id)) }); }
      if (p === '/api/lab/paper/tick' && m === 'POST') { const b = await readBody(req); try { const a = await paper.tick(String(b.id), { force: true }); pushPaperToEngine(); return send(res, 200, { ok: true, lastError: a.lastError }); } catch (e) { return send(res, 400, { error: e.message }); } }
      if (p.startsWith('/api/lab/paper/') && m === 'GET') { const a = paper.get(p.split('/').pop()); return a ? send(res, 200, a) : send(res, 404, { error: 'Unknown account' }); }
      if (p === '/api/lab/live-signals' && m === 'GET') return send(res, 200, { signals: paper.liveSignals() });
      // ── live execution: RETIRED here. Only the Rust engine sends orders. ──
      if (p === '/api/lab/live' && m === 'GET') return send(res, 200, live.status());
      if (p === '/api/lab/live/arm' && m === 'POST') return send(res, 410, { error: 'Legacy live execution is disabled. Orders go through the Rust engine — use the Execution Engine panel (/api/engine/*).', retired: true });
      if (p === '/api/lab/live/disarm' && m === 'POST') { const b = await readBody(req); return send(res, 200, { ...live.disarm(String(b.paperId)), retired: true }); }
      if (p === '/api/lab/live/kill' && m === 'POST') return send(res, 410, { error: 'Legacy live execution is disabled. Use the engine kill switch (POST /api/engine/kill).', retired: true });
      if (p === '/api/lab/live/reset' && m === 'POST') return send(res, 410, { error: 'Legacy live execution is disabled.', retired: true });
      return send(res, 404, { error: 'Unknown Lab endpoint' });
    } catch (e) {
      if (e instanceof LabDataError) return send(res, 400, { error: e.message });
      return send(res, e.code === 413 || e.code === 400 ? e.code : 500, { error: e.message || 'Lab error' });
    }
  }
  return { handle, store, library, runner, sweeper, paper, live, engineBridge, startScheduler, stopScheduler };
}
module.exports = { createLabApi };
