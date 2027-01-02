'use strict';
// Agent 1 — Signal Man. Reads the NEXUS signal hub, records every signal once
// in the shared store (NEW or SKIPPED with a reason), and posts in Signals.
// It never builds orders, plans, or sends anything to the execution engine.
const { escHtml, fmt, shortHash, gradeRank, parseCommand, isOwner } = require('./lib/util');

function topicFor(cfg, key) { return cfg.topics && cfg.topics[key] ? cfg.topics[key] : undefined; }
function topicExtra(cfg, key) {
  const id = topicFor(cfg, key);
  return id ? { message_thread_id: id } : {};
}
function volumeRatio(candles) {
  if (!Array.isArray(candles) || candles.length < 2) return null;
  const vols = candles.map(c => Number(c.v)).filter(v => Number.isFinite(v) && v >= 0);
  if (vols.length < 2) return null;
  const last = vols[vols.length - 1];
  const prev = vols.slice(0, -1);
  const avg = prev.reduce((a, b) => a + b, 0) / prev.length;
  if (!(avg > 0)) return null;
  return { ratio: last / avg, last, avg };
}
function hubSignalToRecord(sig, { muted, now, reason, state }) {
  const grade = (sig.grade && ['A', 'B', 'C'].includes(String(sig.grade).toUpperCase()))
    ? String(sig.grade).toUpperCase() : (sig.score >= 70 ? 'B' : 'C');
  const rec = {
    id: sig.id,
    kind: 'signal',
    state,
    type: 'signal',
    symbol: sig.symbol,
    side: sig.side,
    source: sig.source || 'unknown',
    sourceLabel: sig.sourceLabel || '',
    setup: sig.setup || String(sig.source || 'signal'),
    timeframe: sig.timeframe || '',
    price: sig.price,
    entry: sig.entry,
    stop: sig.stop,
    targets: sig.targets,
    reasons: sig.reasons || [],
    createdAt: sig.createdAt,
    expiresAt: sig.expiresAt,
    grade,
    volumeJump: Number.isFinite(Number(sig.volumeJump)) ? Number(sig.volumeJump) : null,
    volumeLastUsd: Number.isFinite(Number(sig.volumeLastUsd)) ? Number(sig.volumeLastUsd) : null,
    entryType: sig.entryType,
    exitPlan: sig.exitPlan,
    takeProfit: sig.takeProfit,
    trailEnabled: sig.trailEnabled,
    split: sig.split,
    trailMode: sig.trailMode,
    atr: sig.atr,
    feeRate: sig.feeRate,
    slippageRate: sig.slippageRate,
    candleTime: sig.candleTime,
    reason: reason || null,
  };
  if (sig.missed) rec.missed = true;
  return rec;
}

function signalText(rec) {
  const isNew = rec.state === 'NEW';
  const blocked = rec.state === 'BLOCKED';
  const icon = isNew ? '🆕' : blocked ? '⛔' : '⏭';
  const side = String(rec.side || '').toUpperCase();
  const lines = [
    `${icon} <b>${escHtml(rec.symbol)} · ${escHtml(side)}</b>${rec.timeframe ? ` · ${escHtml(rec.timeframe)}` : ''}`,
    `<i>${escHtml(rec.sourceLabel || rec.source)}${rec.grade ? ` · grade ${escHtml(rec.grade)}` : ''}</i>`,
  ];
  if (rec.price != null) {
    const bits = [`Price ${fmt(rec.price)}`];
    if (rec.entry != null) bits.push(`Entry ${fmt(rec.entry)}`);
    if (rec.stop != null) bits.push(`Stop ${fmt(rec.stop)}`);
    lines.push(bits.join(' · '));
  }
  if (rec.targets && rec.targets.length) lines.push(`Targets: ${rec.targets.slice(0, 3).map(t => fmt(t)).join(' / ')}`);
  if (rec.reasons && rec.reasons.length) lines.push(rec.reasons.slice(0, 5).map(r => `• ${escHtml(r)}`).join('\n'));
  if (blocked && rec.reason) lines.push(`<b>BLOCKED:</b> ${escHtml(rec.reason)}`);
  else if (!isNew && rec.reason) lines.push(`<b>SKIPPED:</b> ${escHtml(rec.reason)}`);
  if (isNew) lines.push('Waiting for Executor — one signal is processed at a time.');
  lines.push(`<i>id: ${escHtml(rec.id)}</i>`);
  return lines.join('\n');
}

function signalButtons(rec) {
  const token = shortHash(rec.id, 12);
  const row = [];
  if (rec.state === 'NEW') row.push({ text: '📋 Send to Executor', callback_data: `a1:plan:${token}`.slice(0, 64) });
  row.push({ text: `🔕 Mute ${rec.symbol}`.slice(0, 40), callback_data: `a1:mute:${rec.symbol}`.slice(0, 64) });
  return { inline_keyboard: [row] };
}

