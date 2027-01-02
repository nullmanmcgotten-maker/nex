'use strict';
/**
 * planStore.js — persistent entry-plan store and approval workflow (Phase 3).
 *
 * A plan is produced by entryPlanner.propose() and never places an order.
 * Only approve() submits it to the Rust engine, and only once:
 *   - status moves synchronously pending -> approving before the network call,
 *   - the plan id is the engine signal id (engine dedupe is the final backstop),
 *   - expired / already-actioned plans are refused,
 *   - a price move beyond 0.25R asks for explicit confirmation first.
 * Plans persist to data/plans/plans.json and survive restart.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const planner = require('./entryPlanner');

const MAX_PLANS = 500;
const PRICE_MOVE_CONFIRM_R = 0.25;

function escHtml(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function fmt(v, dp = 6) {
  if (v == null || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return String(Math.round(n * Math.pow(10, dp)) / Math.pow(10, dp));
}

/** Sum up targets into the human-readable split line. */
function splitText(plan) {
  if (!plan.trailEnabled) return '100% single TP';
  const s = Array.isArray(plan.split) ? plan.split : [40, 30, 30];
  return s.map((x, i) => `${x}% TP${i + 1}${i === s.length - 1 ? ' (runner)' : ''}`).join(' / ');
}

function formatPlanCard(plan) {
  const side = String(plan.side || '').toUpperCase();
  const lines = [
    `🧾 <b>${escHtml(plan.symbol)} · ${escHtml(side)}</b> <i>(plan ${escHtml(plan.id)})</i>`,
    `<i>${escHtml(plan.source || 'manual')}${plan.timeframe ? ' · ' + escHtml(plan.timeframe) : ''}</i>`,
  ];
  if (plan.reasons && plan.reasons.length) lines.push(plan.reasons.slice(0, 4).map(r => `• ${escHtml(r)}`).join('\n'));
  lines.push(`Entry: <b>${escHtml(plan.entry?.type || 'market')} ${fmt(plan.entryPrice)}</b> · Stop: <b>${fmt(plan.stop)}</b> · R: ${fmt(plan.rValue)}`);
  const tps = (plan.targets || []).map(t => t.price == null
    ? `${t.label} runner (${t.pct}%)`
    : `${t.label} ${fmt(t.price)} (${t.pct}%${t.r != null ? ' · ' + fmt(t.r, 2) + 'R' : ''})`).join(' · ');
  lines.push(`Targets: ${escHtml(tps)}`);
  lines.push(`Split: ${escHtml(splitText(plan))} · Trail: ${plan.trailEnabled ? 'ON' : 'OFF'}`);
  const pv = plan.enginePreview;
  if (pv && pv.ok) {
    lines.push(`<b>Engine sizing: Qty ${fmt(pv.qty, 8)}</b> · Notional ${fmt(pv.notional_usd, 2)} · Risk ${fmt(pv.risk_usd, 2)} (${fmt(pv.risk_pct, 2)}%) · Leverage ${fmt(pv.leverage, 2)}x`);
    lines.push(`Engine mode: <b>${escHtml(String(pv.mode || '').toUpperCase())}</b>${pv.will_send === false ? ' — approving records the plan but sends NO order' : ' — approval will send an order'}`);
  } else if (pv) {
    lines.push(`⚠ <b>Engine preview: ${escHtml(pv.mode ? String(pv.mode).toUpperCase() + ' · ' : '')}${escHtml(pv.code || 'unavailable')}</b> — ${escHtml(pv.reason || pv.error || 'engine sizing unavailable')}`);
    if (pv.will_send === false) lines.push('⚠ Engine mode is Shadow/Paper: approving records the plan but sends NO order.');
  } else {
    lines.push('⚠ Engine sizing not checked yet — planner estimate only.');
  }
  lines.push(`Planner estimate: Qty ${fmt(plan.qty, 8)} · Value ${fmt(plan.positionValue, 2)} · Leverage ${fmt(plan.leverage, 2)}x · ${plan.marginMode === 'cross' ? 'Cross' : 'Isolated'} margin ${fmt(plan.margin, 2)}`);
  lines.push(`Balance: ${fmt(plan.balance, 2)} · Est. liq: ${fmt(plan.estimatedLiquidation)}`);
  lines.push(`<b>Lost if stop hit: ${fmt(pv && pv.ok && pv.risk_usd != null ? pv.risk_usd : plan.moneyLostIfStop, 2)}</b> (risk ${fmt(pv && pv.ok && pv.risk_pct != null ? pv.risk_pct : plan.riskPct, 2)}% · costs ${fmt(plan.costR, 3)}R)`);
  if (plan.submittedQty != null) lines.push(`Engine submitted qty: <b>${fmt(plan.submittedQty, 8)}</b>`);
  if (plan.warnings && plan.warnings.length) lines.push(`⚠ ${plan.warnings.map(escHtml).join('; ')}`);
  lines.push(`<i>Expires ${new Date(plan.expiresAt).toLocaleString()} · status ${escHtml(plan.status)}</i>`);
  return lines.join('\n');
}

