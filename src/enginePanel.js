/* enginePanel.js — Execution Engine panel (Rust engine via /api/engine/* proxy).
 * Shows engine status/halt state, pending approvals, open positions, recent
 * ledger rows, per-source modes and a manual ticket form. The browser never
 * sees the engine shared secret; state-changing calls send X-Nexus-Settings.
 */
(function () {
  'use strict';

  const S = window._enginePanel = { env: null, data: null, error: null, loading: false, lastFetch: 0 };
  const MODES = [
    ['shadow', 'Shadow — track only'],
    ['paper', 'Paper — simulate only'],
    ['approve_each', 'Approve each'],
    ['auto_small', 'Auto small'],
    ['auto', 'Auto'],
  ];

  const escHtml = v => (typeof esc === 'function'
    ? esc(v == null ? '' : v)
    : String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
  const envNow = () => (typeof getEnv === 'function' ? getEnv() : (window.NEXUS_ENV === 'forex' ? 'forex' : 'crypto'));
  const venueForEnv = env => (env === 'forex' ? 'oanda' : 'binance-perp');
  const when = ms => (ms ? new Date(ms).toLocaleString() : '—');
  const price = v => (v == null || v === '' ? '—' : String(v));

  function toastMsg(msg, bad) {
    if (typeof toast === 'function') { try { toast(msg, !!bad); return; } catch (_) {} }
    const r = document.getElementById('engTicketResult');
    if (r) { r.textContent = msg; r.style.color = bad ? 'var(--red)' : 'var(--green)'; }
  }

  async function api(method, path, body) {
    const headers = { Accept: 'application/json' };
    if (method !== 'GET' && method !== 'HEAD') headers['X-Nexus-Settings'] = '1';
    const init = { method, headers };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(8000);
    let res;
    try { res = await fetch('/api/engine' + path, init); }
    catch (e) { throw new Error('NEXUS server unreachable: ' + (e && e.message ? e.message : e)); }
    let json = {};
    try { json = await res.json(); } catch (_) {}
    if (!res.ok) {
      const err = new Error(json.error || ('HTTP ' + res.status));
      err.status = res.status; err.json = json;
      throw err;
    }
    return json;
  }

  const modeOptions = cur => MODES.map(([v, label]) => `<option value="${v}"${cur === v ? ' selected' : ''}>${escHtml(label)}</option>`).join('');

  function shellHtml(env) {
    const venue = venueForEnv(env);
    const fx = venue === 'oanda';
    return `
  <div class="card" style="padding:14px 16px;margin-bottom:16px;">
    <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;">
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
        <span style="font-family:var(--mono);font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--text);">⚙ Execution Engine (Rust)</span>
        <span id="engStatusBadge" style="font-family:var(--mono);font-size:10px;padding:2px 8px;border-radius:10px;border:1px solid var(--border);color:var(--muted);">checking…</span>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" class="btn-sm" data-eng-act="refresh" aria-label="Refresh engine panel">⟳ Refresh</button>
        <button type="button" class="btn-sm" data-eng-act="kill" style="color:var(--red);border-color:var(--red);" title="Cancel orders, close positions and halt the engine">⛔ Kill switch</button>
      </div>
    </div>
    <div id="engStatusBody" style="margin-top:10px;font-family:var(--mono);font-size:11px;"></div>

    <details style="margin-top:12px;">
      <summary style="cursor:pointer;font-family:var(--mono);font-size:12px;color:var(--text);">📝 Manual ticket <span style="color:var(--muted);">(source: manual · skips approval, never the risk gate)</span></summary>
      <form id="engTicketForm" style="margin-top:10px;" novalidate>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;">
          <div><label for="engVenue" style="display:block;font-size:11px;color:var(--muted);margin-bottom:3px;">Venue</label>
            <select id="engVenue" class="inp" disabled><option value="${venue}">${fx ? 'OANDA forex (oanda)' : 'Binance perps (binance-perp)'}</option></select></div>
          <div><label for="engSymbol" style="display:block;font-size:11px;color:var(--muted);margin-bottom:3px;">Symbol</label>
            <input id="engSymbol" class="inp" autocomplete="off" placeholder="${fx ? 'EUR_USD' : 'BTCUSDT'}" required></div>
          <div><label for="engSide" style="display:block;font-size:11px;color:var(--muted);margin-bottom:3px;">Side</label>
            <select id="engSide" class="inp"><option value="LONG">LONG</option><option value="SHORT">SHORT</option></select></div>
          <div><label for="engEntryType" style="display:block;font-size:11px;color:var(--muted);margin-bottom:3px;">Entry type</label>
            <select id="engEntryType" class="inp"><option value="limit">Limit</option><option value="market">Market</option></select></div>
          <div><label for="engEntryPrice" style="display:block;font-size:11px;color:var(--muted);margin-bottom:3px;">Limit price</label>
            <input id="engEntryPrice" class="inp" type="number" step="any" min="0" placeholder="${fx ? '1.0850' : '65000'}" autocomplete="off"></div>
          <div><label for="engStop" style="display:block;font-size:11px;color:var(--muted);margin-bottom:3px;">Stop (required)</label>
            <input id="engStop" class="inp" type="number" step="any" min="0" placeholder="${fx ? '1.0800' : '64000'}" autocomplete="off" required></div>
          <div><label for="engTakeProfit" style="display:block;font-size:11px;color:var(--muted);margin-bottom:3px;">Take profit (optional)</label>
            <input id="engTakeProfit" class="inp" type="number" step="any" min="0" placeholder="${fx ? '1.0950' : '67000'}" autocomplete="off"></div>
          <div><label for="engExpires" style="display:block;font-size:11px;color:var(--muted);margin-bottom:3px;">Expires in (minutes)</label>
            <input id="engExpires" class="inp" type="number" step="1" min="1" max="1440" value="15"></div>
        </div>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:10px;">
          <button type="submit" class="btn-primary btn-sm" id="engTicketSubmit">Submit to risk gate</button>
          <span id="engTicketResult" role="status" aria-live="polite" style="font-family:var(--mono);font-size:11px;color:var(--muted);"></span>
        </div>
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:6px;">Venue follows the workspace environment (Crypto &amp; Stocks → binance-perp, Forex → oanda). The engine re-checks everything server-side and decides the source mode; manual tickets use source “manual” (Auto by default, still subject to every risk limit and the stop).</div>
      </form>
    </details>

    <div id="engApprovals" style="margin-top:12px;"></div>
    <div id="engPositions" style="margin-top:12px;"></div>
    <div id="engTrades" style="margin-top:12px;"></div>
    <div id="engModes" style="margin-top:12px;"></div>
    <details id="engAuditWrap" style="margin-top:10px;">
      <summary style="cursor:pointer;font-family:var(--mono);font-size:12px;color:var(--muted);">Audit log</summary>
      <div id="engAudit" style="margin-top:8px;font-family:var(--mono);font-size:10px;max-height:220px;overflow:auto;"></div>
    </details>
  </div>`;
  }

  function table(headers, rows, numCols = []) {
    if (!rows.length) return '';
    return `<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-family:var(--mono);font-size:11px;">
      <thead><tr>${headers.map(h => `<th style="text-align:left;padding:5px 8px;border-bottom:1px solid var(--border2);color:var(--muted);font-weight:600;white-space:nowrap;">${escHtml(h)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(r => `<tr>${r.map((c, i) => `<td style="padding:5px 8px;border-bottom:1px solid var(--border);${numCols.includes(i) ? 'text-align:right;' : ''}vertical-align:top;">${c}</td>`).join('')}</tr>`).join('')}</tbody>
    </table></div>`;
  }

  function setBadge(text, color, border) {
    const b = document.getElementById('engStatusBadge');
    if (!b) return;
    b.textContent = text;
    b.style.color = color;
    b.style.borderColor = border || 'var(--border)';
  }

  function renderData() {
    const host = document.getElementById('enginePanel');
    if (!host) return;
    const zones = ['engApprovals', 'engPositions', 'engTrades', 'engModes', 'engAudit'];
    const clear = () => zones.forEach(id => { const el = document.getElementById(id); if (el) el.innerHTML = ''; });
    const statusBody = document.getElementById('engStatusBody');
    if (!statusBody) return;

    if (!S.data) {
      setBadge('UNAVAILABLE', 'var(--red)', 'var(--red)');
      statusBody.innerHTML = `<div style="color:var(--red);">${escHtml(S.error || 'Could not reach /api/engine/status')}</div>`;
      clear();
      return;
    }
    const D = S.data;
    if (!D.online) {
      setBadge('OFFLINE', 'var(--amber)', 'var(--amber)');
      statusBody.innerHTML = `<div style="color:var(--amber);">${escHtml(D.error || 'Rust engine is not reachable.')}</div>
        <div style="color:var(--muted);margin-top:6px;line-height:1.5;">Start it from the project folder: <code>cd engine &amp;&amp; cargo run --release</code> (binds 127.0.0.1:8787, reads <code>data/engine/config.json</code> if present). Configuration/key notes: <code>engine/engine.example.json</code>, <code>NEXUS_BINANCE_KEY</code>/<code>NEXUS_BINANCE_SECRET</code> (or <code>NEXUS_OANDA_TOKEN</code>/<code>NEXUS_OANDA_ACCOUNT</code>).</div>`;
      clear();
      return;
    }
    if (!D.status) {
      setBadge('ONLINE · NOT READY', 'var(--amber)', 'var(--amber)');
      const h = D.health || {};
      statusBody.innerHTML = `<div style="color:var(--amber);">Engine is up (venue ${escHtml(h.venue || '?')}, halted: ${h.halted ? 'yes' : 'no'}) but the status call failed: ${escHtml(D.error || D.code || 'unknown error')}</div>
        <div style="color:var(--muted);margin-top:6px;">${D.code === 'engine_not_configured' ? 'No engine or manual secret found. Start the Rust engine once so it writes data/secrets.json keys.engineSecret and keys.manualSecret, or set NEXUS_ENGINE_SECRET and NEXUS_MANUAL_SECRET for both server and engine.' : 'Check that the Node server and the Rust engine use the same secrets.json / NEXUS_ENGINE_SECRET, and that manual tickets have NEXUS_MANUAL_SECRET / keys.manualSecret.'}</div>`;
      clear();
      return;
    }
    const st = D.status || {};
    const halted = !!st.halted;
    setBadge(halted ? 'HALTED' : 'ONLINE', halted ? 'var(--red)' : 'var(--green)', halted ? 'var(--red)' : 'var(--green)');
    const modeRows = (st.modes || []).map(m => [
      escHtml(m.source),
      escHtml(m.mode),
      escHtml(m.reason || '—'),
      m.updated_at ? escHtml(when(m.updated_at)) : '—',
    ]);
    statusBody.innerHTML = `
      <div style="display:flex;gap:16px;flex-wrap:wrap;align-items:center;">
        <span>Venue: <b>${escHtml(st.venue || '?')}</b></span>
        <span>Mode: <b>${escHtml(st.mode || '?')}</b></span>
        <span>Open: <b>${(st.open_positions || []).length}</b></span>
        <span>Awaiting approval: <b>${(st.awaiting_approval || []).length}</b></span>
        <span>Ledger: <b>${(st.trades || []).length}</b></span>
        ${st.kill_file ? '<span style="color:var(--red);">KILL file present</span>' : ''}
      </div>
      ${halted ? `<div role="alert" style="margin-top:8px;padding:8px 10px;border:1px solid var(--red);border-radius:6px;color:var(--red);background:rgba(255,77,106,.08);">Engine is HALTED — new signals are rejected. Kill switch writes the KILL file and the halted flag in the ledger; resolve positions on the exchange, remove the KILL file, and clear the halted flag before restarting the engine.</div>` : ''}`;

    // Awaiting approval
    const appr = st.awaiting_approval || [];
    const apprEl = document.getElementById('engApprovals');
    apprEl.innerHTML = appr.length ? `
      <div style="font-family:var(--mono);font-size:11px;color:var(--amber);letter-spacing:.06em;text-transform:uppercase;margin-bottom:6px;">Awaiting approval (${appr.length})</div>
      ${appr.map(t => `<div style="border:1px solid var(--amber);border-radius:6px;padding:8px 10px;margin-bottom:8px;font-family:var(--mono);font-size:11px;background:rgba(245,166,35,.06);">
        <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center;">
          <b>${escHtml(t.symbol)}</b>
          <span style="color:${t.side === 'LONG' ? 'var(--green)' : 'var(--red)'};font-weight:700;">${escHtml(t.side)}</span>
          <span>${escHtml(t.entry_type)} ${t.entry_type === 'limit' ? escHtml(price(t.entry_price)) : ''}</span>
          <span>stop ${escHtml(price(t.stop))}</span>
          <span>TP ${escHtml(price(t.take_profit))}</span>
          <span>qty ${escHtml(price(t.qty))}</span>
          <span style="color:var(--muted);">${escHtml(t.source)} · ${escHtml(t.mode)}</span>
          <button type="button" class="btn-primary btn-sm" data-eng-act="approve" data-id="${escHtml(t.id)}" style="margin-left:auto;">✅ Approve</button>
        </div>
        <div style="color:var(--muted);margin-top:4px;">id: ${escHtml(t.id)} · created ${escHtml(when(t.created_at))} · expires ${escHtml(when(t.expires_at))}</div>
      </div>`).join('')}` : '';

    // Open positions
    const pos = st.open_positions || [];
    const posEl = document.getElementById('engPositions');
    posEl.innerHTML = pos.length ? `<div style="font-family:var(--mono);font-size:11px;color:var(--muted);letter-spacing:.06em;text-transform:uppercase;margin-bottom:6px;">Open positions (${pos.length})</div>` +
      table(['Symbol', 'Side', 'Status', 'Qty / filled', 'Stop', 'Target', 'Source', 'Updated'],
        pos.map(t => [
          escHtml(t.symbol),
          `<span style="color:${t.side === 'LONG' ? 'var(--green)' : 'var(--red)'};">${escHtml(t.side)}</span>`,
          escHtml(t.status),
          `${escHtml(price(t.qty))}${t.filled_qty != null ? ' / ' + escHtml(price(t.filled_qty)) : ''}`,
          escHtml(price(t.stop)),
          escHtml(price(t.take_profit)),
          escHtml(t.source),
          escHtml(when(t.updated_at)),
        ]), [3]) : '';

    // Recent trades
    const trades = (st.trades || []).slice().sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0)).slice(0, 30);
    const tradesEl = document.getElementById('engTrades');
    tradesEl.innerHTML = trades.length ? `<div style="font-family:var(--mono);font-size:11px;color:var(--muted);letter-spacing:.06em;text-transform:uppercase;margin-bottom:6px;">Recent ledger rows (${(st.trades || []).length} total)</div>` +
      table(['Updated', 'Symbol', 'Side', 'Status', 'Mode', 'Qty', 'Entry', 'Stop', 'Target', 'Source', 'Reason'],
        trades.map(t => [
          escHtml(when(t.updated_at)),
          escHtml(t.symbol),
          escHtml(t.side),
          escHtml(t.status),
          escHtml(t.mode),
          escHtml(price(t.qty)),
          t.entry_type === 'limit' ? 'limit ' + escHtml(price(t.entry_price)) : 'market',
          escHtml(price(t.stop)),
          escHtml(price(t.take_profit)),
          escHtml(t.source),
          `<span style="color:var(--muted);">${escHtml(t.reason || '')}</span>`,
        ]), [5]) : `<div style="font-family:var(--mono);font-size:11px;color:var(--muted);">No trades in the ledger yet.</div>`;

    // Modes
    const modesEl = document.getElementById('engModes');
    const rowsHtml = (st.modes || []).map(m => `
      <tr data-mode-row="${escHtml(m.source)}">
        <td style="padding:5px 8px;border-bottom:1px solid var(--border);font-family:var(--mono);font-size:11px;">${escHtml(m.source)}</td>
        <td style="padding:5px 8px;border-bottom:1px solid var(--border);">
          <select class="inp" data-eng-mode-select="${escHtml(m.source)}" aria-label="Mode for ${escHtml(m.source)}" style="font-size:11px;padding:3px 6px;">${modeOptions(m.mode)}</select>
        </td>
        <td style="padding:5px 8px;border-bottom:1px solid var(--border);">
          <button type="button" class="btn-sm" data-eng-act="setmode" data-source="${escHtml(m.source)}">Set</button>
        </td>
        <td style="padding:5px 8px;border-bottom:1px solid var(--border);font-family:var(--mono);font-size:10px;color:var(--muted);">${escHtml(m.reason || '—')}${m.updated_at ? ' · ' + escHtml(when(m.updated_at)) : ''}</td>
      </tr>`).join('');
    modesEl.innerHTML = `
      <div style="font-family:var(--mono);font-size:11px;color:var(--muted);letter-spacing:.06em;text-transform:uppercase;margin-bottom:6px;">Per-source modes</div>
      ${(st.modes || []).length ? `<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;">
        <thead><tr>${['Source', 'Set mode', '', 'Last change'].map(h => `<th style="text-align:left;padding:5px 8px;border-bottom:1px solid var(--border2);color:var(--muted);font-family:var(--mono);font-size:10px;font-weight:600;">${h}</th>`).join('')}</tr></thead>
        <tbody>${rowsHtml}</tbody></table></div>`
        : `<div style="font-family:var(--mono);font-size:11px;color:var(--muted);margin-bottom:8px;">No sources have a stored mode yet. New sources default to Shadow (Telegram / strategies) or Auto (manual), unless the engine config sets overrides.</div>`}
      <form id="engModeForm" style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-top:8px;">
        <div style="flex:1;min-width:180px;"><label for="engModeSource" style="display:block;font-size:11px;color:var(--muted);margin-bottom:3px;">Source key (e.g. telegram:*, nexus-ta, strategy:ema_cross)</label>
          <input id="engModeSource" class="inp" autocomplete="off" placeholder="telegram:-1001234567890"></div>
        <div><label for="engModeValue" style="display:block;font-size:11px;color:var(--muted);margin-bottom:3px;">Mode</label>
          <select id="engModeValue" class="inp">${modeOptions('shadow')}</select></div>
        <button type="submit" class="btn-sm">Set source mode</button>
      </form>
      <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:6px;">Entries are sent automatically only in <b>Auto small</b> or <b>Auto</b> (Shadow/Paper never send; Approve each waits for approval; manual tickets default to Auto and still pass the risk gate). Changes here are recorded with reason “set by operator”; breaches still auto-demote one step.</div>`;

    // Audit
    const audit = (st.audit || []).slice(0, 40);
    const auditEl = document.getElementById('engAudit');
    auditEl.innerHTML = audit.length ? audit.map(a => `<div style="padding:2px 0;border-bottom:1px solid var(--border);">
      <span style="color:var(--muted);">${escHtml(when(a.ts))}</span>
      <b>${escHtml(a.trade_id)}</b>
      <span>${escHtml(a.from_status || '·')} → ${escHtml(a.to_status)}</span>
      <span style="color:var(--muted);">${escHtml(a.reason || '')}</span>
    </div>`).join('') : '<div style="color:var(--muted);">No audit rows yet.</div>';
  }

  async function render(opts) {
    const host = document.getElementById('enginePanel');
    if (!host) return;
    const env = envNow();
    if (!host.firstElementChild || S.env !== env) {
      host.innerHTML = shellHtml(env);
      S.env = env;
      const et = document.getElementById('engEntryType');
      if (et) et.addEventListener('change', () => {
        const ep = document.getElementById('engEntryPrice');
        if (ep) { ep.disabled = et.value === 'market'; if (ep.disabled) ep.value = ''; }
      });
    }
    if (S.loading) return;
    S.loading = true;
    try {
      const json = await api('GET', '/status');
      S.data = json; S.error = null;
    } catch (e) {
      S.data = null; S.error = e && e.message ? e.message : String(e);
    } finally {
      S.loading = false; S.lastFetch = Date.now();
    }
    renderData();
    if (opts && opts.notice) toastMsg(opts.notice, false);
  }

  window.renderEnginePanel = render;
  window.resetEnginePanel = () => { S.env = null; };
  window.setEnginePanelEnv = () => render();

  // ── events (delegated once) ────────────────────────────────────────────
  document.addEventListener('click', async ev => {
    const t = ev.target.closest('[data-eng-act]');
    if (!t || !t.closest('#enginePanel')) return;
    const act = t.dataset.engAct;
    try {
      if (act === 'refresh') { await render(); return; }
      if (act === 'kill') {
        if (!confirm('Kill switch: cancel working orders, close every open position and HALT the engine? New signals will be rejected until cleared.')) return;
        t.disabled = true;
        const rep = await api('POST', '/kill', { reason: 'dashboard kill switch' });
        const closed = (rep.closed || []).length, errs = (rep.errors || []).length;
        toastMsg(`Kill switch active — closed ${closed}${errs ? `, ${errs} error(s)` : ''}`, errs > 0);
        await render();
        return;
      }
      if (act === 'approve') {
        const id = t.dataset.id;
        if (!id) return;
        t.disabled = true;
        const out = await api('POST', '/approve/' + encodeURIComponent(id));
        toastMsg(`${id}: ${out.status || 'ok'}${out.reason ? ' — ' + out.reason : ''}${out.qty != null ? ' · qty ' + out.qty : ''}`, out.status === 'REJECTED');
        await render();
        return;
      }
      if (act === 'setmode') {
        const source = t.dataset.source;
        const row = t.closest('[data-mode-row]');
        const sel = row && row.querySelector('select[data-eng-mode-select]');
        if (!source || !sel) return;
        t.disabled = true;
        await api('POST', '/modes', { source, mode: sel.value, reason: 'set by operator (dashboard)' });
        toastMsg(`Mode for ${source} set to ${sel.value}`);
        await render();
        return;
      }
    } catch (e) {
      if (t) t.disabled = false;
      toastMsg(e && e.message ? e.message : String(e), true);
    }
  });

  document.addEventListener('submit', async ev => {
    if (ev.target && ev.target.id === 'engTicketForm') {
      ev.preventDefault();
      const form = ev.target;
      const val = id => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
      const sym = val('engSymbol');
      if (!sym) { toastMsg('Symbol is required.', true); return; }
      const entryType = val('engEntryType') || 'limit';
      const body = {
        venue: val('engVenue') || venueForEnv(envNow()),
        symbol: sym,
        side: val('engSide'),
        entryType,
        stop: val('engStop'),
        expiresInMinutes: val('engExpires') || 15,
      };
      if (entryType === 'limit') body.entryPrice = val('engEntryPrice');
      const tp = val('engTakeProfit'); if (tp) body.takeProfit = tp;
      const resultEl = document.getElementById('engTicketResult');
      const btn = document.getElementById('engTicketSubmit');
      if (btn) btn.disabled = true;
      if (resultEl) { resultEl.textContent = 'Submitting…'; resultEl.style.color = 'var(--muted)'; }
      try {
        const out = await api('POST', '/signal', body);
        const ok = out.status !== 'REJECTED';
        const msg = `${out.id || ''} — ${out.status || 'ok'}${out.reason ? ' · ' + out.reason : ''}${out.qty != null ? ' · qty ' + out.qty : ''}${out.duplicate ? ' · duplicate' : ''}`;
        if (resultEl) { resultEl.textContent = msg; resultEl.style.color = ok ? 'var(--green)' : 'var(--red)'; }
        if (resultEl && ok) form.reset();
        const et = document.getElementById('engEntryType'); if (et) et.dispatchEvent(new Event('change'));
        await render();
      } catch (e) {
        if (resultEl) { resultEl.textContent = e && e.message ? e.message : String(e); resultEl.style.color = 'var(--red)'; }
      } finally {
        if (btn) btn.disabled = false;
      }
      return;
    }
    if (ev.target && ev.target.id === 'engModeForm') {
      ev.preventDefault();
      const source = (document.getElementById('engModeSource') || {}).value;
      const mode = (document.getElementById('engModeValue') || {}).value;
      if (!source || !source.trim()) { toastMsg('Enter a source key.', true); return; }
      try {
        await api('POST', '/modes', { source: source.trim(), mode, reason: 'set by operator (dashboard)' });
        toastMsg(`Mode for ${source.trim()} set to ${mode}`);
        await render();
      } catch (e) { toastMsg(e && e.message ? e.message : String(e), true); }
    }
  });

  // Auto-refresh while the Trade Signals tab is visible; never while the
  // operator is typing/choosing inside the panel.
  setInterval(() => {
    const panel = document.getElementById('enginePanel');
    const tab = document.getElementById('tab-tradesignals');
    if (!panel || !tab || !tab.classList.contains('active') || document.hidden) return;
    const ae = document.activeElement;
    if (ae && panel.contains(ae) && /^(INPUT|SELECT|TEXTAREA)$/.test(ae.tagName)) return;
    render();
  }, 5000);
})();
