/* labReport.js — one-click downloadable report (self-contained HTML, charts are inline SVG so it opens anywhere,
   prints to PDF, and needs no internet or Chart.js). Also a full-data JSON download. */
(function () {
  const L = window.LAB;
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const f2 = (v, d = 2) => v == null || !isFinite(v) ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const sg = (v, d = 2, suf = '') => v == null || !isFinite(v) ? '—' : (v > 0 ? '+' : '') + f2(v, d) + suf;
  const cls = v => v > 0 ? 'pos' : v < 0 ? 'neg' : '';
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  const PAL = ['#00a884', '#0b7fe0', '#e08a00', '#8a3ffc', '#e0334f', '#3fa34d', '#b08900', '#4a90c2', '#a56bd6', '#d9732a'];
  const GRADE = { robust: 'Robust', promising: 'Promising', weak: 'Weak', fails: 'Fails checks', invalid: 'INVALID' };
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // ── inline SVG line chart. series: [{name,color,pts:[[t,v],...],fill?:baseline}] ──
  function lineChart(series, o = {}) {
    const W = 920, H = o.h || 300, pl = 62, pr = 14, pt = 12, pb = 28;
    const all = series.flatMap(s => s.pts); if (!all.length) return '<div class="note">No data.</div>';
    let x0 = Math.min(...all.map(p => p[0])), x1 = Math.max(...all.map(p => p[0]));
    let y0 = Math.min(...all.map(p => p[1])), y1 = Math.max(...all.map(p => p[1]));
    if (o.yMax != null) y1 = Math.max(y1, o.yMax); if (o.yMin != null) y0 = Math.min(y0, o.yMin);
    if (o.base != null) { y0 = Math.min(y0, o.base); y1 = Math.max(y1, o.base); }
    if (y1 === y0) { y1 += 1; y0 -= 1; } if (x1 === x0) x1 += 1;
    const pad = (y1 - y0) * 0.05; if (o.yMax == null) y1 += pad; if (o.yMin == null) y0 -= pad;
    const X = t => pl + (t - x0) / (x1 - x0) * (W - pl - pr), Y = v => pt + (1 - (v - y0) / (y1 - y0)) * (H - pt - pb);
    let g = '';
    for (let i = 0; i <= 5; i++) { const v = y0 + (y1 - y0) * i / 5, y = Y(v); g += `<line x1="${pl}" x2="${W - pr}" y1="${y}" y2="${y}" class="grid"/><text x="${pl - 6}" y="${y + 3}" text-anchor="end" class="ax">${esc((o.fmt || (n => f2(n, Math.abs(y1 - y0) > 50 ? 0 : 1)))(v))}</text>`; }
    for (let i = 0; i <= 5; i++) { const t = x0 + (x1 - x0) * i / 5, x = X(t); g += `<text x="${x}" y="${H - 8}" text-anchor="${i === 0 ? 'start' : i === 5 ? 'end' : 'middle'}" class="ax">${day(t)}</text>`; }
    if (o.base != null) g += `<line x1="${pl}" x2="${W - pr}" y1="${Y(o.base)}" y2="${Y(o.base)}" class="zero"/>`;
    const paths = series.map(s => {
      const d = s.pts.map((p, i) => (i ? 'L' : 'M') + X(p[0]).toFixed(1) + ' ' + Y(p[1]).toFixed(1)).join('');
      const base = s.fill != null ? Y(s.fill) : null;
      const area = base != null && s.pts.length ? `<path d="${d}L${X(s.pts[s.pts.length - 1][0]).toFixed(1)} ${base}L${X(s.pts[0][0]).toFixed(1)} ${base}Z" fill="${s.color}" opacity=".13"/>` : '';
      return area + `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="1.6" stroke-linejoin="round"/>`;
    }).join('');
    return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="${esc(o.label || 'chart')}">${g}${paths}</svg>`;
  }

  // ── per-month bars: wins/losses stacked, with P&L line label ──
  function monthBars(monthly) {
    if (!monthly.length) return '';
    const W = 920, H = 230, pl = 62, pr = 14, pt = 12, pb = 40, n = monthly.length;
    const max = Math.max(1, ...monthly.map(m => m.trades)), bw = Math.max(2, Math.min(22, (W - pl - pr) / n - 2));
    const X = i => pl + (i + 0.5) * (W - pl - pr) / n, Y = v => pt + (1 - v / max) * (H - pt - pb);
    let g = ''; for (let i = 0; i <= 4; i++) { const v = max * i / 4; g += `<line x1="${pl}" x2="${W - pr}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/><text x="${pl - 6}" y="${Y(v) + 3}" text-anchor="end" class="ax">${Math.round(v)}</text>`; }
    const step = Math.ceil(n / 14);
    const bars = monthly.map((m, i) => `<rect x="${X(i) - bw / 2}" y="${Y(m.wins)}" width="${bw}" height="${Math.max(0, Y(0) - Y(m.wins))}" fill="#00a884"><title>${m.month}: ${m.wins} wins, ${m.losses} losses, P&amp;L ${f2(m.pnl)}</title></rect>`
      + `<rect x="${X(i) - bw / 2}" y="${Y(m.wins + m.losses)}" width="${bw}" height="${Math.max(0, Y(m.wins) - Y(m.wins + m.losses))}" fill="#e0334f"><title>${m.month}: ${m.wins} wins, ${m.losses} losses, P&amp;L ${f2(m.pnl)}</title></rect>`
      + (i % step === 0 ? `<text x="${X(i)}" y="${H - 22}" text-anchor="middle" class="ax">${m.month}</text>` : '')).join('');
    return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="Winning and losing trades per month">${g}${bars}<text x="${pl}" y="${H - 4}" class="ax"><tspan fill="#00a884">■ winning trades</tspan>  <tspan fill="#e0334f">■ losing trades</tspan>  (month the trade closed)</text></svg>`;
  }

  function monthReturnBars(monthly) {
    if (!monthly.length) return '';
    const W = 920, H = 200, pl = 62, pr = 14, pt = 12, pb = 26, n = monthly.length;
    const mx = Math.max(1, ...monthly.map(m => Math.abs(m.returnPct))), bw = Math.max(2, Math.min(22, (W - pl - pr) / n - 2));
    const X = i => pl + (i + 0.5) * (W - pl - pr) / n, Y = v => pt + (1 - (v + mx) / (2 * mx)) * (H - pt - pb);
    let g = `<line x1="${pl}" x2="${W - pr}" y1="${Y(0)}" y2="${Y(0)}" class="zero"/>`;
    [-mx, -mx / 2, mx / 2, mx].forEach(v => { g += `<line x1="${pl}" x2="${W - pr}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/><text x="${pl - 6}" y="${Y(v) + 3}" text-anchor="end" class="ax">${f2(v, 1)}%</text>`; });
    const step = Math.ceil(n / 14);
    return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="Return per month">${g}${monthly.map((m, i) => `<rect x="${X(i) - bw / 2}" y="${Math.min(Y(0), Y(m.returnPct))}" width="${bw}" height="${Math.abs(Y(m.returnPct) - Y(0))}" fill="${m.returnPct >= 0 ? '#00a884' : '#e0334f'}"><title>${m.month}: ${sg(m.returnPct, 2, '%')}</title></rect>${i % step === 0 ? `<text x="${X(i)}" y="${H - 8}" text-anchor="middle" class="ax">${m.month}</text>` : ''}`).join('')}</svg>`;
  }

  function heatmap(monthly) {
    if (!monthly.length) return '';
    const years = [...new Set(monthly.map(m => m.month.slice(0, 4)))], map = {}; monthly.forEach(m => { map[m.month] = m; });
    const mx = Math.max(1, ...monthly.map(m => Math.abs(m.returnPct)));
    let h = '<table class="heat"><tr><th></th>' + MON.map(m => `<th>${m}</th>`).join('') + '<th>Year</th></tr>';
    years.forEach(y => {
      h += `<tr><th>${y}</th>`; let tot = 1;
      for (let m = 1; m <= 12; m++) { const d = map[`${y}-${String(m).padStart(2, '0')}`]; if (!d) { h += '<td></td>'; continue; } tot *= 1 + d.returnPct / 100; const a = Math.min(1, Math.abs(d.returnPct) / mx) * 0.75 + 0.1; h += `<td style="background:${d.returnPct >= 0 ? `rgba(0,168,132,${a})` : `rgba(224,51,79,${a})`}" title="${d.trades} trades closed">${sg(d.returnPct, 1)}</td>`; }
      const yr = (tot - 1) * 100; h += `<td class="yr ${cls(yr)}">${sg(yr, 1, '%')}</td></tr>`;
    });
    return h + '</table>';
  }

  function table(head, rows) { return `<div class="sc"><table><thead><tr>${head.map(h => `<th${h[1] ? ' class="n"' : ''}>${esc(h[0])}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`; }
  const brk = (title, rows, label) => rows && rows.length ? `<h4>${title}</h4>` + table([[label], ['Trades', 1], ['Wins', 1], ['Losses', 1], ['Win %', 1], ['Profit factor', 1], ['P&L', 1]], rows.map(x => `<tr><td><b>${esc(x.key)}</b></td><td class="n">${x.trades}</td><td class="n pos">${x.wins}</td><td class="n neg">${x.losses}</td><td class="n">${f2(x.winRate, 1)}</td><td class="n">${x.profitFactor == null ? '∞' : f2(x.profitFactor)}</td><td class="n ${cls(x.pnl)}">${sg(x.pnl)}</td></tr>`)) : '';

  function strategySection(x, idx) {
    const s = x.metrics.summary, v = x.validation || {}, m = x.metrics, monthly = m.monthly || [], o = v.oos, fs = v.feeStress, mc = v.monteCarlo;
    const cap = s.startBalance, tot = monthly.reduce((a, r) => ({ t: a.t + r.trades, w: a.w + r.wins, l: a.l + r.losses, p: a.p + r.pnl }), { t: 0, w: 0, l: 0, p: 0 });
    const kp = (k, val, sub) => `<div class="kpi"><div class="k">${k}</div><div class="v">${val}</div>${sub ? `<div class="s">${sub}</div>` : ''}</div>`;
    const trades = x.trades || [];
    return `<section class="strat" id="s${idx}"><h2>${esc(x.name)} <span class="badge g-${esc(v.grade)}">${esc(GRADE[v.grade] || v.grade || '')}</span> <span class="sub">${esc(x.kind)} · ${esc(x.timeframe)} · ${(x.pairs || []).map(esc).join(', ')} · ${day(x.window.fromMs)} → ${day(x.window.toMs)}</span></h2>
      ${v.score != null ? `<p class="verdict">Passed ${esc(v.score)} reality checks.</p>` : ''}
      ${(v.checks || []).length ? `<ul class="checks">${v.checks.map(c => `<li>${c.pass ? '✔' : '✘'} <b>${esc(c.name || '')}:</b> ${esc(c.detail || '')}</li>`).join('')}</ul>` : ''}
      ${(x.warnings || []).length ? `<ul class="warns">${x.warnings.map(w => `<li>⚠ ${esc(w)}</li>`).join('')}</ul>` : ''}
      <div class="kpis">${kp('Net profit', `<span class="${cls(s.netProfit)}">${sg(s.netProfit)}</span>`, `${f2(cap, 0)} → ${f2(s.finalBalance, 0)}`)}${kp('Total return', `<span class="${cls(s.totalReturnPct)}">${sg(s.totalReturnPct, 2, '%')}</span>`, s.cagrPct != null ? f2(s.cagrPct, 1) + '% per year' : '')}
        ${kp('Win rate', f2(s.winRate, 1) + '%', `${s.wins} wins · ${s.losses} losses`)}${kp('Profit factor', s.profitFactor == null ? '∞' : f2(s.profitFactor), 'gross win ÷ gross loss')}
        ${kp('Max drawdown', `<span class="neg">−${f2(s.maxDrawdownPct)}%</span>`, `longest ${f2(s.longestUnderwaterDays, 0)} days under water`)}${kp('Sharpe / Sortino', `${f2(s.sharpe)} / ${f2(s.sortino)}`, s.calmar != null ? 'Calmar ' + f2(s.calmar) : '')}
        ${kp('Trades', s.trades, `${f2(s.tradesPerMonth, 1)} per month`)}${kp('Avg win / loss', `<span class="pos">${f2(s.avgWin)}</span> / <span class="neg">${f2(s.avgLoss)}</span>`, `expectancy ${f2(s.expectancy)} per trade`)}
        ${kp('Best / worst', `<span class="pos">${f2(s.best)}</span> / <span class="neg">${f2(s.worst)}</span>`, `streaks ${s.maxWinStreak}W / ${s.maxLossStreak}L`)}${kp('Fees paid', f2(s.totalFees), s.totalFunding ? 'funding ' + f2(s.totalFunding) : '')}
        ${kp('Profitable months', `${s.profitableMonths}/${s.totalMonths}`, '')}${kp('Time in market', f2(s.timeInMarketPct, 0) + '%', '')}</div>
      <h4>Equity curve (account value)</h4>${lineChart([{ name: 'Equity', color: '#00a884', pts: m.curves.equity, fill: cap }], { base: cap, label: 'Equity curve', fmt: n => f2(n, 0) })}
      <h4>Drawdown from peak (%)</h4>${lineChart([{ name: 'Drawdown', color: '#e0334f', pts: m.curves.drawdown, fill: 0 }], { yMax: 0, base: 0, label: 'Drawdown', fmt: n => f2(n, 1) + '%' })}
      <h4>Monthly returns</h4>${heatmap(monthly)}${monthReturnBars(monthly)}
      <h4>Winning and losing trades per month</h4>${monthBars(monthly)}
      ${table([['Month'], ['Closed', 1], ['Opened', 1], ['Wins', 1], ['Losses', 1], ['Win %', 1], ['P&L', 1], ['Return %', 1]],
        monthly.map(r => `<tr><td>${r.month}</td><td class="n">${r.trades}</td><td class="n dim">${r.opened}</td><td class="n pos">${r.wins}</td><td class="n neg">${r.losses}</td><td class="n">${r.winRate == null ? '—' : f2(r.winRate, 0)}</td><td class="n ${cls(r.pnl)}">${sg(r.pnl)}</td><td class="n ${cls(r.returnPct)}">${sg(r.returnPct, 2, '%')}</td></tr>`)
          .concat([`<tr class="tot"><td>Total</td><td class="n">${tot.t}</td><td></td><td class="n pos">${tot.w}</td><td class="n neg">${tot.l}</td><td class="n">${tot.t ? f2(tot.w / tot.t * 100, 0) : '—'}</td><td class="n ${cls(tot.p)}">${sg(tot.p)}</td><td class="n ${cls(s.totalReturnPct)}">${sg(s.totalReturnPct, 2, '%')}</td></tr>`]))}
      ${brk('By pair', m.byPair, 'Pair')}${brk('How trades ended', m.byReason, 'Exit reason')}${(m.bySide || []).length > 1 ? brk('Long vs short', m.bySide, 'Side') : ''}
      ${(o || fs || mc) ? `<h4>Robustness tests</h4>` + table([['Test'], ['Trades', 1], ['Return %', 1], ['Win %', 1], ['Profit factor', 1], ['Max DD %', 1]], [
        ...(o ? [['Training period (first ' + Math.round((1 - o.fraction) * 100) + '%)', o.train], ['Unseen period (last ' + Math.round(o.fraction * 100) + '%)', o.test]] : []).map(([n, t]) => `<tr><td>${n}</td><td class="n">${t.trades}</td><td class="n ${cls(t.totalReturnPct)}">${sg(t.totalReturnPct)}</td><td class="n">${f2(t.winRate, 1)}</td><td class="n">${t.profitFactor == null ? '∞' : f2(t.profitFactor)}</td><td class="n">${f2(t.maxDrawdownPct)}</td></tr>`),
        ...(fs ? [`<tr><td>Fees and slippage doubled</td><td class="n">${fs.trades}</td><td class="n ${cls(fs.totalReturnPct)}">${sg(fs.totalReturnPct)}</td><td class="n">${f2(fs.winRate, 1)}</td><td class="n">${fs.profitFactor == null ? '∞' : f2(fs.profitFactor)}</td><td class="n">${f2(fs.maxDrawdownPct)}</td></tr>`] : [])]) + (mc ? `<p class="note"><b>Shuffle test (${mc.runs} reorderings of the same trades):</b> median return ${f2(mc.returnP50, 1)}%, 5th–95th percentile ${f2(mc.returnP5, 1)}% to ${f2(mc.returnP95, 1)}%.</p>` : '') : ''}
      <h4>Trade list <span class="sub">${trades.length}${x.tradesTruncated ? '+ (latest kept)' : ''} trades</span></h4>
      ${table([['Pair'], ['Side'], ['Entered'], ['Exited'], ['Entry', 1], ['Exit', 1], ['P&L', 1], ['% on margin', 1], ['Reason'], ['Bars', 1]], trades.slice().reverse().slice(0, 300).map(t => `<tr><td>${esc(t[2])}</td><td>${esc(t[3])}</td><td>${new Date(t[0]).toISOString().slice(0, 16).replace('T', ' ')}</td><td>${new Date(t[1]).toISOString().slice(0, 16).replace('T', ' ')}</td><td class="n">${f2(t[4], t[4] < 1 ? 5 : 2)}</td><td class="n">${f2(t[5], t[5] < 1 ? 5 : 2)}</td><td class="n ${cls(t[6])}">${sg(t[6])}</td><td class="n ${cls(t[7])}">${sg(t[7], 2, '%')}</td><td>${esc(t[8])}</td><td class="n">${t[9]}</td></tr>`))}
      ${trades.length > 300 ? `<p class="note">Showing the newest 300 trades here. The full list is in the trades CSV / JSON downloads.</p>` : ''}
    </section>`;
  }

  const CSS = `:root{--bg:#fff;--fg:#17202e;--mut:#667085;--line:#e3e8ef;--card:#f7f9fc;--pos:#0a8f6f;--neg:#d12c47}
  *{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif}
  .wrap{max-width:1000px;margin:0 auto;padding:24px 18px 60px}h1{margin:0 0 4px;font-size:24px}h2{font-size:19px;margin:0 0 6px}h3{font-size:16px;margin:28px 0 8px}h4{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--mut);margin:22px 0 6px}
  .sub{font-size:12px;color:var(--mut);font-weight:400}.note,.dim{color:var(--mut)}.note{font-size:12.5px}.pos{color:var(--pos)}.neg{color:var(--neg)}
  .strat{border-top:3px solid var(--fg);margin-top:44px;padding-top:16px;page-break-before:always}
  .badge{font-size:11px;padding:2px 8px;border-radius:99px;border:1px solid var(--line);vertical-align:middle}.g-robust{background:#dff5ee;color:#0a6b52}.g-promising{background:#e1eefc;color:#0b5aa8}.g-weak{background:#fdf1d6;color:#8a5a00}.g-fails,.g-invalid{background:#fde3e7;color:#a3142d}
  .kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;margin:12px 0}.kpi{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 10px}.k{font-size:11px;color:var(--mut);text-transform:uppercase;letter-spacing:.04em}.v{font-size:17px;font-weight:700}.s{font-size:11.5px;color:var(--mut)}
  .chart{width:100%;height:auto;display:block;background:var(--card);border:1px solid var(--line);border-radius:8px}.grid{stroke:#dfe5ee;stroke-width:1}.zero{stroke:#98a2b3;stroke-dasharray:4 3}.ax{font-size:10.5px;fill:#667085;font-family:ui-monospace,Menlo,monospace}
  .sc{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:12.5px}th,td{padding:5px 8px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}th{font-size:11px;color:var(--mut);text-transform:uppercase}.n{text-align:right}.tot td{font-weight:700;border-top:2px solid var(--fg)}
  table.heat td,table.heat th{text-align:center;padding:5px 3px;font-size:11.5px}table.heat{margin-bottom:10px}.yr{font-weight:700}
  .verdict{margin:4px 0}.checks,.warns{margin:6px 0;padding-left:18px;font-size:13px}.warns{color:#8a5a00}.legend span{display:inline-block;margin-right:14px;font-size:12px}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px}
  .btn{display:inline-block;margin:8px 0 0;padding:6px 12px;border:1px solid var(--line);border-radius:6px;background:var(--card);cursor:pointer;font:inherit}
  @media print{.noprint{display:none}.strat{page-break-before:always}body{font-size:12px}}
  @media (prefers-color-scheme:dark){:root{--bg:#0e131b;--fg:#e6edf6;--mut:#93a1b5;--line:#243040;--card:#141b26;--pos:#2ee6b8;--neg:#ff6b85}.grid{stroke:#243040}.ax{fill:#93a1b5}.g-robust,.g-promising,.g-weak,.g-fails,.g-invalid{background:#1b2636;color:var(--fg)}}`;

  L.buildReportHtml = function (run, ids) {
    const all = (run.results || []).filter(r => !r.error), pick = ids && ids.length ? all.filter(r => ids.includes(r.strategyId)) : all;
    const rq = run.request || {}, rn = rq.run || {};
    const cmp = pick.map((x, i) => ({ name: x.name, color: PAL[i % PAL.length], pts: x.metrics.curves.equity.map(p => [p[0], (p[1] / x.metrics.summary.startBalance - 1) * 100]) }));
    const rows = pick.slice().sort((a, b) => b.metrics.summary.totalReturnPct - a.metrics.summary.totalReturnPct).map(x => {
      const s = x.metrics.summary, o = x.validation && x.validation.oos, i = pick.indexOf(x);
      return `<tr><td><span style="color:${PAL[i % PAL.length]}">■</span> <a href="#s${i}"><b>${esc(x.name)}</b></a> <span class="dim">${esc(x.kind)} · ${esc(x.timeframe)}</span></td><td><span class="badge g-${esc(x.validation.grade)}">${esc(GRADE[x.validation.grade] || x.validation.grade)}</span></td><td class="n ${cls(s.totalReturnPct)}">${sg(s.totalReturnPct)}</td><td class="n">${s.trades}</td><td class="n pos">${s.wins}</td><td class="n neg">${s.losses}</td><td class="n">${f2(s.winRate, 1)}</td><td class="n">${s.profitFactor == null ? '∞' : f2(s.profitFactor)}</td><td class="n neg">−${f2(s.maxDrawdownPct)}%</td><td class="n">${f2(s.sharpe)}</td><td class="n">${f2(s.tradesPerMonth, 1)}</td><td class="n ${o ? cls(o.test.totalReturnPct) : ''}">${o ? sg(o.test.totalReturnPct) : '—'}</td></tr>`;
    });
    const assum = [`Capital ${f2(rn.capital, 0)}`, rn.stake ? `stake ${rn.stake.type} ${rn.stake.value}` : '', `max open ${rn.maxOpenTrades || '—'}`, `leverage ${rn.leverage || 1}×`, `fee ${rn.feePct ?? '—'}% / side`, `slippage ${rn.slippagePct ?? '—'}% / side`, rn.funding === false ? 'funding off' : 'funding on'].filter(Boolean).join(' · ');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NEXUS Strategy Lab report</title><style>${CSS}</style></head><body><div class="wrap">
      <h1>NEXUS Strategy Lab — backtest report</h1>
      <div class="sub">Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC · run ${esc(run.id || '')} · ${pick.length} strateg${pick.length === 1 ? 'y' : 'ies'} · pairs ${(rq.targets || []).map(t => esc(t.symbol)).join(', ')}</div>
      <div class="sub">${esc(assum)}</div>
      <button class="btn noprint" onclick="window.print()">Print / save as PDF</button>
      <h3>Leaderboard</h3>${table([['Strategy'], ['Verdict'], ['Return %', 1], ['Trades', 1], ['Wins', 1], ['Losses', 1], ['Win %', 1], ['Profit factor', 1], ['Max DD', 1], ['Sharpe', 1], ['Trades / mo', 1], ['Unseen-data %', 1]], rows)}
      <p class="note">Return is on starting capital after fees and slippage. <b>Unseen-data return</b> is the last slice of history the strategy was not tuned on — treat it as the honest number. Backtests do not guarantee future results.</p>
      <h3>Equity curves compared (% return)</h3>${lineChart(cmp, { base: 0, label: 'Equity curves compared', fmt: n => f2(Math.round(n) || 0, 0) + '%' })}
      <div class="legend">${cmp.map(c => `<span><i style="background:${c.color}"></i>${esc(c.name)}</span>`).join('')}</div>
      ${pick.map((x, i) => strategySection(x, i)).join('')}
      <p class="note" style="margin-top:40px">Fills happen at the next candle's open. Stops are checked before targets within a candle. Fees, slippage, funding and leverage are included as configured above.</p>
    </div></body></html>`;
  };

  function save(name, text, type) { const u = URL.createObjectURL(new Blob([text], { type })), a = document.createElement('a'); a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 4000); }
  const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  L.downloadReport = function (run, ids) { save(`nexus-lab-report-${stamp()}.html`, L.buildReportHtml(run, ids), 'text/html'); };
  L.downloadRunJson = function (run) { save(`nexus-lab-run-${stamp()}.json`, JSON.stringify(run, null, 1), 'application/json'); };
  L.downloadAllTradesCsv = function (run) {
    const rows = [['strategy', 'pair', 'side', 'entered_utc', 'exited_utc', 'entry', 'exit', 'pnl', 'pct_on_margin', 'reason', 'bars']];
    (run.results || []).filter(r => !r.error).forEach(x => (x.trades || []).forEach(t => rows.push([x.name, t[2], t[3], new Date(t[0]).toISOString(), new Date(t[1]).toISOString(), t[4], t[5], t[6], t[7], t[8], t[9]])));
    save(`nexus-lab-trades-${stamp()}.csv`, rows.map(r => r.map(c => { const s = String(c); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',')).join('\n'), 'text/csv');
  };
})();
