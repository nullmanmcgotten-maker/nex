'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLiquidationTracker, parseForceOrders } = require('./liquidationTracker');

const HOUR = 3_600_000;

test('forceOrder parsing accepts single event, arrays and JSON strings', () => {
  const ev = { e: 'forceOrder', o: { s: 'SOLUSDT', S: 'SELL', z: '10', ap: '100' } };
  assert.equal(parseForceOrders(ev).length, 1);
  assert.equal(parseForceOrders(JSON.stringify([ev, ev])).length, 2);
  assert.deepEqual(parseForceOrders('not json'), []);
});

test('tracker buckets SELL fills as long liquidations and BUY fills as short', () => {
  let clock = 1_000_000;
  const tracker = createLiquidationTracker({ now: () => clock });
  tracker.record({ o: { s: 'SOLUSDT', S: 'SELL', z: '10', ap: '100' } }, clock);
  tracker.record({ o: { s: 'SOLUSDT', S: 'BUY', z: '5', ap: '100' } }, clock + 1000);
  tracker.record({ o: { s: 'ETHUSDT', S: 'SELL', z: '2', ap: '1000' } }, clock + 1000);

  const snap = tracker.snapshot('SOLUSDT', clock + 2000);
  assert.equal(snap.longUsd, 1000);
  assert.equal(snap.shortUsd, 500);
  assert.equal(snap.totalUsd, 1500);
  assert.equal(snap.undercounted, true);
  assert.equal(snap.available, true);
  assert.equal(snap.streamUrl, 'wss://fstream.binance.com/market/ws/!forceOrder@arr');
  assert.equal(tracker.snapshot('BTCUSDT', clock + 2000).totalUsd, 0);
});

test('snapshot expires after retention and reports coverage', () => {
  let clock = 1_000_000;
  const tracker = createLiquidationTracker({ now: () => clock, retentionMs: HOUR });
  tracker.record({ o: { s: 'SOLUSDT', S: 'SELL', z: '1', ap: '100' } }, clock);
  assert.equal(tracker.snapshot('SOLUSDT', clock + 30_000).longUsd, 100);
  assert.ok(tracker.snapshot('SOLUSDT', clock + 30_000).coverageMs >= 0);
  assert.equal(tracker.snapshot('SOLUSDT', clock + 2 * HOUR).longUsd, 0);
  assert.equal(tracker.status().undercounted, true);
});

test('recording ignores malformed events and prunes memory', () => {
  let clock = 1_000_000;
  const tracker = createLiquidationTracker({ now: () => clock, retentionMs: HOUR, bucketMs: 60_000 });
  tracker.record({ o: { s: 'SOLUSDT', S: 'HOLD', z: '1', ap: '100' } }, clock);
  tracker.record({ o: { s: 'SOLUSDT', S: 'SELL', z: '0', ap: '100' } }, clock);
  tracker.record({ o: { s: 'SOLUSDT', S: 'SELL', z: '2', ap: '50' } }, clock);
  assert.equal(tracker.status().received, 1);
  assert.equal(tracker.snapshot('SOLUSDT', clock).longUsd, 100);
  clock += 2 * HOUR;
  tracker.prune(clock);
  assert.equal(tracker.status().symbols, 0);
});

test('start and stop with a fake WebSocket connection', () => {
  const created = [];
  class FakeWS {
    constructor(url) { this.url = url; this.closed = false; created.push(this); }
    close() { this.closed = true; }
  }
  const tracker = createLiquidationTracker({ WebSocketImpl: FakeWS, now: () => 1000 });
  tracker.start();
  assert.equal(created.length, 1);
  assert.equal(created[0].url, 'wss://fstream.binance.com/market/ws/!forceOrder@arr');
  assert.equal(tracker.status().running, true);
  created[0].onopen();
  created[0].onmessage({ data: JSON.stringify({ o: { s: 'SOLUSDT', S: 'SELL', z: '1', ap: '100' } }) });
  assert.equal(tracker.snapshot('SOLUSDT', 1000).longUsd, 100);
  tracker.stop();
  assert.equal(created[0].closed, true);
  assert.equal(tracker.status().running, false);
});
