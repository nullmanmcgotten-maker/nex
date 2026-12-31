'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSignalHub, normalizeRecord, toEngineSignal, formatTelegram } = require('./signalHub');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'hub-')); }
function base(over = {}) {
  return {
    id: 'perps:ARBUSDT:short:1h:1000', source: 'trade-signals', type: 'signal',
    symbol: 'ARBUSDT', side: 'short', timeframe: '1h', reasons: ['Strong bearish composite'],
    price: '0.8000', createdAt: 1000, expiresAt: 9_999_999_999_999, ...over,
  };
}

test('normalizeRecord validates and makes arbitrage non-directional', () => {
  const ok = normalizeRecord(base(), { now: 2000 });
  assert.equal(ok.record.side, 'short');
  assert.equal(ok.record.directional, true);
  assert.match(normalizeRecord({ ...base(), side: 'flat' }).error, /side/);
  const arb = normalizeRecord(base({ type: 'arbitrage', side: 'long', source: 'arbitrage' }), { now: 2000 });
  assert.equal(arb.record.side, null, 'arbitrage must never carry a trade side');
  assert.equal(arb.record.directional, false);
  assert.equal(toEngineSignal(arb.record, { stop: '0.9', entryPrice: '0.8' }), null);
});

test('publish dedupes by id and enforces per-source+symbol cooldown', async () => {
  let t = 1000;
  const sent = [];
  const hub = createSignalHub({ dataDir: tmpDir(), now: () => t, notify: async (r, text) => { sent.push({ r, text }); return true; } });
  const r1 = await hub.publish(base());
  assert.equal(r1.accepted, true);
  assert.equal(r1.delivered.telegram, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /ARBUSDT: SHORT bias/);

  const dup = await hub.publish(base());
  assert.equal(dup.accepted, false);
  assert.equal(dup.reason, 'duplicate_id');

  t = 2000;
  const cool = await hub.publish(base({ id: 'another-id' }));
  assert.equal(cool.accepted, false);
  assert.equal(cool.reason, 'cooldown');

  // Different source is not blocked by trade-signals cooldown.
  const other = await hub.publish(base({ id: 'scanner-id', source: 'signal-scanner' }));
  assert.equal(other.accepted, true);

  // After cooldown it fires again.
  t = 1000 + 30 * 60 * 1000 + 1;
  const later = await hub.publish(base({ id: 'later-id' }));
  assert.equal(later.accepted, true);
  assert.equal(sent.length, 3);
});

test('per-source toggles control delivery and settings persist across restart', async () => {
  const dir = tmpDir();
  const sent = [];
  const hub = createSignalHub({ dataDir: dir, now: () => 5000, notify: async (r) => { sent.push(r); return true; } });
  hub.updateSettings({ sources: { 'trade-signals': { telegram: false, inApp: true } } });
  const r = await hub.publish(base());
  assert.equal(r.accepted, true);
  assert.equal(sent.length, 0);
  assert.equal(r.delivered.telegram, false);
  assert.equal(r.delivered.inApp, true);

  const hub2 = createSignalHub({ dataDir: dir, now: () => 5000, notify: async () => true });
  assert.equal(hub2.settings().sources['trade-signals'].telegram, false);
  assert.equal(hub2.list({ limit: 10 }).length, 1, 'records survive restart');
});

test('telegram failure does not lose the record and is reported', async () => {
  const hub = createSignalHub({ dataDir: tmpDir(), now: () => 1000, notify: async () => { throw new Error('telegram down'); } });
  const r = await hub.publish(base());
  assert.equal(r.accepted, true);
  assert.equal(r.delivered.telegram, false);
  assert.equal(hub.list()[0].deliveryError, 'telegram down');
});

test('toEngineSignal builds a non-arbitrage engine payload only with a stop and entry', () => {
  const { record } = normalizeRecord(base(), { now: 1000 });
  const sig = toEngineSignal(record, { stop: '0.82', entryPrice: '0.80', takeProfit: '0.76', now: 1000 });
  assert.equal(sig.source, 'trade-signals');
  assert.equal(sig.symbol, 'ARBUSDT');
  assert.equal(sig.side, 'SHORT');
  assert.equal(sig.stop, '0.82');
  assert.equal(toEngineSignal(record), null, 'no stop => no order payload');
});

test('formatTelegram escapes HTML and includes reasons/id', () => {
  const { record } = normalizeRecord(base({ reasons: ['RSI < 30 & rising'], symbol: 'ARB<USDT>' }), { now: 1000 });
  const text = formatTelegram(record);
  assert.match(text, /ARB&lt;USDT/);
  assert.match(text, /RSI &lt; 30 &amp; rising/);
  assert.match(text, /id: /);
});

test('missed records are stored for review without cooldown, alerts or session routing', async () => {
  const sent = [];
  let routed = 0;
  const hub = createSignalHub({
    dataDir: tmpDir(), now: () => 1000,
    notify: async () => { sent.push(1); return true; },
    onPublish: () => { routed += 1; },
  });
  const r = await hub.publish(base({ id: 'missed-1', missed: true, candleTime: 500 }));
  assert.equal(r.accepted, true);
  assert.equal(r.record.missed, true);
  assert.equal(r.record.candleTime, 500);
  assert.equal(r.delivered.telegram, false);
  assert.equal(sent.length, 0);
  assert.equal(routed, 0);
  const r2 = await hub.publish(base({ id: 'missed-2', missed: true, candleTime: 600 }));
  assert.equal(r2.accepted, true, 'missed history is never dropped by cooldown');
});

test('normalizeRecord keeps bounded entry/stop/targets/setup fields', async () => {
  const { normalizeRecord } = require('./signalHub');
  const { record } = normalizeRecord({
    id: 'telegram:-1:2', source: 'telegram:-1', symbol: 'btcusdt', side: 'LONG', price: '100',
    setup: 'call', entry: '100', stop: '95', targets: ['102', '110', 'bad', -1],
    entryType: 'limit', exitPlan: 'single', takeProfit: '102', feeRate: 0.0005, slippageRate: 0.0005,
  });
  assert.equal(record.symbol, 'BTCUSDT');
  assert.equal(record.side, 'long');
  assert.equal(record.setup, 'call');
  assert.equal(record.entry, '100');
  assert.equal(record.stop, '95');
  assert.deepEqual(record.targets, ['102', '110']);
  assert.equal(record.entryType, 'limit');
  assert.equal(record.exitPlan, 'single');
  assert.equal(record.takeProfit, '102');
  assert.equal(record.feeRate, 0.0005);
  const bad = normalizeRecord({ id: 'x', source: 's', symbol: 'BTCUSDT', side: 'long', stop: 'nope', entry: '-3' }).record;
  assert.equal(bad.stop, undefined);
  assert.equal(bad.entry, undefined);
});
