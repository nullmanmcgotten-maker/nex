'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createEngineClient, normalizeBaseUrl, EngineUnavailableError, EngineNotConfiguredError, EngineHttpError,
} = require('./engineClient');

function vaultDir(secret) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engclient-'));
  if (secret !== undefined) fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify({ version: 1, keys: { engineSecret: secret } }));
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
    seen.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined, secret: init.headers['X-Nexus-Secret'] });
    return { ok: true, status: 200, text: async () => '{}' };
  };
  const c = createEngineClient({ env: { NEXUS_ENGINE_SECRET: 'sec' }, baseUrl: 'http://127.0.0.1:8787', fetchImpl });
  await c.submitSignal({ id: 's1', source: 'manual', venue: 'binance-perp', symbol: 'BTCUSDT', side: 'LONG', entry: { type: 'market' }, stop: '1', created_at: 1, expires_at: 2 });
  await c.approve('manual:abc/def');
  await c.kill('stop now');
  await c.setMode('telegram:*', 'shadow', 'operator');
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].url, 'http://127.0.0.1:8787/signals');
  assert.equal(seen[0].body.id, 's1');
  assert.equal(seen[0].secret, 'sec');
  assert.equal(seen[1].url, 'http://127.0.0.1:8787/approve/manual%3Aabc%2Fdef');
  assert.deepEqual(seen[2].body, { reason: 'stop now' });
  assert.deepEqual(seen[3].body, { source: 'telegram:*', mode: 'shadow', reason: 'operator' });
});
