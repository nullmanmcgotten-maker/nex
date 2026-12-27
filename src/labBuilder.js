/* labBuilder.js — visual strategy builder. Produces a JSON spec (same format lab/spec.js compiles).
 * Nothing is converted to Python; the spec is evaluated directly by the Lab engine. */
(function () {
  const L = window.LAB;
  const IND_LABEL = { price: 'Price', volume: 'Volume', volume_sma: 'Volume average', sma: 'SMA', ema: 'EMA', rsi: 'RSI', macd: 'MACD', bb: 'Bollinger Bands', stochrsi: 'Stoch RSI', stoch: 'Stochastic', atr: 'ATR', adx: 'ADX', highest: 'Highest high/close', lowest: 'Lowest low/close', roc: 'Rate of change %', vwap: 'VWAP (daily)' };
  const FIELD_LABEL = { line: 'line', signal: 'signal', hist: 'histogram', upper: 'upper band', middle: 'middle', lower: 'lower band', k: '%K', d: '%D', adx: 'ADX', plusDI: '+DI', minusDI: '−DI' };
  const PRICE_SRC = ['close', 'open', 'high', 'low', 'hl2', 'hlc3'];
  const SRC_IND = ['price', 'sma', 'ema', 'highest', 'lowest'];
  const CMP_LABEL = { '>': 'is above', '<': 'is below', '>=': 'is at or above', '<=': 'is at or below', crosses_above: 'crosses above', crosses_below: 'crosses below' };
  const B = { id: null, spec: null, ui: { tpMode: 'rr' }, errors: [], busy: false };
  const E = s => L.E(s);

  const num = (v, d) => (isFinite(+v) && v !== '' ? +v : d);
  const rule = (left, cmp, right) => ({ left, cmp, right });
  const I = (ind, extra) => ({ ind, ...extra });
  const V = value => ({ value });
  const grp = (op, ...rules) => ({ op, rules });

  const TEMPLATES = {
    'RSI dip inside a 4h uptrend (1h)': () => ({ version: 1, name: 'RSI dip in 4h uptrend', timeframe: '1h',
      entryLong: grp('and', rule(I('ema', { period: 21, tf: '4h' }), '>', I('ema', { period: 55, tf: '4h' })), rule(I('rsi', { period: 14 }), '<', V(33))),
      exitLong: grp('and', rule(I('rsi', { period: 14 }), '>', V(60))), risk: { stoploss: 0.03, rr: 2 } }),
    '4h trend + 15m pullback entry, reward 2:1': () => ({ version: 1, name: '4h trend 15m entry', timeframe: '15m',
      entryLong: grp('and', rule(I('ema', { period: 50, tf: '4h' }), '>', I('ema', { period: 200, tf: '4h' })), rule(I('adx', { period: 14, tf: '1h', field: 'adx' }), '>', V(20)), rule(I('rsi', { period: 14 }), 'crosses_above', V(40))),
      risk: { stoploss: 0.008, rr: 2 } }),
    'Bollinger breakout with volume (1h)': () => ({ version: 1, name: 'BB breakout volume', timeframe: '1h',
      entryLong: grp('and', rule(I('price', { field: 'close' }), 'crosses_above', I('bb', { period: 20, std: 2, field: 'upper' })), rule(I('volume'), '>', I('volume_sma', { period: 20 }))),
      exitLong: grp('and', rule(I('price', { field: 'close' }), 'crosses_below', I('bb', { period: 20, std: 2, field: 'middle' }))), risk: { stoploss: 0.03, trailing: { positive: 0.02, offset: 0.03 } } }),
    'Stoch RSI cross, long and short (1h)': () => ({ version: 1, name: 'StochRSI long short', timeframe: '1h',
      entryLong: grp('and', rule(I('stochrsi', { period: 14, field: 'k' }), 'crosses_above', I('stochrsi', { period: 14, field: 'd' })), rule(I('stochrsi', { period: 14, field: 'k' }), '<', V(25))),
      exitLong: grp('and', rule(I('stochrsi', { period: 14, field: 'k' }), '>', V(80))),
      entryShort: grp('and', rule(I('stochrsi', { period: 14, field: 'k' }), 'crosses_below', I('stochrsi', { period: 14, field: 'd' })), rule(I('stochrsi', { period: 14, field: 'k' }), '>', V(75))),
      exitShort: grp('and', rule(I('stochrsi', { period: 14, field: 'k' }), '<', V(20))), risk: { stoploss: 0.025, rr: 2, canShort: true } }),
    'EMA trend follower with ADX filter (4h)': () => ({ version: 1, name: 'EMA trend ADX', timeframe: '4h',
      entryLong: grp('and', rule(I('ema', { period: 20 }), 'crosses_above', I('ema', { period: 50 })), rule(I('adx', { period: 14, field: 'adx' }), '>', V(20))),
      exitLong: grp('and', rule(I('ema', { period: 20 }), 'crosses_below', I('ema', { period: 50 }))), risk: { stoploss: 0.05, trailing: {} } }),
  };
  const blank = () => ({ version: 1, name: 'My strategy', timeframe: '1h', entryLong: grp('and', rule(I('rsi', { period: 14 }), '<', V(30))), exitLong: grp('and', rule(I('rsi', { period: 14 }), '>', V(60))), risk: { stoploss: 0.03, rr: 2 } });
  function setSpec(spec, id) {
    B.spec = JSON.parse(JSON.stringify(spec)); B.id = id || null;
    const r = B.spec.risk = B.spec.risk || {}; B.ui.tpMode = r.rr ? 'rr' : r.takeProfit ? 'pct' : 'none'; B.errors = [];
  }
  L.builderNew = () => setSpec(blank(), null);
  L.builderLoad = (spec, id) => setSpec(spec, id);

  // ── path helpers ("entryLong.rules.0.left") ──
  const seg = p => p.split('.').map(s => (/^\d+$/.test(s) ? +s : s));
  function at(path) { let o = B.spec; for (const s of seg(path)) o = o == null ? o : o[s]; return o; }
  function parentOf(path) { const s = seg(path); const last = s.pop(); let o = B.spec; for (const k of s) o = o[k]; return [o, last]; }
  const base = () => B.spec.timeframe;
  function tfOptions() { const b = L.TF_MS[base()]; return Object.keys(L.TF_MS).filter(t => L.TF_MS[t] > b && L.TF_MS[t] % b === 0); }

  // ── rendering ──
  function operand(o, path) {
    if (!o) return '';
    const isNum = 'value' in o, ind = o.ind, info = (L.status.indicators || {})[ind] || { params: [], fields: [], defaults: {} };
    let h = `<span class="lab-op"><select data-b="${path}" data-bt="opType" aria-label="Operand type"><option value="ind" ${!isNum ? 'selected' : ''}>indicator</option><option value="num" ${isNum ? 'selected' : ''}>number</option></select>`;
    if (isNum) h += `<input data-b="${path}.value" data-bt="num" type="number" step="any" value="${E(o.value)}" aria-label="Value">`;
    else {
      h += `<select data-b="${path}.ind" data-bt="ind" aria-label="Indicator">${Object.keys(IND_LABEL).map(k => `<option value="${k}" ${k === ind ? 'selected' : ''}>${IND_LABEL[k]}</option>`).join('')}</select>`;
      (info.params || []).forEach(p => { h += `<input data-b="${path}.${p}" data-bt="num" type="number" step="any" min="0" value="${E(o[p] ?? info.defaults[p])}" title="${p}" aria-label="${p}" ${p === 'std' ? '' : 'class="wide"'}><span class="tiny">${p === 'period' ? '' : p}</span>`; });
      if (SRC_IND.includes(ind)) h += `<select data-b="${path}.field" data-bt="str" aria-label="Price source">${PRICE_SRC.map(f => `<option ${((o.field ?? info.defaults.field ?? 'close') === f) ? 'selected' : ''}>${f}</option>`).join('')}</select>`;
      else if ((info.fields || []).length) h += `<select data-b="${path}.field" data-bt="str" aria-label="Output">${info.fields.map(f => `<option value="${f}" ${((o.field ?? info.defaults.field) === f) ? 'selected' : ''}>${FIELD_LABEL[f] || f}</option>`).join('')}</select>`;
      const opts = tfOptions();
      h += `<select data-b="${path}.tf" data-bt="tf" aria-label="Timeframe" title="Timeframe this indicator is calculated on"><option value="">on ${E(base())}</option>${opts.map(t => `<option value="${t}" ${o.tf === t ? 'selected' : ''}>on ${t}</option>`).join('')}</select>`;
      h += `<input data-b="${path}.ago" data-bt="num" type="number" min="0" step="1" value="${E(o.ago || 0)}" title="Bars ago (0 = now)" aria-label="Bars ago" style="width:48px"><span class="tiny">ago</span>`;
    }
    return h + '</span>';
  }
  function group(g, path, label, removable) {
    if (!g) return `<div style="margin:6px 0"><button class="lab-btn ghost sm" data-bact="addGroup" data-p="${path}">＋ ${E(label)}</button></div>`;
    const depth = path.split('.').length;
    return `<div class="lab-group ${g.op === 'or' ? 'or' : ''}"><div class="lab-group-head">${depth === 1 ? `<b style="color:var(--text)">${E(label)}</b> — match ` : 'match '}
      <select data-b="${path}.op" data-bt="str" aria-label="Match all or any"><option value="and" ${g.op === 'and' ? 'selected' : ''}>ALL of</option><option value="or" ${g.op === 'or' ? 'selected' : ''}>ANY of</option></select>
      <button class="lab-btn ghost sm" data-bact="addRule" data-p="${path}">＋ rule</button>${depth < 3 ? `<button class="lab-btn ghost sm" data-bact="addSub" data-p="${path}">＋ group</button>` : ''}${removable ? `<button class="lab-x" data-bact="remove" data-p="${path}" aria-label="Remove ${E(label)}" title="Remove">✕</button>` : ''}</div>
      ${g.rules.map((r, i) => r.rules ? group(r, `${path}.rules.${i}`, 'group', true) : `<div class="lab-rule">${operand(r.left, `${path}.rules.${i}.left`)}<select class="lab-cmp lab-in" style="min-height:34px" data-b="${path}.rules.${i}.cmp" data-bt="str" aria-label="Comparison">${Object.keys(CMP_LABEL).map(c => `<option value="${c}" ${r.cmp === c ? 'selected' : ''}>${CMP_LABEL[c]}</option>`).join('')}</select>${operand(r.right, `${path}.rules.${i}.right`)}<button class="lab-x" data-bact="remove" data-p="${path}.rules.${i}" aria-label="Remove rule">✕</button></div>`).join('') || '<div class="lab-dim" style="font-size:12px">No rules — add one.</div>'}</div>`;
  }
  const pctIn = (path, val, ph) => `<input class="lab-in" style="width:90px" type="number" step="0.1" min="0" data-b="${path}" data-bt="pct" value="${val == null ? '' : +(val * 100).toFixed(3)}" placeholder="${ph || ''}">`;

  // ── plain English ──
  function dOp(o) {
    if (!o) return '?'; if ('value' in o) return `<b>${E(o.value)}</b>`;
    const info = (L.status.indicators || {})[o.ind] || { params: [], defaults: {} }; const ps = (info.params || []).map(p => o[p] ?? info.defaults[p]).join(', ');
    const f = o.field && !SRC_IND.includes(o.ind) ? ` ${FIELD_LABEL[o.field] || o.field}` : (SRC_IND.includes(o.ind) && o.field && o.field !== 'close' && o.ind !== 'price' ? ` of ${o.field}` : (o.ind === 'price' ? ` (${o.field || 'close'})` : ''));
    return `<b>${E(IND_LABEL[o.ind] || o.ind)}${ps ? `(${E(ps)})` : ''}${E(f)}</b>${o.tf ? ` on ${E(o.tf)}` : ''}${o.ago ? ` ${E(o.ago)} bars ago` : ''}`;
  }
  function dGrp(g, top) { if (!g || !g.rules.length) return ''; const parts = g.rules.map(r => r.rules ? dGrp(r, false) : `${dOp(r.left)} ${CMP_LABEL[r.cmp] || r.cmp} ${dOp(r.right)}`).filter(Boolean); const j = parts.join(g.op === 'and' ? ' <i>and</i> ' : ' <i>or</i> '); return top || parts.length < 2 ? j : `(${j})`; }
  function summary() {
    const s = B.spec, r = s.risk || {}, p = [];
    p.push(`On the <b>${E(s.timeframe)}</b> chart:`);
    if (s.entryLong) p.push(`<b>Buy</b> when ${dGrp(s.entryLong, true) || '<span class="e">(no rules)</span>'}.`);
    if (s.exitLong) p.push(`<b>Close longs</b> when ${dGrp(s.exitLong, true)}.`);
    if (r.canShort && s.entryShort) p.push(`<b>Sell short</b> when ${dGrp(s.entryShort, true)}.`);
    if (r.canShort && s.exitShort) p.push(`<b>Close shorts</b> when ${dGrp(s.exitShort, true)}.`);
    const rk = []; if (r.stoploss) rk.push(`stop-loss <b>${+(r.stoploss * 100).toFixed(2)}%</b>`);
    if (r.rr && r.stoploss) rk.push(`take-profit <b>${+(r.stoploss * r.rr * 100).toFixed(2)}%</b> (reward:risk <b>${r.rr}:1</b> — risk ${+(r.stoploss * 100).toFixed(2)} to make ${+(r.stoploss * r.rr * 100).toFixed(2)})`); else if (r.takeProfit) rk.push(`take-profit <b>${+(r.takeProfit * 100).toFixed(2)}%</b>`);
    if (r.trailing) rk.push(`trailing stop${r.trailing.positive ? ` (${+(r.trailing.positive * 100).toFixed(2)}% once up ${+((r.trailing.offset || 0) * 100).toFixed(2)}%)` : ''}`); if (r.timeExitBars) rk.push(`time exit after <b>${r.timeExitBars}</b> bars`);
    p.push(rk.length ? `Risk: ${rk.join(', ')}.` : '<span class="e">No stop-loss set — a single bad trade can be very large.</span>');
    p.push('<span class="lab-dim">Trades enter on the <i>next</i> candle open after a signal.</span>');
    return p.join('<br>');
  }

  L.renderBuilder = function (el) {
    if (!B.spec) L.builderNew();
    const s = B.spec, r = s.risk, tfs = Object.keys(L.TF_MS);
    el.innerHTML = `
      <div class="lab-card"><h3>Visual strategy builder <span class="lab-sub">tested directly — no Python file is created</span></h3>
        <div class="lab-row">
          <div class="lab-field" style="flex:1;min-width:200px"><label for="bName">Name</label><input id="bName" data-b="name" data-bt="str" value="${E(s.name)}" maxlength="60"></div>
          <div class="lab-field"><label for="bTf">Chart timeframe</label><select id="bTf" data-b="timeframe" data-bt="basetf">${tfs.map(t => `<option ${t === s.timeframe ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
          <div class="lab-field"><label for="bTpl">Start from template</label><select id="bTpl" data-bact-change="tpl"><option value="">choose…</option>${Object.keys(TEMPLATES).map(t => `<option>${E(t)}</option>`).join('')}</select></div>
        </div>
        <div class="lab-note">Use a fast chart (e.g. 15m) for entries and add slower timeframes (1h, 4h) on individual indicators for your trend/placement checks. Higher-timeframe values only count once that candle has <b>closed</b>, so there is no peeking.</div></div>
      <div class="lab-builder"><div>
        <div class="lab-card"><h3>Entries and exits</h3>
          ${group(s.entryLong, 'entryLong', 'Enter long (buy)', false)}
          ${group(s.exitLong, 'exitLong', 'Exit long (optional) — add exit rules', true)}
          <label style="display:flex;gap:8px;align-items:center;font-size:13px;margin:12px 0 4px;cursor:pointer"><input type="checkbox" data-b="risk.canShort" data-bt="bool" ${r.canShort ? 'checked' : ''}> Also trade <b>short</b> (perpetuals)</label>
          ${r.canShort ? group(s.entryShort, 'entryShort', 'Enter short (sell)', false) + group(s.exitShort, 'exitShort', 'Exit short (optional) — add exit rules', true) : ''}</div>
        <div class="lab-card"><h3>Risk and exits</h3>
          <div class="lab-row"><div class="lab-field"><label for="bSl">Stop-loss % (price move)</label>${pctIn('risk.stoploss', r.stoploss, 'e.g. 3').replace('<input', '<input id="bSl"')}</div>
            <div class="lab-field"><label>Take-profit</label><div class="lab-chips"><button class="lab-chip ${B.ui.tpMode === 'none' ? 'on' : ''}" data-bact="tp" data-m="none">none</button><button class="lab-chip ${B.ui.tpMode === 'rr' ? 'on' : ''}" data-bact="tp" data-m="rr">reward : risk</button><button class="lab-chip ${B.ui.tpMode === 'pct' ? 'on' : ''}" data-bact="tp" data-m="pct">fixed %</button></div></div>
            ${B.ui.tpMode === 'rr' ? `<div class="lab-field"><label for="bRr">Reward : risk (×)</label><input id="bRr" class="lab-in" style="width:90px" type="number" step="0.1" min="0.1" data-b="risk.rr" data-bt="num" value="${E(r.rr ?? 2)}"></div><div class="lab-field"><label>Presets</label><div class="lab-chips">${[1, 1.5, 2, 3].map(x => `<button class="lab-chip ${+r.rr === x ? 'on' : ''}" data-bact="rr" data-v="${x}">${x}:1</button>`).join('')}</div></div>` : ''}
            ${B.ui.tpMode === 'pct' ? `<div class="lab-field"><label for="bTp">Take-profit %</label>${pctIn('risk.takeProfit', r.takeProfit, 'e.g. 6').replace('<input', '<input id="bTp"')}</div>` : ''}
            <div class="lab-field"><label for="bTx">Time exit (bars)</label><input id="bTx" class="lab-in" style="width:90px" type="number" min="0" step="1" data-b="risk.timeExitBars" data-bt="num" value="${E(r.timeExitBars || '')}" placeholder="off"></div></div>
          <label style="display:flex;gap:8px;align-items:center;font-size:13px;cursor:pointer"><input type="checkbox" data-b="risk.trailing" data-bt="trail" ${r.trailing ? 'checked' : ''}> Trailing stop</label>
          ${r.trailing ? `<div class="lab-row" style="margin-top:8px"><div class="lab-field"><label for="bTrP">Trail distance %</label>${pctIn('risk.trailing.positive', r.trailing.positive, 'uses stop-loss').replace('<input', '<input id="bTrP"')}</div><div class="lab-field"><label for="bTrO">Starts after profit %</label>${pctIn('risk.trailing.offset', r.trailing.offset, '0').replace('<input', '<input id="bTrO"')}</div></div>` : ''}</div>
      </div>
      <div class="lab-sticky"><div class="lab-card"><h3>In plain English</h3><div class="lab-summary" id="bSummary">${summary()}</div><ul class="lab-errs" id="bErrors" role="alert"></ul></div>
        <div class="lab-row"><button class="lab-btn" data-bact="save" ${B.busy ? 'disabled' : ''}>Save strategy</button><button class="lab-btn ghost" data-bact="saveTest" ${B.busy ? 'disabled' : ''}>Save &amp; test →</button></div>
        <div class="lab-row"><button class="lab-btn ghost sm" data-bact="export">Export .json</button><button class="lab-btn ghost sm" data-bact="cancel">Cancel</button></div></div></div>`;
    validate();
  };
  let vTimer = null;
  function validate() { clearTimeout(vTimer); vTimer = setTimeout(async () => { try { const r = await L.api('POST', '/strategies/validate', { spec: B.spec }); B.errors = r.errors; const el = document.getElementById('bErrors'); if (el) el.innerHTML = r.errors.map(e => `<li>⚠ ${E(e)}</li>`).join(''); } catch (e) {} }, 150); }
  const rerender = () => { const el = document.getElementById('labView'); if (el && L.view === 'builder') { const y = window.scrollY; L.renderBuilder(el); window.scrollTo(0, y); } };

  // ── editing ──
  function defaultOperand(ind) { const info = L.status.indicators[ind] || { defaults: {} }; const o = { ind }; Object.entries(info.defaults).forEach(([k, v]) => { o[k] = v; }); return o; }
  document.addEventListener('change', ev => {
    const t = ev.target; if (!t.closest || !t.closest('#labRoot') || L.view !== 'builder') return;
    if (t.dataset.bactChange === 'tpl') { const f = TEMPLATES[t.value]; if (f) { setSpec(f(), B.id); rerender(); } return; }
    const path = t.dataset.b; if (!path) return; const bt = t.dataset.bt;
    if (bt === 'opType') { const [o, k] = parentOf(path); o[k] = t.value === 'num' ? V(30) : defaultOperand('rsi'); }
    else if (bt === 'ind') { const opPath = path.split('.').slice(0, -1).join('.'), cur = at(opPath), n = defaultOperand(t.value); if (cur.tf) n.tf = cur.tf; if (cur.ago) n.ago = cur.ago; const [po, pk] = parentOf(opPath); po[pk] = n; }
    else if (bt === 'basetf') { B.spec.timeframe = t.value; const fix = g => { if (!g) return; if (g.rules) return g.rules.forEach(fix); [g.left, g.right].forEach(o => { if (o && o.tf && !tfOptions().includes(o.tf)) delete o.tf; }); }; ['entryLong', 'exitLong', 'entryShort', 'exitShort'].forEach(k => fix(B.spec[k])); }
    else if (bt === 'tf') { const [o, k] = parentOf(path); if (t.value) o[k] = t.value; else delete o[k]; }
    else if (bt === 'bool') { const [o, k] = parentOf(path); o[k] = t.checked; if (k === 'canShort' && t.checked && !B.spec.entryShort) B.spec.entryShort = grp('and', rule(I('rsi', { period: 14 }), '>', V(70))); }
    else if (bt === 'trail') { B.spec.risk.trailing = t.checked ? {} : undefined; if (!t.checked) delete B.spec.risk.trailing; }
    else if (bt === 'pct') { const [o, k] = parentOf(path); if (t.value === '') delete o[k]; else o[k] = +t.value / 100; }
    else if (bt === 'num') { const [o, k] = parentOf(path); if (t.value === '') { if (k === 'timeExitBars' || k === 'ago') delete o[k]; else return; } else o[k] = +t.value; }
    else { const [o, k] = parentOf(path); o[k] = t.value; }
    if (B.spec.risk && B.spec.risk.timeExitBars === 0) delete B.spec.risk.timeExitBars;
    rerender();
  });
  document.addEventListener('click', async ev => {
    const t = ev.target.closest('[data-bact]'); if (!t || !t.closest('#labRoot') || L.view !== 'builder') return; const a = t.dataset.bact, p = t.dataset.p;
    if (a === 'addRule') { at(p).rules.push(rule(I('rsi', { period: 14 }), '<', V(30))); }
    else if (a === 'addSub') { at(p).rules.push(grp('or', rule(I('rsi', { period: 14 }), '<', V(30)))); }
    else if (a === 'addGroup') { B.spec[p] = grp('and', rule(I('rsi', { period: 14 }), p.startsWith('exit') ? '>' : '<', V(p.startsWith('exit') ? 60 : 30))); }
    else if (a === 'remove') { const [o, k] = parentOf(p); if (Array.isArray(o)) o.splice(k, 1); else o[k] = null; if (/^(entryShort|exitShort|exitLong)$/.test(p)) delete B.spec[p]; }
    else if (a === 'tp') { const m = t.dataset.m, r = B.spec.risk; B.ui.tpMode = m; delete r.rr; delete r.takeProfit; if (m === 'rr') r.rr = 2; if (m === 'pct') r.takeProfit = 0.06; }
    else if (a === 'rr') { B.spec.risk.rr = +t.dataset.v; }
    else if (a === 'export') { const blob = new Blob([JSON.stringify(B.spec, null, 2)], { type: 'application/json' }), u = URL.createObjectURL(blob), l = document.createElement('a'); l.href = u; l.download = (B.spec.name || 'strategy').replace(/[^\w-]+/g, '_') + '.json'; l.click(); URL.revokeObjectURL(u); return; }
    else if (a === 'cancel') { return L.go('strategies'); }
    else if (a === 'save' || a === 'saveTest') {
      B.busy = true; rerender();
      try { const r = await L.api('POST', '/strategies/visual', { spec: B.spec, id: B.id }); B.id = r.strategy.id; await L.refresh(['strategies']); L.sel.add(r.strategy.id); L.save(); L.toast('Strategy saved.'); B.busy = false; return L.go(a === 'saveTest' ? 'test' : 'strategies'); }
      catch (e) { B.busy = false; L.toast((e.body && e.body.validation ? e.body.validation.join(' ') : e.message), true); rerender(); } return;
    }
    rerender();
  });
})();
