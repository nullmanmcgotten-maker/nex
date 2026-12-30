'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPlanStore } = require('./planStore');
const { createPlanRoutes, collectSettings, signalFromBody } = require('./planRoutes');

function ramp(n = 80, start = 100, step = 0.2) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = start + i * step;
    const c = o + step;
    out.push({ t: i * 60000, o, h: c + 0.2, l: o - 0.2, c, v: 100 });
  }
  return out;
}

function mockReq({ method = 'GET', url = '/api/plans', headers = {}, body = null, peer = '127.0.0.1' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: 'localhost:3000', ...headers };
  req.socket = { remoteAddress: peer };
  req.destroy = () => {};
  if (body !== null) {
    setImmediate(() => {
      req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
      req.emit('end');
    });
  } else if (method !== 'GET' && method !== 'HEAD') {
    setImmediate(() => req.emit('end'));
  }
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-planroutes-'));
  const submitted = [];
  const previewed = [];
  const engine = opts.engine || {
    async previewSignal(sig) {
      previewed.push(sig);
      return {
        id: sig.id, source: sig.source, symbol: sig.symbol, mode: 'auto', will_send: true, ok: true,
        qty: '0.4', notional_usd: '40', risk_usd: '5', entry_ref: '116', stop_distance: '10',
        equity: '1000', risk_pct: '0.5', leverage: '0.04', code: null, reason: null, rule: null,
      };
    },
    async submitSignal(sig) { submitted.push(sig); return { id: sig.id, status: 'PROTECTED', reason: null, qty: '0.4', duplicate: false }; },
    async submitManualSignal(sig) { submitted.push({ ...sig, manual: true }); return { id: sig.id, status: 'PROTECTED', reason: null, qty: '0.4', duplicate: false }; },
    async approve(id) { return { id, status: 'PROTECTED' }; },
  };
  const plans = createPlanStore({
    dataDir: dir, engine,
    priceProvider: opts.priceProvider || (async () => 116),
    now: opts.now || (() => 1700000000000),
  });
  const routes = createPlanRoutes({
    plans,
    getCandles: opts.getCandles || (async () => ramp()),
  });
  const call = async (reqOpts) => {
    const req = mockReq(reqOpts);
    const res = mockRes();
    const p = new URL(req.url, 'http://localhost').pathname;
    await routes.handle(req, res, p);
    return res;
  };
  return { plans, submitted, previewed, call, dir };
}

const CREATE_BODY = {
  symbol: 'BTCUSDT', side: 'long', source: 'trade-signals', timeframe: '1h',
  price: 116, reasons: ['EMA cross'],
  equity: 1000, riskPct: 0.5, leverage: 2, stepSize: 0.001, minNotional: 5,
};

test('guard blocks non-loopback, proxies, bad host/origin and missing settings header on writes', async () => {
  const { call } = setup();
  let res = await call({ url: '/api/plans', peer: '192.168.1.5' });
  assert.equal(res.statusCode, 403);
  res = await call({ url: '/api/plans', headers: { 'x-forwarded-for': '1.2.3.4' } });
  assert.equal(res.statusCode, 403);
  res = await call({ url: '/api/plans', headers: { host: 'evil.com' } });
  assert.equal(res.statusCode, 403);
  res = await call({ url: '/api/plans', headers: { origin: 'https://evil.com' } });
  assert.equal(res.statusCode, 403);
  res = await call({ method: 'POST', url: '/api/plans', body: CREATE_BODY });
  assert.equal(res.statusCode, 403);
  assert.match(res.json().error, /X-Nexus-Settings/);
});

