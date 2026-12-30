/**
 * reminderPanel.js — Phase 6 events + reminders UI.
 * All scheduling/delivery happens server-side; times are stored in UTC and
 * rendered in the browser's local timezone.
 */
(function () {
  let _view = 'today';
  let _data = null;
  let _error = '';
  let _pollTimer = null;
  let _pushTimer = null;
  let _busy = false;
  let _seenNotif = null;

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function api(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {}, opts.method && opts.method !== 'GET' ? { 'X-Nexus-Settings': '1', 'Content-Type': 'application/json' } : {});
    return fetch(path, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined })
      .then(async r => {
        let j = {}; try { j = await r.json(); } catch (_) {}
        if (!r.ok || j.ok === false) { const e = new Error(j.error || `HTTP ${r.status}`); e.status = r.status; e.body = j; throw e; }
        return j;
      });
  }
  function fmtLocal(ms) {
    try { return new Date(ms).toLocaleString(undefined, { timeZoneName: 'short' }); } catch (_) { return new Date(ms).toISOString(); }
  }
  function fmtLocalTime(ms) {
    try { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (_) { return ''; }
  }
  function impactIcon(i) { return i === 'high' ? '🔴' : i === 'medium' ? '🟡' : '⚪'; }
  function channelsLabel(ch) {
    const a = [];
    if (ch?.inApp !== false) a.push('in-app');
    if (ch?.push) a.push('push');
    if (ch?.telegram !== false) a.push('Telegram');
    return a.join(' + ') || 'none';
  }
  function offsetLabel(m) {
    const n = Number(m) || 0;
    if (n === 0) return 'at start';
    if (n % 1440 === 0) return `${n / 1440}d before`;
    if (n % 60 === 0) return `${n / 60}h before`;
    return `${n}m before`;
  }

  function shell() {
    const el = document.getElementById('reminderPanel');
    if (!el || el.dataset.built) return;
    el.dataset.built = '1';
    el.innerHTML = `
      <div class="card" style="padding:14px;margin-bottom:14px;">
        <div class="card-hdr" style="padding:0 0 10px;">
          <span class="card-title">Event Reminders</span>
          <div style="display:flex;gap:6px;margin-left:auto;flex-wrap:wrap;">
            <button class="btn-sm" data-remview="today" onclick="reminderSetView('today')">Today</button>
            <button class="btn-sm" data-remview="tomorrow" onclick="reminderSetView('tomorrow')">Tomorrow</button>
            <button class="btn-sm" data-remview="upcoming" onclick="reminderSetView('upcoming')">Upcoming</button>
            <button class="btn-sm" onclick="renderReminderPanel(true)">⟳ Refresh</button>
          </div>
        </div>
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-bottom:8px;">Times are stored in UTC and shown in your local timezone (${esc(Intl.DateTimeFormat().resolvedOptions().timeZone || 'local')}). Reminders are delivered server-side with the browser closed; no duplicates after restart; moved events are rescheduled.</div>
        <div id="remGuard"></div>
        <div id="remEvents" style="margin-top:8px;"></div>
      </div>
      <div class="card" style="padding:14px;margin-bottom:14px;">
        <div class="card-hdr" style="padding:0 0 10px;"><span class="card-title">Custom Events &amp; Reminders</span></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-bottom:10px;">
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Your event title<br><input class="inp" id="remEvTitle" placeholder="e.g. CPI release" style="width:180px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">When (local)<br><input class="inp" id="remEvWhen" type="datetime-local"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Category<br><select class="inp" id="remEvCat"><option value="user">User</option><option value="economic">Economic</option><option value="crypto">Crypto</option></select></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Impact<br><select class="inp" id="remEvImpact"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
          <button class="btn-sm" onclick="reminderAddEvent()">＋ Add event</button>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-bottom:10px;border-top:1px solid var(--border2);padding-top:10px;">
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Remind me about<br><select class="inp" id="remTarget" style="min-width:190px;"></select></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Offset<br><select class="inp" id="remOffset"><option value="0">At start</option><option value="15">15 min before</option><option value="60">1 hour before</option><option value="240">4 hours before</option><option value="1440">1 day before</option></select></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Or timed (UTC HH:MM)<br><input class="inp" id="remTime" placeholder="15:30" style="width:90px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Repeat<br><select class="inp" id="remRepeat"><option value="once">Once</option><option value="daily">Daily</option><option value="weekdays">Weekdays</option><option value="weekly">Weekly</option></select></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Label<br><input class="inp" id="remLabel" placeholder="optional" style="width:120px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);"><input type="checkbox" id="remChInApp" checked/> In-app</label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);"><input type="checkbox" id="remChPush"/> Push</label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);"><input type="checkbox" id="remChTg" checked/> Telegram</label>
          <button class="btn-sm" onclick="reminderAdd()">⏰ Create reminder</button>
        </div>
        <div id="remError" style="font-family:var(--mono);font-size:10px;color:var(--red);margin-bottom:6px;"></div>
        <div id="remList"></div>
      </div>
      <div class="card" style="padding:14px;margin-bottom:14px;">
        <div class="card-hdr" style="padding:0 0 10px;"><span class="card-title">Digest &amp; High-Impact Guard</span></div>
        <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;">
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);"><input type="checkbox" id="remDigestOn"/> Daily digest</label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Digest time (UTC)<br><input class="inp" id="remDigestTime" placeholder="08:00" style="width:80px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);"><input type="checkbox" id="remDigestTg" checked/> Digest Telegram</label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);"><input type="checkbox" id="remHiOn"/> Warn around high-impact events</label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);"><input type="checkbox" id="remHiBlock"/> Block new trades in window</label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Before (min)<br><input class="inp" id="remHiBefore" type="number" min="0" value="30" style="width:75px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">After (min)<br><input class="inp" id="remHiAfter" type="number" min="0" value="30" style="width:75px;"/></label>
          <button class="btn-sm" onclick="reminderSaveSettings()">💾 Save settings</button>
        </div>
      </div>
      <div class="card" style="padding:14px;margin-bottom:14px;">
        <div class="card-hdr" style="padding:0 0 10px;"><span class="card-title">Recent Reminder Deliveries</span></div>
        <div id="remNotifs" class="scroll-area" style="max-height:220px;"></div>
      </div>`;
  }

  function renderEvents() {
    const el = document.getElementById('remEvents');
    if (!el || !_data) return;
    const list = _data[_view] || [];
    el.innerHTML = `<div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-bottom:6px;text-transform:uppercase;letter-spacing:.08em;">${esc(_view)} · ${list.length} event${list.length === 1 ? '' : 's'}</div>` +
      (list.length ? list.map(e => `<div style="display:flex;gap:8px;align-items:center;padding:5px 0;border-bottom:1px solid var(--border);flex-wrap:wrap;">
        <span style="font-family:var(--mono);font-size:11px;color:var(--muted);min-width:150px;">${esc(fmtLocal(e.startsAt))}</span>
        <span>${impactIcon(e.impact)}</span>
        <strong style="font-size:12px;">${esc(e.title)}</strong>
        <span class="badge" style="font-size:9px;">${esc(e.category)}</span>
        ${e.currency ? `<span style="font-family:var(--mono);font-size:10px;color:var(--muted);">${esc(e.currency)}</span>` : ''}
        <span style="margin-left:auto;font-family:var(--mono);font-size:9px;color:var(--muted);">${esc(e.id)}</span>
      </div>`).join('') : '<div style="font-family:var(--mono);font-size:11px;color:var(--muted);padding:6px 0;">No events for this view.</div>');
  }

  function renderReminders() {
    const el = document.getElementById('remList');
    const target = document.getElementById('remTarget');
    if (!_data) return;
    const events = (_data.upcoming || []).slice(0, 60);
    if (target) {
      const cur = target.value;
      const opts = [
        ['', '— choose target —'],
        ['clock', 'Timed reminder (UTC time)'],
        ['category:economic', 'All economic events'],
        ['category:crypto', 'All crypto events'],
        ...events.map(e => [`event:${e.id}`, `${fmtLocalTime(e.startsAt)} · ${e.title}`.slice(0, 80)]),
      ];
      target.innerHTML = opts.map(([v, l]) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(l)}</option>`).join('');
    }
    if (!el) return;
    const list = _data.reminders || [];
    el.innerHTML = list.length ? list.map(r => `<div style="display:flex;gap:8px;align-items:center;padding:5px 0;border-bottom:1px solid var(--border);flex-wrap:wrap;">
      <input type="checkbox" ${r.enabled ? 'checked' : ''} onchange="reminderToggle('${esc(r.id)}', this.checked)"/>
      <strong style="font-size:12px;">${esc(r.label || (r.eventId ? 'Event reminder' : r.category ? `Category: ${r.category}` : `Timed ${r.time} UTC`))}</strong>
      <span class="badge" style="font-size:9px;">${r.eventId ? 'event ' + esc(r.eventId) : r.category ? esc(r.category) : esc(r.repeat)}</span>
      <span style="font-family:var(--mono);font-size:10px;color:var(--muted);">${r.time ? esc(r.time) + ' UTC · ' + esc(r.repeat) : esc(offsetLabel(r.offsetMinutes))} · ${esc(channelsLabel(r.channels))}${r.lastSentAt ? ' · last sent ' + esc(fmtLocal(r.lastSentAt)) : ''}</span>
      <button class="btn-sm" style="margin-left:auto;" onclick="reminderDelete('${esc(r.id)}')">Delete</button>
    </div>`).join('') : '<div style="font-family:var(--mono);font-size:11px;color:var(--muted);padding:6px 0;">No reminders yet.</div>';

    const notifs = _data.notifications || [];
    const nEl = document.getElementById('remNotifs');
    if (nEl) nEl.innerHTML = notifs.length ? notifs.slice(0, 30).map(n => `<div style="padding:4px 0;border-bottom:1px solid var(--border);">
      <div style="font-family:var(--mono);font-size:9px;color:var(--muted);">${esc(fmtLocal(n.at))} · ${esc(n.kind)} · in-app:${n.delivered?.inApp ? '✓' : '–'} push:${n.delivered?.push ? '✓' : '–'} telegram:${n.delivered?.telegram ? '✓' : '–'}</div>
      <div style="font-size:11px;white-space:pre-wrap;">${esc(n.text)}</div>
    </div>`).join('') : '<div style="font-family:var(--mono);font-size:11px;color:var(--muted);">No deliveries yet.</div>';

    const gEl = document.getElementById('remGuard');
    if (gEl) {
      const g = _data.guard;
      gEl.innerHTML = g && g.warning ? `<div style="font-family:var(--mono);font-size:10px;color:var(--amber);background:rgba(245,166,35,.1);border:1px solid rgba(245,166,35,.3);border-radius:6px;padding:6px 10px;margin-bottom:6px;">⚠ ${esc(g.reason)}${g.blocked ? ' — NEW TRADES BLOCKED' : ' — warning only'}</div>` : '';
    }
    // Settings form (only populate when not focused to avoid clobbering typing).
    const s = _data.settings || {};
    const set = (id, val, prop = 'value') => { const n = document.getElementById(id); if (n && document.activeElement !== n) n[prop] = val; };
    set('remDigestOn', !!s.digestEnabled, 'checked');
    set('remDigestTime', s.digestTime || '08:00');
    set('remDigestTg', s.digestChannels?.telegram !== false, 'checked');
    set('remHiOn', !!s.highImpact?.enabled, 'checked');
    set('remHiBlock', !!s.highImpact?.block, 'checked');
    set('remHiBefore', s.highImpact?.beforeMinutes ?? 30);
    set('remHiAfter', s.highImpact?.afterMinutes ?? 30);
  }

  async function load() {
    try {
      const tz = new Date().getTimezoneOffset();
      const out = await api(`/api/reminders?view=${encodeURIComponent(_view)}&tzOffsetMinutes=${encodeURIComponent(tz)}`);
      _data = out; _error = '';
    } catch (e) { _error = e.message; }
  }

  function renderAll() {
    const errEl = document.getElementById('remError');
    if (errEl) errEl.textContent = _error || '';
    document.querySelectorAll('[data-remview]').forEach(b => {
      const on = b.dataset.remview === _view;
      b.style.borderColor = on ? 'var(--amber)' : '';
      b.style.color = on ? 'var(--amber)' : '';
    });
    renderEvents();
    renderReminders();
  }

  // Browser push for reminders: the server marks push deliveries in the
  // notification log; when this page is open, poll and raise a Notification
  // once per notification id. Server-side in-app/Telegram delivery continues
  // with the browser closed.
  async function pollPushNotifications() {
    if (document.hidden) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const out = await api('/api/reminders/notifications?limit=20');
      const list = out.notifications || [];
      if (_seenNotif === null) {
        _seenNotif = new Set(list.map(n => n.id));
        return;
      }
      for (const n of list.slice().reverse()) {
        if (_seenNotif.has(n.id)) continue;
        _seenNotif.add(n.id);
        if (!n.channels?.push || n.delivered?.push === false) continue;
        try {
          new Notification('NEXUS Reminder', { body: n.text || n.title || 'Reminder', tag: n.id });
        } catch (_) {}
      }
    } catch (_) {}
  }

  async function renderReminderPanel(manual = false) {
    const el = document.getElementById('reminderPanel');
    if (!el) return;
    shell();
    if (manual) _error = '';
    await load();
    renderAll();
    if (!_pollTimer) {
      _pollTimer = setInterval(async () => {
        if (document.hidden) return;
        if (document.getElementById('tab-calendar')?.classList.contains('active')) {
          await load(); renderAll();
        }
      }, 15000);
    }
    if (!_pushTimer) {
      _pushTimer = setInterval(pollPushNotifications, 15000);
      pollPushNotifications();
    }
  }

  async function reminderSetView(v) { _view = v; await load(); renderAll(); }
  async function reminderAddEvent() {
    const title = document.getElementById('remEvTitle')?.value.trim();
    const when = document.getElementById('remEvWhen')?.value;
    const category = document.getElementById('remEvCat')?.value || 'user';
    const impact = document.getElementById('remEvImpact')?.value || 'low';
    if (!title || !when) { _error = 'title and time are required'; renderAll(); return; }
    const ms = new Date(when).getTime();
    if (!Number.isFinite(ms)) { _error = 'invalid time'; renderAll(); return; }
    try {
      await api('/api/reminders/events', { method: 'POST', body: { event: { title, startsAt: ms, category, impact, source: category === 'user' ? 'user' : undefined } } });
      _error = '';
      document.getElementById('remEvTitle').value = '';
    } catch (e) { _error = e.message; }
    await load(); renderAll();
  }
  async function reminderAdd() {
    const target = document.getElementById('remTarget')?.value || '';
    const offsetMinutes = Number(document.getElementById('remOffset')?.value || 0);
    const time = document.getElementById('remTime')?.value.trim();
    const repeat = document.getElementById('remRepeat')?.value || 'once';
    const label = document.getElementById('remLabel')?.value.trim();
    const channels = {
      inApp: !!document.getElementById('remChInApp')?.checked,
      push: !!document.getElementById('remChPush')?.checked,
      telegram: !!document.getElementById('remChTg')?.checked,
    };
    if (!channels.inApp && !channels.push && !channels.telegram) { _error = 'pick at least one delivery channel'; renderAll(); return; }
    const body = { channels, label };
    if (target === 'clock' || time) {
      if (!time) { _error = 'enter a UTC HH:MM time for a timed reminder'; renderAll(); return; }
      body.time = time; body.repeat = repeat;
    } else if (target.startsWith('event:')) {
      body.eventId = target.slice(6); body.offsetMinutes = offsetMinutes;
    } else if (target.startsWith('category:')) {
      body.category = target.slice(9); body.offsetMinutes = offsetMinutes;
    } else { _error = 'choose an event, category or timed reminder'; renderAll(); return; }
    try {
      await api('/api/reminders/reminders', { method: 'POST', body });
      _error = '';
    } catch (e) { _error = e.message; }
    await load(); renderAll();
  }
  async function reminderToggle(id, enabled) {
    try { await api(`/api/reminders/reminders/${encodeURIComponent(id)}`, { method: 'PATCH', body: { enabled: !!enabled } }); _error = ''; }
    catch (e) { _error = e.message; }
    await load(); renderAll();
  }
  async function reminderDelete(id) {
    try { await api(`/api/reminders/reminders/${encodeURIComponent(id)}`, { method: 'DELETE' }); _error = ''; }
    catch (e) { _error = e.message; }
    await load(); renderAll();
  }
  async function reminderSaveSettings() {
    const body = {
      digestEnabled: !!document.getElementById('remDigestOn')?.checked,
      digestTime: document.getElementById('remDigestTime')?.value.trim() || '08:00',
      digestChannels: { inApp: true, push: false, telegram: !!document.getElementById('remDigestTg')?.checked },
      highImpact: {
        enabled: !!document.getElementById('remHiOn')?.checked,
        block: !!document.getElementById('remHiBlock')?.checked,
        beforeMinutes: Number(document.getElementById('remHiBefore')?.value || 30),
        afterMinutes: Number(document.getElementById('remHiAfter')?.value || 30),
      },
    };
    try { await api('/api/reminders/settings', { method: 'POST', body }); _error = ''; }
    catch (e) { _error = e.message; }
    await load(); renderAll();
  }

  window.renderReminderPanel = renderReminderPanel;
  window.reminderSetView = reminderSetView;
  window.reminderAddEvent = reminderAddEvent;
  window.reminderAdd = reminderAdd;
  window.reminderToggle = reminderToggle;
  window.reminderDelete = reminderDelete;
  window.reminderSaveSettings = reminderSaveSettings;
  window.addEventListener('DOMContentLoaded', () => { if (document.getElementById('reminderPanel')) renderReminderPanel(); });
})();
