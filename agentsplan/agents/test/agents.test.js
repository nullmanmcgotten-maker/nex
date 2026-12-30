'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createBus } = require('../lib/bus');
const { grade } = require('../lib/confidence');
const { createAgent1 } = require('../agent1-nexus');
const { createAgent2 } = require('../agent2-processor');
const { createAgent4 } = require('../agent4-arb');
const { createAgent6 } = require('../agent6-arb-exec');
const { createRouter } = require('../agent7-router');

const good = () => ({ symbol: 'SOLUSDT', timeframe: '15m', side: 'long', setup: 'ema', candleTime: 1,
  entry: 100, stop: 98, targets: [102, 104], expiresAt: Date.now() + 60000 });

function rig() {
  const bus = createBus();
  const sent = [];
  createAgent2(bus, { submit: async (s) => { sent.push(s); return { status: 'shadow' }; } });
  return { bus, sent, a1: createAgent1(bus) };
}

test('different setups on one candle are both processed, repeats once', async () => {
  const { sent, a1 } = rig();
  await a1.emit(good());
  await a1.emit({ ...good(), setup: 'rsi' });
  await a1.emit(good());
  assert.strictEqual(sent.length, 2);
});

test('a rejected signal is recorded with its reason', async () => {
  const { bus, sent, a1 } = rig();
  await a1.emit({ ...good(), stop: 101 });
  assert.strictEqual(sent.length, 0);
  assert.match(bus.read('signal.decision')[0].detail, /stop_wrong_side/);
});

test('judges cannot publish trading events', async () => {
  const bus = createBus();
  await assert.rejects(bus.publish('agent7b', 'signal.raw', { id: 'x' }), /may not/);
});

test('few results are never grade A', () => {
  assert.strictEqual(grade(Array(10).fill(2)).grade, 'C');
  assert.strictEqual(grade(Array(100).fill(1)).grade, 'A');
});

test('a gap smaller than costs is ignored; arbitrage stays shadow', async () => {
  const bus = createBus();
  createAgent6(bus);
  const a4 = createAgent4(bus);
  assert.strictEqual(await a4.check({ id: 'a', symbol: 'ARBUSDT', buy: { price: 100 }, sell: { price: 100.3 } }), null);
  await a4.check({ id: 'b', symbol: 'ARBUSDT', buy: { price: 100 }, sell: { price: 101 } });
  assert.strictEqual(bus.read('arb.decision')[0].action, 'shadow');
  assert.throws(() => createAgent6(bus, { mode: 'live' }));
});

test('one failing judge does not stop the others', async () => {
  const router = createRouter([{ name: 'a', ask: async () => 'support' }, { name: 'b', ask: async () => { throw new Error('down'); } }]);
  const out = await router.ask('q');
  assert.strictEqual(out[0].text, 'support');
  assert.strictEqual(out[1].error, 'down');
});
