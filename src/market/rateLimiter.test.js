'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRateLimiter } = require('./rateLimiter');

test('rate limiter enforces a sliding window', async () => {
  let t = 0;
  const slept = [];
  const sleep = async ms => { slept.push(ms); t += ms; };
  const rl = createRateLimiter({ max: 2, windowMs: 1000, now: () => t, sleep });
  await rl.acquire();
  await rl.acquire();
  assert.equal(slept.length, 0);
  await rl.acquire();
  assert.ok(t >= 1000);
  assert.equal(rl.stats().hits <= 2, true);
});

test('429 and 418 trigger a 10 minute backoff', async () => {
  let t = 0;
  const sleep = async ms => { t += ms; };
  const rl = createRateLimiter({ max: 10, windowMs: 1000, now: () => t, sleep });
  await assert.rejects(rl.run(async () => { throw Object.assign(new Error('limit'), { status: 429 }); }), /limit/);
  assert.equal(rl.isBlocked(), true);
  const before = rl.stats().blockedUntil;
  assert.equal(before, 600_000);
  rl.noteStatus(418);
  assert.equal(rl.isBlocked(), true);
  await rl.acquire();
  assert.ok(t >= 600_000);
  assert.equal(rl.isBlocked(), false);
});

test('min interval spaces requests', async () => {
  let t = 0;
  const sleep = async ms => { t += ms; };
  const rl = createRateLimiter({ max: 100, windowMs: 1000, minIntervalMs: 120, now: () => t, sleep });
  await rl.acquire();
  await rl.acquire();
  assert.equal(t, 120);
});
