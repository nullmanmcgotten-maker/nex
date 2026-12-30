'use strict';
/**
 * telegramApprovals.js — owner-only Telegram inline approval buttons (Phase 3).
 *
 * Polls Telegram getUpdates for callback_query updates and routes
 *   plan:approve:<id>   -> plans.approve(id, { source: 'telegram' })
 *   plan:confirm:<id>   -> plans.approve(id, { source: 'telegram', confirmPriceMove: true })
 *   plan:reject:<id>    -> plans.reject(id, { source: 'telegram' })
 *   plan:edit:<id>      -> tells the operator to edit in the dashboard
 *   plan:trail:<id>     -> toggles trailing exits on the pending plan and refreshes the card
 *
 * Security:
 *   - callbacks are accepted ONLY from the owner's numeric user id
 *     (opts.ownerIds / TELEGRAM_OWNER_ID / telegram.ownerId / numeric private chatId),
 *   - anything else is answered "Not authorized" and ignored,
 *   - duplicate taps are safe: the plan store claims the status synchronously
 *     and the engine dedupes the signal id.
 *
 * The getUpdates offset persists to data/plans/telegram-offset.json so a
 * restart does not replay already-handled updates.
 */
const fs = require('fs');
const path = require('path');

const CALLBACK_RE = /^plan:(approve|reject|edit|confirm|trail):([A-Za-z0-9_-]{1,80})$/;

function normalizeOwnerIds(raw) {
  const list = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(/[,\s]+/);
  const out = new Set();
  for (const v of list) {
    const s = String(v == null ? '' : v).trim();
    if (/^-?\d+$/.test(s)) out.add(s);
  }
  return out;
}

