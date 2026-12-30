'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readRejects } = require('./hubRoutes');

test('readRejects returns newest reject rows first and skips corrupt lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rejects-'));
  const file = path.join(dir, 'rejects.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ at: 1, pair: 'BTC/USDT', reason: 'stop_missing' }),
    'not json',
    '',
    JSON.stringify({ at: 2, pair: 'ETH/USDT', reason: 'reward_to_risk_below_min' }),
  ].join('\n'));
  const rows = readRejects(file, 10);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].reason, 'reward_to_risk_below_min');
  assert.equal(rows[1].reason, 'stop_missing');
  assert.deepEqual(readRejects(path.join(dir, 'missing.jsonl')), []);
});
