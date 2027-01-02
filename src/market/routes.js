'use strict';
const { hotCoins } = require('./hype');
const { computeFlow, rollup, TF_MS } = require('./flow');
const { computePerformance } = require('../performance');
const { effectiveLevel, normalizeLevel } = require('../autoSettings');

const LOCAL = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const HOST_OK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const ORIGIN_OK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const DEFAULT_LIMITS = {
  riskPct: 1, maxPositionUsd: 50, leverage: 3, maxDailyLossPct: 3, maxOpen: 1,
  maxSameDirection: 1, maxTotalExposureUsd: 50, maxTotalRiskPct: 1.5,
  maxTradesPerDay: 6, maxDrawdownPct: 6, maxSpreadPct: 0.1,
  stalePriceMs: 10000, maxStaleCandles: 2,
};

function createMarketRoutes({
  binance, decisions, autoSettings, collector, store = null,
  maxUsd = 50, onLevel = () => {}, getEngineStatus = null,
  getEngineDefaultModes = null, limits = DEFAULT_LIMITS,
} = {}) {
  let cache = null;
  function send(res, code, body) {
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }
  function guard(req) {
    const peer = req.socket && req.socket.remoteAddress;
    if (!LOCAL.has(peer)) return { code: 403, error: 'loopback only' };
    if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.forwarded) {
      return { code: 403, error: 'proxied requests are not allowed' };
    }
    if (!HOST_OK.test(String(req.headers.host || ''))) return { code: 403, error: 'unexpected Host header' };
    if (req.headers.origin && !ORIGIN_OK.test(String(req.headers.origin))) return { code: 403, error: 'bad origin' };
    const write = req.method !== 'GET' && req.method !== 'HEAD';
    if (write && req.headers['x-nexus-settings'] !== '1') return { code: 403, error: 'missing X-Nexus-Settings header' };
    return null;
  }
  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = []; let n = 0;
      req.on('data', c => {
        n += c.length;
        if (n > 8000) { reject(Object.assign(new Error('Request body is too large'), { status: 413 })); req.destroy(); }
        else chunks.push(c);
      });
      req.on('end', () => {
        if (!n) return resolve({});
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return reject(Object.assign(new Error('JSON object body is required'), { status: 400 }));
          }
          resolve(parsed);
        } catch (_) { reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
      });
      req.on('error', reject);
    });
  }
  async function safeStatus() {
    if (typeof getEngineStatus !== 'function') return { online: false, status: null, error: 'engine status unavailable' };
    try {
      const status = await getEngineStatus();
      if (!status || typeof status !== 'object') return { online: false, status: null, error: 'engine status unavailable' };
      return { online: true, status, error: null };
    } catch (e) {
      return { online: false, status: null, error: String((e && e.message) || e) };
    }
  }
  function engineModesFromStatus(status) {
    const out = {};
    const defaults = typeof getEngineDefaultModes === 'function' ? (getEngineDefaultModes() || {}) : {};
    for (const [k, v] of Object.entries(defaults)) out[k] = String(v);
    if (status && Array.isArray(status.modes)) {
      for (const row of status.modes) {
        if (row && row.source) out[row.source] = String(row.mode || 'shadow');
      }
    }
    return out;
  }
  function modeForSource(modes, source) {
    if (modes[source] != null) return modes[source];
    if (source === 'trade-signals' && modes['nexus-ta'] != null) return modes['nexus-ta'];
    if (source.startsWith('telegram') && modes['telegram:*'] != null) return modes['telegram:*'];
    if (modes['strategy:*'] != null && !modes[source]) return modes['strategy:*'];
    return 'shadow';
  }
  async function effectiveTable() {
    const settings = autoSettings.get();
    const { online, status, error } = await safeStatus();
    const modes = engineModesFromStatus(status);
    const sources = new Set([
      ...(Array.isArray(settings.sources) ? settings.sources : []),
      ...Object.keys(settings.perSource || {}),
      ...Object.keys(modes),
    ]);
    const rows = [];
    for (const source of sources) {
      if (source === 'arbitrage') continue;
      const nodeLevel = normalizeLevel((settings.perSource && settings.perSource[source]) || settings.level);
      const engineMode = modeForSource(modes, source);
      const effective = effectiveLevel({ nodeLevel, perSource: settings.perSource, source, engineMode });
      rows.push({ source, nodeLevel, engineMode, effective });
    }
    const rank = { off: 0, paper: 1, approve: 2, auto_small: 3, auto: 4 };
    let overallEffective = 'off';
    for (const row of rows) {
      if ((rank[row.effective] || 0) > (rank[overallEffective] || 0)) overallEffective = row.effective;
    }
    const configuredSources = Array.isArray(settings.sources) ? settings.sources : [];
    return {
      level: normalizeLevel(settings.level),
      rawLevel: settings.level,
      overallEffective,
      engineOnline: online,
      engineError: error || null,
      venueMode: status && status.mode ? String(status.mode) : null,
      engineMode: status && status.mode ? String(status.mode) : null,
      engineVenue: status && status.venue ? String(status.venue) : null,
      equity: status && status.equity != null ? String(status.equity) : null,
      accountCurrency: status && status.account_currency ? String(status.account_currency) : null,
      halted: !!(status && status.halted),
      killFile: !!(status && status.kill_file),
      perSource: settings.perSource || {},
      limits: limits || DEFAULT_LIMITS,
      configuredSources,
      configuredTimeframes: Array.isArray(settings.timeframes) ? settings.timeframes : [],
      minVolumeRatio: settings.minVolumeRatio,
      sources: rows,
    };
  }

  async function handle(req, res, p) {
    const denied = guard(req);
    if (denied) return send(res, denied.code, { error: denied.error });
    if (p === '/api/auto/level' && req.method === 'POST') {
      // JSON only and local origin only, so another web page cannot switch auto on.
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
        return send(res, 415, { error: 'JSON only' });
      }
      let parsed;
      try { parsed = await readJson(req); }
      catch (e) { return send(res, e.status || 400, { error: String(e.message || e) }); }
      try {
        let saved;
        if (parsed.source != null) {
          const { SOURCES, LEVELS } = require('../autoSettings');
          const source = String(parsed.source);
          if (!SOURCES.includes(source)) return send(res, 400, { error: `unknown source: ${source}` });
          const cur = autoSettings.get();
          const perSource = { ...(cur.perSource || {}) };
          const rawLevel = parsed.level == null ? '' : String(parsed.level);
          if (!rawLevel) {
            delete perSource[source];
          } else {
            if (!LEVELS.includes(rawLevel)) return send(res, 400, { error: `unknown level: ${rawLevel}` });
            perSource[source] = rawLevel === 'cards' ? 'approve' : rawLevel;
          }
          saved = autoSettings.set({ perSource });
          send(res, 200, { ...saved, source, level: perSource[source] || null });
          onLevel(saved);
          return;
        }
        const patch = { ...parsed };
        if (patch.level != null) {
          const { LEVELS } = require('../autoSettings');
          const lvl = String(patch.level);
          if (!LEVELS.includes(lvl)) return send(res, 400, { error: `unknown level: ${lvl}` });
          patch.level = lvl === 'cards' ? 'approve' : lvl;
        }
        saved = autoSettings.set(patch);
        send(res, 200, saved);
        onLevel(saved);
      } catch (e) { send(res, 400, { error: String(e.message || e) }); }
      return;
    }
    if (p === '/api/auto/level') return send(res, 405, { error: 'POST only' });
    if (req.method !== 'GET') return send(res, 405, { error: 'GET only' });
    try {
      const url = new URL(req.url, 'http://localhost');
      const symbol = String(url.searchParams.get('symbol') || 'BTCUSDT').trim().toUpperCase();

      if (p === '/api/market/hot') {
        if (!cache || Date.now() - cache.ts > 60000) {
          const data = await hotCoins(binance, { maxUsd });
          cache = { ts: Date.now(), data };
          if (store && typeof store.saveHype === 'function') {
            for (const row of data) {
              try {
                store.saveHype(row.symbol, cache.ts, {
                  score: row.score, state: row.state, factors: row.factors,
                  price: row.price, buyPct: row.buyPct,
                });
              } catch (_) { /* persistence must not break the response */ }
            }
          }
        }
        return send(res, 200, cache);
      }
      if (p === '/api/market/metrics') {
        return send(res, 200, { symbol, rows: collector ? collector.history(symbol) : [] });
      }
      if (p === '/api/market/klines') {
        const tf = TF_MS[url.searchParams.get('tf')] ? String(url.searchParams.get('tf')) : '5m';
        const limit = Math.max(1, Math.min(1500, Number(url.searchParams.get('limit')) || 300));
        let rows = [];
        if (store && typeof store.history1m === 'function') {
          const raw = store.history1m(symbol, 6000);
          if (raw.length) rows = rollup(raw, TF_MS[tf]);
        }
        if (!rows.length && binance && typeof binance.klines === 'function') {
          rows = await binance.klines(symbol, tf, limit);
        }
        return send(res, 200, { symbol, tf, rows: rows.slice(-limit) });
      }
      if (p === '/api/market/flow') {
        const [kl, dp, at] = await Promise.allSettled([
          binance.klines(symbol, '1m', 1500),
          binance.depth ? binance.depth(symbol, 100) : Promise.resolve(null),
          binance.aggTrades ? binance.aggTrades(symbol, 1000) : Promise.resolve(null),
        ]);
        const klines = kl.status === 'fulfilled' ? kl.value : [];
        if (!klines.length && kl.status === 'rejected') throw kl.reason;
        if (store && klines.length) { try { store.saveKlines1m(symbol, klines); } catch (_) {} }
        const flow = computeFlow({
          klines,
          depth: dp.status === 'fulfilled' ? dp.value : null,
          aggTrades: at.status === 'fulfilled' ? at.value : null,
        });
        return send(res, 200, { ok: true, symbol, ...flow, depthError: dp.status === 'rejected' ? String(dp.reason && dp.reason.message || dp.reason) : null });
      }
      if (p === '/api/market/coin') {
        const out = { ok: true, symbol, updatedAt: Date.now(), errors: [] };
        const jobs = [
          ['info', () => binance.validateSymbol(symbol)],
          ['ticker', () => binance.ticker24h ? binance.ticker24h(symbol) : binance.price(symbol)],
          ['metrics', async () => (collector ? collector.history(symbol, 288) : [])],
          ['hype', async () => (store ? store.hypeHistory(symbol, 100) : [])],
          ['klines', () => binance.klines(symbol, '15m', 200)],
        ];
        const results = await Promise.allSettled(jobs.map(([, fn]) => fn()));
        results.forEach((r, i) => {
          const key = jobs[i][0];
          if (r.status === 'fulfilled') out[key] = r.value;
          else out.errors.push(`${key}: ${String((r.reason && r.reason.message) || r.reason)}`);
        });
        try {
          const [dp, at] = await Promise.allSettled([
            binance.depth ? binance.depth(symbol, 100) : Promise.resolve(null),
            binance.aggTrades ? binance.aggTrades(symbol, 1000) : Promise.resolve(null),
          ]);
          if (Array.isArray(out.klines)) {
            out.flow = computeFlow({
              klines: out.klines,
              depth: dp.status === 'fulfilled' ? dp.value : null,
              aggTrades: at.status === 'fulfilled' ? at.value : null,
            });
          }
        } catch (e) { out.errors.push(`flow: ${String((e && e.message) || e)}`); }
        return send(res, 200, out);
      }
      if (p === '/api/market/health') {
        const { online, status, error } = await safeStatus();
        let decisionCount = 0;
        try { decisionCount = decisions ? decisions.list(1000).length : 0; } catch (_) {}
        return send(res, 200, {
          ok: true, ts: Date.now(),
          engine: {
            online, halted: !!(status && status.halted),
            openPositions: status && Array.isArray(status.open_positions) ? status.open_positions.length : null,
            error: error || null,
          },
          store: store && typeof store.counts === 'function' ? store.counts() : null,
          collector: collector && typeof collector.stats === 'function' ? collector.stats() : { running: !!collector },
          decisions: { recent: decisionCount },
        });
      }
      if (p === '/api/performance') {
        let status;
        try { status = await getEngineStatus(); } catch (e) { return send(res, 503, { ok: false, error: String((e && e.message) || e) }); }
        if (!status || typeof status !== 'object') return send(res, 503, { ok: false, error: 'engine status unavailable' });
        return send(res, 200, {
          ...computePerformance({ trades: status.trades || [], fills: status.recent_fills || [], now: Date.now() }),
          openPositions: Array.isArray(status.open_positions) ? status.open_positions.length : 0,
          halted: !!status.halted,
        });
      }
      if (p === '/api/auto/status') {
        const table = await effectiveTable();
        const settings = autoSettings.get();
        return send(res, 200, {
          ...settings,
          ...table,
          settingsSources: settings.sources,
          settingsTimeframes: settings.timeframes,
        });
      }
      if (p === '/api/auto/effective') {
        return send(res, 200, await effectiveTable());
      }
      if (p === '/api/auto/decisions') {
        const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get('limit')) || 200));
        const rows = decisions.list(Math.max(5000, limit));
        const stage = url.searchParams.get('stage');
        const filtered = stage ? rows.filter(r => r.stage === stage) : rows;
        return send(res, 200, { rows: filtered.slice(-limit).reverse() });
      }
      if (p === '/api/auto/funnel') {
        return send(res, 200, { counts: decisions.funnel(), rows: decisions.list(200) });
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) { return send(res, 502, { error: String(e.message || e) }); }
  }
  return { handle, effectiveTable };
}
module.exports = { createMarketRoutes, DEFAULT_LIMITS };
