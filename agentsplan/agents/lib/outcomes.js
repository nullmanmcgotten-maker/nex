'use strict';
// Outcome storage and resolution (task T4): every logged signal gets an outcome,
// including skipped ones, so source/setup grades come from results, not wording.
const fs = require('fs');
const path = require('path');

const TF_MS = {
  '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
  '1h': 3_600_000, '2h': 7_200_000, '4h': 14_400_000, '6h': 21_600_000,
  '8h': 28_800_000, '12h': 43_200_000, '1d': 86_400_000,
};

function createOutcomeStore(file) {
  if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
  const rows = [];
  if (file && fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      try { if (line) rows.push(JSON.parse(line)); } catch (_) { /* half-written line */ }
    }
  }
  const done = new Set(rows.map(r => r.id));
  return {
    rows,
    has: id => done.has(id),
    get: id => rows.find(r => r.id === id) || null,
    add(row) {
      if (!row || !row.id || done.has(row.id)) return false;
      if (file) fs.appendFileSync(file, JSON.stringify(row) + '\n');
      rows.push(row); done.add(row.id);
      return true;
    },
  };
}

function atr14(candles) {
  if (!Array.isArray(candles) || candles.length < 15) return null;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h = Number(candles[i].h), l = Number(candles[i].l), pc = Number(candles[i - 1].c);
    if (![h, l, pc].every(Number.isFinite)) continue;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  if (trs.length < 14) return null;
  const last = trs.slice(-14);
  return last.reduce((a, b) => a + b, 0) / last.length;
}

function levelsFor(row, candles) {
  const side = String(row.side || '').toLowerCase();
  const d = side === 'long' ? 1 : side === 'short' ? -1 : 0;
  const entry = Number(row.entry != null ? row.entry : row.price);
  if (!d || !(entry > 0)) return null;
  let stop = Number(row.stop);
  const targets = Array.isArray(row.targets) ? row.targets.map(Number).filter(x => Number.isFinite(x) && x > 0) : [];
  if (Array.isArray(row.targets) && row.targets.length && row.targets[0] && typeof row.targets[0] === 'object') {
    for (const t of row.targets) { const p = Number(t.price); if (Number.isFinite(p) && p > 0) { targets.push(p); break; } }
  }
  let target = targets[0];
  const refAt = Number(row.candleTime) > 0 ? Number(row.candleTime) : Number(row.createdAt || 0);
  const before = candles.filter(c => Number(c.t) <= refAt);
  const atr = atr14(before.length >= 15 ? before : candles);
  if (!(stop > 0) || (d > 0 ? stop >= entry : stop <= entry)) {
    const dist = atr ? atr * 1.5 : entry * 0.02;
    stop = entry - d * dist;
  }
  const risk = Math.abs(entry - stop);
  if (!(target > 0) || (d > 0 ? target <= entry : target >= entry)) target = entry + d * risk * 2;
  if (!(risk > 0) || !(Math.abs(target - entry) > 0)) return null;
  return { side, entry, stop, target, risk, rewardR: Math.abs(target - entry) / risk };
}

/**
 * Resolve logged signals against closed candles from the local NEXUS app.
 * Conservative: when a candle touches stop and target, stop is assumed first.
 */
async function trackOutcomes({ journal, outcomes, candlesFor, now = Date.now, costR = 0.05, maxPerRun = 20, maxAgeMs = 7 * 86400_000, log = console }) {
  const cache = new Map();
  let resolved = 0, checked = 0;
  async function getCandles(symbol, tf) {
    const key = `${symbol}:${tf}`;
    if (!cache.has(key)) {
      try {
        const res = await candlesFor(symbol, tf, 300);
        const arr = res && Array.isArray(res.candles) ? res.candles : (Array.isArray(res) ? res : []);
        cache.set(key, { candles: arr });
      } catch (e) {
        cache.set(key, { error: e });
      }
    }
    const v = cache.get(key);
    if (v.error) throw v.error;
    return v.candles;
  }
  for (const row of journal.rows) {
    if (!row || !row.id || outcomes.has(row.id)) continue;
    if (!row.symbol || !['long', 'short'].includes(String(row.side || '').toLowerCase())) continue;
    if (checked >= maxPerRun) break;
    checked++;
    const refAt = Number(row.candleTime) > 0 ? Number(row.candleTime) : Number(row.createdAt || 0);
    const tf = TF_MS[row.timeframe] ? row.timeframe : '1h';
    let candles;
    try { candles = await getCandles(row.symbol, tf); }
    catch (e) { if (log && log.warn) log.warn('outcome candles failed', row.symbol, e.message); continue; }
    if (!candles.length) continue;
    const levels = levelsFor(row, candles);
    if (!levels) continue;
    const tfMs = TF_MS[tf];
    const after = candles.filter(c => Number(c.t) > refAt);
    let result = null;
    for (const c of after) {
      const high = Number(c.h), low = Number(c.l);
      if (levels.side === 'long') {
        if (low <= levels.stop) { result = { exit: 'stop', r: -1 }; break; }
        if (high >= levels.target) { result = { exit: 'tp', r: levels.rewardR }; break; }
      } else {
        if (high >= levels.stop) { result = { exit: 'stop', r: -1 }; break; }
        if (low <= levels.target) { result = { exit: 'tp', r: levels.rewardR }; break; }
      }
    }
    if (!result) {
      const age = now() - refAt;
      if (age > maxAgeMs && after.length) result = { exit: 'expired', r: 0 };
      else continue;
    }
    const netR = result.exit === 'expired' ? 0 : result.r - costR;
    const entry = {
      id: row.id, signalId: row.id, source: row.source, setup: row.setup || row.source,
      symbol: row.symbol, side: row.side, timeframe: tf, tier: row.tier,
      entry: levels.entry, stop: levels.stop, target: levels.target, signalAt: refAt,
      exit: result.exit, r: Math.round(netR * 10000) / 10000,
      resolvedAt: now(), costR,
    };
    if (outcomes.add(entry)) resolved++;
  }
  return { checked, resolved };
}

module.exports = { createOutcomeStore, trackOutcomes, levelsFor, atr14 };
