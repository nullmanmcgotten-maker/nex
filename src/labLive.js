/* labLive.js — Strategy Lab extras: pass-mark panels, sweeps, paper trading, guarded live orders,
 * ranking/carry strategy form, and the "From your Strategy Lab" block for the Trade Signals tab. */
(function () {
  const L = window.LAB; if (!L) return;
  const { E, f2, sgn, day, api, toast } = L;
  const when = ms => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '—');
  const ST = L.ext = { sweep: null, sweeps: [], sweepSel: null, dims: null, sweepForm: { metric: 'sharpe', oos: 30 }, paper: [], paperOpen: null, paperData: null, live: null, pf: { strategy: 'ranking', name: '', tf: '1d', p: {} }, timer: null };

  // ── Results: pass mark / years / walk-forward / Stage B ────────────
  L.passMarkHtml = function (x) {
    const v = x.validation || {}, pm = v.passMark, wf = v.walkForward, sb = v.stageB; let h = '';
    if (pm) {
      h += `<div class="lab-card"><h3>Your pass mark <span class="lab-badge ${pm.pass ? 'ok' : 'bad'}">${pm.pass ? 'PASSED' : 'NOT PASSED'} ${pm.passed}/${pm.total}</span>${pm.kind === 'carry' ? ' <span class="lab-sub">carry rule</span>' : ''}</h3>
        <div class="lab-scroll"><table class="lab-table"><thead><tr><th>Check</th><th class="num">Result</th><th>Needed</th><th></th></tr></thead><tbody>
        ${pm.checks.map(c => `<tr><td>${E(c.name)}${c.note ? `<div class="lab-dim" style="font-size:11px">${E(c.note)}</div>` : ''}</td><td class="num">${E(c.value)}</td><td>${E(c.need)}</td><td>${c.pass ? '<span class="lab-badge ok">pass</span>' : '<span class="lab-badge bad">fail</span>'}</td></tr>`).join('')}</tbody></table></div>
        ${pm.years && pm.years.length ? `<div class="lab-lbl" style="margin:12px 0 6px">Calendar years</div><div class="lab-scroll"><table class="lab-table"><thead><tr><th>Year</th><th class="num">Return %</th><th class="num">Max drawdown %</th><th class="num">Trades</th><th></th></tr></thead><tbody>
        ${pm.years.map(y => `<tr><td>${y.year}${y.partial ? ' <span class="lab-dim">(partial)</span>' : ''}</td><td class="num">${sgn(y.returnPct)}</td><td class="num">${f2(y.maxDdPct)}</td><td class="num">${y.trades}</td><td>${y.days < 90 ? '<span class="lab-dim">under 90 days, not counted</span>' : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}</div>`;
    }
    if (wf && wf.summary) {
      const s = wf.summary;
      h += `<div class="lab-card"><h3>Walk-forward <span class="lab-sub">${wf.trainMonths} months train → ${wf.testMonths} months test, rolling</span></h3>
        <div class="lab-note"><b>${s.positive} of ${s.withTrades}</b> test windows were profitable (${f2(s.positivePct, 0)}%). Median ${f2(s.medianReturnPct)}%, worst ${f2(s.worstReturnPct)}%, best ${f2(s.bestReturnPct)}%, worst drawdown ${f2(s.worstDdPct)}%. ${E(s.verdict || '')}</div>
        <div class="lab-scroll" style="max-height:260px"><table class="lab-table"><thead><tr><th>Test window</th><th class="num">Trades</th><th class="num">Return %</th><th class="num">Drawdown %</th><th class="num">Train return %</th></tr></thead><tbody>
        ${wf.windows.map(w => `<tr><td>${day(w.testFrom)} → ${day(w.testTo)}</td><td class="num">${w.test.trades}</td><td class="num">${sgn(w.test.returnPct)}</td><td class="num">${f2(w.test.maxDdPct)}</td><td class="num">${sgn(w.train.returnPct)}</td></tr>`).join('')}</tbody></table></div></div>`;
    }
    if (sb) {
      h += `<div class="lab-card" style="border-color:${sb.status === 'spent' ? (sb.pass ? 'rgba(0,212,170,.5)' : 'rgba(255,77,106,.5)') : 'var(--border)'}"><h3>Stage B — the final untouched year <span class="lab-badge ${sb.status === 'not_run' ? 'warn' : sb.pass ? 'ok' : 'bad'}">${sb.status === 'not_run' ? 'NOT RUN' : sb.pass ? 'PASSED' : 'FAILED'}</span></h3>
        <div class="lab-note">${E(sb.message || '')}</div>
        ${sb.trades != null ? `<div class="lab-kpis" style="margin-top:8px"><div class="lab-kpi"><div class="lab-lbl">Window</div><div>${day(sb.fromMs)} → ${day(sb.toMs)}</div></div><div class="lab-kpi"><div class="lab-lbl">Trades</div><div>${sb.trades}</div></div><div class="lab-kpi"><div class="lab-lbl">Return</div><div>${sgn(sb.returnPct, 2, '%')}</div></div><div class="lab-kpi"><div class="lab-lbl">Net R / trade</div><div>${sgn(sb.netR)}</div></div><div class="lab-kpi"><div class="lab-lbl">Max drawdown</div><div>${f2(sb.maxDdPct)}%</div></div></div>` : ''}</div>`;
    }
    return h;
  };

  // ── Test setup card (pass mark, Stage B, walk-forward) ─────────────
  L.testExtrasHtml = function (c) {
    const chk = (k, label) => `<label style="display:flex;gap:8px;align-items:center;font-size:13px;cursor:pointer;min-height:32px"><input type="checkbox" data-k="cfg.${k}" data-type="bool" ${c[k] ? 'checked' : ''}> ${label}</label>`;
    const num = (k, label, w = 110, step = 1) => `<div class="lab-field" style="max-width:${w}px"><label for="c_${k}">${label}</label><input id="c_${k}" type="number" step="${step}" data-k="cfg.${k}" data-type="num" value="${E(c[k])}"></div>`;
    return `<div class="lab-card"><h3>Pass mark &amp; honest testing <span class="lab-sub">your frozen rules decide pass or fail</span></h3>
      <div class="lab-row">${num('pmTrades', 'Min trades', 100)}${num('pmNetR', 'Net R / trade above', 110, 0.01)}${num('pmT', 'Min t-stat', 90, 0.1)}${num('pmYears', 'Positive years ≥', 100)}${num('pmOf', 'of years', 80)}${num('pmDd', 'Max DD in a year %', 130)}</div>
      <div class="lab-note">Defaults are your Stage A mark: 300 trades, net R per trade after fees above 0, t-stat 2 or more, 3 of 5 calendar years positive, max drawdown 10% inside any year. Shorter histories scale the years rule and say so.</div>
      <div class="lab-three" style="margin-top:8px">
        <div>${chk('stageB', '<b>Run Stage B</b> (most recent year)')}<div class="lab-note">Only runs if Stage A passes, and <b>only once</b> per strategy version. The year is cut off from every other test, sweep and chart.</div></div>
        <div>${chk('wf', '<b>Walk-forward</b>')}<div class="lab-row">${num('wfTrain', 'Train months', 110)}${num('wfTest', 'Test months', 110)}</div></div>
        <div></div></div></div>`;
  };
  L.testExtrasBody = function (c, body) {
    body.passMark = { minTrades: +c.pmTrades, minNetR: +c.pmNetR, minT: +c.pmT, minPositiveYears: +c.pmYears, ofYears: +c.pmOf, maxDdPerYearPct: +c.pmDd };
    if (c.stageB) { if (!confirm('Stage B spends your final untouched year for each strategy that passes Stage A. It cannot be run again for the same strategy version. Continue?')) return false; body.stageB = true; }
    if (c.wf) body.walkForward = { trainMonths: +c.wfTrain || 12, testMonths: +c.wfTest || 3 };
    return true;
  };

  // ── ranking / carry strategy form (inside Strategies view) ─────────
  const RK = [['lookbackDays', 'Lookback days', 30], ['rebalanceDays', 'Rebalance every (days)', 7], ['topN', 'Long top N', 5], ['bottomN', 'Short bottom N', 5], ['legPct', 'Each leg % of equity', 10], ['stoploss', 'Leg stop-loss % (0 = none)', 0]];
  const CR = [['avgDays', 'Average funding over (days)', 7], ['openAbove', 'Open above (per 8h, 0.0001 = 0.01%)', 0.0001], ['closeBelow', 'Close below', 0], ['maxHoldDays', 'Max hold (days)', 30], ['sizePct', 'Share of capital %', 50]];
  L.portfolioCard = function () {
    const f = ST.pf, defs = f.strategy === 'ranking' ? RK : CR;
    return `<div class="lab-card"><h3>Cross-sectional &amp; carry strategies <span class="lab-sub">ranking (S4) and funding carry (S6) — no Python needed</span></h3>
      <div class="lab-row"><div class="lab-field"><label for="pf_kind">Type</label><select id="pf_kind" data-ext="pfkind"><option value="ranking" ${f.strategy === 'ranking' ? 'selected' : ''}>Momentum ranking (long top, short bottom)</option><option value="carry" ${f.strategy === 'carry' ? 'selected' : ''}>Funding carry (spot long + perp short)</option></select></div>
        <div class="lab-field"><label for="pf_name">Name</label><input id="pf_name" data-ext="pfname" value="${E(f.name)}" placeholder="${f.strategy === 'ranking' ? 'XSec momentum' : 'Funding carry'}"></div></div>
      <div class="lab-row">${defs.map(([k, l, d]) => `<div class="lab-field" style="max-width:150px"><label for="pf_${k}">${l}</label><input id="pf_${k}" type="number" step="any" data-ext="pfp" data-key="${k}" value="${E(f.p[k] != null ? f.p[k] : d)}"></div>`).join('')}</div>
      <div class="lab-note">${f.strategy === 'ranking' ? 'Needs several pairs selected in the test. Ranks by trailing return on closed candles, trades at the next open. Use a 1d timeframe.' : 'Needs both spot and perp candles plus funding downloaded for the pair. Income is funding minus four fee legs plus basis P&amp;L.'}</div>
      <div class="lab-row" style="margin-top:8px"><button class="lab-btn" data-act="addPortfolio">＋ Add to my strategies</button></div></div>`;
  };

  // ── Sweeps view ─────────────────────────────────────────────────────
  const VERD = { stable: ['ok', 'Stable'], fragile: ['warn', 'Fragile'], overfit: ['bad', 'Overfit'], too_few: ['warn', 'Too few cells'] };
  L.renderSweeps = async function (v) {
    try { ST.sweeps = (await api('GET', '/sweeps')).sweeps; } catch (e) {}
    const strats = L.strategies.filter(s => s.status === 'ok'), sel = ST.sweepSel && strats.find(s => s.id === ST.sweepSel) ? ST.sweepSel : (strats[0] && strats[0].id);
    ST.sweepSel = sel;
    if (sel && (!ST.dims || ST.dims.id !== sel)) { try { const d = await api('POST', '/sweeps/describe', { strategyId: sel }); ST.dims = { id: sel, list: d.dims.map(x => ({ ...x, on: false, vals: (x.suggest || [x.value]).join(', ') })) }; } catch (e) { ST.dims = { id: sel, list: [] }; } }
    const sw = ST.sweep, a = sw && sw.analysis;
    v.innerHTML = `<div class="lab-card"><h3>Parameter sweep <span class="lab-sub">vary up to 3 settings and see whether the edge survives or was a lucky setting</span></h3>
      <div class="lab-note">Each cell is scored on the first part of history (in-sample) and on a held-back part (out-of-sample). A result that only works at one exact value, or whose best in-sample cell fails out of sample, is flagged as overfit.</div>
      <div class="lab-row"><div class="lab-field"><label for="sw_s">Strategy</label><select id="sw_s" data-ext="swstrat">${strats.map(s => `<option value="${E(s.id)}" ${s.id === sel ? 'selected' : ''}>${E(s.name)}</option>`).join('')}</select></div>
        <div class="lab-field"><label for="sw_m">Score by</label><select id="sw_m" data-ext="swmetric"><option value="sharpe" ${ST.sweepForm.metric === 'sharpe' ? 'selected' : ''}>Sharpe</option><option value="return" ${ST.sweepForm.metric === 'return' ? 'selected' : ''}>Return %</option></select></div>
        <div class="lab-field" style="max-width:130px"><label for="sw_o">Hold back %</label><input id="sw_o" type="number" min="10" max="50" step="5" data-ext="swoos" value="${E(ST.sweepForm.oos)}"></div></div>
      ${ST.dims && ST.dims.list.length ? `<div class="lab-scroll"><table class="lab-table"><thead><tr><th>Vary</th><th>Setting</th><th>Current</th><th>Values to try (comma separated)</th></tr></thead><tbody>
        ${ST.dims.list.map((d, i) => `<tr><td><input type="checkbox" data-ext="swdim" data-i="${i}" ${d.on ? 'checked' : ''} aria-label="Vary ${E(d.label)}"></td><td>${E(d.label)}</td><td>${d.value == null ? "—" : E(d.value)}</td><td><input class="lab-in" data-ext="swvals" data-i="${i}" value="${E(d.vals)}" style="min-width:200px"></td></tr>`).join('')}</tbody></table></div>` : '<div class="lab-empty">Add a strategy first.</div>'}
      <div class="lab-row" style="margin-top:10px"><button class="lab-btn" data-act="runSweep" ${sel && L.targets.size ? '' : 'disabled'}>▶ Run sweep</button><span class="lab-note">${L.targets.size ? `Uses the ${L.targets.size} pair(s) and the costs chosen in ③ Test setup.` : 'Pick pairs in ① Data / ③ Test setup first.'}</span></div></div>
      ${sw ? `<div class="lab-card"><h3>${E(sw.strategyName)} <span class="lab-sub">${sw.progress ? sw.progress.done + '/' + sw.progress.total : ''} ${E(sw.status)}</span>${a ? ` <span class="lab-badge ${(VERD[a.verdict] || ['', ''])[0]}">${(VERD[a.verdict] || ['', a.verdict])[1]}</span>` : ''}</h3>
        ${sw.error ? `<div class="lab-warnlist"><li>⚠ ${E(sw.error)}</li></div>` : ''}
        ${a ? `<ul class="lab-warnlist">${(a.notes || []).map(n => `<li>${E(n)}</li>`).join('')}</ul>
        <div class="lab-kpis"><div class="lab-kpi"><div class="lab-lbl">Rank correlation in vs out of sample</div><div>${f2(a.spearman)}</div></div><div class="lab-kpi"><div class="lab-lbl">Best cell neighbours (plateau)</div><div>${a.plateau == null ? '—' : f2(a.plateau)}</div></div><div class="lab-kpi"><div class="lab-lbl">Profitable out of sample</div><div>${a.profitableOos}/${a.trials}</div></div><div class="lab-kpi"><div class="lab-lbl">Best cell out of sample</div><div>${sgn(a.oosOfBest && a.oosOfBest.returnPct, 2, '%')}</div></div></div>
        ${sweepTable(sw)}` : '<div class="lab-note">Running…</div>'}
        <div class="lab-row" style="margin-top:8px"><button class="lab-btn danger sm" data-act="delSweep" data-id="${E(sw.id)}">Delete this sweep</button></div></div>` : ''}
      ${ST.sweeps.length ? `<div class="lab-card"><h3>Earlier sweeps</h3>${ST.sweeps.map(s => `<div class="lab-row" style="align-items:center"><button class="lab-btn ghost sm" data-act="openSweep" data-id="${E(s.id)}">${E(s.strategy)} · ${when(s.createdAt)}</button><span class="lab-dim">${s.trials} cells · ${E(s.verdict || s.status)}</span></div>`).join('')}</div>` : ''}`;
  };
  function sweepTable(sw) {
    const key = sw.metric === 'return' ? 'returnPct' : 'sharpe', rows = sw.results.map((r, i) => ({ ...r, i })).sort((x, y) => y.is[key] - x.is[key]).slice(0, 40), best = sw.analysis.best;
    const lab = k => (sw.dims.find(d => d.key === k) || { label: k }).label.replace(/^Parameter /, '');
    return `<div class="lab-scroll" style="max-height:380px"><table class="lab-table"><thead><tr>${sw.dims.map(d => `<th>${E(lab(d.key))}</th>`).join('')}<th class="num">In-sample ${key === 'returnPct' ? 'return %' : 'Sharpe'}</th><th class="num">Out-of-sample</th><th class="num">OOS return %</th><th class="num">Trades</th></tr></thead><tbody>
      ${rows.map(r => `<tr ${r.i === best ? 'style="font-weight:700"' : ''}>${sw.dims.map(d => `<td>${E(r.params[d.key])}</td>`).join('')}<td class="num">${f2(r.is[key])}</td><td class="num">${f2(r.oos[key])}</td><td class="num">${sgn(r.oos.returnPct)}</td><td class="num">${r.full.trades}</td></tr>`).join('')}</tbody></table></div><div class="lab-note">Top 40 cells by in-sample score; the bold row is the best in-sample cell, the one an optimiser would pick.</div>`;
  }
  async function pollSweep(id) {
    clearTimeout(ST.timer);
    try { ST.sweep = await api('GET', '/sweeps/' + id); } catch (e) { return; }
    if (L.view === 'sweeps') L.render();
    if (ST.sweep.status === 'running') ST.timer = setTimeout(() => pollSweep(id), 1500);
  }

  // ── Paper & Live view ───────────────────────────────────────────────
  L.renderPaper = async function (v) {
    try { ST.paper = (await api('GET', '/paper')).accounts; ST.live = await api('GET', '/live'); if (ST.paperOpen) ST.paperData = await api('GET', '/paper/' + ST.paperOpen); } catch (e) { toast(e.message, true); }
    const lv = ST.live || {}, strats = L.strategies.filter(s => s.status === 'ok' && s.kind !== 'portfolio');
    v.innerHTML = `<div class="lab-card"><h3>Paper trading <span class="lab-sub">live candles, no real money — compare with the backtest</span></h3>
      <div class="lab-note">Starts at the current candle and follows the strategy forward, using exactly the same engine as the backtest. Python and visual strategies only. The server checks for each new closed candle every 30 seconds while NEXUS is running.</div>
      <div class="lab-row"><div class="lab-field"><label for="pp_s">Strategy</label><select id="pp_s">${strats.map(s => `<option value="${E(s.id)}">${E(s.name)} (${E(s.timeframe)})</option>`).join('')}</select></div>
        <div class="lab-field" style="max-width:150px"><label for="pp_c">Paper capital</label><input id="pp_c" type="number" value="10000"></div>
        <div class="lab-field" style="max-width:130px"><label for="pp_l">Leverage</label><input id="pp_l" type="number" min="1" max="20" value="${E(L.cfg.leverage || 1)}"></div></div>
      <div class="lab-note">${L.targets.size ? `Pairs: ${[...L.targets].map(k => E(k.split('|').slice(2).join(' '))).join(', ')} (from your selection in ③ Test setup).` : 'Select pairs in ③ Test setup first.'}</div>
      <div class="lab-row" style="margin-top:8px"><button class="lab-btn" data-act="paperStart" ${strats.length && L.targets.size ? '' : 'disabled'}>▶ Start paper account</button></div></div>
      ${ST.paper.length ? ST.paper.map(a => `<div class="lab-card"><div class="lab-row" style="align-items:center;justify-content:space-between"><div><b>${E(a.name)}</b> <span class="lab-badge ${a.status === 'running' ? 'ok' : 'warn'}">${E(a.status)}</span> <span class="lab-dim">${E(a.tf)} · ${a.pairs.map(E).join(', ')}</span></div>
        <div><button class="lab-btn ghost sm" data-act="paperOpen" data-id="${a.id}">${ST.paperOpen === a.id ? 'Hide' : 'Details'}</button> <button class="lab-btn ghost sm" data-act="paperTick" data-id="${a.id}">Refresh now</button> <button class="lab-btn ghost sm" data-act="paperToggle" data-id="${a.id}" data-s="${a.status === 'running' ? 'paused' : 'running'}">${a.status === 'running' ? 'Pause' : 'Resume'}</button> <button class="lab-btn danger sm" data-act="paperDel" data-id="${a.id}">Delete</button></div></div>
        <div class="lab-kpis" style="margin-top:8px"><div class="lab-kpi"><div class="lab-lbl">Equity</div><div>${a.equity != null ? f2(a.equity) : '—'}</div></div><div class="lab-kpi"><div class="lab-lbl">Return</div><div>${sgn(a.returnPct, 2, '%')}</div></div><div class="lab-kpi"><div class="lab-lbl">Open / pending</div><div>${a.openCount} / ${a.pendingCount}</div></div><div class="lab-kpi"><div class="lab-lbl">Closed trades</div><div>${a.trades == null ? '—' : a.trades}</div></div></div>
        ${a.lastError ? `<div class="lab-warnlist"><li>⚠ ${E(a.lastError)} (retrying every 5 minutes)</li></div>` : ''}
        ${ST.paperOpen === a.id && ST.paperData ? paperDetail(ST.paperData) : ''}</div>`).join('') : ''}
      ${liveCard(lv)}`;
    if (ST.paperOpen && ST.paperData && ST.paperData.snapshot) drawPaper(ST.paperData.snapshot);
  };
  function paperDetail(a) {
    const s = a.snapshot; if (!s) return '<div class="lab-note">Waiting for the first candle…</div>';
    return `<div style="margin-top:10px"><div class="lab-chartbox" style="height:180px"><canvas id="ppEq" role="img" aria-label="Paper equity"></canvas></div>
      ${s.gap ? `<div class="lab-note">Signal-to-fill gap over ${s.gap.n} trades: on average the fill price was ${f2(s.gap.avgAdversePct, 3)}% worse than the signal candle's close (worst ${f2(s.gap.worstPct, 3)}%). Backtests fill at the next open too; if this grows large live, the edge is thin.</div>` : ''}
      ${s.open.length ? `<div class="lab-lbl" style="margin:10px 0 4px">Open positions</div><div class="lab-scroll"><table class="lab-table"><thead><tr><th>Pair</th><th>Side</th><th class="num">Entry</th><th class="num">Stop</th><th class="num">Target</th><th class="num">P&amp;L % of margin</th></tr></thead><tbody>${s.open.map(o => `<tr><td>${E(o.pair)}</td><td>${E(o.side)}</td><td class="num">${f2(o.entry, o.entry < 1 ? 5 : 2)}</td><td class="num">${o.stop ? f2(o.stop, o.stop < 1 ? 5 : 2) : '—'}</td><td class="num">${o.takeProfit ? f2(o.takeProfit, 2) : '—'}</td><td class="num">${sgn(o.unrealizedPct)}</td></tr>`).join('')}</tbody></table></div>` : ''}
      ${s.pending.length ? `<div class="lab-lbl" style="margin:10px 0 4px">Orders for the next candle open</div><div class="lab-scroll"><table class="lab-table"><thead><tr><th>Pair</th><th>Action</th><th>Side</th><th class="num">Live open</th><th class="num">Stop</th><th class="num">Target</th></tr></thead><tbody>${s.pending.map(p => `<tr><td>${E(p.pair)}</td><td>${E(p.action)}</td><td>${E(p.side || '')}</td><td class="num">${p.formingOpen ? f2(p.formingOpen, 2) : '—'}</td><td class="num">${p.stop ? f2(p.stop, 2) : '—'}</td><td class="num">${p.takeProfit ? f2(p.takeProfit, 2) : '—'}</td></tr>`).join('')}</tbody></table></div>` : ''}
      ${s.trades.length ? `<div class="lab-lbl" style="margin:10px 0 4px">Latest closed trades</div><div class="lab-scroll" style="max-height:220px"><table class="lab-table"><thead><tr><th>Pair</th><th>Side</th><th>Closed</th><th class="num">P&amp;L</th><th class="num">%</th><th>Reason</th></tr></thead><tbody>${s.trades.slice().reverse().slice(0, 30).map(t => `<tr><td>${E(t[2])}</td><td>${E(t[3])}</td><td>${when(t[1])}</td><td class="num">${sgn(t[6])}</td><td class="num">${sgn(t[7])}</td><td>${E(t[8])}</td></tr>`).join('')}</tbody></table></div>` : ''}
      ${(s.warnings || []).length ? `<ul class="lab-warnlist">${s.warnings.map(w => `<li>⚠ ${E(w)}</li>`).join('')}</ul>` : ''}
      <div class="lab-row" style="margin-top:10px"><button class="lab-btn ghost sm" data-act="liveArmForm" data-id="${a.id}">Real orders…</button></div></div>`;
  }
  function drawPaper(s) {
    const c = document.getElementById('ppEq'); if (!c || typeof Chart === 'undefined' || !s.curve.length) return;
    L.charts.push(new Chart(c, { type: 'line', data: { datasets: [{ data: s.curve.map(p => ({ x: p[0], y: p[1] })), borderColor: '#00d4aa', borderWidth: 1.6, pointRadius: 0 }] }, options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { display: false } }, scales: { x: { type: 'linear', ticks: { color: '#8a94a6', callback: v => new Date(v).toISOString().slice(5, 10) } }, y: { ticks: { color: '#8a94a6' } } } } }));
  }
  function liveCard(lv) {
    const arm = ST.armFor, accs = Object.entries(lv.accounts || {});
    return `<div class="lab-card" style="border-color:rgba(245,166,35,.5)"><h3>Real orders <span class="lab-badge ${lv.halted ? 'bad' : lv.available ? 'warn' : ''}">${lv.halted ? 'HALTED' : lv.available ? (lv.net === 'mainnet' ? 'MAINNET ENABLED' : 'TESTNET ENABLED') : 'OFF'}</span></h3>
      <div class="lab-note">Binance USDⓈ-M perpetuals only. <b>Off by default.</b> Dry-run (log only) works without keys. Real orders need the server started with <code>NEXUS_LIVE=1</code> plus <code>NEXUS_BINANCE_KEY</code> and <code>NEXUS_BINANCE_SECRET</code> in its environment; keys are never stored or shown here. It uses the Binance <b>testnet</b> unless you also set <code>NEXUS_LIVE_NET=mainnet</code>. Every entry gets an exchange-side stop-loss; a daily loss limit, the kill switch or a file named <code>KILL</code> in the live folder cancels orders and closes positions. No guarantee of profit.</div>
      ${lv.halted ? `<div class="lab-warnlist"><li>⚠ Halted: ${E(lv.halted)}</li></div><button class="lab-btn sm" data-act="liveReset">Clear halt</button>` : ''}
      <div class="lab-row" style="margin-top:8px"><button class="lab-btn danger" data-act="liveKill">⛔ KILL SWITCH — cancel orders, close everything, halt</button></div>
      ${arm ? `<div class="lab-card" style="margin-top:10px"><h3>Arm “${E((ST.paper.find(p => p.id === arm) || {}).name || arm)}”</h3>
        <div class="lab-row"><div class="lab-field"><label for="lv_mode">Mode</label><select id="lv_mode"><option value="dry">Dry-run (log only)</option><option value="real" ${lv.available ? '' : 'disabled'}>Real orders (${E(lv.net || 'testnet')})</option></select></div>
          <div class="lab-field" style="max-width:150px"><label for="lv_pos">Max per position (USD)</label><input id="lv_pos" type="number" value="${(lv.defaults || {}).maxPositionUsd || 100}"></div>
          <div class="lab-field" style="max-width:150px"><label for="lv_open">Max open positions</label><input id="lv_open" type="number" value="${(lv.defaults || {}).maxOpenPositions || 3}"></div>
          <div class="lab-field" style="max-width:160px"><label for="lv_loss">Max daily loss %</label><input id="lv_loss" type="number" step="0.5" value="${(lv.defaults || {}).maxDailyLossPct || 3}"></div>
          <div class="lab-field" style="max-width:120px"><label for="lv_lev">Leverage</label><input id="lv_lev" type="number" min="1" max="20" value="1"></div></div>
        <div class="lab-field"><label for="lv_conf">Type <code>${E(lv.confirmPhrase || '')}</code> to confirm</label><input id="lv_conf" autocomplete="off"></div>
        <div class="lab-row" style="margin-top:8px"><button class="lab-btn" data-act="liveArm" data-id="${E(arm)}">Arm</button><button class="lab-btn ghost" data-act="liveArmCancel">Cancel</button></div></div>` : ''}
      ${accs.length ? `<div class="lab-lbl" style="margin:12px 0 4px">Armed accounts</div>${accs.map(([id, a]) => `<div class="lab-row" style="align-items:center"><span>${E((ST.paper.find(p => p.id === id) || {}).name || id)} — <b>${a.armed ? (a.dryRun ? 'DRY-RUN' : 'LIVE') : 'disarmed'}</b> <span class="lab-dim">max $${a.limits.maxPositionUsd}/position, ${a.limits.maxOpenPositions} open, ${a.limits.maxDailyLossPct}% daily loss</span></span>${a.armed ? `<button class="lab-btn ghost sm" data-act="liveDisarm" data-id="${E(id)}">Disarm</button>` : ''}</div>`).join('')}` : ''}
      ${(lv.positions || []).length ? `<div class="lab-lbl" style="margin:12px 0 4px">Positions opened by NEXUS</div><div class="lab-scroll"><table class="lab-table"><thead><tr><th>Symbol</th><th>Side</th><th class="num">Qty / USD</th><th class="num">Stop</th><th class="num">Target</th><th>Status</th></tr></thead><tbody>${lv.positions.map(p => `<tr><td>${E(p.symbol)}</td><td>${E(p.side)}</td><td class="num">${E(p.qty || '$' + p.notional)}</td><td class="num">${p.stop ? f2(p.stop, 2) : '—'}</td><td class="num">${p.takeProfit ? f2(p.takeProfit, 2) : '—'}</td><td>${E(p.status)}</td></tr>`).join('')}</tbody></table></div>` : ''}
      ${(lv.events || []).length ? `<div class="lab-lbl" style="margin:12px 0 4px">Activity</div><div class="lab-scroll" style="max-height:200px;font-family:var(--mono);font-size:11px">${lv.events.slice(0, 40).map(e => `<div class="${e.level === 'error' ? 'lab-neg' : e.level === 'warn' ? '' : 'lab-dim'}">${when(e.t)} ${E(e.msg)}</div>`).join('')}</div>` : ''}</div>`;
  }

  // ── events ──────────────────────────────────────────────────────────
  const val = id => { const e = document.getElementById(id); return e ? e.value : ''; };
  document.addEventListener('change', ev => {
    const t = ev.target; if (!t.dataset || !t.dataset.ext || !t.closest('#labRoot')) return; const k = t.dataset.ext;
    if (k === 'pfkind') { ST.pf.strategy = t.value; ST.pf.p = {}; return L.render(); }
    if (k === 'pfname') ST.pf.name = t.value; if (k === 'pfp') ST.pf.p[t.dataset.key] = +t.value;
    if (k === 'swstrat') { ST.sweepSel = t.value; ST.dims = null; L.render(); }
    if (k === 'swmetric') ST.sweepForm.metric = t.value; if (k === 'swoos') ST.sweepForm.oos = +t.value;
    if (k === 'swdim') { ST.dims.list[+t.dataset.i].on = t.checked; }
    if (k === 'swvals') { ST.dims.list[+t.dataset.i].vals = t.value; }
  });
  document.addEventListener('click', async ev => {
    const t = ev.target.closest('[data-act]'); if (!t || !t.closest('#labRoot')) return; const a = t.dataset.act, id = t.dataset.id;
    try {
      if (a === 'addPortfolio') { const f = ST.pf, defs = f.strategy === 'ranking' ? RK : CR, p = {}; defs.forEach(([k, , d]) => { p[k] = f.p[k] != null ? f.p[k] : d; }); if (f.strategy === 'ranking') p.stoploss = +p.stoploss; const r = await api('POST', '/strategies/portfolio', { spec: { strategy: f.strategy, name: f.name || (f.strategy === 'ranking' ? 'XSec momentum' : 'Funding carry'), timeframe: f.strategy === 'ranking' ? '1d' : '1h', params: p } }); L.sel.add(r.strategy.id); await L.refresh(['strategies']); toast('Strategy added and selected.'); return L.render(); }
      if (a === 'runSweep') {
        const dims = ST.dims.list.filter(d => d.on).map(d => ({ key: d.key, label: d.label, values: d.vals.split(/[\s,;]+/).map(Number).filter(isFinite) }));
        if (!dims.length) return toast('Tick at least one setting to vary.', true);
        const c = L.cfg, groups = L.groupedTargets ? L.groupedTargets() : [...L.targets].map(k => { const [exchange, market, symbol] = k.split('|'); return { exchange, market, symbol }; });
        const r = await api('POST', '/sweeps/start', { strategyId: ST.sweepSel, dims, metric: ST.sweepForm.metric, oos: ST.sweepForm.oos / 100, targets: groups, tf: c.tf === 'auto' ? null : c.tf,
          run: { capital: +c.capital, stake: { type: c.stakeType, value: +c.stakeValue }, maxOpenTrades: +c.maxOpen, feePct: +c.fee, slippagePct: +c.slip, leverage: +c.leverage || 1, funding: !!c.funding } });
        ST.sweep = { id: r.sweepId, status: 'running', strategyName: '', progress: { done: 0, total: 0 }, results: [], dims: [] }; return pollSweep(r.sweepId);
      }
      if (a === 'openSweep') return pollSweep(id);
      if (a === 'delSweep') { await api('POST', '/sweeps/delete', { id }); ST.sweep = null; return L.render(); }
      if (a === 'paperStart') {
        const targets = [...L.targets].map(k => { const [exchange, market, symbol] = k.split('|'); return { exchange, market, symbol }; });
        const r = await api('POST', '/paper/start', { strategyId: val('pp_s'), targets, run: { capital: +val('pp_c') || 10000, leverage: +val('pp_l') || 1, stake: { type: L.cfg.stakeType, value: +L.cfg.stakeValue }, maxOpenTrades: +L.cfg.maxOpen, feePct: +L.cfg.fee, slippagePct: +L.cfg.slip, funding: !!L.cfg.funding } });
        ST.paperOpen = r.id; toast('Paper account started.'); return L.render();
      }
      if (a === 'paperOpen') { ST.paperOpen = ST.paperOpen === id ? null : id; ST.paperData = null; return L.render(); }
      if (a === 'paperTick') { toast('Refreshing…'); const r = await api('POST', '/paper/tick', { id }); if (r.lastError) toast(r.lastError, true); return L.render(); }
      if (a === 'paperToggle') { await api('POST', '/paper/status', { id, status: t.dataset.s }); return L.render(); }
      if (a === 'paperDel') { if (!confirm('Delete this paper account and its history?')) return; await api('POST', '/paper/delete', { id }); if (ST.paperOpen === id) ST.paperOpen = null; return L.render(); }
      if (a === 'liveArmForm') { ST.armFor = id; return L.render(); }
      if (a === 'liveArmCancel') { ST.armFor = null; return L.render(); }
      if (a === 'liveArm') {
        const real = val('lv_mode') === 'real';
        if (real && !confirm('This will place REAL orders on Binance (' + ((ST.live || {}).net || 'testnet') + ') using your API keys. Losses are possible. Continue?')) return;
        await api('POST', '/live/arm', { paperId: id, confirm: val('lv_conf'), dryRun: !real, maxPositionUsd: +val('lv_pos'), maxOpenPositions: +val('lv_open'), maxDailyLossPct: +val('lv_loss'), leverage: +val('lv_lev') || 1 });
        ST.armFor = null; toast(real ? 'Armed for real orders.' : 'Armed in dry-run.'); return L.render();
      }
      if (a === 'liveDisarm') { await api('POST', '/live/disarm', { paperId: id }); return L.render(); }
      if (a === 'liveKill') { if (!confirm('Cancel all orders, close all positions and halt?')) return; await api('POST', '/live/kill', {}); toast('Halted.'); return L.render(); }
      if (a === 'liveReset') { await api('POST', '/live/reset', {}); return L.render(); }
    } catch (e) { toast(e.message, true); }
  });
  // auto-refresh the paper view every 30s while it is open
  setInterval(() => { if (L.view === 'paper' && !document.hidden && !ST.armFor && !L.ext.busy) L.render(); }, 30000);

  // ── Trade Signals tab: "From your Strategy Lab" ─────────────────────
  window.renderLabSignals = async function () {
    const host = document.getElementById('labSignalsBlock'); if (!host) return;
    let j; try { const r = await fetch('/api/lab/live-signals', { headers: { 'X-Nexus-Lab': '1' } }); if (!r.ok) throw 0; j = await r.json(); } catch (_) { host.innerHTML = ''; return; }
    const g = { robust: 'ok', promising: 'info', weak: 'warn', fails: 'bad', invalid: 'bad' };
    host.innerHTML = `<div style="font-family:var(--mono);font-size:11px;color:var(--muted);letter-spacing:.08em;text-transform:uppercase;margin:18px 0 10px;">🧪 From your Strategy Lab (${j.signals.length})</div>` + (j.signals.length ? `<div class="ts-grid">${j.signals.map(s => `<div class="ts-card"><div class="ts-card-hdr"><span class="perp-sym">${E(s.pair)}</span><span style="color:${s.side === 'long' ? 'var(--green)' : 'var(--red)'};font-family:var(--mono);font-weight:700">${s.side === 'long' ? '▲ LONG' : '▼ SHORT'}</span><span style="margin-left:auto;font-family:var(--mono);font-size:10px;color:var(--muted)">${E(s.strategy)} · ${E(s.tf)}</span></div>
      <div style="font-family:var(--mono);font-size:11px;margin-top:6px">Enter at next open ≈ ${f2(s.entry, s.entry < 1 ? 5 : 2)}${s.entryIsLive ? ' (live)' : ''} · stop ${s.stop ? f2(s.stop, s.stop < 1 ? 5 : 2) : '—'} · target ${s.takeProfit ? f2(s.takeProfit, s.takeProfit < 1 ? 5 : 2) : '—'}</div>
      <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:4px">${s.verdict ? `Backtest: ${E(s.verdict.grade)}${s.verdict.passMark === true ? ', passed your mark' : s.verdict.passMark === false ? ', did not pass your mark' : ''}, ${f2(s.verdict.returnPct, 1)}%` : 'No backtest on file for this strategy'} · expires ${when(s.expiresAt)}</div></div>`).join('')}</div>` : `<div style="font-family:var(--mono);font-size:12px;color:var(--muted);padding:12px;text-align:center">No open setups. Start a paper account in the Strategy Lab (⑥ Paper &amp; Live) and its fresh signals appear here.</div>`);
  };
  L.signalsTimer = setInterval(() => { if (document.getElementById('labSignalsBlock') && !document.hidden) window.renderLabSignals(); }, 30000);
})();