test('POST /api/plans creates a plan using fetched candles and GET lists it', async () => {
  let fetched = null;
  const { call } = setup({ getCandles: async (sym, tf) => { fetched = { sym, tf }; return ramp(); } });
  const res = await call({
    method: 'POST', url: '/api/plans',
    headers: { 'x-nexus-settings': '1' }, body: CREATE_BODY,
  });
  assert.equal(res.statusCode, 200, res.body);
  const j = res.json();
  assert.equal(j.ok, true);
  assert.equal(j.plan.status, 'pending');
  assert.equal(j.plan.symbol, 'BTCUSDT');
  assert.equal(j.plan.side, 'long');
  assert.equal(j.plan.balance, 1000);
  assert.deepEqual(fetched, { sym: 'BTCUSDT', tf: '1h' });

  const list = await call({ url: '/api/plans?status=pending&limit=10' });
  assert.equal(list.statusCode, 200);
  const lj = list.json();
  assert.equal(lj.plans.length, 1);
  assert.equal(lj.plans[0].id, j.plan.id);

  const one = await call({ url: `/api/plans/${j.plan.id}` });
  assert.equal(one.statusCode, 200);
  assert.equal(one.json().plan.id, j.plan.id);

  const missing = await call({ url: '/api/plans/pl_nope' });
  assert.equal(missing.statusCode, 404);
});

test('POST validation failure returns 400 and no candles returns 400', async () => {
  const { call } = setup();
  let res = await call({
    method: 'POST', url: '/api/plans', headers: { 'x-nexus-settings': '1' },
    body: { ...CREATE_BODY, side: 'flat' },
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'bad_side');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-planroutes-noc-'));
  const plans = createPlanStore({ dataDir: dir, now: () => 1700000000000 });
  const routes = createPlanRoutes({ plans });
  const req = mockReq({ method: 'POST', url: '/api/plans', headers: { 'x-nexus-settings': '1' }, body: CREATE_BODY });
  const out = mockRes();
  await routes.handle(req, out, '/api/plans');
  assert.equal(out.statusCode, 400);
  assert.equal(out.json().code, 'no_candles');
});

test('patching a pending plan recalculates it and invalid edits are rejected', async () => {
  const { call } = setup();
  const created = (await call({ method: 'POST', url: '/api/plans', headers: { 'x-nexus-settings': '1' }, body: CREATE_BODY })).json();
  const id = created.plan.id;
  let res = await call({
    method: 'PATCH', url: `/api/plans/${id}`,
    headers: { 'x-nexus-settings': '1' },
    body: { trailEnabled: false, takeProfitPrice: 122, settings: { riskPct: 1 } },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().plan.trailEnabled, false);
  assert.equal(res.json().plan.targets.length, 1);
  assert.ok(res.json().plan.qty > created.plan.qty);

  res = await call({
    method: 'PATCH', url: `/api/plans/${id}`,
    headers: { 'x-nexus-settings': '1' }, body: { stop: 200 },
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'stop_wrong_side');
});

test('approve aliases submit once and reject blocks approval', async () => {
  const { call, submitted } = setup();
  const mk = async () => (await call({ method: 'POST', url: '/api/plans', headers: { 'x-nexus-settings': '1' }, body: CREATE_BODY })).json().plan.id;
  const id1 = await mk();
  let res = await call({ method: 'POST', url: `/api/approve/${id1}`, headers: { 'x-nexus-settings': '1' }, body: {} });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].id, id1);
  const again = await call({ method: 'POST', url: `/api/plans/${id1}/approve`, headers: { 'x-nexus-settings': '1' }, body: {} });
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().code, 'already_acted');
  assert.equal(submitted.length, 1);

  const id2 = await mk();
  res = await call({ method: 'POST', url: `/api/reject/${id2}`, headers: { 'x-nexus-settings': '1' }, body: {} });
  assert.equal(res.statusCode, 200);
  const after = await call({ method: 'POST', url: `/api/plans/${id2}/approve`, headers: { 'x-nexus-settings': '1' }, body: {} });
  assert.equal(after.statusCode, 409);
  assert.equal(submitted.length, 1);
});