function createTelegramApprovals(opts = {}) {
  if (!opts.plans) throw new Error('createTelegramApprovals needs plans');
  if (typeof opts.api !== 'function') throw new Error('createTelegramApprovals needs api(method, payload)');
  const api = opts.api;
  const plans = opts.plans;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const dataDir = path.resolve(opts.dataDir || path.join(__dirname, '..', 'data', 'plans'));
  const offsetFile = opts.offsetFile || path.join(dataDir, 'telegram-offset.json');
  const pollTimeoutSec = Number.isFinite(opts.pollTimeoutSec) ? opts.pollTimeoutSec : 25;
  const retryMs = Number.isFinite(opts.retryMs) ? opts.retryMs : 3000;
  const sendConfirmMessage = opts.sendConfirmMessage !== false;

  let ownerIds = normalizeOwnerIds(opts.ownerIds);
  let offset = 0;
  let running = false;
  let polling = false;
  let timer = null;
  let stopped = false;
  const seenUpdateIds = new Set();

  function loadOffset() {
    try {
      const j = JSON.parse(fs.readFileSync(offsetFile, 'utf8'));
      if (Number.isFinite(Number(j.offset))) offset = Math.max(offset, Number(j.offset));
    } catch (_) { /* fresh */ }
  }
  function saveOffset() {
    try {
      fs.mkdirSync(path.dirname(offsetFile), { recursive: true });
      const tmp = `${offsetFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ offset, updatedAt: Date.now() }), { mode: 0o600 });
      fs.renameSync(tmp, offsetFile);
    } catch (e) {
      log('warn', 'telegram approvals offset save failed', { err: e && e.message });
    }
  }

  function ownerList() {
    if (ownerIds.size) return ownerIds;
    if (typeof opts.getOwnerIds === 'function') {
      try { ownerIds = normalizeOwnerIds(opts.getOwnerIds()); } catch (_) {}
    }
    return ownerIds;
  }

  async function answer(callbackQueryId, text, showAlert = false) {
    if (!callbackQueryId) return;
    try {
      await api('answerCallbackQuery', {
        callback_query_id: String(callbackQueryId),
        text: String(text || '').slice(0, 180),
        show_alert: !!showAlert,
      });
    } catch (e) {
      log('warn', 'answerCallbackQuery failed', { err: e && e.message });
    }
  }

  function reasonText(res) {
    switch (res && res.code) {
      case 'expired': return 'Plan expired — no order sent';
      case 'already_acted': return `Already ${res.status || 'handled'} — no second order`;
      case 'in_progress': return 'Already being submitted…';
      case 'not_found': return 'Plan not found';
      case 'price_moved': return `Price moved ${res.movedR != null ? res.movedR + 'R' : 'too far'} — needs confirmation`;
      default: return (res && res.error) ? String(res.error).slice(0, 170) : 'Could not process';
    }
  }

  async function handleApprove(id, cb, confirm = false) {
    const out = await plans.approve(id, { source: 'telegram', confirmPriceMove: confirm });
    if (out && out.ok) {
      await answer(cb.id, `✅ Approved · ${out.plan ? out.plan.status : 'sent'}`);
      return out;
    }
    if (out && out.code === 'price_moved') {
      await answer(cb.id, `⚠ Price moved ${out.movedR}R (>0.25R) — confirm first`, true);
      if (sendConfirmMessage && cb.message && cb.message.chat && cb.message.chat.id != null) {
        try {
          await api('sendMessage', {
            chat_id: cb.message.chat.id,
            text: `⚠ <b>${String(out.plan?.symbol || '')}</b> price moved <b>${out.movedR}R</b> since the plan (entry ${out.entry}, now ${out.price}).\nApprove again to confirm this entry.`,
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: [[
              { text: '✅ Confirm anyway', callback_data: `plan:confirm:${id}`.slice(0, 64) },
              { text: '❌ Reject', callback_data: `plan:reject:${id}`.slice(0, 64) },
            ]] },
          });
        } catch (e) {
          log('warn', 'price-move confirm message failed', { err: e && e.message });
        }
      }
      return out;
    }
    await answer(cb.id, reasonText(out), true);
    return out;
  }

  /** Process one Telegram update. Returns a small result description (for tests). */
  async function handleUpdate(update) {
    if (!update || typeof update !== 'object') return { handled: false };
    if (update.callback_query) {
      const cb = update.callback_query;
      const fromId = cb.from && cb.from.id != null ? String(cb.from.id) : '';
      const owners = ownerList();
      if (!fromId || !owners.size || !owners.has(fromId)) {
        await answer(cb.id, 'Not authorized');
        log('warn', 'rejected telegram callback from non-owner', { fromId: fromId ? fromId.slice(0, 6) + '…' : '' });
        return { handled: true, action: 'unauthorized' };
      }
      const data = String(cb.data || '');
      const m = CALLBACK_RE.exec(data);
      if (!m) {
        await answer(cb.id, 'Unknown action');
        return { handled: true, action: 'unknown' };
      }
      const action = m[1];
      const id = m[2];
      if (action === 'edit') {
        await answer(cb.id, 'Edit this plan in the NEXUS dashboard');
        return { handled: true, action: 'edit' };
      }
      if (action === 'trail') {
        if (typeof plans.get !== 'function' || typeof plans.patchPlan !== 'function') {
          await answer(cb.id, 'Trail toggle is unavailable', true);
          return { handled: true, action: 'trail', result: { ok: false, code: 'unsupported' } };
        }
        const current = plans.get(id);
        if (!current) {
          await answer(cb.id, 'Plan not found', true);
          return { handled: true, action: 'trail', result: { ok: false, code: 'not_found' } };
        }
        if (current.status !== 'pending') {
          await answer(cb.id, `Already ${current.status} — no change`, true);
          return { handled: true, action: 'trail', result: { ok: false, code: 'not_pending', status: current.status } };
        }
        const out = await plans.patchPlan(id, { trailEnabled: !current.trailEnabled }, {});
        if (out && out.ok) {
          const on = !!(out.plan && out.plan.trailEnabled);
          await answer(cb.id, `Trail ${on ? 'ON' : 'OFF'} — card updated`);
        } else {
          await answer(cb.id, reasonText(out), true);
        }
        return { handled: true, action: 'trail', result: out };
      }
      if (action === 'reject') {
        const out = await plans.reject(id, { source: 'telegram' });
        if (out && out.ok) await answer(cb.id, '❌ Rejected — no order sent');
        else await answer(cb.id, reasonText(out), true);
        return { handled: true, action: 'reject', result: out };
      }
      const out = await handleApprove(id, cb, action === 'confirm');
      return { handled: true, action, result: out };
    }
    // Non-callback updates (messages, edited messages, etc.) are ignored.
    return { handled: false };
  }

  async function pollOnce() {
    if (polling) return { skipped: true };
    polling = true;
    try {
      const payload = { offset: offset || undefined, timeout: pollTimeoutSec, allowed_updates: ['callback_query'] };
      if (payload.offset === undefined) delete payload.offset;
      const updates = await api('getUpdates', payload, { timeoutMs: (pollTimeoutSec + 10) * 1000 });
      const list = Array.isArray(updates) ? updates : [];
      let handled = 0;
      for (const u of list) {
        const uid = u && u.update_id;
        if (Number.isFinite(Number(uid))) {
          const n = Number(uid);
          if (seenUpdateIds.has(n)) { offset = Math.max(offset, n + 1); continue; }
          seenUpdateIds.add(n);
          if (seenUpdateIds.size > 500) {
            const first = seenUpdateIds.values().next().value;
            seenUpdateIds.delete(first);
          }
          try { await handleUpdate(u); } catch (e) { log('warn', 'telegram update error', { err: e && e.message }); }
          offset = Math.max(offset, n + 1);
          handled++;
        } else {
          try { await handleUpdate(u); } catch (e) { log('warn', 'telegram update error', { err: e && e.message }); }
          handled++;
        }
      }
      if (list.length) saveOffset();
      return { handled, offset };
    } finally {
      polling = false;
    }
  }

  function schedule(delayMs) {
    if (stopped) return;
    timer = setTimeout(async () => {
      timer = null;
      try {
        await pollOnce();
        schedule(0);
      } catch (e) {
        log('warn', 'telegram approvals poll failed', { err: e && e.message });
        schedule(retryMs);
      }
    }, delayMs);
    if (timer.unref) timer.unref();
  }

  function start() {
    if (running) return;
    stopped = false;
    running = true;
    loadOffset();
    schedule(0);
  }

  function stop() {
    stopped = true;
    running = false;
    if (timer) { clearTimeout(timer); timer = null; }
  }

  loadOffset();
  return {
    handleUpdate, pollOnce, start, stop,
    get offset() { return offset; },
    setOwnerIds(ids) { ownerIds = normalizeOwnerIds(ids); },
    ownerIds: () => Array.from(ownerList()),
  };
}

module.exports = { createTelegramApprovals, normalizeOwnerIds, CALLBACK_RE };
