'use strict';
// Trade agent: the optional separate-bot approval surface. It never sends orders
// itself; it asks the app to approve a plan. Server-side built-in approvals stay
// the default sender; run this bot only after removing telegramApprovals.start().
function fmt(v, dp = 6) {
  if (v == null || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return String(Math.round(n * Math.pow(10, dp)) / Math.pow(10, dp));
}
function splitText(p) {
  if (!p.trailEnabled) return '100% single TP';
  const s = Array.isArray(p.split) ? p.split : [40, 30, 30];
  return s.map((x, i) => `${x}% TP${i + 1}${i === s.length - 1 ? ' (runner)' : ''}`).join(' / ');
}
function cardText(p) {
  const side = String(p.side || '').toUpperCase();
  const tps = (p.targets || []).map(t => t.price == null
    ? `${t.label} runner (${t.pct}%)`
    : `${t.label} ${fmt(t.price)} (${t.pct}%${t.r != null ? ' · ' + fmt(t.r, 2) + 'R' : ''})`).join(' · ');
  const lines = [
    `${p.symbol} ${side} from ${p.source || 'manual'} (plan ${p.id})`,
    `${p.timeframe ? p.timeframe + ' · ' : ''}Entry ${p.entry?.type || 'market'} ${fmt(p.entryPrice)} · Stop ${fmt(p.stop)} · R ${fmt(p.rValue)}`,
    `Targets: ${tps}`,
    `Split: ${splitText(p)} · Trail: ${p.trailEnabled ? 'ON' : 'OFF'}`,
  ];
  const pv = p.enginePreview;
  if (pv && pv.ok) {
    lines.push(`Engine sizing: Qty ${fmt(pv.qty, 8)} · Notional ${fmt(pv.notional_usd, 2)} · Risk ${fmt(pv.risk_usd, 2)} (${fmt(pv.risk_pct, 2)}%) · Leverage ${fmt(pv.leverage, 2)}x`);
    lines.push(`Engine mode: ${String(pv.mode || '').toUpperCase()}${pv.will_send === false ? ' — approving records the plan but sends NO order' : ' — approval will send an order'}`);
  } else if (pv) {
    lines.push(`WARNING Engine preview: ${pv.mode ? String(pv.mode).toUpperCase() + ' · ' : ''}${pv.code || 'unavailable'} — ${pv.reason || pv.error || 'engine sizing unavailable'}`);
    if (pv.will_send === false) lines.push('WARNING: Engine mode is Shadow/Paper — approving records the plan but sends NO order.');
  } else {
    lines.push('WARNING: Engine sizing not checked yet — planner estimate only.');
  }
  lines.push(`Planner estimate: Qty ${fmt(p.qty, 8)} · Value ${fmt(p.positionValue, 2)} · Leverage ${fmt(p.leverage, 2)}x · Margin ${fmt(p.margin, 2)}`);
  lines.push(`Lost if stop hit: ${fmt(pv && pv.ok && pv.risk_usd != null ? pv.risk_usd : p.moneyLostIfStop, 2)} (risk ${fmt(pv && pv.ok && pv.risk_pct != null ? pv.risk_pct : p.riskPct, 2)}% · costs ${fmt(p.costR, 3)}R)`);
  if (p.submittedQty != null) lines.push(`Engine submitted qty: ${fmt(p.submittedQty, 8)}`);
  if (p.warnings && p.warnings.length) lines.push(`WARNING: ${p.warnings.join('; ')}`);
  lines.push(`Expires ${new Date(p.expiresAt).toLocaleString()} · status ${p.status}`);
  return lines.join('\n');
}
function cardButtons(p) {
  const id = String(p.id);
  return {
    inline_keyboard: [
      [
        { text: '✅ Approve', callback_data: `a:${id}`.slice(0, 64) },
        { text: '✏️ Edit', callback_data: `e:${id}`.slice(0, 64) },
        { text: '❌ Reject', callback_data: `r:${id}`.slice(0, 64) },
      ],
      [
        { text: p.trailEnabled ? '🔁 Trail: ON' : '🔁 Trail: OFF', callback_data: `t:${id}`.slice(0, 64) },
      ],
    ],
  };
}
function confirmButtons(id) {
  return {
    inline_keyboard: [[
      { text: '✅ Confirm anyway', callback_data: `c:${String(id)}`.slice(0, 64) },
      { text: '❌ Reject', callback_data: `r:${String(id)}`.slice(0, 64) },
    ]],
  };
}

function createTradeAgent({ nexus, bot, ownerId, log = console }) {
  const sent = new Set();
  const owner = String(ownerId);

  async function sendCard(plan, note) {
    await bot.send(owner, `${note ? note + '\n\n' : ''}${cardText(plan)}`, { reply_markup: cardButtons(plan) });
    sent.add(`${plan.id}:${plan.updatedAt || ''}`);
  }

  async function tick() {
    const res = await nexus.pendingPlans();
    if (!res.ok) throw new Error(res.error || 'plans unavailable');
    for (const p of res.plans) {
      const key = `${p.id}:${p.updatedAt || ''}`;
      if (sent.has(key)) continue;
      let plan = p;
      // Show the engine's own sizing when the preview endpoint is available.
      if (typeof nexus.refreshPreview === 'function') {
        try {
          const fresh = await nexus.refreshPreview(p.id);
          if (fresh && fresh.ok && fresh.plan) plan = fresh.plan;
        } catch (_) { /* fall back to the stored preview */ }
      }
      await sendCard(plan);
    }
  }

  async function onUpdate(u) {
    const q = u && u.callback_query;
    if (!q) return;
    const answer = (text, alert = false) => bot.call('answerCallbackQuery', {
      callback_query_id: q.id, text: String(text || '').slice(0, 180), show_alert: !!alert,
    }).catch(() => {});
    if (String(q.from && q.from.id) !== owner) {
      log.error('ignored tap from', q.from && q.from.id);
      await answer('Not authorized');
      return;
    }
    const m = /^([aertc]):(.+)$/.exec(q.data || '');
    if (!m) { await answer('Unknown action'); return; }
    const action = m[1];
    const id = m[2];
    if (action === 'e') {
      await answer('Edit this plan in the NEXUS dashboard');
      await bot.send(owner, `${id}: edit this plan in the NEXUS dashboard (entry, stop, targets, split, risk, trail).`);
      return;
    }
    if (action === 'r') {
      await answer('Rejecting…');
      const out = await nexus.reject(id, { source: 'telegram' });
      const result = out.ok ? (out.plan?.status || 'rejected') : `not done: ${out.error || out.code}`;
      await bot.send(owner, `${id}: ${result}`);
      return;
    }
    if (action === 't') {
      await answer('Toggling trail…');
      if (typeof nexus.getPlan !== 'function' || typeof nexus.patchPlan !== 'function') {
        await bot.send(owner, `${id}: trail toggle unavailable`);
        return;
      }
      const cur = await nexus.getPlan(id);
      if (!cur || !cur.ok || !cur.plan) {
        await bot.send(owner, `${id}: not done: ${(cur && (cur.error || cur.code)) || 'plan not found'}`);
        return;
      }
      if (cur.plan.status !== 'pending') {
        await bot.send(owner, `${id}: already ${cur.plan.status} — trail unchanged`);
        return;
      }
      const out = await nexus.patchPlan(id, { trailEnabled: !cur.plan.trailEnabled });
      if (out && out.ok && out.plan) {
        await sendCard(out.plan, `Trail ${out.plan.trailEnabled ? 'ON' : 'OFF'}`);
      } else {
        await bot.send(owner, `${id}: trail not changed: ${(out && (out.error || out.code)) || 'rejected'}`);
      }
      return;
    }
    await answer('Submitting…');
    const out = await nexus.approve(id, action === 'c' ? { confirmPriceMove: true } : {});
    if (out && out.ok) {
      await bot.send(owner, `${id}: ${out.plan?.status || out.status || 'done'}`);
      return;
    }
    if (out && out.code === 'price_moved') {
      await bot.send(owner,
        `WARNING ${id}: price moved ${out.movedR}R (limit 0.25R). Entry ${out.entry}, now ${out.price}. Confirm to send.`,
        { reply_markup: confirmButtons(id) });
      return;
    }
    await bot.send(owner, `${id}: not done: ${(out && (out.error || out.code)) || 'failed'}`);
  }
  return { tick, onUpdate };
}
module.exports = { createTradeAgent, cardText, cardButtons, confirmButtons };
