'use strict';
// Agent 4 — Arbitrage Man. Scans post-cost cross-venue gaps (spot vs perp),
// records them as kind=arb SHADOW records, tracks shadow marks over time and
// posts in Arbitrage. Arbitrage records are directional:false, side:null and
// can never enter the trade state machine or reach the execution engine.
const { fetchPriceMaps, findArb } = require('./lib/arbSource');
const { escHtml, fmt, parseCommand, isOwner } = require('./lib/util');

function topicExtra(cfg, key) {
  const id = cfg.topics && cfg.topics[key];
  return id ? { message_thread_id: id } : undefined;
}
function markShadow(rec, maps, costPct, at) {
  const spot = maps && maps.spot ? maps.spot.get(rec.symbol) : null;
  const perp = maps && maps.perp ? maps.perp.get(rec.symbol) : null;
  if (!(spot > 0) || !(perp > 0)) return null;
  const priceFor = (venue) => venue === 'spot' ? spot : venue === 'perp' ? perp : null;
  const buyNow = priceFor(rec.buy && rec.buy.venue);
  const sellNow = priceFor(rec.sell && rec.sell.venue);
  if (!(buyNow > 0) || !(sellNow > 0)) return null;
  const origBuy = Number(rec.buy.price), origSell = Number(rec.sell.price);
  const grossNowPct = ((sellNow - buyNow) / buyNow) * 100;
  const netNowPct = grossNowPct - costPct;
  // Hypothetical shadow PnL of the two legs entered at the recorded prices:
  // long buy leg + short sell leg, marked at current prices, less costs.
  const buyLegPct = ((buyNow - origBuy) / origBuy) * 100;
  const sellLegPct = ((origSell - sellNow) / origSell) * 100;
  const hypoPct = buyLegPct + sellLegPct - costPct;
  const s = rec.shadow || {};
  const bestBest = Math.max(Number(s.bestNetPct != null ? s.bestNetPct : rec.netPct || 0), netNowPct);
  return {
    ...s,
    observedAt: rec.observedAt,
    lastCheckedAt: at,
    markBuy: buyNow,
    markSell: sellNow,
    markGrossPct: Math.round(grossNowPct * 10000) / 10000,
    markNetPct: Math.round(netNowPct * 10000) / 10000,
    entryGrossPct: rec.grossPct,
    entryNetPct: rec.netPct,
    bestNetPct: Math.round(bestBest * 10000) / 10000,
    hypotheticalPnlPct: Math.round(hypoPct * 10000) / 10000,
    updates: (Number(s.updates) || 0) + 1,
  };
}
function arbText(rec) {
  return [
    `⚡ <b>${escHtml(rec.symbol)}</b> · spot/perp gap (shadow only)`,
    `Buy ${escHtml(rec.buy.venue)} <b>${fmt(rec.buy.price)}</b> → sell ${escHtml(rec.sell.venue)} <b>${fmt(rec.sell.price)}</b>`,
    `Gross ${fmt(rec.grossPct, 3)}% · costs ${fmt(rec.costPct, 3)}% · <b>net ${fmt(rec.netPct, 3)}%</b>`,
    `<i>Arbitrage is tracked in shadow only — it is never a directional order and never sent to the engine.</i>`,
    `<i>id: ${escHtml(rec.id)}</i>`,
  ].join('\n');
}
function arbButtons(rec) {
  return { inline_keyboard: [[{ text: `🔕 Mute arb ${rec.symbol}`.slice(0, 40), callback_data: `a4:mute:${rec.symbol}`.slice(0, 64) }]] };
}