test('price moved returns 409 with needsConfirm and confirmPriceMove approves', async () => {
  let price = 100;
  const { call, submitted } = setup({ priceProvider: async () => price });
  const created = (await call({
    method: 'POST', url: '/api/plans', headers: { 'x-nexus-settings': '1' },
    body: { ...CREATE_BODY, settings: { equity: 1000, riskPct: 0.5, leverage: 2, stepSize: 0.001, stopPrice: 104, tp1Price: 128, tp2Price: 141, ignoreLevels: true } },
  })).json();
  price = 120;
  let res = await call({ method: 'POST', url: `/api/plans/${created.plan.id}/approve`, headers: { 'x-nexus-settings': '1' }, body: {} });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().code, 'price_moved');
  assert.equal(res.json().needsConfirm, true);
  assert.equal(submitted.length, 0);
  res = await call({ method: 'POST', url: `/api/plans/${created.plan.id}/approve`, headers: { 'x-nexus-settings': '1' }, body: { confirmPriceMove: true } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(submitted.length, 1);
});

test('expired plan approve returns 409 and method/route errors are handled', async () => {
  let clock = 1700000000000;
  const { call, submitted } = setup({ now: () => clock });
  const created = (await call({
    method: 'POST', url: '/api/plans', headers: { 'x-nexus-settings': '1' },
    body: { ...CREATE_BODY, expirySeconds: 60 },
  })).json();
  clock += 61_000;
  const res = await call({ method: 'POST', url: `/api/approve/${created.plan.id}`, headers: { 'x-nexus-settings': '1' }, body: {} });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().code, 'expired');
  assert.equal(submitted.length, 0);

  const m = await call({ method: 'DELETE', url: '/api/plans', headers: { 'x-nexus-settings': '1' } });
  assert.equal(m.statusCode, 405);
  const bad = await call({ url: '/api/plans/nope/x' });
  assert.equal(bad.statusCode, 404);
  const badJson = await call({ method: 'POST', url: '/api/plans', headers: { 'x-nexus-settings': '1' }, body: '{broken' });
  assert.equal(badJson.statusCode, 400);
});

test('POST /api/plans/:id/preview refreshes engine preview and validates route/method', async () => {
  const { call, previewed } = setup();
  const created = (await call({
    method: 'POST', url: '/api/plans', headers: { 'x-nexus-settings': '1' }, body: CREATE_BODY,
  })).json();
  assert.equal(created.plan.enginePreview.ok, true);
  assert.equal(created.plan.enginePreview.qty, '0.4');
  const before = previewed.length;
  let res = await call({
    method: 'POST', url: `/api/plans/${created.plan.id}/preview`,
    headers: { 'x-nexus-settings': '1' }, body: {},
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().ok, true);
  assert.equal(res.json().plan.enginePreview.qty, '0.4');
  assert.equal(previewed.length, before + 1);

  res = await call({
    method: 'POST', url: `/api/plans/${created.plan.id}/preview`, body: {},
  });
  assert.equal(res.statusCode, 403, 'missing settings header blocks write');
  res = await call({
    method: 'GET', url: `/api/plans/${created.plan.id}/preview`,
    headers: { 'x-nexus-settings': '1' },
  });
  assert.equal(res.statusCode, 405, 'preview route only allows POST');

  const missing = await call({
    method: 'POST', url: '/api/plans/nope/preview',
    headers: { 'x-nexus-settings': '1' }, body: {},
  });
  assert.equal(missing.statusCode, 404);
});

test('collectSettings and signalFromBody accept top-level or nested form', () => {
  assert.deepEqual(collectSettings({ equity: 500, settings: { riskPct: 1 } }), { riskPct: 1, equity: 500 });
  assert.deepEqual(signalFromBody({ symbol: 'ETHUSDT', side: 'short', price: 10 }), {
    id: undefined, symbol: 'ETHUSDT', side: 'short', source: 'trade-signals', timeframe: '1h', reasons: [], price: 10,
  });
  const custom = { id: 'x' };
  assert.equal(signalFromBody({ signal: custom }).id, 'x');
});
