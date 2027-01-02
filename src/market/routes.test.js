'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMarketRoutes } = require('./routes');
const { createAutoSettings } = require('../autoSettings');

function mockReq({ method = 'GET', headers = {}, peer = '127.0.0.1', body, url = '/' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: '127.0.0.1:3123', ...headers };
  req.socket = { remoteAddress: peer };
  process.nextTick(() => {
    if (body !== undefined) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}
function mockRes() {
  const res = { statusCode: null, body: '', headersSent: false, writableEnded: false, headers: {} };
  res.writeHead = (code, h) => { res.statusCode = code; res.headers = h || {}; res.headersSent = true; };
  res.end = (chunk) => { res.writableEnded = true; res.body = chunk ? String(chunk) : ''; };
  return res;
}
async function call(routes, opts) {
  const url = opts.url || '/';
  const p = opts.path || url.split('?')[0];
  const res = mockRes();
  await routes.handle(mockReq({ ...opts, url }), res, p);
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
}
function tmpSettings(initial = 'off') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-mkt-routes-'));
  const file = path.join(dir, 'auto.json');
  return { dir, autoSettings: createAutoSettings(file, initial), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const WRITE_JSON = { 'x-nexus-settings': '1', 'content-type': 'application/json' };

test('guard: loopback, no proxy, local Host/Origin, settings header and JSON content-type', async () => {
  const { autoSettings, cleanup } = tmpSettings();
  try {
    const routes = createMarketRoutes({ autoSettings, getEngineStatus: async () => ({ modes: [] }) });
    assert.equal((await call(routes, { url: '/api/auto/status', peer: '10.0.0.9' })).status, 403);
    assert.equal((await call(routes, { url: '/api/auto/status', headers: { 'x-forwarded-for': '1.2.3.4' } })).status, 403);
    assert.equal((await call(routes, { url: '/api/auto/status', headers: { host: 'evil.example' } })).status, 403);
    assert.equal((await call(routes, { url: '/api/auto/status', headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await call(routes, { url: '/api/auto/level', method: 'POST', headers: { 'content-type': 'application/json' }, body: { level: 'off' } })).status, 403);
    assert.equal((await call(routes, { url: '/api/auto/level', method: 'POST', headers: { 'x-nexus-settings': '1' }, body: { level: 'off' } })).status, 415);
    assert.equal((await call(routes, { url: '/api/auto/level', method: 'POST', headers: { 'x-nexus-settings': '1', 'content-type': 'text/plain' }, body: 'x' })).status, 415);
    assert.equal((await call(routes, { url: '/api/auto/level', method: 'POST', headers: WRITE_JSON, body: '[1,2]' })).status, 400);
    assert.equal((await call(routes, { url: '/api/auto/level', method: 'POST', headers: WRITE_JSON, body: '{bad json' })).status, 400);
    assert.equal((await call(routes, { url: '/api/auto/status', headers: { origin: 'http://localhost:3123' } })).status, 200);
  } finally { cleanup(); }
});

test('auto level: global cards maps to approve; rejects unknown level; per-source set and clear', async () => {
  const { autoSettings, cleanup } = tmpSettings();
  const levels = [];
  try {
    const routes = createMarketRoutes({
      autoSettings,
      getEngineStatus: async () => ({ modes: [] }),
      onLevel: (saved) => levels.push(saved),
    });
    let r = await call(routes, { url: '/api/auto/level', method: 'POST', headers: WRITE_JSON, body: { level: 'cards' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.level, 'approve');
    assert.equal(autoSettings.get().level, 'approve');
    assert.equal(levels.length, 1);

    r = await call(routes, { url: '/api/auto/level', method: 'POST', headers: WRITE_JSON, body: { level: 'bogus' } });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /unknown level/);
    assert.equal(autoSettings.get().level, 'approve');

    r = await call(routes, { url: '/api/auto/level', method: 'POST', headers: WRITE_JSON, body: { source: 'nope', level: 'auto' } });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /unknown source/);

    r = await call(routes, { url: '/api/auto/level', method: 'POST', headers: WRITE_JSON, body: { source: 'signal-scanner', level: 'auto' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.source, 'signal-scanner');
    assert.equal(r.json.level, 'auto');
    assert.equal(autoSettings.get().perSource['signal-scanner'], 'auto');

    r = await call(routes, { url: '/api/auto/level', method: 'POST', headers: WRITE_JSON, body: { source: 'signal-scanner', level: 'cards' } });
    assert.equal(r.status, 200);
    assert.equal(autoSettings.get().perSource['signal-scanner'], 'approve');

    r = await call(routes, { url: '/api/auto/level', method: 'POST', headers: WRITE_JSON, body: { source: 'signal-scanner', level: 'bad' } });
    assert.equal(r.status, 400);
    assert.equal(autoSettings.get().perSource['signal-scanner'], 'approve');

    r = await call(routes, { url: '/api/auto/level', method: 'POST', headers: WRITE_JSON, body: { source: 'signal-scanner', level: '' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.level, null);
    assert.equal('signal-scanner' in autoSettings.get().perSource, false);

    r = await call(routes, { url: '/api/auto/level', method: 'POST', headers: WRITE_JSON, body: { sources: ['telegram', 'bad-source'], timeframes: ['5m', '9m'], minVolumeRatio: 2.25 } });
    assert.equal(r.status, 200);
    assert.deepEqual(autoSettings.get().sources, ['telegram']);
    assert.deepEqual(autoSettings.get().timeframes, ['5m']);
    assert.equal(autoSettings.get().minVolumeRatio, 2.25);

    r = await call(routes, { url: '/api/auto/level', method: 'GET' });
    assert.equal(r.status, 405);
  } finally { cleanup(); }
});

test('auto status: effective level is lower of Node setting and engine mode, per-source override wins', async () => {
  const { autoSettings, cleanup } = tmpSettings();
  try {
    autoSettings.set({ level: 'auto', perSource: { 'signal-scanner': 'approve' } });
    const status = {
      halted: false, kill_file: false, venue: 'binance-perp', mode: 'testnet', equity: '52.5', account_currency: 'USDT',
      modes: [{ source: 'signal-scanner', mode: 'auto' }, { source: 'pattern-scanner', mode: 'auto_small' }],
    };
    const routes = createMarketRoutes({
      autoSettings,
      getEngineStatus: async () => status,
      getEngineDefaultModes: () => ({ 'trade-signals': 'shadow' }),
      limits: { maxOpen: 1, maxSameDirection: 1 },
    });
    const r = await call(routes, { url: '/api/auto/status' });
    assert.equal(r.status, 200);
    assert.equal(r.json.level, 'auto');
    assert.equal(r.json.overallEffective, 'auto_small');
    assert.equal(r.json.engineOnline, true);
    assert.equal(r.json.engineMode, 'testnet');
    assert.equal(r.json.venueMode, 'testnet');
    assert.equal(r.json.equity, '52.5');
    assert.equal(r.json.accountCurrency, 'USDT');
    assert.equal(r.json.halted, false);
    assert.equal(r.json.limits.maxSameDirection, 1);
    assert.deepEqual(r.json.configuredSources, ['signal-scanner', 'pattern-scanner', 'trade-signals', 'telegram', 'lab']);
    assert.ok(Array.isArray(r.json.settingsSources));
    assert.ok(Array.isArray(r.json.settingsTimeframes));
    const bySource = Object.fromEntries(r.json.sources.map(x => [x.source, x]));
    assert.equal(bySource['signal-scanner'].nodeLevel, 'approve');
    assert.equal(bySource['signal-scanner'].engineMode, 'auto');
    assert.equal(bySource['signal-scanner'].effective, 'approve');
    assert.equal(bySource['pattern-scanner'].nodeLevel, 'auto');
    assert.equal(bySource['pattern-scanner'].effective, 'auto_small');
    assert.equal(bySource['trade-signals'].effective, 'off');
    assert.equal(bySource.telegram.effective, 'off');
    assert.equal(bySource.arbitrage, undefined);

    const r2 = await call(routes, { url: '/api/auto/effective' });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.overallEffective, 'auto_small');

    const offRoutes = createMarketRoutes({ autoSettings, getEngineStatus: async () => { throw new Error('offline'); } });
    const r3 = await call(offRoutes, { url: '/api/auto/status' });
    assert.equal(r3.status, 200);
    assert.equal(r3.json.engineOnline, false);
    assert.match(r3.json.engineError, /offline/);
    assert.equal(r3.json.overallEffective, 'off');
  } finally { cleanup(); }
});

test('auto decisions and funnel: stage filter, limit and reversed newest-first rows', async () => {
  const { autoSettings, cleanup } = tmpSettings();
  try {
    const rows = Array.from({ length: 10 }, (_, i) => ({ ts: i, stage: i < 5 ? 'received' : 'sent', code: 'c' + i, result: 'ok' }));
    const listCalls = [];
    const decisions = {
      list(limit) { listCalls.push(limit); return rows; },
      funnel() { return { 'received:ok:': 5, 'sent:ok:': 5 }; },
    };
    const routes = createMarketRoutes({ autoSettings, decisions, getEngineStatus: async () => ({ modes: [] }) });
    let r = await call(routes, { url: '/api/auto/decisions?limit=3&stage=sent' });
    assert.equal(r.status, 200);
    assert.equal(r.json.rows.length, 3);
    assert.deepEqual(r.json.rows.map(x => x.code), ['c9', 'c8', 'c7']);
    assert.ok(listCalls.every(n => n >= 5000));

    r = await call(routes, { url: '/api/auto/decisions?limit=99999' });
    assert.equal(r.status, 200);
    assert.equal(r.json.rows.length, 10);

    r = await call(routes, { url: '/api/auto/funnel' });
    assert.equal(r.status, 200);
    assert.equal(r.json.counts['received:ok:'], 5);
    assert.ok(Array.isArray(r.json.rows));

    r = await call(routes, { url: '/api/auto/funnel', method: 'POST', headers: WRITE_JSON, body: {} });
    assert.equal(r.status, 405);
  } finally { cleanup(); }
});

test('market health reports engine, store, collector and decision counts', async () => {
  const { autoSettings, cleanup } = tmpSettings();
  try {
    const routes = createMarketRoutes({
      autoSettings,
      getEngineStatus: async () => ({ halted: true, open_positions: [{ id: 'a' }, { id: 'b' }], modes: [] }),
      store: { counts: () => ({ klines1m: 12, hype: 3 }) },
      collector: { stats: () => ({ running: true, blocked: false, metricsRows: 4 }) },
      decisions: { list: () => [{}, {}] },
    });
    const r = await call(routes, { url: '/api/market/health' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.engine.online, true);
    assert.equal(r.json.engine.halted, true);
    assert.equal(r.json.engine.openPositions, 2);
    assert.equal(r.json.store.klines1m, 12);
    assert.equal(r.json.collector.running, true);
    assert.equal(r.json.decisions.recent, 2);
  } finally { cleanup(); }
});

function bars(n = 3, start = 1_700_000_000_000, step = 60_000) {
  return Array.from({ length: n }, (_, i) => ({
    t: start + i * step, openTime: start + i * step, closeTime: start + i * step + step - 1,
    o: 100, h: 102, l: 99, c: 101 + i, quoteVolume: 1000 * (i + 1), takerBuyQuote: 600 * (i + 1),
    trades: 5, buyPct: 60, sellPct: 40,
  }));
}

test('market klines: rolls up local 1m store and falls back to Binance', async () => {
  const { autoSettings, cleanup } = tmpSettings();
  try {
    const base = Math.floor(1_700_000_000_000 / 300_000) * 300_000;
    const min = [0, 1, 2, 3, 4].map(i => ({
      t: base + i * 60_000, o: 100 + i, h: 103 + i, l: 99 + i, c: 102 + i,
      quoteVolume: 100, takerBuyQuote: 60, trades: 2,
    }));
    const binance = { klinesCalls: [], async klines(symbol, tf, limit) { this.klinesCalls.push([symbol, tf, limit]); return [{ t: base, o: 1, h: 2, l: 1, c: 2, quoteVolume: 10, takerBuyQuote: 5 }]; } };
    const store = { history1m: (sym, limit) => { assert.equal(sym, 'BTCUSDT'); return min; } };
    const routes = createMarketRoutes({ autoSettings, binance, store, getEngineStatus: async () => ({ modes: [] }) });

    let r = await call(routes, { url: '/api/market/klines?symbol=btcusdt&tf=5m&limit=2' });
    assert.equal(r.status, 200);
    assert.equal(r.json.symbol, 'BTCUSDT');
    assert.equal(r.json.tf, '5m');
    assert.equal(r.json.rows.length, 1);
    assert.equal(r.json.rows[0].c, 106);
    assert.equal(binance.klinesCalls.length, 0, 'non-empty store prevents REST fallback');

    const routes2 = createMarketRoutes({ autoSettings, binance, store: { history1m: () => [] }, getEngineStatus: async () => ({ modes: [] }) });
    r = await call(routes2, { url: '/api/market/klines?symbol=ethusdt&tf=bogus&limit=9999' });
    assert.equal(r.status, 200);
    assert.equal(r.json.tf, '5m', 'unknown timeframe defaults to 5m');
    assert.equal(r.json.symbol, 'ETHUSDT');
    assert.deepEqual(binance.klinesCalls.at(-1), ['ETHUSDT', '5m', 1500]);
  } finally { cleanup(); }
});

test('market metrics and flow: collector history, buy/sell %, CVD, book and trade flow', async () => {
  const { autoSettings, cleanup } = tmpSettings();
  try {
    const k = bars(3);
    const saved = [];
    const binance = {
      async klines(symbol, tf, limit) { assert.equal(symbol, 'BTCUSDT'); assert.equal(tf, '1m'); assert.equal(limit, 1500); return k; },
      async depth() { return { bids: [['100', '10']], asks: [['100.1', '5']] }; },
      async aggTrades() { return [{ p: '100', q: '2', m: false }, { p: '101', q: '1', m: true }]; },
    };
    const store = { saveKlines1m(sym, rows) { saved.push([sym, rows.length]); } };
    const collector = { history(sym) { return sym === 'BTCUSDT' ? [{ symbol: sym, ts: 1, score: 2 }] : []; } };
    const routes = createMarketRoutes({ autoSettings, binance, store, collector, getEngineStatus: async () => ({ modes: [] }) });

    let r = await call(routes, { url: '/api/market/metrics?symbol=btcusdt' });
    assert.equal(r.status, 200);
    assert.equal(r.json.symbol, 'BTCUSDT');
    assert.equal(r.json.rows.length, 1);

    r = await call(routes, { url: '/api/market/flow?symbol=btcusdt' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.symbol, 'BTCUSDT');
    assert.ok(r.json.timeframes['5m']);
    assert.equal(r.json.buySell.buyPct, 60);
    assert.ok(Number.isFinite(r.json.cvd));
    assert.equal(r.json.book.bps05.available, true);
    assert.equal(r.json.trades.count, 2);
    assert.equal(r.json.depthError, null);
    assert.deepEqual(saved, [['BTCUSDT', 3]]);
  } finally { cleanup(); }
});

test('market flow surfaces kline errors as 502 and depth errors as depthError', async () => {
  const { autoSettings, cleanup } = tmpSettings();
  try {
    const failing = createMarketRoutes({
      autoSettings,
      binance: { async klines() { throw new Error('binance down'); } },
      getEngineStatus: async () => ({ modes: [] }),
    });
    let r = await call(failing, { url: '/api/market/flow?symbol=BTCUSDT' });
    assert.equal(r.status, 502);
    assert.match(r.json.error, /binance down/);

    const partial = createMarketRoutes({
      autoSettings,
      binance: {
        async klines() { return bars(2); },
        async depth() { throw new Error('depth down'); },
        async aggTrades() { return [{ p: '100', q: '1', m: false }]; },
      },
      getEngineStatus: async () => ({ modes: [] }),
    });
    r = await call(partial, { url: '/api/market/flow?symbol=BTCUSDT' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.match(r.json.depthError, /depth down/);
    assert.equal(r.json.book, null);
    assert.equal(r.json.trades.count, 1);
  } finally { cleanup(); }
});

test('market coin detail returns info/ticker/metrics/hype/klines/flow and reports partial errors', async () => {
  const { autoSettings, cleanup } = tmpSettings();
  try {
    const k = bars(2);
    const routes = createMarketRoutes({
      autoSettings,
      binance: {
        async validateSymbol(sym) { return { ok: true, symbol: sym, info: { minQty: '0.001', tickSize: '0.1' } }; },
        async ticker24h() { return { lastPrice: '101', priceChangePercent: '2.5' }; },
        async klines() { return k; },
        async depth() { return { bids: [['100', '1']], asks: [['100.1', '1']] }; },
        async aggTrades() { return [{ p: '100', q: '1', m: false }]; },
      },
      collector: { history: () => [{ ts: 1, score: 10 }] },
      store: { hypeHistory: () => [{ ts: 1, score: 20 }] },
      getEngineStatus: async () => ({ modes: [] }),
    });
    let r = await call(routes, { url: '/api/market/coin?symbol=btcusdt' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.symbol, 'BTCUSDT');
    assert.equal(r.json.info.info.minQty, '0.001');
    assert.equal(r.json.ticker.lastPrice, '101');
    assert.equal(r.json.metrics.length, 1);
    assert.equal(r.json.hype.length, 1);
    assert.equal(r.json.klines.length, 2);
    assert.equal(r.json.flow.buySell.buyPct, 60);
    assert.deepEqual(r.json.errors, []);

    const partial = createMarketRoutes({
      autoSettings,
      binance: {
        async validateSymbol(sym) { return { ok: true, symbol: sym }; },
        async ticker24h() { throw new Error('ticker down'); },
        async klines() { throw new Error('klines down'); },
        async depth() { throw new Error('depth down'); },
        async aggTrades() { throw new Error('agg down'); },
      },
      getEngineStatus: async () => ({ modes: [] }),
    });
    r = await call(partial, { url: '/api/market/coin?symbol=ETHUSDT' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.ticker, undefined);
    assert.ok(r.json.errors.some(e => /ticker: ticker down/.test(e)));
    assert.ok(r.json.errors.some(e => /klines: klines down/.test(e)));
  } finally { cleanup(); }
});

test('market hot ranks eligible coins, persists hype and caches for 60s', async () => {
  const { autoSettings, cleanup } = tmpSettings();
  try {
    const base = 1_700_000_000_000;
    const bars167 = Array.from({ length: 169 }, (_, i) => {
      const hot = i === 167;
      return { t: base + i * 3600_000, o: 100, h: hot ? 108 : 101, l: hot ? 99 : 99, c: hot ? 107 : 100, quoteVolume: hot ? 60 : 10, trades: hot ? 20 : 2, buyPct: hot ? 62 : 50 };
    });
    let tickerCalls = 0;
    const savedHype = [];
    const binance = {
      async loadExchangeInfo() {
        return { symbols: new Map([['AAAUSDT', { baseAsset: 'AAA', onboardDate: 0, filters: [{ filterType: 'MIN_NOTIONAL', notional: '5' }, { filterType: 'LOT_SIZE', minQty: '0.001' }] }]]) };
      },
      async _throttled(url) {
        if (url.includes('coingecko')) return { coins: [{ item: { symbol: 'AAA' } }] };
        return [{ symbol: 'AAAUSDT', bidPrice: '100', askPrice: '100.01' }];
      },
      async tickers24h() {
        tickerCalls++;
        return [{ symbol: 'AAAUSDT', quoteVolume: '60000000', priceChangePercent: '3', lastPrice: '100' }];
      },
      async openInterestHist() { return [1, 1, 1, 1, 1.2].map(v => ({ sumOpenInterest: String(v) })); },
      async klines() { return bars167; },
    };
    const routes = createMarketRoutes({
      autoSettings,
      binance,
      store: { saveHype: (sym, ts, row) => savedHype.push([sym, row.score, row.state]) },
      getEngineStatus: async () => ({ modes: [] }),
    });
    let r = await call(routes, { url: '/api/market/hot' });
    assert.equal(r.status, 200);
    assert.equal(r.json.data.length, 1);
    assert.equal(r.json.data[0].symbol, 'AAAUSDT');
    assert.equal(r.json.data[0].trending, true);
    assert.equal(savedHype.length, 1);
    assert.equal(savedHype[0][0], 'AAAUSDT');

    r = await call(routes, { url: '/api/market/hot' });
    assert.equal(r.status, 200);
    assert.equal(tickerCalls, 1, 'second request inside 60s uses cache');
  } finally { cleanup(); }
});

test('performance route maps engine ledger/fills and 503 when engine status unavailable', async () => {
  const { autoSettings, cleanup } = tmpSettings();
  try {
    const t0 = Date.UTC(2027, 0, 1, 10, 0, 0);
    const status = {
      halted: false,
      open_positions: [{ id: 'open' }],
      trades: [{
        id: 'w1', source: 'signal-scanner', symbol: 'SOLUSDT', side: 'LONG', status: 'CLOSED',
        filled_qty: '1', avg_fill_price: '100', stop: '98', realized_pnl: '5', closed_at: t0,
        take_profit: '104', reason: 'take profit', exit: {},
      }],
      recent_fills: [{ trade_id: 'w1', fee: '0.5', funding: '-0.1' }],
    };
    const routes = createMarketRoutes({ autoSettings, getEngineStatus: async () => status });
    const r = await call(routes, { url: '/api/performance' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.overall.count, 1);
    assert.ok(Math.abs(r.json.overall.totalNet - 4.4) < 1e-9);
    assert.equal(r.json.openPositions, 1);
    assert.equal(r.json.bySource['signal-scanner'].count, 1);

    const down = createMarketRoutes({ autoSettings, getEngineStatus: async () => { throw new Error('engine offline'); } });
    const r2 = await call(down, { url: '/api/performance' });
    assert.equal(r2.status, 503);
    assert.match(r2.json.error, /engine offline/);

    const r3 = await call(routes, { url: '/api/performance', method: 'POST', headers: WRITE_JSON, body: {} });
    assert.equal(r3.status, 405);
  } finally { cleanup(); }
});