function createAgent4({ nexus, bot, cfg, botUsername = '', fetchImpl = fetch, now = Date.now, log = console } = {}) {
  const actor = 'agent4';
  const chatId = cfg.chatId;
  let queue = Promise.resolve();
  let lastScan = { at: null, opportunities: 0, aboveThreshold: 0, error: null };
  let maps = null;
  function serialize(fn) { const out = queue.then(fn, fn); queue = out.catch(() => {}); return out; }
  function topic() { return topicExtra(cfg, 'agent4'); }
  function sendTopic(text, extra = {}) { return bot.send(chatId, text, { ...(topic() || {}), ...extra }); }
  async function settings() {
    const out = await nexus.getSettings();
    return out && out.ok ? out.settings : { arbMutes: [] };
  }

  async function scan() {
    const st = await settings();
    const mutes = new Set((st.arbMutes || []).map(s => String(s).toUpperCase()));
    const costPct = cfg.arbCostPct;
    const minNetPct = cfg.arbMinNetPct;
    const t = now();
    let priceMaps = null;
    let opps = [];
    try {
      priceMaps = await fetchPriceMaps({ fetchImpl });
      maps = priceMaps;
      // Find all above-threshold gaps before mutes; muted coins are not tracked.
      const raw = findArb({ spot: priceMaps.spot, perp: priceMaps.perp, now: t, costPct, minNetPct });
      opps = raw.filter(o => !mutes.has(String(o.symbol).toUpperCase()));
      lastScan = { at: t, opportunities: opps.length, aboveThreshold: raw.length, error: null };
    } catch (e) {
      lastScan = { at: t, opportunities: 0, aboveThreshold: 0, error: String((e && e.message) || e) };
      throw e;
    }
    let posted = 0, updated = 0, expired = 0;
    // Post new opportunities and update shadow tracking.
    const seenIds = new Set();
    for (const opp of opps) {
      seenIds.add(opp.id);
      const existingRes = await nexus.getAgentRecord(opp.id);
      if (!existingRes || !existingRes.ok) {
        const expiresAt = Math.floor(t / 300_000) * 300_000 + 30 * 60_000;
        const shadow = {
          observedAt: t, lastCheckedAt: t,
          markBuy: opp.buy.price, markSell: opp.sell.price,
          markGrossPct: opp.grossPct, markNetPct: opp.netPct,
          entryGrossPct: opp.grossPct, entryNetPct: opp.netPct,
          bestNetPct: opp.netPct, hypotheticalPnlPct: -costPct,
          updates: 0,
        };
        const made = await nexus.createAgentRecord(actor, {
          id: opp.id, kind: 'arb', state: 'SHADOW', type: 'arbitrage',
          directional: false, side: null,
          symbol: opp.symbol,
          source: 'arbitrage',
          buy: { venue: opp.buy.venue, price: opp.buy.price },
          sell: { venue: opp.sell.venue, price: opp.sell.price },
          grossPct: Math.round(opp.grossPct * 10000) / 10000,
          netPct: Math.round(opp.netPct * 10000) / 10000,
          costPct,
          observedAt: t,
          expiresAt,
          shadow,
        });
        if (made && made.ok && made.record) {
          let msg = null;
          try { msg = await sendTopic(arbText(made.record), { reply_markup: arbButtons(made.record) }); }
          catch (e) { log.warn && log.warn('agent4 post failed', e.message); }
          if (msg) await nexus.annotateRecord(actor, made.record.id, { arbPost: { messageId: msg.message_id, chatId, topicId: cfg.topics && cfg.topics.agent4 || null, at: t } });
          posted++;
        }
      }
    }
    // Shadow-mark every active SHADOW record (even if it no longer clears costs),
    // and expire records past their window with a final shadow summary.
    const activeRes = await nexus.agentRecords({ kind: 'arb', state: 'SHADOW', limit: 200 });
    for (const rec of (activeRes && activeRes.ok ? activeRes.records : [])) {
      if (Number(rec.expiresAt) <= t) {
        const marked = priceMaps ? markShadow(rec, priceMaps, rec.costPct != null ? rec.costPct : costPct, t) : null;
        if (marked) await nexus.annotateRecord(actor, rec.id, { shadow: marked });
        const out = await nexus.advanceRecord(actor, rec.id, 'EXPIRED', { reason: 'shadow window expired' });
        if (out && out.ok && !out.duplicate) {
          expired++;
          const final = marked || rec.shadow || {};
          await sendTopic(`⏳ <b>Arb shadow ended</b> ${escHtml(rec.symbol)} · entry net ${fmt(rec.netPct, 3)}% · best ${fmt(final.bestNetPct != null ? final.bestNetPct : rec.netPct, 3)}% · hypothetical ${fmt(final.hypotheticalPnlPct != null ? final.hypotheticalPnlPct : 0, 3)}%`).catch(() => {});
        }
        continue;
      }
      if (!priceMaps) continue;
      const marked = markShadow(rec, priceMaps, rec.costPct != null ? rec.costPct : costPct, t);
      if (!marked) continue;
      const prev = rec.shadow || {};
      if (prev.lastCheckedAt !== marked.lastCheckedAt || String(prev.markNetPct) !== String(marked.markNetPct) || String(prev.bestNetPct) !== String(marked.bestNetPct)) {
        await nexus.annotateRecord(actor, rec.id, { shadow: marked });
        updated++;
      }
    }
    return { ...lastScan, posted, updated, expired };
  }

  async function tick() {
    return serialize(() => scan());
  }

  async function onCallback(q) {
    const ans = (text, alert = false) => bot.answer(q.id, text, alert);
    const data = String(q.data || '');
    if (data.startsWith('a4:mute:')) {
      const symbol = data.slice('a4:mute:'.length).trim().toUpperCase();
      if (!symbol) { await ans('Unknown coin', true); return { action: 'mute', ok: false }; }
      const cur = await settings();
      const arbMutes = [...new Set([...(cur.arbMutes || []), symbol])];
      const out = await nexus.patchSettings(actor, { arbMutes });
      await ans(out && out.ok ? `Muted arb ${symbol}` : 'Could not update arb mutes', !(out && out.ok));
      return { action: 'mute', ok: !!(out && out.ok) };
    }
    await ans('Unknown action');
    return { action: 'unknown' };
  }

  async function onCommand(cmd) {
    if (cmd.name === 'arb') {
      const res = await nexus.agentRecords({ kind: 'arb', state: 'SHADOW', limit: 50 });
      const rows = (res && res.ok ? res.records : []);
      const lines = ['⚡ <b>Arbitrage shadow monitor</b> (post-cost, never directional)'];
      lines.push(lastScan.at ? `Last scan: ${new Date(lastScan.at).toLocaleString()} · ${lastScan.opportunities} active gap(s)${lastScan.error ? ' · error: ' + escHtml(lastScan.error) : ''}` : 'No scan completed yet.');
      for (const r of rows.slice(0, 15)) {
        const s = r.shadow || {};
        lines.push(`• <b>${escHtml(r.symbol)}</b> buy ${escHtml(r.buy.venue)} ${fmt(r.buy.price)} / sell ${escHtml(r.sell.venue)} ${fmt(r.sell.price)} · net ${fmt(r.netPct, 3)}% · mark ${s.markNetPct != null ? fmt(s.markNetPct, 3) + '%' : '—'} · best ${fmt(s.bestNetPct != null ? s.bestNetPct : r.netPct, 3)}%`);
      }
      if (!rows.length) lines.push('No active shadow opportunities above the post-cost threshold.');
      return sendTopic(lines.join('\n').slice(0, 3900));
    }
    if (cmd.name === 'mute_arb' || cmd.name === 'unmute_arb') {
      const st = await settings();
      const cur = st.arbMutes || [];
      const symbol = (cmd.args || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!symbol) return sendTopic(cur.length ? `<b>Muted arb coins</b>\n${escHtml(cur.join(', '))}` : 'No arb coins muted.');
      const next = cmd.name === 'mute_arb' ? [...new Set([...cur, symbol])] : cur.filter(s => s !== symbol);
      const out = await nexus.patchSettings(actor, { arbMutes: next });
      if (!out || !out.ok) return sendTopic(`Could not update arb mutes: ${escHtml(out && (out.error || out.code))}`);
      return sendTopic(cmd.name === 'mute_arb' ? `🔕 Muted arbitrage ${escHtml(symbol)}` : `🔔 Unmuted arbitrage ${escHtml(symbol)}`);
    }
    if (cmd.name === 'start' || cmd.name === 'help') {
      return sendTopic('<b>Arbitrage Man</b>\n/arb — active post-cost shadow gaps\n/mute_arb [SYMBOL] — mute or list muted coins\n/unmute_arb SYMBOL\nShadow only: never places or proposes directional orders.');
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

  return { actor, tick, onUpdate, onCommand, onCallback, _internal: { markShadow, lastScan: () => lastScan } };
}

module.exports = { createAgent4, markShadow, arbText, arbButtons };
