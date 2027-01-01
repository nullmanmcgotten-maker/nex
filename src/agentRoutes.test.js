'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAgentRecordStore } = require('./agentRecordStore');
const { createAgentRoutes } = require('./agentRoutes');

function mockReq({ method = 'GET', url = '/api/agents/summary', headers = {}, body = null, peer = '127.0.0.1' } = {}) {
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
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-agentroutes-'));
  const store = createAgentRecordStore({ dataDir: dir });
  const routes = createAgentRoutes({ store });
  const call = async (o) => {
    const req = mockReq(o); const res = mockRes();
    const p = new URL(req.url, 'http://localhost').pathname;
    await routes.handle(req, res, p);
    return res;
  };
  return { store, call, dir };
}
const H = { 'x-nexus-settings': '1' };
const signal = (id, extra = {}) => ({
  id, kind: 'signal', state: 'NEW', type: 'signal',
  symbol: 'BTCUSDT', side: 'long', source: 'manual', setup: 'manual',
  price: 100, entry: 100, stop: 98, targets: [103, 106],
  reasons: ['test'], createdAt: Date.now(), expiresAt: Date.now() + 900_000, ...extra,
});

test('agents routes enforce loopback, host/origin and X-Nexus-Settings guard', async () => {
  const { call } = setup();
  assert.equal((await call({ peer: '10.0.0.4' })).statusCode, 403);
  assert.equal((await call({ headers: { 'x-forwarded-for': '1.2.3.4' } })).statusCode, 403);
  assert.equal((await call({ headers: { host: 'evil.example' } })).statusCode, 403);
  assert.equal((await call({ headers: { origin: 'https://evil.example' } })).statusCode, 403);
  let res = await call({ method: 'POST', url: '/api/agents/records', body: { actor: 'agent1', record: signal('s1') } });
  assert.equal(res.statusCode, 403);
  assert.match(res.json().error, /X-Nexus-Settings/);
  res = await call({ headers: { origin: 'http://localhost:5173' } });
  assert.equal(res.statusCode, 200);
});

