'use strict';
/**
 * engineRisk.js — read the Rust engine's risk settings for Node-side planner
 * defaults, so plan cards and scanner levels match the engine's sizing.
 * Never supplies order authority: the engine still owns its own risk gate.
 */
const fs = require('fs');

// Operator testnet profile. The engine is still the canonical risk gate; these
// values keep plan cards aligned when data/engine/config.json is missing.
const TESTNET_RISK_PROFILE = Object.freeze({
  riskPct: 1,
  maxPositionUsd: 50,
  leverage: 3,
  maxDailyLossPct: 3,
  maxOpen: 1,
  maxSameDirection: 1,
  maxTotalExposureUsd: 50,
  maxTotalRiskPct: 1.5,
  maxTradesPerDay: 6,
  maxDrawdownPct: 6,
  maxSpreadPct: 0.1,
  maxFundingAgainstPct: 0.05,
  lossPauseCount: 3,
  lossPauseMinutes: 240,
  cooldownMinutes: 60,
  stalePriceMs: 10000,
  maxStaleCandles: 2,
  maxPriceMovePct: 1,
});

function positive(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function nonNegative(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function pick(risk, camel, snake) {
  return risk[camel] != null ? risk[camel] : risk[snake];
}

function readEngineRiskSettings(file) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return {}; }
  const risk = raw && typeof raw === 'object' && raw.risk && typeof raw.risk === 'object' ? raw.risk : {};
  const out = {};
  const riskPct = positive(pick(risk, 'riskPct', 'risk_pct'));
  const maxPositionUsd = positive(pick(risk, 'maxPositionUsd', 'max_position_usd'));
  const leverage = positive(
    risk.maxLeverage != null ? risk.maxLeverage
      : (risk.leverage != null ? risk.leverage : risk.max_leverage),
  );
  const maxDailyLossPct = positive(pick(risk, 'maxDailyLossPct', 'max_daily_loss_pct'));
  const maxDrawdownPct = positive(pick(risk, 'maxDrawdownPct', 'max_drawdown_pct'));
  const maxSpreadPct = nonNegative(pick(risk, 'maxSpreadPct', 'max_spread_pct'));
  const maxPriceMovePct = nonNegative(pick(risk, 'maxPriceMovePct', 'max_price_move_pct'));
  const maxTotalExposureUsd = nonNegative(pick(risk, 'maxTotalExposureUsd', 'max_total_exposure_usd'));
  const maxTotalRiskPct = positive(pick(risk, 'maxTotalRiskPct', 'max_total_risk_pct'));
  const stalePriceMs = nonNegative(pick(risk, 'stalePriceMs', 'stale_price_ms'));
  const maxStaleCandles = nonNegative(pick(risk, 'maxStaleCandles', 'max_stale_candles'));
  const lossPauseMinutes = nonNegative(pick(risk, 'lossPauseMinutes', 'loss_pause_minutes'));
  const cooldownMinutes = nonNegative(pick(risk, 'cooldownMinutes', 'cooldown_minutes'));
  const intAtLeast = (v, min) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min ? Math.floor(n) : null;
  };
  const maxOpen = intAtLeast(pick(risk, 'maxOpen', 'max_open'), 1);
  const maxSameDirection = intAtLeast(pick(risk, 'maxSameDirection', 'max_same_direction'), 1);
  const maxTradesPerDay = intAtLeast(pick(risk, 'maxTradesPerDay', 'max_trades_per_day'), 1);
  const lossPauseCount = intAtLeast(pick(risk, 'lossPauseCount', 'loss_pause_count'), 1);

  if (riskPct != null) out.riskPct = riskPct;
  if (maxPositionUsd != null) out.maxPositionUsd = maxPositionUsd;
  if (leverage != null) out.leverage = leverage;
  if (maxDailyLossPct != null) out.maxDailyLossPct = maxDailyLossPct;
  if (maxOpen != null) out.maxOpen = maxOpen;
  if (maxSameDirection != null) out.maxSameDirection = maxSameDirection;
  if (maxTotalExposureUsd != null) out.maxTotalExposureUsd = maxTotalExposureUsd;
  if (maxTotalRiskPct != null) out.maxTotalRiskPct = maxTotalRiskPct;
  if (maxTradesPerDay != null) out.maxTradesPerDay = maxTradesPerDay;
  if (maxDrawdownPct != null) out.maxDrawdownPct = maxDrawdownPct;
  if (maxSpreadPct != null) out.maxSpreadPct = maxSpreadPct;
  if (maxPriceMovePct != null) out.maxPriceMovePct = maxPriceMovePct;
  if (stalePriceMs != null) out.stalePriceMs = stalePriceMs;
  if (maxStaleCandles != null) out.maxStaleCandles = maxStaleCandles;
  if (lossPauseCount != null) out.lossPauseCount = lossPauseCount;
  if (lossPauseMinutes != null) out.lossPauseMinutes = lossPauseMinutes;
  if (cooldownMinutes != null) out.cooldownMinutes = cooldownMinutes;
  return out;
}

/** Planner settings: the file overrides the operator profile; missing/invalid values fall back. */
function loadPlannerRiskSettings(file, overrides = {}) {
  const extra = overrides && typeof overrides === 'object' ? overrides : {};
  const merged = { ...TESTNET_RISK_PROFILE, ...readEngineRiskSettings(file), ...extra };
  return { ...merged };
}

module.exports = { readEngineRiskSettings, loadPlannerRiskSettings, TESTNET_RISK_PROFILE };
