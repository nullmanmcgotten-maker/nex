'use strict';
/**
 * signalClash.js — shared clash and priority rules for every directional
 * trade signal.
 *
 * These rules are used by both:
 *   - Agent 2 when it processes shop/manual/telegram signals, and
 *   - the server-side autoTrader for scanner/pattern signals, before a plan
 *     card is created or an auto-approval can submit an order.
 *
 * Rules:
 *   - a muted coin is skipped with a reason;
 *   - a signal on a coin with an open trade is skipped with a reason;
 *   - opposing long/short signals on one coin block both until one expires;
 *   - simultaneous signals are ordered by grade, then volume jump, then age.
 */

const OPEN_TRADE_STATES = new Set(['APPROVED', 'SENT', 'PROTECTED', 'TP1', 'TP2']);
const ACTIVE_CONFLICT_STATES = new Set(['NEW', 'BLOCKED', 'CARD']);
const TERMINAL_SIGNAL_STATES = new Set([
  'SKIPPED', 'REJECTED', 'EXPIRED', 'FAILED', 'SHADOW', 'PAPER', 'REVIEWED',
]);
const GRADE_RANK = { A: 3, B: 2, C: 1 };

function normSymbol(v) {
  return String(v == null ? '' : v).trim().toUpperCase();
}
function gradeRank(g) {
  return GRADE_RANK[String(g == null ? '' : g).trim().toUpperCase()] || 0;
}
function isOpenTradeRecord(rec) {
  return !!(rec && rec.kind === 'signal' && OPEN_TRADE_STATES.has(rec.state));
}
function isActiveConflictRecord(rec, now) {
  if (!rec || rec.kind !== 'signal') return false;
  if (!ACTIVE_CONFLICT_STATES.has(rec.state)) return false;
  const exp = Number(rec.expiresAt);
  if (Number.isFinite(exp) && exp > 0 && exp <= Number(now)) return false;
  return true;
}
function comparePriority(a, b) {
  const ga = gradeRank(a && a.grade);
  const gb = gradeRank(b && b.grade);
  if (gb !== ga) return gb - ga;
  const va = Number(a && a.volumeJump);
  const vb = Number(b && b.volumeJump);
  const da = Number.isFinite(va) ? va : 0;
  const db = Number.isFinite(vb) ? vb : 0;
  if (db !== da) return db - da;
  return (Number(a && a.createdAt) || 0) - (Number(b && b.createdAt) || 0);
}

/**
 * Evaluate the shared clash rules for one candidate signal.
 * Returns { ok:true } or:
 *   { ok:false, action:'skipped', code, reason }
 *   { ok:false, action:'blocked', code, reason, opposing:[ids],
 *     blockSelf:true, blockOpposing:[ids that are still NEW] }
 */
function findClash({ id, symbol, side, settings, records, openSymbols, engineOpenSymbols, now } = {}) {
  const sym = normSymbol(symbol);
  const dir = String(side == null ? '' : side).trim().toLowerCase();
  if (!sym || (dir !== 'long' && dir !== 'short')) return { ok: true };

  const mutes = new Set(
    ((settings && Array.isArray(settings.mutes) ? settings.mutes : []))
      .map(normSymbol).filter(Boolean)
  );
  if (mutes.has(sym)) {
    return { ok: false, action: 'skipped', code: 'coin_muted', reason: 'coin muted' };
  }

  const open = new Set();
  if (Array.isArray(openSymbols)) {
    for (const s of openSymbols) { const n = normSymbol(s); if (n) open.add(n); }
  }
  if (Array.isArray(engineOpenSymbols)) {
    for (const s of engineOpenSymbols) { const n = normSymbol(s); if (n) open.add(n); }
  }
  for (const r of records || []) {
    if (isOpenTradeRecord(r)) {
      const n = normSymbol(r.symbol);
      if (n) open.add(n);
    }
  }
  if (open.has(sym)) {
    return { ok: false, action: 'skipped', code: 'open_trade_on_coin', reason: `open trade already on ${sym}` };
  }

  const selfId = id == null ? '' : String(id);
  const opposing = (records || []).filter(r => {
    if (!r || r.kind !== 'signal') return false;
    if (selfId && String(r.id) === selfId) return false;
    if (normSymbol(r.symbol) !== sym) return false;
    if (r.side !== 'long' && r.side !== 'short') return false;
    if (r.side === dir) return false;
    return isActiveConflictRecord(r, now);
  });
  if (opposing.length) {
    const card = opposing.find(r => r.state === 'CARD');
    if (card) {
      return {
        ok: false, action: 'blocked', code: 'opposing_card',
        reason: `opposing CARD (${String(card.side).toUpperCase()}) on ${sym} until it expires/rejects`,
        opposing: opposing.map(r => String(r.id)).filter(Boolean),
        blockSelf: true,
        blockOpposing: [],
      };
    }
    const otherSide = String(opposing[0].side).toUpperCase();
    return {
      ok: false, action: 'blocked', code: 'opposing_signal',
      reason: `opposing ${dir.toUpperCase()}/${otherSide} signal on ${sym} — both blocked until one expires`,
      opposing: opposing.map(r => String(r.id)).filter(Boolean),
      blockSelf: true,
      blockOpposing: opposing.filter(r => r.state === 'NEW').map(r => String(r.id)).filter(Boolean),
    };
  }
  return { ok: true };
}

module.exports = {
  OPEN_TRADE_STATES,
  ACTIVE_CONFLICT_STATES,
  TERMINAL_SIGNAL_STATES,
  gradeRank,
  comparePriority,
  isOpenTradeRecord,
  isActiveConflictRecord,
  findClash,
  normSymbol,
};
