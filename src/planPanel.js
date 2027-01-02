/**
 * planPanel.js — approval cards for the entry planner (Phase 3).
 *
 * The server owns every plan and state change. This panel only renders the
 * card, lets the operator create / edit / approve / reject, and polls
 * /api/plans so a Telegram decision is reflected in the browser too.
 */
(function () {
  let _plans = [];
  let _selectedId = null;
  let _editing = false;
  let _showNew = false;
  let _busy = false;
  let _pollTimer = null;
  let _tickTimer = null;
  let _lastError = '';
  const _previewRefreshing = new Set();

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fmt(v, dp = 6) {
    if (v == null || v === '') return '—';
    const n = Number(v);
    if (!Number.isFinite(n)) return String(v);
    const p = Math.pow(10, dp);
    return String(Math.round(n * p) / p);
  }
  function num(v) {
    if (v === '' || v == null) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  function fmtTime(ts) {
    if (!ts) return '—';
    try { return new Date(ts).toLocaleTimeString(); } catch (_) { return String(ts); }
  }
  function statusColor(s) {
    if (s === 'pending') return 'var(--amber)';
    if (s === 'filled') return 'var(--green)';
    if (s === 'sent' || s === 'approving') return 'var(--blue, #60a5fa)';
    if (s === 'failed' || s === 'rejected' || s === 'expired') return 'var(--red)';
    if (s === 'recorded_shadow' || s === 'recorded_paper') return 'var(--amber)'; // no exchange order
    return 'var(--muted)';
  }

  async function planApi(path, opts = {}) {
    const headers = Object.assign({}, opts.headers || {}, opts.method && opts.method !== 'GET' ? { 'X-Nexus-Settings': '1', 'Content-Type': 'application/json' } : {});
    const r = await fetch(path, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    let j = {};
    try { j = await r.json(); } catch (_) {}
    if (!r.ok || j.ok === false) {
      const err = new Error(j.error || `HTTP ${r.status}`);
      err.status = r.status;
      err.body = j;
      throw err;
    }
    return j;
  }

  function selected() { return _plans.find(p => p.id === _selectedId) || null; }

  function renderCountdown() {
    const el = document.getElementById('planCountdown');
    const p = selected();
    if (!el || !p) return;
    if (p.status !== 'pending') { el.textContent = ''; return; }
    const ms = Number(p.expiresAt) - Date.now();
    el.textContent = ms <= 0 ? 'expired' : `expires in ${Math.ceil(ms / 1000)}s`;
  }

  function planSummary(p) {
    const side = String(p.side || '').toUpperCase();
    const active = p.id === _selectedId;
    const pvOk = !!(p.enginePreview && p.enginePreview.ok);
    const qty = pvOk ? p.enginePreview.qty : p.qty;
    const riskPct = pvOk && p.enginePreview.risk_pct != null ? p.enginePreview.risk_pct : p.riskPct;
    return `<div onclick="planSelect('${esc(p.id)}')" style="cursor:pointer;padding:8px 10px;border:1px solid ${active ? 'var(--amber)' : 'var(--border2)'};border-radius:6px;margin-bottom:6px;background:${active ? 'rgba(245,166,35,.08)' : 'transparent'};">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <strong style="font-family:var(--mono);font-size:12px;">${esc(p.symbol)} · ${esc(side)}</strong>
        <span class="badge" style="color:${statusColor(p.status)};font-size:9px;">${esc(String(p.status || '').toUpperCase())}</span>
        <span style="margin-left:auto;font-family:var(--mono);font-size:10px;color:var(--muted);">${esc(fmtTime(p.createdAt))}</span>
      </div>
      <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:3px;">entry ${esc(fmt(p.entryPrice))} · stop ${esc(fmt(p.stop))} · ${pvOk ? 'engine' : 'planner'} qty ${esc(fmt(qty, 8))} · risk ${esc(fmt(riskPct, 2))}%</div>
      ${p.status === 'pending' ? `<div class="plan-cd" data-exp="${esc(p.expiresAt)}" style="font-family:var(--mono);font-size:9px;color:var(--amber);margin-top:2px;"></div>` : ''}
    </div>`;
  }

  function renderPlanList() {
    const el = document.getElementById('planList');
    if (!el) return;
    if (!_plans.length) {
      el.innerHTML = '<div style="font-family:var(--mono);font-size:11px;color:var(--muted);padding:8px;">No plans yet. Create one above or wait for a signal.</div>';
      return;
    }
    el.innerHTML = _plans.map(planSummary).join('');
  }

  function renderNewForm() {
    const el = document.getElementById('planNewWrap');
    if (!el) return;
    el.style.display = _showNew ? 'block' : 'none';
    if (!_showNew || el.dataset.built) return;
    el.dataset.built = '1';
    el.innerHTML = `<div class="card" style="padding:12px;margin-bottom:10px;">
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;">
        <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Symbol<br><input class="inp" id="planNewSymbol" placeholder="BTCUSDT" style="width:120px;"/></label>
        <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Side<br><select class="inp" id="planNewSide"><option value="long">Long</option><option value="short">Short</option></select></label>
        <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Timeframe<br><select class="inp" id="planNewTf">${['1m','5m','15m','30m','1h','4h','1d'].map(t => `<option ${t === '1h' ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
        <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Source<br><input class="inp" id="planNewSource" value="trade-signals" style="width:120px;"/></label>
        <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Equity<br><input class="inp" id="planNewEquity" type="number" value="1000" style="width:90px;"/></label>
        <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Risk %<br><input class="inp" id="planNewRisk" type="number" step="0.05" value="0.25" style="width:80px;"/></label>
        <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Leverage<br><input class="inp" id="planNewLev" type="number" step="0.5" value="2" style="width:70px;"/></label>
        <button class="btn-sm" onclick="planCreateNew()">Calculate plan</button>
      </div>
      <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:6px;">Uses server-cached Binance 1h/selected-timeframe candles. The plan is only a proposal — never an order.</div>
    </div>`;
  }

  function targetRow(t) {
    return `<span class="badge" style="font-family:var(--mono);font-size:10px;">${esc(t.label)}${t.price != null ? ' ' + esc(fmt(t.price)) : ' runner'} · ${esc(t.pct)}%${t.r != null ? ' · ' + esc(fmt(t.r, 2)) + 'R' : ''}</span>`;
  }

  function renderPlanCard() {
    const el = document.getElementById('planCard');
    if (!el) return;
    const p = selected();
    if (!p) { el.innerHTML = '<div style="font-family:var(--mono);font-size:11px;color:var(--muted);">Select a plan to see its approval card.</div>'; return; }
    const side = String(p.side || '').toUpperCase();
    const pending = p.status === 'pending';
    const targets = (p.targets || []).map(targetRow).join(' ');
    const canEdit = pending && !_busy;
    const actionLog = Array.isArray(p.actionLog) ? p.actionLog.slice(-5).reverse() : [];
    const logs = actionLog.map(a => `<div style="font-family:var(--mono);font-size:9px;color:var(--muted);">${esc(fmtTime(a.at))} · ${esc(a.action)}${a.source ? ' (' + esc(a.source) + ')' : ''}${a.engineStatus ? ' → ' + esc(a.engineStatus) : ''}${a.error ? ' · ' + esc(a.error) : ''}</div>`).join('');
    const pv = p.enginePreview;
    const pvOk = !!(pv && pv.ok);
    const pvUnavailable = pv && !pv.ok && ['preview_unavailable', 'engine_offline', 'engine_not_configured', 'engine_http'].includes(String(pv.code || ''));
    const qtyShown = pvOk && pv.qty != null ? pv.qty : p.qty;
    const qtyLabel = pvOk ? 'QTY · ENGINE' : 'QTY · PLANNER';
    const notionalShown = pvOk && pv.notional_usd != null ? pv.notional_usd : p.positionValue;
    const levShown = pvOk && pv.leverage != null ? pv.leverage : p.leverage;
    const riskUsdShown = pvOk && pv.risk_usd != null ? pv.risk_usd : p.moneyLostIfStop;
    const riskPctShown = pvOk && pv.risk_pct != null ? pv.risk_pct : p.riskPct;
    const enginePreviewHtml = pv
      ? (pvOk
        ? `<div style="font-family:var(--mono);font-size:10px;color:var(--green);margin-bottom:8px;">ENGINE PREVIEW · mode ${esc(String(pv.mode || '').toUpperCase())} · qty ${esc(fmt(pv.qty, 8))} · notional ${esc(fmt(pv.notional_usd, 2))} · risk ${esc(fmt(pv.risk_usd, 2))} (${esc(fmt(pv.risk_pct, 2))}%) · lev ${esc(fmt(pv.leverage, 2))}x · equity ${esc(fmt(pv.equity, 2))}${pv.will_send === false ? ' · NO ORDER (shadow/paper)' : ' · will send order'}</div>`
        : `<div style="font-family:var(--mono);font-size:10px;color:${pvUnavailable ? 'var(--amber)' : 'var(--red)'};margin-bottom:8px;">${pvUnavailable ? 'ENGINE PREVIEW UNAVAILABLE' : 'ENGINE WOULD REJECT'} · ${esc(String(pv.mode || '').toUpperCase())}${pvUnavailable ? '' : ' · ' + esc(pv.code || 'rejected')} — ${esc(pv.reason || pv.error || '')}${pv.will_send === false ? ' · NO ORDER (shadow/paper)' : ''}</div>`)
      : `<div style="font-family:var(--mono);font-size:10px;color:var(--amber);margin-bottom:8px;">ENGINE PREVIEW loading… (planner numbers shown until the engine responds)</div>`;

    el.innerHTML = `
      <div class="card" style="padding:14px;">
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:8px;">
          <strong style="font-family:var(--mono);font-size:14px;">${esc(p.symbol)} · ${esc(side)}</strong>
          <span class="badge" style="color:${statusColor(p.status)};">${esc(String(p.status || '').toUpperCase())}</span>
          <span id="planCountdown" style="font-family:var(--mono);font-size:10px;color:var(--amber);"></span>
          <span style="margin-left:auto;font-family:var(--mono);font-size:10px;color:var(--muted);">${esc(p.source || 'manual')}${p.timeframe ? ' · ' + esc(p.timeframe) : ''} · ${esc(p.id)}</span>
        </div>
        ${(p.reasons && p.reasons.length) ? `<div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-bottom:8px;">${p.reasons.slice(0, 5).map(r => '• ' + esc(r)).join('<br>')}</div>` : ''}
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin-bottom:10px;">
          <div><div style="font-family:var(--mono);font-size:9px;color:var(--muted);">ENTRY (${esc(p.entry?.type || 'market')})</div><div style="font-family:var(--mono);font-size:13px;">${esc(fmt(p.entryPrice))}</div></div>
          <div><div style="font-family:var(--mono);font-size:9px;color:var(--muted);">STOP</div><div style="font-family:var(--mono);font-size:13px;color:var(--red);">${esc(fmt(p.stop))}</div></div>
          <div><div style="font-family:var(--mono);font-size:9px;color:var(--muted);">R</div><div style="font-family:var(--mono);font-size:13px;">${esc(fmt(p.rValue))}</div></div>
          <div><div style="font-family:var(--mono);font-size:9px;color:var(--muted);">${esc(qtyLabel)}</div><div style="font-family:var(--mono);font-size:13px;">${esc(fmt(qtyShown, 8))}</div></div>
          <div><div style="font-family:var(--mono);font-size:9px;color:var(--muted);">${pvOk ? 'NOTIONAL · ENGINE' : 'POSITION VALUE · PLANNER'}</div><div style="font-family:var(--mono);font-size:13px;">${esc(fmt(notionalShown, 2))}</div></div>
          <div><div style="font-family:var(--mono);font-size:9px;color:var(--muted);">${pvOk ? 'LEVERAGE · ENGINE' : 'LEVERAGE / MARGIN'}</div><div style="font-family:var(--mono);font-size:13px;">${esc(fmt(levShown, 2))}x${pvOk ? '' : ' · ' + esc(fmt(p.margin, 2))}</div></div>
          <div><div style="font-family:var(--mono);font-size:9px;color:var(--muted);">EST. LIQUIDATION</div><div style="font-family:var(--mono);font-size:13px;">${esc(fmt(p.estimatedLiquidation))}</div></div>
          <div><div style="font-family:var(--mono);font-size:9px;color:var(--muted);">BALANCE</div><div style="font-family:var(--mono);font-size:13px;">${esc(fmt(p.balance, 2))}</div></div>
          <div><div style="font-family:var(--mono);font-size:9px;color:var(--muted);">${pvOk ? 'ENGINE RISK' : 'LOST IF STOP HIT · PLANNER'}</div><div style="font-family:var(--mono);font-size:13px;color:var(--red);">${esc(fmt(riskUsdShown, 2))}</div></div>
          <div><div style="font-family:var(--mono);font-size:9px;color:var(--muted);">${pvOk ? 'ENGINE RISK %' : 'RISK / COSTS · PLANNER'}</div><div style="font-family:var(--mono);font-size:13px;">${esc(fmt(riskPctShown, 2))}%${pvOk ? '' : ' · ' + esc(fmt(p.costR, 3)) + 'R'}</div></div>
        </div>
        ${enginePreviewHtml}
        ${p.submittedQty != null ? `<div style="font-family:var(--mono);font-size:10px;color:var(--green);margin-bottom:8px;">Engine submitted qty: ${esc(fmt(p.submittedQty, 8))}</div>` : ''}
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">${targets || '<span style="font-family:var(--mono);font-size:10px;color:var(--muted);">No targets</span>'}</div>
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-bottom:8px;">Trail: <strong style="color:${p.trailEnabled ? 'var(--green)' : 'var(--muted)'};">${p.trailEnabled ? 'ON · ' + esc(p.trail?.mode || 'atr') + ' ' + esc(fmt(p.trail?.atrMult, 2)) + '×ATR' : 'OFF · single TP'}</strong> · Split: ${esc((p.split || []).join(' / '))}</div>
        ${(p.warnings && p.warnings.length) ? `<div style="font-family:var(--mono);font-size:10px;color:var(--amber);margin-bottom:8px;">⚠ ${p.warnings.map(esc).join('; ')}</div>` : ''}
        ${p.error ? `<div style="font-family:var(--mono);font-size:10px;color:var(--red);margin-bottom:8px;">${esc(p.error)}</div>` : ''}
        ${p.engineReason ? `<div style="font-family:var(--mono);font-size:10px;color:var(--red);margin-bottom:8px;">Engine: ${esc(p.engineReason)}</div>` : ''}
        <div id="planEditWrap" style="display:${_editing ? 'block' : 'none'};border-top:1px solid var(--border2);padding-top:10px;margin-bottom:10px;"></div>
        ${_editing ? '' : `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <button class="btn-sm" ${canEdit ? '' : 'disabled'} onclick="planApprove('${esc(p.id)}')">✅ Approve</button>
          <button class="btn-sm" ${canEdit ? '' : 'disabled'} onclick="planStartEdit('${esc(p.id)}')">✏️ Edit</button>
          <button class="btn-sm" ${canEdit ? '' : 'disabled'} onclick="planReject('${esc(p.id)}')">❌ Reject</button>
        </div>`}
        <div style="font-family:var(--mono);font-size:9px;color:var(--muted);">Created ${esc(fmtTime(p.createdAt))} · expires ${esc(fmtTime(p.expiresAt))}${p.telegramMessageId != null ? ' · Telegram #' + esc(p.telegramMessageId) : ''}</div>
        ${logs ? `<div style="margin-top:6px;border-top:1px solid var(--border2);padding-top:6px;">${logs}</div>` : ''}
      </div>`;
    if (_editing) renderEditForm(p);
    renderCountdown();
    maybeRefreshPreview();
  }

  function maybeRefreshPreview() {
    const p = selected();
    if (!p || p.status !== 'pending') return;
    const pv = p.enginePreview;
    const fresh = pv && pv.fetchedAt && (Date.now() - Number(pv.fetchedAt) < 15000);
    if (fresh || _previewRefreshing.has(p.id)) return;
    _previewRefreshing.add(p.id);
    planApi(`/api/plans/${encodeURIComponent(p.id)}/preview`, { method: 'POST', body: {} })
      .then(() => loadPlans(true))
      .then(() => { if (!_editing && selected()?.id === p.id) renderPlanCard(); })
      .catch(() => {})
      .finally(() => _previewRefreshing.delete(p.id));
  }

  function renderEditForm(p) {
    const el = document.getElementById('planEditWrap');
    if (!el) return;
    const trail = !!p.trailEnabled;
    const tp1 = p.targets?.[0]?.price ?? '';
    const tp2 = p.targets?.[1]?.price ?? '';
    el.innerHTML = `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;">
      <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Entry price<br><input class="inp" id="planEditEntry" type="number" step="any" value="${esc(p.entryPrice)}" style="width:110px;"/></label>
      <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Stop<br><input class="inp" id="planEditStop" type="number" step="any" value="${esc(p.stop)}" style="width:110px;"/></label>
      <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Risk %<br><input class="inp" id="planEditRisk" type="number" step="0.05" value="${esc(p.riskPct)}" style="width:80px;"/></label>
      <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Leverage<br><input class="inp" id="planEditLev" type="number" step="0.5" value="${esc(p.leverage)}" style="width:70px;"/></label>
      <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Trail<br><input type="checkbox" id="planEditTrail" ${trail ? 'checked' : ''} onchange="planToggleEditTrail()"/></label>
    </div>
    <div id="planEditTargets" style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-top:8px;">
      ${trail
        ? `<label style="font-family:var(--mono);font-size:10px;color:var(--muted);">TP1<br><input class="inp" id="planEditTp1" type="number" step="any" value="${esc(tp1)}" style="width:110px;"/></label>
           <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">TP2<br><input class="inp" id="planEditTp2" type="number" step="any" value="${esc(tp2)}" style="width:110px;"/></label>
           <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Split %<br><input class="inp" id="planEditSplit" value="${esc((p.split || [40, 30, 30]).join(','))}" style="width:110px;"/></label>`
        : `<label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Take profit<br><input class="inp" id="planEditTp1" type="number" step="any" value="${esc(p.targets?.[0]?.price ?? '')}" style="width:110px;"/></label>`}
    </div>
    <div style="display:flex;gap:8px;margin-top:10px;">
      <button class="btn-sm" onclick="planSaveEdit('${esc(p.id)}')">💾 Save & recalculate</button>
      <button class="btn-sm" onclick="planCancelEdit()">Cancel</button>
    </div>
    <div id="planEditError" style="font-family:var(--mono);font-size:10px;color:var(--red);margin-top:6px;"></div>`;
  }

  function planToggleEditTrail() {
    const p = selected();
    const cb = document.getElementById('planEditTrail');
    if (!p || !cb) return;
    const t = document.getElementById('planEditTargets');
    if (!t) return;
    if (cb.checked) {
      t.innerHTML = `<label style="font-family:var(--mono);font-size:10px;color:var(--muted);">TP1<br><input class="inp" id="planEditTp1" type="number" step="any" value="${esc(p.targets?.[0]?.price ?? '')}" style="width:110px;"/></label>
        <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">TP2<br><input class="inp" id="planEditTp2" type="number" step="any" value="${esc(p.targets?.[1]?.price ?? '')}" style="width:110px;"/></label>
        <label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Split %<br><input class="inp" id="planEditSplit" value="${esc((p.split || [40, 30, 30]).join(','))}" style="width:110px;"/></label>`;
    } else {
      t.innerHTML = `<label style="font-family:var(--mono);font-size:10px;color:var(--muted);">Take profit<br><input class="inp" id="planEditTp1" type="number" step="any" value="${esc(p.targets?.[0]?.price ?? '')}" style="width:110px;"/></label>`;
    }
  }

  function planStartEdit(id) {
    _selectedId = id;
    _editing = true;
    renderPlanCard();
    renderPlanList();
  }
  function planCancelEdit() { _editing = false; renderPlanCard(); }

  async function planSaveEdit(id) {
    const p = selected();
    if (!p) return;
    const errEl = document.getElementById('planEditError');
    const trail = !!document.getElementById('planEditTrail')?.checked;
    const patch = {
      entryPrice: num(document.getElementById('planEditEntry')?.value),
      stop: num(document.getElementById('planEditStop')?.value),
      riskPct: num(document.getElementById('planEditRisk')?.value),
      leverage: num(document.getElementById('planEditLev')?.value),
      trailEnabled: trail,
    };
    if (trail) {
      const tp1 = num(document.getElementById('planEditTp1')?.value);
      const tp2 = num(document.getElementById('planEditTp2')?.value);
      const splitRaw = document.getElementById('planEditSplit')?.value || '';
      const split = splitRaw.split(',').map(s => Number(s.trim())).filter(x => Number.isFinite(x));
      if (tp1 !== undefined) patch.tp1Price = tp1;
      if (tp2 !== undefined) patch.tp2Price = tp2;
      if (split.length) patch.split = split;
    } else {
      const tp = num(document.getElementById('planEditTp1')?.value);
      if (tp !== undefined) patch.takeProfitPrice = tp;
    }
    _busy = true;
    try {
      const out = await planApi(`/api/plans/${encodeURIComponent(id)}`, {
        method: 'PATCH', body: { patch, settings: { equity: p.balance, riskPct: patch.riskPct } },
      });
      _editing = false;
      await loadPlans(true);
      if (errEl) errEl.textContent = '';
      return out;
    } catch (e) {
      if (errEl) errEl.textContent = e.message;
    } finally {
      _busy = false;
      renderPlanCard();
    }
  }

  async function planApprove(id) {
    if (_busy) return;
    _busy = true;
    renderPlanCard();
    try {
      let out;
      try {
        out = await planApi(`/api/approve/${encodeURIComponent(id)}`, { method: 'POST', body: { source: 'dashboard' } });
      } catch (e) {
        const b = e.body || {};
        if (b.code === 'price_moved' && b.needsConfirm) {
          const ok = window.confirm(`Price moved ${b.movedR}R (limit ${b.thresholdR}R).\nEntry ${fmt(b.entry)}, now ${fmt(b.price)}.\n\nSend this plan anyway?`);
          if (!ok) { _busy = false; await loadPlans(true); renderPlanCard(); return; }
          out = await planApi(`/api/approve/${encodeURIComponent(id)}`, { method: 'POST', body: { source: 'dashboard', confirmPriceMove: true } });
        } else {
          throw e;
        }
      }
      _lastError = '';
      await loadPlans(true);
      return out;
    } catch (e) {
      _lastError = e.message;
      alert('Approve failed: ' + e.message);
      await loadPlans(true).catch(() => {});
    } finally {
      _busy = false;
      renderPlanCard();
    }
  }

  async function planReject(id) {
    if (_busy) return;
    if (!window.confirm('Reject this plan? No order will be sent.')) return;
    _busy = true;
    renderPlanCard();
    try {
      await planApi(`/api/reject/${encodeURIComponent(id)}`, { method: 'POST', body: { source: 'dashboard' } });
      await loadPlans(true);
    } catch (e) {
      alert('Reject failed: ' + e.message);
      await loadPlans(true).catch(() => {});
    } finally {
      _busy = false;
      renderPlanCard();
    }
  }

  async function planCreateNew() {
    const symbol = (document.getElementById('planNewSymbol')?.value || '').trim().toUpperCase();
    if (!symbol) return alert('Enter a symbol, e.g. BTCUSDT');
    const body = {
      symbol,
      side: document.getElementById('planNewSide')?.value || 'long',
      source: (document.getElementById('planNewSource')?.value || 'trade-signals').trim(),
      timeframe: document.getElementById('planNewTf')?.value || '1h',
      equity: num(document.getElementById('planNewEquity')?.value) ?? 1000,
      riskPct: num(document.getElementById('planNewRisk')?.value) ?? 0.25,
      leverage: num(document.getElementById('planNewLev')?.value) ?? 2,
    };
    _busy = true;
    renderPlanCard();
    try {
      const out = await planApi('/api/plans', { method: 'POST', body });
      _selectedId = out.plan?.id || _selectedId;
      _showNew = false;
      renderNewForm();
      await loadPlans(true);
      if (out.plan) planSelect(out.plan.id);
    } catch (e) {
      alert('Could not calculate plan: ' + e.message);
    } finally {
      _busy = false;
      renderPlanCard();
    }
  }

  function planSelect(id) {
    _selectedId = id;
    _editing = false;
    renderPlanList();
    renderPlanCard();
  }

  function planToggleNew() {
    _showNew = !_showNew;
    renderNewForm();
  }

  function builtShell() {
    const el = document.getElementById('planPanel');
    if (!el || el.dataset.built) return;
    el.dataset.built = '1';
    el.innerHTML = `
      <div class="card" style="padding:14px;margin-bottom:14px;">
        <div class="card-hdr" style="padding:0 0 10px;">
          <span class="card-title">Entry Planner — Approval Cards</span>
          <div style="display:flex;gap:8px;margin-left:auto;">
            <button class="btn-sm" onclick="planToggleNew()">＋ New plan</button>
            <button class="btn-sm" onclick="renderPlanPanel(true)">⟳ Refresh</button>
          </div>
        </div>
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-bottom:8px;">Plans never place orders. Only Approve sends the plan to the Rust engine; Telegram cards work with the browser closed (owner only).</div>
        <div id="planNewWrap" style="display:none;"></div>
        <div style="display:grid;grid-template-columns:minmax(220px,1fr) minmax(320px,2fr);gap:12px;align-items:start;">
          <div id="planList" class="scroll-area" style="max-height:520px;"></div>
          <div id="planCard"></div>
        </div>
      </div>`;
  }

  async function loadPlans(keepSelection = false) {
    try {
      const out = await planApi('/api/plans?limit=100');
      _plans = out.plans || [];
      if (!keepSelection || !_plans.some(p => p.id === _selectedId)) {
        if (!_plans.some(p => p.id === _selectedId)) _selectedId = _plans[0]?.id || null;
      }
    } catch (e) {
      _lastError = e.message;
    }
  }

  async function renderPlanPanel(manual = false) {
    const el = document.getElementById('planPanel');
    if (!el) return;
    builtShell();
    if (manual) _lastError = '';
    await loadPlans(true);
    renderNewForm();
    renderPlanList();
    if (!_editing || manual) renderPlanCard();
    if (!_pollTimer) {
      _pollTimer = setInterval(async () => {
        if (document.hidden) return;
        if (document.getElementById('tab-tradesignals')?.classList.contains('active')) {
          await loadPlans(true);
          renderPlanList();
          if (!_editing) renderPlanCard();
        }
      }, 5000);
    }
    if (!_tickTimer) {
      _tickTimer = setInterval(() => {
        const now = Date.now();
        document.querySelectorAll('.plan-cd').forEach(node => {
          const ms = Number(node.dataset.exp) - now;
          node.textContent = ms <= 0 ? 'expired' : `expires in ${Math.ceil(ms / 1000)}s`;
        });
        renderCountdown();
      }, 1000);
    }
  }

  window.renderPlanPanel = renderPlanPanel;
  window.planSelect = planSelect;
  window.planToggleNew = planToggleNew;
  window.planCreateNew = planCreateNew;
  window.planApprove = planApprove;
  window.planReject = planReject;
  window.planStartEdit = planStartEdit;
  window.planCancelEdit = planCancelEdit;
  window.planSaveEdit = planSaveEdit;
  window.planToggleEditTrail = planToggleEditTrail;
  window.addEventListener('DOMContentLoaded', () => {
    if (document.getElementById('planPanel')) renderPlanPanel();
  });
})();