function planReplyMarkup(plan) {
  const id = String(plan.id);
  return {
    inline_keyboard: [
      [
        { text: '✅ Approve', callback_data: `plan:approve:${id}`.slice(0, 64) },
        { text: '✏️ Edit', callback_data: `plan:edit:${id}`.slice(0, 64) },
        { text: '❌ Reject', callback_data: `plan:reject:${id}`.slice(0, 64) },
      ],
      [
        { text: plan.trailEnabled ? '🔁 Trail: ON' : '🔁 Trail: OFF', callback_data: `plan:trail:${id}`.slice(0, 64) },
      ],
    ],
  };
}

function buildEngineSignal(plan, nowMs) {
  const side = String(plan.side || '').toUpperCase();
  const entryType = plan.entry?.type === 'limit' ? 'limit' : 'market';
  const entry = entryType === 'limit'
    ? { type: 'limit', price: String(plan.entry?.price ?? plan.entryPrice) }
    : { type: 'market' };
  const sig = {
    id: plan.id.slice(0, 200),
    source: plan.source || 'manual',
    venue: plan.venue || 'binance-perp',
    symbol: plan.symbol,
    side,
    entry,
    stop: String(plan.stop),
    created_at: Number.isFinite(plan.createdAt) ? plan.createdAt : nowMs,
    expires_at: nowMs + 60_000,
  };
  if (plan.trailEnabled) {
    sig.trail = true;
    if (plan.targets?.[0]?.price != null) sig.tp1 = String(plan.targets[0].price);
    if (plan.targets?.[1]?.price != null) sig.tp2 = String(plan.targets[1].price);
    if (Array.isArray(plan.split)) sig.split = plan.split.map(Number);
    if (plan.trail?.mode) sig.trail_mode = String(plan.trail.mode);
    if (plan.trail?.atrMult != null) sig.trail_atr_mult = String(plan.trail.atrMult);
    if (plan.trail?.atr != null) sig.trail_atr = String(plan.trail.atr);
    if (plan.context?.atr != null && sig.trail_atr == null) sig.trail_atr = String(plan.context.atr);
    if (plan.trail?.pct != null) sig.trail_pct = String(plan.trail.pct);
    if (plan.trail?.swingStep != null) sig.trail_swing_step = String(plan.trail.swingStep);
  } else if (plan.targets?.[0]?.price != null) {
    sig.take_profit = String(plan.targets[0].price);
  }
  return sig;
}


