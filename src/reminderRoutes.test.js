'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createReminderStore } = require('./reminderStore');
const { createReminderRoutes } = require('./reminderRoutes');

const T = s => Date.parse(s);
function mockReq({ method = 'GET', url = '/api/reminders', headers = {}, body = null, peer = '127.0.0.1' } = {}) {
  const req = new EventEmitter();
  req.method = method; req.url = url;
  req.headers = { host: 'localhost:3000', ...headers };
  req.socket = { remoteAddress: peer }; req.destroy = () => {};
  if (body !== null) setImmediate(() => { req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))); req.emit('end'); });
  else if (method !== 'GET' && method !== 'HEAD') setImmediate(() => req.emit('end'));
  return req;
}
function mockRes() {
  return {
    statusCode: 0, headers: {}, body: '', headersSent: false, writableEnded: false,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; this.headersSent = true; },
    end(chunk) { this.body = chunk ? String(chunk) : ''; this.writableEnded = true; },
    json() { return JSON.parse(this.body); },
  };
}
function setup(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-remroutes-'));
  let t = opts.now || T('2026-12-29T10:00:00Z');
  const sent = [];
  const store = createReminderStore({ dataDir: dir, now: () => t, notify: async (text) => { sent.push(text); return true; } });
  let synced = 0;
  const routes = createReminderRoutes({
    reminders: store,
    syncEvents: opts.syncEvents || (async () => { synced++; store.ingestCalendar([{ event: 'NFP', date: '2026-12-29', time: '12:30', impact: 'high', currency: 'USD' }]); return { calendar: 1 }; }),
  });
  const call = async (o) => {
    const req = mockReq(o); const res = mockRes();
    const p = new URL(req.url, 'http://localhost').pathname;
    await routes.handle(req, res, p);
    return res;
  };
  return { store, call, sent, nowRef: { set: v => { t = v; } }, synced: () => synced };
}
const H = { 'x-nexus-settings': '1' };

test('reminder routes enforce loopback + settings guard', async () => {
  const { call } = setup();
  let res = await call({ url: '/api/reminders', peer: '192.168.1.9' });
  assert.equal(res.statusCode, 403);
  res = await call({ url: '/api/reminders', headers: { forwarded: 'for=1.2.3.4' } });
  assert.equal(res.statusCode, 403);
  res = await call({ method: 'POST', url: '/api/reminders/events', body: { event: { title: 'x' } } });
  assert.equal(res.statusCode, 403);
  assert.match(res.json().error, /X-Nexus-Settings/);
});

