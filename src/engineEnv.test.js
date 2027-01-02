'use strict';
const test = require('node:test'), assert = require('node:assert');
const { executionBaseUrl } = require('./engineEnv');
test('missing config means testnet, and unknown override hosts are ignored', () => {
  assert.strictEqual(executionBaseUrl('/nonexistent', { NEXUS_BINANCE_BASE: 'https://evil.example' }), 'https://testnet.binancefuture.com');
  assert.strictEqual(executionBaseUrl('/nonexistent', { NEXUS_BINANCE_BASE: 'https://demo-fapi.binance.com' }), 'https://demo-fapi.binance.com');
});
