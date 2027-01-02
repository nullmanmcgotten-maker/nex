/* tradingConsole.js — Auto Trade, Positions, Market Data, Order Flow, Hot Coins,
 * Coin detail, Performance and Health screens for the NEXUS dashboard.
 * Everything reads the server-side APIs; the browser never sees exchange keys.
 * Mutations require X-Nexus-Settings and are loopback-only on the server.
 */
(function () {
  'use strict';

  const esc = v => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  const fmt = (v, dp = 2) => { const n = num(v); return n == null ? '—' : n.toFixed(dp); };
  const pct = v => { const n = num(v); return n == null ? '—' : n.toFixed(1) + '%'; };
  const usd = v => {
    const n = num(v); if (n == null) return '—';
    const a = Math.abs(n);
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (a >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + n.toFixed(2);
  };
  const when = ts => { const n = num(ts); return n ? new Date(n).toLocaleString() : '—'; };
  const shortTime = ts => { const n = num(ts); return n ? new Date(n).toLocaleTimeString() : '—'; };
  const clsSide = s => String(s || '').toUpperCase() === 'SHORT' ? 'var(--red)' : 'var(--green)';
  const LEVELS = ['off', 'paper', 'approve', 'auto_small', 'auto'];
  const LEVEL_LABEL = { off: 'off', paper: 'paper', approve: 'approve', cards: 'approve (cards)', auto_small: 'auto_small', auto: 'auto' };

  const state = {
    auto: null, autoFunnel: null, autoDecisions: [], autoStage: '',
    engineStatus: null, engineOnline: false,
    hot: null, health: null, perf: null,
    marketSymbol: 'BTCUSDT', marketTf: '5m',
    flowSymbol: 'BTCUSDT', flow: null,
    coinSymbol: 'BTCUSDT', coin: null,
    msg: '',
  };

  function toastMsg(msg, bad) {
    state.msg = msg || '';
    if (typeof toast === 'function') { try { toast(msg, !!bad); return; } catch (_) {} }
  }

  async function api(path, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    const headers = { Accept: 'application/json' };
    if (method !== 'GET' && method !== 'HEAD') headers['X-Nexus-Settings'] = '1';
    const init = { method, headers };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(12000);
    let res;
    try { res = await fetch(path, init); }
    catch (e) { throw new Error('NEXUS server unreachable: ' + (e && e.message ? e.message : e)); }
    let json = {};
    try { json = await res.json(); } catch (_) {}
    if (!res.ok) {
      const err = new Error((json && (json.error || json.message)) || ('HTTP ' + res.status));
      err.status = res.status; err.json = json;
      throw err;
    }
    return json;
  }

  function table(headers, rows, numCols = []) {
    if (!rows || !rows.length) return '<div style="font-family:var(--mono);font-size:11px;color:var(--muted);">No rows.</div>';
    return `<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-family:var(--mono);font-size:11px;">
      <thead><tr>${headers.map(h => `<th style="text-align:left;padding:5px 8px;border-bottom:1px solid var(--border2);color:var(--muted);font-weight:600;white-space:nowrap;">${esc(h)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(r => `<tr>${r.map((c, i) => `<td style="padding:5px 8px;border-bottom:1px solid var(--border);${numCols.includes(i) ? 'text-align:right;' : ''}vertical-align:top;">${c}</td>`).join('')}</tr>`).join('')}</tbody>
    </table></div>`;
  }

  function card(title, body, buttons = '') {
    return `<div class="card" style="padding:14px 16px;margin-bottom:14px;">
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;justify-content:space-between;margin-bottom:10px;">
        <div style="font-family:var(--mono);font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--text);">${title}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">${buttons}</div>
      </div>${body}</div>`;
  }

  function bar(p, color) {
    const n = num(p); const w = n == null ? 0 : Math.max(0, Math.min(100, n));
    return `<div style="height:6px;background:var(--border);border-radius:3px;overflow:hidden;min-width:70px;"><div style="width:${w}%;height:100%;background:${color || 'var(--accent)'};"></div></div>`;
  }

  function drawLine(canvasId, values, color) {
    const canvas = document.getElementById(canvasId);
    if (!canvas || !window.Chart || !Array.isArray(values) || !values.length) return;
    if (canvas._tcChart) { try { canvas._tcChart.destroy(); } catch (_) {} }
    try {
      canvas._tcChart = new Chart(canvas, {
        type: 'line',
        data: { labels: values.map((_, i) => i), datasets: [{ data: values, borderColor: color || '#3b9eff', borderWidth: 1.5, pointRadius: 0, fill: false, tension: 0.15 }] },
        options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { display: false } }, scales: { x: { display: false }, y: { ticks: { display: false }, grid: { display: false } } } },
      });
    } catch (_) { /* chart is decorative */ }
  }

  function switchTab(tab) {
    const btn = document.querySelector(`.nav-tab[data-tab="${tab}"]`);
    if (!btn) return;
    if (btn.dataset.group && typeof window._navShowGroup === 'function') window._navShowGroup(btn.dataset.group);
    btn.click();
  }

  function panelRoot(id) { return document.getElementById('tab-' + id); }

  function setPanel(id, html) {
    const root = panelRoot(id);
    if (!root) return;
    // main.js injects a .tab-guide into every panel; keep it across re-renders.
    const guide = root.querySelector(':scope > .tab-guide');
    root.innerHTML = html;
    if (guide) root.insertBefore(guide, root.firstChild);
  }

  // ── Header status strip ────────────────────────────────────────────────
  async function refreshHeader() {
    const host = document.getElementById('nexusHeaderStatus');
    if (!host) return;
    const [eng, auto] = await Promise.allSettled([api('/api/engine/status'), api('/api/auto/status')]);
    const E = eng.status === 'fulfilled' ? eng.value : null;
    const A = auto.status === 'fulfilled' ? auto.value : null;
    const st = E && E.status ? E.status : null;
    const online = !!(E && E.online);
    const halted = !!(st && st.halted) || !!(A && A.halted);
    const mode = String((st && st.mode) || (A && (A.venueMode || A.engineMode)) || '—').toUpperCase();
    const equity = st && st.equity != null ? st.equity : (A && A.equity);
    const cur = (st && st.account_currency) || (A && A.accountCurrency) || 'USDT';
    const eff = (A && A.overallEffective) || (A && A.level) || 'off';
    const label = LEVEL_LABEL[eff] || eff;
    const isLive = /MAINNET|LIVE/i.test(mode);
    const modeColor = /TESTNET|DEMO/i.test(mode) ? 'var(--amber)' : (isLive ? 'var(--red)' : 'var(--muted)');
    host.classList.toggle('is-live', isLive);
    host.dataset.mode = mode;
    host.innerHTML = `
      <span class="status-pill" title="Engine venue mode" style="color:${modeColor};border-color:${modeColor};">${esc(mode)}</span>
      <span class="status-pill" title="Rust execution engine" style="color:${halted ? 'var(--red)' : (online ? 'var(--green)' : 'var(--muted)')};border-color:${halted ? 'var(--red)' : 'var(--border2)'};">${halted ? 'HALTED' : (online ? 'ENGINE ONLINE' : 'ENGINE OFFLINE')}</span>
      <span class="status-pill" title="Effective auto-trading level (lower of Node setting and engine mode)" style="color:${eff === 'off' ? 'var(--muted)' : 'var(--accent2)'};">AUTO ${esc(label)}</span>
      <span class="status-pill" title="Account equity">${equity != null ? esc(fmt(equity, 2) + ' ' + cur) : 'EQUITY —'}</span>
      ${halted
        ? '<button type="button" class="btn-sm" data-tc-act="resume" style="color:var(--green);border-color:var(--green);">▶ Resume</button>'
        : '<button type="button" class="btn-sm" data-tc-act="kill" style="color:var(--red);border-color:var(--red);">⛔ Kill</button>'}
    `;
  }

  // ── Auto Trade screen ──────────────────────────────────────────────────
  async function loadAuto() {
    const root = panelRoot('autotrade');
    if (!root) return;
    const stageQ = state.autoStage ? `&stage=${encodeURIComponent(state.autoStage)}` : '';
    let status, funnel, decisions;
    try {
      [status, funnel, decisions] = await Promise.all([
        api('/api/auto/status'),
        api('/api/auto/funnel'),
        api('/api/auto/decisions?limit=150' + stageQ),
      ]);
    } catch (e) {
      setPanel('autotrade', card('Auto Trade', `<div style="color:var(--red);font-family:var(--mono);font-size:11px;">${esc(e.message)}</div>`, '<button type="button" class="btn-sm" data-tc-act="auto-refresh">⟳ Refresh</button>'));
      return;
    }
    state.auto = status; state.autoFunnel = funnel; state.autoDecisions = decisions.rows || [];
    const limits = status.limits || {};
    const rows = Array.isArray(status.sources) ? status.sources : [];
    const levelOptions = (cur, allowInherit) => (allowInherit ? `<option value="">inherit (${esc(LEVEL_LABEL[cur] || cur)})</option>` : '') +
      LEVELS.map(l => `<option value="${l}"${cur === l ? ' selected' : ''}>${esc(LEVEL_LABEL[l])}</option>`).join('');
    const sourceRows = rows.map((r, i) => {
      const override = status.perSource && Object.prototype.hasOwnProperty.call(status.perSource, r.source) ? status.perSource[r.source] : '';
      return [
        `<b>${esc(r.source)}</b>`,
        esc(LEVEL_LABEL[r.nodeLevel] || r.nodeLevel),
        esc(r.engineMode),
        `<span style="color:${r.effective === 'off' ? 'var(--muted)' : 'var(--accent2)'};font-weight:700;">${esc(LEVEL_LABEL[r.effective] || r.effective)}</span>`,
        `<select class="inp" data-tc-src-select="${esc(r.source)}" style="font-size:10px;padding:2px 4px;">${levelOptions(override, true)}</select>`,
        `<button type="button" class="btn-sm" data-tc-act="auto-source" data-source="${esc(r.source)}">Set</button>`,
      ];
    });
    const limitRows = Object.entries(limits).map(([k, v]) => [`<code>${esc(k)}</code>`, esc(typeof v === 'number' ? String(v) : String(v))]);
    const funnelCounts = (funnel && funnel.counts) || {};
    const funnelRows = Object.entries(funnelCounts).sort().map(([k, v]) => {
      const [stage, result, code] = String(k).split(':');
      return [esc(stage), esc(result), esc(code || '—'), esc(String(v))];
    });
    const decRows = state.autoDecisions.slice().reverse().map(d => [
      esc(shortTime(d.ts)), esc(d.symbol || '—'), esc(d.source || '—'), esc(d.stage || '—'),
      esc(d.result || '—'), esc(d.code || '—'), `<span style="color:var(--muted);">${esc(d.message || '')}</span>`,
    ]);
    const sourceChecks = ['signal-scanner', 'pattern-scanner', 'trade-signals', 'telegram', 'lab'];
    const tfChecks = ['1m', '5m', '15m', '30m', '1h', '4h'];
    const curSources = Array.isArray(status.sources) ? [] : [];
    const enabledSources = new Set(rows.map(r => r.source));
    // Use settings from status if returned; autoSettings.get() is spread into /api/auto/status.
    const cfgSources = new Set(Array.isArray(status.settingsSources) ? status.settingsSources : (Array.isArray(status.configuredSources) ? status.configuredSources : []));
    void curSources; void enabledSources; void cfgSources;
    const html = `
      ${card('Auto Trade', `
        <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center;font-family:var(--mono);font-size:11px;margin-bottom:10px;">
          <span>Effective level: <b style="color:${status.overallEffective === 'off' ? 'var(--muted)' : 'var(--accent2)'};">${esc(LEVEL_LABEL[status.overallEffective] || status.overallEffective || 'off')}</b></span>
          <span>Node level: <b>${esc(LEVEL_LABEL[status.level] || status.level || 'off')}</b></span>
          <span>Engine: <b style="color:${status.engineOnline ? 'var(--green)' : 'var(--red)'};">${status.engineOnline ? 'online' : 'offline'}</b>${status.halted ? ' <span style="color:var(--red);">(HALTED)</span>' : ''}</span>
          <span>Venue mode: <b>${esc(status.engineMode || '—')}</b></span>
          <span>Equity: <b>${status.equity != null ? esc(fmt(status.equity, 2)) : '—'}</b></span>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <label for="tcAutoLevel" style="font-family:var(--mono);font-size:11px;color:var(--muted);">Global level</label>
          <select id="tcAutoLevel" class="inp" style="font-size:11px;padding:4px 6px;">${levelOptions(status.level, false)}</select>
          <button type="button" class="btn-sm" data-tc-act="auto-level">Save level</button>
          <span style="font-family:var(--mono);font-size:10px;color:var(--muted);">Effective = lower of Node setting and engine per-source mode. off/paper never send; approve waits for cards/owner; auto_small/auto require engine source mode auto_small/auto.</span>
        </div>
        ${state.msg ? `<div style="margin-top:8px;font-family:var(--mono);font-size:10px;color:var(--muted);">${esc(state.msg)}</div>` : ''}
      `, '<button type="button" class="btn-sm" data-tc-act="auto-refresh">⟳ Refresh</button> <button type="button" class="btn-sm" data-tc-act="open-tab" data-tab="tradesignals">Pending cards →</button>')}

      ${card('Per-source levels', table(['Source', 'Node level', 'Engine mode', 'Effective', 'Per-source override', ''], sourceRows))}

      ${card('Filters', `
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;font-family:var(--mono);font-size:11px;">
          <div><div style="color:var(--muted);margin-bottom:5px;">Sources</div>
            ${sourceChecks.map(s => `<label style="display:block;margin:2px 0;"><input type="checkbox" data-tc-src-check value="${s}" ${(status.configuredSources || []).includes(s) ? 'checked' : ''}> ${esc(s)}</label>`).join('')}
          </div>
          <div><div style="color:var(--muted);margin-bottom:5px;">Timeframes</div>
            ${tfChecks.map(tf => `<label style="display:inline-block;margin:2px 8px 2px 0;"><input type="checkbox" data-tc-tf-check value="${tf}" ${(status.configuredTimeframes || []).includes(tf) ? 'checked' : ''}> ${tf}</label>`).join('')}
          </div>
          <div><div style="color:var(--muted);margin-bottom:5px;">Minimum volume ratio</div>
            <input id="tcAutoMinVol" class="inp" type="number" step="0.1" min="0" max="10" value="${esc(status.minVolumeRatio != null ? status.minVolumeRatio : 1.5)}" style="width:120px;">
          </div>
        </div>
        <div style="margin-top:10px;"><button type="button" class="btn-sm" data-tc-act="auto-settings">Save filters</button></div>
      `)}

      ${card('Risk limits (planner / engine parity)', table(['Setting', 'Value'], limitRows))}

      ${card('Decision funnel', table(['Stage', 'Result', 'Code', 'Count'], funnelRows))}

      ${card('Recent decisions', `
        <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap;">
          <label for="tcAutoStage" style="font-family:var(--mono);font-size:11px;color:var(--muted);">Stage filter</label>
          <select id="tcAutoStage" class="inp" data-tc-stage style="font-size:11px;padding:3px 6px;">
            <option value="">all stages</option>
            ${['received','market_filter','planner','engine_preview','mode','approval','sent','filled','protected'].map(s => `<option value="${s}"${state.autoStage === s ? ' selected' : ''}>${s}</option>`).join('')}
          </select>
        </div>
        ${table(['Time', 'Symbol', 'Source', 'Stage', 'Result', 'Code', 'Message'], decRows)}
      `)}
    `;
    setPanel('autotrade', html);
  }

  // ── Positions screen ───────────────────────────────────────────────────
  async function loadPositions() {
    const root = panelRoot('positions');
    if (!root) return;
    let data;
    try { data = await api('/api/engine/status'); }
    catch (e) {
      setPanel('positions', card('Positions', `<div style="color:var(--red);font-family:var(--mono);font-size:11px;">${esc(e.message)}</div>`, '<button type="button" class="btn-sm" data-tc-act="pos-refresh">⟳ Refresh</button>'));
      return;
    }
    state.engineStatus = data;
    if (!data || !data.online || !data.status) {
      const why = (data && (data.error || data.code)) || 'engine offline';
      setPanel('positions', card('Positions', `<div style="color:var(--amber);font-family:var(--mono);font-size:11px;">Engine unavailable: ${esc(why)}</div>`, '<button type="button" class="btn-sm" data-tc-act="pos-refresh">⟳ Refresh</button>'));
      return;
    }
    const st = data.status || {};
    const open = Array.isArray(st.open_positions) ? st.open_positions : [];
    const appr = Array.isArray(st.awaiting_approval) ? st.awaiting_approval : [];
    const fills = Array.isArray(st.recent_fills) ? st.recent_fills : [];
    const trades = Array.isArray(st.trades) ? st.trades.slice().sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0)).slice(0, 40) : [];
    const posRows = open.map(t => [
      `<b>${esc(t.symbol)}</b>`,
      `<span style="color:${clsSide(t.side)};font-weight:700;">${esc(t.side)}</span>`,
      esc(t.status),
      esc(fmt(t.filled_qty != null ? t.filled_qty : t.qty, 4)),
      esc(fmt(t.avg_fill_price != null ? t.avg_fill_price : t.entry_price, 4)),
      esc(fmt(t.stop, 4)),
      esc(fmt(t.take_profit, 4)),
      esc(t.source || '—'),
      `<div style="display:flex;gap:4px;flex-wrap:wrap;align-items:center;margin-bottom:3px;">
        ${[25, 50, 100].map(p => `<button type="button" class="btn-sm" data-tc-act="close-trade" data-id="${esc(t.id)}" data-pct="${p}" style="padding:2px 6px;font-size:9px;">Close ${p}%</button>`).join('')}
      </div>
      <div style="display:flex;gap:4px;align-items:center;">
        <input class="inp" data-tc-stop-input="${esc(t.id)}" placeholder="new stop" style="width:86px;font-size:10px;padding:2px 4px;" inputmode="decimal">
        <button type="button" class="btn-sm" data-tc-act="move-stop" data-id="${esc(t.id)}" style="padding:2px 6px;font-size:9px;">Move stop</button>
      </div>`,
    ]);
    const apprRows = appr.map(t => [
      `<b>${esc(t.symbol)}</b>`, `<span style="color:${clsSide(t.side)};">${esc(t.side)}</span>`,
      esc(fmt(t.qty, 4)), esc(fmt(t.stop, 4)), esc(fmt(t.take_profit, 4)), esc(t.source || '—'),
      `<button type="button" class="btn-primary btn-sm" data-tc-act="approve" data-id="${esc(t.id)}" style="padding:2px 6px;font-size:9px;">Approve</button>`,
    ]);
    const fillRows = fills.slice(0, 60).map(f => [
      esc(when(f.ts)), esc(f.trade_id), esc(f.kind), esc(fmt(f.price, 4)), esc(fmt(f.qty, 4)),
      esc(fmt(f.fee, 4)), esc(fmt(f.funding, 4)),
    ]);
    const tradeRows = trades.map(t => [
      esc(when(t.updated_at)), esc(t.symbol), `<span style="color:${clsSide(t.side)};">${esc(t.side)}</span>`,
      esc(t.status), esc(t.mode), esc(fmt(t.filled_qty != null ? t.filled_qty : t.qty, 4)),
      esc(fmt(t.avg_fill_price != null ? t.avg_fill_price : t.entry_price, 4)),
      esc(fmt(t.realized_pnl, 4)), esc(t.source || '—'), `<span style="color:var(--muted);">${esc(t.reason || '')}</span>`,
    ]);
    const halted = !!st.halted;
    const html = `
      ${card('Engine & positions', `
        <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center;font-family:var(--mono);font-size:11px;margin-bottom:10px;">
          <span>Status: <b style="color:${halted ? 'var(--red)' : 'var(--green)'};">${halted ? 'HALTED' : 'ONLINE'}</b></span>
          <span>Venue: <b>${esc(st.venue || '—')}</b></span>
          <span>Mode: <b>${esc(st.mode || '—')}</b></span>
          <span>Equity: <b>${st.equity != null ? esc(fmt(st.equity, 2) + ' ' + (st.account_currency || '')) : '—'}</b></span>
          <span>Open: <b>${open.length}</b></span>
          <span>Awaiting approval: <b>${appr.length}</b></span>
          <span>Ledger rows: <b>${(st.trades || []).length}</b></span>
          ${st.kill_file ? '<span style="color:var(--red);">KILL file present</span>' : ''}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn-sm" data-tc-act="kill" style="color:var(--red);border-color:var(--red);">⛔ Kill</button>
          <button type="button" class="btn-sm" data-tc-act="close-all">Close all positions</button>
          <button type="button" class="btn-sm" data-tc-act="resume">▶ Resume</button>
          <button type="button" class="btn-sm" data-tc-act="pos-refresh">⟳ Refresh</button>
        </div>
        ${halted ? `<div role="alert" style="margin-top:8px;padding:8px 10px;border:1px solid var(--red);border-radius:6px;color:var(--red);font-family:var(--mono);font-size:11px;">Engine is halted — new signals are rejected. Resolve positions, then Resume.</div>` : ''}
        ${state.msg ? `<div style="margin-top:8px;font-family:var(--mono);font-size:10px;color:var(--muted);">${esc(state.msg)}</div>` : ''}
      `)}

      ${card(`Open positions (${open.length})`, table(['Symbol', 'Side', 'Status', 'Qty', 'Entry', 'Stop', 'Target', 'Source', 'Manage'], posRows))}

      ${card(`Awaiting approval (${appr.length})`, table(['Symbol', 'Side', 'Qty', 'Stop', 'Target', 'Source', ''], apprRows))}

      ${card('Recent fills / fees / funding', table(['Time', 'Trade', 'Kind', 'Price', 'Qty', 'Fee', 'Funding'], fillRows, [3, 4, 5, 6]))}

      ${card('Recent ledger rows', table(['Updated', 'Symbol', 'Side', 'Status', 'Mode', 'Qty', 'Entry', 'PnL', 'Source', 'Reason'], tradeRows, [5, 6, 7]))}
    `;
    setPanel('positions', html);
  }

  // ── Hot Coins screen ───────────────────────────────────────────────────
  async function loadHot() {
    const root = panelRoot('hotcoins');
    if (!root) return;
    let data;
    try { data = await api('/api/market/hot'); }
    catch (e) {
      setPanel('hotcoins', card('Hot Coins', `<div style="color:var(--red);font-family:var(--mono);font-size:11px;">${esc(e.message)}</div>`, '<button type="button" class="btn-sm" data-tc-act="hot-refresh">⟳ Refresh</button>'));
      return;
    }
    state.hot = data;
    const rows = Array.isArray(data.data) ? data.data : (Array.isArray(data.coins) ? data.coins : []);
    const bodyRows = rows.map((c, i) => {
      const f = c.factors || {};
      return [
        esc(String(i + 1)),
        `<button type="button" class="btn-sm" data-tc-act="open-coin" data-symbol="${esc(c.symbol)}" style="padding:2px 6px;font-size:10px;">${esc(c.symbol)}</button>`,
        esc(c.state || '—'), esc(fmt(c.score, 1)),
        esc(c.side || '—'), esc(fmt(c.change24h, 2) + '%'),
        esc(fmt(c.price, 4)), esc(c.buyPct != null ? fmt(c.buyPct, 1) + '%' : '—'), esc(c.sellPct != null ? fmt(c.sellPct, 1) + '%' : '—'),
        esc(c.oiChange1h != null ? fmt(c.oiChange1h, 2) + '%' : '—'),
        esc(c.trending ? 'yes' : 'no'),
        `<span style="color:var(--muted);">vol ${esc(fmt(f.volume, 0))} · move ${esc(fmt(f.move, 0))} · oi ${esc(fmt(f.oi, 0))} · tr ${esc(fmt(f.trades, 0))} · imb ${esc(fmt(f.imbalance, 0))}</span>`,
      ];
    });
    setPanel('hotcoins', `
      ${card('Hot Coins — 1h hype score', `
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-bottom:8px;">Scores rank unusual activity (volume, move, OI, trades, taker imbalance). Overheated coins are excluded from automatic execution. Last cached: ${esc(when(data.ts))}</div>
        ${table(['#', 'Symbol', 'State', 'Score', 'Side', '24h', 'Price', 'Buy %', 'Sell %', 'OI 1h', 'Trending', 'Factors'], bodyRows, [3, 5, 6, 7, 8, 9])}
      `, '<button type="button" class="btn-sm" data-tc-act="hot-refresh">⟳ Refresh</button> <button type="button" class="btn-sm" data-tc-act="open-tab" data-tab="coin">Coin detail →</button>')}
    `);
  }

  // ── Market Data screen ─────────────────────────────────────────────────
  async function loadMarketData() {
    const root = panelRoot('marketdata');
    if (!root) return;
    const sym = state.marketSymbol, tf = state.marketTf;
    let kl, mt, hl;
    try {
      [kl, mt, hl] = await Promise.all([
        api(`/api/market/klines?symbol=${encodeURIComponent(sym)}&tf=${encodeURIComponent(tf)}&limit=200`),
        api(`/api/market/metrics?symbol=${encodeURIComponent(sym)}`),
        api('/api/market/health').catch(() => null),
      ]);
    } catch (e) {
      setPanel('marketdata', card('Market Data', `<div style="color:var(--red);font-family:var(--mono);font-size:11px;">${esc(e.message)}</div>`, '<button type="button" class="btn-sm" data-tc-act="md-refresh">⟳ Refresh</button>'));
      return;
    }
    const krows = Array.isArray(kl.rows) ? kl.rows : [];
    const mrows = Array.isArray(mt.rows) ? mt.rows : [];
    const latestMetric = mrows[mrows.length - 1] || null;
    const metricKeys = latestMetric ? Object.keys(latestMetric).filter(k => !['symbol', 'ts'].includes(k)) : [];
    const metricHistory = mrows.slice().reverse().slice(0, 24).map(r => [
      esc(when(r.ts)),
      ...metricKeys.map(k => esc(fmt(r[k], 4))),
    ]);
    const kTable = krows.slice().reverse().slice(0, 60).map(k => {
      const qv = num(k.quoteVolume); const tb = num(k.takerBuyQuote);
      const buy = qv > 0 && tb != null ? tb / qv * 100 : null;
      return [
        esc(when(k.t)), esc(fmt(k.o, 4)), esc(fmt(k.h, 4)), esc(fmt(k.l, 4)), esc(fmt(k.c, 4)),
        esc(fmt(k.quoteVolume, 0)), esc(buy != null ? buy.toFixed(1) + '%' : '—'),
        esc(k.delta != null ? fmt(k.delta, 0) : '—'),
      ];
    });
    const collector = (hl && hl.collector) || {};
    const store = (hl && hl.store) || {};
    setPanel('marketdata', `
      ${card('Market Data', `
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;font-family:var(--mono);font-size:11px;">
          <label for="tcMdSymbol">Symbol</label>
          <input id="tcMdSymbol" class="inp" value="${esc(sym)}" style="width:120px;font-size:11px;" autocomplete="off">
          <label for="tcMdTf">Timeframe</label>
          <select id="tcMdTf" class="inp" style="font-size:11px;padding:3px 6px;">
            ${['1m','5m','15m','30m','1h','4h'].map(x => `<option value="${x}"${x === tf ? ' selected' : ''}>${x}</option>`).join('')}
          </select>
          <button type="button" class="btn-sm" data-tc-act="md-load">Load</button>
          <button type="button" class="btn-sm" data-tc-act="md-refresh">⟳ Refresh</button>
          <button type="button" class="btn-sm" data-tc-act="open-flow" data-symbol="${esc(sym)}">Order flow →</button>
          <button type="button" class="btn-sm" data-tc-act="open-coin" data-symbol="${esc(sym)}">Coin page →</button>
        </div>
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:8px;">Local 1m candle store: ${store.klines1m != null ? esc(String(store.klines1m)) : '—'} bars · hype snapshots: ${store.hype != null ? esc(String(store.hype)) : '—'} · collector running: ${collector.running ? 'yes' : 'no'}${collector.blocked ? ' (backoff active)' : ''}</div>
      `)}

      ${card('Price chart (' + esc(sym) + ' · ' + esc(tf) + ')', `<div style="height:190px;"><canvas id="tcMdChart"></canvas></div>`)}
      ${card('Latest 5m metrics', latestMetric ? table(['Field', 'Value'], metricKeys.map(k => [`<code>${esc(k)}</code>`, esc(fmt(latestMetric[k], 6))])) : '<div style="font-family:var(--mono);font-size:11px;color:var(--muted);">No 5m metrics collected yet.</div>')}
      ${card('Metrics history (5m)', table(['Time', ...metricKeys], metricHistory, metricKeys.map((_, i) => i + 1)))}
      ${card('Candles (' + esc(tf) + ')', table(['Time', 'Open', 'High', 'Low', 'Close', 'Quote vol', 'Buy %', 'Delta'], kTable, [1, 2, 3, 4, 5, 6, 7]))}
    `);
    drawLine('tcMdChart', krows.map(k => Number(k.c)), '#3b9eff');
  }

  // ── Order Flow screen ──────────────────────────────────────────────────
  async function loadFlow() {
    const root = panelRoot('orderflow');
    if (!root) return;
    const sym = state.flowSymbol;
    let data;
    try { data = await api(`/api/market/flow?symbol=${encodeURIComponent(sym)}`); }
    catch (e) {
      setPanel('orderflow', card('Order Flow', `<div style="color:var(--red);font-family:var(--mono);font-size:11px;">${esc(e.message)}</div>`, '<button type="button" class="btn-sm" data-tc-act="flow-refresh">⟳ Refresh</button>'));
      return;
    }
    state.flow = data;
    const tfs = data.timeframes || {};
    const tfCards = ['5m', '15m', '1h', '4h', '24h'].map(tf => {
      const x = tfs[tf]; if (!x) return '';
      return `<div style="border:1px solid var(--border);border-radius:8px;padding:10px;min-width:150px;flex:1;">
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);text-transform:uppercase;margin-bottom:4px;">${tf}</div>
        <div style="font-family:var(--mono);font-size:13px;font-weight:700;color:var(--green);">B ${pct(x.buyPct)}</div>
        <div style="font-family:var(--mono);font-size:13px;font-weight:700;color:var(--red);">S ${pct(x.sellPct)}</div>
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:4px;">vol ${esc(usd(x.quoteVolume))} · delta ${esc(usd(x.delta))}<br>close ${esc(fmt(x.c, 4))}</div>
      </div>`;
    }).join('');
    const book = data.book || {};
    const bookCard = (tag, b) => b && b.available
      ? `<div style="margin-bottom:8px;"><div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-bottom:3px;">${tag} · bid ${pct(b.bidPct)} / ask ${pct(b.askPct)} · mid ${esc(fmt(b.mid, 4))}</div>
         <div style="display:flex;height:8px;border-radius:4px;overflow:hidden;background:var(--border);"><div style="width:${b.bidPct || 0}%;background:var(--green);"></div><div style="width:${b.askPct || 0}%;background:var(--red);"></div></div></div>`
      : `<div style="font-family:var(--mono);font-size:10px;color:var(--muted);">${tag}: no depth data</div>`;
    const tr = data.trades;
    const series = Array.isArray(data.cvdSeries) ? data.cvdSeries : [];
    const seriesRows = series.slice().reverse().slice(0, 30).map(x => [
      esc(when(x.t)), esc(pct(x.buyPct)), esc(pct(x.sellPct)), esc(fmt(x.delta, 0)), esc(fmt(x.cvd, 0)),
    ]);
    setPanel('orderflow', `
      ${card('Order Flow', `
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;font-family:var(--mono);font-size:11px;">
          <label for="tcFlowSymbol">Symbol</label>
          <input id="tcFlowSymbol" class="inp" value="${esc(sym)}" style="width:120px;font-size:11px;" autocomplete="off">
          <button type="button" class="btn-sm" data-tc-act="flow-load">Load</button>
          <button type="button" class="btn-sm" data-tc-act="flow-refresh">⟳ Refresh</button>
          <button type="button" class="btn-sm" data-tc-act="open-coin" data-symbol="${esc(sym)}">Coin page →</button>
        </div>
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:8px;">Buy/sell % = aggressive (taker) volume from Binance klines; CVD = running sum of taker delta.${data.depthError ? ' Depth error: ' + esc(data.depthError) : ''}</div>
      `)}
      ${card('Buy / Sell by timeframe', `<div style="display:flex;gap:10px;flex-wrap:wrap;">${tfCards || '<span style="font-family:var(--mono);font-size:11px;color:var(--muted);">No kline data.</span>'}</div>`)}
      ${card('Latest bar / CVD', `
        <div style="display:flex;gap:18px;flex-wrap:wrap;font-family:var(--mono);font-size:11px;margin-bottom:8px;">
          <span>Last bar buy: <b style="color:var(--green);">${pct(data.buySell && data.buySell.buyPct)}</b></span>
          <span>sell: <b style="color:var(--red);">${pct(data.buySell && data.buySell.sellPct)}</b></span>
          <span>CVD: <b>${esc(fmt(data.cvd, 0))}</b></span>
          <span>Updated: ${esc(when(data.updatedAt))}</span>
        </div>
        <div style="height:160px;"><canvas id="tcFlowChart"></canvas></div>
      `)}
      ${card('Order book imbalance', `${bookCard('±0.5% band', book.bps05)}${bookCard('±1% band', book.bps1)}`)}
      ${card('Aggregate trades (recent)', tr ? `
        <div style="display:flex;gap:14px;flex-wrap:wrap;font-family:var(--mono);font-size:11px;">
          <span>Trades: <b>${esc(String(tr.count))}</b></span>
          <span>Buy: <b style="color:var(--green);">${pct(tr.buyPct)}</b></span>
          <span>Sell: <b style="color:var(--red);">${pct(tr.sellPct)}</b></span>
          <span>Delta: <b>${esc(usd(tr.delta))}</b></span>
        </div>` : '<div style="font-family:var(--mono);font-size:11px;color:var(--muted);">No aggTrade data.</div>')}
      ${card('CVD series (1m, latest 30)', table(['Time', 'Buy %', 'Sell %', 'Delta', 'CVD'], seriesRows, [3, 4]))}
    `);
    drawLine('tcFlowChart', series.map(x => x.cvd), '#3b9eff');
  }

  // ── Coin page ──────────────────────────────────────────────────────────
  async function loadCoin() {
    const root = panelRoot('coin');
    if (!root) return;
    const sym = state.coinSymbol;
    let data;
    try { data = await api(`/api/market/coin?symbol=${encodeURIComponent(sym)}`); }
    catch (e) {
      setPanel('coin', card('Coin', `<div style="color:var(--red);font-family:var(--mono);font-size:11px;">${esc(e.message)}</div>`, '<button type="button" class="btn-sm" data-tc-act="coin-refresh">⟳ Refresh</button>'));
      return;
    }
    state.coin = data;
    const info = data.info || {};
    const tk = data.ticker || {};
    const flow = data.flow || {};
    const metrics = Array.isArray(data.metrics) ? data.metrics : [];
    const latestMetric = metrics[metrics.length - 1] || null;
    const hype = Array.isArray(data.hype) ? data.hype.slice().reverse().slice(0, 30) : [];
    const klines = Array.isArray(data.klines) ? data.klines : [];
    const hypeRows = hype.map(h => [
      esc(when(h.ts)), esc(fmt(h.score, 1)), esc(h.state || '—'), esc(fmt(h.price, 4)), esc(pct(h.buy_pct != null ? h.buy_pct : h.buyPct)),
      esc(h.ret_15m != null ? fmt(h.ret_15m, 2) + '%' : '—'),
      esc(h.ret_1h != null ? fmt(h.ret_1h, 2) + '%' : '—'),
      esc(h.ret_4h != null ? fmt(h.ret_4h, 2) + '%' : '—'),
      esc(h.ret_24h != null ? fmt(h.ret_24h, 2) + '%' : '—'),
    ]);
    const kRows = klines.slice(-40).reverse().map(k => [
      esc(when(k.t)), esc(fmt(k.o, 4)), esc(fmt(k.h, 4)), esc(fmt(k.l, 4)), esc(fmt(k.c, 4)), esc(fmt(k.quoteVolume, 0)), esc(pct(k.buyPct)),
    ]);
    const metricFields = latestMetric ? Object.keys(latestMetric).filter(k => !['symbol', 'ts'].includes(k)) : [];
    setPanel('coin', `
      ${card('Coin detail', `
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;font-family:var(--mono);font-size:11px;">
          <label for="tcCoinSymbol">Symbol</label>
          <input id="tcCoinSymbol" class="inp" value="${esc(sym)}" style="width:120px;font-size:11px;" autocomplete="off">
          <button type="button" class="btn-sm" data-tc-act="coin-load">Load</button>
          <button type="button" class="btn-sm" data-tc-act="coin-refresh">⟳ Refresh</button>
          <button type="button" class="btn-sm" data-tc-act="open-flow" data-symbol="${esc(sym)}">Order flow →</button>
          <button type="button" class="btn-sm" data-tc-act="open-market" data-symbol="${esc(sym)}">Market data →</button>
        </div>
        ${data.errors && data.errors.length ? `<div style="color:var(--amber);font-family:var(--mono);font-size:10px;margin-top:8px;">Partial data: ${esc(data.errors.join('; '))}</div>` : ''}
      `)}
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-bottom:14px;">
        <div class="card" style="padding:12px 14px;font-family:var(--mono);font-size:11px;">
          <div style="color:var(--muted);font-size:10px;margin-bottom:4px;">${esc(sym)}</div>
          <div style="font-size:18px;font-weight:700;">${esc(fmt(tk.lastPrice || tk.price, 4))}</div>
          <div style="color:${Number(tk.priceChangePercent) >= 0 ? 'var(--green)' : 'var(--red)'};">${esc(fmt(tk.priceChangePercent, 2))}% 24h</div>
          <div style="color:var(--muted);margin-top:5px;">High ${esc(fmt(tk.highPrice, 4))} · Low ${esc(fmt(tk.lowPrice, 4))}<br>Quote vol ${esc(usd(tk.quoteVolume))} · trades ${esc(fmt(tk.count, 0))}</div>
        </div>
        <div class="card" style="padding:12px 14px;font-family:var(--mono);font-size:11px;">
          <div style="color:var(--muted);font-size:10px;margin-bottom:4px;">Flow snapshot</div>
          <div>Last buy <b style="color:var(--green);">${pct(flow.buySell && flow.buySell.buyPct)}</b> / sell <b style="color:var(--red);">${pct(flow.buySell && flow.buySell.sellPct)}</b></div>
          <div>CVD <b>${esc(fmt(flow.cvd, 0))}</b></div>
          <div style="color:var(--muted);margin-top:5px;">Book 0.5%: ${flow.book && flow.book.bps05 && flow.book.bps05.available ? 'bid ' + pct(flow.book.bps05.bidPct) + ' / ask ' + pct(flow.book.bps05.askPct) : '—'}</div>
        </div>
        <div class="card" style="padding:12px 14px;font-family:var(--mono);font-size:11px;">
          <div style="color:var(--muted);font-size:10px;margin-bottom:4px;">Latest 5m metrics</div>
          ${latestMetric ? metricFields.slice(0, 7).map(k => `<div style="display:flex;justify-content:space-between;gap:8px;"><span style="color:var(--muted);">${esc(k)}</span><span>${esc(fmt(latestMetric[k], 4))}</span></div>`).join('') : '<span style="color:var(--muted);">No data yet</span>'}
        </div>
      </div>
      ${card('Hype history & forward returns', table(['Time', 'Score', 'State', 'Price', 'Buy %', '15m', '1h', '4h', '24h'], hypeRows, [1, 3, 4, 5, 6, 7, 8]))}
      ${card('15m candles (latest 40)', table(['Time', 'Open', 'High', 'Low', 'Close', 'Quote vol', 'Buy %'], kRows, [1, 2, 3, 4, 5, 6]))}
    `);
  }

  // ── Performance screen ─────────────────────────────────────────────────
  function perfTable(obj) {
    const entries = Object.entries(obj || {});
    if (!entries.length) return '<div style="font-family:var(--mono);font-size:11px;color:var(--muted);">No closed trades.</div>';
    return table(['Group', 'Trades', 'Win %', 'Net', 'Avg R', 'Profit factor', 'Fees', 'Funding'],
      entries.map(([k, v]) => [
        esc(k), esc(String(v.count || 0)), esc(v.winRate != null ? (v.winRate * 100).toFixed(1) + '%' : '—'),
        esc(fmt(v.totalNet, 4)), esc(fmt(v.avgR, 3)),
        esc(v.profitFactor == null ? '—' : fmt(v.profitFactor, 2)),
        esc(fmt(v.fees, 4)), esc(fmt(v.funding, 4)),
      ]), [1, 2, 3, 4, 5, 6, 7]);
  }
  async function loadPerformance() {
    const root = panelRoot('performance');
    if (!root) return;
    let p;
    try { p = await api('/api/performance'); }
    catch (e) {
      setPanel('performance', card('Performance', `<div style="color:var(--amber);font-family:var(--mono);font-size:11px;">${esc(e.message)}</div>`, '<button type="button" class="btn-sm" data-tc-act="perf-refresh">⟳ Refresh</button>'));
      return;
    }
    state.perf = p;
    const o = p.overall || {};
    const trades = (p.trades || []).slice().reverse().map(t => [
      esc(when(t.closedAt)), esc(t.symbol), esc(t.side), esc(t.source), esc(t.exitType),
      esc(fmt(t.net, 4)), esc(fmt(t.gross, 4)), esc(fmt(t.fees, 4)), esc(fmt(t.funding, 4)), esc(fmt(t.r, 3)),
    ]);
    setPanel('performance', `
      ${card('Performance', `
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;font-family:var(--mono);font-size:11px;">
          <div><div style="color:var(--muted);font-size:10px;">TRADES</div><b>${esc(String(o.count || 0))}</b></div>
          <div><div style="color:var(--muted);font-size:10px;">WIN RATE</div><b>${o.winRate != null ? (o.winRate * 100).toFixed(1) + '%' : '—'}</b></div>
          <div><div style="color:var(--muted);font-size:10px;">NET PnL</div><b style="color:${Number(o.totalNet) >= 0 ? 'var(--green)' : 'var(--red)'};">${esc(fmt(o.totalNet, 4))}</b></div>
          <div><div style="color:var(--muted);font-size:10px;">AVG R</div><b>${esc(fmt(o.avgR, 3))}</b></div>
          <div><div style="color:var(--muted);font-size:10px;">PROFIT FACTOR</div><b>${esc(o.profitFactor == null ? '—' : fmt(o.profitFactor, 2))}</b></div>
          <div><div style="color:var(--muted);font-size:10px;">MAX DRAWDOWN</div><b>${esc(fmt(o.maxDrawdownUsd, 2))} (${esc(fmt(o.maxDrawdownPct, 2))}%)</b></div>
          <div><div style="color:var(--muted);font-size:10px;">FEES / FUNDING</div><b>${esc(fmt(o.fees, 4))} / ${esc(fmt(o.funding, 4))}</b></div>
          <div><div style="color:var(--muted);font-size:10px;">OPEN POSITIONS</div><b>${esc(String(p.openPositions || 0))}</b></div>
        </div>
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:8px;">Net = realized PnL − fees + funding from engine fills/funding records. Generated ${esc(when(p.generatedAt))}.</div>
      `, '<button type="button" class="btn-sm" data-tc-act="perf-refresh">⟳ Refresh</button>')}
      ${card('By source', perfTable(p.bySource))}
      ${card('By coin', perfTable(p.byCoin))}
      ${card('By exit type', perfTable(p.byExitType))}
      ${card('By hour (UTC)', perfTable(p.byHour))}
      ${card('Closed trades', table(['Closed', 'Symbol', 'Side', 'Source', 'Exit', 'Net', 'Gross', 'Fees', 'Funding', 'R'], trades, [5, 6, 7, 8, 9]))}
    `);
  }

  // ── Health screen ──────────────────────────────────────────────────────
  async function loadHealth() {
    const root = panelRoot('health');
    if (!root) return;
    const [mh, eng] = await Promise.allSettled([api('/api/market/health'), api('/api/engine/status')]);
    const H = mh.status === 'fulfilled' ? mh.value : null;
    const E = eng.status === 'fulfilled' ? eng.value : null;
    const st = E && E.status ? E.status : null;
    const err = mh.status === 'rejected' ? String(mh.reason && mh.reason.message || mh.reason) : '';
    const kv = obj => table(['Field', 'Value'], Object.entries(obj || {}).map(([k, v]) => [`<code>${esc(k)}</code>`, esc(typeof v === 'object' && v != null ? JSON.stringify(v) : String(v))]));
    const engRows = [
      ['Online', E ? String(!!E.online) : '—'],
      ['Engine status', E && E.health ? String(E.health.status || '—') : '—'],
      ['Venue', st ? String(st.venue || '—') : '—'],
      ['Venue mode', st ? String(st.mode || '—') : '—'],
      ['Halted', st ? String(!!st.halted) : '—'],
      ['KILL file', st ? String(!!st.kill_file) : '—'],
      ['Equity', st && st.equity != null ? String(st.equity) + ' ' + (st.account_currency || '') : '—'],
      ['Open positions', st && Array.isArray(st.open_positions) ? String(st.open_positions.length) : '—'],
      ['Awaiting approval', st && Array.isArray(st.awaiting_approval) ? String(st.awaiting_approval.length) : '—'],
      ['Ledger rows', st && Array.isArray(st.trades) ? String(st.trades.length) : '—'],
      ['Recent fills', st && Array.isArray(st.recent_fills) ? String(st.recent_fills.length) : '—'],
      ['Error', E && E.error ? String(E.error) : '—'],
    ];
    setPanel('health', `
      ${card('System Health', `
        ${err ? `<div style="color:var(--red);font-family:var(--mono);font-size:11px;margin-bottom:8px;">${esc(err)}</div>` : ''}
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-bottom:8px;">Checked ${esc(when(H && H.ts))}</div>
        ${kv({ marketEngine: H && H.engine, store: H && H.store, collector: H && H.collector, decisions: H && H.decisions })}
      `, '<button type="button" class="btn-sm" data-tc-act="health-refresh">⟳ Refresh</button>')}
      ${card('Execution engine status', table(['Check', 'Value'], engRows.map(([k, v]) => [esc(k), esc(v)])))}
      ${card('Connections', `<div style="font-family:var(--mono);font-size:10px;color:var(--muted);line-height:1.6;">The Node server and Rust engine must run on the same machine, started from the repo root (so data/secrets.json and data/engine/* line up). The engine is the only process that sends exchange orders. Secrets stay server-side and are never shown here.</div>`)}
    `);
  }

  // ── Routing & events ───────────────────────────────────────────────────
  const LOADERS = {
    autotrade: loadAuto,
    positions: loadPositions,
    hotcoins: loadHot,
    marketdata: loadMarketData,
    orderflow: loadFlow,
    coin: loadCoin,
    performance: loadPerformance,
    health: loadHealth,
  };

  window.renderTradingScreen = function (tab) {
    const fn = LOADERS[tab];
    if (!fn) return;
    Promise.resolve(fn()).catch(() => {});
  };
  window.refreshTradingHeader = refreshHeader;

  function readInput(id) { const el = document.getElementById(id); return el ? String(el.value || '').trim() : ''; }

  async function act(el, ev) {
    const action = el.dataset.tcAct;
    if (!action) return;
    if (el.tagName === 'A') return;
    ev.preventDefault();
    try {
      if (action === 'kill') {
        if (!window.confirm('Kill switch: cancel working orders, close every open position and HALT the engine?')) return;
        const out = await api('/api/engine/kill', { method: 'POST', body: { reason: 'dashboard kill switch' } });
        toastMsg(`Kill active — closed ${(out.closed || []).length}${(out.errors || []).length ? ', errors: ' + out.errors.length : ''}`, (out.errors || []).length > 0);
        await refreshHeader();
        await loadPositions().catch(() => {});
        return;
      }
      if (action === 'resume') {
        if (!window.confirm('Resume engine? Make sure no positions remain open on the exchange.')) return;
        await api('/api/engine/resume', { method: 'POST', body: { reason: 'dashboard resume' } });
        toastMsg('Engine resumed');
        await refreshHeader();
        await loadPositions().catch(() => {});
        return;
      }
      if (action === 'close-all') {
        if (!window.confirm('Close every open position at market? Protection orders will be cancelled only after exchange confirms.')) return;
        const out = await api('/api/engine/close', { method: 'POST', body: { reason: 'dashboard close all' } });
        toastMsg(`Close requested — closed ${(out.closed || []).length}${(out.errors || []).length ? ', errors: ' + out.errors.length : ''}`, (out.errors || []).length > 0);
        await refreshHeader();
        await loadPositions();
        return;
      }
      if (action === 'close-trade') {
        const id = el.dataset.id; const p = Number(el.dataset.pct || 100);
        if (!id) return;
        if (!window.confirm(`Close ${p}% of trade ${id}?`)) return;
        const out = await api(`/api/trades/${encodeURIComponent(id)}/close`, { method: 'POST', body: { percent: p, reason: 'dashboard manual close' } });
        toastMsg(`Closed ${out.closed_qty != null ? out.closed_qty : p + '%'}${out.error ? ' — ' + out.error : ''}`, !!out.error);
        await loadPositions();
        return;
      }
      if (action === 'move-stop') {
        const id = el.dataset.id;
        let input = null;
        document.querySelectorAll('[data-tc-stop-input]').forEach(n => { if (n.dataset.tcStopInput === id) input = n; });
        const price = input ? String(input.value || '').trim() : '';
        if (!/^\d+(\.\d+)?$/.test(price) || !(Number(price) > 0)) { toastMsg('Enter a positive decimal stop price', true); return; }
        const out = await api(`/api/trades/${encodeURIComponent(id)}/stop`, { method: 'POST', body: { price, reason: 'dashboard stop move' } });
        toastMsg(out.ok ? `Stop moved to ${price}` : (out.error || 'stop move failed'), !out.ok);
        await loadPositions();
        return;
      }
      if (action === 'approve') {
        const id = el.dataset.id;
        if (!window.confirm(`Approve ${id} and send it to the risk gate?`)) return;
        const out = await api(`/api/engine/approve/${encodeURIComponent(id)}`, { method: 'POST', body: {} });
        toastMsg(out.status ? `Approved: ${out.status}` : 'Approved');
        await loadPositions();
        return;
      }
      if (action === 'auto-level') {
        const level = readInput('tcAutoLevel');
        const saved = await api('/api/auto/level', { method: 'POST', body: { level } });
        toastMsg(`Auto level saved: ${saved.level}`);
        state.msg = `Level saved: ${saved.level}`;
        await refreshHeader(); await loadAuto();
        return;
      }
      if (action === 'auto-source') {
        const source = el.dataset.source;
        const sel = document.querySelector(`[data-tc-src-select="${source}"]`);
        const level = sel ? String(sel.value || '') : '';
        await api('/api/auto/level', { method: 'POST', body: { source, level } });
        toastMsg(`${source} level saved: ${level || 'inherit'}`);
        await refreshHeader(); await loadAuto();
        return;
      }
      if (action === 'auto-settings') {
        const sources = [...document.querySelectorAll('[data-tc-src-check]:checked')].map(n => n.value);
        const timeframes = [...document.querySelectorAll('[data-tc-tf-check]:checked')].map(n => n.value);
        const minVolumeRatio = Number(readInput('tcAutoMinVol'));
        await api('/api/auto/level', { method: 'POST', body: { sources, timeframes, minVolumeRatio } });
        toastMsg('Auto filters saved');
        await loadAuto();
        return;
      }
      if (action === 'auto-refresh') { await loadAuto(); return; }
      if (action === 'pos-refresh') { await loadPositions(); return; }
      if (action === 'hot-refresh') { await loadHot(); return; }
      if (action === 'md-refresh') { await loadMarketData(); return; }
      if (action === 'md-load') {
        state.marketSymbol = (readInput('tcMdSymbol') || 'BTCUSDT').toUpperCase();
        const tf = readInput('tcMdTf'); state.marketTf = tf || '5m';
        await loadMarketData(); return;
      }
      if (action === 'flow-refresh') { await loadFlow(); return; }
      if (action === 'flow-load') {
        state.flowSymbol = (readInput('tcFlowSymbol') || 'BTCUSDT').toUpperCase();
        await loadFlow(); return;
      }
      if (action === 'coin-refresh') { await loadCoin(); return; }
      if (action === 'coin-load') {
        state.coinSymbol = (readInput('tcCoinSymbol') || 'BTCUSDT').toUpperCase();
        await loadCoin(); return;
      }
      if (action === 'perf-refresh') { await loadPerformance(); return; }
      if (action === 'health-refresh') { await loadHealth(); return; }
      if (action === 'open-coin') {
        state.coinSymbol = String(el.dataset.symbol || 'BTCUSDT').toUpperCase();
        switchTab('coin'); return;
      }
      if (action === 'open-flow') {
        state.flowSymbol = String(el.dataset.symbol || state.coinSymbol || 'BTCUSDT').toUpperCase();
        switchTab('orderflow'); return;
      }
      if (action === 'open-market') {
        state.marketSymbol = String(el.dataset.symbol || state.coinSymbol || state.marketSymbol || 'BTCUSDT').toUpperCase();
        switchTab('marketdata'); return;
      }
      if (action === 'open-tab') { switchTab(String(el.dataset.tab || '')); return; }
    } catch (e) {
      toastMsg(e && e.message ? e.message : String(e), true);
      state.msg = e && e.message ? e.message : String(e);
      try { await refreshHeader(); } catch (_) {}
      const active = document.querySelector('.nav-tab.active');
      if (active && LOADERS[active.dataset.tab]) await LOADERS[active.dataset.tab]();
    }
  }

  document.addEventListener('click', ev => {
    const el = ev.target && ev.target.closest ? ev.target.closest('[data-tc-act]') : null;
    if (!el) return;
    act(el, ev);
  });
  document.addEventListener('change', ev => {
    const el = ev.target;
    if (!el) return;
    if (el.matches && el.matches('[data-tc-stage]')) {
      state.autoStage = el.value || '';
      loadAuto().catch(() => {});
    }
  });

  window.addEventListener('DOMContentLoaded', () => {
    refreshHeader().catch(() => {});
    setInterval(() => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      refreshHeader().catch(() => {});
      const active = document.querySelector('.nav-tab.active');
      const tab = active && active.dataset.tab;
      if (tab && LOADERS[tab]) LOADERS[tab]().catch(() => {});
    }, 15000);
  });
})();