function createAgent1({ nexus, bot, cfg, botUsername = '', now = Date.now, log = console } = {}) {
  const actor = 'agent1';
  const chatId = cfg.chatId;
  let queue = Promise.resolve();
  // Hub returns recent signals on every poll; remember already-created records
  // in this process so repeated ticks do not POST duplicates to the server.
  const known = new Set();
  function serialize(fn) {
    queue = queue.then(fn, fn);
    return queue;
  }
  async function settings() {
    const out = await nexus.getSettings();
    return out && out.ok ? out.settings : { mutes: [] };
  }
  async function findRecordByToken(token) {
    const res = await nexus.agentRecords({ kind: 'signal', limit: 300 });
    if (!res || !res.ok) return null;
    return (res.records || []).find(r => shortHash(r.id, 12) === token) || null;
  }
  async function postRecord(rec, note) {
    if (rec.signalPost && rec.signalPost.messageId != null) return rec.signalPost;
    try {
      const msg = await bot.send(chatId, `${note ? escHtml(note) + '\n' : ''}${signalText(rec)}`, {
        ...topicExtra(cfg, 'agent1'),
        reply_markup: rec.state === 'NEW' || rec.state === 'SKIPPED' || rec.state === 'BLOCKED' ? signalButtons(rec) : undefined,
      });
      const post = { messageId: msg && msg.message_id, chatId, topicId: topicFor(cfg, 'agent1') || null, at: now() };
      await nexus.annotateRecord(actor, rec.id, { signalPost: post });
      return post;
    } catch (e) {
      log.error && log.error('agent1 post failed', rec.id, e.message);
      return null;
    }
  }

  async function tick() {
    return serialize(async () => {
      const since = now() - 24 * 3600_000;
      const res = await nexus.signals(since);
      if (!res || !res.ok || !Array.isArray(res.signals)) throw new Error((res && res.error) || 'hub unavailable');
      const st = await settings();
      const mutes = new Set((st.mutes || []).map(s => String(s).toUpperCase()));
      const gradesRes = await nexus.getGrades();
      const grades = (gradesRes && gradesRes.ok && gradesRes.grades) || {};
      const list = [...res.signals].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      let created = 0, posted = 0;
      for (const sig of list) {
        if (!sig || sig.type !== 'signal' || !sig.id) continue;
        if (sig.directional === false) continue;
        if (known.has(String(sig.id))) continue;
        let skipReason = null;
        if (sig.missed) skipReason = 'missed candle (published late)';
        else if (!(Number(sig.expiresAt) > now())) skipReason = 'expired before processing';
        else if (mutes.has(String(sig.symbol).toUpperCase())) skipReason = 'coin muted';
        else if (sig.side !== 'long' && sig.side !== 'short') skipReason = 'no direction';
        else if (!sig.symbol) skipReason = 'missing symbol';
        const gradeKey = `${sig.source || 'unknown'}||${sig.setup || sig.source || 'signal'}`;
        const g = grades[gradeKey];
        const recGrade = g && ['A', 'B', 'C'].includes(g.grade) ? g.grade : (sig.score >= 70 ? 'B' : 'C');
        const rec = hubSignalToRecord({ ...sig, grade: recGrade }, {
          muted: mutes.has(String(sig.symbol || '').toUpperCase()), now,
          state: skipReason ? 'SKIPPED' : 'NEW', reason: skipReason,
        });
        const made = await nexus.createAgentRecord(actor, rec);
        if (made && made.ok) {
          known.add(String(sig.id));
          if (made.created) created++;
          const record = made.record;
          if (record && !(record.signalPost && record.signalPost.messageId != null)) {
            const post = await postRecord(record);
            if (post) posted++;
          }
        } else if (made && made.code !== 'invalid_record') {
          log.warn && log.warn('agent1 create failed', sig.id, made.error);
        }
      }
      // Retry any recent unposted NEW/SKIPPED records (e.g. Telegram outage/restart).
      const pending = await nexus.agentRecords({ kind: 'signal', states: 'NEW,SKIPPED,BLOCKED', limit: 200 });
      if (pending && pending.ok) {
        for (const rec of pending.records || []) {
          if (rec.signalPost && rec.signalPost.messageId != null) continue;
          const first = Array.isArray(rec.history) && rec.history[0] ? rec.history[0].actor : null;
          if (first !== actor) continue;
          if ((rec.updatedAt || rec.createdAt || 0) < now() - 24 * 3600_000) continue;
          const post = await postRecord(rec);
          if (post) posted++;
        }
      }
      return { created, posted };
    });
  }

  async function onCallback(q) {
    const data = String(q.data || '');
    const answer = (text, alert = false) => bot.answer(q.id, text, alert);
    if (data.startsWith('a1:plan:')) {
      const token = data.slice('a1:plan:'.length);
      const rec = await findRecordByToken(token);
      if (!rec) { await answer('Signal not found', true); return { action: 'plan', ok: false }; }
      if (rec.state !== 'NEW') { await answer(`Signal is ${rec.state}${rec.reason ? ' — ' + rec.reason : ''}`, true); return { action: 'plan', ok: false }; }
      await nexus.requestPlan(actor, rec.id);
      await answer('Queued for Executor — card will appear in Trades');
      return { action: 'plan', ok: true, id: rec.id };
    }
    if (data.startsWith('a1:mute:')) {
      const symbol = data.slice('a1:mute:'.length).trim().toUpperCase();
      if (!symbol) { await answer('Unknown coin', true); return { action: 'mute', ok: false }; }
      const cur = await settings();
      const mutes = [...new Set([...(cur.mutes || []), symbol])];
      const out = await nexus.patchSettings(actor, { mutes });
      await answer(out && out.ok ? `Muted ${symbol}` : 'Could not update mutes', !(out && out.ok));
      return { action: 'mute', ok: !!(out && out.ok) };
    }
    await answer('Unknown action');
    return { action: 'unknown' };
  }

  async function onCommand(cmd, msg) {
    const reply = (text, extra = {}) => bot.send(chatId, text, { ...topicExtra(cfg, 'agent1'), ...extra });
    if (cmd.name === 'coins') {
      const out = await nexus.scannerConfig();
      if (!out || out.ok === false) return reply(`Could not load scanner coins: ${escHtml(out && out.error)}`);
      const coins = Array.isArray(out.coins) ? out.coins : [];
      const lines = coins.slice(0, 80).map(c => `${c.paused ? '⏸' : '•'} <b>${escHtml(c.symbol)}</b>${Array.isArray(c.timeframes) ? ' · ' + escHtml(c.timeframes.join(',')) : ''}`);
      return reply(`<b>Scanner coins (${coins.length})</b>\n${lines.join('\n') || 'No coins configured.'}`.slice(0, 3800));
    }
    if (cmd.name === 'volume') {
      const n = Math.min(Math.max(Number(cmd.args) || 10, 1), 20);
      const out = await nexus.scannerConfig();
      const coins = (out && Array.isArray(out.coins) ? out.coins : []).filter(c => !c.paused).slice(0, n);
      const rows = [];
      for (const c of coins) {
        try {
          const res = await nexus.candles(c.symbol, '5m', 30);
          const candles = Array.isArray(res && res.candles) ? res.candles : (Array.isArray(res) ? res : []);
          const v = volumeRatio(candles);
          if (v) rows.push({ symbol: c.symbol, ...v });
        } catch (_) { /* one coin unavailable */ }
      }
      rows.sort((a, b) => b.ratio - a.ratio);
      if (!rows.length) return reply('No volume data available yet.');
      const txt = rows.slice(0, n).map(r => `${r.ratio >= 1.5 ? '🔥' : '•'} <b>${escHtml(r.symbol)}</b> ${r.ratio.toFixed(2)}x avg · last ${fmt(r.last, 0)}`).join('\n');
      return reply(`<b>Volume vs 5m 20-bar average</b>\n${txt}`.slice(0, 3800));
    }
    if (cmd.name === 'mute' || cmd.name === 'unmute') {
      const st = await settings();
      let mutes = new Set((st.mutes || []).map(s => String(s).toUpperCase()));
      const arg = (cmd.args || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!arg) {
        return reply(mutes.size ? `<b>Muted coins</b>\n${[...mutes].join(', ')}` : 'No coins muted.');
      }
      if (cmd.name === 'mute') mutes.add(arg); else mutes.delete(arg);
      const out = await nexus.patchSettings(actor, { mutes: [...mutes] });
      if (!out || !out.ok) return reply(`Could not update mutes: ${escHtml(out && (out.error || out.code))}`);
      return reply(cmd.name === 'mute' ? `🔕 Muted <b>${escHtml(arg)}</b>` : `🔔 Unmuted <b>${escHtml(arg)}</b>`);
    }
    if (cmd.name === 'start' || cmd.name === 'help') {
      return reply('<b>Signal Man</b>\n/coins — scanner coins\n/volume [n] — top volume jumps\n/mute [SYMBOL] — mute or list muted coins\n/unmute SYMBOL');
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
    return onCommand(cmd, msg);
  }

  return { actor, tick, onUpdate, onCommand, onCallback, signalText, signalButtons };
}

module.exports = { createAgent1, signalText, signalButtons, hubSignalToRecord, volumeRatio };
