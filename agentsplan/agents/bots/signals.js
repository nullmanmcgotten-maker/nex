'use strict';
// Signals agent: scores every hub record. A and B are sent at once with a
// "Plan this trade" button; C goes into an hourly digest. Scores use recorded
// outcomes for each source/setup, never how confident a message sounds.
const crypto = require('crypto');
const { scoreSignal, setupOf } = require('../lib/score');

function planToken(id) {
  return crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 12);
}

function createSignalsAgent({ nexus, bot, journal, chatId, outcomes, onAlert, now = Date.now, startedAt = now(), log = console }) {
  const digest = journal.rows.filter(r => r.tier === 'C' && r.createdAt > startedAt - 3600_000);
  const owner = String(chatId);

  async function tick() {
    // Re-read the whole window each time; the journal prevents repeats and failed sends are retried.
    const res = await nexus.signals(startedAt - 24 * 3600_000);
    if (!res.ok) throw new Error(res.error || 'hub unavailable');
    const all = [...res.signals].sort((a, b) => a.createdAt - b.createdAt);
    for (const sig of all) {
      const planMeta = (s) => {
        const out = {};
        for (const k of ['entryType', 'exitPlan', 'takeProfit', 'split', 'trailEnabled', 'trailMode', 'atr', 'feeRate', 'slippageRate']) {
          if (s[k] !== undefined) out[k] = s[k];
        }
        return out;
      };
      if (journal.has(sig.id) || sig.type !== 'signal' || sig.missed) {
        if (sig.missed && !journal.has(sig.id)) {
          const { score, tier, why, grade, n } = scoreSignal(sig, all, { outcomes: outcomes ? outcomes.rows : [] });
          journal.add({
            id: sig.id, symbol: sig.symbol, side: sig.side, timeframe: sig.timeframe, source: sig.source,
            setup: setupOf(sig), price: sig.price, entry: sig.entry, stop: sig.stop, targets: sig.targets,
            ...planMeta(sig),
            reasons: sig.reasons || [], createdAt: sig.createdAt, candleTime: sig.candleTime || null, score, tier: 'MISSED', why: why.slice(0, 4),
            grade, evidenceN: n, token: planToken(sig.id),
          });
        }
        continue;
      }
      const { score, tier, why, grade, n } = scoreSignal(sig, all, { outcomes: outcomes ? outcomes.rows : [] });
      const row = {
        id: sig.id, symbol: sig.symbol, side: sig.side, timeframe: sig.timeframe, source: sig.source,
        setup: setupOf(sig), price: sig.price, entry: sig.entry, stop: sig.stop, targets: sig.targets,
        ...planMeta(sig),
        reasons: sig.reasons || [], createdAt: sig.createdAt, candleTime: sig.candleTime || null, score, tier, why: why.slice(0, 4),
        grade, evidenceN: n, token: planToken(sig.id),
      };
      const stale = sig.missed === true || (sig.expiresAt && sig.expiresAt <= now());
      if (stale) row.tier = 'MISSED';
      else if (tier === 'A' || tier === 'B') {
        const text = `${tier} ${sig.symbol} ${sig.side.toUpperCase()} ${sig.timeframe || ''}\n` +
          `Price ${sig.price}\nScore ${score}: ${why.join(', ')}\n${(sig.reasons || []).join('\n')}`;
        try {
          await bot.send(chatId, text, {
            reply_markup: { inline_keyboard: [[{ text: '📋 Plan this trade', callback_data: `plan:${row.token}` }]] },
          });
        } catch (e) { log.error('send failed, will retry', sig.id, e.message); continue; }
        if (typeof onAlert === 'function') {
          Promise.resolve().then(() => onAlert(sig, row)).catch(e => log.error('alert hook failed', sig.id, e.message));
        }
      } else if (tier === 'C') digest.push(row);
      journal.add(row);
    }
  }

  async function flushDigest() {
    if (!digest.length) return;
    const batch = digest.slice(0, 30);
    await bot.send(chatId, 'Lower-score signals\n' + batch.map(r => `${r.symbol} ${r.side} ${r.timeframe} (${r.score}, grade ${r.grade || 'C'})`).join('\n'));
    digest.splice(0, batch.length);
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
      return { action: 'unauthorized' };
    }
    const m = /^plan:([a-f0-9]{6,16})$/.exec(q.data || '');
    if (!m) { await answer('Unknown action'); return { action: 'unknown' }; }
    const row = journal.rows.find(r => r.token === m[1]);
    if (!row) { await answer('Signal not found', true); return { action: 'plan', ok: false, code: 'not_found' }; }
    if (row.tier === 'MISSED') { await answer('This signal is stale (MISSED) — no plan created', true); return { action: 'plan', ok: false, code: 'missed' }; }
    await answer('Creating plan…');
    if (typeof nexus.createPlan !== 'function') {
      await bot.send(owner, `${row.symbol}: plan endpoint is not available`);
      return { action: 'plan', ok: false, code: 'unsupported' };
    }
    const out = await nexus.createPlan({
      signalId: row.id, symbol: row.symbol, side: row.side, source: row.source,
      timeframe: row.timeframe, price: row.price, reasons: row.reasons || [],
    });
    if (out && out.ok && out.plan) {
      const p = out.plan;
      const pv = p.enginePreview;
      const mode = pv && pv.mode ? ` · engine ${String(pv.mode).toUpperCase()}` : '';
      const warn = pv && pv.will_send === false ? ' (no order will be sent in this mode)' : '';
      await bot.send(owner, `${row.symbol} plan ${p.id} created${mode}${warn}. Review the plan card and edit or approve it there.`);
      return { action: 'plan', ok: true, plan: p };
    }
    await bot.send(owner, `${row.symbol}: could not create plan: ${(out && (out.error || out.code)) || 'unknown error'}`);
    return { action: 'plan', ok: false, error: out && (out.error || out.code) };
  }
  return { tick, flushDigest, onUpdate };
}
module.exports = { createSignalsAgent, planToken };
