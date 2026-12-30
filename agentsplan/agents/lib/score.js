'use strict';
// "Strong" means evidence-backed plus context. Source/setup points come from
// recorded outcomes (confidence.gradeOf), not from a group's claims.
const { gradeOf } = require('./confidence');
const WEIGHTS = {
  base: 20, confluence: 5, maxAgree: 3,
  hourly: 5, higher: 10, gate: 5, oppose: 15,
  gradeA: 55, gradeB: 35, gradeC: 0,
};
const TIERS = { A: 70, B: 50 };
const WINDOW_MS = 4 * 3600_000;
const TF_MIN = { '1m': 1, '3m': 3, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '2h': 120, '4h': 240, '6h': 360, '8h': 480, '12h': 720, '1d': 1440 };
// Hub IDs look like scanner:SYMBOL:tf:kind:candleTime
function kindOf(s) { return String(s.id).split(':')[3] || s.source; }
function setupOf(s) { return s.setup || (String(s.source).startsWith('telegram') ? 'call' : kindOf(s)); }

function scoreSignal(sig, recent, opts = {}) {
  if (!sig.symbol || !['long', 'short'].includes(sig.side)) return { score: 0, tier: 'LOG', why: ['no direction'] };
  const outcomes = Array.isArray(opts.outcomes) ? opts.outcomes : [];
  const isTg = String(sig.source).startsWith('telegram');
  const setup = setupOf(sig);
  const ev = gradeOf(outcomes, sig.source, setup);
  const near = recent.filter(r => r.id !== sig.id && r.symbol === sig.symbol &&
    Math.abs(sig.createdAt - r.createdAt) <= WINDOW_MS && ['long', 'short'].includes(r.side));
  // All Telegram groups count as one voice, because they often copy each other.
  const key = r => String(r.source).startsWith('telegram') ? 'telegram' : `${r.source}|${r.timeframe}|${kindOf(r)}`;
  const count = list => new Set(list.map(key).filter(k => k !== key(sig))).size;
  const agree = count(near.filter(r => r.side === sig.side));
  const mine = TF_MIN[sig.timeframe] || 0;
  const against = count(near.filter(r => r.side !== sig.side && (TF_MIN[r.timeframe] || 0) >= mine));
  const gradePts = ev.grade === 'A' ? WEIGHTS.gradeA : ev.grade === 'B' ? WEIGHTS.gradeB : WEIGHTS.gradeC;
  let score = WEIGHTS.base + gradePts + WEIGHTS.confluence * Math.min(agree, WEIGHTS.maxAgree);
  if (mine >= 240) score += WEIGHTS.higher; else if (mine >= 60) score += WEIGHTS.hourly;
  if (isTg) score += WEIGHTS.gate; // it passed the hard gate; evidence is separate
  score -= WEIGHTS.oppose * Math.min(against, 2);
  score = Math.max(0, score);
  const tier = score >= TIERS.A ? 'A' : score >= TIERS.B ? 'B' : 'C';
  const why = [
    `${agree} agreeing`, `${against} opposing`, sig.timeframe || 'no timeframe',
    `evidence grade ${ev.grade} (n=${ev.n}${ev.mean != null ? `, avg ${Number(ev.mean).toFixed(2)}R` : ''})`,
  ];
  if (isTg) why.push('gate passed');
  return { score, tier, why, grade: ev.grade, n: ev.n, mean: ev.mean, agree, against, setup };
}
module.exports = { scoreSignal, WEIGHTS, TIERS, setupOf };
