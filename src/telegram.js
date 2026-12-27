/**
 * telegram.js — Telegram alerts panel (Tools tab), backed by the server vault.
 *
 * Bot token, chat ID and API ID/hash are configured in Tools → ⚙️ Settings
 * (or right here) and stored only on the NEXUS server (data/secrets.json or
 * environment variables). Nothing is written to localStorage and the browser
 * never receives the saved values back — only masked hints.
 */
(function () {
  // Remove any credential left in browser storage by older versions.
  try { localStorage.removeItem('nexus_tg'); } catch (e) {}
})();

let _tgState = { loading: false, busy: false, data: null, result: null, error: null };

function _tgApi(path, method, body) {
  const headers = { 'Accept': 'application/json' };
  if (method !== 'GET') headers['X-Nexus-Settings'] = '1';
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(path, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) })
    .then(async (res) => {
      let json = null;
      try { json = await res.json(); } catch (e) {}
      if (!res.ok) throw new Error((json && json.error) || ('HTTP ' + res.status));
      return json;
    });
}

/** Send an alert through the server-side Telegram credentials. */
async function sendTelegram(msg) {
  try {
    const out = await _tgApi('/api/research/telegram/send', 'POST', { text: String(msg || '') });
    return !!(out && out.ok);
  } catch (e) {
    // Not configured or server offline — alerts are best-effort background calls.
    if (!/must be configured/i.test(e.message || '')) console.warn('[Telegram]', e.message);
    return false;
  }
}

function _tgFindProvider(sources) {
  return (sources && sources.providers || []).find(p => p.id === 'telegram') || null;
}

function _tgHint(provider, key, fallback) {
  const f = (provider && provider.fields || []).find(x => x.key === key);
  if (!f) return fallback;
  if (f.envManaged) return `Managed by ${f.envVar} (${f.hint || 'set'})`;
  if (f.configured) return `${f.hint || 'Saved'} — leave blank to keep`;
  return fallback;
}

function _tgRender() {
  const el = document.getElementById('telegramPanel');
  if (!el) return;
  if (_tgState.error && !_tgState.data) {
    el.innerHTML = `<div style="font-family:var(--mono);font-size:11px;color:var(--amber);line-height:1.6;">⚠ ${esc(_tgState.error)}</div>`;
    return;
  }
  if (!_tgState.data) {
    el.innerHTML = `<div style="font-family:var(--mono);font-size:11px;color:var(--muted);">Loading Telegram status…</div>`;
    return;
  }
  const sources = _tgState.data;
  const p = _tgFindProvider(sources);
  const fields = (p && p.fields) || [];
  const f = (key) => fields.find(x => x.key === key) || {};
  const botSet = !!(f('botToken').configured);
  const chatSet = !!(f('chatId').configured);
  const apiSet = !!(f('apiId').configured && f('apiHash').configured);
  const disabled = (key) => f(key).envManaged ? 'disabled' : '';
  const err = sources.error || '';
  const res = _tgState.result;
  const vaultFile = sources.vaultFile || 'data/secrets.json';

  el.innerHTML = `
    <div style="margin-bottom:14px;padding:14px;background:var(--bg3);border-radius:8px;border:1px solid var(--border);">
      <div style="font-family:var(--mono);font-size:11px;color:var(--muted);margin-bottom:10px;line-height:1.65;">
        Credentials are stored <b>only on the NEXUS server</b> (<code>${esc(vaultFile)}</code> or environment variables) — never in this browser.<br>
        1. <a href="https://t.me/BotFather" target="_blank" rel="noopener" style="color:var(--accent2);">@BotFather</a> → /newbot → copy the bot token<br>
        2. Message your bot, then get your chat ID from <a href="https://t.me/userinfobot" target="_blank" rel="noopener" style="color:var(--accent2);">@userinfobot</a><br>
        3. Optionally add <a href="https://my.telegram.org" target="_blank" rel="noopener" style="color:var(--accent2);">my.telegram.org</a> API ID + hash for reading channels
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px;">
        <div>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Bot token</label>
          <input class="inp" id="tgToken" type="password" autocomplete="off" spellcheck="false"
            placeholder="${esc(_tgHint(p, 'botToken', '123456:ABC-DEF...'))}" ${disabled('botToken')} style="margin-top:4px;"/>
        </div>
        <div>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Chat ID</label>
          <input class="inp" id="tgChatId" type="text" autocomplete="off" spellcheck="false"
            placeholder="${esc(_tgHint(p, 'chatId', 'e.g. 123456789'))}" ${disabled('chatId')} style="margin-top:4px;"/>
        </div>
        <div>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">API ID <span style="color:var(--muted);">(optional)</span></label>
          <input class="inp" id="tgApiId" type="text" autocomplete="off" spellcheck="false"
            placeholder="${esc(_tgHint(p, 'apiId', 'e.g. 1234567'))}" ${disabled('apiId')} style="margin-top:4px;"/>
        </div>
        <div>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">API hash <span style="color:var(--muted);">(optional)</span></label>
          <input class="inp" id="tgApiHash" type="password" autocomplete="off" spellcheck="false"
            placeholder="${esc(_tgHint(p, 'apiHash', '32-character hex hash'))}" ${disabled('apiHash')} style="margin-top:4px;"/>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <button class="btn-primary" onclick="saveTelegramConfig()" ${_tgState.busy ? 'disabled' : ''}>💾 Save &amp; Test</button>
        <button class="btn-sm" style="padding:10px;" onclick="sendTelegramTest()" ${_tgState.busy ? 'disabled' : ''}>📤 Send Test</button>
      </div>
      <div id="tgResult" style="font-family:var(--mono);font-size:11px;margin-top:9px;line-height:1.5;color:${res ? (res.ok ? 'var(--green)' : 'var(--red)') : 'var(--muted)'};">
        ${res ? `${res.ok ? '✓' : '✗'} ${esc(res.message || '')}` : (botSet ? `Bot token saved${chatSet ? ' · chat ID saved' : ' · add a chat ID to send alerts'}${apiSet ? ' · API ID/hash saved' : ''}` : 'No Telegram bot token saved yet.')}
      </div>
      <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:8px;">
        Need more sources? Open <a href="#" onclick="document.querySelector('.nav-tab[data-tab=&quot;settings&quot;]')?.click();return false;" style="color:var(--accent2);">Tools → ⚙️ Settings</a>.
      </div>
    </div>`;
}