test('records create/list/get/advance/annotate/plan over HTTP map error codes', async () => {
  const { call } = setup();
  let res = await call({ method: 'POST', url: '/api/agents/records', headers: H, body: { actor: 'agent1', record: signal('s1') } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().created, true);
  // duplicate create returns 200 with duplicate true
  res = await call({ method: 'POST', url: '/api/agents/records', headers: H, body: { actor: 'agent1', record: signal('s1') } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().duplicate, true);
  // forbidden actor 403
  res = await call({ method: 'POST', url: '/api/agents/records', headers: H, body: { actor: 'agent3', record: signal('s2') } });
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, 'forbidden_actor');
  // list and filters
  res = await call({ url: '/api/agents/records?kind=signal&state=NEW&limit=10' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().records.length, 1);
  res = await call({ url: '/api/agents/records?states=NEW,CARD' });
  assert.equal(res.json().records.length, 1);
  // get
  res = await call({ url: '/api/agents/records/s1' });
  assert.equal(res.json().record.id, 's1');
  res = await call({ url: '/api/agents/records/nope' });
  assert.equal(res.statusCode, 404);
  // annotate by owner
  res = await call({ method: 'POST', url: '/api/agents/records/s1/annotate', headers: H, body: { actor: 'agent1', patch: { signalPost: { messageId: 7 } } } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().record.signalPost.messageId, 7);
  res = await call({ method: 'POST', url: '/api/agents/records/s1/annotate', headers: H, body: { actor: 'agent2', patch: { nope: 1 } } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'nothing_to_update');
  // request plan
  res = await call({ method: 'POST', url: '/api/agents/records/s1/plan', headers: H, body: { actor: 'agent1' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().duplicate, false);
  // advance: forbidden owner, missing reason, invalid transition, then valid
  res = await call({ method: 'POST', url: '/api/agents/records/s1/advance', headers: H, body: { actor: 'agent3', to: 'CARD', reason: 'x' } });
  assert.equal(res.statusCode, 403);
  res = await call({ method: 'POST', url: '/api/agents/records/s1/advance', headers: H, body: { actor: 'agent2', to: 'CARD' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().record.state, 'CARD');
  // Force known-good advance with reason on a fresh record
  await call({ method: 'POST', url: '/api/agents/records', headers: H, body: { actor: 'agent1', record: signal('s3') } });
  res = await call({ method: 'POST', url: '/api/agents/records/s3/advance', headers: H, body: { actor: 'agent2', to: 'BLOCKED' } });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, 'reason_required');
  res = await call({ method: 'POST', url: '/api/agents/records/s3/advance', headers: H, body: { actor: 'agent2', to: 'BLOCKED', reason: 'event' } });
  assert.equal(res.statusCode, 200, res.body);
  res = await call({ method: 'POST', url: '/api/agents/records/s3/advance', headers: H, body: { actor: 'agent2', to: 'CLOSED', reason: 'illegal' } });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().code, 'invalid_transition');
  res = await call({ method: 'GET', url: '/api/agents/records/s3/advance' });
  assert.equal(res.statusCode, 405);
  res = await call({ method: 'GET', url: '/api/agents/unknown' });
  assert.equal(res.statusCode, 404);
});

test('grades, settings, proposals and summary endpoints', async () => {
  const { call } = setup();
  let res = await call({ method: 'POST', url: '/api/agents/records', headers: H, body: { actor: 'agent4', record: { id: 'a1', kind: 'arb', state: 'SHADOW', symbol: 'BTCUSDT', buy: { venue: 'spot', price: 100 }, sell: { venue: 'perp', price: 101 }, observedAt: Date.now() } } });
  assert.equal(res.statusCode, 200, res.body);
  res = await call({ method: 'POST', url: '/api/agents/grades', headers: H, body: { actor: 'agent3', patch: { 'manual||manual': { grade: 'B', n: 30, mean: 0.5 } } } });
  assert.equal(res.statusCode, 200, res.body);
  res = await call({ url: '/api/agents/grades' });
  assert.equal(res.json().grades['manual||manual'].grade, 'B');
  res = await call({ method: 'POST', url: '/api/agents/grades', headers: H, body: { actor: 'agent1', patch: {} } });
  assert.equal(res.statusCode, 403);
  res = await call({ method: 'POST', url: '/api/agents/settings', headers: H, body: { actor: 'agent2', patch: { autoApprove: true } } });
  assert.equal(res.statusCode, 200, res.body);
  res = await call({ url: '/api/agents/settings' });
  assert.equal(res.json().settings.autoApprove, true);
  res = await call({ method: 'POST', url: '/api/agents/settings', headers: H, body: { actor: 'agent1', patch: { autoApprove: false } } });
  assert.equal(res.statusCode, 403);
  res = await call({ method: 'POST', url: '/api/agents/proposals', headers: H, body: { actor: 'agent3', proposal: { id: 'p1', source: 'manual', setup: 'manual', action: 'promote_candidate' } } });
  assert.equal(res.statusCode, 200, res.body);
  res = await call({ url: '/api/agents/proposals?state=PENDING' });
  assert.equal(res.json().proposals.length, 1);
  res = await call({ method: 'POST', url: '/api/agents/proposals/p1/respond', headers: H, body: { actor: 'agent2', decision: 'ACCEPTED' } });
  assert.equal(res.statusCode, 403);
  res = await call({ method: 'POST', url: '/api/agents/proposals/p1/respond', headers: H, body: { actor: 'agent3', decision: 'ACCEPTED' } });
  assert.equal(res.statusCode, 200, res.body);
  res = await call({ method: 'POST', url: '/api/agents/proposals/p1/respond', headers: H, body: { actor: 'agent3', decision: 'DECLINED' } });
  assert.equal(res.statusCode, 409);
  res = await call({ url: '/api/agents/summary' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().counts.total, 1);
  assert.equal(res.json().pendingProposals, 0);
  res = await call({ method: 'POST', url: '/api/agents/summary', headers: H, body: {} });
  assert.equal(res.statusCode, 405);
  res = await call({ method: 'POST', url: '/api/agents/records', headers: H, body: '{bad json' });
  assert.equal(res.statusCode, 400);
});
