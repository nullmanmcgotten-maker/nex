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
});

function positive(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function readEngineRiskSettings(file) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return {}; }
  const risk = raw && typeof raw === 'object' && raw.risk && typeof raw.risk === 'object' ? raw.risk : {};
  const out = {};
  const riskPct = positive(risk.riskPct != null ? risk.riskPct : risk.risk_pct);
  const maxPositionUsd = positive(risk.maxPositionUsd != null ? risk.maxPositionUsd : risk.max_position_usd);
  const leverage = positive(
    risk.maxLeverage != null ? risk.maxLeverage
      : (risk.leverage != null ? risk.leverage : risk.max_leverage),
  );
  const maxDailyLossPct = positive(risk.maxDailyLossPct != null ? risk.maxDailyLossPct : risk.max_daily_loss_pct);
  const maxOpenRaw = risk.maxOpen != null ? risk.maxOpen : risk.max_open;
  const maxOpen = Number(maxOpenRaw);
  if (riskPct != null) out.riskPct = riskPct;
  if (maxPositionUsd != null) out.maxPositionUsd = maxPositionUsd;
  if (leverage != null) out.leverage = leverage;
  if (maxDailyLossPct != null) out.maxDailyLossPct = maxDailyLossPct;
  if (Number.isFinite(maxOpen) && maxOpen >= 1) out.maxOpen = Math.floor(maxOpen);
  return out;
}

/** Planner settings: the file overrides the operator profile; missing/invalid values fall back. */
function loadPlannerRiskSettings(file, overrides = {}) {
  const extra = overrides && typeof overrides === 'object' ? overrides : {};
  const merged = { ...TESTNET_RISK_PROFILE, ...readEngineRiskSettings(file), ...extra };
  return {
    riskPct: merged.riskPct,
    maxPositionUsd: merged.maxPositionUsd,
    leverage: merged.leverage,
    maxDailyLossPct: merged.maxDailyLossPct,
    maxOpen: merged.maxOpen,
  };
}

module.exports = { readEngineRiskSettings, loadPlannerRiskSettings, TESTNET_RISK_PROFILE };
