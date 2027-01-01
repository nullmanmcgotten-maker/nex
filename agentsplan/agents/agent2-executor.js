'use strict';
// Agent 2 — Processor/Executor. The only agent that builds trade cards, talks
// to the approval store, submits approved plans to the Rust engine, and tracks
// open positions. It never invents signals and never reviews its own trades.
//
// State machine ownership (shared record):
//   NEW/BLOCKED -> CARD -> APPROVED|REJECTED|EXPIRED -> SENT -> PROTECTED -> TP1 -> TP2 -> CLOSED
const { escHtml, fmt, gradeRank, parseCommand, isOwner, planCardHtml } = require('./lib/util');

const AUTOTRADE_SOURCES = ['signal-scanner', 'pattern-scanner'];
const ACTIVE_TRADE_STATES = new Set(['APPROVED', 'SENT', 'PROTECTED', 'TP1', 'TP2']);
const OPEN_STATES = new Set(['APPROVED', 'SENT', 'PROTECTED', 'TP1', 'TP2']);
const PROGRESSION = ['CARD', 'APPROVED', 'SENT', 'PROTECTED', 'TP1', 'TP2', 'CLOSED'];

function topicExtra(cfg, key) {
  const id = cfg.topics && cfg.topics[key];
  return id ? { message_thread_id: id } : undefined;
}
function cardButtons(plan) {
  const id = String(plan.id);
  return {
    inline_keyboard: [
      [
        { text: '✅ Approve', callback_data: `a2:approve:${id}`.slice(0, 64) },
        { text: '✏️ Edit', callback_data: `a2:edit:${id}`.slice(0, 64) },
        { text: '❌ Reject', callback_data: `a2:reject:${id}`.slice(0, 64) },
      ],
      [
        { text: plan.trailEnabled ? '🔁 Trail: ON' : '🔁 Trail: OFF', callback_data: `a2:trail:${id}`.slice(0, 64) },
      ],
    ],
  };
}
function confirmButtons(id) {
  return {
    inline_keyboard: [[
      { text: '✅ Confirm anyway', callback_data: `a2:confirm:${String(id)}`.slice(0, 64) },
      { text: '❌ Reject', callback_data: `a2:reject:${String(id)}`.slice(0, 64) },
    ]],
  };
}
function emptyButtons() { return { inline_keyboard: [] }; }
function tradeSummary(t) {
  if (!t || typeof t !== 'object') return null;
  return {
    status: t.status || null,
    reason: t.reason || null,
    qty: t.qty != null ? t.qty : null,
    filledQty: t.filled_qty != null ? t.filled_qty : (t.filledQty != null ? t.filledQty : null),
    avgFillPrice: t.avg_fill_price != null ? t.avg_fill_price : (t.avgFillPrice != null ? t.avgFillPrice : null),
    stop: t.stop != null ? t.stop : null,
    takeProfit: t.take_profit != null ? t.take_profit : (t.takeProfit != null ? t.takeProfit : null),
    exitPrice: t.exit_price != null ? t.exit_price : (t.exitPrice != null ? t.exitPrice : null),
    realizedPnl: t.realized_pnl != null ? t.realized_pnl : (t.realizedPnl != null ? t.realizedPnl : null),
    updatedAt: Date.now(),
  };
}
function engineTargetStatus(raw) {
  const st = String(raw || '').toUpperCase();
  if (st === 'FILLED') return 'SENT';
  if (st === 'PROTECTED') return 'PROTECTED';
  if (st === 'TP1_DONE') return 'TP1';
  if (st === 'TP2_DONE') return 'TP2';
  if (st === 'CLOSED') return 'CLOSED';
  if (st === 'SHADOW') return 'SHADOW';
  if (st === 'PAPER') return 'PAPER';
  return null;
}
function planSummaryText(plan) {
  if (!plan) return '';
  const pv = plan.enginePreview;
  const mode = pv && pv.mode ? ` · engine ${String(pv.mode).toUpperCase()}` : '';
  const warn = pv && pv.will_send === false ? ' — no order sent in this mode' : '';
  return `${plan.symbol} ${String(plan.side || '').toUpperCase()} (plan ${plan.id}${mode})${warn}`;
}
function mapPlanStatusToRecord(status) {
  if (status === 'pending') return 'CARD';
  if (status === 'sent' || status === 'filled') return 'SENT';
  if (status === 'rejected') return 'REJECTED';
  if (status === 'expired') return 'EXPIRED';
  if (status === 'failed') return 'FAILED';
  return null;
}

