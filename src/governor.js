'use strict';
/**
 * governor.js — per-provider rate budget tracking.
 *
 * Each provider in providers.js can declare limits: { perMinute, perDay }.
 * Interactive clicks get priority over background refreshes: a background
 * caller may not consume the last ~20% of a budget, so a user click still has
 * headroom when a refresh loop is running.
 *
 * Usage is kept in memory and optionally persisted to data/usage.json so the
 * Settings meter survives a server restart within the same day.
 */
const fs = require('fs');
const path = require('path');

const MINUTE_MS = 60 * 1000;

function dayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function createGovernor({ providers = [], now = () => Date.now(), storeFile = null, backgroundReserve = 0.2 } = {}) {
  const byId = {};
  for (const p of providers) byId[p.id] = p;
  const state = {}; // id -> { day, dayCount, minute: [timestamps] }

  function loadPersisted() {
    if (!storeFile) return;
    try {
      const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      const today = dayKey(now());
      for (const [id, rec] of Object.entries(raw || {})) {
        if (!rec || typeof rec !== 'object') continue;
        state[id] = {
          day: rec.day === today ? today : today,
          dayCount: rec.day === today ? (Number(rec.dayCount) || 0) : 0,
          minute: [],
        };
      }
    } catch (_) { /* no usage file yet */ }
  }

  function persist() {
    if (!storeFile) return;
    try {
      const dir = path.dirname(storeFile);
      fs.mkdirSync(dir, { recursive: true });
      const out = {};
      for (const [id, rec] of Object.entries(state)) {
        if (rec.dayCount || rec.minute.length) out[id] = { day: rec.day, dayCount: rec.dayCount };
      }
      const tmp = `${storeFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
      fs.renameSync(tmp, storeFile);
    } catch (_) { /* best effort */ }
  }

  function rec(id) {
    const t = now();
    let r = state[id];
    if (!r) r = state[id] = { day: dayKey(t), dayCount: 0, minute: [] };
    const today = dayKey(t);
    if (r.day !== today) { r.day = today; r.dayCount = 0; }
    r.minute = r.minute.filter(ts => t - ts < MINUTE_MS);
    return r;
  }

  function limitsFor(id) {
    const p = byId[id];
    const l = p && p.limits ? p.limits : {};
    return { perMinute: l.perMinute || null, perDay: l.perDay || null };
  }

  function usage(id) {
    const t = now();
    const r = rec(id);
    const l = limitsFor(id);
    const oldest = r.minute.length ? Math.min(...r.minute) : null;
    const midnight = Date.UTC(t ? new Date(t).getUTCFullYear() : 0, new Date(t).getUTCMonth(), new Date(t).getUTCDate() + 1);
    return {
      minute: r.minute.length,
      perMinute: l.perMinute,
      minuteRemaining: l.perMinute == null ? null : Math.max(0, l.perMinute - r.minute.length),
      minuteResetInMs: oldest == null ? 0 : Math.max(0, MINUTE_MS - (t - oldest)),
      day: r.dayCount,
      perDay: l.perDay,
      dayRemaining: l.perDay == null ? null : Math.max(0, l.perDay - r.dayCount),
      dayResetsAt: new Date(midnight).toISOString(),
    };
  }

  /** Check if a call is allowed. priority: 'interactive' (default) or 'background'. */
  function canUse(id, priority = 'interactive') {
    const u = usage(id);
    if (u.perMinute != null) {
      if (u.minute >= u.perMinute) return { ok: false, reason: `per-minute limit reached (${u.minute}/${u.perMinute})`, retryInMs: u.minuteResetInMs };
      if (priority === 'background') {
        const reserve = Math.max(1, Math.ceil(u.perMinute * backgroundReserve));
        if (u.perMinute - u.minute <= reserve) return { ok: false, reason: 'per-minute budget reserved for interactive clicks', retryInMs: u.minuteResetInMs };
      }
    }
    if (u.perDay != null) {
      if (u.day >= u.perDay) return { ok: false, reason: `daily limit reached (${u.day}/${u.perDay})`, retryInMs: null, resetsAt: u.dayResetsAt };
      if (priority === 'background') {
        const reserve = Math.max(1, Math.ceil(u.perDay * backgroundReserve));
        if (u.perDay - u.day <= reserve) return { ok: false, reason: 'daily budget reserved for interactive clicks', retryInMs: null, resetsAt: u.dayResetsAt };
      }
    }
    return { ok: true };
  }

  /** Record one successful provider request. */
  function record(id) {
    const t = now();
    const r = rec(id);
    r.dayCount += 1;
    r.minute.push(t);
    persist();
    return usage(id);
  }

  function reset(id) {
    if (id) delete state[id]; else for (const k of Object.keys(state)) delete state[k];
    persist();
  }

  loadPersisted();
  return { usage, canUse, record, reset, limitsFor };
}

module.exports = { createGovernor, dayKey };
