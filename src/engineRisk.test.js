'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readEngineRiskSettings, loadPlannerRiskSettings, TESTNET_RISK_PROFILE } = require('./engineRisk');

function tmpConfig(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-risk-'));
  const file = path.join(dir, 'config.json');
  if (obj !== undefined) fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj));
  return file;
}

test('operator testnet risk profile is the fallback when config is missing or invalid', () => {
  assert.deepEqual({ ...TESTNET_RISK_PROFILE }, {
    riskPct: 1, maxPositionUsd: 50, leverage: 3, maxDailyLossPct: 3, maxOpen: 1,
    maxSameDirection: 1, maxTotalExposureUsd: 50, maxTotalRiskPct: 1.5, maxTradesPerDay: 6,
    maxDrawdownPct: 6, maxSpreadPct: 0.1, maxFundingAgainstPct: 0.05,
    lossPauseCount: 3, lossPauseMinutes: 240, cooldownMinutes: 60,
    stalePriceMs: 10000, maxStaleCandles: 2, maxPriceMovePct: 1,
  });
  const missing = loadPlannerRiskSettings(path.join(os.tmpdir(), 'does-not-exist-nexus.json'));
  assert.deepEqual(missing, TESTNET_RISK_PROFILE);
  const invalid = loadPlannerRiskSettings(tmpConfig({ risk: { riskPct: 0, maxLeverage: 'x' } }));
  assert.deepEqual(invalid, TESTNET_RISK_PROFILE);
});

test('config risk aliases override the profile, including new limits', () => {
  const file = tmpConfig({
    risk: {
      riskPct: '0.75', maxPositionUsd: '40', maxLeverage: '4',
      maxDailyLossPct: '2.5', maxOpen: 2,
      maxSameDirection: 2, maxTotalExposureUsd: '150', maxTotalRiskPct: '1.5',
      maxTradesPerDay: 12, maxDrawdownPct: '5', maxSpreadPct: '0.08',
      stalePriceMs: 5000, maxStaleCandles: 3, cooldownMinutes: 30,
    },
  });
  const read = readEngineRiskSettings(file);
  assert.deepEqual(read, {
    riskPct: 0.75, maxPositionUsd: 40, leverage: 4, maxDailyLossPct: 2.5, maxOpen: 2,
    maxSameDirection: 2, maxTotalExposureUsd: 150, maxTotalRiskPct: 1.5,
    maxTradesPerDay: 12, maxDrawdownPct: 5, maxSpreadPct: 0.08,
    cooldownMinutes: 30, stalePriceMs: 5000, maxStaleCandles: 3,
  });
  const loaded = loadPlannerRiskSettings(file);
  assert.equal(loaded.riskPct, 0.75);
  assert.equal(loaded.maxSameDirection, 2);
  assert.equal(loaded.maxTotalExposureUsd, 150);
  assert.equal(loaded.maxFundingAgainstPct, 0.05);
  assert.equal(loadPlannerRiskSettings(file, { riskPct: 0.5 }).riskPct, 0.5);
});

test('example config carries the operator testnet risk limits', () => {
  const example = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'engine', 'engine.example.json'), 'utf8'));
  assert.equal(example.mode, 'testnet');
  assert.equal(Number(example.risk.riskPct), 1);
  assert.equal(Number(example.risk.maxPositionUsd), 50);
  assert.equal(Number(example.risk.maxLeverage), 3);
  assert.equal(Number(example.risk.maxDailyLossPct), 3);
  assert.equal(Number(example.risk.maxOpen), 1);
  assert.equal(Number(example.risk.maxSameDirection), 1);
  assert.equal(Number(example.risk.maxTotalExposureUsd), 50);
  assert.equal(example.modes['signal-scanner'], 'approve_each');
  assert.equal(example.modes['pattern-scanner'], 'approve_each');
});
