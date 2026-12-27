'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { createLive, CONFIRM, RETIRED_MSG } = require('./live');

function dirWithState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-retired-'));
  fs.mkdirSync(path.join(dir, 'live'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'live', 'state.json'), JSON.stringify({ accounts: { p1: { armed: true, dryRun: false } }, events: [] }));
  return dir;
}

test('legacy direct executor is retired: no arm, no process, no kill, no network', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error('network must never be called'); };
  const live = createLive({ paper: { get: () => null }, dataDir: dirWithState(), env: { NEXUS_LIVE: '1', NEXUS_BINANCE_KEY: 'k', NEXUS_BINANCE_SECRET: 's' }, fetchImpl });
  assert.equal(live._retired, true);
  assert.throws(() => live.arm('p1', { confirm: CONFIRM, dryRun: true }), /disabled|Rust engine/i);
  await assert.rejects(() => live.kill(), /disabled|Rust engine/i);
  assert.throws(() => live.reset(), /disabled|Rust engine/i);
  assert.deepEqual(await live.process('p1'), { skipped: RETIRED_MSG, retired: true });
  assert.equal(calls, 0, 'no exchange request is ever made from lab/live.js');
});

test('legacy status is read-only, reports retired and disarms any old accounts', () => {
  const live = createLive({ dataDir: dirWithState(), now: () => 123 });
  const st = live.status();
  assert.equal(st.retired, true);
  assert.equal(st.available, false);
  assert.match(st.halted, /Rust engine/);
  assert.equal(st.accounts.p1.armed, false);
  assert.deepEqual(st.positions, []);
  assert.equal(st.events[0].t, 123);
  assert.equal(live.disarm('p1').disarmed, true);
});

test('legacy module source contains no order endpoints or Binance hosts', () => {
  const text = fs.readFileSync(path.join(__dirname, 'live.js'), 'utf8');
  assert.ok(!/\/fapi\/v1\/order/.test(text));
  assert.ok(!/api\.binance\.com|testnet\.binancefuture\.com/.test(text));
  assert.ok(!/allOpenOrders/.test(text));
});
