'use strict';
// Trade agent: the only bot that can approve. It never sends orders itself; it asks the app to approve a plan.
function cardText(p) {
  const targets = (p.targets || []).map(t => `${t.label}: ${t.price ?? 'trailing'} (${t.pct}%)`).join('\n');
  return `${p.symbol} ${String(p.side).toUpperCase()} from ${p.source}\nEntry ${p.entryPrice}\nStop ${p.stop}\n${targets}\n` +
    `Planned qty ${p.qty}, planned loss at stop ${p.moneyLostIfStop} USDT\nThe engine sizes the order itself, so check its quantity.`;
}

function createTradeAgent({ nexus, bot, ownerId, log = console }) {
  const sent = new Set();
  const owner = String(ownerId);
  async function tick() {
    const res = await nexus.pendingPlans();
    if (!res.ok) throw new Error(res.error || 'plans unavailable');
    for (const p of res.plans) {
      const key = `${p.id}:${p.updatedAt || ''}`;
      if (sent.has(key)) continue;
      await bot.send(owner, cardText(p), { reply_markup: { inline_keyboard: [[
        { text: 'Approve', callback_data: `a:${p.id}` }, { text: 'Reject', callback_data: `r:${p.id}` },
      ]] } });
      sent.add(key);
    }
  }
  async function onUpdate(u) {
    const q = u.callback_query;
    if (!q) return;
    if (String(q.from.id) !== owner) { log.error('ignored tap from', q.from.id); return; }
    const m = /^([ar]):(.+)$/.exec(q.data || '');
    if (!m) return;
    await bot.call('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
    const out = m[1] === 'a' ? await nexus.approve(m[2]) : await nexus.reject(m[2]);
    const result = out.ok ? (out.plan?.status || out.status || 'done') : `not done: ${out.error || out.code}`;
    await bot.send(owner, `${m[2]}: ${result}`);
  }
  return { tick, onUpdate };
}
module.exports = { createTradeAgent, cardText };
