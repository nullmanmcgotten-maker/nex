'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionStore } = require('./sessionStore');
const { createSessionRoutes } = require('./sessionRoutes');

function ramp(n = 80, start = 100, step = 0.2) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = start + i * step; const c = o + step;
    out.push({ t: i * 60000, o, h: c + 0.2, l: o - 0.2, c, v: 100 });
  }
  return out;
}
const CANDLES = ramp();

function mockReq({ method = 'GET', url = '/api/sessions', headers = {}, body = null, peer = '127.0.0.1' } = {}) {
  const req = new EventEmitter();
  req.method = method; req.url = url;
  req.headers = { host: 'localhost:3000', ...headers };
  req.socket = { remoteAddress: peer }; req.destroy = () => {};
  if (body !== null) setImmediate(() => { req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))); req.emit('end'); });
  else if (method !== 'GET' && method !== 'HEAD') setImmediate(() => req.emit('end'));
  return req;
}
function mockRes() {
  return {
    statusCode: 0, headers: {}, body: '', headersSent: false, writableEnded: false,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; this.headersSent = true; },
    end(chunk) { this.body = chunk ? String(chunk) : ''; this.writableEnded = true; },
    json() { return JSON.parse(this.body); },
  };
}
function setup(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-sessroutes-'));
  let t = 1700000000000;
  const store = createSessionStore({
    dataDir: dir, now: () => t, getCandles: async () => CANDLES,
    autoEligibility: opts.autoEligibility,
  });
  const routes = createSessionRoutes({ sessions: store });
  const call = async (o) => {
    const req = mockReq(o); const res = mockRes();
    const p = new URL(req.url, 'http://localhost').pathname;
    await routes.handle(req, res, p);
    return res;
  };
  return { store, call, advance: ms => { t += ms; } };
}
const CFG = { strategy: 'lab:ema_cross_simple', symbol: 'SOLUSDT', timeframe: '15m', durationMinutes: 30, mode: 'paper', riskPct: 0.25, leverage: 2, equity: 1000, maxTrades: 5, maxSessionLossPct: 1 };

test('session routes enforce the loopback/settings guard', async () => {
  const { call } = setup();
  let res = await call({ url: '/api/sessions', peer: '10.0.0.2' });
  assert.equal(res.statusCode, 403);
  res = await call({ url: '/api/sessions', headers: { 'x-forwarded-for': '1.2.3.4' } });
  assert.equal(res.statusCode, 403);
  res = await call({ method: 'POST', url: '/api/sessions', body: CFG });
  assert.equal(res.statusCode, 403);
  assert.match(res.json().error, /X-Nexus-Settings/);
});

test('create, list, get, pause, resume, stop and close-all through routes', async () => {
  const { call, advance } = setup();
  const H = { 'x-nexus-settings': '1' };
  let res = await call({ method: 'POST', url: '/api/sessions', headers: H, body: CFG });
  assert.equal(res.statusCode, 200, res.body);
  const id = res.json().session.id;
  assert.equal(res.json().session.status, 'running');

  res = await call({ url: '/api/sessions' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().sessions.length, 1);

  res = await call({ url: `/api/sessions/${id}` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().session.id, id);

  res = await call({ method: 'POST', url: `/api/sessions/${id}/pause`, headers: H });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().session.status, 'paused');

  advance(30000);
  res = await call({ method: 'POST', url: `/api/sessions/${id}/resume`, headers: H });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().session.status, 'running');

  res = await call({ method: 'POST', url: `/api/sessions/${id}/stop`, headers: H, body: { closeAll: false } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().session.status, 'ended');

  // New session and close-all action.
  res = await call({ method: 'POST', url: '/api/sessions', headers: H, body: CFG });
  const id2 = res.json().session.id;
  res = await call({ method: 'POST', url: `/api/sessions/${id2}/close-all`, headers: H, body: {} });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().session.status, 'ended');
  assert.equal(res.json().session.endReason, 'stopped_close_all');

  res = await call({ url: '/api/sessions/missing' });
  assert.equal(res.statusCode, 404);

  res = await call({ method: 'POST', url: '/api/sessions', headers: H, body: { ...CFG, mode: 'auto' } });
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, 'auto_not_eligible');

  res = await call({ url: '/api/sessions/eligibility?strategy=ema_cross_simple' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ok, true);
  assert.equal(typeof res.json().eligible, 'boolean');
});

test('tick route advances a session and ended sessions reject writes with 409 semantics', async () => {
  const { call } = setup();
  const H = { 'x-nexus-settings': '1' };
  const created = await call({ method: 'POST', url: '/api/sessions', headers: H, body: CFG });
  const id = created.json().session.id;
  let res = await call({ method: 'POST', url: `/api/sessions/${id}/tick`, headers: H, body: { now: 1700000000000 + 31 * 60000 } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().session.status, 'ended');
  assert.equal(res.json().session.endReason, 'time');
  res = await call({ method: 'POST', url: `/api/sessions/${id}/resume`, headers: H });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().code, 'ended');
});
