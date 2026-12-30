'use strict';
/**
 * reminderRoutes.js — loopback-only API for Phase 6 events + reminders.
 *
 * GET    /api/reminders                 view=today|tomorrow|upcoming (plus reminders, settings, notifications)
 * GET    /api/reminders/state           same as above without view filtering
 * GET    /api/reminders/events          list events (?view=&category=&impact=)
 * POST   /api/reminders/events          upsert event(s): {event} or {events:[...]}
 * DELETE /api/reminders/events/{id}     remove an event
 * GET    /api/reminders/reminders       list reminder definitions
 * POST   /api/reminders/reminders       create reminder
 * PATCH  /api/reminders/reminders/{id}  edit reminder (enabled/channels/offset/label)
 * DELETE /api/reminders/reminders/{id}  delete reminder
 * GET    /api/reminders/settings        digest + high-impact settings
 * POST   /api/reminders/settings        update settings
 * POST   /api/reminders/tick            run scheduler pass now (body.now optional)
 * GET    /api/reminders/guard?at=       high-impact-event trade guard state
 * POST   /api/reminders/notifications/{id}/delivered
 * POST   /api/reminders/sync            pull calendar/crypto events from Research now
 */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const HOST_OK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const ORIGIN_OK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const MAX_BODY = 512 * 1024;

