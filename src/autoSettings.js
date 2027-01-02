'use strict';
// Stored auto-trading level and filters. The engine's per-source mode still
// decides whether anything is actually sent: the effective level is the lower
// of the Node setting and the engine mode.
//
// Levels: off | paper | approve | auto_small | auto
// `cards` is kept as a legacy alias for `approve` so older data/auto.json
// files and API clients keep working.
const fs = require('fs'), path = require('path');
const LEVELS = ['off', 'paper', 'approve', 'auto_small', 'auto', 'cards'];
const SOURCES = ['signal-scanner', 'pattern-scanner', 'trade-signals', 'telegram', 'lab']; // never arbitrage
const TIMEFRAMES = ['1m', '5m', '15m', '30m', '1h', '4h'];
const LEVEL_RANK = { off: 0, paper: 1, approve: 2, auto_small: 3, auto: 4 };
const ENGINE_MODE_LEVEL = {
  shadow: 'off',
  paper: 'paper',
  approve_each: 'approve',
  auto_small: 'auto_small',
  auto: 'auto',
};

function normalizeLevel(level) {
  if (level === 'cards') return 'approve';
  return Object.prototype.hasOwnProperty.call(LEVEL_RANK, level) ? level : 'off';
}
function engineLevel(mode) {
  return ENGINE_MODE_LEVEL[String(mode || '').toLowerCase()] || 'off';
}
function lowerLevel(a, b) {
  const na = normalizeLevel(a), nb = normalizeLevel(b);
  return LEVEL_RANK[na] <= LEVEL_RANK[nb] ? na : nb;
}
function effectiveLevel({ nodeLevel, engineMode, source = null, perSource = null } = {}) {
  const chosen = source && perSource && typeof perSource === 'object' && perSource[source] != null
    ? perSource[source]
    : nodeLevel;
  return lowerLevel(chosen, engineLevel(engineMode));
}

function clean(raw, base) {
  const out = { ...base };
  if (raw && LEVELS.includes(raw.level)) out.level = raw.level;
  for (const [key, allowed] of [['sources', SOURCES], ['timeframes', TIMEFRAMES]]) {
    if (raw && Array.isArray(raw[key])) out[key] = raw[key].filter(x => allowed.includes(x));
  }
  if (raw && raw.minVolumeRatio != null) {
    const v = Number(raw.minVolumeRatio);
    if (Number.isFinite(v) && v >= 0 && v <= 10) out.minVolumeRatio = v;
  }
  if (raw && raw.perSource != null) {
    if (raw.perSource && typeof raw.perSource === 'object' && !Array.isArray(raw.perSource)) {
      const ps = {};
      for (const [source, level] of Object.entries(raw.perSource)) {
        if (SOURCES.includes(source) && LEVELS.includes(level)) ps[source] = level;
      }
      out.perSource = ps;
    }
  }
  return out;
}
function createAutoSettings(file, initialLevel = 'off') {
  const base = {
    level: LEVELS.includes(initialLevel) ? initialLevel : 'off',
    sources: ['signal-scanner', 'pattern-scanner', 'trade-signals', 'telegram', 'lab'],
    timeframes: ['5m', '15m'],
    minVolumeRatio: 1.5,
    perSource: {},
  };
  let current = clean({}, base);
  try { current = clean(JSON.parse(fs.readFileSync(file, 'utf8')), current); } catch (_) { /* first run */ }
  return {
    get: () => ({ ...current, perSource: { ...(current.perSource || {}) } }),
    set(patch) {
      const next = clean(patch || {}, current);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(next, null, 2));
      current = next;
      return { ...current, perSource: { ...(current.perSource || {}) } };
    },
    levelFor(source) {
      return (current.perSource && current.perSource[source]) || current.level;
    },
    effective(source, engineMode) {
      return effectiveLevel({ nodeLevel: current.level, perSource: current.perSource, source, engineMode });
    },
  };
}
module.exports = {
  createAutoSettings,
  LEVELS,
  SOURCES,
  TIMEFRAMES,
  LEVEL_RANK,
  ENGINE_MODE_LEVEL,
  normalizeLevel,
  engineLevel,
  lowerLevel,
  effectiveLevel,
};
