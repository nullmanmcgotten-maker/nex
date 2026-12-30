'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createReminderStore, normalizeEvent, parseHHMM } = require('./reminderStore');

const mkDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-rem-'));
const T = s => Date.parse(s);
function setup(opts = {}) {
  const dir = opts.dir || mkDir();
  const sent = [];
  const pushed = [];
  const store = createReminderStore({
    dataDir: dir,
    now: () => (opts.now ? opts.now() : T('2026-12-29T10:00:00Z')),
    notify: opts.notify || (async (text) => { sent.push(text); return true; }),
    push: opts.push || (async (n) => { pushed.push(n); return true; }),
  });
  return { store, sent, pushed, dir };
}

test('normalizeEvent handles ForexFactory rows, crypto dates and user events in UTC', () => {
  const ev = normalizeEvent({ event: 'US CPI', date: '2026-12-29', time: '12:30', impact: 'High', currency: 'USD', category: 'economic' });
  assert.equal(ev.title, 'US CPI');
  assert.equal(ev.startsAt, T('2026-12-29T12:30:00Z'));
  assert.equal(ev.impact, 'high');
  assert.equal(ev.category, 'economic');
  const ev2 = normalizeEvent({ title: 'Token unlock', date_event: '2026-12-30', coins: ['ARB'], category: 'crypto' });
  assert.equal(ev2.startsAt, T('2026-12-30T00:00:00Z'));
  assert.equal(ev2.category, 'crypto');
  const ev3 = normalizeEvent({ title: 'My event', startsAt: T('2026-12-29T15:00:00Z'), category: 'user' });
  assert.equal(ev3.source, 'user');
  assert.equal(parseHHMM('08:05').minutes, 485);
  assert.equal(parseHHMM('25:00'), null);
});