function guard(req) {
  const peer = req.socket && req.socket.remoteAddress;
  if (!LOOPBACK.has(peer)) return 'The reminders API is only available from the computer running NEXUS.';
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.forwarded) return 'The reminders API cannot be used through a proxy.';
  if (!HOST_OK.test(req.headers.host || '')) return 'Unexpected Host header.';
  if (req.headers.origin && !ORIGIN_OK.test(req.headers.origin)) return 'Cross-site request blocked.';
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-nexus-settings'] !== '1') return 'Missing X-Nexus-Settings header.';
  return null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => {
      n += c.length;
      if (n > MAX_BODY) { reject(Object.assign(new Error('Request body is too large'), { status: 413 })); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      if (!n) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {});
      } catch (_) { reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function send(res, code, body) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function decodeId(raw) { try { return decodeURIComponent(raw); } catch (_) { return null; } }

function createReminderRoutes({ reminders, syncEvents, log } = {}) {
  if (!reminders) throw new Error('createReminderRoutes needs reminders');
  const maybeSync = typeof syncEvents === 'function' ? syncEvents : null;

  async function handle(req, res, p) {
    const denied = guard(req);
    if (denied) return send(res, 403, { error: denied });
    try {
      const m = req.method;
      const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const tz = u.searchParams.get('tzOffsetMinutes') != null ? Number(u.searchParams.get('tzOffsetMinutes')) : undefined;
      const atParam = u.searchParams.get('at') != null ? Number(u.searchParams.get('at')) : undefined;

      if (p === '/api/reminders') {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        const view = u.searchParams.get('view') || 'upcoming';
        if (!['today', 'tomorrow', 'upcoming'].includes(view)) return send(res, 400, { error: 'view must be today, tomorrow or upcoming' });
        const out = reminders.view({ view, at: Number.isFinite(atParam) ? atParam : undefined, tzOffsetMinutes: tz, category: u.searchParams.get('category') || undefined, limit: u.searchParams.get('limit') || undefined });
        return send(res, 200, { ...out, view });
      }

      if (p === '/api/reminders/state') {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        return send(res, 200, reminders.view({ at: Number.isFinite(atParam) ? atParam : undefined, tzOffsetMinutes: tz, limit: u.searchParams.get('limit') || undefined }));
      }

      if (p === '/api/reminders/events') {
        if (m === 'GET') {
          const view = u.searchParams.get('view');
          let events;
          if (view) {
            if (!['today', 'tomorrow', 'upcoming'].includes(view)) return send(res, 400, { error: 'view must be today, tomorrow or upcoming' });
            const out = reminders.view({ view, at: Number.isFinite(atParam) ? atParam : undefined, tzOffsetMinutes: tz, category: u.searchParams.get('category') || undefined });
            events = out[view];
            if (u.searchParams.get('impact')) events = events.filter(e => e.impact === String(u.searchParams.get('impact')).toLowerCase());
          } else {
            events = reminders.listEvents();
            const category = u.searchParams.get('category');
            const impact = u.searchParams.get('impact');
            if (category) events = events.filter(e => e.category === String(category).toLowerCase());
            if (impact) events = events.filter(e => e.impact === String(impact).toLowerCase());
          }
          return send(res, 200, { ok: true, events });
        }
        if (m === 'POST') {
          const body = await readBody(req);
          const list = Array.isArray(body.events) ? body.events : (body.event ? [body.event] : null);
          if (!list) return send(res, 400, { ok: false, error: 'event or events is required' });
          if (list.length > 500) return send(res, 400, { ok: false, error: 'too many events at once' });
          const out = reminders.upsertEvents(list);
          return send(res, 200, out);
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      if (p.startsWith('/api/reminders/events/')) {
        const id = decodeId(p.slice('/api/reminders/events/'.length));
        if (!id || id.includes('/')) return send(res, 404, { error: 'Unknown reminders endpoint' });
        if (m !== 'DELETE') return send(res, 405, { error: 'Method not allowed' });
        const out = reminders.removeEvent(id);
        return send(res, out.ok ? 200 : 404, out);
      }

      if (p === '/api/reminders/reminders') {
        if (m === 'GET') return send(res, 200, { ok: true, reminders: reminders.listReminders() });
        if (m === 'POST') {
          const body = await readBody(req);
          const out = reminders.createReminder(body);
          return send(res, out.ok ? 200 : 400, out);
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      if (p.startsWith('/api/reminders/reminders/')) {
        const id = decodeId(p.slice('/api/reminders/reminders/'.length));
        if (!id || id.includes('/')) return send(res, 404, { error: 'Unknown reminders endpoint' });
        if (m === 'PATCH' || m === 'POST') {
          const body = await readBody(req);
          const out = reminders.updateReminder(id, body);
          return send(res, out.ok ? 200 : (out.code === 'not_found' ? 404 : 400), out);
        }
        if (m === 'DELETE') {
          const out = reminders.deleteReminder(id);
          return send(res, out.ok ? 200 : 404, out);
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      if (p === '/api/reminders/settings') {
        if (m === 'GET') return send(res, 200, { ok: true, settings: reminders.getSettings() });
        if (m === 'POST') {
          const body = await readBody(req);
          const out = reminders.updateSettings(body);
          return send(res, out.ok ? 200 : 400, out);
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      if (p === '/api/reminders/tick') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const body = await readBody(req);
        const at = Number.isFinite(Number(body.now)) ? Number(body.now) : undefined;
        const out = await reminders.tick(at);
        return send(res, 200, { ok: true, fired: out.fired, at: out.at });
      }

      if (p === '/api/reminders/guard') {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        const at = Number.isFinite(atParam) ? atParam : Date.now();
        return send(res, 200, { ok: true, at, ...reminders.tradeGuard(at) });
      }

      if (p === '/api/reminders/sync') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        if (!maybeSync) return send(res, 503, { ok: false, error: 'no event sync configured' });
        const out = await maybeSync();
        return send(res, 200, { ok: true, ...(out || {}) });
      }

      if (p === '/api/reminders/notifications') {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        return send(res, 200, { ok: true, notifications: reminders.listNotifications(u.searchParams.get('limit') || 50) });
      }

      const mNtf = /^\/api\/reminders\/notifications\/([^/]+)\/delivered$/.exec(p);
      if (mNtf) {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const id = decodeId(mNtf[1]);
        if (!id) return send(res, 400, { error: 'Invalid notification id' });
        const body = await readBody(req);
        const out = reminders.markNotificationDelivered(id, body.channel || 'telegram');
        return send(res, out.ok ? 200 : (out.code === 'not_found' ? 404 : 400), out);
      }

      return send(res, 404, { error: 'Unknown reminders endpoint' });
    } catch (e) {
      if (log) log('warn', 'reminder route error', { err: e && e.message });
      return send(res, e && e.status ? e.status : 500, { error: (e && e.message) || 'reminders error' });
    }
  }

  return { handle };
}

module.exports = { createReminderRoutes, guard };
