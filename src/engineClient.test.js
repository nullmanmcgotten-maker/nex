'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createEngineClient, normalizeBaseUrl, EngineUnavailableError, EngineNotConfiguredError, EngineHttpError,
} = require('./engineClient');

function vaultDir(secret, manualSecret) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engclient-'));
  if (secret !== undefined || manualSecret !== undefined) {
    const keys = {};
    if (secret !== undefined) keys.engineSecret = secret;
    if (manualSecret !== undefined) keys.manualSecret = manualSecret;
    fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify({ version: 1, keys }));
  }
  return dir;
}

test('normalizeBaseUrl accepts loopback only and rejects external hosts, creds, query', () => {
  assert.equal(normalizeBaseUrl('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');
  assert.equal(normalizeBaseUrl('http://localhost:8787'), 'http://localhost:8787');
  assert.equal(normalizeBaseUrl(''), 'http://127.0.0.1:8787');
  assert.throws(() => normalizeBaseUrl('http://10.0.0.5:8787'), /loopback/);
  assert.throws(() => normalizeBaseUrl('http://example.com:8787'), /loopback/);
  assert.throws(() => normalizeBaseUrl('ftp://127.0.0.1:8787'), /http/);
  assert.throws(() => normalizeBaseUrl('http://user:pass@127.0.0.1:8787'), /credentials/);
  assert.throws(() => normalizeBaseUrl('http://127.0.0.1:8787/?x=1'), /query/);
});

test('secret resolution: env wins over vault; vault read from NEXUS_DATA/secrets.json', () => {
  const dir = vaultDir('vault-secret-123');
  const env = { NEXUS_ENGINE_SECRET: 'env-secret-456', NEXUS_DATA: dir };
  const c = createEngineClient({ env, dataDir: dir, fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }) });
  assert.equal(c.getSecret(), 'env-secret-456');
  assert.equal(c.isConfigured(), true);
  const c2 = createEngineClient({ env: { NEXUS_DATA: dir }, dataDir: dir, fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }) });
  assert.equal(c2.getSecret(), 'vault-secret-123');
  const c3 = createEngineClient({ env: {}, dataDir: vaultDir(), fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }) });
  assert.equal(c3.isConfigured(), false);
});

test('health is unauthenticated, other calls send X-Nexus-Secret and never leak it in errors', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/health')) return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ok', venue: 'binance-perp', halted: false }) };
    if (url.includes('/kill')) return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'unauthorized' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'ok' }) };
  };
  const c = createEngineClient({ env: { NEXUS_ENGINE_SECRET: 's3cr3t-value' }, fetchImpl });
  const h = await c.health();
  assert.equal(h.venue, 'binance-perp');
  assert.equal(calls[0].init.headers['X-Nexus-Secret'], undefined, 'health must not send the secret');
  await c.status();
  assert.equal(calls[1].init.headers['X-Nexus-Secret'], 's3cr3t-value');
  await assert.rejects(() => c.kill('x'), (e) => {
    assert.ok(e instanceof EngineHttpError);
    assert.equal(e.status, 401);
    assert.ok(!JSON.stringify({ message: e.message, body: e.body }).includes('s3cr3t-value'));
    return true;
  });
});

test('missing secret raises EngineNotConfiguredError before any network call', async () => {
  let called = 0;
  const c = createEngineClient({ env: {}, dataDir: vaultDir(), fetchImpl: async () => { called++; throw new Error('no'); } });
  await assert.rejects(() => c.status(), (e) => e instanceof EngineNotConfiguredError && e.code === 'engine_not_configured');
  assert.equal(called, 0);
});

test('unreachable engine or timeout becomes EngineUnavailableError', async () => {
  let c = createEngineClient({ env: { NEXUS_ENGINE_SECRET: 'x' }, fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); } });
  await assert.rejects(() => c.status(), (e) => e instanceof EngineUnavailableError && /unreachable/.test(e.message));
  c = createEngineClient({ env: { NEXUS_ENGINE_SECRET: 'x' }, timeoutMs: 20, fetchImpl: (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
  }) });
  await assert.rejects(() => c.status(), (e) => e instanceof EngineUnavailableError && /did not answer/.test(e.message));
});

