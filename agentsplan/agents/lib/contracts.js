'use strict';
const SIDES = ['long', 'short'];

/** Returns a list of problems. An empty list means the signal can be traded. */
function signalProblems(s, now = Date.now()) {
  const p = [];
  if (s.market !== 'perp') p.push('not_a_perp');
  if (!s.symbol) p.push('symbol_missing');
  if (!SIDES.includes(s.side)) p.push('side_missing');
  if (!(s.expiresAt > now)) p.push('expired');
  const d = s.side === 'long' ? 1 : -1;
  if (!(s.entry > 0) || !(s.stop > 0)) p.push('entry_or_stop_missing');
  else if ((s.entry - s.stop) * d <= 0) p.push('stop_wrong_side');
  const t = s.targets || [];
  if (!t.length) p.push('target_missing');
  else if (s.entry > 0 && s.stop > 0) {
    if (t.some((x) => (x - s.entry) * d <= 0)) p.push('target_wrong_side');
    // Judge reward on the second target (or the only one), not the nearest.
    const main = t[1] !== undefined ? t[1] : t[0];
    if (Math.abs(main - s.entry) < 1.5 * Math.abs(s.entry - s.stop)) p.push('reward_too_small');
  }
  return p;
}
module.exports = { signalProblems };
