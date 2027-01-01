'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateMarketFilters, DEFAULTS } = require('./marketFilters');

const good = {
  side: 'long',
  quoteVolume: 120_000_000,
  fundingRate: 0.0001,
  openInterestChangePct: 2.4,
  liquidations: { available: false, coverageMs: 0 },
};

test('good market passes and reports liquidity, funding and OI reasons', () => {
  const out = evaluateMarketFilters(good);
  assert.equal(out.ok, true);
  assert.equal(DEFAULTS.minQuoteVolume, 50_000_000);
  assert.ok(out.reasons.some(r => /Liquidity \$120\.0M/.test(r)));
  assert.ok(out.reasons.some(r => /Funding \+0\.0100%/.test(r)));
  assert.ok(out.reasons.some(r => /Open interest \+2\.40%/.test(r)));
  assert.ok(out.warnings.some(w => /liquidation sample unavailable/.test(w)));
});

test('thin or missing volume is rejected', () => {
  assert.equal(evaluateMarketFilters({ ...good, quoteVolume: 49_000_000 }).code, 'thin_liquidity');
  assert.equal(evaluateMarketFilters({ ...good, quoteVolume: 150_000 }).code, 'thin_liquidity');
  assert.equal(evaluateMarketFilters({ ...good, quoteVolume: null }).code, 'liquidity_unavailable');
});

test('crowded funding is rejected on the side paying it; opposite side is allowed', () => {
  const longCrowded = evaluateMarketFilters({ ...good, fundingRate: 0.0005 });
  assert.equal(longCrowded.ok, false);
  assert.equal(longCrowded.code, 'funding_crowded_side');
  assert.equal(evaluateMarketFilters({ ...good, fundingRate: 0.0005, side: 'short' }).ok, true);
  const shortCrowded = evaluateMarketFilters({ ...good, fundingRate: -0.0006, side: 'short' });
  assert.equal(shortCrowded.code, 'funding_crowded_side');
  assert.equal(evaluateMarketFilters({ ...good, fundingRate: null }).code, 'funding_unavailable');
});

test('falling open interest and missing OI are rejected', () => {
  assert.equal(evaluateMarketFilters({ ...good, openInterestChangePct: -0.6 }).code, 'open_interest_closing');
  assert.equal(evaluateMarketFilters({ ...good, openInterestChangePct: null }).code, 'open_interest_unavailable');
});

test('liquidation filter only enforces after enough coverage and is marked undercounted', () => {
  const shortSample = evaluateMarketFilters({
    ...good,
    liquidations: { available: true, coverageMs: 2 * 3_600_000, undercounted: true, longUsd: 50_000_000, shortUsd: 0 },
  });
  assert.equal(shortSample.ok, true);
  assert.ok(shortSample.warnings.some(w => /filter inactive and undercounts/.test(w)));
  assert.equal(shortSample.metrics.liquidationUndercounted, true);

  const fullSample = evaluateMarketFilters({
    ...good,
    liquidations: { available: true, coverageMs: 8 * 3_600_000, undercounted: true, longUsd: 1_000_000, shortUsd: 0 },
  });
  assert.equal(fullSample.ok, false);
  assert.equal(fullSample.code, 'liquidation_cascade');
  assert.match(fullSample.reason, /undercount|forced flow/);

  // Short side is not blocked by long liquidations.
  const shortSide = evaluateMarketFilters({
    ...good,
    side: 'short',
    liquidations: { available: true, coverageMs: 8 * 3_600_000, undercounted: true, longUsd: 1_000_000, shortUsd: 0 },
  });
  assert.equal(shortSide.ok, true);
});

test('bad side fails closed', () => {
  assert.equal(evaluateMarketFilters({ ...good, side: 'flat' }).code, 'bad_side');
});
