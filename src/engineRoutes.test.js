'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { createEngineRoutes, buildManualSignal, normalizeMode } = require('./engineRoutes');
const { EngineHttpError, EngineUnavailableError, EngineNotConfiguredError } = require('./engineClient');

function mockReq({ method = 'GET', headers = {}, peer = '127.0.0.1', body } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = { host: '127.0.0.1:3123', ...headers };
  req.socket = { remoteAddress: peer };
  process.nextTick(() => {
    if (body !== undefined) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}
function mockRes() {
  const res = { statusCode: null, headers: null, body: '', headersSent: false, writableEnded: false };
  res.writeHead = (code, h) => { res.statusCode = code; res.headers = h; res.headersSent = true; };
  res.end = (chunk) => { res.writableEnded = true; res.body = chunk ? String(chunk) : ''; };
  return res;
}
async function call(routes, opts) {
  const res = mockRes();
  await routes.handle(mockReq(opts), res, opts.url);
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
}
function makeClient(overrides = {}) {
  const calls = [];
  const base = {
    calls,
    health: async () => ({ status: 'ok', venue: 'binance-perp', halted: false }),
    status: async () => ({ halted: false, venue: 'binance-perp', trades: [], modes: [] }),
    submitSignal: async (sig) => { calls.push(['submit', sig]); return { id: sig.id, status: 'APPROVED' }; },
    submitManualSignal: async (sig) => { calls.push(['submitManual', sig]); return { id: sig.id, status: 'APPROVED' }; },
    previewSignal: async (sig) => { calls.push(['preview', sig]); return { ok: true, mode: 'shadow', will_send: false, qty: '0.1' }; },
    approve: async (id) => { calls.push(['approve', id]); return { id, status: 'APPROVED' }; },
    kill: async (reason) => { calls.push(['kill', reason]); return { halted: true, closed: [] }; },
    close: async (symbol, reason) => { calls.push(['close', symbol, reason]); return { ok: true, symbol, reason, closed: ['t1'], errors: [] }; },
    resume: async (reason) => { calls.push(['resume', reason]); return { halted: false, reason, kill_file_removed: true }; },
    getModes: async () => { calls.push(['getModes']); return { modes: [{ source: 'manual', mode: 'auto' }] }; },
    setMode: async (source, mode, reason) => { calls.push(['setMode', source, mode, reason]); return { source, mode }; },
  };
  return { ...base, ...overrides };
}

test('guard: loopback peer, no proxy headers, local Host/Origin, X-Nexus-Settings on writes', async () => {
  const routes = createEngineRoutes({ client: makeClient() });
  assert.equal((await call(routes, { url: '/api/engine/status', peer: '10.0.0.5' })).status, 403);
  assert.equal((await call(routes, { url: '/api/engine/status', headers: { 'x-forwarded-for': '1.2.3.4' } })).status, 403);
  assert.equal((await call(routes, { url: '/api/engine/status', headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await call(routes, { url: '/api/engine/status', headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call(routes, { url: '/api/engine/signal', method: 'POST', body: {} })).status, 403, 'POST without X-Nexus-Settings');
  assert.equal((await call(routes, { url: '/api/engine/status', headers: { origin: 'http://localhost:3123' } })).status, 200);
});

test('GET /status reports offline without throwing when engine unreachable / unconfigured', async () => {
  const offline = createEngineRoutes({ client: makeClient({ health: async () => { throw new EngineUnavailableError('engine unreachable'); } }) });
  const r1 = await call(offline, { url: '/api/engine/status' });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.online, false);
  assert.equal(r1.json.code, 'engine_offline');

  const unconf = createEngineRoutes({ client: makeClient({ health: async () => ({ status: 'ok', venue: 'binance-perp' }), status: async () => { throw new EngineNotConfiguredError('no secret'); } }) });
  const r2 = await call(unconf, { url: '/api/engine/status' });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.configured, false);
  assert.equal(r2.json.code, 'engine_not_configured');
});

test('GET /status returns health + status when engine is up', async () => {
  const routes = createEngineRoutes({ client: makeClient() });
  const r = await call(routes, { url: '/api/engine/status' });
  assert.equal(r.status, 200);
  assert.equal(r.json.online, true);
  assert.equal(r.json.configured, true);
  assert.equal(r.json.health.venue, 'binance-perp');
  assert.equal(r.json.status.halted, false);
});

test('buildManualSignal validates and emits string prices, LONG/SHORT sides, required stop', () => {
  const now = 1700000000000;
  const base = { venue: 'binance-perp', symbol: 'btc/usdt', side: 'long', entryType: 'limit', entryPrice: 65000.5, stop: 64000, takeProfit: 67000, expiresInMinutes: 30 };
  const r = buildManualSignal(base, { now, makeId: () => 'manual:test' });
  assert.equal(r.signal.id, 'manual:test');
  assert.equal(r.signal.source, 'manual');
  assert.equal(r.signal.symbol, 'BTCUSDT');
  assert.equal(r.signal.side, 'LONG');
  assert.deepEqual(r.signal.entry, { type: 'limit', price: '65000.5' });
  assert.equal(r.signal.stop, '64000');
  assert.equal(r.signal.take_profit, '67000');
  assert.equal(r.signal.created_at, now);
  assert.equal(r.signal.expires_at, now + 30 * 60000);
  assert.equal(typeof r.signal.stop, 'string');
  assert.equal(typeof r.signal.take_profit, 'string');

  const fx = buildManualSignal({ venue: 'oanda', symbol: 'EUR/USD', side: 'SHORT', entryType: 'market', stop: 1.095, takeProfit: 1.08, expiresAt: now + 600000, id: 'manual:fx' }, { now });
  assert.deepEqual(fx.signal.entry, { type: 'market' });
  assert.equal(fx.signal.symbol, 'EUR_USD');
  assert.equal(fx.signal.entry_price, undefined);
  assert.equal(fx.signal.stop, '1.095');
  assert.equal(fx.signal.take_profit, '1.08');
  assert.equal(fx.signal.id, 'manual:fx');

  assert.match(buildManualSignal({ ...base, venue: 'kraken' }, { now }).error, /venue/);
  assert.match(buildManualSignal({ ...base, symbol: '' }, { now }).error, /symbol/);
  assert.match(buildManualSignal({ ...base, side: 'buy' }, { now }).error, /side/);
  assert.match(buildManualSignal({ ...base, stop: '' }, { now }).error, /stop is required/);
  assert.match(buildManualSignal({ ...base, stop: 66000 }, { now }).error, /LONG stop/);
  assert.match(buildManualSignal({ ...base, side: 'SHORT', stop: 64000 }, { now }).error, /SHORT stop/);
  assert.match(buildManualSignal({ ...base, takeProfit: 64000 }, { now }).error, /LONG takeProfit/);
  assert.match(buildManualSignal({ ...base, entryPrice: '' }, { now }).error, /entryPrice/);
  assert.match(buildManualSignal({ ...base, expiresInMinutes: 0 }, { now }).error, /expiresInMinutes/);
  assert.match(buildManualSignal({ ...base, expiresAt: now - 1 }, { now }).error, /expiresAt/);
  assert.match(buildManualSignal({ ...base, entryType: 'stop' }, { now }).error, /entryType/);
});

test('POST /agent-preview runs the shared gate preview and never submits an order', async () => {
  const client = makeClient();
  const routes = createEngineRoutes({ client });
  const h = { 'x-nexus-settings': '1' };
  const sig = { id: 'nexus:ETHUSDT:15m:ema:long:1', source: 'signal-scanner', venue: 'binance-perp', symbol: 'ETHUSDT', side: 'LONG', stop: '90' };
  const res = await call(routes, { url: '/api/engine/agent-preview', method: 'POST', headers: h, body: { signal: sig } });
  assert.equal(res.status, 200);
  assert.equal(res.json.mode, 'shadow');
  assert.equal(res.json.will_send, false);
  assert.deepEqual(client.calls, [['preview', sig]]);
  assert.equal((await call(routes, { url: '/api/engine/agent-preview' })).status, 405);
  assert.equal((await call(routes, { url: '/api/engine/agent-preview', method: 'POST', body: { signal: sig } })).status, 403);
  assert.equal((await call(routes, { url: '/api/engine/agent-preview', method: 'POST', headers: h, body: { signal: 'x' } })).status, 400);
});

test('POST /signal forwards manual ticket to engine, 400 on bad input, 503 when offline', async () => {
  const client = makeClient();
  const routes = createEngineRoutes({ client });
  const h = { 'x-nexus-settings': '1' };
  const ok = await call(routes, { url: '/api/engine/signal', method: 'POST', headers: h, body: { venue: 'binance-perp', symbol: 'ETHUSDT', side: 'LONG', entryType: 'market', stop: 3000 } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.status, 'APPROVED');
  const sent = client.calls.find(c => c[0] === 'submitManual')[1];
  assert.equal(client.calls.some(c => c[0] === 'submit'), false, 'manual tickets must use the dedicated manual key path');
  assert.equal(sent.source, 'manual');
  assert.equal(sent.stop, '3000');
  assert.match(sent.id, /^manual:/);

  const bad = await call(routes, { url: '/api/engine/signal', method: 'POST', headers: h, body: { venue: 'binance-perp', symbol: 'ETHUSDT', side: 'LONG', entryType: 'market', stop: '' } });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /stop/);

  const off = createEngineRoutes({ client: makeClient({ submitManualSignal: async () => { throw new EngineUnavailableError('down'); } }) });
  const r = await call(off, { url: '/api/engine/signal', method: 'POST', headers: h, body: { venue: 'binance-perp', symbol: 'ETHUSDT', side: 'LONG', entryType: 'market', stop: 3000 } });
  assert.equal(r.status, 503);
  assert.equal(r.json.code, 'engine_offline');
});

test('approve, kill, modes, and error mapping', async () => {
  const client = makeClient();
  const routes = createEngineRoutes({ client });
  const h = { 'x-nexus-settings': '1' };

  const a = await call(routes, { url: '/api/engine/approve/manual%3Aabc', method: 'POST', headers: h });
  assert.equal(a.status, 200);
  assert.deepEqual(client.calls.find(c => c[0] === 'approve'), ['approve', 'manual:abc']);

  const k = await call(routes, { url: '/api/engine/kill', method: 'POST', headers: h, body: { reason: 'test kill' } });
  assert.equal(k.status, 200);
  assert.deepEqual(client.calls.find(c => c[0] === 'kill'), ['kill', 'test kill']);

  const mg = await call(routes, { url: '/api/engine/modes' });
  assert.equal(mg.status, 200);
  assert.equal(mg.json.modes.length, 1);

  const mp = await call(routes, { url: '/api/engine/modes', method: 'POST', headers: h, body: { source: 'telegram:*', mode: 'approve-each' } });
  assert.equal(mp.status, 200);
  assert.deepEqual(client.calls.find(c => c[0] === 'setMode').slice(1, 3), ['telegram:*', 'approve_each']);
  const badMode = await call(routes, { url: '/api/engine/modes', method: 'POST', headers: h, body: { source: 'x', mode: 'yolo' } });
  assert.equal(badMode.status, 400);
  const noSource = await call(routes, { url: '/api/engine/modes', method: 'POST', headers: h, body: { mode: 'auto' } });
  assert.equal(noSource.status, 400);

  assert.equal((await call(routes, { url: '/api/engine/nope' })).status, 404);
  assert.equal((await call(routes, { url: '/api/engine/status', method: 'POST', headers: h })).status, 405);
  assert.equal(normalizeMode('auto-small'), 'auto_small');

  const errRoutes = (err) => createEngineRoutes({ client: makeClient({ status: async () => { throw err; }, getModes: async () => { throw err; } }) });
  const auth = await call(errRoutes(new EngineHttpError('bad secret', 401, { error: 'unauthorized' })), { url: '/api/engine/modes' });
  assert.equal(auth.status, 502);
  assert.equal(auth.json.code, 'engine_auth');
  assert.ok(!JSON.stringify(auth.json).includes('bad secret'));
  const nf = await call(errRoutes(new EngineHttpError('missing', 404, {})), { url: '/api/engine/modes' });
  assert.equal(nf.status, 404);
  const cf = await call(errRoutes(new EngineHttpError('exists', 409, {})), { url: '/api/engine/modes' });
  assert.equal(cf.status, 409);
  const br = await call(errRoutes(new EngineHttpError('expired', 400, {})), { url: '/api/engine/modes' });
  assert.equal(br.status, 400);
  const se = await call(errRoutes(new EngineHttpError('boom', 500, {})), { url: '/api/engine/modes' });
  assert.equal(se.status, 502);
  const off = await call(errRoutes(new EngineUnavailableError('down')), { url: '/api/engine/modes' });
  assert.equal(off.status, 503);
  const badJson = await call(routes, { url: '/api/engine/signal', method: 'POST', headers: h, body: '{not json' });
  assert.equal(badJson.status, 400);
});


test('POST /close and /resume forward to the engine and require the settings header', async () => {
  const client = makeClient();
  const routes = createEngineRoutes({ client });
  const H = { 'x-nexus-settings': '1' };
  let r = await call(routes, { url: '/api/engine/close', method: 'POST', body: { symbol: 'BTCUSDT', reason: 'owner /close' } });
  assert.equal(r.status, 403);
  r = await call(routes, { url: '/api/engine/close', method: 'POST', headers: H, body: { symbol: 'BTCUSDT', reason: 'owner /close' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.closed[0], 't1');
  assert.deepEqual(client.calls.at(-1), ['close', 'BTCUSDT', 'owner /close']);
  r = await call(routes, { url: '/api/engine/close', method: 'POST', headers: H, body: {} });
  assert.equal(r.status, 200);
  assert.deepEqual(client.calls.at(-1), ['close', null, 'manual close in dashboard']);
  r = await call(routes, { url: '/api/engine/resume', method: 'POST', headers: H, body: { reason: 'owner /resume' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.halted, false);
  assert.deepEqual(client.calls.at(-1), ['resume', 'owner /resume']);
  r = await call(routes, { url: '/api/engine/close', method: 'GET' });
  assert.equal(r.status, 405);
  r = await call(routes, { url: '/api/engine/resume', method: 'POST', headers: H, body: {} });
  assert.equal(r.status, 200);
  assert.deepEqual(client.calls.at(-1), ['resume', 'owner resumed']);
});

test('POST /close and /resume surface engine conflicts as errors', async () => {
  const conflict = createEngineRoutes({ client: makeClient({
    resume: async () => { throw new EngineHttpError('cannot resume while positions are open', 409, { error: 'cannot resume while positions are open' }); },
  }) });
  const H = { 'x-nexus-settings': '1' };
  const r = await call(conflict, { url: '/api/engine/resume', method: 'POST', headers: H, body: {} });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /cannot resume/);
});

test('POST /api/trades/:id/close and /stop forward manual actions with validation', async () => {
  const calls = [];
  const routes = createEngineRoutes({ client: makeClient({
    closeTrade: async (id, percent, reason) => { calls.push(['closeTrade', id, percent, reason]); return { ok: true, closed_qty: '0.05' }; },
    moveStop: async (id, price, reason) => { calls.push(['moveStop', id, price, reason]); return { ok: true, stop: price }; },
  }) });
  const H = { 'x-nexus-settings': '1' };

  let r = await call(routes, { url: '/api/trades/t1/close', method: 'POST', body: { percent: 50 } });
  assert.equal(r.status, 403, 'requires X-Nexus-Settings');
  assert.equal(calls.length, 0);

  r = await call(routes, { url: '/api/trades/manual%3Aabc/close', method: 'POST', headers: H, body: { percent: 25, reason: 'trim' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.deepEqual(calls.at(-1), ['closeTrade', 'manual:abc', 25, 'trim']);

  r = await call(routes, { url: '/api/trades/t2/close', method: 'POST', headers: H, body: {} });
  assert.equal(r.status, 200);
  assert.deepEqual(calls.at(-1), ['closeTrade', 't2', 100, undefined]);

  for (const percent of [0, -5, 101, 'abc']) {
    const before = calls.length;
    r = await call(routes, { url: '/api/trades/t3/close', method: 'POST', headers: H, body: { percent } });
    assert.equal(r.status, 400, `percent ${percent}`);
    assert.equal(calls.length, before, 'invalid percent is not forwarded');
  }

  r = await call(routes, { url: '/api/trades/t1/stop', method: 'POST', headers: H, body: { price: '65000.5', reason: 'trail' } });
  assert.equal(r.status, 200);
  assert.deepEqual(calls.at(-1), ['moveStop', 't1', '65000.5', 'trail']);

  r = await call(routes, { url: '/api/trades/t1/stop', method: 'POST', headers: H, body: { price: 64000 } });
  assert.equal(r.status, 200);
  assert.deepEqual(calls.at(-1), ['moveStop', 't1', '64000', undefined]);

  for (const price of ['', 'abc', '-1', '0', null]) {
    const before = calls.length;
    r = await call(routes, { url: '/api/trades/t1/stop', method: 'POST', headers: H, body: { price } });
    assert.equal(r.status, 400, `price ${price}`);
    assert.equal(calls.length, before);
  }

  r = await call(routes, { url: '/api/trades/t1/close', method: 'GET' });
  assert.equal(r.status, 405);
  r = await call(routes, { url: '/api/trades/t1/other', method: 'POST', headers: H, body: {} });
  assert.equal(r.status, 404);
  r = await call(routes, { url: '/api/trades/%E0%A4%A/close', method: 'POST', headers: H, body: {} });
  assert.equal(r.status, 400);
  r = await call(routes, { url: '/api/trades/%20/stop', method: 'POST', headers: H, body: { price: '1' } });
  assert.equal(r.status, 400);

  const unsupported = createEngineRoutes({ client: makeClient() });
  r = await call(unsupported, { url: '/api/trades/t1/close', method: 'POST', headers: H, body: {} });
  assert.equal(r.status, 503);
  r = await call(unsupported, { url: '/api/trades/t1/stop', method: 'POST', headers: H, body: { price: '1' } });
  assert.equal(r.status, 503);
});
