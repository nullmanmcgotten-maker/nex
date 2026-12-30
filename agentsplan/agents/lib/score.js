'use strict';
// Starting weights. They are NOT calibrated: replace them using measured results (handbook section 5).
const WEIGHTS = { base: 40, agree: 10, maxAgree: 3, hourly: 10, higher: 15, oppose: 20, gated: 10 };
const TIERS = { A: 70, B: 50 };
const WINDOW_MS = 4 * 3600_000;
const TF_MIN = { '1m': 1, '3m': 3, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '2h': 120, '4h': 240, '6h': 360, '8h': 480, '12h': 720, '1d': 1440 };
// Hub IDs look like scanner:SYMBOL:tf:kind:candleTime
const kindOf = s => String(s.id).split(':')[3] || s.source;

function scoreSignal(sig, recent) {
  if (!sig.symbol || !['long', 'short'].includes(sig.side)) return { score: 0, tier: 'LOG', why: ['no direction'] };
  const near = recent.filter(r => r.id !== sig.id && r.symbol === sig.symbol &&
    Math.abs(sig.createdAt - r.createdAt) <= WINDOW_MS && ['long', 'short'].includes(r.side));
  // All Telegram groups count as one voice, because they often copy each other.
  const isTg = r => String(r.source).startsWith('telegram');
  const key = r => isTg(r) ? 'telegram' : `${r.source}|${r.timeframe}|${kindOf(r)}`;
  const count = list => new Set(list.map(key).filter(k => k !== key(sig))).size;
  const agree = count(near.filter(r => r.side === sig.side));
  const mine = TF_MIN[sig.timeframe] || 0;
  const against = count(near.filter(r => r.side !== sig.side && (TF_MIN[r.timeframe] || 0) >= mine));
  let score = WEIGHTS.base + WEIGHTS.agree * Math.min(agree, WEIGHTS.maxAgree);
  if (mine >= 240) score += WEIGHTS.higher; else if (mine >= 60) score += WEIGHTS.hourly;
  if (isTg(sig)) score += WEIGHTS.gated; // it already passed the hard gate
  score -= WEIGHTS.oppose * Math.min(against, 2);
  const tier = score >= TIERS.A ? 'A' : score >= TIERS.B ? 'B' : 'C';
  return { score, tier, why: [`${agree} agreeing`, `${against} opposing`, sig.timeframe || 'no timeframe'] };
}
module.exports = { scoreSignal, WEIGHTS, TIERS };
