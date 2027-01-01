'use strict';
const crypto = require('crypto');

function escHtml(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function fmt(v, dp = 6) {
  if (v == null || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return String(Math.round(n * Math.pow(10, dp)) / Math.pow(10, dp));
}
function shortHash(id, len = 12) {
  return crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, len);
}
function splitText(p) {
  if (!p || !p.trailEnabled) return '100% single TP';
  const s = Array.isArray(p.split) ? p.split : [40, 30, 30];
  return s.map((x, i) => `${x}% TP${i + 1}${i === s.length - 1 ? ' (runner)' : ''}`).join(' / ');
}
function gradeRank(g) {
  return g === 'A' ? 3 : g === 'B' ? 2 : 1;
}

// Parse "/cmd@bot args". If a bot username is supplied, an explicit mention
// must match it; without a mention the command is accepted (only relevant
// for command-capable updates delivered to this bot).
function parseCommand(text, botUsername = '') {
  const s = String(text || '').trim();
  if (!s.startsWith('/')) return null;
  const m = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(s);
  if (!m) return null;
  const mention = m[2] ? m[2].toLowerCase() : null;
  if (mention && botUsername && mention !== String(botUsername).replace(/^@/, '').toLowerCase()) {
    return { name: m[1].toLowerCase(), mention, args: (m[3] || '').trim(), ignored: true };
  }
  return { name: m[1].toLowerCase(), mention, args: (m[3] || '').trim(), ignored: false };
}

function isOwner(update, ownerId) {
  const owner = String(ownerId || '');
  if (!owner) return false;
  if (update && update.callback_query) {
    return String((update.callback_query.from && update.callback_query.from.id) || '') === owner;
  }
  const msg = update && update.message;
  if (msg) return String((msg.from && msg.from.id) || '') === owner;
  return false;
}

function planCardHtml(p, note) {
  const side = String(p.side || '').toUpperCase();
  const lines = [
    `🧾 <b>${escHtml(p.symbol)} · ${escHtml(side)}</b> <i>(plan ${escHtml(p.id)})</i>`,
    `<i>${escHtml(p.source || 'manual')}${p.timeframe ? ' · ' + escHtml(p.timeframe) : ''}</i>`,
  ];
  if (p.reasons && p.reasons.length) lines.push(p.reasons.slice(0, 4).map(r => `• ${escHtml(r)}`).join('\n'));
  lines.push(`Entry: <b>${escHtml(p.entry?.type || 'market')} ${fmt(p.entryPrice)}</b> · Stop: <b>${fmt(p.stop)}</b> · R: ${fmt(p.rValue)}`);
  const tps = (p.targets || []).map(t => t.price == null
    ? `${t.label} runner (${t.pct}%)`
    : `${t.label} ${fmt(t.price)} (${t.pct}%${t.r != null ? ' · ' + fmt(t.r, 2) + 'R' : ''})`).join(' · ');
  lines.push(`Targets: ${escHtml(tps)}`);
  lines.push(`Split: ${escHtml(splitText(p))} · Trail: ${p.trailEnabled ? 'ON' : 'OFF'}`);
  const pv = p.enginePreview;
  if (pv && pv.ok) {
    lines.push(`<b>Engine sizing: Qty ${fmt(pv.qty, 8)}</b> · Notional ${fmt(pv.notional_usd, 2)} · Risk ${fmt(pv.risk_usd, 2)} (${fmt(pv.risk_pct, 2)}%) · Leverage ${fmt(pv.leverage, 2)}x`);
    lines.push(`Engine mode: <b>${escHtml(String(pv.mode || '').toUpperCase())}</b>${pv.will_send === false ? ' — approving records the plan but sends NO order' : ' — approval will send an order'}`);
  } else if (pv) {
    lines.push(`⚠ <b>Engine preview: ${escHtml(pv.mode ? String(pv.mode).toUpperCase() + ' · ' : '')}${escHtml(pv.code || 'unavailable')}</b> — ${escHtml(pv.reason || pv.error || 'engine sizing unavailable')}`);
    if (pv.will_send === false) lines.push('⚠ Engine mode is Shadow/Paper: approving records the plan but sends NO order.');
  } else {
    lines.push('⚠ Engine sizing not checked yet — planner estimate only.');
  }
  lines.push(`Planner estimate: Qty ${fmt(p.qty, 8)} · Value ${fmt(p.positionValue, 2)} · Leverage ${fmt(p.leverage, 2)}x · ${p.marginMode === 'cross' ? 'Cross' : 'Isolated'} margin ${fmt(p.margin, 2)}`);
  lines.push(`Balance: ${fmt(p.balance, 2)} · Est. liq: ${fmt(p.estimatedLiquidation)}`);
  lines.push(`<b>Lost if stop hit: ${fmt(pv && pv.ok && pv.risk_usd != null ? pv.risk_usd : p.moneyLostIfStop, 2)}</b> (risk ${fmt(pv && pv.ok && pv.risk_pct != null ? pv.risk_pct : p.riskPct, 2)}% · costs ${fmt(p.costR, 3)}R)`);
  if (p.submittedQty != null) lines.push(`Engine submitted qty: <b>${fmt(p.submittedQty, 8)}</b>`);
  if (p.warnings && p.warnings.length) lines.push(`⚠ ${p.warnings.map(escHtml).join('; ')}`);
  lines.push(`<i>Expires ${escHtml(new Date(p.expiresAt).toLocaleString())} · status ${escHtml(p.status)}</i>`);
  if (note) lines.push(`\n<b>${escHtml(note)}</b>`);
  return lines.join('\n');
}

module.exports = { escHtml, fmt, shortHash, splitText, gradeRank, parseCommand, isOwner, planCardHtml };
