'use strict';
// Signals agent: scores every hub record. A and B are sent at once, C goes into an hourly digest.
const { scoreSignal } = require('../lib/score');

function createSignalsAgent({ nexus, bot, journal, chatId, now = Date.now, startedAt = now(), log = console }) {
  const digest = journal.rows.filter(r => r.tier === 'C' && r.createdAt > startedAt - 3600_000);
  async function tick() {
    // Re-read the whole window each time; the journal prevents repeats and failed sends are retried.
    const res = await nexus.signals(startedAt - 24 * 3600_000);
    if (!res.ok) throw new Error(res.error || 'hub unavailable');
    const all = [...res.signals].sort((a, b) => a.createdAt - b.createdAt);
    for (const sig of all) {
      if (journal.has(sig.id) || sig.type !== 'signal') continue;
      const { score, tier, why } = scoreSignal(sig, all);
      const row = { id: sig.id, symbol: sig.symbol, side: sig.side, timeframe: sig.timeframe, source: sig.source,
        price: sig.price, createdAt: sig.createdAt, score, tier };
      const stale = sig.missed === true || (sig.expiresAt && sig.expiresAt <= now());
      if (stale) row.tier = 'MISSED';
      else if (tier === 'A' || tier === 'B') {
        try {
          await bot.send(chatId, `${tier} ${sig.symbol} ${sig.side.toUpperCase()} ${sig.timeframe || ''}\nPrice ${sig.price}\nScore ${score}: ${why.join(', ')}\n${(sig.reasons || []).join('\n')}`);
        } catch (e) { log.error('send failed, will retry', sig.id, e.message); continue; }
      } else if (tier === 'C') digest.push(row);
      journal.add(row);
    }
  }
  async function flushDigest() {
    if (!digest.length) return;
    const batch = digest.slice(0, 30);
    await bot.send(chatId, 'Lower-score signals\n' + batch.map(r => `${r.symbol} ${r.side} ${r.timeframe} (${r.score})`).join('\n'));
    digest.splice(0, batch.length);
  }
  return { tick, flushDigest };
}
module.exports = { createSignalsAgent };
