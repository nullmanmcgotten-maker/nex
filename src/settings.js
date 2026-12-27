/**
 * settings.js — Settings tab: server-side API key vault + provider health.
 *
 * Keys are entered here, posted to the local NEXUS server and stored in
 * data/secrets.json (mode 0600) or read from environment variables. They are
 * NEVER written to localStorage, cookies, or sent back to the browser — the
 * server only returns configured flags and masked hints.
 */
'use strict';

const _SETTINGS = { data: null, error: null, busy: {}, results: {}, testAllRunning: false, loading: false };

function _kvEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function _settingsApi(path, opts = {}) {
  const method = opts.method || 'GET';
  const headers = { 'Accept': 'application/json' };
  const init = { method, headers, credentials: 'same-origin' };
  if (method !== 'GET' && method !== 'HEAD') headers['X-Nexus-Settings'] = '1';
  if (opts.body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
  let res;
  try { res = await fetch(path, init); }
  catch (e) { throw new Error('NEXUS server unreachable — run `node server.js` and open http://localhost:3000'); }
  let json = null;
  try { json = await res.json(); } catch (_) {}
  if (!res.ok) {
    const err = new Error((json && json.error) || `Request failed (HTTP ${res.status})`);
    err.status = res.status;
    throw err;
  }
  return json;
}

function renderSettingsTab() {
  const root = document.getElementById('settingsRoot');
  if (!root) return;
  if (!_SETTINGS.data && !_SETTINGS.loading) {
    root.innerHTML = `<div class="settings-empty">Loading settings…</div>`;
    loadResearchSources();
    return;
  }
  paintSettings();
}

async function loadResearchSources() {
  _SETTINGS.loading = true;
  _SETTINGS.error = null;
  try {
    _SETTINGS.data = await _settingsApi('/api/research/sources');
    _SETTINGS.error = null;
  } catch (e) {
    _SETTINGS.error = e.message;
  }
  _SETTINGS.loading = false;
  paintSettings();
}

function _kvStatusBits(p) {
  const map = {
    configured: ['settings-badge ok', p.keyless && p.enhanced ? 'Configured (key set)' : 'Configured'],
    keyless: ['settings-badge keyless', 'Keyless'],
    partial: ['settings-badge warn', 'Partially configured'],
    'not-set': ['settings-badge off', 'Not set'],
  };
  return map[p.status] || ['settings-badge off', p.status || 'unknown'];
}

function _kvTermsBadge(terms) {
  const code = (terms && terms.code) || 'unknown';
  const cls = ['keyless', 'public', 'free', 'free-demo'].includes(code) ? 'settings-badge keyless'
    : ['non-commercial', 'personal', 'unverified'].includes(code) ? 'settings-badge warn' : 'settings-badge off';
  return `<span class="${cls}" title="${_kvEsc((terms && terms.note) || '')}">${_kvEsc((terms && terms.label) || 'Unknown terms')}</span>`;
}

function _kvUsageHtml(p) {
  const u = p.usage || {};
  if (u.perMinute == null && u.perDay == null) return '';
  const bar = (used, lim, label) => {
    if (lim == null) return '';
    const pct = lim ? Math.min(100, Math.round((used / lim) * 100)) : 0;
    const cls = pct >= 100 ? 'bad' : pct >= 80 ? 'warn' : '';
    return `<div class="settings-meter" title="${used} of ${lim} used">
      <div class="settings-meter-lbl"><span>${label}</span><span>${used} / ${lim}</span></div>
      <div class="settings-meter-bar"><div class="settings-meter-fill ${cls}" style="width:${pct}%"></div></div>
    </div>`;
  };
  return `<div class="settings-usage">
    ${bar(u.minute || 0, u.perMinute, 'Last minute')}
    ${bar(u.day || 0, u.perDay, 'Today')}
    ${u.dayResetsAt ? `<div class="settings-note">Daily budget resets ${_kvEsc(new Date(u.dayResetsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</div>` : ''}
  </div>`;
}

function _kvProviderCard(p) {
  const [badgeCls, badgeText] = _kvStatusBits(p);
  const fields = (p.fields || []).map(f => {
    const id = `kv_${p.id}_${f.key}`;
    const ph = f.envManaged ? `Managed by ${f.envVar} (${f.hint || 'set'})`
      : f.configured ? `${f.hint || 'Saved'} — leave blank to keep`
      : (f.placeholder || 'Paste value…');
    const disabled = f.envManaged ? 'disabled' : '';
    return `<div class="settings-field">
      <label for="${_kvEsc(id)}">${_kvEsc(f.label)}${f.required ? '' : ' <span class="settings-opt">optional</span>'}</label>
      <div class="settings-input-row">
        <input class="inp" id="${_kvEsc(id)}" data-kv-provider="${_kvEsc(p.id)}" data-kv-field="${_kvEsc(f.key)}"
          type="${f.secret ? 'password' : 'text'}" placeholder="${_kvEsc(ph)}" ${disabled}
          autocomplete="off" spellcheck="false" />
      </div>
      <div class="settings-env">${f.envManaged
        ? `Managed by environment variable <code>${_kvEsc(f.envVar)}</code>`
        : (f.configured ? `Saved${f.source === 'file' ? ' in private server file' : ''} · <code>${_kvEsc(f.envVar)}</code>` : `Env variable: <code>${_kvEsc(f.envVar)}</code>`)}</div>
    </div>`;
  }).join('');
  const hasFileKey = (p.fields || []).some(f => f.configured && !f.envManaged);
  const busy = _SETTINGS.busy[p.id];
  const res = _SETTINGS.results[p.id];
  const resultHtml = res ? `<div class="settings-result ${res.ok ? 'ok' : 'err'}" id="kvres_${_kvEsc(p.id)}">${res.ok ? '✓' : '✗'} ${_kvEsc(res.message || '')}</div>` : `<div class="settings-result" id="kvres_${_kvEsc(p.id)}"></div>`;
  return `<div class="settings-provider" data-provider="${_kvEsc(p.id)}">
    <div class="settings-provider-head">
      <div>
        <div class="settings-provider-name">${_kvEsc(p.name)} <span class="settings-provider-role">${_kvEsc(p.role || '')}</span></div>
        <div class="settings-provider-desc">${_kvEsc(p.description || '')}</div>
      </div>
      <div class="settings-badges">
        <span class="${badgeCls}">${_kvEsc(badgeText)}</span>
        ${_kvTermsBadge(p.terms)}
      </div>
    </div>
    ${p.fields.length ? `<div class="settings-fields">${fields}</div>` : `<div class="settings-note" style="margin-top:8px;">No key required — always on as the keyless floor (L0).</div>`}
    <div class="settings-provider-foot">
      <div class="settings-actions">
        ${p.fields.length ? `<button class="btn-sm" onclick="saveProviderKey('${_kvEsc(p.id)}')" ${busy ? 'disabled' : ''}>💾 Save</button>
        <button class="btn-sm" onclick="testProviderKey('${_kvEsc(p.id)}')" ${busy ? 'disabled' : ''}>🔌 Test</button>
        ${hasFileKey ? `<button class="btn-sm danger-sm" onclick="clearProviderKey('${_kvEsc(p.id)}')" ${busy ? 'disabled' : ''}>Clear</button>` : ''}` : `<button class="btn-sm" onclick="testProviderKey('${_kvEsc(p.id)}')" ${busy ? 'disabled' : ''}>🔌 Test</button>`}
        ${p.signup ? `<a class="settings-link" href="${_kvEsc(p.signup)}" target="_blank" rel="noopener">Get key ↗</a>` : ''}
      </div>
      <div class="settings-limit">${_kvEsc(p.limitNote || '')}</div>
    </div>
    ${_kvUsageHtml(p)}
    ${resultHtml}
  </div>`;
}

function _kvValue(providerId, fieldKey) {
  const el = document.getElementById(`kv_${providerId}_${fieldKey}`);
  return el ? el.value.trim() : '';
}

function _kvCollect(providerId) {
  const p = (_SETTINGS.data?.providers || []).find(x => x.id === providerId);
  const vals = {};
  if (!p) return vals;
  for (const f of (p.fields || [])) {
    const el = document.getElementById(`kv_${providerId}_${f.key}`);
    if (el && !el.disabled && el.value.trim()) vals[f.key] = el.value.trim();
  }
  return vals;
}

function _kvSetBusy(providerId, msg) {
  const card = document.querySelector(`.settings-provider[data-provider="${providerId}"]`);
  if (!card) return;
  const r = card.querySelector('.settings-result');
  if (r) { r.className = 'settings-result'; r.textContent = msg || ''; }
  card.querySelectorAll('button').forEach(b => { b.disabled = !!msg; });
}

async function saveProviderKey(providerId) {
  if (_SETTINGS.busy[providerId]) return;
  const values = _kvCollect(providerId);
  if (!Object.keys(values).length) {
    _SETTINGS.results[providerId] = { ok: false, message: 'Enter a value first (blank fields keep existing saved values).' };
    paintSettings();
    return;
  }
  _SETTINGS.busy[providerId] = true;
  _kvSetBusy(providerId, 'Saving…');
  try {
    const out = await _settingsApi('/api/research/keys', { method: 'POST', body: { provider: providerId, values } });
    _SETTINGS.data = out.sources || _SETTINGS.data;
    _SETTINGS.results[providerId] = { ok: true, message: 'Saved to the server-side vault (never stored in the browser).' };
  } catch (e) {
    _SETTINGS.results[providerId] = { ok: false, message: e.message };
  }
  _SETTINGS.busy[providerId] = false;
  paintSettings();
}

async function clearProviderKey(providerId) {
  if (_SETTINGS.busy[providerId]) return;
  if (!confirm('Remove the saved key(s) for this provider from the server vault?')) return;
  _SETTINGS.busy[providerId] = true;
  _kvSetBusy(providerId, 'Clearing…');
  try {
    const out = await _settingsApi('/api/research/keys/delete', { method: 'POST', body: { provider: providerId } });
    _SETTINGS.data = out.sources || _SETTINGS.data;
    _SETTINGS.results[providerId] = { ok: true, message: 'Cleared from the server vault.' };
  } catch (e) {
    _SETTINGS.results[providerId] = { ok: false, message: e.message };
  }
  _SETTINGS.busy[providerId] = false;
  paintSettings();
}

async function testProviderKey(providerId) {
  if (_SETTINGS.busy[providerId]) return;
  const values = _kvCollect(providerId);
  _SETTINGS.busy[providerId] = true;
  _kvSetBusy(providerId, 'Testing…');
  try {
    const out = await _settingsApi('/api/research/keys/test', { method: 'POST', body: { provider: providerId, values } });
    if (out.sources) _SETTINGS.data = out.sources;
    _SETTINGS.results[providerId] = { ok: !!out.ok, message: out.message || (out.ok ? 'OK' : 'Failed') + (out.latencyMs != null && out.ok ? ` (${out.latencyMs} ms)` : '') };
  } catch (e) {
    _SETTINGS.results[providerId] = { ok: false, message: e.message };
  }
  _SETTINGS.busy[providerId] = false;
  paintSettings();
}

async function testAllSources() {
  if (_SETTINGS.testAllRunning) return;
  _SETTINGS.testAllRunning = true;
  paintSettings();
  try {
    const out = await _settingsApi('/api/research/test-all', { method: 'POST', body: {} });
    if (out.sources) _SETTINGS.data = out.sources;
    for (const [id, r] of Object.entries(out.results || {})) {
      if (!r.ok && !_SETTINGS.data?.providers?.find(p => p.id === id)?.configured) continue;
      _SETTINGS.results[id] = { ok: !!r.ok, message: r.message || '' };
    }
  } catch (e) {
    _SETTINGS.error = e.message;
  }
  _SETTINGS.testAllRunning = false;
  paintSettings();
}

function _kvHealthRows(providers) {
  return providers.map(p => {
    const h = p.health;
    const st = !h ? 'untested' : h.ok ? 'ok' : 'err';
    const when = h && h.checkedAt ? new Date(h.checkedAt).toLocaleString() : 'never';
    const dot = st === 'ok' ? '●' : st === 'err' ? '●' : '○';
    return `<tr>
      <td><span class="settings-dot ${st}">${dot}</span> <b>${_kvEsc(p.name)}</b></td>
      <td>${_kvEsc(p.role || '')}</td>
      <td>${p.configured ? (p.keyless ? 'keyless/key' : 'configured') : 'not configured'}</td>
      <td>${_kvEsc(when)}</td>
      <td>${h && h.latencyMs != null ? _kvEsc(h.latencyMs + ' ms') : '—'}</td>
      <td class="${st === 'err' ? 'settings-err-text' : ''}">${_kvEsc(h ? h.message : 'Not tested yet')}</td>
    </tr>`;
  }).join('');
}

function _kvNeedsHtml(needs, providers) {
  const byId = Object.fromEntries(providers.map(p => [p.id, p]));
  return needs.map(n => {
    const chain = (n.chain || []).map((id, i) => {
      const p = byId[id];
      if (!p) return '';
      return `${i ? '<span class="settings-arrow">→</span>' : ''}<span class="settings-chain-pill ${p.configured ? 'on' : ''}">${_kvEsc(p.name)}</span>`;
    }).join('');
    return `<div class="settings-chain-row">
      <div class="settings-chain-name">${_kvEsc(n.icon || '')} ${_kvEsc(n.label)}</div>
      <div class="settings-chain-list">${chain}</div>
      <div class="settings-note">${_kvEsc(n.note || '')}</div>
    </div>`;
  }).join('');
}

function paintSettings() {
  const root = document.getElementById('settingsRoot');
  if (!root) return;
  const data = _SETTINGS.data;
  if (_SETTINGS.error && !data) {
    root.innerHTML = `<div class="settings-error">⚠ ${_kvEsc(_SETTINGS.error)}</div>`;
    return;
  }
  if (!data) { root.innerHTML = `<div class="settings-empty">Loading settings…</div>`; return; }
  const providers = data.providers || [];
  const needs = data.needs || [];
  const configured = providers.filter(p => p.configured).length;
  const keyed = providers.filter(p => p.fields.length && p.configured).length;
  root.innerHTML = `
    <div class="settings-intro">
      <div>
        <div class="settings-intro-title">🔐 Key Vault <span class="settings-badge ${keyed ? 'ok' : 'keyless'}">${keyed} keyed provider${keyed === 1 ? '' : 's'} configured</span> <span class="settings-badge keyless">${configured} / ${providers.length} sources available</span></div>
        <div class="settings-intro-desc">Keys live <b>only on the server</b> in <code>${_kvEsc(data.vaultFile || 'data/secrets.json')}</code> (owner-only permissions) or in environment variables. They are never stored in browser storage, never included in exports/zips, and the server only returns masked hints. Environment variables win over the file.</div>
      </div>
      <div class="settings-intro-actions">
        <button class="btn-primary" style="width:auto;padding:10px 16px;" onclick="testAllSources()" ${_SETTINGS.testAllRunning ? 'disabled' : ''}>${_SETTINGS.testAllRunning ? '⟳ Testing all sources…' : '🧪 Test all sources'}</button>
        <button class="btn-sm" onclick="loadResearchSources()" ${_SETTINGS.loading ? 'disabled' : ''}>⟳ Reload</button>
      </div>
    </div>
    ${_SETTINGS.error ? `<div class="settings-error">⚠ ${_kvEsc(_SETTINGS.error)}</div>` : ''}
    <div class="settings-note" style="margin-bottom:14px;">Safe defaults: every key is optional. Without a key the app falls back to the keyless floor and only hides features that truly need that key. Click <b>Test</b> before saving to check a pasted key, or <b>Save</b> then <b>Test</b>.</div>

    <div class="settings-section" style="margin-bottom:16px;">
      <div class="settings-section-title">🔀 Fallback chains (provider registry)</div>
      ${_kvNeedsHtml(needs, providers)}
    </div>

    ${needs.map(n => {
      const items = (n.chain || []).map(id => providers.find(p => p.id === id)).filter(Boolean);
      if (!items.length) return '';
      return `<div class="settings-section">
        <div class="settings-section-title">${_kvEsc(n.icon || '')} ${_kvEsc(n.label)} <span class="settings-section-sub">${_kvEsc(n.note || '')}</span></div>
        <div class="settings-provider-grid">${items.map(_kvProviderCard).join('')}</div>
      </div>`;
    }).join('')}

    <div class="settings-section">
      <div class="settings-section-head">
        <div class="settings-section-title">🩺 Source Health</div>
        <button class="btn-sm" onclick="testAllSources()" ${_SETTINGS.testAllRunning ? 'disabled' : ''}>${_SETTINGS.testAllRunning ? '⟳ Testing…' : '🧪 Test all sources'}</button>
      </div>
      <div class="settings-table-wrap">
        <table class="settings-table">
          <thead><tr><th>Source</th><th>Job</th><th>Key state</th><th>Last check</th><th>Latency</th><th>Result</th></tr></thead>
          <tbody>${_kvHealthRows(providers)}</tbody>
        </table>
      </div>
      <div class="settings-note" style="margin-top:8px;">Tests run from this computer — some providers may be blocked on your network or rate-limited. A failed keyless source only removes that fallback; keyed sources take over.</div>
    </div>

    <div class="settings-section">
      <div class="settings-section-head">
        <div class="settings-section-title">🌐 Browser Data Health (this session)</div>
      </div>
      <div id="settingsBrowserHealth"></div>
    </div>`;
  if (typeof renderDataHealthPanel === 'function') renderDataHealthPanel('settingsBrowserHealth');
}