test('events, reminders, views, settings, tick and delete through routes', async () => {
  const { call, sent, store } = setup();
  // Upsert events (bulk + custom user event)
  let res = await call({
    method: 'POST', url: '/api/reminders/events', headers: H,
    body: { events: [
      { event: 'US CPI', date: '2026-12-29', time: '12:30', impact: 'high', currency: 'USD', category: 'economic' },
      { id: 'user-1', title: 'My event', startsAt: T('2026-12-30T09:00:00Z'), category: 'user', impact: 'low' },
    ] },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().added, 2);

  res = await call({ url: '/api/reminders/events?category=economic' });
  assert.equal(res.json().events.length, 1);
  const cpiId = res.json().events[0].id;

  // Today/Tomorrow/Upcoming views (UTC)
  res = await call({ url: `/api/reminders?view=today&at=${T('2026-12-29T10:00:00Z')}&tzOffsetMinutes=0` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().view, 'today');
  assert.equal(res.json().today.length, 1);
  res = await call({ url: `/api/reminders?view=tomorrow&at=${T('2026-12-29T10:00:00Z')}` });
  assert.equal(res.json().tomorrow.length, 1);
  res = await call({ url: `/api/reminders?view=upcoming&at=${T('2026-12-29T10:00:00Z')}` });
  assert.equal(res.json().upcoming.length, 2);

  // Create reminder
  res = await call({ method: 'POST', url: '/api/reminders/reminders', headers: H, body: { eventId: cpiId, offsetMinutes: 60, channels: { inApp: true, telegram: true } } });
  assert.equal(res.statusCode, 200, res.body);
  const remId = res.json().reminder.id;
  res = await call({ url: '/api/reminders/reminders' });
  assert.equal(res.json().reminders.length, 1);

  // Tick later → fires with browser closed
  res = await call({ method: 'POST', url: '/api/reminders/tick', headers: H, body: { now: T('2026-12-29T11:30:00Z') } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().fired.length, 1);
  assert.equal(sent.length, 1);

  // Update/settings
  res = await call({ method: 'PATCH', url: `/api/reminders/reminders/${remId}`, headers: H, body: { enabled: false } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().reminder.enabled, false);
  res = await call({ method: 'POST', url: '/api/reminders/settings', headers: H, body: { digestEnabled: true, digestTime: '08:00', highImpact: { enabled: true, block: true, beforeMinutes: 30 } } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().settings.digestEnabled, true);
  assert.equal(res.json().settings.highImpact.block, true);

  // Guard endpoint reflects high-impact event window
  res = await call({ url: `/api/reminders/guard?at=${T('2026-12-29T12:10:00Z')}` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().blocked, true);
  assert.equal(res.json().event.title, 'US CPI');

  // Sync endpoint ingests source events
  res = await call({ method: 'POST', url: '/api/reminders/sync', headers: H, body: {} });
  assert.equal(res.statusCode, 200);

  // Delete reminder/event
  res = await call({ method: 'DELETE', url: `/api/reminders/reminders/${remId}`, headers: H });
  assert.equal(res.statusCode, 200);
  res = await call({ method: 'DELETE', url: '/api/reminders/events/user-1', headers: H });
  assert.equal(res.statusCode, 200);
  assert.equal(store.listReminders().length, 0);
});

test('notification delivery ack marks only that channel and rejects bad input', async () => {
  const { call, store } = setup();
  let res = await call({
    method: 'POST', url: '/api/reminders/events', headers: H,
    body: { event: { id: 'u1', title: 'Meeting', startsAt: T('2026-12-29T12:00:00Z'), category: 'user', impact: 'low' } },
  });
  assert.equal(res.statusCode, 200, res.body);
  res = await call({ method: 'POST', url: '/api/reminders/reminders', headers: H, body: { eventId: 'u1', offsetMinutes: 0, channels: { inApp: true, telegram: true } } });
  assert.equal(res.statusCode, 200, res.body);
  res = await call({ method: 'POST', url: '/api/reminders/tick', headers: H, body: { now: T('2026-12-29T12:00:00Z') } });
  assert.equal(res.statusCode, 200, res.body);
  const list = await call({ url: '/api/reminders/notifications' });
  const nid = list.json().notifications[0].id;
  const before = store.listNotifications()[0].delivered;
  res = await call({ method: 'POST', url: `/api/reminders/notifications/${encodeURIComponent(nid)}/delivered`, headers: H, body: { channel: 'push' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().notification.delivered.push, true);
  assert.equal(res.json().notification.delivered.inApp, before.inApp);
  assert.equal(res.json().notification.delivered.telegram, before.telegram);
  assert.equal(store.listNotifications()[0].delivered.push, true);
  res = await call({ method: 'POST', url: '/api/reminders/notifications/nope/delivered', headers: H, body: {} });
  assert.equal(res.statusCode, 404);
  res = await call({ method: 'POST', url: `/api/reminders/notifications/${encodeURIComponent(nid)}/delivered`, headers: H, body: { channel: 'fax' } });
  assert.equal(res.statusCode, 400);
  res = await call({ url: `/api/reminders/notifications/${encodeURIComponent(nid)}/delivered` });
  assert.equal(res.statusCode, 405);
});
