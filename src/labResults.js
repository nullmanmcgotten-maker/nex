/* labResults.js — leaderboard, overlay chart and per-strategy detail (equity, drawdown, monthly table, validation). */
(function () {
  const L = window.LAB, E = s => L.E(s), f2 = L.f2, sgn = L.sgn, day = L.day;
  const PALETTE = ['#00d4aa', '#0096ff', '#f5a623', '#9945ff', '#ff4d6a', '#7ee787', '#e3b341', '#79c0ff', '#d2a8ff', '#ffa657'];
  const GRADE = { robust: ['ok', 'Robust'], promising: ['info', 'Promising'], weak: ['warn', 'Weak'], fails: ['bad', 'Fails checks'], invalid: ['bad', 'INVALID'] };
  const view = { sort: { key: 'net', dir: -1 }, detail: null, page: 0 };
  let timer = null;
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  L.pollRun = function (id) {
    clearInterval(timer);
    timer = setInterval(async () => {
      try {
        const r = await L.api('GET', '/runs/' + id); L.run = r;
        if (r.status === 'running') { const bar = document.getElementById('labRunBar'); if (bar) updateProgress(); else if (L.view === 'results') L.render(); }
        else { clearInterval(timer); await L.refresh(['runs']); if (L.view === 'results') L.render(); L.toast('Test finished.'); }
      } catch (e) { clearInterval(timer); L.toast(e.message, true); }
    }, 900);
  };
  function updateProgress() {
    const r = L.run, bar = document.getElementById('labRunBar'), txt = document.getElementById('labRunTxt'); if (!bar || !r) return;
    bar.style.width = (r.progress.total ? r.progress.done / r.progress.total * 100 : 0) + '%';
    if (txt) txt.textContent = `${r.progress.done} of ${r.progress.total} strategies finished${r.progress.current ? ' — testing ' + r.progress.current : ''}`;
  }
  async function openRun(id) { try { L.run = await L.api('GET', '/runs/' + id); view.detail = null; L.save(); if (L.run.status === 'running') L.pollRun(id); L.render(); } catch (e) { L.toast(e.message, true); } }

  const metric = (r, key) => { const s = r.metrics && r.metrics.summary; if (!s) return -Infinity; const o = r.validation && r.validation.oos;
    return ({ net: s.totalReturnPct, trades: s.trades, win: s.winRate, pf: s.profitFactor == null ? 999 : s.profitFactor, dd: -s.maxDrawdownPct, sharpe: s.sharpe, tpm: s.tradesPerMonth, oos: o ? o.test.totalReturnPct : -Infinity, name: 0 })[key]; };
  const gradeBadge = g => { const m = GRADE[g]; return m ? `<span class="lab-badge ${m[0]}">${m[1]}</span>` : '<span class="lab-badge">—</span>'; };

  L.renderResults = function (el) {
    const r = L.run;
    const picker = `<div class="lab-row"><div class="lab-field" style="min-width:260px"><label for="labRunSel">Test run</label><select id="labRunSel" data-rs="run">${r && !L.runs.some(x => x.id === r.id) ? `<option selected value="${E(r.id)}">current run</option>` : ''}${L.runs.length ? L.runs.map(x => `<option value="${E(x.id)}" ${r && r.id === x.id ? 'selected' : ''}>${new Date(x.createdAt).toLocaleString()} — ${x.leaderboard.length} strateg${x.leaderboard.length === 1 ? 'y' : 'ies'}</option>`).join('') : '<option>no runs yet</option>'}</select></div>
      <button class="lab-btn ghost sm" data-act="view" data-v="test">＋ New test</button>${r && r.status !== 'running' ? `<button class="lab-btn danger sm" data-rs="delRun">Delete this run</button>` : ''}${r && r.status === 'done' || r && r.results && r.results.length && r.status !== 'running' ? `<button class="lab-btn sm" data-rs="repAll" title="One self-contained file with every chart and table">⬇ Full report (HTML)</button><button class="lab-btn ghost sm" data-rs="tradesAll">⬇ All trades CSV</button><button class="lab-btn ghost sm" data-rs="jsonAll">⬇ Raw data JSON</button>` : ''}</div>`;
    if (!r && L.runs.length && !view.autoTried) { view.autoTried = true; openRun(L.runs[0].id); }
    if (!r) { el.innerHTML = picker + `<div class="lab-empty">${L.runs.length ? 'Opening your latest test run…' : 'No results yet. Pick strategies and data, then run a test in step ③.'}</div>`; return; }
    if (r.status === 'running') {
      el.innerHTML = picker + `<div class="lab-card"><h3>Testing…</h3><div class="lab-bar" style="height:10px"><i id="labRunBar" style="width:${r.progress.total ? r.progress.done / r.progress.total * 100 : 0}%"></i></div><div class="lab-note" id="labRunTxt" style="margin-top:8px"></div><div class="lab-note" style="margin-top:6px">Python strategies take longer: each is run once per pair, then again on truncated data for the lookahead check.</div></div>`; updateProgress(); return;
    }
    if (r.status === 'failed') { el.innerHTML = picker + `<div class="lab-card"><div class="lab-neg">The run failed: ${E(r.error || 'unknown error')}</div></div>`; return; }
    const results = r.results || [], ok = results.filter(x => !x.error), bad = results.filter(x => x.error);
    const rows = ok.slice().sort((a, b) => (view.sort.key === 'name' ? a.name.localeCompare(b.name) * view.sort.dir : (metric(a, view.sort.key) - metric(b, view.sort.key)) * view.sort.dir));
    const col = (key, label, cls = '') => `<th class="sortable ${cls}" data-rs="sort" data-key="${key}" aria-sort="${view.sort.key === key ? (view.sort.dir > 0 ? 'ascending' : 'descending') : 'none'}">${label}${view.sort.key === key ? (view.sort.dir > 0 ? ' ▲' : ' ▼') : ''}</th>`;
    const rq = r.request || {};
    el.innerHTML = picker + `
      <div class="lab-card"><h3>Leaderboard <span class="lab-sub">${ok.length} tested · ${rq.targets ? rq.targets.map(t => t.symbol).join(', ') : ''} · click a row for the full report</span></h3>
        ${ok.length ? `<div class="lab-scroll"><table class="lab-table"><thead><tr><th></th>${col('name', 'Strategy')}<th>Verdict</th>${col('net', 'Return %', 'num')}${col('trades', 'Trades', 'num')}${col('win', 'Win %', 'num')}${col('pf', 'Profit factor', 'num')}${col('dd', 'Max drawdown', 'num')}${col('sharpe', 'Sharpe', 'num')}${col('tpm', 'Trades / month', 'num')}${col('oos', 'Unseen-data return', 'num')}</tr></thead><tbody>
        ${rows.map(x => { const s = x.metrics.summary, o = x.validation.oos, i = ok.indexOf(x); return `<tr class="click ${view.detail === x.strategyId ? 'sel' : ''}" data-rs="open" data-id="${E(x.strategyId)}" tabindex="0"><td><span style="display:inline-block;width:10px;height:10px;border-radius:3px;background:${PALETTE[i % PALETTE.length]}"></span></td><td><b>${E(x.name)}</b><div class="lab-dim" style="font-size:11px">${E(x.kind)} · ${E(x.timeframe)} · ${x.pairs.length} pair${x.pairs.length > 1 ? 's' : ''}</div></td><td>${gradeBadge(x.validation.grade)}</td><td class="num">${sgn(s.totalReturnPct)}</td><td class="num">${s.trades}</td><td class="num">${f2(s.winRate, 1)}</td><td class="num">${s.profitFactor == null ? '∞' : f2(s.profitFactor)}</td><td class="num lab-neg">−${f2(s.maxDrawdownPct)}%</td><td class="num">${f2(s.sharpe)}</td><td class="num">${f2(s.tradesPerMonth, 1)}</td><td class="num">${o ? sgn(o.test.totalReturnPct) : '—'}</td></tr>`; }).join('')}</tbody></table></div>
        <div class="lab-note" style="margin-top:10px">Return is on your starting capital after fees, slippage${rq.run && rq.run.leverage > 1 ? ' and ' + rq.run.leverage + '× leverage' : ''}. <b>Unseen-data return</b> is the last slice of history the strategy was not tuned on — treat it as the honest number.</div>` : '<div class="lab-empty">Every strategy in this run failed — see the problems below.</div>'}
        ${bad.length ? `<div style="margin-top:14px">${bad.map(b => `<div style="padding:6px 0;font-size:12.5px"><span class="lab-badge bad">failed</span> <b>${E(b.name)}</b> <span class="lab-neg" style="white-space:normal">${E(b.error)}</span></div>`).join('')}</div>` : ''}</div>
      ${ok.length ? `<div class="lab-card"><h3>Equity curves compared <span class="lab-sub">% return over time</span></h3><div class="lab-chartbox"><canvas id="labCmp" role="img" aria-label="Equity curves of all strategies"></canvas></div><div class="lab-legend">${ok.map((x, i) => `<span><i style="background:${PALETTE[i % PALETTE.length]}"></i>${E(x.name)}</span>`).join('')}</div></div>` : ''}
      <div id="labDetail">${view.detail ? detail(results.find(x => x.strategyId === view.detail)) : ''}</div>`;
    if (ok.length) drawCompare(ok);
    if (view.detail) drawDetail(results.find(x => x.strategyId === view.detail));
  };

  function cfgPlugins() { return { legend: { display: false }, tooltip: { mode: 'index', intersect: false, callbacks: {} } }; }
  const axisDay = v => new Date(v).toISOString().slice(0, 10);
  function chartBase(extraY) { const g = 'rgba(255,255,255,.06)', tc = '#8899bb'; return { responsive: true, maintainAspectRatio: false, animation: false, parsing: false, interaction: { mode: 'nearest', axis: 'x', intersect: false }, plugins: cfgPlugins(), scales: { x: { type: 'linear', ticks: { color: tc, maxTicksLimit: 8, callback: axisDay }, grid: { color: g } }, y: { ticks: { color: tc, callback: v => v + '%' }, grid: { color: g }, ...extraY } } }; }
  function drawCompare(ok) {
    const c = document.getElementById('labCmp'); if (!c || typeof Chart === 'undefined') { if (c) c.parentElement.innerHTML = '<div class="lab-empty">Charts need Chart.js (src/vendor/chart.umd.js) — reload the page.</div>'; return; }
    const ds = ok.map((x, i) => { const cap = x.metrics.summary.startBalance; return { label: x.name, data: x.metrics.curves.equity.map(p => ({ x: p[0], y: +((p[1] / cap - 1) * 100).toFixed(2) })), borderColor: PALETTE[i % PALETTE.length], borderWidth: 1.6, pointRadius: 0, tension: 0 }; });
    const o = chartBase(); o.plugins.tooltip.callbacks = { title: it => axisDay(it[0].parsed.x), label: it => `${it.dataset.label}: ${it.parsed.y}%` };
    L.charts.push(new Chart(c, { type: 'line', data: { datasets: ds }, options: o }));
  }

  // ── detail ──
  const kpi = (k, v, s) => `<div class="lab-kpi"><div class="k">${k}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`;
  function heat(monthly) {
    if (!monthly.length) return '';
    const years = [...new Set(monthly.map(m => m.month.slice(0, 4)))], map = {}; monthly.forEach(m => { map[m.month] = m; });
    const max = Math.max(1, ...monthly.map(m => Math.abs(m.returnPct)));
    let h = '<div class="lab-scroll"><div class="lab-heat" role="table" aria-label="Monthly returns">' + '<div class="h"></div>' + MON.map(m => `<div class="h">${m}</div>`).join('') + '<div class="h">Year</div>';
    years.forEach(y => {
      h += `<div class="y">${y}</div>`; let tot = 1, any = false;
      for (let m = 1; m <= 12; m++) { const d = map[`${y}-${String(m).padStart(2, '0')}`]; if (!d) { h += '<div class="c" style="background:transparent"></div>'; continue; } any = true; tot *= 1 + d.returnPct / 100; const i = Math.min(1, Math.abs(d.returnPct) / max), bg = d.returnPct === 0 ? 'rgba(255,255,255,.06)' : d.returnPct > 0 ? `rgba(0,212,170,${.22 + .6 * i})` : `rgba(255,77,106,${.22 + .6 * i})`; h += `<div class="c" style="background:${bg}" title="${d.month}: ${d.returnPct}% · ${d.trades} trades closed">${d.returnPct > 0 ? '+' : ''}${f2(d.returnPct, 1)}</div>`; }
      const yr = (tot - 1) * 100; h += `<div class="c" style="background:${yr >= 0 ? 'rgba(0,212,170,.45)' : 'rgba(255,77,106,.45)'};font-weight:700">${yr > 0 ? '+' : ''}${f2(yr, 1)}</div>`;
    });
    return h + '</div></div><div class="lab-note" style="margin-top:8px">Monthly return = change in account equity over the month (open trades included). Hover a cell for trade counts.</div>';
  }
  function breakdown(title, rows, label) {
    if (!rows.length) return '';
    return `<div class="lab-card"><h3>${title}</h3><div class="lab-scroll"><table class="lab-table"><thead><tr><th>${label}</th><th class="num">Trades</th><th class="num">Wins</th><th class="num">Losses</th><th class="num">Win %</th><th class="num">Profit factor</th><th class="num">P&amp;L</th></tr></thead><tbody>${rows.map(x => `<tr><td><b>${E(x.key)}</b></td><td class="num">${x.trades}</td><td class="num">${x.wins}</td><td class="num">${x.losses}</td><td class="num">${f2(x.winRate, 1)}</td><td class="num">${x.profitFactor == null ? '∞' : f2(x.profitFactor)}</td><td class="num">${sgn(x.pnl)}</td></tr>`).join('')}</tbody></table></div></div>`;
  }
  function detail(x) {
    if (!x) return ''; const s = x.metrics.summary, v = x.validation, vm = GRADE[v.grade] || ['', v.grade], m = x.metrics, monthly = m.monthly;
    const totT = monthly.reduce((a, r) => a + r.trades, 0), totW = monthly.reduce((a, r) => a + r.wins, 0), totL = monthly.reduce((a, r) => a + r.losses, 0), totP = monthly.reduce((a, r) => a + r.pnl, 0);
    const pages = Math.max(1, Math.ceil(x.trades.length / 50)); view.page = Math.min(view.page, pages - 1);
    const slice = x.trades.slice().reverse().slice(view.page * 50, view.page * 50 + 50);
    const o = v.oos, mc = v.monteCarlo, fs = v.feeStress;
    return `<div class="lab-card" id="labDetailTop"><h3>${E(x.name)} <span class="lab-badge ${x.kind === 'visual' ? 'info' : ''}">${E(x.kind)}</span> <span class="lab-sub">${E(x.timeframe)} · ${x.pairs.map(E).join(', ')} · ${day(x.window.fromMs)} → ${day(x.window.toMs)}${x.leverage > 1 ? ' · ' + x.leverage + '× leverage' : ''}</span></h3>
      <div class="lab-verdict ${v.grade}"><div style="font-size:26px">${v.grade === 'robust' ? '✅' : v.grade === 'promising' ? '🟦' : v.grade === 'weak' ? '🟨' : '⛔'}</div><div><div><b>${vm[1] || v.grade}</b> <span class="lab-dim">— passed ${E(v.score)} reality checks</span></div><ul>${v.checks.map(c => `<li class="${c.pass ? '' : 'no'}"><b>${E(c.name)}:</b> ${E(c.detail)}</li>`).join('')}</ul></div></div>
      ${LAB.passMarkHtml ? LAB.passMarkHtml(x) : ''}
      ${x.warnings.length ? `<ul class="lab-warnlist">${x.warnings.map(w => `<li>⚠ ${E(w)}</li>`).join('')}</ul>` : ''}
      <div class="lab-kpis">
        ${kpi('Net profit', sgn(s.netProfit, 2), `${f2(s.startBalance, 0)} → ${f2(s.finalBalance, 0)}`)}${kpi('Total return', sgn(s.totalReturnPct, 2, '%'), s.cagrPct != null ? `${f2(s.cagrPct, 1)}% per year` : 'under 30 days')}
        ${kpi('Win rate', f2(s.winRate, 1) + '%', `${s.wins} wins · ${s.losses} losses`)}${kpi('Profit factor', s.profitFactor == null ? '∞' : f2(s.profitFactor), 'gross win ÷ gross loss')}
        ${kpi('Max drawdown', `<span class="lab-neg">−${f2(s.maxDrawdownPct)}%</span>`, `longest ${f2(s.longestUnderwaterDays, 0)} days under water`)}${kpi('Sharpe / Sortino', `${f2(s.sharpe)} / ${f2(s.sortino)}`, s.calmar != null ? `Calmar ${f2(s.calmar)}` : '')}
        ${kpi('Trades', s.trades, `${f2(s.tradesPerMonth, 1)} per month`)}${kpi('Avg win / loss', `<span class="lab-pos">${f2(s.avgWin)}</span> / <span class="lab-neg">${f2(s.avgLoss)}</span>`, `expectancy ${f2(s.expectancy)} per trade`)}
        ${kpi('Best / worst trade', `<span class="lab-pos">${f2(s.best)}</span> / <span class="lab-neg">${f2(s.worst)}</span>`, `streaks ${s.maxWinStreak}W / ${s.maxLossStreak}L`)}${kpi('Time in market', f2(s.timeInMarketPct, 0) + '%', `avg hold ${f2(s.avgBarsHeld, 1)} bars`)}
        ${kpi('Fees paid', f2(s.totalFees), s.totalFunding ? `funding ${f2(s.totalFunding)}` : '')}${kpi('Profitable months', `${s.profitableMonths}/${s.totalMonths}`, '')}</div>
      <div class="lab-two"><div><div class="lab-lbl" style="margin-bottom:6px">Equity curve (account value)</div><div class="lab-chartbox"><canvas id="labEq" role="img" aria-label="Equity curve"></canvas></div></div>
        <div><div class="lab-lbl" style="margin-bottom:6px">Drawdown from peak</div><div class="lab-chartbox"><canvas id="labDd" role="img" aria-label="Drawdown"></canvas></div></div></div></div>
      <div class="lab-card"><h3>Monthly returns</h3>${heat(monthly)}</div>
      <div class="lab-card"><h3>Trades per month <span class="lab-sub">trades are counted in the month they closed</span></h3><div class="lab-scroll"><table class="lab-table"><thead><tr><th>Month</th><th class="num">Trades</th><th class="num">Opened</th><th class="num">Wins</th><th class="num">Losses</th><th class="num">Win %</th><th class="num">P&amp;L</th><th class="num">Month return</th></tr></thead><tbody>
        ${monthly.map(r => `<tr><td>${r.month}</td><td class="num">${r.trades}</td><td class="num lab-dim">${r.opened}</td><td class="num lab-pos">${r.wins}</td><td class="num lab-neg">${r.losses}</td><td class="num">${r.winRate == null ? '—' : f2(r.winRate, 0)}</td><td class="num">${sgn(r.pnl)}</td><td class="num">${sgn(r.returnPct, 2, '%')}</td></tr>`).join('')}
        <tr style="font-weight:700"><td>Total</td><td class="num">${totT}</td><td class="num"></td><td class="num lab-pos">${totW}</td><td class="num lab-neg">${totL}</td><td class="num">${totT ? f2(totW / totT * 100, 0) : '—'}</td><td class="num">${sgn(totP)}</td><td class="num">${sgn(s.totalReturnPct, 2, '%')}</td></tr></tbody></table></div>
        <div style="margin-top:10px"><button class="lab-btn ghost sm" data-rs="csvMonthly">Export monthly CSV</button> <button class="lab-btn sm" data-rs="repOne">⬇ This strategy's report (HTML, all charts)</button></div></div>
      <div class="lab-two">${breakdown('By pair', m.byPair, 'Pair')}${breakdown('How trades ended', m.byReason, 'Exit reason')}</div>${m.bySide.length > 1 ? breakdown('Long vs short', m.bySide, 'Side') : ''}
      ${(o || fs || mc) ? `<div class="lab-card"><h3>Robustness tests</h3><div class="lab-scroll"><table class="lab-table"><thead><tr><th>Test</th><th class="num">Trades</th><th class="num">Return %</th><th class="num">Win %</th><th class="num">Profit factor</th><th class="num">Max drawdown</th></tr></thead><tbody>
        ${o ? [['Training period (first ' + Math.round((1 - o.fraction) * 100) + '%)', o.train], ['Unseen period (last ' + Math.round(o.fraction * 100) + '%)', o.test]].map(([n, t]) => `<tr><td>${n}</td><td class="num">${t.trades}</td><td class="num">${sgn(t.totalReturnPct)}</td><td class="num">${f2(t.winRate, 1)}</td><td class="num">${t.profitFactor == null ? '∞' : f2(t.profitFactor)}</td><td class="num">−${f2(t.maxDrawdownPct)}%</td></tr>`).join('') : ''}
        ${fs ? `<tr><td>Fees and slippage doubled</td><td class="num">${fs.trades}</td><td class="num">${sgn(fs.totalReturnPct)}</td><td class="num">${f2(fs.winRate, 1)}</td><td class="num">${fs.profitFactor == null ? '∞' : f2(fs.profitFactor)}</td><td class="num">−${f2(fs.maxDrawdownPct)}%</td></tr>` : ''}</tbody></table></div>
        ${mc ? `<div class="lab-note" style="margin-top:10px"><b>Shuffle test (${mc.runs} reorderings of the same trades):</b> median return ${f2(mc.returnP50, 1)}%, 5th–95th percentile ${f2(mc.returnP5, 1)}% to ${f2(mc.returnP95, 1)}%. Typical max drawdown ${f2(mc.maxDdP50, 1)}%, bad-luck drawdown (95th) <b>${f2(mc.maxDdP95, 1)}%</b>. ${f2(mc.probLoss, 0)}% of reorderings lose money.</div>` : ''}</div>` : ''}
      <div class="lab-card"><h3>Trade list <span class="lab-sub">${x.trades.length}${x.tradesTruncated ? '+ (latest shown)' : ''} trades · newest first</span></h3><div class="lab-scroll"><table class="lab-table"><thead><tr><th>Pair</th><th>Side</th><th>Entered</th><th>Exited</th><th class="num">Entry</th><th class="num">Exit</th><th class="num">P&amp;L</th><th class="num">% on margin</th><th>Reason</th><th class="num">Bars</th></tr></thead><tbody>
        ${slice.map(t => `<tr><td>${E(t[2])}</td><td>${E(t[3])}</td><td>${new Date(t[0]).toISOString().slice(0, 16).replace('T', ' ')}</td><td>${new Date(t[1]).toISOString().slice(0, 16).replace('T', ' ')}</td><td class="num">${f2(t[4], t[4] < 1 ? 5 : 2)}</td><td class="num">${f2(t[5], t[5] < 1 ? 5 : 2)}</td><td class="num">${sgn(t[6])}</td><td class="num">${sgn(t[7], 2, '%')}</td><td>${E(t[8])}</td><td class="num">${t[9]}</td></tr>`).join('')}</tbody></table></div>
        <div class="lab-row" style="margin:12px 0 0;align-items:center"><button class="lab-btn ghost sm" data-rs="page" data-d="-1" ${view.page ? '' : 'disabled'}>← Newer</button><span class="lab-note">Page ${view.page + 1} of ${pages}</span><button class="lab-btn ghost sm" data-rs="page" data-d="1" ${view.page < pages - 1 ? '' : 'disabled'}>Older →</button><button class="lab-btn ghost sm" data-rs="csvTrades" style="margin-left:auto">Export all trades CSV</button></div></div>`;
  }
  function drawDetail(x) {
    if (!x || typeof Chart === 'undefined') return; const cap = x.metrics.summary.startBalance, c = x.metrics.curves;
    const eq = document.getElementById('labEq'), dd = document.getElementById('labDd'); if (!eq || !dd) return;
    let o = chartBase(); o.scales.y.ticks.callback = v => v.toLocaleString(); o.plugins.tooltip.callbacks = { title: it => axisDay(it[0].parsed.x), label: it => 'Equity ' + f2(it.parsed.y) };
    L.charts.push(new Chart(eq, { type: 'line', data: { datasets: [{ data: c.equity.map(p => ({ x: p[0], y: +p[1].toFixed(2) })), borderColor: '#00d4aa', backgroundColor: 'rgba(0,212,170,.10)', fill: { target: { value: cap } }, borderWidth: 1.6, pointRadius: 0 }] }, options: o }));
    o = chartBase({ max: 0 }); o.plugins.tooltip.callbacks = { title: it => axisDay(it[0].parsed.x), label: it => 'Drawdown ' + it.parsed.y + '%' };
    L.charts.push(new Chart(dd, { type: 'line', data: { datasets: [{ data: c.drawdown.map(p => ({ x: p[0], y: +p[1].toFixed(2) })), borderColor: '#ff4d6a', backgroundColor: 'rgba(255,77,106,.18)', fill: 'origin', borderWidth: 1.4, pointRadius: 0 }] }, options: o }));
  }
  function csv(name, rows) { const body = rows.map(r => r.map(c => { const s = String(c); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',')).join('\n'); const u = URL.createObjectURL(new Blob([body], { type: 'text/csv' })), a = document.createElement('a'); a.href = u; a.download = name; a.click(); URL.revokeObjectURL(u); }

  document.addEventListener('click', async ev => {
    const t = ev.target.closest('[data-rs]'); if (!t || !t.closest('#labRoot') || L.view !== 'results') return; const a = t.dataset.rs;
    if (a === 'sort') { const k = t.dataset.key; view.sort = { key: k, dir: view.sort.key === k ? -view.sort.dir : (k === 'name' ? 1 : -1) }; return L.render(); }
    if (a === 'open') { view.detail = t.dataset.id; view.page = 0; L.render(); const d = document.getElementById('labDetailTop'); if (d) d.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
    if (a === 'page') { view.page = Math.max(0, view.page + (+t.dataset.d)); L.destroyCharts(); L.render(); return; }
    if (a === 'delRun') { if (!confirm('Delete this test run and its results?')) return; try { await L.api('POST', '/runs/delete', { id: L.run.id }); L.run = null; view.detail = null; await L.refresh(['runs']); if (L.runs[0]) return openRun(L.runs[0].id); L.render(); } catch (e) { L.toast(e.message, true); } return; }
    const x = L.run && (L.run.results || []).find(r => r.strategyId === view.detail);
    if (a === 'csvTrades' && x) return csv(`${x.strategyId}_trades.csv`, [['pair', 'side', 'entry_time', 'exit_time', 'entry_price', 'exit_price', 'pnl', 'pnl_pct_on_margin', 'exit_reason', 'bars_held']].concat(x.trades.map(t => [t[2], t[3], new Date(t[0]).toISOString(), new Date(t[1]).toISOString(), t[4], t[5], t[6], t[7], t[8], t[9]])));
    if (a === 'repAll' && L.run) return L.downloadReport(L.run);
    if (a === 'repOne' && L.run && x) return L.downloadReport(L.run, [x.strategyId]);
    if (a === 'tradesAll' && L.run) return L.downloadAllTradesCsv(L.run);
    if (a === 'jsonAll' && L.run) return L.downloadRunJson(L.run);
    if (a === 'csvMonthly' && x) return csv(`${x.strategyId}_monthly.csv`, [['month', 'trades_closed', 'trades_opened', 'wins', 'losses', 'win_rate_pct', 'pnl', 'return_pct']].concat(x.metrics.monthly.map(m => [m.month, m.trades, m.opened, m.wins, m.losses, m.winRate ?? '', m.pnl, m.returnPct])));
  });
  document.addEventListener('change', ev => { const t = ev.target; if (t.dataset && t.dataset.rs === 'run' && t.closest('#labRoot')) openRun(t.value); });
  document.addEventListener('keydown', ev => { const t = ev.target; if (ev.key === 'Enter' && t.dataset && t.dataset.rs === 'open' && t.closest('#labRoot')) t.click(); });
})();