function createPlanStore(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || path.join(__dirname, '..', 'data', 'plans'));
  const file = path.join(dataDir, 'plans.json');
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const engine = opts.engine || null;
  const decisions = opts.decisions || null;
  const decide = (x, stage, result, code, message) => { if (decisions) decisions.record({ signal_id: x.signalId || x.id || null, symbol: x.symbol, source: x.source, stage, result, code: code || null, message: message || null }); };
  const filtersProvider = typeof opts.filtersProvider === 'function' ? opts.filtersProvider : null;
  const priceProvider = typeof opts.priceProvider === 'function' ? opts.priceProvider : null;
  const notify = typeof opts.notify === 'function' ? opts.notify : null;
  const editTelegram = typeof opts.editTelegram === 'function' ? opts.editTelegram : null;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const defaultSettings = opts.defaultSettings || {};
  const maxPlans = Number.isFinite(opts.maxPlans) && opts.maxPlans > 0 ? opts.maxPlans : MAX_PLANS;

  let state = { version: 1, plans: [] };
  const inFlight = new Set();

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && Array.isArray(raw.plans)) {
        state.plans = raw.plans.filter(p => p && typeof p === 'object' && typeof p.id === 'string').slice(0, maxPlans);
      }
    } catch (_) { /* fresh store */ }
    // A crash during submission must never invite a blind retry: the engine has the
    // idempotent signal id, but the card is disabled and the operator can inspect it.
    let dirty = false;
    const t = now();
    for (const p of state.plans) {
      if (p.status === 'approving') {
        p.status = 'failed';
        p.error = 'interrupted while submitting — check the engine ledger before acting again';
        p.updatedAt = t;
        p.actionLog = Array.isArray(p.actionLog) ? p.actionLog : [];
        p.actionLog.push({ action: 'interrupted', at: t, source: 'startup' });
        dirty = true;
      }
    }
    if (dirty) save();
  }

  function save() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      log('error', 'plan store save failed', { err: e.message });
    }
  }

  function clone(p) { return p ? JSON.parse(JSON.stringify(p)) : null; }

  function sweepExpired() {
    const t = now();
    let changed = false;
    for (const p of state.plans) {
      if (p.status === 'pending' && Number(p.expiresAt) <= t) {
        p.status = 'expired';
        p.updatedAt = t;
        p.actionLog = Array.isArray(p.actionLog) ? p.actionLog : [];
        p.actionLog.push({ action: 'expired', at: t, source: 'clock' });
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  function list(filter = {}) {
    sweepExpired();
    let out = state.plans.slice();
    if (filter.status) {
      const wanted = Array.isArray(filter.status) ? filter.status : [filter.status];
      out = out.filter(p => wanted.includes(p.status));
    }
    if (filter.symbol) out = out.filter(p => p.symbol === String(filter.symbol).toUpperCase());
    if (filter.source) out = out.filter(p => p.source === String(filter.source));
    const limit = Math.min(Math.max(Number(filter.limit) || 100, 1), maxPlans);
    return out
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, limit)
      .map(clone);
  }

  function get(id) {
    sweepExpired();
    return clone(state.plans.find(p => p.id === id));
  }

  function makeId(signalId) {
    if (signalId) {
      const h = crypto.createHash('sha256').update(String(signalId)).digest('hex').slice(0, 16);
      return `pl_${h}`;
    }
    return `pl_${now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
  }

  function mergedSettings(settings) {
    return { ...defaultSettings, ...(settings && typeof settings === 'object' ? settings : {}) };
  }

  async function fetchEnginePreview(p) {
    const t = now();
    if (!engine || typeof engine.previewSignal !== 'function') {
      return { ok: false, code: 'preview_unavailable', error: 'engine preview client is not configured', fetchedAt: t };
    }
    try {
      const pv = await engine.previewSignal(buildEngineSignal(p, t));
      if (!pv || typeof pv !== 'object' || Array.isArray(pv)) {
        return { ok: false, code: 'preview_unavailable', error: 'engine returned an empty preview', fetchedAt: t };
      }
      return { ...pv, fetchedAt: t };
    } catch (e) {
      return {
        ok: false,
        code: String((e && e.code) || 'preview_unavailable'),
        error: String((e && e.message) || e).slice(0, 300),
        fetchedAt: t,
      };
    }
  }

  async function updatePreview(p) {
    const pv = await fetchEnginePreview(p);
    p.enginePreview = pv;
    const stored = state.plans.find(x => x.id === p.id);
    if (stored && stored !== p) stored.enginePreview = clone(pv);
    else if (stored) stored.enginePreview = clone(pv);
    return pv;
  }

  /**
   * Propose and persist a new plan. Returns { ok, plan, duplicate? } or { ok:false, code, error }.
   * `notify` (Telegram card) runs after persistence; failure to notify never drops the plan.
   */
  async function createPlan({ signal, candles, settings = {}, venue } = {}) {
    sweepExpired();
    const t = now();
    const cfg = { ...mergedSettings(settings), now: Number.isFinite(Number(settings.now)) ? Number(settings.now) : t };
    // Size with the exchange's real filters so the card matches the engine.
    if (filtersProvider && signal && signal.symbol && !/oanda/i.test(String(venue || ''))) {
      try {
        const x = await filtersProvider(signal.symbol);
        for (const k of ['stepSize', 'minQty', 'minNotional']) {
          if (x && Number(x[k]) > 0) cfg[k] = Number(x[k]);
        }
      } catch (_) { /* engine preview still enforces the filters */ }
    }
    const proposed = planner.propose(signal, candles, cfg);
    if (!proposed.ok) {
      decide(signal || {}, 'planner', 'rejected', proposed.code, proposed.reason || proposed.error);
      return proposed;
    }
    decide(signal || {}, 'planner', 'passed');
    const p = proposed.plan;
    // Keep the exchange filters so later edits round the same way.
    if (cfg.stepSize > 0) p.stepSize = cfg.stepSize;
    const id = makeId(signal && signal.id ? signal.id : null);
    const existing = state.plans.find(x => x.id === id);
    if (existing) return { ok: true, plan: clone(existing), duplicate: true };
    addPlanFields(p, { id, signal, venue, t });
    state.plans.unshift(p);
    if (state.plans.length > maxPlans) state.plans.length = maxPlans;
    save();
    await updatePreview(p);
    save();
    await notifyPlan(p);
    return { ok: true, plan: clone(p), duplicate: false };
  }

  function addPlanFields(p, { id, signal, venue, t }) {
    p.id = id;
    p.signalId = signal && signal.id ? String(signal.id) : (p.signalId || null);
    p.venue = venue || p.venue || 'binance-perp';
    p.status = 'pending';
    p.createdAt = Number.isFinite(p.createdAt) ? p.createdAt : t;
    p.expiresAt = Number.isFinite(p.expiresAt) ? p.expiresAt : t + 300000;
    p.updatedAt = t;
    p.engineSignalId = id;
    p.actionLog = [{ action: 'created', at: t, source: 'planner' }];
    p.telegramMessageId = null;
  }

  async function notifyPlan(plan) {
    if (!notify) return;
    try {
      const out = await notify(formatPlanCard(plan), { reply_markup: planReplyMarkup(plan), plan });
      if (out && out.messageId != null) {
        const stored = state.plans.find(p => p.id === plan.id);
        if (stored) {
          stored.telegramMessageId = out.messageId;
          plan.telegramMessageId = out.messageId;
          save();
        }
      }
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      plan.telegramError = msg.slice(0, 200);
      const stored = state.plans.find(p => p.id === plan.id);
      if (stored) { stored.telegramError = plan.telegramError; save(); }
      log('warn', 'plan telegram notify failed', { id: plan.id, err: plan.telegramError });
    }
  }

  async function refreshTelegramCard(plan, note) {
    if (!editTelegram || !plan || plan.telegramMessageId == null) return;
    try {
      await editTelegram(plan.telegramMessageId, `${formatPlanCard(plan)}${note ? `\n\n<b>${escHtml(note)}</b>` : ''}`, {
        reply_markup: plan.status === 'pending' ? planReplyMarkup(plan) : { inline_keyboard: [] },
        plan,
      });
    } catch (e) {
      log('warn', 'plan telegram edit failed', { id: plan.id, err: e.message });
    }
  }

  /** Edit a pending plan; recalculates everything through the planner and re-validates. */
  async function patchPlan(id, patch = {}, settings = {}) {
    sweepExpired();
    const p = state.plans.find(x => x.id === id);
    if (!p) return { ok: false, code: 'not_found', error: 'plan not found' };
    if (p.status !== 'pending') return { ok: false, code: 'not_pending', status: p.status, error: `plan is ${p.status}` };
    if (inFlight.has(id)) return { ok: false, code: 'in_progress', error: 'plan is being submitted' };
    const cfg = mergedSettings({ ...settings, now: p.createdAt });
    const out = planner.replan(p, patch, cfg);
    if (!out.ok) return out;
    const t = now();
    const next = out.plan;
    next.id = p.id;
    next.signalId = p.signalId;
    next.venue = p.venue;
    next.status = 'pending';
    next.createdAt = p.createdAt;
    next.expiresAt = p.expiresAt;
    next.updatedAt = t;
    next.engineSignalId = p.id;
    next.telegramMessageId = p.telegramMessageId;
    next.telegramError = p.telegramError;
    next.actionLog = Array.isArray(p.actionLog) ? p.actionLog : [];
    next.actionLog.push({ action: 'edited', at: t, source: 'operator', fields: Object.keys(patch || {}) });
    Object.assign(p, next);
    save();
    await updatePreview(p);
    save();
    await refreshTelegramCard(p, 'Edited — review and approve');
    return { ok: true, plan: clone(p) };
  }

  /** Refresh only the engine sizing preview for a pending plan. */
  async function refreshPreview(id) {
    sweepExpired();
    const p = state.plans.find(x => x.id === id);
    if (!p) return { ok: false, code: 'not_found', error: 'plan not found' };
    if (inFlight.has(id) || p.status === 'approving') {
      return { ok: false, code: 'in_progress', status: p.status, error: 'plan is already being submitted' };
    }
    if (p.status !== 'pending') {
      return { ok: false, code: 'not_pending', status: p.status, error: `plan is ${p.status}`, plan: clone(p) };
    }
    await updatePreview(p);
    save();
    return { ok: true, plan: clone(p), enginePreview: clone(p.enginePreview) };
  }

  function finishApproval(p, outcome, source) {
    const t = now();
    const st = String(outcome && outcome.status || '').toUpperCase();
    p.engine = outcome ? clone(outcome) : null;
    if (outcome && outcome.qty != null && outcome.qty !== '') p.submittedQty = outcome.qty;
    p.engineStatus = st || null;
    p.engineReason = outcome && outcome.reason ? String(outcome.reason) : null;
    if (st === 'REJECTED' || st === 'FAILED') p.status = 'failed';
    else if (st === 'PROTECTED' || st === 'FILLED' || st === 'CLOSED' || st === 'TP1_DONE' || st === 'TP2_DONE') p.status = 'filled';
    else if (st === 'SHADOW') p.status = 'recorded_shadow';
    else if (st === 'PAPER') p.status = 'recorded_paper';
    else p.status = 'sent';
    p.updatedAt = t;
    p.completedAt = t;
    decide(p, 'sent', p.status, st, p.engineReason);
    p.actionLog.push({
      action: 'approved', at: t, source, status: p.status,
      engineStatus: p.engineStatus, engineReason: p.engineReason,
    });
    save();
  }

  /**
   * Approve a pending plan and send it to the Rust engine exactly once.
   * options: { confirmPriceMove, source, skipPriceCheck }
   */
  async function approve(id, options = {}) {
    sweepExpired();
    const p = state.plans.find(x => x.id === id);
    if (!p) return { ok: false, code: 'not_found', error: 'plan not found' };
    if (inFlight.has(id) || p.status === 'approving') {
      return { ok: false, code: 'in_progress', status: p.status, error: 'plan is already being submitted' };
    }
    if (p.status !== 'pending') {
      const code = p.status === 'expired' ? 'expired' : 'already_acted';
      return { ok: false, code, status: p.status, error: `plan is ${p.status}`, plan: clone(p) };
    }
    if (Number(p.expiresAt) <= now()) {
      p.status = 'expired';
      p.updatedAt = now();
      save();
      return { ok: false, code: 'expired', status: 'expired', error: 'plan has expired', plan: clone(p) };
    }
    inFlight.add(id);
    let released = false;
    const release = () => { if (!released) { released = true; inFlight.delete(id); } };
    try {
      // Price re-check before any engine call. Ask again if it moved more than 0.25R.
      if (!options.skipPriceCheck && priceProvider) {
        let price;
        try { price = Number(await priceProvider(p.symbol)); }
        catch (e) { return { ok: false, code: 'price_unavailable', error: `could not check current price: ${e && e.message ? e.message : e}` }; }
        if (!Number.isFinite(price) || price <= 0) {
          return { ok: false, code: 'price_unavailable', error: 'current price is unavailable' };
        }
        const r = Number(p.rValue) || Math.abs(Number(p.entryPrice) - Number(p.stop));
        const movedR = r > 0 ? Math.abs(price - Number(p.entryPrice)) / r : Infinity;
        p.lastPriceCheck = { price, at: now(), movedR: Math.round(movedR * 10000) / 10000 };
        if (movedR > PRICE_MOVE_CONFIRM_R && !options.confirmPriceMove) {
          save();
          return {
            ok: false, code: 'price_moved', needsConfirm: true, thresholdR: PRICE_MOVE_CONFIRM_R,
            movedR: Math.round(movedR * 1000) / 1000, price, entry: p.entryPrice,
            error: `price moved ${movedR.toFixed(2)}R (limit ${PRICE_MOVE_CONFIRM_R}R) — confirm to send`,
            plan: clone(p),
          };
        }
      }
      if (!engine || typeof engine.submitSignal !== 'function') {
        return { ok: false, code: 'engine_not_configured', error: 'engine client is not available' };
      }
      // Refresh the engine sizing preview right before submitting; never block on it.
      await updatePreview(p);
      const t = now();
      p.status = 'approving';
      p.updatedAt = t;
      p.actionLog = Array.isArray(p.actionLog) ? p.actionLog : [];
      p.actionLog.push({ action: 'approve_clicked', at: t, source: options.source || 'dashboard', confirmPriceMove: !!options.confirmPriceMove });
      if (p.lastPriceCheck) p.actionLog[p.actionLog.length - 1].price = p.lastPriceCheck.price;
      save();

      let outcome;
      try {
        const src = String(p.source || 'manual');
        const submit = /^(manual|manual:)/.test(src) && typeof engine.submitManualSignal === 'function'
          ? engine.submitManualSignal.bind(engine)
          : engine.submitSignal.bind(engine);
        outcome = await submit(buildEngineSignal(p, t));
      } catch (e) {
        p.status = 'failed';
        p.error = String(e && e.message ? e.message : e).slice(0, 300);
        p.updatedAt = now();
        p.actionLog.push({ action: 'engine_error', at: p.updatedAt, source: options.source || 'dashboard', error: p.error });
        save();
        await refreshTelegramCard(p, `Failed: ${p.error}`);
        return { ok: false, code: (e && e.code) || 'engine_error', error: p.error, plan: clone(p) };
      }

      // If the source is in approve_each mode the operator click is the approval.
      if (outcome && outcome.reason === 'awaiting_approval' && typeof engine.approve === 'function') {
        try {
          outcome = await engine.approve(p.id);
        } catch (e) {
          p.engine = clone(outcome);
          p.status = 'sent';
          p.error = `submitted; engine approval call failed: ${e && e.message ? e.message : e}`;
          p.updatedAt = now();
          p.actionLog.push({ action: 'engine_approve_error', at: p.updatedAt, error: p.error });
          save();
          await refreshTelegramCard(p, 'Sent — awaiting engine confirmation');
          return { ok: true, plan: clone(p), outcome };
        }
      }
      finishApproval(p, outcome, options.source || 'dashboard');
      await refreshTelegramCard(p, `Approved → ${p.status}${p.engineStatus ? ' (' + p.engineStatus + ')' : ''}`);
      return { ok: true, plan: clone(p), outcome };
    } finally {
      release();
    }
  }

  async function reject(id, options = {}) {
    sweepExpired();
    const p = state.plans.find(x => x.id === id);
    if (!p) return { ok: false, code: 'not_found', error: 'plan not found' };
    if (inFlight.has(id) || p.status === 'approving') {
      return { ok: false, code: 'in_progress', status: p.status, error: 'plan is being submitted' };
    }
    if (p.status !== 'pending') {
      const code = p.status === 'expired' ? 'expired' : 'already_acted';
      return { ok: false, code, status: p.status, error: `plan is ${p.status}`, plan: clone(p) };
    }
    const t = now();
    p.status = 'rejected';
    p.updatedAt = t;
    p.completedAt = t;
    p.actionLog = Array.isArray(p.actionLog) ? p.actionLog : [];
    p.actionLog.push({ action: 'rejected', at: t, source: options.source || 'dashboard' });
    save();
    await refreshTelegramCard(p, 'Rejected');
    return { ok: true, plan: clone(p) };
  }

  load();
  return {
    file, dataDir,
    createPlan, patchPlan, approve, reject, refreshPreview, list, get, sweepExpired,
    formatPlanCard, planReplyMarkup, buildEngineSignal,
    _state: state,
  };
}

module.exports = {
  createPlanStore, formatPlanCard, planReplyMarkup, splitText, buildEngineSignal,
  PRICE_MOVE_CONFIRM_R,
};
