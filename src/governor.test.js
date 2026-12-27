'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createGovernor, dayKey } = require('./governor');

const PROVIDERS = [
  { id: 'tiny', limits: { perMinute: 3, perDay: 5 } },
  { id: 'free', limits: {} },
];

function setup(nowRef) {
  return createGovernor({ providers: PROVIDERS, now: () => nowRef.t });
}

test('governor: records per-minute and per-day usage against limits', () => {
  const now = { t: Date.parse('2026-12-22T10:00:00Z') };
  const g = setup(now);
  for (let i = 0; i < 3; i++) g.record('tiny');
  const u = g.usage('tiny');
  assert.equal(u.minute, 3);
  assert.equal(u.perMinute, 3);
  assert.equal(u.minuteRemaining, 0);
  assert.equal(u.day, 3);
  assert.equal(u.dayRemaining, 2);
  const chk = g.canUse('tiny', 'interactive');
  assert.equal(chk.ok, false);
  assert.match(chk.reason, /per-minute/);
});

test('governor: interactive calls may use the whole budget, background calls reserve headroom', () => {
  const now = { t: Date.parse('2026-12-22T10:00:00Z') };
  const g = setup(now);
  g.record('tiny'); // 1/3 used, 2 left
  assert.equal(g.canUse('tiny', 'background').ok, true, '20% of 3 reserves 1 call, leaving 1 for background');
  g.record('tiny'); // 2/3 used, 1 left = all reserved
  assert.equal(g.canUse('tiny', 'background').ok, false, 'last call is reserved for interactive clicks');
  assert.equal(g.canUse('tiny', 'interactive').ok, true);
});

test('governor: minute window rolls over and a new UTC day resets the daily count', () => {
  const now = { t: Date.parse('2026-12-22T10:00:00Z') };
  const g = setup(now);
  for (let i = 0; i < 3; i++) g.record('tiny');
  assert.equal(g.canUse('tiny', 'interactive').ok, false);
  now.t += 61 * 1000;
  assert.equal(g.usage('tiny').minute, 0);
  assert.equal(g.canUse('tiny', 'interactive').ok, true, 'daily count is 3/5 so still allowed');

  // Three more records would exceed the daily limit of 5.
  g.record('tiny'); g.record('tiny');
  assert.equal(g.usage('tiny').day, 5);
  now.t += 61 * 1000;
  assert.equal(g.canUse('tiny', 'interactive').ok, false);
  assert.match(g.canUse('tiny', 'interactive').reason, /daily limit/);

  // Next UTC day resets both.
  now.t = Date.parse('2026-12-23T00:00:01Z');
  assert.equal(g.usage('tiny').day, 0);
  assert.equal(g.canUse('tiny', 'interactive').ok, true);
});

test('governor: providers without limits are unlimited', () => {
  const g = createGovernor({ providers: PROVIDERS, now: () => Date.parse('2026-12-22T10:00:00Z') });
  for (let i = 0; i < 50; i++) g.record('free');
  assert.equal(g.canUse('free', 'background').ok, true);
  assert.equal(g.usage('free').perMinute, null);
});

test('governor: persists daily usage and reloads it within the same day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-gov-'));
  const storeFile = path.join(dir, 'usage.json');
  const now = { t: Date.parse('2026-12-22T10:00:00Z') };
  const g1 = createGovernor({ providers: PROVIDERS, storeFile, now: () => now.t });
  g1.record('tiny'); g1.record('tiny');
  assert.equal(g1.usage('tiny').day, 2);

  const g2 = createGovernor({ providers: PROVIDERS, storeFile, now: () => now.t });
  assert.equal(g2.usage('tiny').day, 2);

  // A different day discards yesterday's persisted count.
  const g3 = createGovernor({ providers: PROVIDERS, storeFile, now: () => Date.parse('2026-12-23T08:00:00Z') });
  assert.equal(g3.usage('tiny').day, 0);
});

test('governor: dayKey is the UTC calendar date', () => {
  assert.equal(dayKey(Date.parse('2026-12-22T23:59:59Z')), '2026-12-22');
  assert.equal(dayKey(Date.parse('2026-12-23T00:00:00Z')), '2026-12-23');
});
