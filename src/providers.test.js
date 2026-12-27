'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { PROVIDERS, NEEDS, BY_ID, getProvider, fieldKey, providerStatus, providerInfo } = require('./providers');
const { createKeyVault } = require('./keyVault');

function freshVault(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-prov-'));
  return createKeyVault({ file: path.join(dir, 'secrets.json'), env });
}

test('providers: every provider id is unique and every chain entry exists', () => {
  const ids = PROVIDERS.map(p => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const need of NEEDS) {
    assert.ok(need.chain.length >= 1, `${need.id} chain should list at least one provider`);
    for (const id of need.chain) assert.ok(BY_ID[id], `${need.id} references unknown provider ${id}`);
  }
});

test('providers: each provider field maps to a unique env var and field key', () => {
  const keys = new Set();
  const envs = new Set();
  for (const p of PROVIDERS) {
    for (const f of p.fields) {
      const k = fieldKey(p.id, f.key);
      assert.ok(!keys.has(k), `duplicate key ${k}`);
      keys.add(k);
      assert.ok(f.env && !envs.has(f.env), `duplicate env ${f.env}`);
      envs.add(f.env);
    }
  }
});

test('providers: keyless provider is always configured; key fields absent => not-set', () => {
  const vault = freshVault();
  const yahoo = providerStatus(getProvider('yahoo'), vault);
  assert.equal(yahoo.configured, true);
  assert.equal(yahoo.status, 'keyless');
  assert.equal(yahoo.enhanced, false);

  const fmp = providerStatus(getProvider('fmp'), vault);
  assert.equal(fmp.configured, false);
  assert.equal(fmp.status, 'not-set');

  // CoinGecko works keyless but supports an optional Demo key.
  const cg = providerStatus(getProvider('coingecko'), vault);
  assert.equal(cg.configured, true);
  assert.equal(cg.status, 'keyless');
  assert.equal(cg.fields[0].required, false);
});

test('providers: multi-field provider reports partial, then configured, without leaking values', () => {
  const vault = freshVault();
  const alpaca = getProvider('alpaca');
  vault.set(fieldKey('alpaca', 'keyId'), 'AKIAEXAMPLEKEY');
  let st = providerStatus(alpaca, vault);
  assert.equal(st.configured, false);
  assert.equal(st.status, 'partial');
  assert.equal(st.fields.find(f => f.key === 'keyId').configured, true);
  assert.equal(st.fields.find(f => f.key === 'secretKey').configured, false);

  vault.set(fieldKey('alpaca', 'secretKey'), 'very-secret-value-9999');
  st = providerStatus(alpaca, vault);
  assert.equal(st.configured, true);
  assert.equal(st.status, 'configured');
  const json = JSON.stringify(st);
  assert.ok(!json.includes('very-secret-value-9999'));
  assert.ok(!json.includes('AKIAEXAMPLEKEY'));
  assert.ok(json.includes('9999'), 'hint shows last four characters');
});

test('providers: environment variables configure a provider and mark it envManaged', () => {
  const vault = freshVault({ FRED_API_KEY: 'abcdef123456' });
  const st = providerStatus(getProvider('fred'), vault);
  assert.equal(st.configured, true);
  assert.equal(st.status, 'configured');
  assert.equal(st.fields[0].source, 'env');
  assert.equal(st.fields[0].envManaged, true);
  assert.equal(st.fields[0].hint, '••••3456');
});

test('providers: providerInfo omits private fields such as test functions', () => {
  const info = providerInfo(getProvider('fmp'));
  assert.equal(info.id, 'fmp');
  assert.ok(info.terms && info.terms.label);
  assert.ok(info.limits);
  assert.equal(info.fields, undefined);
});
