'use strict';
/**
 * reminderStore.js — event + reminder engine (Phase 6).
 *
 * Everything here runs server-side so reminders fire with the browser closed.
 * All times are stored in UTC (epoch ms for startsAt, HH:MM for clock times);
 * the API can group Today/Tomorrow/Upcoming for any client timezone offset,
 * and the browser renders them in the user's local timezone.
 *
 *   Event    { id, source, title, category, impact, startsAt }
 *   Reminder { id, eventId?, category?, repeat, offsetMinutes, time,
 *              channels, enabled, lastSentAt }
 *
 * Delivery is at-most-once: the occurrence key is persisted before the
 * notification is sent, so a restart or tick overlap never duplicates it.
 * If an event moves, its startsAt changes and the occurrence key changes,
 * which automatically re-schedules the reminder at the new time.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_EVENTS = 2000;
const MAX_REMINDERS = 500;
const MAX_NOTIFICATIONS = 200;
const MAX_SENT = 5000;
const CATEGORIES = ['economic', 'crypto', 'user'];
const REPEATS = new Set(['once', 'daily', 'weekdays', 'weekly', 'none']);
const IMPACT_RANK = { low: 0, medium: 1, high: 2 };
const CHANNEL_KEYS = ['inApp', 'push', 'telegram'];
const GRACE_MS = 60 * 60 * 1000; // deliver a reminder up to 1h late (server restart), never stale days later

const DEFAULT_SETTINGS = {
  digestEnabled: false,
  digestTime: '08:00',
  digestChannels: { inApp: true, push: false, telegram: true },
  highImpact: {
    enabled: false,
    block: false,
    beforeMinutes: 30,
    afterMinutes: 30,
    minImpact: 'high',
    categories: ['economic', 'crypto'],
  },
};

function clone(v) { return v == null ? null : JSON.parse(JSON.stringify(v)); }
function round(v, dp = 6) { if (!Number.isFinite(v)) return v; const p = Math.pow(10, dp); return Math.round(v * p) / p; }
function hashId(text) { return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16); }
function normKey(v) { return String(v == null ? '' : v).trim().toLowerCase(); }

function parseHHMM(raw) {
  if (raw == null || raw === '') return null;
  const m = String(raw).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(mi) || h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return { h, m: mi, minutes: h * 60 + mi, text: `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}` };
}

function parseStartsAt(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Accept either ms or seconds epoch; seconds are rare but unambiguous below 1e11.
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  const s = String(raw).trim();
  if (/^\d+$/.test(s)) return parseStartsAt(Number(s));
  const t = Date.parse(s);
  if (Number.isFinite(t)) return t;
  return null;
}

function normalizeChannels(raw) {
  const out = { inApp: true, push: false, telegram: true };
  if (Array.isArray(raw)) {
    out.inApp = false; out.push = false; out.telegram = false;
    for (const k of raw) if (CHANNEL_KEYS.includes(k)) out[k] = true;
    return out;
  }
  if (raw && typeof raw === 'object') {
    if (raw.inApp !== undefined || raw.push !== undefined || raw.telegram !== undefined) {
      out.inApp = raw.inApp !== undefined ? !!raw.inApp : true;
      out.push = !!raw.push;
      out.telegram = raw.telegram !== undefined ? !!raw.telegram : true;
    }
  }
  return out;
}

function normalizeImpact(raw) {
  const s = normKey(raw);
  if (s === 'high' || s === '3') return 'high';
  if (s === 'medium' || s === 'med' || s === '2') return 'medium';
  return 'low';
}

function normalizeEvent(input, opts = {}) {
  if (!input || typeof input !== 'object') return null;
  const title = String(input.title || input.event || input.name || '').trim();
  if (!title) return null;
  let startsAt = parseStartsAt(input.startsAt != null ? input.startsAt : input.startAt);
  if (startsAt == null && (input.date || input.date_event)) {
    const date = String(input.date || input.date_event).trim();
    const time = String(input.time || '00:00').trim();
    // ForexFactory style MM-DD-YYYY is normalized by research, but accept it too.
    let isoDate = date;
    const m = date.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
    if (m) isoDate = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    const hm = time.match(/^(\d{1,2}):(\d{2})/);
    const t = Date.parse(`${isoDate}T${hm ? `${hm[1].padStart(2, '0')}:${hm[2]}:00` : '00:00:00'}Z`);
    if (Number.isFinite(t)) startsAt = t;
  }
  if (!Number.isFinite(startsAt)) return null;
  if (opts.notPast && startsAt < (opts.now || Date.now()) - 24 * 3600e3) { /* keep recent past events for context; never filter hard here */ }
  const rawSource = String(input.source || '').trim().toLowerCase();
  let category = normKey(input.category);
  if (!category) {
    if (rawSource.includes('crypto') || rawSource.includes('coinmarket')) category = 'crypto';
    else if (rawSource === 'user' || rawSource === 'custom' || opts.category === 'user') category = 'user';
    else category = 'economic';
  }
  if (!CATEGORIES.includes(category)) category = category || 'economic';
  let source = input.source ? String(input.source).trim() : (category === 'crypto' ? 'crypto-events' : category === 'user' ? 'user' : 'economic-calendar');
  if (category === 'user' && (!input.source || source === 'user')) source = 'user';
  const impact = normalizeImpact(input.impact);
  const currency = input.currency || input.country ? String(input.currency || input.country).slice(0, 12) : undefined;
  const symbol = input.symbol || input.coin ? String(input.symbol || input.coin).toUpperCase().slice(0, 24) : undefined;
  const baseKey = [source, category, title.toLowerCase(), startsAt, currency || '', symbol || ''].join('|');
  const rawId = input.id != null ? String(input.id).trim() : '';
  const id = (/^[A-Za-z0-9_.:-]{1,120}$/.test(rawId) ? rawId : `ev_${hashId(baseKey)}`).slice(0, 120);
  const ev = { id, source, title: title.slice(0, 240), category, impact, startsAt };
  if (currency) ev.currency = currency;
  if (symbol) ev.symbol = symbol;
  if (input.detail) ev.detail = String(input.detail).slice(0, 300);
  return ev;
}

