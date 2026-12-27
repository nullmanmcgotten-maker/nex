/* lab.js — Strategy Lab UI: data manager, strategy library (bulk drop), test setup.
 * Talks to the local-only /api/lab/* endpoints. Builder lives in labBuilder.js, results in labResults.js. */
(function () {
  const TF_MS = { '1m': 60e3, '3m': 180e3, '5m': 300e3, '15m': 900e3, '30m': 1800e3, '1h': 3600e3, '2h': 7200e3, '4h': 14400e3, '6h': 21600e3, '8h': 28800e3, '12h': 43200e3, '1d': 86400e3 };
  const QUICK = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'SUI', 'ARB', 'OP', 'APT', 'NEAR', 'INJ', 'WIF', 'PEPE', 'HYPE'];
  const QUICK_FX = ['EUR/USD', 'GBP/USD', 'USD/JPY', 'AUD/USD', 'USD/CAD', 'USD/CHF', 'NZD/USD', 'EUR/GBP', 'EUR/JPY', 'GBP/JPY', 'EUR/CHF', 'AUD/JPY'];
  const HIST = { '3m': 90, '6m': 182, '1y': 365, '2y': 730, '3y': 1095, '5y': 1825 };
  const FEES = { binance: ['Binance perp (taker 0.05%)', 0.05, 0.02], bybit: ['Bybit perp (taker 0.055%)', 0.055, 0.02], hyperliquid: ['Hyperliquid (taker 0.045%)', 0.045, 0.03], spot: ['Spot (0.10%)', 0.1, 0.03], forex: ['Forex spread (0.5 pip / side)', 0.005, 0.005] };
  const DEFAULTS = {
    form: { exchange: 'binance', market: 'perp', pairs: 'BTC ETH SOL', tfs: ['1h'], hist: '3y', from: '' },
    cfg: { capital: 10000, stakeType: 'pct', stakeValue: 10, maxOpen: 3, fee: 0.05, slip: 0.02, leverage: 1, funding: true, tf: 'auto', from: '', to: '', lookahead: true, oos: 30, feeStress: true, monteCarlo: true, pmTrades: 300, pmNetR: 0, pmT: 2, pmYears: 3, pmOf: 5, pmDd: 10, stageB: false, wf: false, wfTrain: 12, wfTest: 3 },
  };
  const L = window.LAB = { view: 'data', status: null, offline: null, datasets: [], strategies: [], sel: new Set(), targets: new Set(), runs: [], run: null, job: null, upload: null, source: null, form: null, cfg: null, charts: [], ready: false };

  // ── environment (Crypto & Stocks vs Forex) ──────────────────────
  // Each environment keeps its own Lab setup. The exchange list is filtered to
  // the active environment: forex workspace = forex exchange only, crypto
  // workspace = crypto exchanges only (no mixed-form defaults).
  function envName() { return (typeof getEnv === 'function' ? getEnv() : (window.NEXUS_ENV || 'crypto')) === 'forex' ? 'forex' : 'crypto'; }
  function exchangeEnv(ex) { return ex === 'forex' ? 'forex' : 'crypto'; }
  function formDefaults(env) {
    return env === 'forex'
      ? { exchange: 'forex', market: 'spot', pairs: 'EUR/USD GBP/USD USD/JPY', tfs: ['1d'], hist: '3y', from: '' }
      : { exchange: 'binance', market: 'perp', pairs: 'BTC ETH SOL', tfs: ['1h'], hist: '3y', from: '' };
  }
  function saveKey() { return 'nexus_lab_v1_' + envName(); }

  // ── helpers ─────────────────────────────────────────────────────
  const E = s => (typeof esc === 'function' ? esc(s) : String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])));
  const f2 = (n, d = 2) => n == null || !isFinite(n) ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const sgn = (n, d = 2, suf = '') => n == null ? '—' : `<span class="${n > 0 ? 'lab-pos' : n < 0 ? 'lab-neg' : ''}">${n > 0 ? '+' : ''}${f2(n, d)}${suf}</span>`;
  const day = ms => ms == null ? '—' : new Date(ms).toISOString().slice(0, 10);
  const root = () => document.getElementById('labRoot');
  L.E = E; L.f2 = f2; L.sgn = sgn; L.day = day; L.TF_MS = TF_MS;

  function save() { try { localStorage.setItem(saveKey(), JSON.stringify({ form: L.form, cfg: L.cfg, sel: [...L.sel], targets: [...L.targets], view: L.view })); } catch (e) {} }
  function restore() {
    let s = {}; try { s = JSON.parse(localStorage.getItem(saveKey()) || '{}'); } catch (e) {}
    // One-time migration from the old shared Lab key.
    if (!s.form && !s.cfg) { try { s = JSON.parse(localStorage.getItem('nexus_lab_v1') || '{}'); } catch (e) {} }
    const env = envName();
    let form = { ...formDefaults(env), ...(s.form || {}) };
    let mismatched = false;
    if (exchangeEnv(form.exchange) !== env) { form = formDefaults(env); mismatched = true; }
    L.form = form;
    L.cfg = { ...DEFAULTS.cfg, ...(s.cfg || {}) };
    if (mismatched) { const preset = FEES[L.form.exchange]; if (preset) { L.cfg.fee = preset[1]; L.cfg.slip = preset[2]; } }
    L.sel = new Set(s.sel || []); L.targets = new Set(s.targets || []); if (s.view) L.view = s.view;
  }
  function toast(msg, err) {
    const t = document.createElement('div'); t.className = 'lab-toast' + (err ? ' err' : ''); t.textContent = msg; t.setAttribute('role', 'status');
    document.body.appendChild(t); setTimeout(() => t.remove(), err ? 7000 : 3500);
  }
  async function api(method, path, body) {
    const opt = { method, headers: { 'X-Nexus-Lab': '1' } };
    if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    const res = await fetch('/api/lab' + path, opt);
    let j = null; try { j = await res.json(); } catch (e) {}
    if (!res.ok) { const err = new Error((j && j.error) || `Request failed (${res.status})`); err.status = res.status; err.body = j; throw err; }
    return j;
  }
  L.api = api; L.toast = toast; L.save = save;
  function setPath(obj, path, val) { const p = path.split('.'); let o = obj; for (let i = 0; i < p.length - 1; i++) o = o[p[i]]; o[p[p.length - 1]] = val; }

  // ── loading ─────────────────────────────────────────────────────
  async function refresh(what = ['data', 'strategies', 'runs']) {
    const jobs = [];
    if (what.includes('data')) jobs.push(api('GET', '/data').then(r => { L.datasets = r.datasets; }));
    if (what.includes('strategies')) jobs.push(api('GET', '/strategies').then(r => { L.strategies = r.strategies; }));
    if (what.includes('runs')) jobs.push(api('GET', '/runs').then(r => { L.runs = r.runs; }));
    await Promise.all(jobs);
  }
  L.refresh = refresh;

  window.labOnShow = async function () {
    if (!L.ready) {
      restore();
      try { L.status = await api('GET', '/status'); L.offline = null; await refresh(); L.ready = true; }
      catch (e) { L.offline = e; }
      if (!L.offline && L.view === 'data' && L.strategies.length && L.datasets.length) L.view = 'strategies';
    }
    render();
  };

  // Called by main.js before the Lab tab re-renders after an environment switch.
  L.onEnvChange = function (env) {
    if (!L.form) return;
    if (exchangeEnv(L.form.exchange) === env) return;
    L.form = formDefaults(env);
    const preset = FEES[L.form.exchange];
    if (preset) { L.cfg.fee = preset[1]; L.cfg.slip = preset[2]; }
    save();
    if (L.ready && !L.offline && root()) render();
  };

  // ── shell ───────────────────────────────────────────────────────
  function render() {
    const el = root(); if (!el) return;
    destroyCharts();
    if (L.offline) {
      el.innerHTML = `<div class="lab-card"><h3>🧪 Strategy Lab</h3><div class="lab-note">The Strategy Lab downloads years of candles, runs strategy files and stores results, so it only works on <b>your own computer</b> with the NEXUS server running (<code>node server.js</code>), opened at <b>http://localhost:3000</b>.<br><br>If you are on that address and still see this, the server may be an older version. Details: <span class="lab-dim">${E(L.offline.message)}</span></div><div style="margin-top:12px"><button class="lab-btn" data-act="retry">Try again</button></div></div>`;
      return;
    }
    const py = L.status.python;
    const steps = [['data', '① Data', L.datasets.length], ['strategies', '② Strategies', L.strategies.length], ['test', '③ Test setup', L.sel.size ? L.sel.size + ' picked' : ''], ['results', '④ Results', L.runs.length || ''], ['sweeps', '⑤ Sweeps', ''], ['paper', '⑥ Paper & Live', '']];
    el.innerHTML = `
      <div class="lab-steps" role="tablist">${steps.map(([k, n, c]) => `<button class="lab-step ${L.view === k ? 'on' : ''}" role="tab" aria-selected="${L.view === k}" data-act="view" data-v="${k}">${n}${c !== '' && c != null ? `<small>${E(c)}</small>` : ''}</button>`).join('')}</div>
      ${py.ok ? '' : `<div class="lab-card" style="border-color:rgba(245,166,35,.5)"><div class="lab-note"><b>Python not found.</b> ${E(py.help || '')} <span class="lab-dim">(${E((py.problems || []).join('; '))})</span><br>Visual strategies and all data features work without Python; only <code>.py</code> strategy files need it.</div></div>`}
      <div id="labView"></div>`;
    const v = document.getElementById('labView');
    if (L.view === 'data') viewData(v); else if (L.view === 'strategies') viewStrategies(v);
    else if (L.view === 'test') viewTest(v); else if (L.view === 'builder') LAB.renderBuilder(v); else if (L.view === 'results') LAB.renderResults(v);
    else if (L.view === 'sweeps') L.renderSweeps(v); else if (L.view === 'paper') L.renderPaper(v);
  }
  L.render = render;
  function destroyCharts() { (L.charts || []).forEach(c => { try { c.destroy(); } catch (e) {} }); L.charts = []; }
  L.destroyCharts = destroyCharts;
  function go(v) { L.view = v; save(); render(); window.scrollTo({ top: 0 }); }
  L.go = go;

  // ── ① DATA ──────────────────────────────────────────────────────
  function marketsFor(ex) { return (L.status.exchanges[ex] || {}).markets || ['perp']; }
  function tfsFor(ex) { return (L.status.exchanges[ex] || {}).timeframes || Object.keys(TF_MS); }
  function estimate() {
    const f = L.form, syms = parseSyms(f.pairs).length, days = f.hist === 'custom' && f.from ? Math.max(1, (Date.now() - new Date(f.from).getTime()) / 864e5) : (HIST[f.hist] || 365);
    let candles = 0; f.tfs.forEach(tf => { candles += days * 864e5 / TF_MS[tf]; });
    candles *= syms; const mb = candles * 48 / 1048576;
    return { syms, candles: Math.round(candles), mb, requests: Math.ceil(candles / 1000) };
  }
  const parseSyms = s => [...new Set(String(s || '').split(/[\s,;]+/).map(x => x.trim()).filter(Boolean))];
  function viewData(v) {
    const env = envName();
    const allEx = Object.keys(L.status.exchanges);
    let exchs = allEx.filter(e => env === 'forex' ? e === 'forex' : e !== 'forex');
    if (!exchs.length) exchs = allEx;
    if (!exchs.includes(L.form.exchange)) {
      Object.assign(L.form, formDefaults(env));
      const preset = FEES[L.form.exchange]; if (preset) { L.cfg.fee = preset[1]; L.cfg.slip = preset[2]; }
    }
    const f = L.form, ex = f.exchange, mk = marketsFor(ex); if (!mk.includes(f.market)) f.market = mk[0];
    {
      const avail = tfsFor(ex); if (env === 'forex' && f.tfs.some(tf => !avail.includes(tf))) { f.tfs = f.tfs.filter(tf => avail.includes(tf)); if (!f.tfs.length) f.tfs = [avail.includes('1d') ? '1d' : avail[0]]; }
    }
    const avail = tfsFor(ex), est = estimate(), cur = new Set(parseSyms(f.pairs).map(x => x.toUpperCase()));
    const isFx = ex === 'forex', quick = isFx ? QUICK_FX : QUICK;
    const flowNeed = L.datasets.filter(d => d.exchange === 'binance' && (d.flowPct || 0) < 100);
    const jobRunning = !!(L.job && L.job.status === 'running');
    const flowBadge = d => d.exchange === 'forex'
      ? '<span class="lab-badge" title="Forex has no real traded volume: Twelve Data/OANDA give tick volume, ECB daily rates give zero.">proxy volume</span>'
      : d.exchange !== 'binance' ? '<span class="lab-dim" title="This exchange does not publish taker-buy volume; delta/CVD are only available from Binance klines.">no flow</span>'
      : (d.flowPct || 0) >= 100 ? '<span class="lab-badge ok" title="Taker-buy flow stored for every candle (delta/CVD/absorption available).">flow ✓</span>'
      : d.flowPct > 0 ? `<span class="lab-badge warn" title="${d.flowCandles} of ${d.candles} candles have taker-buy flow.">flow ${d.flowPct}%</span>`
      : '<span class="lab-badge warn" title="No taker-buy flow yet — click Backfill taker-buy flow.">no flow</span>';
    v.innerHTML = `
      <div class="lab-card"><h3>Downloaded data <span class="lab-sub">${L.datasets.length} dataset${L.datasets.length === 1 ? '' : 's'} on this computer</span></h3>
        <div class="lab-note" style="margin-bottom:10px">Binance klines also store <b>taker-buy volume</b> (a small sidecar next to each file) so strategies can use <code>delta</code>, <code>cvd</code>, <code>absorption_flag</code>, <code>rvol</code>, volume profile and anchored VWAP. Older Binance downloads lack it — press <b>Backfill taker-buy flow</b> to re-read the klines for their stored range. Forex volume is only a <b>proxy</b> (tick volume); other exchanges publish no flow.</div>
        <div class="lab-row" style="margin-bottom:10px">
          ${flowNeed.length ? `<button class="lab-btn" data-act="flowBackfill" data-scope="all">↻ Backfill taker-buy flow (${flowNeed.length} Binance dataset${flowNeed.length > 1 ? 's' : ''})</button>` : ''}
          <button class="lab-btn danger sm" data-act="delAllData" ${(!L.datasets.length || jobRunning) ? 'disabled' : ''} title="Remove every downloaded candle, flow, funding and open-interest file from this computer. Strategies and results are kept.">🗑 Delete all downloaded data${L.datasets.length ? ` (${L.datasets.length})` : ''}</button>
        </div>
        ${L.datasets.length ? `<div class="lab-scroll"><table class="lab-table"><thead><tr><th>Exchange</th><th>Market</th><th>Pair</th><th>Timeframe</th><th class="num">Candles</th><th>From</th><th>To</th><th>Gaps</th><th>Volume / flow</th><th></th></tr></thead><tbody>
          ${L.datasets.map(d => `<tr><td>${E(d.exchange)}</td><td>${E(d.market)}</td><td><b>${E(d.symbol)}</b></td><td>${E(d.tf)}</td><td class="num">${f2(d.candles, 0)}</td><td>${day(d.first)}</td><td>${day(d.last)}</td>
          <td>${d.gaps ? `<span class="lab-badge warn" title="${d.missingCandles} missing candles (exchange outages or delistings)">${d.gaps} gap${d.gaps > 1 ? 's' : ''}</span>` : '<span class="lab-badge ok">none</span>'}</td>
          <td>${flowBadge(d)}${d.exchange === 'binance' && (d.flowPct || 0) < 100 ? ` <button class="lab-btn sm" data-act="flowBackfill" data-ex="${E(d.exchange)}" data-mk="${E(d.market)}" data-sym="${E(d.symbol)}" data-tf="${E(d.tf)}" title="Re-read Binance klines to store taker-buy flow for these candles">Backfill</button>` : ''}</td>
          <td><button class="lab-btn danger sm" data-act="delData" data-ex="${E(d.exchange)}" data-mk="${E(d.market)}" data-sym="${E(d.symbol)}" data-tf="${E(d.tf)}" aria-label="Delete ${E(d.symbol)} ${E(d.tf)}">Delete</button></td></tr>`).join('')}</tbody></table></div>`
          : `<div class="lab-empty">No data yet. Choose pairs and timeframes below and press <b>Download</b>. Everything stays on this computer.</div>`}
      </div>
      <div class="lab-card"><h3>Download history</h3>
        <div class="lab-row">
          <div class="lab-field"><label for="labEx">Exchange</label><select id="labEx" data-k="form.exchange" data-rerender="1">${exchs.map(e => `<option ${e === ex ? 'selected' : ''}>${e}</option>`).join('')}</select></div>
          <div class="lab-field"><label for="labMk">Market</label><select id="labMk" data-k="form.market" data-rerender="1">${mk.map(m => `<option ${m === f.market ? 'selected' : ''} value="${m}">${m === 'perp' ? 'perpetual futures' : 'spot'}</option>`).join('')}</select></div>
          <div class="lab-field"><label for="labHist">History</label><select id="labHist" data-k="form.hist" data-rerender="1">${Object.keys(HIST).map(h => `<option value="${h}" ${h === f.hist ? 'selected' : ''}>last ${h.replace('m', ' months').replace('y', ' years')}</option>`).join('')}<option value="custom" ${f.hist === 'custom' ? 'selected' : ''}>from a date…</option></select></div>
          ${f.hist === 'custom' ? `<div class="lab-field"><label for="labFrom">Start date</label><input id="labFrom" type="date" data-k="form.from" data-rerender="1" value="${E(f.from)}"></div>` : ''}
        </div>
        <div class="lab-field" style="margin-bottom:10px"><label for="labPairs">${isFx ? 'Forex pairs (e.g. EUR/USD GBP/USD USD/JPY — any order works)' : 'Pairs (type any symbol, separated by spaces or commas)'}</label><textarea id="labPairs" data-k="form.pairs" data-rerender="1" spellcheck="false" placeholder="${isFx ? 'EUR/USD GBP/USD USD/JPY' : 'BTC ETH SOL'}">${E(f.pairs)}</textarea></div>
        <div class="lab-chips" style="margin-bottom:14px" aria-label="Quick pick pairs">${quick.map(q => `<button class="lab-chip ${cur.has(q) ? 'on' : ''}" data-act="quickPair" data-q="${q}" aria-pressed="${cur.has(q)}">${q}</button>`).join('')}</div>
        <div class="lab-lbl" style="margin-bottom:6px">Timeframes</div>
        <div class="lab-chips" style="margin-bottom:14px">${Object.keys(TF_MS).map(tf => { const ok = avail.includes(tf); return `<button class="lab-chip ${f.tfs.includes(tf) ? 'on' : ''}" ${ok ? '' : 'disabled style="opacity:.35;cursor:not-allowed" title="Not offered by ' + E(ex) + '"'} data-act="tf" data-tf="${tf}" aria-pressed="${f.tfs.includes(tf)}">${tf}</button>`; }).join('')}</div>
        <div class="lab-note" style="margin-bottom:12px">${est.syms ? `<b>${est.syms}</b> pair${est.syms > 1 ? 's' : ''} × <b>${f.tfs.length}</b> timeframe${f.tfs.length > 1 ? 's' : ''} ≈ <b>${f2(est.candles, 0)}</b> candles (~${f2(est.mb, est.mb < 10 ? 1 : 0)} MB, ~${est.requests} requests). ${est.candles > 2e6 ? '<span class="lab-neg">That is a lot — 1-minute data over years takes a long time; consider fewer pairs.</span>' : ''}` : 'Add at least one pair.'}
          ${ex === 'hyperliquid' ? '<br>Hyperliquid only serves its most recent ~5,000 candles per timeframe, so long histories are not available there.' : ''}${ex === 'binance' ? '<br>If Binance returns an error 451 or 403 your region is blocked — use Bybit instead.' : ''}
          ${isFx ? '<br><b>Forex sources:</b> Twelve Data → OANDA practice (deep intraday history) → ECB daily rates via Frankfurter (keyless, <b>daily only</b>). Add free keys in <b>Settings → API keys</b>. Weekend closures are not counted as gaps.' : ''}
          <br>Already-downloaded ranges are not fetched again; only new candles are added.</div>
        <button class="lab-btn" data-act="download" ${!est.syms || !f.tfs.length ? 'disabled' : ''}>⬇ Download data</button>
      </div>
      <div id="labJobs"></div>`;
    renderJobs();
  }
  function renderJobs() {
    const el = document.getElementById('labJobs'); if (!el || !L.job) { if (el) el.innerHTML = ''; return; }
    const j = L.job;
    if (j.kind === 'flow') {
      el.innerHTML = `<div class="lab-card"><h3>Taker-buy flow backfill <span class="lab-sub">${j.status === 'done' ? 'finished' : 'running…'}</span></h3><div class="lab-scroll"><table class="lab-table"><thead><tr><th>Pair</th><th>Timeframe</th><th>Status</th><th class="num">Flow rows now</th></tr></thead><tbody>
        ${j.items.map(i => `<tr><td><b>${E((i.symbol || '').toUpperCase())}</b></td><td>${E(i.tf)}</td><td>${i.status === 'done' ? '<span class="lab-badge ok">done</span>' : i.status === 'error' ? `<span class="lab-badge bad">failed</span> <span class="lab-neg" style="font-size:11.5px;white-space:normal">${E(i.error)}</span>` : i.status === 'running' ? `<span class="lab-badge info">fetching</span> <span class="lab-dim">${f2(i.fetched || 0, 0)} rows</span>` : '<span class="lab-badge">queued</span>'}${i.status === 'done' && i.result && i.result.flowPct < 100 ? `<div class="lab-dim" style="font-size:11px;white-space:normal">Only ${i.result.flowPct}% covered — the exchange may be missing candles ${E(i.symbol)} ${E(i.tf)}.</div>` : ''}</td><td class="num">${i.result ? `${f2(i.result.flowCandles || 0, 0)} (${i.result.flowPct || 0}%)` : ''}</td></tr>`).join('')}</tbody></table></div></div>`;
      return;
    }
    el.innerHTML = `<div class="lab-card"><h3>Download progress <span class="lab-sub">${j.status === 'done' ? 'finished' : 'running…'}</span></h3><div class="lab-scroll"><table class="lab-table"><thead><tr><th>Pair</th><th>Timeframe</th><th>Status</th><th class="num">Candles added</th><th>Reached</th></tr></thead><tbody>
      ${j.items.map(i => `<tr><td><b>${E(i.symbol.toUpperCase())}</b></td><td>${E(i.tf)}</td><td>${i.status === 'done' ? '<span class="lab-badge ok">done</span>' : i.status === 'error' ? `<span class="lab-badge bad">failed</span> <span class="lab-neg" style="font-size:11.5px;white-space:normal">${E(i.error)}</span>` : i.status === 'running' ? '<span class="lab-badge info">downloading</span>' : '<span class="lab-badge">queued</span>'}${i.warning ? `<div class="lab-dim" style="font-size:11px;white-space:normal">funding: ${E(i.warning)}</div>` : ''}</td><td class="num">${f2(i.result ? i.result.newCandles : i.fetched, 0)}</td><td>${i.upTo ? day(i.upTo) : i.result ? day(i.result.last) : ''}</td></tr>`).join('')}</tbody></table></div></div>`;
  }
  async function startDownload() {
    const f = L.form, syms = parseSyms(f.pairs); if (!syms.length || !f.tfs.length) return;
    const fromMs = f.hist === 'custom' ? (f.from ? new Date(f.from).getTime() : Date.now() - 365 * 864e5) : Date.now() - HIST[f.hist] * 864e5;
    const jobs = []; syms.forEach(s => f.tfs.forEach(tf => jobs.push({ exchange: f.exchange, market: f.market, symbol: s, tf, fromMs })));
    try {
      const r = await api('POST', '/data/download', { jobs }); L.job = { status: 'running', items: jobs.map(j => ({ ...j, status: 'queued', fetched: 0 })) }; renderJobs(); save();
      const timer = setInterval(async () => {
        try { L.job = await api('GET', '/jobs/' + r.jobId); if (L.view === 'data') renderJobs();
          if (L.job.status === 'done') { clearInterval(timer); await refresh(['data']); const bad = L.job.items.filter(i => i.status === 'error').length; toast(bad ? `${bad} download(s) failed — see details below.` : 'Download complete.', !!bad); if (L.view === 'data') render(); else renderShellCounts(); }
        } catch (e) { clearInterval(timer); toast(e.message, true); }
      }, 800);
    } catch (e) { toast(e.message, true); }
  }
  function renderShellCounts() { /* step counts refresh on next render */ }

  // ── ② STRATEGIES ────────────────────────────────────────────────
  function risk(c) {
    if (!c) return '';
    const p = []; if (c.stoploss) p.push('SL ' + f2(Math.abs(c.stoploss) * 100, 1) + '%'); if (c.takeProfit) p.push('TP ' + f2(c.takeProfit * 100, 1) + '%');
    if (c.minimal_roi && Object.keys(c.minimal_roi).length) p.push('ROI table'); if (c.trailing_stop) p.push('trailing'); if (c.can_short) p.push('shorts'); return p.join(' · ') || '—';
  }
  function viewStrategies(v) {
    const S = L.strategies;
    v.innerHTML = `
      ${L.portfolioCard ? L.portfolioCard() : ''}
      <div class="lab-card"><h3>Add strategies <span class="lab-sub">drop many at once</span></h3>
        <div class="lab-drop" id="labDrop" tabindex="0" role="button" aria-label="Choose strategy files"><div style="font-size:26px">📂</div><div><b>Drop .py files, a .zip of strategies, or exported visual (.json) strategies here</b></div><div class="lab-note" style="margin-top:6px">or click to choose files — as many as you like. Freqtrade-style classes and the simple <code>populate(df)</code> format are both accepted.</div></div>
        <input type="file" id="labFiles" multiple accept=".py,.zip,.json" style="display:none">
        <div class="lab-row" style="margin:14px 0 0"><button class="lab-btn" data-act="newVisual">＋ Build a strategy visually</button><button class="lab-btn ghost" data-act="addExamples">Add example strategies</button></div>
        ${L.upload ? `<div style="margin-top:14px"><div class="lab-lbl" style="margin-bottom:6px">Last upload</div>${L.upload.map(r => `<div style="font-size:12.5px;padding:4px 0">${r.ok ? '<span class="lab-badge ok">added</span>' : '<span class="lab-badge bad">problem</span>'} <b>${E(r.file)}</b>${r.name && r.name !== r.file ? ` → ${E(r.name)}` : ''} ${r.error ? `<span class="lab-neg" style="white-space:normal">${E(r.error)}</span>` : ''}</div>`).join('')}</div>` : ''}
      </div>
      <div class="lab-card"><h3>Strategy library <span class="lab-sub">${S.length} strateg${S.length === 1 ? 'y' : 'ies'} · ${L.sel.size} selected for testing</span></h3>
        ${S.length ? `<div class="lab-row"><button class="lab-btn ghost sm" data-act="selAll">Select all</button><button class="lab-btn ghost sm" data-act="selNone">Select none</button><button class="lab-btn sm" data-act="toTest" ${L.sel.size ? '' : 'disabled'}>Test ${L.sel.size || ''} selected →</button></div>
        <div class="lab-scroll"><table class="lab-table"><thead><tr><th></th><th>Name</th><th>Type</th><th>Timeframe</th><th>Risk settings</th><th>Status</th><th></th></tr></thead><tbody>
        ${S.map(s => `<tr class="${L.sel.has(s.id) ? 'sel' : ''}"><td><input type="checkbox" data-act="pick" data-id="${E(s.id)}" ${L.sel.has(s.id) ? 'checked' : ''} ${s.status === 'error' ? 'disabled' : ''} aria-label="Select ${E(s.name)}"></td>
          <td><b>${E(s.name)}</b></td><td><span class="lab-badge ${s.kind === 'visual' ? 'info' : ''}">${s.kind === 'visual' ? 'visual' : s.format === 'simple' ? 'python · simple' : 'python · freqtrade'}</span></td><td>${E(s.timeframe || '—')}</td><td class="lab-dim">${E(risk(s.config))}</td>
          <td style="white-space:normal;max-width:360px">${s.status === 'error' ? `<span class="lab-badge bad">error</span> <span class="lab-neg" style="font-size:11.5px">${E(s.error)}</span>` : `<span class="lab-badge ok">ready</span>${(s.warnings || []).length ? ` <span class="lab-badge warn" title="${E(s.warnings.join('\n'))}">${s.warnings.length} note${s.warnings.length > 1 ? 's' : ''}</span>` : ''}`}</td>
          <td style="white-space:nowrap">${s.status === 'ok' ? `<button class="lab-btn ghost sm" data-act="viewSrc" data-id="${E(s.id)}">View</button> ` : ''}${s.kind === 'visual' ? `<button class="lab-btn ghost sm" data-act="editVisual" data-id="${E(s.id)}">Edit</button> ` : ''}<button class="lab-btn danger sm" data-act="delStrat" data-id="${E(s.id)}" aria-label="Delete ${E(s.name)}">Delete</button></td></tr>`).join('')}</tbody></table></div>` : `<div class="lab-empty">No strategies yet — drop some files above, add the examples, or build one visually.</div>`}
        ${L.source ? `<div style="margin-top:14px"><div class="lab-lbl" style="margin-bottom:6px">${E(L.source.name)} ${(L.source.warnings || []).map(w => `<div class="lab-neg" style="text-transform:none;letter-spacing:0;font-size:11.5px">⚠ ${E(w)}</div>`).join('')}</div><div class="lab-code">${E(L.source.text)}</div></div>` : ''}
      </div>`;
    const drop = document.getElementById('labDrop'), inp = document.getElementById('labFiles');
    drop.addEventListener('click', () => inp.click()); drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inp.click(); } });
    drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); }); drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); uploadFiles([...e.dataTransfer.files]); });
    inp.addEventListener('change', () => { uploadFiles([...inp.files]); inp.value = ''; });
  }
  async function toB64(file) { const buf = new Uint8Array(await file.arrayBuffer()); let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000)); return btoa(s); }
  async function uploadFiles(files) {
    if (!files.length) return;
    try {
      const payload = []; for (const f of files) payload.push(/\.zip$/i.test(f.name) ? { name: f.name, b64: await toB64(f) } : { name: f.name, text: await f.text() });
      toast(`Checking ${files.length} file${files.length > 1 ? 's' : ''}…`);
      const r = await api('POST', '/strategies/upload', { files: payload }); L.upload = r.results; L.strategies = r.strategies;
      r.results.filter(x => x.ok && x.id).forEach(x => L.sel.add(x.id)); save();
      const ok = r.results.filter(x => x.ok).length; toast(`${ok} strateg${ok === 1 ? 'y' : 'ies'} added${r.results.length - ok ? `, ${r.results.length - ok} with problems` : ''}.`, ok === 0);
      render();
    } catch (e) { toast(e.message, true); }
  }

  // ── ③ TEST SETUP ────────────────────────────────────────────────
  function groupedData() {
    const m = new Map();
    L.datasets.forEach(d => { const k = `${d.exchange}|${d.market}|${d.symbol}`; if (!m.has(k)) m.set(k, { key: k, exchange: d.exchange, market: d.market, symbol: d.symbol, tfs: {} }); m.get(k).tfs[d.tf] = d; });
    return [...m.values()];
  }
  function viewTest(v) {
    const c = L.cfg, sel = L.strategies.filter(s => L.sel.has(s.id) && s.status === 'ok'), groups = groupedData();
    [...L.targets].forEach(k => { if (!groups.some(g => g.key === k)) L.targets.delete(k); });
    if (!L.targets.size && !L.targetsTouched) groups.forEach(g => L.targets.add(g.key)); // sensible default: test on every downloaded pair
    const tfs = [...new Set(L.datasets.map(d => d.tf))].sort((a, b) => TF_MS[a] - TF_MS[b]);
    const chosen = groups.filter(g => L.targets.has(g.key));
    const missing = []; sel.forEach(s => { const tf = c.tf === 'auto' ? s.timeframe : c.tf; chosen.forEach(g => { if (!g.tfs[tf]) missing.push(`${s.name} needs ${g.symbol} ${tf}`); }); });
    const lo = chosen.length ? Math.max(...chosen.flatMap(g => Object.values(g.tfs).map(d => d.first))) : null, hi = chosen.length ? Math.min(...chosen.flatMap(g => Object.values(g.tfs).map(d => d.last))) : null;
    const can = sel.length && chosen.length && !missing.length;
    const num = (k, label, step = 'any', min) => `<div class="lab-field"><label for="c_${k}">${label}</label><input id="c_${k}" type="number" step="${step}" ${min != null ? `min="${min}"` : ''} data-k="cfg.${k}" data-type="num" value="${E(c[k])}"></div>`;
    const chk = (k, label) => `<label style="display:flex;gap:8px;align-items:center;font-size:13px;cursor:pointer;min-height:32px"><input type="checkbox" data-k="cfg.${k}" data-type="bool" ${c[k] ? 'checked' : ''}> ${label}</label>`;
    v.innerHTML = `
      <div class="lab-two">
        <div class="lab-card"><h3>Strategies to test <span class="lab-sub">${sel.length} selected</span></h3>
          ${sel.length ? sel.map(s => `<div style="padding:6px 0;border-bottom:1px solid var(--border);font-size:13px"><b>${E(s.name)}</b> <span class="lab-badge ${s.kind === 'visual' ? 'info' : ''}">${s.kind}</span> <span class="lab-dim">${E(s.timeframe)}</span></div>`).join('') : `<div class="lab-empty">Pick strategies in step ②.</div>`}
          <div style="margin-top:12px"><button class="lab-btn ghost sm" data-act="view" data-v="strategies">← Change selection</button></div></div>
        <div class="lab-card"><h3>Pairs to trade <span class="lab-sub">${chosen.length} selected</span></h3>
          ${groups.length ? `<div class="lab-chips">${groups.map(g => `<button class="lab-chip ${L.targets.has(g.key) ? 'on' : ''}" data-act="target" data-k="${E(g.key)}" aria-pressed="${L.targets.has(g.key)}" title="${Object.keys(g.tfs).join(', ')}">${E(g.symbol)} <span class="lab-dim">${E(g.exchange)} ${g.market}</span></button>`).join('')}</div><div class="lab-row" style="margin:10px 0 0"><button class="lab-btn ghost sm" data-act="allTargets">All</button><button class="lab-btn ghost sm" data-act="noTargets">None</button></div>` : `<div class="lab-empty">Download data in step ① first.</div>`}
          ${lo != null && hi != null ? `<div class="lab-note" style="margin-top:10px">Data available for the selection: <b>${day(lo)}</b> → <b>${day(hi)}</b></div>` : ''}</div>
      </div>
      <div class="lab-card"><h3>Trading assumptions</h3>
        <div class="lab-row">${FEES ? Object.values(FEES).map(([n, fee, slip]) => `<button class="lab-btn ghost sm" data-act="feePreset" data-fee="${fee}" data-slip="${slip}">${E(n)}</button>`).join('') : ''}</div>
        <div class="lab-row">${num('capital', 'Starting capital', 100, 1)}
          <div class="lab-field"><label for="c_stakeType">Position size</label><select id="c_stakeType" data-k="cfg.stakeType"><option value="pct" ${c.stakeType === 'pct' ? 'selected' : ''}>% of equity per trade</option><option value="fixed" ${c.stakeType === 'fixed' ? 'selected' : ''}>fixed amount</option><option value="risk" ${c.stakeType === 'risk' ? 'selected' : ''}>risk % of equity (uses stop-loss)</option></select></div>
          ${num('stakeValue', c.stakeType === 'fixed' ? 'Amount per trade' : c.stakeType === 'risk' ? 'Risk per trade %' : '% of equity', 'any', 0.01)}
          ${num('maxOpen', 'Max open trades', 1, 1)}${num('leverage', 'Leverage ×', 'any', 1)}</div>
        <div class="lab-row">${num('fee', 'Fee per side %', 0.001, 0)}${num('slip', 'Slippage per side %', 0.001, 0)}
          <div class="lab-field"><label for="c_tf">Timeframe</label><select id="c_tf" data-k="cfg.tf"><option value="auto" ${c.tf === 'auto' ? 'selected' : ''}>each strategy's own</option>${tfs.map(t => `<option ${c.tf === t ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
          <div class="lab-field"><label for="c_from">From</label><input id="c_from" type="date" data-k="cfg.from" value="${E(c.from)}"></div><div class="lab-field"><label for="c_to">To</label><input id="c_to" type="date" data-k="cfg.to" value="${E(c.to)}"></div></div>
        <div>${chk('funding', 'Charge perpetual funding rates (when downloaded)')}</div>
        <div class="lab-note" style="margin-top:6px">Percentages for stop-loss / take-profit are price moves. With leverage ×N, profit and loss on your margin are N times bigger and a position is liquidated near a 1/N adverse move.</div></div>
      ${L.testExtrasHtml(c)}
      <div class="lab-card"><h3>Reality checks <span class="lab-sub">these decide whether a result can be trusted</span></h3>
        <div class="lab-three">
          <div>${chk('lookahead', '<b>Lookahead check</b>')}<div class="lab-note">Re-runs each strategy on truncated data. If a signal changes when later candles are removed, the strategy is peeking at the future and its results are fake.</div></div>
          <div><div class="lab-field" style="max-width:170px"><label for="c_oos">Hold back unseen data %</label><input id="c_oos" type="number" min="0" max="60" step="5" data-k="cfg.oos" data-type="num" value="${E(c.oos)}"></div><div class="lab-note" style="margin-top:6px">Reports the final slice of history separately. A strategy that only works on the part you looked at is overfit. 0 turns this off.</div></div>
          <div>${chk('feeStress', '<b>Double the costs</b>')}${chk('monteCarlo', '<b>Shuffle-test (Monte Carlo)</b>')}<div class="lab-note">Does it survive twice the fees and slippage? How much of the result is just lucky ordering of trades?</div></div></div></div>
      ${missing.length ? `<div class="lab-card" style="border-color:rgba(255,77,106,.5)"><h3 style="color:var(--red)">Missing data</h3><div class="lab-note">${[...new Set(missing)].slice(0, 10).map(E).join('<br>')}${missing.length > 10 ? '<br>…' : ''}<br><br>Download these in step ① or change the timeframe above.</div></div>` : ''}
      <div class="lab-row"><button class="lab-btn" data-act="runTest" ${can ? '' : 'disabled'}>▶ Run test on ${sel.length} strateg${sel.length === 1 ? 'y' : 'ies'} × ${chosen.length} pair${chosen.length === 1 ? '' : 's'}</button>${!can ? `<span class="lab-note">${!sel.length ? 'Select strategies. ' : ''}${!chosen.length ? 'Select at least one pair. ' : ''}</span>` : ''}</div>`;
  }
  async function runTest() {
    const c = L.cfg, groups = groupedData().filter(g => L.targets.has(g.key));
    const body = {
      strategyIds: L.strategies.filter(s => L.sel.has(s.id) && s.status === 'ok').map(s => s.id),
      targets: groups.map(g => ({ exchange: g.exchange, market: g.market, symbol: g.symbol })), tf: c.tf === 'auto' ? null : c.tf,
      fromMs: c.from ? new Date(c.from + 'T00:00:00Z').getTime() : null, toMs: c.to ? new Date(c.to + 'T23:59:59Z').getTime() : null,
      run: { capital: +c.capital, stake: { type: c.stakeType, value: +c.stakeValue }, maxOpenTrades: +c.maxOpen, feePct: +c.fee, slippagePct: +c.slip, leverage: +c.leverage || 1, funding: !!c.funding },
      validate: { lookahead: !!c.lookahead, oos: (+c.oos || 0) / 100, feeStress: !!c.feeStress, monteCarlo: !!c.monteCarlo },
    };
    if (!L.testExtrasBody(c, body)) return;
    try { const r = await api('POST', '/backtest', body); L.run = { id: r.runId, status: 'running', progress: { done: 0, total: body.strategyIds.length }, results: [], request: body }; L.detail = null; save(); go('results'); LAB.pollRun(r.runId); }
    catch (e) { toast(e.message, true); }
  }

  // ── events ──────────────────────────────────────────────────────
  document.addEventListener('click', async ev => {
    const t = ev.target.closest('[data-act]'); if (!t || !t.closest('#labRoot')) return; const a = t.dataset.act;
    if (a === 'retry') { L.ready = false; return labOnShow(); }
    if (a === 'view') return go(t.dataset.v);
    if (a === 'quickPair') { const cur = parseSyms(L.form.pairs), q = t.dataset.q, i = cur.map(x => x.toUpperCase()).indexOf(q); if (i >= 0) cur.splice(i, 1); else cur.push(q); L.form.pairs = cur.join(' '); save(); return render(); }
    if (a === 'tf') { const i = L.form.tfs.indexOf(t.dataset.tf); if (i >= 0) L.form.tfs.splice(i, 1); else L.form.tfs.push(t.dataset.tf); L.form.tfs.sort((x, y) => TF_MS[x] - TF_MS[y]); save(); return render(); }
    if (a === 'download') return startDownload();
    if (a === 'delData') { if (!confirm(`Delete ${t.dataset.sym} ${t.dataset.tf} data?`)) return; try { await api('POST', '/data/delete', { exchange: t.dataset.ex, market: t.dataset.mk, symbol: t.dataset.sym, tf: t.dataset.tf }); await refresh(['data']); render(); } catch (e) { toast(e.message, true); } return; }
    if (a === 'delAllData') {
      if (!L.datasets.length) return;
      if (L.job && L.job.status === 'running') return toast('Wait for the current download or backfill to finish first.', true);
      if (!confirm(`Delete ALL downloaded data (${L.datasets.length} dataset${L.datasets.length === 1 ? '' : 's'} of candles + flow sidecars, funding and open interest)?\n\nStrategies, backtest results and paper/live accounts are kept.`)) return;
      t.disabled = true;
      try {
        const r = await api('POST', '/data/delete-all', {});
        L.job = null; await refresh(['data']);
        const mb = r.bytes ? `, ${(r.bytes / 1048576).toFixed(1)} MB` : '';
        toast(`Deleted ${r.removed} dataset${r.removed === 1 ? '' : 's'} (${r.files} files${mb}).`);
        render();
      } catch (e) { t.disabled = false; toast(e.message, true); }
      return;
    }
    if (a === 'flowBackfill') {
      const list = t.dataset.scope === 'all'
        ? L.datasets.filter(d => d.exchange === 'binance' && (d.flowPct || 0) < 100).map(d => ({ exchange: d.exchange, market: d.market, symbol: d.symbol, tf: d.tf }))
        : [{ exchange: t.dataset.ex, market: t.dataset.mk, symbol: t.dataset.sym, tf: t.dataset.tf }];
      if (!list.length) return;
      try {
        const r = await api('POST', '/data/flow', { jobs: list });
        L.job = { kind: 'flow', id: r.jobId, status: 'running', items: list.map(j => ({ ...j, status: 'queued', fetched: 0 })) }; renderJobs();
        const timer = setInterval(async () => {
          try { L.job = await api('GET', '/jobs/' + r.jobId); if (L.view === 'data') renderJobs();
            if (L.job.status === 'done') { clearInterval(timer); await refresh(['data']); const bad = L.job.items.filter(i => i.status === 'error').length; toast(bad ? `${bad} backfill(s) failed — see details.` : 'Taker-buy flow backfilled.', !!bad); if (L.view === 'data') render(); }
          } catch (e) { clearInterval(timer); toast(e.message, true); }
        }, 800);
      } catch (e) { toast(e.message, true); }
      return;
    }
    if (a === 'addExamples') { try { const r = await api('POST', '/examples/add', {}); L.upload = r.results; L.strategies = r.strategies; r.results.filter(x => x.ok && x.id).forEach(x => L.sel.add(x.id)); save(); toast('Example strategies added.'); render(); } catch (e) { toast(e.message, true); } return; }
    if (a === 'newVisual') { LAB.builderNew(); return go('builder'); }
    if (a === 'editVisual') { try { const r = await api('GET', '/strategies/' + encodeURIComponent(t.dataset.id)); LAB.builderLoad(r.spec, r.strategy.id); go('builder'); } catch (e) { toast(e.message, true); } return; }
    if (a === 'viewSrc') { try { const r = await api('GET', '/strategies/' + encodeURIComponent(t.dataset.id)); L.source = { name: r.strategy.name, text: r.source != null ? r.source : JSON.stringify(r.spec, null, 2), warnings: r.strategy.warnings }; render(); } catch (e) { toast(e.message, true); } return; }
    if (a === 'delStrat') { if (!confirm('Delete this strategy?')) return; try { await api('POST', '/strategies/delete', { id: t.dataset.id }); L.sel.delete(t.dataset.id); await refresh(['strategies']); L.source = null; save(); render(); } catch (e) { toast(e.message, true); } return; }
    if (a === 'selAll') { L.strategies.filter(s => s.status === 'ok').forEach(s => L.sel.add(s.id)); save(); return render(); }
    if (a === 'selNone') { L.sel.clear(); save(); return render(); }
    if (a === 'toTest') return go('test');
    if (a === 'target') { L.targetsTouched = true; const k = t.dataset.k; L.targets.has(k) ? L.targets.delete(k) : L.targets.add(k); save(); return render(); }
    if (a === 'allTargets') { groupedData().forEach(g => L.targets.add(g.key)); save(); return render(); }
    if (a === 'noTargets') { L.targetsTouched = true; L.targets.clear(); save(); return render(); }
    if (a === 'feePreset') { L.cfg.fee = +t.dataset.fee; L.cfg.slip = +t.dataset.slip; save(); return render(); }
    if (a === 'runTest') return runTest();
  });
  document.addEventListener('change', ev => {
    const t = ev.target; if (!t.closest || !t.closest('#labRoot')) return;
    if (t.dataset.act === 'pick') { t.checked ? L.sel.add(t.dataset.id) : L.sel.delete(t.dataset.id); save(); return render(); }
    if (t.dataset.k === 'form.exchange') {
      const ex = t.value, pairs = parseSyms(L.form.pairs);
      if (ex === 'forex' && !pairs.some(p => /^[A-Za-z]{6}$/.test(p) || /^[A-Za-z]{3}[\/\-][A-Za-z]{3}$/.test(p))) L.form.pairs = 'EUR/USD GBP/USD USD/JPY';
      if (ex !== 'forex' && pairs.some(p => /^[A-Za-z]{3}[\/\-][A-Za-z]{3}$/.test(p))) L.form.pairs = 'BTC ETH SOL';
      const avail = tfsFor(ex); if (ex === 'forex') L.form.tfs = L.form.tfs.filter(tf => avail.includes(tf)); if (!L.form.tfs.length) L.form.tfs = [ex === 'forex' ? '1d' : '1h'];
    }
    if (t.dataset.k && !t.dataset.kb) { let val = t.type === 'checkbox' ? t.checked : t.dataset.type === 'num' ? (t.value === '' ? 0 : +t.value) : t.value; try { setPath(L, t.dataset.k, val); } catch (e) { return; } save(); if (t.dataset.rerender || t.dataset.k === 'cfg.stakeType') render(); }
  });
})();