async function _tgLoadPanel(force) {
  if (_tgState.loading) return;
  if (_tgState.data && !force) { _tgRender(); return; }
  _tgState.loading = true;
  _tgState.error = null;
  _tgRender();
  try {
    _tgState.data = await _tgApi('/api/research/sources', 'GET');
    _tgState.error = null;
  } catch (e) {
    _tgState.error = 'NEXUS server unreachable — run `node server.js` and open http://localhost:3000 (' + e.message + ')';
  }
  _tgState.loading = false;
  _tgRender();
}

function renderTelegramPanel() {
  return _tgLoadPanel(false);
}

async function saveTelegramConfig() {
  if (_tgState.busy) return;
  const values = {};
  const put = (field, id) => { const v = document.getElementById(id)?.value.trim(); if (v) values[field] = v; };
  put('botToken', 'tgToken'); put('chatId', 'tgChatId'); put('apiId', 'tgApiId'); put('apiHash', 'tgApiHash');
  if (!Object.keys(values).length) {
    _tgState.result = { ok: false, message: 'Enter at least one value first (blank fields keep saved values).' };
    _tgRender();
    return;
  }
  _tgState.busy = true;
  _tgState.result = { ok: true, message: 'Saving to the server vault…' };
  _tgRender();
  try {
    const saved = await _tgApi('/api/research/keys', 'POST', { provider: 'telegram', values });
    if (saved.sources) _tgState.data = saved.sources;
    const test = await _tgApi('/api/research/keys/test', 'POST', { provider: 'telegram', values: {} });
    if (test.sources) _tgState.data = test.sources;
    _tgState.result = { ok: !!test.ok, message: 'Saved. ' + (test.message || (test.ok ? 'Connection OK.' : 'Test failed.')) };
  } catch (e) {
    _tgState.result = { ok: false, message: e.message };
  }
  _tgState.busy = false;
  _tgRender();
}

async function sendTelegramTest() {
  if (_tgState.busy) return;
  _tgState.busy = true;
  _tgState.result = { ok: true, message: 'Sending test alert…' };
  _tgRender();
  try {
    const out = await _tgApi('/api/research/telegram/send', 'POST', { text: '📊 Portfolio test alert from NEXUS!' });
    _tgState.result = { ok: true, message: out && out.messageId ? `Test alert sent (message ${out.messageId}).` : 'Test alert sent.' };
  } catch (e) {
    _tgState.result = { ok: false, message: e.message };
  }
  _tgState.busy = false;
  _tgRender();
}
