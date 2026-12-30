/**
 * sessionPanel.js — Phase 5 timed strategy sessions UI.
 * Creates/pauses/stops server-side sessions; the browser only renders state.
 */
(function () {
  let sessions = [];
  let strategies = [];
  let lastError = '';
  let pollTimer = null;
  let tickTimer = null;
  let busy = false;

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function api(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {}, opts.method && opts.method !== 'GET' ? { 'X-Nexus-Settings': '1', 'Content-Type': 'application/json' } : {});
    return fetch(path, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined })
      .then(async r => {
        let j = {}; try { j = await r.json(); } catch (_) {}
        if (!r.ok || j.ok === false) {
          const e = new Error(j.error || `HTTP ${r.status}`); e.status = r.status; e.body = j; throw e;
        }
        return j;
      });
  }
  function fmtTime(ms) {
    if (!ms) return '—';
    try { return new Date(ms).toLocaleString(); } catch (_) { return String(ms); }
  }
  function fmtLeft(ms) {
    if (ms == null) return '—';
    if (ms <= 0) return '0s';
    const s = Math.ceil(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    return h ? `${h}h ${m}m` : m ? `${m}m ${String(ss).padStart(2, '0')}s` : `${ss}s`;
  }
  function fmtNum(v, dp = 2) {
    if (v == null || v === '') return '—';
    const n = Number(v); if (!Number.isFinite(n)) return String(v);
    const p = Math.pow(10, dp); return String(Math.round(n * p) / p);
  }
  function statusColor(st, endedReason) {
    if (st === 'running') return 'var(--green)';
    if (st === 'paused') return 'var(--amber)';
    if (st === 'ended') return 'var(--muted)';
    return 'var(--text)';
  }

  function shell() {
    const el = document.getElementById('sessionPanel');
    if (!el || el.dataset.built) return;
    el.dataset.built = '1';
    const tfs = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d'];
    el.innerHTML = `
      <div class="card" style="padding:14px;margin-bottom:14px;">
        <div class="card-hdr" style="padding:0 0 10px;">
          <span class="card-title">Timed Strategy Sessions</span>
          <div style="display:flex;gap:8px;margin-left:auto;">
            <button class="btn-sm" onclick="renderSessionPanel(true)">⟳ Refresh</button>
          </div>
        </div>
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-bottom:8px;">Runs on the server with the browser closed. Ends on time, trade limit or session loss limit; stops new entries and leaves open trades protected unless you choose Close all. Engine kill switch / global limits always override. Auto mode needs a passing Lab backtest (fees + unseen data) and paper trading first, and the strategy source must be in an Auto mode under Trade Signals → Execution Engine → Modes (otherwise the engine tracks it as Shadow).</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-bottom:10px;">
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Strategy<br><input class="inp" id="sesStrategy" list="sesStrategies" value="ema_cross_simple" placeholder="ema_cross_simple" style="width:170px;"/><datalist id="sesStrategies"></datalist></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Coin<br><input class="inp" id="sesSymbol" value="SOLUSDT" style="width:110px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Timeframe<br><select class="inp" id="sesTf">${tfs.map(t => `<option ${t === '15m' ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Duration (min)<br><input class="inp" id="sesDuration" type="number" min="1" value="30" style="width:90px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Mode<br><select class="inp" id="sesMode"><option value="paper">Paper</option><option value="approve_each">Approve each</option><option value="auto">Auto (proven only)</option></select></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Risk / trade %<br><input class="inp" id="sesRisk" type="number" step="0.05" value="0.25" style="width:85px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Equity<br><input class="inp" id="sesEquity" type="number" value="1000" style="width:90px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Leverage<br><input class="inp" id="sesLev" type="number" step="0.5" value="2" style="width:70px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Max trades<br><input class="inp" id="sesMaxTrades" type="number" min="1" value="5" style="width:75px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Max loss %<br><input class="inp" id="sesMaxLoss" type="number" step="0.1" value="1" style="width:80px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Cooldown (min)<br><input class="inp" id="sesCooldown" type="number" min="0" value="0" style="width:85px;"/></label>
          <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Trail<br><input type="checkbox" id="sesTrail" checked/></label>
          <button class="btn-sm" id="sesStartBtn" onclick="createSession()">▶ Start session</button>
        </div>
        <div id="sesError" style="font-family:var(--mono);font-size:10px;color:var(--red);margin-bottom:6px;"></div>
        <div id="sesList" class="scroll-area" style="max-height:420px;"></div>
      </div>`;
  }

  async function loadStrategies() {
    try {
      const out = await api('/api/lab/strategies');
      strategies = out.strategies || [];
      const dl = document.getElementById('sesStrategies');
      if (dl) {
        const opts = new Set(['pattern', 'scanner', 'trade-signals']);
        for (const s of strategies) { opts.add(s.id); if (s.name) opts.add(s.name); }
        dl.innerHTML = [...opts].map(v => `<option value="${esc(v)}"></option>`).join('');
      }
    } catch (_) {}
  }

  function sessionRow(s) {
    const stats = s.stats || {};
    const active = s.status === 'running' || s.status === 'paused';
    const trades = Array.isArray(s.trades) ? s.trades : [];
    const lastTrades = trades.slice(-5).reverse().map(t => `<div style="font-family:var(--mono);font-size:9px;color:var(--muted);">${esc(t.side)} ${esc(t.mode)} · ${esc(String(t.status))} · entry ${esc(fmtNum(t.entry, 6))} · stop ${esc(fmtNum(t.stopPrice, 6))} · pnl ${esc(fmtNum(t.pnl ?? t.realizedPnl, 4))}${t.exitReason ? ' · ' + esc(t.exitReason) : ''}</div>`).join('');
    return `<div class="card" style="padding:10px 12px;margin-bottom:8px;border-color:${s.status === 'running' ? 'var(--green)' : 'var(--border2)'};">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <strong style="font-family:var(--mono);font-size:12px;">${esc(s.symbol)} · ${esc(s.strategy)} · ${esc(s.timeframe)}</strong>
        <span class="badge" style="color:${statusColor(s.status)};font-size:9px;">${esc(String(s.status || '').toUpperCase())}${s.endReason ? ' · ' + esc(s.endReason) : ''}</span>
        <span class="badge" style="font-size:9px;">${esc(s.mode)}</span>
        <span class="ses-left" data-id="${esc(s.id)}" style="font-family:var(--mono);font-size:10px;color:var(--amber);">${s.status === 'ended' ? 'ended' : fmtLeft(s.timeLeftMs)}</span>
        <span style="margin-left:auto;font-family:var(--mono);font-size:10px;color:var(--muted);">${esc(s.id)}</span>
      </div>
      <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:4px;">
        Trades ${stats.tradesUsed ?? 0}/${esc(s.maxTrades)} · committed ${stats.tradesCommitted ?? 0} · open ${stats.openCount ?? 0} · closed ${stats.closedCount ?? 0} · PnL ${esc(fmtNum(stats.pnl, 4))} (${esc(fmtNum(stats.pnlPct, 3))}%) · equity ${esc(fmtNum(stats.equity, 2))} · risk ${esc(s.riskPct)}% · max loss ${esc(s.maxSessionLossPct)}%
      </div>
      <div style="font-family:var(--mono);font-size:9px;color:var(--muted);margin-top:3px;">started ${esc(fmtTime(s.startedAt))} · ends ${esc(fmtTime(s.endsAt))}${s.endedAt ? ' · ended ' + esc(fmtTime(s.endedAt)) : ''}</div>
      ${lastTrades ? `<div style="margin-top:6px;border-top:1px solid var(--border2);padding-top:4px;">${lastTrades}</div>` : ''}
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">
        ${s.status === 'running' ? `<button class="btn-sm" onclick="sessionPause('${esc(s.id)}')">⏸ Pause</button>` : ''}
        ${s.status === 'paused' ? `<button class="btn-sm" onclick="sessionResume('${esc(s.id)}')">▶ Start / Resume</button>` : ''}
        ${active ? `<button class="btn-sm" onclick="sessionStop('${esc(s.id)}', false)">⏹ Stop</button>
        <button class="btn-sm" onclick="sessionStop('${esc(s.id)}', true)">✖ Close all</button>` : ''}
      </div>
    </div>`;
  }

  function renderList() {
    const el = document.getElementById('sesList');
    const errEl = document.getElementById('sesError');
    if (errEl) errEl.textContent = lastError || '';
    if (!el) return;
    if (!sessions.length) { el.innerHTML = '<div style="font-family:var(--mono);font-size:11px;color:var(--muted);padding:8px;">No sessions yet.</div>'; return; }
    el.innerHTML = sessions.map(sessionRow).join('');
  }

  async function loadSessions() {
    try {
      const out = await api('/api/sessions?limit=100');
      sessions = out.sessions || [];
      lastError = '';
    } catch (e) { lastError = e.message; }
  }

  async function renderSessionPanel(manual = false) {
    const el = document.getElementById('sessionPanel');
    if (!el) return;
    shell();
    if (manual) lastError = '';
    if (!strategies.length) await loadStrategies();
    await loadSessions();
    renderList();
    if (!pollTimer) {
      pollTimer = setInterval(async () => {
        if (document.hidden) return;
        if (document.getElementById('tab-tradesignals')?.classList.contains('active')) {
          await loadSessions();
          renderList();
        }
      }, 3000);
    }
    if (!tickTimer) {
      tickTimer = setInterval(() => {
        const now = Date.now();
        for (const s of sessions) {
          if (s.status !== 'running') continue;
          const node = document.querySelector(`.ses-left[data-id="${s.id}"]`);
          if (node) node.textContent = fmtLeft(Math.max(0, (s.endsAt || 0) - now));
        }
      }, 1000);
    }
  }

  async function createSession() {
    if (busy) return;
    const val = id => document.getElementById(id)?.value;
    const body = {
      strategy: val('sesStrategy'), symbol: val('sesSymbol'), timeframe: val('sesTf'),
      durationMinutes: Number(val('sesDuration')), mode: val('sesMode'),
      riskPct: Number(val('sesRisk')), equity: Number(val('sesEquity')), leverage: Number(val('sesLev')),
      maxTrades: Number(val('sesMaxTrades')), maxSessionLossPct: Number(val('sesMaxLoss')),
      cooldownMinutes: Number(val('sesCooldown')), trail: !!document.getElementById('sesTrail')?.checked,
    };
    busy = true;
    try {
      const out = await api('/api/sessions', { method: 'POST', body });
      lastError = '';
      await loadSessions();
      renderList();
      if (out.session && out.session.mode === 'auto') {
        // Eligibility passed server-side; engine modes still gate execution.
      }
    } catch (e) { lastError = e.message; renderList(); }
    finally { busy = false; }
  }
  async function sessionAction(id, action, body = {}) {
    try {
      await api(`/api/sessions/${encodeURIComponent(id)}/${action}`, { method: 'POST', body });
      lastError = '';
    } catch (e) { lastError = e.message; }
    await loadSessions();
    renderList();
  }
  function sessionPause(id) { return sessionAction(id, 'pause'); }
  function sessionResume(id) { return sessionAction(id, 'resume'); }
  function sessionStop(id, closeAll) { return sessionAction(id, 'stop', { closeAll: !!closeAll }); }

  window.renderSessionPanel = renderSessionPanel;
  window.createSession = createSession;
  window.sessionPause = sessionPause;
  window.sessionResume = sessionResume;
  window.sessionStop = sessionStop;
  window.addEventListener('DOMContentLoaded', () => { if (document.getElementById('sessionPanel')) renderSessionPanel(); });
})();
