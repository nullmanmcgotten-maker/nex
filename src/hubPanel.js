/**
 * hubPanel.js — UI for the unified server-side signal hub.
 * Displays recent signals, per-source notification channel toggles and a
 * Telegram test button. Polls /api/hub/signals so browser push/in-app works
 * even when the user is not on a signal tab.
 */
(function () {
  const SOURCE_ORDER = ['trade-signals', 'signal-scanner', 'pattern-scanner', 'arbitrage', 'telegram', 'lab'];
  let _hubSeen = new Set();
  let _hubLastTs = Date.now();
  let _hubPolling = null;
  let _hubSettings = null;
  let _hubCategories = [];

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  async function hubFetch(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {}, opts.method && opts.method !== 'GET' ? { 'X-Nexus-Settings': '1', 'Content-Type': 'application/json' } : {});
    const r = await fetch(path, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    let j = {};
    try { j = await r.json(); } catch (_) {}
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }

  function pushNewSignal(rec) {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const side = rec.type === 'arbitrage' ? 'ARBITRAGE' : String(rec.side || '').toUpperCase() + ' bias';
      new Notification(`NEXUS · ${rec.symbol}`, { body: `${side} · ${rec.sourceLabel || rec.source}${rec.reasons && rec.reasons.length ? ' · ' + rec.reasons[0] : ''}`, tag: rec.id });
    } catch (_) {}
  }

  async function loadHubSignals(opts = {}) {
    try {
      const out = await hubFetch(`/api/hub/signals?limit=120${opts.since ? `&since=${opts.since}` : ''}`);
      const signals = out.signals || [];
      if (!opts.initial) {
        for (const s of signals.slice().reverse()) {
          if (!_hubSeen.has(s.id)) {
            _hubSeen.add(s.id);
            _hubLastTs = Math.max(_hubLastTs, s.createdAt || 0);
            if (s.channels?.inApp !== false) pushNewSignal(s);
          }
        }
      } else {
        for (const s of signals) _hubSeen.add(s.id);
      }
      renderHubFeed(signals);
      return signals;
    } catch (_) { return []; }
  }

  function renderHubFeed(signals) {
    const el = document.getElementById('hubFeed');
    if (!el) return;
    if (!signals.length) {
      el.innerHTML = '<div style="font-family:var(--mono);font-size:11px;color:var(--muted);padding:8px 0;">No hub signals yet. Sources publish here from the server — scanning and Telegram work with the browser closed.</div>';
      return;
    }
    el.innerHTML = signals.slice(0, 60).map(s => {
      const side = s.type === 'arbitrage' ? 'ARBITRAGE' : String(s.side || '').toUpperCase();
      const col = s.type === 'arbitrage' ? 'var(--amber)' : s.side === 'long' ? 'var(--green)' : 'var(--red)';
      const meta = [s.sourceLabel || s.source, s.timeframe, s.price ? '$' + s.price : null].filter(Boolean).join(' · ');
      return `<div class="scanner-row" style="align-items:flex-start;gap:10px;">
        <div style="min-width:110px;font-family:var(--mono);font-size:12px;font-weight:600;">${esc(s.symbol)}</div>
        <div style="font-family:var(--mono);font-size:11px;color:${col};min-width:90px;">${esc(side)}${s.type === 'arbitrage' ? '' : ' bias'}</div>
        <div style="flex:1;font-family:var(--mono);font-size:10px;color:var(--muted);">
          <div>${esc(meta)}</div>
          ${(s.reasons || []).slice(0, 2).map(r => `<div>• ${esc(r)}</div>`).join('')}
          <div style="margin-top:3px;">in-app ${s.delivered?.inApp ? '✓' : '—'} · push ${s.delivered?.browserPush ? '✓' : '—'} · Telegram ${s.delivered?.telegram ? '✓' : (s.channels?.telegram ? 'failed/off' : 'off')}${s.deliveryError ? ' · ' + esc(s.deliveryError) : ''}</div>
        </div>
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);white-space:nowrap;">${new Date(s.createdAt).toLocaleTimeString()}</div>
      </div>`;
    }).join('');
  }

  function renderHubSettings() {
    const el = document.getElementById('hubSettings');
    if (!el || !_hubSettings) return;
    const cats = _hubCategories.length ? _hubCategories : SOURCE_ORDER.map(id => ({ id, label: id }));
    el.innerHTML = `
      <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:10px;">
        <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Cooldown (minutes)
          <input class="inp" id="hubCooldownMin" type="number" min="0" step="1" value="${Math.round((_hubSettings.cooldownMs || 0) / 60000)}" style="width:80px;margin-left:6px;" onchange="saveHubCooldown(this.value)"/>
        </label>
        <button class="btn-sm" onclick="sendHubTest()">📨 Send test notification</button>
        <span style="font-family:var(--mono);font-size:10px;color:var(--muted);">Dedupe by id + per-source/symbol cooldown. Arbitrage never becomes an order.</span>
      </div>
      <div style="overflow-x:auto;">
        <table style="width:100%;border-collapse:collapse;font-family:var(--mono);font-size:10px;">
          <thead><tr style="color:var(--muted);text-align:left;"><th style="padding:4px;">Source</th><th>In-app</th><th>Browser push</th><th>Telegram</th></tr></thead>
          <tbody>
            ${cats.map(cat => {
              const cur = (_hubSettings.sources || {})[cat.id] || {};
              const cb = ch => `<input type="checkbox" ${cur[ch] ? 'checked' : ''} onchange="saveHubSource('${esc(cat.id)}','${ch}',this.checked)"/>`;
              return `<tr><td style="padding:4px;">${esc(cat.label || cat.id)}</td><td>${cb('inApp')}</td><td>${cb('browserPush')}</td><td>${cb('telegram')}</td></tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>`;
  }

  async function loadHubSettings() {
    try {
      const out = await hubFetch('/api/hub/settings');
      _hubSettings = out.settings;
      _hubCategories = out.categories || [];
      renderHubSettings();
    } catch (_) {}
  }

  async function loadRejectedCalls() {
    const el = document.getElementById('hubRejects');
    if (!el) return;
    try {
      const out = await hubFetch('/api/hub/telegram-rejects?limit=50');
      const rows = out.rejects || [];
      if (!rows.length) {
        el.innerHTML = '<div style="font-family:var(--mono);font-size:10px;color:var(--muted);padding:6px 0;">No rejected Telegram calls yet.</div>';
        return;
      }
      el.innerHTML = `<div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-bottom:4px;">Telegram calls rejected by the gate (review the reasons; no order was placed):</div>` +
        rows.map(r => `<div style="font-family:var(--mono);font-size:10px;padding:3px 0;border-bottom:1px solid var(--border2);">
          <span style="color:var(--red);">${esc(r.reason || 'rejected')}</span>
          <span style="color:var(--muted);"> · ${esc(r.pair || '?')} ${esc(r.side || '')} · msg ${esc(r.messageId != null ? r.messageId : r.message_id != null ? r.message_id : '?')} · ${new Date(r.at || 0).toLocaleString()}</span>
          ${r.text ? `<div style="color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">“${esc(r.text)}”</div>` : ''}
        </div>`).join('');
    } catch (e) {
      el.innerHTML = `<div style="font-family:var(--mono);font-size:10px;color:var(--amber);">Reject list unavailable: ${esc(e.message)}</div>`;
    }
  }

  async function saveHubSource(category, channel, value) {
    try {
      const out = await hubFetch('/api/hub/settings', { method: 'POST', body: { sources: { [category]: { [channel]: !!value } } } });
      _hubSettings = out.settings;
      renderHubSettings();
    } catch (e) { alert('Save failed: ' + e.message); await loadHubSettings(); }
  }
  async function saveHubCooldown(min) {
    const n = Math.max(0, Number(min) || 0);
    try {
      const out = await hubFetch('/api/hub/settings', { method: 'POST', body: { cooldownMs: Math.round(n * 60000) } });
      _hubSettings = out.settings;
      renderHubSettings();
    } catch (e) { alert('Save failed: ' + e.message); }
  }
  async function sendHubTest() {
    try {
      const out = await hubFetch('/api/hub/test', { method: 'POST', body: { symbol: 'ARBUSDT', side: 'short', source: 'trade-signals', timeframe: '1h' } });
      if (out.accepted === false) alert('Not sent: ' + (out.reason || 'rejected'));
      await loadHubSignals();
    } catch (e) { alert('Test failed: ' + e.message); }
  }

  async function renderHubPanel() {
    const el = document.getElementById('hubPanel');
    if (!el) return;
    if (!el.dataset.built) {
      el.innerHTML = `
        <div class="card" style="padding:14px;margin-bottom:14px;">
          <div class="card-hdr" style="padding:0 0 10px;">
            <span class="card-title">Signal Hub — Server Notifications</span>
            <button class="btn-sm" onclick="loadHubSignals(); loadHubSettings(); loadRejectedCalls()">⟳ Refresh</button>
          </div>
          <div id="hubSettings"></div>
          <div id="hubFeed" class="scroll-area" style="max-height:260px;margin-top:8px;"></div>
          <div id="hubRejects" style="margin-top:10px;"></div>
        </div>`;
      el.dataset.built = '1';
    }
    await Promise.all([loadHubSettings(), loadHubSignals({ initial: true }), loadRejectedCalls()]);
    if (!_hubPolling) {
      _hubPolling = setInterval(async () => {
        const out = await hubFetch('/api/hub/signals?limit=100').catch(() => null);
        if (!out) return;
        const sigs = out.signals || [];
        let changed = false;
        for (const s of sigs.slice().reverse()) {
          if (!_hubSeen.has(s.id)) { _hubSeen.add(s.id); changed = true; if (s.channels?.inApp !== false) pushNewSignal(s); }
        }
        if (changed) {
          renderHubFeed(sigs);
          if (document.getElementById('tab-tradesignals')?.classList.contains('active')) renderHubFeed(sigs);
        }
        loadRejectedCalls();
      }, 15000);
    }
  }

  window.renderHubPanel = renderHubPanel;
  window.loadHubSignals = loadHubSignals;
  window.loadHubSettings = loadHubSettings;
  window.loadRejectedCalls = loadRejectedCalls;
  window.saveHubSource = saveHubSource;
  window.saveHubCooldown = saveHubCooldown;
  window.sendHubTest = sendHubTest;
  window.addEventListener('DOMContentLoaded', () => {
    renderHubPanel();
    loadHubSignals({ initial: true });
  });
})();