function createReminderStore(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || path.join(__dirname, '..', 'data', 'reminders'));
  const file = path.join(dataDir, 'reminders.json');
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const notify = typeof opts.notify === 'function' ? opts.notify : null;
  const push = typeof opts.push === 'function' ? opts.push : null;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const maxEvents = Number.isFinite(opts.maxEvents) ? opts.maxEvents : MAX_EVENTS;

  let state = {
    version: 1,
    events: [],
    reminders: [],
    notifications: [],
    sent: {},
    settings: clone(DEFAULT_SETTINGS),
    digestSent: {},
    lastSyncAt: null,
    lastSyncResult: null,
    updatedAt: now(),
  };

  let timer = null;
  let ticking = false;

  function mergeSettings(raw) {
    const out = clone(DEFAULT_SETTINGS);
    if (!raw || typeof raw !== 'object') return out;
    if (raw.digestEnabled !== undefined) out.digestEnabled = !!raw.digestEnabled;
    const dt = parseHHMM(raw.digestTime);
    if (dt) out.digestTime = dt.text;
    if (raw.digestChannels) out.digestChannels = normalizeChannels(raw.digestChannels);
    if (raw.highImpact && typeof raw.highImpact === 'object') {
      const hi = raw.highImpact;
      const d = out.highImpact;
      if (hi.enabled !== undefined) d.enabled = !!hi.enabled;
      if (hi.block !== undefined) d.block = !!hi.block;
      if (Number.isFinite(Number(hi.beforeMinutes)) && Number(hi.beforeMinutes) >= 0) d.beforeMinutes = Math.min(24 * 60, Number(hi.beforeMinutes));
      if (Number.isFinite(Number(hi.afterMinutes)) && Number(hi.afterMinutes) >= 0) d.afterMinutes = Math.min(24 * 60, Number(hi.afterMinutes));
      if (hi.minImpact) d.minImpact = normalizeImpact(hi.minImpact);
      if (Array.isArray(hi.categories)) {
        const cats = hi.categories.map(normKey).filter(c => CATEGORIES.includes(c));
        if (cats.length) d.categories = Array.from(new Set(cats));
      }
    }
    return out;
  }

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') {
        state.events = Array.isArray(raw.events) ? raw.events.filter(e => e && typeof e === 'object' && e.id).slice(0, maxEvents) : [];
        state.reminders = Array.isArray(raw.reminders) ? raw.reminders.filter(r => r && typeof r === 'object' && r.id).slice(0, MAX_REMINDERS) : [];
        state.notifications = Array.isArray(raw.notifications) ? raw.notifications.slice(0, MAX_NOTIFICATIONS) : [];
        state.sent = raw.sent && typeof raw.sent === 'object' ? raw.sent : {};
        state.digestSent = raw.digestSent && typeof raw.digestSent === 'object' ? raw.digestSent : {};
        state.settings = mergeSettings(raw.settings);
        state.lastSyncAt = Number.isFinite(Number(raw.lastSyncAt)) ? Number(raw.lastSyncAt) : null;
        state.lastSyncResult = raw.lastSyncResult && typeof raw.lastSyncResult === 'object' ? raw.lastSyncResult : null;
        state.updatedAt = Number(raw.updatedAt) || now();
      }
    } catch (_) { /* fresh store */ }
  }

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      state.updatedAt = now();
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) { log('error', 'reminder store save failed', { err: e.message }); }
  }

  function pruneMap(map, max) {
    const keys = Object.keys(map || {});
    if (keys.length <= max) return;
    keys.sort((a, b) => (Number(map[a]) || 0) - (Number(map[b]) || 0));
    for (const k of keys.slice(0, keys.length - max)) delete map[k];
  }

  function findEvent(id) { return state.events.find(e => e.id === id) || null; }
  function findReminder(id) { return state.reminders.find(r => r.id === id) || null; }

  // Stable logical identity for a feed event (title/source/currency/symbol),
  // independent of its time. Used to detect that an event was moved so its
  // existing id is kept (and reminders bound to it stay bound).
  function eventSignature(ev) {
    return [ev.source, ev.category, String(ev.title || '').toLowerCase(), ev.currency || '', ev.symbol || ''].join('|');
  }
  // A move is a shift of the same upcoming event, not a new daily occurrence:
  // exact matches are claimed first, and unmatched feed rows only inherit a
  // same-signature event strictly less than 24h away (weekly/daily repeats are
  // outside or on the boundary and become distinct events).
  const MOVE_MATCH_WINDOW_MS = 24 * 3600e3;

  function upsertEvents(list) {
    if (!Array.isArray(list)) list = list ? [list] : [];
    let added = 0, updated = 0, skipped = 0;
    const out = [];
    // Calendar rows arrive as { event, date, time, impact, currency } from research.
    const prepared = [];
    for (const raw of list) {
      const explicitId = !!(raw && typeof raw === 'object' && raw.id != null && String(raw.id).trim() !== '');
      const ev = normalizeEvent(raw);
      if (!ev) { skipped++; continue; }
      prepared.push({ ev, explicitId });
    }
    const claimed = new Set();
    const resolved = prepared.map(({ ev, explicitId }) => {
      const idx = state.events.findIndex(e => e.id === ev.id);
      if (idx >= 0) claimed.add(idx);
      return { ev, explicitId, idx };
    });
    for (const item of resolved) {
      if (item.idx >= 0 || item.explicitId) continue;
      // A moved feed event changes startsAt (and therefore its deterministic
      // id). Match it to the closest unclaimed same-signature event and keep
      // that existing id so bound reminders follow the move.
      const sig = eventSignature(item.ev);
      let best = -1, bestDist = Infinity;
      for (let i = 0; i < state.events.length; i++) {
        if (claimed.has(i)) continue;
        const cur = state.events[i];
        if (eventSignature(cur) !== sig) continue;
        const dist = Math.abs(cur.startsAt - item.ev.startsAt);
        if (dist < MOVE_MATCH_WINDOW_MS && dist < bestDist) { best = i; bestDist = dist; }
      }
      if (best >= 0) {
        item.idx = best;
        item.ev.id = state.events[best].id;
        claimed.add(best);
      }
    }
    for (const item of resolved) {
      const ev = item.ev;
      const idx = item.idx;
      if (idx >= 0) {
        const prev = state.events[idx];
        const changed = prev.startsAt !== ev.startsAt || prev.title !== ev.title || prev.impact !== ev.impact || prev.category !== ev.category || prev.currency !== ev.currency || prev.symbol !== ev.symbol;
        state.events[idx] = ev;
        if (changed) updated++;
      } else {
        state.events.push(ev);
        added++;
      }
      out.push(ev);
    }
    state.events.sort((a, b) => a.startsAt - b.startsAt);
    if (state.events.length > maxEvents) state.events = state.events.slice(0, maxEvents);
    if (added || updated || skipped === 0 && list.length) save();
    return { ok: true, added, updated, skipped, events: out };
  }

  function upsertEvent(input) { return upsertEvents([input]); }

  function removeEvent(id) {
    const idx = state.events.findIndex(e => e.id === id);
    if (idx < 0) return { ok: false, error: 'event not found' };
    state.events.splice(idx, 1);
    save();
    return { ok: true };
  }

  function ingestCalendar(rows) {
    if (!Array.isArray(rows)) return { ok: true, added: 0, updated: 0, skipped: 0 };
    return upsertEvents(rows.map(r => ({ ...r, title: r.title || r.event, category: 'economic', source: r.source || 'economic-calendar' })));
  }

  function ingestCryptoEvents(rows) {
    if (!Array.isArray(rows)) return { ok: true, added: 0, updated: 0, skipped: 0 };
    return upsertEvents(rows.map(r => ({
      ...r,
      title: r.title || r.name,
      category: 'crypto',
      source: 'crypto-events',
      startsAt: r.startsAt != null ? r.startsAt : (r.date_event || r.date || r.startsAt),
      symbol: r.symbol || (Array.isArray(r.coins) ? r.coins[0] : (r.coins || undefined)),
    })));
  }

  function validateReminder(input, at = now()) {
    const b = input && typeof input === 'object' ? input : {};
    const eventId = b.eventId ? String(b.eventId).slice(0, 120) : null;
    const category = b.category != null && b.category !== '' ? normKey(b.category).slice(0, 40) : null;
    const rawTime = b.time != null && b.time !== '' ? b.time : null;
    const timeParsed = rawTime != null ? parseHHMM(rawTime) : null;
    if (rawTime != null && !timeParsed) return { error: 'time must be HH:MM (UTC)' };
    if (!eventId && !category && !timeParsed) return { error: 'reminder needs an eventId, a category or a time' };
    if (eventId && !findEvent(eventId)) return { error: 'eventId not found' };
    if (category && eventId) {
      // eventId takes precedence
    }
    let repeatRaw = b.repeat != null ? normKey(b.repeat) : '';
    if (repeatRaw === 'true') repeatRaw = 'daily';
    if (repeatRaw === 'false') repeatRaw = 'once';
    let repeat;
    if (timeParsed) {
      if (['daily', 'weekdays', 'weekly'].includes(repeatRaw)) repeat = repeatRaw;
      else if (!repeatRaw || repeatRaw === 'none') repeat = 'once';
      else if (repeatRaw === 'once') repeat = 'once';
      else return { error: 'repeat must be once, daily, weekdays or weekly for a timed reminder' };
    } else {
      // Event/category reminders fire once per event occurrence (repeats if the event recurs as a new event).
      if (repeatRaw && !['none', 'once', 'event'].includes(repeatRaw)) return { error: 'event reminders fire once per event; repeat must be none or once' };
      repeat = 'none';
    }
    let offsetMinutes = 0;
    if (b.offsetMinutes !== undefined && b.offsetMinutes !== null && b.offsetMinutes !== '') {
      offsetMinutes = Number(b.offsetMinutes);
      if (!Number.isFinite(offsetMinutes) || offsetMinutes < 0 || offsetMinutes > 30 * 24 * 60) return { error: 'offsetMinutes must be between 0 and 43200' };
    } else if (b.offsetMinutes === undefined && b.offset != null && b.offset !== '') {
      // Convenience: offset in minutes or shorthand "1d"/"1h"/"15m".
      const s = String(b.offset).trim().toLowerCase();
      const m = s.match(/^(\d+(?:\.\d+)?)\s*(d|h|m)$/);
      if (m) offsetMinutes = Number(m[1]) * (m[2] === 'd' ? 1440 : m[2] === 'h' ? 60 : 1);
      else offsetMinutes = Number(s);
      if (!Number.isFinite(offsetMinutes) || offsetMinutes < 0 || offsetMinutes > 30 * 24 * 60) return { error: 'offset must be between 0 and 43200 minutes' };
    }
    const channels = normalizeChannels(b.channels);
    const enabled = b.enabled !== undefined ? !!b.enabled : true;
    const label = b.label || b.title ? String(b.label || b.title).slice(0, 160) : '';
    let scheduledAt = null;
    if (timeParsed && !eventId && !category && repeat === 'once') {
      if (b.scheduledAt != null && Number.isFinite(Number(b.scheduledAt))) scheduledAt = Number(b.scheduledAt);
      else scheduledAt = nextClockTime(timeParsed, at).getTime();
    }
    const weekday = Number.isFinite(Number(b.weekday)) && Number(b.weekday) >= 0 && Number(b.weekday) <= 6
      ? Math.floor(Number(b.weekday)) : (timeParsed && repeat === 'weekly' ? new Date(nextClockTime(timeParsed, at).getTime()).getUTCDay() : null);
    const cfg = {
      eventId, category,
      repeat,
      offsetMinutes,
      time: timeParsed ? timeParsed.text : null,
      channels,
      enabled,
      label,
      weekday,
      scheduledAt,
    };
    const idSrc = JSON.stringify([cfg.eventId, cfg.category, cfg.repeat, cfg.offsetMinutes, cfg.time, cfg.channels, cfg.label, cfg.scheduledAt]);
    cfg.id = String(b.id && /^[A-Za-z0-9_.:-]{1,120}$/.test(String(b.id)) ? b.id : `rem_${hashId(idSrc)}`).slice(0, 120);
    return { cfg };
  }

  function createReminder(input, at = now()) {
    const v = validateReminder(input, at);
    if (v.error) return { ok: false, code: 'bad_reminder', error: v.error };
    const cfg = v.cfg;
    const existing = findReminder(cfg.id);
    if (existing) return { ok: true, reminder: clone(existing), duplicate: true };
    const r = {
      ...cfg,
      createdAt: at,
      updatedAt: at,
      lastSentAt: null,
      lastEventId: null,
      lastScheduledAt: null,
    };
    state.reminders.unshift(r);
    if (state.reminders.length > MAX_REMINDERS) state.reminders.length = MAX_REMINDERS;
    save();
    return { ok: true, reminder: clone(r) };
  }

  function updateReminder(id, patch = {}, at = now()) {
    const r = findReminder(id);
    if (!r) return { ok: false, code: 'not_found', error: 'reminder not found' };
    if (patch.enabled !== undefined) r.enabled = !!patch.enabled;
    if (patch.channels !== undefined) r.channels = normalizeChannels(patch.channels);
    if (patch.offsetMinutes !== undefined || patch.offset !== undefined) {
      const v = validateReminder({ ...r, ...patch, eventId: r.eventId, category: patch.category !== undefined ? patch.category : r.category, time: r.time }, at);
      if (v.error) return { ok: false, code: 'bad_reminder', error: v.error };
      r.offsetMinutes = v.cfg.offsetMinutes;
    }
    if (patch.label !== undefined || patch.title !== undefined) r.label = String(patch.label || patch.title || '').slice(0, 160);
    r.updatedAt = at;
    save();
    return { ok: true, reminder: clone(r) };
  }

  function deleteReminder(id) {
    const idx = state.reminders.findIndex(r => r.id === id);
    if (idx < 0) return { ok: false, code: 'not_found', error: 'reminder not found' };
    state.reminders.splice(idx, 1);
    save();
    return { ok: true };
  }

  function listReminders() { return state.reminders.map(clone); }
  function listEvents() { return state.events.slice().sort((a, b) => a.startsAt - b.startsAt).map(clone); }
  function markNotificationDelivered(id, channel = 'telegram') {
    const n = state.notifications.find(x => x.id === id);
    if (!n) return { ok: false, code: 'not_found', error: 'notification not found' };
    if (!['inApp', 'push', 'telegram'].includes(channel)) return { ok: false, code: 'bad_channel', error: 'unknown channel' };
    if (!n.delivered) n.delivered = { inApp: false, push: false, telegram: false };
    n.delivered[channel] = true;
    save();
    return { ok: true, notification: clone(n) };
  }
  function listNotifications(limit = 50) {
    const n = Math.min(Math.max(Number(limit) || 50, 1), MAX_NOTIFICATIONS);
    return state.notifications.slice(0, n).map(clone);
  }
  function getSettings() { return clone(state.settings); }

  // Persist the outcome of a background calendar/crypto refresh.
  function recordSync(result, at = now()) {
    state.lastSyncAt = Number.isFinite(Number(at)) ? Number(at) : now();
    state.lastSyncResult = result && typeof result === 'object' ? clone(result) : null;
    save();
    return { ok: true, lastSyncAt: state.lastSyncAt };
  }

  function updateSettings(patch = {}) {
    const cur = clone(state.settings);
    if (patch.digestEnabled !== undefined) cur.digestEnabled = !!patch.digestEnabled;
    if (patch.digestTime !== undefined) {
      const dt = parseHHMM(patch.digestTime);
      if (!dt) return { ok: false, code: 'bad_settings', error: 'digestTime must be HH:MM (UTC)' };
      cur.digestTime = dt.text;
    }
    if (patch.digestChannels !== undefined) cur.digestChannels = normalizeChannels(patch.digestChannels);
    if (patch.highImpact !== undefined) {
      if (!patch.highImpact || typeof patch.highImpact !== 'object') return { ok: false, code: 'bad_settings', error: 'highImpact must be an object' };
      cur.highImpact = mergeSettings({ highImpact: { ...cur.highImpact, ...patch.highImpact } }).highImpact;
    }
    state.settings = mergeSettings(cur);
    save();
    return { ok: true, settings: getSettings() };
  }

  // ── time helpers ──────────────────────────────────────────────────────
  function utcDayStart(ms) {
    const d = new Date(ms);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }
  function utcDateKey(ms) { return new Date(ms).toISOString().slice(0, 10); }
  function nextClockTime(parsed, fromMs) {
    const d = new Date(fromMs);
    let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), parsed.h, parsed.m, 0, 0);
    if (t < fromMs - 1000) t += 24 * 3600e3;
    return new Date(t);
  }
  function offsetLabel(min) {
    const m = Number(min) || 0;
    if (m === 0) return 'at start';
    if (m % 1440 === 0) return `${m / 1440}d before`;
    if (m % 60 === 0) return `${m / 60}h before`;
    return `${m}m before`;
  }

  function formatReminderText(event, reminder, scheduledAt) {
    const when = new Date(event.startsAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    const impact = event.impact ? ` · ${event.impact} impact` : '';
    const off = reminder.offsetMinutes ? offsetLabel(reminder.offsetMinutes) : 'at start';
    return `⏰ ${event.title} (${event.category}${impact}) ${off} — ${when}${reminder.label ? ` [${reminder.label}]` : ''}`;
  }

  function recordAndQueue(key, at, { title, text, channels, reminderId, eventId, scheduledAt, kind }) {
    if (state.sent[key] != null) return null;
    state.sent[key] = at;
    pruneMap(state.sent, MAX_SENT);
    if (reminderId) {
      const r = findReminder(reminderId);
      if (r) { r.lastSentAt = at; r.lastEventId = eventId || null; r.lastScheduledAt = scheduledAt || at; r.updatedAt = at; }
    }
    const n = {
      id: `ntf_${hashId(key)}`,
      at,
      kind: kind || 'reminder',
      reminderId: reminderId || null,
      eventId: eventId || null,
      title: title || '',
      text: text || '',
      channels: normalizeChannels(channels),
      delivered: { inApp: false, push: false, telegram: false },
    };
    state.notifications.unshift(n);
    if (state.notifications.length > MAX_NOTIFICATIONS) state.notifications.length = MAX_NOTIFICATIONS;
    // Persist the occurrence BEFORE delivery → at-most-once across restarts.
    save();
    return n;
  }

  async function deliver(n) {
    const ch = n.channels || {};
    if (ch.inApp) n.delivered.inApp = true;
    if (ch.push) {
      if (push) {
        try { const out = await push(n); n.delivered.push = out !== false; }
        catch (e) { log('warn', 'reminder push failed', { err: e && e.message }); }
      } else {
        // No external push transport: the browser polls /notifications and
        // raises a Notification for queued push deliveries.
        n.delivered.push = true;
      }
    }
    if (ch.telegram && notify) {
      try { const out = await notify(n.text, n); n.delivered.telegram = out !== false; }
      catch (e) { log('warn', 'reminder telegram failed', { err: e && e.message }); }
    }
    save();
  }

  function eventImpactAtLeast(event, minImpact) {
    return (IMPACT_RANK[event.impact] || 0) >= (IMPACT_RANK[minImpact] || 2);
  }

  async function fireForEvent(reminder, event, at) {
    const offsetMs = (Number(reminder.offsetMinutes) || 0) * 60e3;
    const fireAt = event.startsAt - offsetMs;
    if (at < fireAt) return null;
    if (at > event.startsAt + GRACE_MS) return null; // stale occurrence
    const key = `${reminder.id}|ev|${event.id}|${event.startsAt}`;
    if (state.sent[key] != null) return null;
    const text = formatReminderText(event, reminder, fireAt);
    const n = recordAndQueue(key, at, {
      kind: 'reminder', title: event.title, text,
      channels: reminder.channels, reminderId: reminder.id, eventId: event.id, scheduledAt: fireAt,
    });
    if (!n) return null;
    await deliver(n);
    return n;
  }

  function matchesWeekday(reminder, date) {
    const day = new Date(date).getUTCDay(); // 0 Sun .. 6 Sat
    if (reminder.repeat === 'weekdays') return day >= 1 && day <= 5;
    if (reminder.repeat === 'weekly') {
      const wd = Number.isFinite(Number(reminder.weekday)) ? Number(reminder.weekday) : new Date(reminder.createdAt || date).getUTCDay();
      return day === wd;
    }
    return true;
  }

  async function fireClock(reminder, at) {
    const parsed = parseHHMM(reminder.time);
    if (!parsed) return null;
    if (reminder.repeat === 'once') {
      let scheduled = Number.isFinite(Number(reminder.scheduledAt)) ? Number(reminder.scheduledAt) : nextClockTime(parsed, Number(reminder.createdAt) || at).getTime();
      if (at < scheduled) return null;
      if (at > scheduled + GRACE_MS) return null;
      const key = `${reminder.id}|once|${scheduled}`;
      if (state.sent[key] != null) return null;
      const label = reminder.label || `Reminder ${reminder.time} UTC`;
      const text = `⏰ ${label} — ${new Date(scheduled).toISOString().replace('T', ' ').slice(0, 16)} UTC`;
      const n = recordAndQueue(key, at, {
        kind: 'reminder', title: label, text, channels: reminder.channels,
        reminderId: reminder.id, scheduledAt: scheduled,
      });
      if (!n) return null;
      await deliver(n);
      return n;
    }
    // Daily / weekdays / weekly: today's UTC occurrence.
    const day = utcDayStart(at);
    const scheduled = Date.UTC(new Date(day).getUTCFullYear(), new Date(day).getUTCMonth(), new Date(day).getUTCDate(), parsed.h, parsed.m, 0, 0);
    if (at < scheduled) return null;
    if (at > scheduled + GRACE_MS) return null;
    if (!matchesWeekday(reminder, scheduled)) return null;
    const dateKey = utcDateKey(scheduled);
    const key = `${reminder.id}|clk|${dateKey}`;
    if (state.sent[key] != null) return null;
    const label = reminder.label || `Reminder ${reminder.time} UTC`;
    const text = `⏰ ${label} — ${dateKey} ${reminder.time} UTC${reminder.repeat !== 'once' ? ` (${reminder.repeat})` : ''}`;
    const n = recordAndQueue(key, at, {
      kind: 'reminder', title: label, text, channels: reminder.channels,
      reminderId: reminder.id, scheduledAt: scheduled,
    });
    if (!n) return null;
    await deliver(n);
    return n;
  }

  async function fireDigest(at) {
    const s = state.settings;
    if (!s.digestEnabled) return null;
    const parsed = parseHHMM(s.digestTime);
    if (!parsed) return null;
    const day = utcDayStart(at);
    const d = new Date(day);
    const scheduled = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), parsed.h, parsed.m, 0, 0);
    if (at < scheduled || at > scheduled + GRACE_MS) return null;
    const key = `digest|${utcDateKey(scheduled)}`;
    if (state.sent[key] != null || state.digestSent[key] != null) return null;
    const until = day + 48 * 3600e3;
    const events = state.events.filter(e => e.startsAt >= day && e.startsAt < until).slice(0, 30);
    const lines = [`🗓 Daily digest — ${utcDateKey(day)} (UTC)`];
    if (!events.length) lines.push('No scheduled events in the next 48 hours.');
    for (const e of events.slice(0, 20)) {
      const t = new Date(e.startsAt).toISOString().slice(5, 16).replace('T', ' ');
      lines.push(`• ${t} UTC — ${e.title}${e.impact === 'high' ? ' (HIGH)' : ''}`);
    }
    if (events.length > 20) lines.push(`…and ${events.length - 20} more`);
    const text = lines.join('\n');
    const n = recordAndQueue(key, at, {
      kind: 'digest', title: 'Daily digest', text,
      channels: s.digestChannels, scheduledAt: scheduled,
    });
    if (!n) return null;
    state.digestSent[key] = at;
    pruneMap(state.digestSent, 400);
    save();
    await deliver(n);
    return n;
  }

  /** Run one scheduler pass. Returns delivered notifications. */
  async function tick(at = now()) {
    if (ticking) return { fired: [], at };
    ticking = true;
    const fired = [];
    try {
      for (const r of state.reminders.slice()) {
        if (!r.enabled) continue;
        if (r.eventId) {
          const ev = findEvent(r.eventId);
          if (ev) { const n = await fireForEvent(r, ev, at); if (n) fired.push(n); }
        } else if (r.category) {
          const cat = normKey(r.category);
          for (const ev of state.events) {
            if (normKey(ev.category) !== cat) continue;
            const n = await fireForEvent(r, ev, at);
            if (n) fired.push(n);
          }
        } else if (r.time) {
          const n = await fireClock(r, at);
          if (n) fired.push(n);
        }
      }
      const dg = await fireDigest(at);
      if (dg) fired.push(dg);
    } finally { ticking = false; }
    return { fired, at };
  }

  /** Optional trade guard around high-impact events. */
  function tradeGuard(at = now()) {
    const cfg = state.settings.highImpact;
    if (!cfg || !cfg.enabled) return { blocked: false, warning: false, reason: null, event: null };
    const cats = cfg.categories && cfg.categories.length ? cfg.categories : ['economic', 'crypto'];
    let found = null;
    for (const ev of state.events) {
      if (!cats.includes(ev.category)) continue;
      if (!eventImpactAtLeast(ev, cfg.minImpact || 'high')) continue;
      const from = ev.startsAt - (Number(cfg.beforeMinutes) || 0) * 60e3;
      const to = ev.startsAt + (Number(cfg.afterMinutes) || 0) * 60e3;
      if (at < from || at > to) continue;
      const dist = Math.round((ev.startsAt - at) / 60e3);
      const when = dist >= 0 ? `in ${dist}m` : `${Math.abs(dist)}m ago`;
      if (!found || Math.abs(ev.startsAt - at) < Math.abs(found.startsAt - at)) found = { ev, dist, when };
    }
    if (!found) return { blocked: false, warning: false, reason: null, event: null };
    const reason = `High-impact event ${found.ev.title} (${found.when})`;
    return { blocked: !!cfg.block, warning: true, reason, event: clone(found.ev), minutesTo: found.dist };
  }

  function localDayBounds(view, at, tzOffsetMinutes) {
    // tzOffsetMinutes follows JS Date.getTimezoneOffset(): minutes to ADD to local to get UTC (e.g. UTC+2 => -120).
    const off = Number.isFinite(Number(tzOffsetMinutes)) ? Number(tzOffsetMinutes) * 60e3 : 0;
    const localNow = at - off;
    const d = new Date(localNow);
    const localMid = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const start = localMid + off;
    const dayMs = 24 * 3600e3;
    if (view === 'today') return { from: start, to: start + dayMs };
    if (view === 'tomorrow') return { from: start + dayMs, to: start + 2 * dayMs };
    return { from: start, to: null };
  }

  function listEventsByView(opts = {}) {
    const at = Number.isFinite(Number(opts.at)) ? Number(opts.at) : now();
    const bounds = localDayBounds(opts.view || 'upcoming', at, opts.tzOffsetMinutes);
    let list = state.events.filter(e => e.startsAt >= bounds.from && (bounds.to == null || e.startsAt < bounds.to));
    if (opts.category) list = list.filter(e => e.category === normKey(opts.category));
    if (opts.impact) list = list.filter(e => e.impact === normalizeImpact(opts.impact));
    return list.sort((a, b) => a.startsAt - b.startsAt).map(clone);
  }

  function view(opts = {}) {
    const at = Number.isFinite(Number(opts.at)) ? Number(opts.at) : now();
    const tz = opts.tzOffsetMinutes;
    return {
      ok: true,
      serverTime: at,
      timeZoneOffsetMinutes: Number.isFinite(Number(tz)) ? Number(tz) : 0,
      today: listEventsByView({ view: 'today', at, tzOffsetMinutes: tz, category: opts.category }),
      tomorrow: listEventsByView({ view: 'tomorrow', at, tzOffsetMinutes: tz, category: opts.category }),
      upcoming: listEventsByView({ view: 'upcoming', at, tzOffsetMinutes: tz, category: opts.category }),
      reminders: listReminders(),
      settings: getSettings(),
      notifications: listNotifications(Number(opts.limit) || 50),
      guard: tradeGuard(at),
    };
  }

  let lastCalendarSync = 0;
  function noteCalendarSync(at = now()) { lastCalendarSync = at; }

  function startScheduler(intervalMs = 15_000) {
    if (timer) return;
    timer = setInterval(() => {
      Promise.resolve(tick()).catch(e => log('warn', 'reminder tick failed', { err: e && e.message }));
    }, Math.max(1000, intervalMs));
    if (timer.unref) timer.unref();
  }
  function stopScheduler() { if (timer) { clearInterval(timer); timer = null; } }

  load();
  return {
    file, dataDir,
    upsertEvents, upsertEvent, removeEvent, ingestCalendar, ingestCryptoEvents,
    listEvents: () => state.events.slice().sort((a, b) => a.startsAt - b.startsAt).map(clone),
    listNotifications, markNotificationDelivered, getSettings, updateSettings, recordSync,
    createReminder, updateReminder, deleteReminder, listReminders,
    tick, tradeGuard, view, startScheduler, stopScheduler,
    _validateReminder: validateReminder, _parseHHMM: parseHHMM, _nextClockTime: nextClockTime,
    _state: state,
  };
}

module.exports = {
  createReminderStore, normalizeEvent, parseHHMM, parseStartsAt, normalizeChannels,
  DEFAULT_SETTINGS, CATEGORIES, normalizeImpact,
};