function createAgent2({ nexus, bot, cfg, botUsername = '', now = Date.now, log = console } = {}) {
  const actor = 'agent2';
  const chatId = cfg.chatId;
  let queue = Promise.resolve();
  let engineWasHalted = false;

  function serialize(fn) {
    const out = queue.then(fn, fn);
    queue = out.catch(() => {});
    return out;
  }
  function topic() { return topicExtra(cfg, 'agent2'); }
  function sendTopic(text, extra = {}) {
    return bot.send(chatId, text, { ...(topic() || {}), ...extra });
  }
  async function settings() {
    const out = await nexus.getSettings();
    return out && out.ok ? out.settings : { autoApprove: false, mutes: [] };
  }
  async function getRecord(id) {
    const out = await nexus.getAgentRecord(id);
    return out && out.ok ? out.record : null;
  }
  async function advance(rec, to, opts = {}) {
    if (!rec) return { ok: false };
    if (rec.state === to) return { ok: true, duplicate: true, record: rec };
    return nexus.advanceRecord(actor, rec.id, to, opts);
  }
  // Walk the legal edge chain to a later lifecycle state, one owner step at a time.
  async function advanceSequential(recId, target, { reason, patch } = {}) {
    let rec = await getRecord(recId);
    if (!rec) return { ok: false, code: 'not_found', error: 'record not found' };
    if (rec.state === target) return { ok: true, duplicate: true, record: rec };
    if (target === 'SHADOW' || target === 'PAPER') {
      if (rec.state === 'CARD') {
        const a = await advance(rec, 'APPROVED', { reason: 'plan recorded', patch });
        if (!a || !a.ok) return a;
        rec = a.record || await getRecord(recId);
      }
      return advance(rec, target, { reason: reason || 'engine recorded without an order', patch });
    }
    if (target === 'CLOSED' || target === 'FAILED' || target === 'REJECTED' || target === 'EXPIRED' || target === 'SKIPPED') {
      // Direct edges exist for close/terminal exits; do not fabricate TP1/TP2 history.
      const direct = await advance(rec, target, { reason: reason || target.toLowerCase(), patch });
      if (direct && (direct.ok || direct.code !== 'invalid_transition')) return direct;
      if (target !== 'CLOSED') return direct;
    }
    if (target === 'CARD') {
      return advance(rec, 'CARD', { reason: reason || 'card created', patch });
    }
    if (!PROGRESSION.includes(target)) {
      return { ok: false, code: 'invalid_transition', error: `cannot reach ${target} from ${rec.state}` };
    }
    let steps = 0;
    while (rec && rec.state !== target && steps++ < 12) {
      let next = null;
      if (rec.state === 'NEW' || rec.state === 'BLOCKED') next = 'CARD';
      else {
        const curIdx = PROGRESSION.indexOf(rec.state);
        const tgtIdx = PROGRESSION.indexOf(target);
        if (curIdx < 0) {
          if (rec.state === 'APPROVED') next = target === 'APPROVED' ? null : 'SENT';
          else if (rec.state === 'SHADOW' || rec.state === 'PAPER') return { ok: false, code: 'invalid_transition', state: rec.state };
          else return { ok: false, code: 'invalid_transition', state: rec.state };
        } else if (curIdx < tgtIdx) {
          next = PROGRESSION[curIdx + 1];
        } else {
          // state is already past target (e.g. stale engine update) — stop as no-op
          return { ok: true, stale: true, record: rec };
        }
      }
      if (!next) break;
      const out = await advance(rec, next, {
        reason: steps === 0 ? (reason || `advancing to ${next}`) : `advancing to ${target}`,
        patch: steps === 0 ? patch : undefined,
      });
      if (!out || !out.ok) return out;
      rec = out.record || await getRecord(recId);
      if (!rec) return { ok: false, code: 'not_found' };
    }
    return { ok: true, record: rec };
  }

  async function editCard(rec, textOverride, extra = {}) {
    const card = rec.card;
    if (!card || card.messageId == null) return false;
    let text = textOverride || card.text || '';
    if (!textOverride) {
      if (card.statusNote) text += `\n\n<b>${escHtml(card.statusNote)}</b>`;
      if (rec.opinion) {
        const op = rec.opinion;
        const lines = Array.isArray(op.answers)
          ? op.answers.map(a => a.error ? `${escHtml(a.model || 'model')}: unavailable` : `${escHtml(a.model || 'model')}: ${escHtml(a.text)}`)
          : [escHtml(op.text || op.note || '')];
        if (lines.length && lines.some(Boolean)) {
          text += `\n\n🤖 <b>AI opinion (advisory only — never submits, approves or resizes)</b>\n${lines.join('\n')}`;
        }
      }
    }
    try {
      const planStatus = extra.planStatus || card.planStatus || 'pending';
      const markup = extra.reply_markup || (planStatus === 'pending' && card.planId ? cardButtons({ id: card.planId, trailEnabled: !!card.trailEnabled }) : emptyButtons());
      await bot.edit(chatId, card.messageId, text, { reply_markup: markup });
      return true;
    } catch (e) {
      if (!/message is not modified/i.test(String(e && e.message))) {
        log.warn && log.warn('agent2 edit card failed', rec.id, e.message);
      }
      return false;
    }
  }
  async function updateCardMeta(rec, patch) {
    const card = { ...(rec.card || {}), ...patch, updatedAt: now() };
    await nexus.annotateRecord(actor, rec.id, { card });
    return card;
  }
  async function sendCard(rec, plan) {
    if (rec.card && rec.card.messageId != null) return rec.card;
    const text = planCardHtml(plan, null);
    try {
      const msg = await sendTopic(text, { reply_markup: cardButtons(plan) });
      const card = {
        planId: plan.id,
        messageId: msg && msg.message_id,
        chatId,
        topicId: cfg.topics && cfg.topics.agent2 || null,
        text,
        planStatus: plan.status,
        trailEnabled: !!plan.trailEnabled,
        statusNote: null,
        sentAt: now(),
      };
      await nexus.annotateRecord(actor, rec.id, { card });
      return card;
    } catch (e) {
      log.error && log.error('agent2 card send failed', rec.id, e.message);
      return null;
    }
  }
  async function refreshCardForPlan(recId, plan, note) {
    const rec = await getRecord(recId);
    if (!rec || !rec.card || rec.card.messageId == null || !plan) return;
    const nextText = planCardHtml(plan, null);
    const statusNote = note != null ? note : `${String(plan.status || '').toUpperCase()}${plan.engineStatus ? ' · engine ' + plan.engineStatus : ''}`;
    if (rec.card.text === nextText && rec.card.statusNote === statusNote && rec.card.planStatus === plan.status) return;
    const changed = !rec.card.text || rec.card.text !== nextText || rec.card.statusNote !== statusNote;
    await updateCardMeta(rec, {
      text: nextText,
      statusNote,
      planStatus: plan.status,
      trailEnabled: !!plan.trailEnabled,
    });
    const fresh = await getRecord(recId);
    if (changed) await editCard(fresh, null, { planStatus: plan.status, reply_markup: plan.status === 'pending' ? cardButtons(plan) : emptyButtons() });
  }

  // Create/attach a record for a plan produced by autoTrader or another path.
  async function ensureRecordForPlan(plan, recordsById, recordsByPlan) {
    let rec = recordsByPlan.get(plan.id) || recordsById.get(plan.signalId) || null;
    if (rec) {
      if (!rec.planId) {
        const adv = await advance(rec, 'CARD', { reason: 'plan created by scanner/auto-trader', patch: { planId: plan.id } });
        if (adv && adv.ok && adv.record) rec = adv.record;
      }
      return rec;
    }
    const id = String(plan.signalId || plan.id).slice(0, 200);
    const created = await nexus.createAgentRecord(actor, {
      id,
      kind: 'signal',
      state: 'CARD',
      type: 'signal',
      symbol: plan.symbol,
      side: plan.side,
      source: plan.source || 'signal-scanner',
      sourceLabel: plan.source || '',
      setup: plan.source || 'signal',
      timeframe: plan.timeframe || '',
      price: plan.entryPrice,
      entry: plan.entryPrice,
      stop: plan.stop,
      targets: Array.isArray(plan.targets) ? plan.targets.map(t => t && t.price != null ? t.price : t).filter(v => v != null) : [],
      reasons: plan.reasons || [],
      createdAt: plan.createdAt,
      expiresAt: plan.expiresAt,
      grade: 'C',
      planId: plan.id,
    });
    if (created && created.ok && created.record) {
      recordsById.set(created.record.id, created.record);
      recordsByPlan.set(plan.id, created.record);
      return created.record;
    }
    return null;
  }

  async function syncPlan(plan, rec) {
    if (!rec) return null;
    const planTarget = mapPlanStatusToRecord(plan.status);
    const patch = { planId: plan.id };
    if (plan.status === 'pending') {
      if (rec.state === 'NEW' || rec.state === 'BLOCKED') {
        const a = await advance(rec, 'CARD', { reason: 'card created by Executor', patch });
        if (a && a.ok) rec = a.record || await getRecord(rec.id);
      }
      if (rec.state === 'CARD') {
        const withCard = await sendCard(rec, plan);
        if (withCard) rec = { ...rec, card: withCard };
        await refreshCardForPlan(rec.id, plan);
      }
      return rec;
    }
    if (planTarget === 'SENT') {
      const a = await advanceSequential(rec.id, 'SENT', {
        reason: `plan ${plan.status}`,
        patch: { ...patch, engine: { status: plan.engineStatus || plan.status, reason: plan.engineReason || null } },
      });
      if (a && a.ok && a.record) rec = a.record;
      await refreshCardForPlan(rec.id, plan);
      return rec;
    }
    if (planTarget === 'REJECTED' || planTarget === 'EXPIRED' || planTarget === 'FAILED') {
      const a = await advanceSequential(rec.id, planTarget, {
        reason: planTarget === 'REJECTED' ? 'rejected by owner' : (plan.error || plan.engineReason || `plan ${plan.status}`),
        patch: { ...patch, engine: { status: plan.status, reason: plan.error || plan.engineReason || null } },
      });
      if (a && a.ok && a.record) rec = a.record;
      await refreshCardForPlan(rec.id, plan);
      return rec;
    }
    return rec;
  }

  async function applyEngineStatus(status) {
    if (!status || typeof status !== 'object') return;
    const halted = !!status.halted;
    if (halted && !engineWasHalted) {
      engineWasHalted = true;
      await sendTopic('🛑 <b>Engine is HALTED</b> — no new entries. Exchange stops stay in place. Owner must investigate and send <code>/resume CONFIRM</code> in Control.').catch(() => {});
    } else if (!halted && engineWasHalted) {
      engineWasHalted = false;
      await sendTopic('✅ <b>Engine resumed</b> — new entries are enabled subject to risk gates.').catch(() => {});
    }
    const trades = Array.isArray(status.trades) ? status.trades : [];
    const recent = trades.slice(-200);
    for (const t of recent) {
      if (!t || !t.id) continue;
      const res = await nexus.agentRecords({ planId: String(t.id), kind: 'signal', limit: 5 });
      const rec = res && res.ok && res.records && res.records[0];
      if (!rec) continue;
      const summary = tradeSummary(t);
      const target = engineTargetStatus(t.status);
      if (target && rec.state !== target) {
        let out;
        if (t.status === 'FAILED' || t.status === 'REJECTED') {
          out = await advanceSequential(rec.id, 'FAILED', { reason: t.reason || `engine ${t.status}`, patch: { engine: summary } });
        } else {
          out = await advanceSequential(rec.id, target, { reason: `engine ${t.status}${t.reason ? ': ' + t.reason : ''}`, patch: { engine: summary } });
        }
        if (out && out.ok && out.record) {
          const plan = await nexus.getPlan(rec.planId);
          if (plan && plan.ok && plan.plan) await refreshCardForPlan(rec.id, plan.plan, `Engine: ${String(t.status).replace(/_/g, ' ')}${t.reason ? ' — ' + t.reason : ''}`);
        }
      } else {
        const fresh = await getRecord(rec.id);
        if (fresh) {
          const prev = fresh.engine || {};
          if (prev.status !== summary.status || prev.reason !== summary.reason || String(prev.filledQty) !== String(summary.filledQty) || String(prev.realizedPnl) !== String(summary.realizedPnl)) {
            await nexus.annotateRecord(actor, rec.id, { engine: summary });
          }
        }
      }
    }
  }

  async function autoApproveIfAllowed(rec, plan, st, engine) {
    if (!st || st.autoApprove !== true) return null;
    const pv = plan.enginePreview;
    const mode = pv && pv.ok ? String(pv.mode || '') : '';
    if (!['auto', 'auto_small'].includes(mode) || pv.will_send === false) return null;
    if (engine && engine.status && engine.status.halted) return null;
    const guard = await nexus.tradeGuard(now());
    if (guard && guard.blocked) return null;
    const out = await nexus.approve(plan.id, { source: 'agent2-auto' });
    if (out && out.ok) {
      const p = out.plan || plan;
      let fresh = await getRecord(rec.id);
      let adv = await advanceSequential(rec.id, 'APPROVED', { reason: 'auto-approved (owner /auto on + engine auto mode)', patch: { planId: plan.id } });
      if (adv && adv.ok) fresh = adv.record || fresh;
      const target = p.status === 'sent' || p.status === 'filled' ? 'SENT' : null;
      if (target) adv = await advanceSequential(rec.id, target, { reason: 'auto-submitted to engine', patch: { engine: { status: p.engineStatus || p.status, reason: p.engineReason || null } } });
      await refreshCardForPlan(rec.id, p, `Auto-approved → ${p.status}${p.engineStatus ? ' (' + p.engineStatus + ')' : ''}`);
      await sendTopic(`🤖 <b>Auto-approved</b> ${escHtml(plan.symbol)} ${escHtml(String(plan.side).toUpperCase())} · plan ${escHtml(plan.id)} → ${escHtml(p.status)}${p.engineStatus ? ' (' + escHtml(p.engineStatus) + ')' : ''}`).catch(() => {});
      return { ok: true, plan: p };
    }
    if (out && out.code === 'price_moved') {
      await refreshCardForPlan(rec.id, plan, `Auto-approval skipped: price moved ${out.movedR}R — owner confirmation needed`);
      return { ok: false, code: out.code };
    }
    log.warn && log.warn('agent2 auto approval failed', plan.id, out && (out.error || out.code));
    return { ok: false, code: out && out.code, error: out && out.error };
  }

  async function processNewRecords(engine, st, records) {
    // Scanner/pattern signals go through the server's autoTrader path (filters,
    // volume, AUTOTRADE mode). Agent 2 only takes cards/plans produced there,
    // never bypassing its liquidity/funding/OI filters with a raw plan.
    let pending = (records || []).filter(r => r && r.kind === 'signal'
      && (r.state === 'NEW' || r.state === 'BLOCKED')
      && !AUTOTRADE_SOURCES.includes(r.source));
    if (!pending.length) return;
    const t = now();
    // Expire stale entries.
    for (const rec of pending) {
      if (!(Number(rec.expiresAt) > t)) {
        const a = await advance(rec, 'EXPIRED', { reason: 'signal expired before a trade card was approved' });
        if (a && a.ok && a.record) await editCard(a.record, `<b>${escHtml(rec.symbol)}</b> signal expired (${escHtml(rec.id)})`);
      }
    }
    pending = pending.filter(r => Number(r.expiresAt) > t);
    if (!pending.length) return;
    const status = engine && engine.online ? engine.status : null;
    if (engine && (!engine.online || !status)) {
      throw new Error((engine && engine.error) || 'engine status unavailable');
    }
    if (status.halted) {
      for (const rec of pending) {
        if (rec.state === 'NEW') await advance(rec, 'BLOCKED', { reason: 'engine halted — owner must /resume' });
      }
      return;
    }
    const guard = await nexus.tradeGuard(t);
    if (guard && guard.blocked) {
      for (const rec of pending) {
        if (rec.state === 'NEW') await advance(rec, 'BLOCKED', { reason: guard.reason || 'high-impact event block' });
      }
      return;
    }
    const openSymbols = new Set((status.open_positions || []).map(p => String(p.symbol || '').toUpperCase()));
    for (const rec of records || []) {
      if (rec && rec.kind === 'signal' && OPEN_STATES.has(rec.state) && rec.symbol) openSymbols.add(String(rec.symbol).toUpperCase());
    }
    // Open trade on the coin skips with a reason.
    for (const rec of pending) {
      if (openSymbols.has(String(rec.symbol || '').toUpperCase())) {
        await advance(rec, 'SKIPPED', { reason: `open trade already on ${rec.symbol}` });
      }
    }
    pending = pending.filter(r => openSymbols.has(String(r.symbol || '').toUpperCase()) === false);
    if (!pending.length) return;
    // Opposing long/short on the same coin blocks both until one expires. Other
    // coins continue independently; a blocked pair never stalls the whole queue.
    const opposed = new Set();
    for (const rec of pending) {
      const other = pending.find(x => x.id !== rec.id && x.symbol === rec.symbol && x.side !== rec.side);
      if (!other) continue;
      const reason = `opposing ${rec.side.toUpperCase()}/${other.side.toUpperCase()} signal on ${rec.symbol} — both blocked until one expires`;
      if (rec.state === 'NEW') await advance(rec, 'BLOCKED', { reason });
      if (other.state === 'NEW') await advance(other, 'BLOCKED', { reason });
      opposed.add(rec.id); opposed.add(other.id);
    }
    pending = pending.filter(r => !opposed.has(r.id));
    // Also block a new signal if an opposite unapproved card exists for the coin.
    const cards = (records || []).filter(r => r && r.kind === 'signal' && r.state === 'CARD');
    for (const rec of pending) {
      const oppCard = cards.find(c => c.symbol === rec.symbol && c.side !== rec.side);
      if (oppCard) {
        if (rec.state === 'NEW') await advance(rec, 'BLOCKED', { reason: `opposing CARD (${oppCard.side.toUpperCase()}) on ${rec.symbol} until it expires/rejects` });
      }
    }
    pending = pending.filter(r => !(cards || []).some(c => c.symbol === r.symbol && c.side !== r.side));
    if (!pending.length) return;
    // Simultaneous signals: highest grade, then highest volume jump, then earliest.
    pending.sort((a, b) => gradeRank(b.grade) - gradeRank(a.grade)
      || (Number(b.volumeJump) || 0) - (Number(a.volumeJump) || 0)
      || (a.createdAt || 0) - (b.createdAt || 0));
    const rec = pending[0];
    await createCardFromRecord(rec, engine, st);
  }

  async function createCardFromRecord(rec, engine, st) {
    if (st && (st.mutes || []).map(s => String(s).toUpperCase()).includes(String(rec.symbol).toUpperCase())) {
      await advance(rec, 'SKIPPED', { reason: 'coin muted' });
      return;
    }
    const signal = {
      id: rec.id,
      symbol: rec.symbol,
      side: rec.side,
      source: rec.source,
      sourceLabel: rec.sourceLabel,
      setup: rec.setup,
      timeframe: rec.timeframe,
      price: rec.price,
      entry: rec.entry,
      stop: rec.stop,
      targets: rec.targets,
      reasons: rec.planReasons || rec.reasons || [],
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      venue: 'binance-perp',
    };
    const p = rec.plans || {};
    for (const k of ['entryType', 'exitPlan', 'takeProfit', 'trailEnabled', 'split', 'trailMode', 'atr', 'feeRate', 'slippageRate']) {
      if (p[k] != null) signal[k] = p[k];
    }
    let out;
    try {
      out = await nexus.createPlan({ signal });
    } catch (e) {
      out = { ok: false, code: 'nexus_error', error: e.message };
    }
    if (!out || !out.ok) {
      const code = (out && out.code) || 'plan_failed';
      const error = (out && out.error) || 'could not create plan';
      if (code === 'high_impact_event') {
        await advance(rec, 'BLOCKED', { reason: error });
        return;
      }
      if (['candles_unavailable', 'price_unavailable', 'engine_not_configured', 'engine_offline', 'nexus_error'].includes(code)) {
        throw new Error(`plan creation deferred (${code}): ${error}`);
      }
      const failed = await advance(rec, 'FAILED', { reason: `plan rejected: ${code} — ${error}` });
      await sendTopic(`❌ <b>${escHtml(rec.symbol)} ${escHtml(String(rec.side).toUpperCase())}</b> — no card: ${escHtml(code)} — ${escHtml(error)}`).catch(() => {});
      if (failed && failed.ok && failed.record) await editCard(failed.record, `<b>${escHtml(rec.symbol)}</b> failed: ${escHtml(error)}`);
      return;
    }
    const plan = out.plan;
    const patch = { planId: plan.id };
    let adv;
    if (rec.state === 'NEW' || rec.state === 'BLOCKED') {
      adv = await advance(rec, 'CARD', { reason: 'trade card created', patch });
    } else {
      adv = { ok: true, record: rec };
    }
    let fresh = adv && adv.ok && adv.record ? adv.record : await getRecord(rec.id);
    if (!fresh) return;
    if (out.duplicate) {
      // A card may have been created earlier (e.g. before restart); sync full plan state.
      await syncPlan(plan, fresh);
    } else {
      await sendCard(fresh, plan);
    }
    if (plan.status === 'pending') {
      await autoApproveIfAllowed(fresh, plan, st, engine);
    } else {
      await syncPlan(plan, fresh);
    }
  }

  async function syncOpinionOnCard(rec) {
    if (!rec || !rec.opinion || !rec.card || rec.card.messageId == null) return;
    const hash = JSON.stringify(rec.opinion);
    if (rec.card.opinionHash === hash) return;
    await updateCardMeta(rec, { opinionHash: hash });
    const fresh = await getRecord(rec.id);
    await editCard(fresh, null, { planStatus: rec.card.planStatus, reply_markup: rec.state === 'CARD' ? cardButtons({ id: rec.planId, trailEnabled: rec.card.trailEnabled }) : emptyButtons() });
  }

  async function tick() {
    return serialize(async () => {
      const st = await settings();
      const engine = await nexus.engineStatus();
      if (engine && engine.online && engine.status) await applyEngineStatus(engine.status);
      const recRes = await nexus.agentRecords({ limit: 500 });
      const records = recRes && recRes.ok ? (recRes.records || []) : [];
      const recordsById = new Map(records.map(r => [r.id, r]));
      const recordsByPlan = new Map(records.filter(r => r.planId).map(r => [r.planId, r]));
      const planRes = await nexus.plans({ limit: 300 });
      const plans = planRes && planRes.ok ? (planRes.plans || []) : [];
      for (const plan of plans) {
        if (!plan || !plan.id) continue;
        if (!['pending', 'sent', 'filled', 'failed', 'rejected', 'expired'].includes(plan.status)) continue;
        let rec = recordsByPlan.get(plan.id) || (plan.signalId ? recordsById.get(plan.signalId) : null) || null;
        if (!rec) {
          if (plan.status === 'pending' || plan.status === 'sent' || plan.status === 'filled') {
            rec = await ensureRecordForPlan(plan, recordsById, recordsByPlan);
          }
        }
        if (!rec) continue;
        rec = await syncPlan(plan, rec) || rec;
        recordsById.set(rec.id, rec);
        recordsByPlan.set(plan.id, rec);
      }
      // Process one new signal at a time.
      await processNewRecords(engine, st, Array.from(recordsById.values()));
      // Opinion edits and card refresh for records with opinion.
      for (const rec of recordsById.values()) {
        if (rec && rec.opinion) await syncOpinionOnCard(rec);
      }
      return { records: recordsById.size, plans: plans.length };
    });
  }

  async function handleApprove(q, planId, confirm = false) {
    const ans = (text, alert = false) => bot.answer(q.id, text, alert);
    const out = await nexus.approve(planId, { source: 'telegram', confirmPriceMove: confirm });
    if (out && out.ok) {
      const plan = out.plan || { id: planId, status: 'sent' };
      const res = await nexus.agentRecords({ planId, kind: 'signal', limit: 5 });
      const rec = res && res.ok && res.records && res.records[0];
      if (rec) {
        await advanceSequential(rec.id, 'APPROVED', { reason: 'approved by owner', patch: { planId } });
        if (plan.status === 'sent' || plan.status === 'filled') {
          await advanceSequential(rec.id, 'SENT', { reason: 'submitted to engine', patch: { engine: { status: plan.engineStatus || plan.status, reason: plan.engineReason || null } } });
        } else if (plan.status === 'failed') {
          await advanceSequential(rec.id, 'FAILED', { reason: plan.error || 'engine rejected', patch: { planId } });
        }
        await refreshCardForPlan(rec.id, plan, `Approved → ${plan.status}${plan.engineStatus ? ' (' + plan.engineStatus + ')' : ''}`);
      }
      await ans(`✅ Approved · ${plan.status || 'sent'}${plan.engineStatus ? ' (' + plan.engineStatus + ')' : ''}`);
      return { action: 'approve', ok: true, plan };
    }
    if (out && out.code === 'price_moved') {
      await ans(`⚠ Price moved ${out.movedR}R (>0.25R) — confirm first`, true);
      await sendTopic(`⚠ <b>${escHtml(out.plan && out.plan.symbol || '')}</b> price moved <b>${escHtml(out.movedR)}R</b> since the plan (entry ${escHtml(out.entry)}, now ${escHtml(out.price)}).\nApprove again to confirm this entry.`, {
        reply_markup: confirmButtons(planId),
      }).catch(() => {});
      return { action: 'approve', ok: false, code: 'price_moved' };
    }
    const code = out && out.code;
    const msg = code === 'expired' ? 'Plan expired — no order sent'
      : code === 'already_acted' ? `Already ${out && out.status || 'handled'} — no second order`
        : code === 'in_progress' ? 'Already being submitted…'
          : (out && out.error) || 'Could not approve';
    await ans(msg, true);
    // Reflect final plan state on the shared record.
    const planRes = await nexus.getPlan(planId);
    if (planRes && planRes.ok && planRes.plan) {
      const recRes = await nexus.agentRecords({ planId, kind: 'signal', limit: 5 });
      const rec = recRes && recRes.ok && recRes.records && recRes.records[0];
      if (rec) await syncPlan(planRes.plan, rec);
    }
    return { action: 'approve', ok: false, code, error: out && out.error };
  }

  async function handleReject(q, planId) {
    const ans = (text, alert = false) => bot.answer(q.id, text, alert);
    const out = await nexus.reject(planId, { source: 'telegram' });
    if (out && out.ok) {
      const res = await nexus.agentRecords({ planId, kind: 'signal', limit: 5 });
      const rec = res && res.ok && res.records && res.records[0];
      if (rec) {
        await advance(rec, 'REJECTED', { reason: 'rejected by owner', patch: { planId } });
        await refreshCardForPlan(rec.id, out.plan, 'Rejected — no order sent');
      }
      await ans('❌ Rejected — no order sent');
      return { action: 'reject', ok: true };
    }
    await ans(codeText(out), true);
    return { action: 'reject', ok: false, code: out && out.code };
  }

  function codeText(out) {
    switch (out && out.code) {
      case 'expired': return 'Plan expired — no order sent';
      case 'already_acted': return `Already ${out.status || 'handled'} — no change`;
      case 'in_progress': return 'Already being submitted…';
      case 'not_found': return 'Plan not found';
      default: return (out && (out.error || out.code)) || 'Could not process';
    }
  }

  async function onCallback(q) {
    const data = String(q.data || '');
    const ans = (text, alert = false) => bot.answer(q.id, text, alert);
    let m = /^a2:(approve|confirm|reject|edit|trail):([A-Za-z0-9_-]{1,80})$/.exec(data);
    if (!m) { await ans('Unknown action'); return { action: 'unknown' }; }
    const action = m[1];
    const planId = m[2];
    if (action === 'edit') {
      await ans('Edit this plan in the NEXUS dashboard → Trade Signals');
      return { action: 'edit' };
    }
    if (action === 'trail') {
      const cur = await nexus.getPlan(planId);
      if (!cur || !cur.ok || !cur.plan) { await ans('Plan not found', true); return { action: 'trail', ok: false }; }
      if (cur.plan.status !== 'pending') { await ans(`Already ${cur.plan.status} — trail unchanged`, true); return { action: 'trail', ok: false }; }
      const out = await nexus.patchPlan(planId, { trailEnabled: !cur.plan.trailEnabled });
      if (out && out.ok && out.plan) {
        const res = await nexus.agentRecords({ planId, kind: 'signal', limit: 5 });
        const rec = res && res.ok && res.records && res.records[0];
        if (rec) await refreshCardForPlan(rec.id, out.plan, `Trail ${out.plan.trailEnabled ? 'ON' : 'OFF'} — review and approve`);
        await ans(`Trail ${out.plan.trailEnabled ? 'ON' : 'OFF'} — card updated`);
        return { action: 'trail', ok: true };
      }
      await ans(codeText(out), true);
      return { action: 'trail', ok: false };
    }
    const result = action === 'reject' ? await handleReject(q, planId)
      : await handleApprove(q, planId, action === 'confirm');
    return result;
  }

  async function onCommand(cmd) {
    const reply = (text, extra = {}) => sendTopic(text, extra);
    if (cmd.name === 'status') {
      const engine = await nexus.engineStatus();
      const settingsOut = await settings();
      const summary = await nexus.agentSummary();
      const lines = ['<b>Executor status</b>'];
      if (!engine || !engine.online) {
        lines.push(`Engine: <b>OFFLINE</b>${engine && engine.error ? ' — ' + escHtml(engine.error) : ''}`);
      } else {
        const s = engine.status || {};
        lines.push(`Engine: <b>ONLINE</b>${s.halted ? ' · <b>HALTED</b>' : ''} · venue ${escHtml(s.venue || '—')}`);
        lines.push(`Open positions: ${(s.open_positions || []).length} · awaiting engine approval: ${(s.awaiting_approval || []).length}`);
        const modes = (s.modes || []).map(mm => `${mm.source}=${mm.mode}`).join(', ');
        if (modes) lines.push(`Modes: ${escHtml(modes)}`);
      }
      lines.push(`Auto-approve setting: <b>${settingsOut.autoApprove ? 'ON' : 'OFF'}</b> (still only when engine mode is auto/auto_small)`);
      if (summary && summary.ok && summary.counts) lines.push(`Records: ${escHtml(JSON.stringify(summary.counts.byState || {}))}`);
      lines.push('Commands: /auto on|off [source] · /positions · /close [SYMBOL|all] · /kill CONFIRM · /resume CONFIRM');
      return reply(lines.join('\n'));
    }
    if (cmd.name === 'positions') {
      const engine = await nexus.engineStatus();
      if (!engine || !engine.online) return reply(`Engine offline: ${escHtml(engine && engine.error)}`);
      const open = engine.status.open_positions || [];
      if (!open.length) return reply('No open positions.');
      const lines = ['<b>Open positions</b>'];
      for (const p of open) {
        lines.push(`• <b>${escHtml(p.symbol)} ${escHtml(String(p.side || '').toUpperCase())}</b> · ${escHtml(p.status)} · qty ${fmt(p.qty)} · entry ${fmt(p.avg_fill_price != null ? p.avg_fill_price : p.entry_price)} · stop ${fmt(p.stop)}${p.take_profit != null ? ' · tp ' + fmt(p.take_profit) : ''}${p.realized_pnl != null ? ' · pnl ' + fmt(p.realized_pnl, 2) : ''}`);
      }
      return reply(lines.join('\n').slice(0, 3800));
    }
    if (cmd.name === 'auto') {
      const args = (cmd.args || '').trim().split(/\s+/).filter(Boolean);
      const on = (args[0] || '').toLowerCase() === 'on';
      const off = (args[0] || '').toLowerCase() === 'off';
      if (!on && !off) return reply('Usage: /auto on [source] · /auto off [source]');
      const sources = args[1] ? [args[1]] : AUTOTRADE_SOURCES;
      if (on) {
        const st = await nexus.patchSettings(actor, { autoApprove: true });
        if (!st || !st.ok) return reply(`Could not enable auto: ${escHtml(st && st.error)}`);
        const done = [];
        for (const src of sources) {
          const out = await nexus.setMode(src, 'auto_small', 'owner /auto on via Executor');
          done.push(`${src}=${out && out.ok ? 'auto_small' : 'FAILED ' + (out && (out.error || out.code))}`);
        }
        return reply(`⚠ <b>Auto mode ON</b> (owner only, testnet first)\nEngine modes set: ${escHtml(done.join(', '))}\nAuto-approval still requires the engine preview to report auto or auto_small.`);
      }
      const st = await nexus.patchSettings(actor, { autoApprove: false });
      if (!st || !st.ok) return reply(`Could not disable auto: ${escHtml(st && st.error)}`);
      const done = [];
      for (const src of sources) {
        const out = await nexus.setMode(src, 'approve_each', 'owner /auto off via Executor');
        done.push(`${src}=${out && out.ok ? 'approve_each' : 'FAILED ' + (out && (out.error || out.code))}`);
      }
      return reply(`🛑 <b>Auto mode OFF</b> — new signals need owner approval.\nEngine modes: ${escHtml(done.join(', '))}`);
    }
    if (cmd.name === 'close') {
      const arg = (cmd.args || '').trim().toUpperCase();
      const symbol = arg && arg !== 'ALL' ? arg.replace(/[^A-Z0-9]/g, '') : null;
      const out = await nexus.close(symbol, 'owner /close via Executor');
      if (!out || out.errors) {
        const done = (out && out.closed) || [];
        return reply(`Close ${symbol || 'all'}: closed ${done.length}${out && out.errors && out.errors.length ? '\nErrors: ' + escHtml(out.errors.join('; ')) : ''}${!done.length && !(out && out.errors) ? '\n' + escHtml(out && (out.error || out.code) || 'nothing closed') : ''}`);
      }
      if (out.ok === false && out.errors && out.errors.length) {
        return reply(`Close failed: ${escHtml(out.errors.join('; '))}`);
      }
      return reply(`✅ Closed ${(out.closed || []).length} trade(s)${symbol ? ' on ' + escHtml(symbol) : ''}.${out.errors && out.errors.length ? '\nErrors: ' + escHtml(out.errors.join('; ')) : ''}`);
    }
    if (cmd.name === 'kill') {
      if ((cmd.args || '').trim().toUpperCase() !== 'CONFIRM') {
        return reply('🛑 <b>Kill switch</b> closes all open positions, cancels resting entries and halts the engine.\nSend <code>/kill CONFIRM</code> to execute.');
      }
      const out = await nexus.kill('owner /kill via Executor');
      const closed = (out && out.closed && out.closed.length) || 0;
      return reply(`🛑 <b>KILL executed</b>\nClosed: ${closed} · errors: ${(out && out.errors && out.errors.length) || 0}${out && out.errors && out.errors.length ? '\n' + escHtml(out.errors.join('; ')).slice(0, 1200) : ''}\nOnly the owner can send /resume CONFIRM.`);
    }
    if (cmd.name === 'resume') {
      if ((cmd.args || '').trim().toUpperCase() !== 'CONFIRM') {
        return reply('Resume is owner-only. Send <code>/resume CONFIRM</code> after checking the exchange has no open positions.');
      }
      const out = await nexus.resume('owner /resume via Executor');
      if (out && out.halted === false) return reply('✅ Engine resumed. Risk gates remain active.');
      return reply(`Resume failed: ${escHtml(out && (out.error || out.code) || 'unknown error')}`);
    }
    if (cmd.name === 'start' || cmd.name === 'help') {
      return reply('<b>Executor</b>\n/status · /positions · /auto on|off [source]\n/close [SYMBOL|all] · /kill CONFIRM · /resume CONFIRM\nApprove/Reject/Edit/Trail buttons on trade cards are owner-only.');
    }
    return { ignored: true };
  }

  async function onUpdate(u) {
    if (!isOwner(u, cfg.ownerId)) {
      if (u && u.callback_query) await bot.answer(u.callback_query.id, 'Not authorized');
      return { action: 'unauthorized' };
    }
    if (u.callback_query) return serialize(() => onCallback(u.callback_query));
    const msg = u.message;
    if (!msg || !msg.text) return { action: 'ignored' };
    const cmd = parseCommand(msg.text, botUsername);
    if (!cmd || cmd.ignored) return { action: 'ignored' };
    return serialize(() => onCommand(cmd));
  }

  return {
    actor, tick, onUpdate, onCommand, onCallback,
    handleApprove, handleReject, cardButtons, confirmButtons,
    _internal: { advanceSequential, engineTargetStatus, tradeSummary, planSummaryText },
  };
}

module.exports = { createAgent2, cardButtons, confirmButtons, engineTargetStatus, tradeSummary, planSummaryText };
