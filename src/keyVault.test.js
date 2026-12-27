'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createKeyVault, maskHint } = require('./keyVault');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-vault-')); }

test('keyVault: set/get round-trip, private file permissions, masked hint', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'secrets.json');
  const vault = createKeyVault({ file, env: {} });

  assert.equal(vault.get('fmp.apiKey', 'FMP_API_KEY'), '');
  const out = vault.set('fmp.apiKey', '  secret-key-1234  ');
  assert.equal(out.hint, '••••1234');
  assert.equal(vault.get('fmp.apiKey', 'FMP_API_KEY'), 'secret-key-1234');
  assert.equal(vault.source('fmp.apiKey', 'FMP_API_KEY'), 'file');
  assert.equal(vault.has('fmp.apiKey', 'FMP_API_KEY'), true);

  const stat = fs.statSync(file);
  assert.equal(stat.mode & 0o777, 0o600, 'secrets file must be owner-only');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.keys['fmp.apiKey'], 'secret-key-1234');
});

test('keyVault: environment variable wins over file and is reported as env', () => {
  const file = path.join(tmpDir(), 'secrets.json');
  const vault = createKeyVault({ file, env: { FRED_API_KEY: 'env-fred-key' } });
  vault.set('fred.apiKey', 'file-fred-key');

  assert.equal(vault.get('fred.apiKey', 'FRED_API_KEY'), 'env-fred-key');
  assert.equal(vault.source('fred.apiKey', 'FRED_API_KEY'), 'env');
  const st = vault.fieldStatus('fred.apiKey', 'FRED_API_KEY');
  assert.equal(st.configured, true);
  assert.equal(st.source, 'env');
  assert.equal(st.envManaged, true);
  assert.equal(st.hint, '••••-key');
  assert.ok(!JSON.stringify(st).includes('env-fred-key'), 'status must never contain the secret');
});

test('keyVault: fieldStatus for file key never leaks the raw value', () => {
  const file = path.join(tmpDir(), 'secrets.json');
  const vault = createKeyVault({ file, env: {} });
  const secret = 'super-secret-abcdef';
  vault.set('twelvedata.apiKey', secret);
  const st = vault.fieldStatus('twelvedata.apiKey', 'TWELVEDATA_API_KEY');
  assert.equal(st.configured, true);
  assert.equal(st.source, 'file');
  assert.equal(st.hint, maskHint(secret));
  assert.ok(!JSON.stringify(st).includes(secret));
});

test('keyVault: rejects empty, oversized and control-character values', () => {
  const vault = createKeyVault({ file: path.join(tmpDir(), 'secrets.json'), env: {} });
  assert.throws(() => vault.set('k', '   '), /empty/i);
  assert.throws(() => vault.set('k', 'a'.repeat(2000)), /too long/i);
  assert.throws(() => vault.set('k', 'abc\ndef'), /invalid/i);
  assert.throws(() => vault.set('k', 123), /string/i);
});

test('keyVault: remove deletes file key and returns false when absent', () => {
  const vault = createKeyVault({ file: path.join(tmpDir(), 'secrets.json'), env: {} });
  vault.set('x.y', 'value');
  assert.equal(vault.remove('x.y'), true);
  assert.equal(vault.get('x.y'), '');
  assert.equal(vault.remove('x.y'), false);
});

test('keyVault: maskHint masks short keys completely', () => {
  assert.equal(maskHint('abc'), '••••');
  assert.equal(maskHint('abcd'), '••••');
  assert.equal(maskHint('abcde'), '••••bcde');
  assert.equal(maskHint(''), '');
});