test('endpoint helpers build the right method, path, and body', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined, secret: init.headers['X-Nexus-Secret'], manualSecret: init.headers['X-Nexus-Manual-Secret'] });
    return { ok: true, status: 200, text: async () => '{}' };
  };
  const c = createEngineClient({ env: { NEXUS_ENGINE_SECRET: 'sec', NEXUS_MANUAL_SECRET: 'man' }, baseUrl: 'http://127.0.0.1:8787', fetchImpl });
  await c.submitSignal({ id: 's1', source: 'strategy:x', venue: 'binance-perp', symbol: 'BTCUSDT', side: 'LONG', entry: { type: 'market' }, stop: '1', created_at: 1, expires_at: 2 });
  await c.submitManualSignal({ id: 'm1', source: 'manual', venue: 'binance-perp', symbol: 'BTCUSDT', side: 'LONG', entry: { type: 'market' }, stop: '1', created_at: 1, expires_at: 2 });
  await c.previewSignal({ id: 'p1', source: 'strategy:x', venue: 'binance-perp', symbol: 'BTCUSDT', side: 'LONG', entry: { type: 'market' }, stop: '1', created_at: 1, expires_at: 2 });
  await c.previewSignal({ id: 'p2', source: 'manual:desk', venue: 'binance-perp', symbol: 'BTCUSDT', side: 'LONG', entry: { type: 'market' }, stop: '1', created_at: 1, expires_at: 2 });
  await c.approve('manual:abc/def');
  await c.kill('stop now');
  await c.setMode('telegram:*', 'shadow', 'operator');
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].url, 'http://127.0.0.1:8787/signals');
  assert.equal(seen[0].body.id, 's1');
  assert.equal(seen[0].secret, 'sec');
  assert.equal(seen[1].body.id, 'm1');
  assert.equal(seen[1].secret, undefined, 'manual call must not send the general engine key');
  assert.equal(seen[1].manualSecret, 'man');
  assert.equal(seen[2].url, 'http://127.0.0.1:8787/preview');
  assert.equal(seen[2].method, 'POST');
  assert.equal(seen[2].secret, 'sec');
  assert.equal(seen[2].manualSecret, undefined);
  assert.equal(seen[2].body.id, 'p1');
  assert.equal(seen[3].url, 'http://127.0.0.1:8787/preview');
  assert.equal(seen[3].secret, undefined, 'manual preview must not send the general engine key');
  assert.equal(seen[3].manualSecret, 'man');
  assert.equal(seen[4].url, 'http://127.0.0.1:8787/approve/manual%3Aabc%2Fdef');
  assert.deepEqual(seen[5].body, { reason: 'stop now' });
  assert.deepEqual(seen[6].body, { source: 'telegram:*', mode: 'shadow', reason: 'operator' });
});

test('close and resume helpers post symbol/reason and are authorized with the engine secret', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined, secret: init.headers['X-Nexus-Secret'] });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, closed: [] }) };
  };
  const c = createEngineClient({ env: { NEXUS_ENGINE_SECRET: 'eng' }, baseUrl: 'http://127.0.0.1:8787', fetchImpl });
  await c.close('BTCUSDT', 'owner /close');
  await c.close(null, null);
  await c.resume('owner /resume');
  await c.resume(null);
  assert.deepEqual(seen[0], { url: 'http://127.0.0.1:8787/close', method: 'POST', body: { symbol: 'BTCUSDT', reason: 'owner /close' }, secret: 'eng' });
  assert.deepEqual(seen[1], { url: 'http://127.0.0.1:8787/close', method: 'POST', body: {}, secret: 'eng' });
  assert.deepEqual(seen[2], { url: 'http://127.0.0.1:8787/resume', method: 'POST', body: { reason: 'owner /resume' }, secret: 'eng' });
  assert.deepEqual(seen[3], { url: 'http://127.0.0.1:8787/resume', method: 'POST', body: {}, secret: 'eng' });
});

test('manual orders use the separate manual key from env or vault, never the engine key', async () => {
  const dir = vaultDir('eng-vault', 'man-vault');
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers });
    return { ok: true, status: 200, text: async () => '{}' };
  };
  const c = createEngineClient({ env: { NEXUS_DATA: dir }, dataDir: dir, fetchImpl });
  assert.equal(c.getSecret(), 'eng-vault');
  assert.equal(c.getManualSecret(), 'man-vault');
  await c.submitManualSignal({ id: 'manual:1', source: 'manual', venue: 'binance-perp', symbol: 'BTCUSDT', side: 'LONG', entry: { type: 'market' }, stop: '1', created_at: 1, expires_at: 2 });
  assert.equal(seen[0].headers['X-Nexus-Manual-Secret'], 'man-vault');
  assert.equal(seen[0].headers['X-Nexus-Secret'], undefined);
  // Env overrides vault for the manual key too.
  const c2 = createEngineClient({ env: { NEXUS_DATA: dir, NEXUS_MANUAL_SECRET: 'man-env' }, dataDir: dir, fetchImpl });
  assert.equal(c2.getManualSecret(), 'man-env');
  // Missing manual key fails before any network call, with a helpful error that never leaks a secret.
  let called = 0;
  const c3 = createEngineClient({ env: {}, dataDir: vaultDir('eng-only'), fetchImpl: async () => { called++; throw new Error('no'); } });
  assert.equal(c3.isManualConfigured(), false);
  await assert.rejects(() => c3.submitManualSignal({ id: 'manual:2', source: 'manual' }), (e) => {
    assert.ok(e instanceof EngineNotConfiguredError);
    assert.equal(e.code, 'engine_not_configured');
    assert.match(e.message, /manualSecret|NEXUS_MANUAL_SECRET/);
    return true;
  });
  assert.equal(called, 0);
});


test('previewSignal requires the manual key for manual sources and the engine key otherwise', async () => {
  const dir = vaultDir('eng-only');
  let called = 0;
  const c = createEngineClient({ env: { NEXUS_DATA: dir }, dataDir: dir, fetchImpl: async () => { called++; return { ok: true, status: 200, text: async () => '{}' }; } });
  await assert.rejects(() => c.previewSignal({ source: 'manual', id: 'x' }), (e) => e instanceof EngineNotConfiguredError && /manualSecret|NEXUS_MANUAL_SECRET/.test(e.message));
  assert.equal(called, 0);
  await c.previewSignal({ source: 'strategy:x', id: 'y' });
  assert.equal(called, 1);
});
