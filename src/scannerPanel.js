/**
 * scannerPanel.js — browser UI for the server-side signal scanner + chart search.
 * The server does all scanning and persistence; this page only renders and
 * sends edit requests. All state survives a browser reload and a restart.
 */
(function () {
  const TFS = ['1m', '5m', '15m', '30m', '1h', '2h', '4h', '1d'];
  let _scannerCfg = null;
  let _searchResults = [];
  let _searchTimer = null;
  let _lastAnalysis = null;

  function escHtml(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  async function scannerApi(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {}, opts.method && opts.method !== 'GET' ? { 'X-Nexus-Settings': '1', 'Content-Type': 'application/json' } : {});
    const r = await fetch(path, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    let j = {};
    try { j = await r.json(); } catch (_) {}
    if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }

  function normalizeQuery(raw) {
    const s = String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!s) return '';
    return /USDT$/.test(s) ? s : `${s}USDT`;
  }

  async function renderScannerPanel() {
    const el = document.getElementById('scannerManager');
    if (!el) return;
    try {
      const cfg = await scannerApi('/api/scanner/config');
      _scannerCfg = cfg;
      const coins = cfg.coins || [];
      el.innerHTML = `
        <div class="card" style="padding:14px;margin-bottom:14px;">
          <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">
            <span style="font-family:var(--mono);font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);">Watch list (${coins.length}/${cfg.maxCoins || 50})</span>
            <span style="font-family:var(--mono);font-size:10px;color:var(--muted);">Server scans every ${Math.round((cfg.settings?.scanIntervalMs || 60000) / 1000)}s with browser closed${cfg.lastScanAt ? ` · last scan ${new Date(cfg.lastScanAt).toLocaleTimeString()}` : ''}</span>
            <button class="btn-sm" onclick="scanNowServer()">⟳ Scan now</button>
            ${cfg.lastError ? `<span style="font-family:var(--mono);font-size:10px;color:var(--red);">${escHtml(cfg.lastError)}</span>` : ''}
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">
            <input class="inp" id="scannerAddSymbol" placeholder="Search Binance USDT perp, e.g. SOL, ARB, BTCUSDT" style="flex:1;min-width:220px;" oninput="scannerSearchInput(this.value)" onkeydown="if(event.key==='Enter')scannerSearchNow()"/>
            <button class="btn-sm" onclick="scannerSearchNow()">🔍 Search</button>
            <span style="font-family:var(--mono);font-size:10px;color:var(--muted);">Timeframes:</span>
            ${TFS.map(tf => `<label style="font-family:var(--mono);font-size:10px;display:flex;align-items:center;gap:3px;"><input type="checkbox" class="scanner-add-tf" value="${tf}" ${tf === '1h' ? 'checked' : ''}/>${tf}</label>`).join('')}
          </div>
          <div id="scannerSearchResults" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;"></div>
          ${coins.length ? `<div class="scroll-area" style="max-height:300px;">${coins.map(c => `
            <div class="scanner-row" style="align-items:center;gap:10px;">
              <div class="scanner-sym" style="min-width:96px;">${escHtml(c.symbol)}</div>
              <div style="font-family:var(--mono);font-size:10px;color:var(--muted);flex:1;">${c.timeframes.map(tf => `${escHtml(tf)} (${(c.history || {})[tf] || 0} bars)`).join(' · ')}</div>
              <button class="btn-sm" onclick="scannerTogglePause('${escHtml(c.symbol)}', ${!c.paused})">${c.paused ? '▶ Resume' : '⏸ Pause'}</button>
              <button class="btn-sm" onclick="scannerSetTimeframes('${escHtml(c.symbol)}')">⏱ TF</button>
              <button class="btn-sm" onclick="scannerRemove('${escHtml(c.symbol)}')">✕ Remove</button>
            </div>`).join('')}</div>`
            : `<div style="font-family:var(--mono);font-size:12px;color:var(--muted);padding:8px 0;">No coins yet. Search above and add one — candle history loads immediately.</div>`}
        </div>`;
      if (_searchResults.length) renderScannerSearchResults();
    } catch (e) {
      el.innerHTML = `<div class="card" style="padding:14px;font-family:var(--mono);font-size:12px;color:var(--red);">Scanner unavailable: ${escHtml(e.message)}</div>`;
    }
  }

  function selectedAddTimeframes() {
    const checked = [...document.querySelectorAll('.scanner-add-tf:checked')].map(i => i.value);
    return checked.length ? checked : ['1h'];
  }

  function renderScannerSearchResults() {
    const el = document.getElementById('scannerSearchResults');
    if (!el) return;
    if (!_searchResults.length) { el.innerHTML = ''; return; }
    el.innerHTML = _searchResults.map(r => {
      const inList = (_scannerCfg?.coins || []).some(c => c.symbol === r.symbol);
      return `<button class="btn-sm" ${inList ? 'disabled' : ''} onclick="scannerAddSymbol('${escHtml(r.symbol)}')" title="${escHtml(r.baseAsset)}/${escHtml(r.quoteAsset)}">${inList ? '✓ ' : '+ '}${escHtml(r.symbol)}</button>`;
    }).join('');
  }

  function scannerSearchInput(v) {
    clearTimeout(_searchTimer);
    _searchTimer = setTimeout(() => scannerSearchNow(v), 220);
  }

  async function scannerSearchNow(v) {
    const input = document.getElementById('scannerAddSymbol');
    const raw = v != null ? v : (input ? input.value : '');
    const q = String(raw || '').trim();
    if (!q) { _searchResults = []; renderScannerSearchResults(); return; }
    const el = document.getElementById('scannerSearchResults');
    if (el) el.innerHTML = '<span style="font-family:var(--mono);font-size:10px;color:var(--muted);">Searching…</span>';
    try {
      const out = await scannerApi(`/api/scanner/search?q=${encodeURIComponent(q)}&limit=20`);
      _searchResults = out.results || [];
      if (!_searchResults.length) { if (el) el.innerHTML = '<span style="font-family:var(--mono);font-size:10px;color:var(--red);">No matching Binance USDT perpetual.</span>'; return; }
      renderScannerSearchResults();
      // Also show the server-side TA / pattern read for the top match on the chart search box.
      const exact = _searchResults.find(r => r.symbol === normalizeQuery(q)) || _searchResults[0];
      if (exact) showChartSearchAnalysis(exact.symbol);
    } catch (e) {
      if (el) el.innerHTML = `<span style="font-family:var(--mono);font-size:10px;color:var(--red);">${escHtml(e.message)}</span>`;
    }
  }

  async function scannerAddSymbol(symbol) {
    try {
      const tfs = selectedAddTimeframes();
      await scannerApi('/api/scanner/add', { method: 'POST', body: { symbol, timeframes: tfs } });
      _searchResults = [];
      await renderScannerPanel();
      const inp = document.getElementById('scannerAddSymbol');
      if (inp) inp.value = '';
      const res = document.getElementById('chartSearchAnalysis');
      if (res) showChartSearchAnalysis(normalizeQuery(symbol));
    } catch (e) { alert('Add failed: ' + e.message); }
  }

  async function scannerRemove(symbol) {
    try { await scannerApi('/api/scanner/remove', { method: 'POST', body: { symbol } }); await renderScannerPanel(); }
    catch (e) { alert('Remove failed: ' + e.message); }
  }
  async function scannerTogglePause(symbol, paused) {
    try { await scannerApi('/api/scanner/pause', { method: 'POST', body: { symbol, paused } }); await renderScannerPanel(); }
    catch (e) { alert('Pause failed: ' + e.message); }
  }
  async function scannerSetTimeframes(symbol) {
    const coin = (_scannerCfg?.coins || []).find(c => c.symbol === symbol);
    if (!coin) return;
    const answer = prompt(`Timeframes for ${symbol} (comma separated):`, coin.timeframes.join(', '));
    if (answer == null) return;
    const tfs = answer.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    try { await scannerApi('/api/scanner/timeframes', { method: 'POST', body: { symbol, timeframes: tfs } }); await renderScannerPanel(); }
    catch (e) { alert('Timeframes failed: ' + e.message); }
  }
  async function scanNowServer() {
    try { await scannerApi('/api/scanner/scan', { method: 'POST', body: {} }); await renderScannerPanel(); if (typeof loadHubSignals === 'function') loadHubSignals(); }
    catch (e) { alert('Scan failed: ' + e.message); }
  }

  /** Shared chart-page coin search: TradingView chart + server TA/pattern results + Add to scanner. */
  async function chartSearchCoin(symbol) {
    const sym = normalizeQuery(symbol);
    if (!sym) return;
    const input = document.getElementById('chartSearchInput');
    if (input) input.value = sym;
    const tvInput = document.getElementById('tvChartSearchInput');
    if (tvInput) tvInput.value = sym;
    if (typeof renderTVChart === 'function') renderTVChart(sym.replace(/USDT$/, ''), sym + ' Perpetual', 'crypto');
    else if (typeof openAssetChart === 'function') openAssetChart(sym.replace(/USDT$/, ''), sym + ' Perpetual', 'crypto');
    await showChartSearchAnalysis(sym);
  }

  async function showChartSearchAnalysis(symbol) {
    const sym = normalizeQuery(symbol);
    const el = document.getElementById('chartSearchAnalysis');
    if (!el || !sym) return;
    el.innerHTML = `<div style="font-family:var(--mono);font-size:11px;color:var(--muted);">Loading server TA for ${escHtml(sym)}…</div>`;
    try {
      const out = await scannerApi(`/api/scanner/candles?symbol=${encodeURIComponent(sym)}&tf=1h&limit=200`);
      _lastAnalysis = out;
      const ta = out.ta || {};
      const fmt = v => v == null ? '—' : (Math.abs(Number(v)) < 1 ? Number(v).toFixed(5) : Number(v).toFixed(2));
      const signals = out.signals || [];
      const patterns = out.patterns || [];
      el.innerHTML = `
        <div class="card" style="padding:12px;">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px;">
            <strong style="font-family:var(--mono);font-size:13px;">${escHtml(out.symbol)}</strong>
            <span style="font-family:var(--mono);font-size:11px;color:var(--muted);">1h · ${out.candles.length} closed candles</span>
            <span style="font-family:var(--mono);font-size:11px;">Price $${fmt(ta.price)}</span>
            <span style="font-family:var(--mono);font-size:11px;">RSI ${ta.rsi == null ? '—' : Number(ta.rsi).toFixed(1)}</span>
            <button class="btn-sm" onclick="scannerAddSymbol('${escHtml(out.symbol)}')">+ Add to scanner</button>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">
            ${signals.length ? signals.map(s => `<span class="badge" style="color:${s.side === 'long' ? 'var(--green)' : 'var(--red)'};">${escHtml(s.label)} · ${escHtml(s.detail)}</span>`).join('')
              : '<span style="font-family:var(--mono);font-size:10px;color:var(--muted);">No fresh indicator event on the last two candles.</span>'}
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${patterns.length ? patterns.map(p => `<span class="badge" style="color:${p.type === 'bullish' ? 'var(--green)' : 'var(--red)'};">${escHtml(p.pattern)} (${escHtml(p.confidence)})</span>`).join('')
              : '<span style="font-family:var(--mono);font-size:10px;color:var(--muted);">No recent chart pattern.</span>'}
          </div>
        </div>`;
    } catch (e) {
      el.innerHTML = `<div class="card" style="padding:12px;font-family:var(--mono);font-size:11px;color:var(--red);">${escHtml(e.message)}</div>`;
    }
  }

  window.scannerSearchInput = scannerSearchInput;
  window.scannerSearchNow = scannerSearchNow;
  window.scannerAddSymbol = scannerAddSymbol;
  window.scannerRemove = scannerRemove;
  window.scannerTogglePause = scannerTogglePause;
  window.scannerSetTimeframes = scannerSetTimeframes;
  window.scanNowServer = scanNowServer;
  window.chartSearchCoin = chartSearchCoin;
  window.showChartSearchAnalysis = showChartSearchAnalysis;
  window.renderScannerPanel = renderScannerPanel;
})();