test('event reminders fire on time for offsets 1 day / 1 hour / 15 minutes with channels', async () => {
  const { store, sent, pushed, dir } = setup();
  store.upsertEvents([
    { id: 'cpi', title: 'CPI', category: 'economic', impact: 'high', startsAt: T('2026-12-30T12:30:00Z') },
  ]);
  const r1 = store.createReminder({ eventId: 'cpi', offsetMinutes: 1440, channels: { inApp: true, telegram: true } });
  const r2 = store.createReminder({ eventId: 'cpi', offsetMinutes: 60, channels: ['inApp'] });
  const r3 = store.createReminder({ eventId: 'cpi', offsetMinutes: 15, channels: { inApp: true, push: true, telegram: false } });
  assert.equal(r1.ok && r2.ok && r3.ok, true);
  assert.equal(store.listReminders().length, 3);

  // 1 day before: only the 1-day reminder fires.
  let tick = await store.tick(T('2026-12-29T12:30:00Z'));
  assert.equal(tick.fired.length, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /CPI/);
  assert.match(sent[0], /1d before/);
  // Repeat tick does not duplicate.
  tick = await store.tick(T('2026-12-29T12:31:00Z'));
  assert.equal(tick.fired.length, 0);
  // 1 hour before: in-app only reminder fires, no Telegram call.
  tick = await store.tick(T('2026-12-30T11:30:00Z'));
  assert.equal(tick.fired.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(store.listNotifications().some(n => /1h before/.test(n.text)), true);
  // 15 min before: push hook called, still no Telegram.
  tick = await store.tick(T('2026-12-30T12:15:00Z'));
  assert.equal(tick.fired.length, 1);
  assert.equal(pushed.length, 1);
  assert.equal(sent.length, 1);

  // Restart on the same data directory: persisted sent keys prevent duplicates.
  const second = setup({ dir });
  tick = await second.store.tick(T('2026-12-30T12:16:00Z'));
  assert.equal(tick.fired.length, 0);
  assert.equal(second.sent.length, 0);
  assert.equal(second.store.listNotifications().length, 3);
});

test('reminders survive restart without duplicates and reschedule when an event moves', async () => {
  const dir = mkDir();
  const first = setup({ dir });
  first.store.upsertEvent({ id: 'fomc', title: 'FOMC', category: 'economic', impact: 'high', startsAt: T('2026-12-29T19:00:00Z') });
  first.store.createReminder({ eventId: 'fomc', offsetMinutes: 60, channels: { inApp: true, telegram: true } });
  let tick = await first.store.tick(T('2026-12-29T18:00:00Z'));
  assert.equal(tick.fired.length, 1);
  assert.equal(first.sent.length, 1);

  // Restart at the same time: persisted sent key prevents a duplicate.
  const sent2 = [];
  const second = setup({ dir, notify: async (text) => { sent2.push(text); return true; } });
  tick = await second.store.tick(T('2026-12-29T18:01:00Z'));
  assert.equal(tick.fired.length, 0);
  assert.equal(sent2.length, 0);

  // Event moves to 21:00 UTC: a new occurrence is scheduled for 20:00.
  second.store.upsertEvent({ id: 'fomc', title: 'FOMC', category: 'economic', impact: 'high', startsAt: T('2026-12-29T21:00:00Z') });
  tick = await second.store.tick(T('2026-12-29T19:59:00Z'));
  assert.equal(tick.fired.length, 0);
  tick = await second.store.tick(T('2026-12-29T20:00:00Z'));
  assert.equal(tick.fired.length, 1);
  assert.match(sent2[0], /21:00 UTC/);
  assert.equal(second.store.listReminders()[0].lastSentAt, T('2026-12-29T20:00:00Z'));
});

test('feed events without explicit ids are rescheduled in place when moved', async () => {
  const { store, sent } = setup();
  store.ingestCalendar([
    { event: 'US CPI', date: '2026-12-30', time: '12:30', impact: 'high', currency: 'USD' },
    { event: 'US NFP', date: '2026-12-31', time: '12:30', impact: 'high', currency: 'USD' },
  ]);
  const before = store.listEvents();
  const cpi = before.find(e => e.title === 'US CPI');
  const nfp = before.find(e => e.title === 'US NFP');
  assert.ok(cpi && nfp && cpi.id !== nfp.id);
  const r = store.createReminder({ eventId: cpi.id, offsetMinutes: 60, channels: { inApp: true, telegram: true } });
  assert.equal(r.ok, true);

  // Feed refreshes with CPI moved two hours later (no explicit id).
  const res = store.ingestCalendar([
    { event: 'US CPI', date: '2026-12-30', time: '14:30', impact: 'high', currency: 'USD' },
    { event: 'US NFP', date: '2026-12-31', time: '12:30', impact: 'high', currency: 'USD' },
  ]);
  assert.equal(res.updated, 1);
  const after = store.listEvents();
  assert.equal(after.length, 2);
  const moved = after.find(e => e.title === 'US CPI');
  assert.equal(moved.id, cpi.id);
  assert.equal(moved.startsAt, T('2026-12-30T14:30:00Z'));
  let tick = await store.tick(T('2026-12-30T12:30:00Z'));
  assert.equal(tick.fired.length, 0);
  tick = await store.tick(T('2026-12-30T13:30:05Z'));
  assert.equal(tick.fired.length, 1);
  assert.match(sent[0], /14:30 UTC/);

  // A distinct next-day occurrence with the same title stays a separate event.
  store.ingestCalendar([
    { event: 'US CPI', date: '2026-12-31', time: '14:30', impact: 'high', currency: 'USD' },
  ]);
  assert.equal(store.listEvents().filter(e => e.title === 'US CPI').length, 2);
});

test('category reminders apply to every matching event and respect enabled/offset updates', async () => {
  const { store, sent } = setup();
  store.upsertEvents([
    { id: 'a', title: 'GDP', category: 'economic', impact: 'medium', startsAt: T('2026-12-29T12:00:00Z') },
    { id: 'b', title: 'Retail sales', category: 'economic', impact: 'medium', startsAt: T('2026-12-29T13:00:00Z') },
    { id: 'c', title: 'Unlock', category: 'crypto', impact: 'low', startsAt: T('2026-12-29T12:00:00Z') },
  ]);
  const created = store.createReminder({ category: 'economic', offsetMinutes: 30, channels: { inApp: true, telegram: true } });
  assert.equal(created.ok, true);
  let tick = await store.tick(T('2026-12-29T11:30:00Z'));
  assert.equal(tick.fired.length, 1);
  assert.match(sent[0], /GDP/);
  assert.equal(sent[0].includes('Unlock'), false);
  tick = await store.tick(T('2026-12-29T12:30:00Z'));
  assert.equal(tick.fired.length, 1);
  assert.match(sent[1], /Retail sales/);

  // Disable → no fire; re-enable works.
  const r = store.createReminder({ eventId: 'a', offsetMinutes: 0, channels: { inApp: true } });
  store.updateReminder(r.reminder.id, { enabled: false });
  tick = await store.tick(T('2026-12-29T12:00:00Z'));
  assert.equal(tick.fired.length, 0);
  store.updateReminder(r.reminder.id, { enabled: true });
  tick = await store.tick(T('2026-12-29T12:00:30Z'));
  assert.equal(tick.fired.length, 1);
});

test('timed reminders: one-off fires once, daily repeats next day without duplicates', async () => {
  const { store, sent } = setup();
  const once = store.createReminder({ time: '15:00', repeat: 'once', label: 'Close check', channels: { inApp: true, telegram: true } });
  assert.equal(once.ok, true);
  let tick = await store.tick(T('2026-12-29T14:59:00Z'));
  assert.equal(tick.fired.length, 0);
  tick = await store.tick(T('2026-12-29T15:00:05Z'));
  assert.equal(tick.fired.length, 1);
  assert.match(sent[0], /Close check/);
  tick = await store.tick(T('2026-12-29T15:01:00Z'));
  assert.equal(tick.fired.length, 0);
  tick = await store.tick(T('2026-12-30T15:00:05Z'));
  assert.equal(tick.fired.length, 0);

  store.createReminder({ time: '16:30', repeat: 'daily', label: 'Journal', channels: { inApp: true, telegram: false } });
  const before = sent.length;
  tick = await store.tick(T('2026-12-29T16:30:10Z'));
  assert.equal(tick.fired.length, 1);
  assert.equal(sent.length, before); // telegram disabled
  tick = await store.tick(T('2026-12-29T16:31:00Z'));
  assert.equal(tick.fired.length, 0);
  tick = await store.tick(T('2026-12-30T16:30:10Z'));
  assert.equal(tick.fired.length, 1);
  assert.match(store.listNotifications(1)[0].text, /Journal/);
});

test('daily digest fires once at the chosen UTC time with upcoming events', async () => {
  const { store, sent } = setup();
  store.upsertEvents([
    { id: 'e1', title: 'CPI', category: 'economic', impact: 'high', startsAt: T('2026-12-29T12:30:00Z') },
    { id: 'e2', title: 'FOMC', category: 'economic', impact: 'high', startsAt: T('2026-12-30T19:00:00Z') },
  ]);
  let out = store.updateSettings({ digestEnabled: true, digestTime: '08:00', digestChannels: { inApp: true, telegram: true } });
  assert.equal(out.ok, true);
  let tick = await store.tick(T('2026-12-29T07:59:00Z'));
  assert.equal(tick.fired.length, 0);
  tick = await store.tick(T('2026-12-29T08:00:05Z'));
  assert.equal(tick.fired.length, 1);
  assert.match(sent[0], /Daily digest/);
  assert.match(sent[0], /CPI/);
  tick = await store.tick(T('2026-12-29T08:01:00Z'));
  assert.equal(tick.fired.length, 0);
  tick = await store.tick(T('2026-12-30T08:00:05Z'));
  assert.equal(tick.fired.length, 1);
  assert.equal(store.updateSettings({ digestTime: '99:99' }).ok, false);
});

test('views Today/Tomorrow/Upcoming respect timezone offset', () => {
  const { store } = setup();
  store.upsertEvents([
    { id: 'today', title: 'Today event', category: 'economic', startsAt: T('2026-12-29T12:00:00Z') },
    { id: 'tomorrow', title: 'Tomorrow event', category: 'crypto', startsAt: T('2026-12-30T01:00:00Z') },
    { id: 'later', title: 'Later event', category: 'user', startsAt: T('2027-01-02T10:00:00Z') },
  ]);
  const at = T('2026-12-29T10:00:00Z');
  const utc = store.view({ at, tzOffsetMinutes: 0 });
  assert.deepEqual(utc.today.map(e => e.id), ['today']);
  assert.deepEqual(utc.tomorrow.map(e => e.id), ['tomorrow']);
  assert.deepEqual(utc.upcoming.map(e => e.id), ['today', 'tomorrow', 'later']);
  // At UTC+2, 2026-12-30T01:00Z is 03:00 local on the 30th (still tomorrow);
  // 2026-12-29T12:00Z is 14:00 local today.
  const plus2 = store.view({ at, tzOffsetMinutes: -120 });
  assert.deepEqual(plus2.today.map(e => e.id), ['today']);
  assert.deepEqual(plus2.tomorrow.map(e => e.id), ['tomorrow']);
  // At UTC-5, local midnight is 05:00Z: 30T01:00Z is still 20:00 local today,
  // and 30T06:00Z is 01:00 local tomorrow.
  store.upsertEvent({ id: 'late', title: 'Late', category: 'economic', startsAt: T('2026-12-30T06:00:00Z') });
  const minus5 = store.view({ at, tzOffsetMinutes: 300 });
  assert.equal(minus5.today.some(e => e.id === 'late'), false);
  assert.equal(minus5.today.some(e => e.id === 'tomorrow'), true);
  assert.equal(minus5.tomorrow.some(e => e.id === 'late'), true);
});

test('high-impact guard warns or blocks new trades inside the window', () => {
  const { store } = setup();
  store.upsertEvents([
    { id: 'cpi', title: 'CPI', category: 'economic', impact: 'high', startsAt: T('2026-12-29T12:30:00Z') },
    { id: 'low', title: 'Low impact', category: 'economic', impact: 'low', startsAt: T('2026-12-29T10:15:00Z') },
  ]);
  // Disabled by default
  assert.equal(store.tradeGuard(T('2026-12-29T12:20:00Z')).blocked, false);
  store.updateSettings({ highImpact: { enabled: true, block: false, beforeMinutes: 30, afterMinutes: 30, minImpact: 'high' } });
  let g = store.tradeGuard(T('2026-12-29T12:20:00Z'));
  assert.equal(g.warning, true);
  assert.equal(g.blocked, false);
  assert.equal(g.event.id, 'cpi');
  store.updateSettings({ highImpact: { block: true } });
  g = store.tradeGuard(T('2026-12-29T12:20:00Z'));
  assert.equal(g.blocked, true);
  // Outside window
  g = store.tradeGuard(T('2026-12-29T13:01:00Z'));
  assert.equal(g.blocked, false);
  // After event within afterMinutes
  g = store.tradeGuard(T('2026-12-29T12:45:00Z'));
  assert.equal(g.blocked, true);
  // Medium/low impact ignored at high threshold
  g = store.tradeGuard(T('2026-12-29T10:15:00Z'));
  assert.equal(g.blocked, false);
});

test('deterministic reminder IDs prevent double-create; persistence round-trips', () => {
  const dir = mkDir();
  const { store } = setup({ dir });
  store.upsertEvent({ id: 'x', title: 'X', category: 'user', startsAt: T('2026-12-29T18:00:00Z') });
  const a = store.createReminder({ eventId: 'x', offsetMinutes: 15, channels: { inApp: true, telegram: true } });
  const b = store.createReminder({ eventId: 'x', offsetMinutes: 15, channels: { inApp: true, telegram: true } });
  assert.equal(a.reminder.id, b.reminder.id);
  assert.equal(b.duplicate, true);
  assert.equal(store.listReminders().length, 1);
  // Invalid inputs
  assert.equal(store.createReminder({ eventId: 'nope' }).ok, false);
  assert.equal(store.createReminder({}).ok, false);
  assert.equal(store.createReminder({ time: '25:61' }).ok, false);
  // Reload from disk
  const { store: reloaded } = setup({ dir });
  assert.equal(reloaded.listEvents().length, 1);
  assert.equal(reloaded.listReminders().length, 1);
  assert.equal(reloaded.listReminders()[0].id, a.reminder.id);
});

test('browser push queued without external transport and sync metadata persists', async () => {
  const dir = mkDir();
  const store = createReminderStore({ dataDir: dir, now: () => T('2026-12-29T10:00:00Z') });
  store.upsertEvent({ id: 'u1', title: 'User event', category: 'user', startsAt: T('2026-12-29T11:00:00Z') });
  store.createReminder({ eventId: 'u1', offsetMinutes: 0, channels: { inApp: false, push: true, telegram: false } });
  const tick = await store.tick(T('2026-12-29T11:00:05Z'));
  assert.equal(tick.fired.length, 1);
  assert.equal(store.listNotifications(1)[0].delivered.push, true);
  store.recordSync({ calendar: 3, crypto: 1, errors: [] });
  const reloaded = createReminderStore({ dataDir: dir });
  assert.equal(reloaded._state.lastSyncResult.calendar, 3);
  assert.ok(reloaded._state.lastSyncAt > 0);
});
