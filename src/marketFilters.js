'use strict';
/**
 * marketFilters.js — market-quality filters that sit beside price signals.
 *
 * Entry and stop still come from price. These filters answer different
 * questions before a plan is allowed to become a card:
 *   - Is the market liquid enough? (24h quote volume >= $50M by default)
 *   - Is the crowd already leaning against this trade? (funding rate)
 *   - Are positions being opened, or is open interest closing?
 *   - Is there a heavy sampled liquidation flow on the same side?
 *
 * The liquidation number is a LOWER BOUND: Binance's forceOrder stream sends
 * at most one order per symbol per second, so the tracker undercounts. The
 * liquidation filter stays inactive until the sample has enough coverage.
 */

const DEFAULTS = {
  minQuoteVolume: 50_000_000,          // USDT 24h quote volume
  maxFundingAgainst: 0.0005,           // 0.05% per funding interval (decimal, not pct)
  minOiChangePct: -0.5,                // reject when OI shrinks more than 0.5%
  maxLiquidationShare: 0.005,          // same-side sampled liq >= 0.5% of 24h volume
  minLiquidationCoverageHours: 6,      // do not enforce liquidations on a tiny sample
};

function num(v) {
  if (v == null || v === '') return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function usd(v) {
  const n = num(v);
  if (!Number.isFinite(n)) return '$—';
  if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (Math.abs(n) >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(2)}`;
}

function pct(v, dp = 4) {
  return `${v >= 0 ? '+' : ''}${v.toFixed(dp)}%`;
}

function fail(code, reason, metrics, warnings = []) {
  return { ok: false, code, reason, metrics, warnings };
}

/**
 * Evaluate market context for a directional signal.
 * `ctx`:
 *   { side, quoteVolume, fundingRate, openInterestChangePct, liquidations? }
 * `liquidations` shape is whatever liquidationTracker.snapshot() returns:
 *   { available, longUsd, shortUsd, coverageMs, undercounted, ... }
 */
function evaluateMarketFilters(ctx = {}, options = {}) {
  const cfg = { ...DEFAULTS, ...(options || {}) };
  const side = String(ctx.side || '').toLowerCase();
  const quoteVolume = num(ctx.quoteVolume);
  const fundingRate = num(ctx.fundingRate);
  const oiChangePct = num(ctx.openInterestChangePct);
  const snap = ctx.liquidations && typeof ctx.liquidations === 'object' ? ctx.liquidations : null;
  const coverageMs = snap ? Math.max(0, num(snap.coverageMs) || 0) : 0;
  const coverageHours = coverageMs / 3_600_000;
  const longUsd = snap ? Math.max(0, num(snap.longUsd) || 0) : 0;
  const shortUsd = snap ? Math.max(0, num(snap.shortUsd) || 0) : 0;
  const metrics = {
    quoteVolume: Number.isFinite(quoteVolume) ? quoteVolume : null,
    fundingRate: Number.isFinite(fundingRate) ? fundingRate : null,
    openInterestChangePct: Number.isFinite(oiChangePct) ? oiChangePct : null,
    longLiquidationsUsd: longUsd,
    shortLiquidationsUsd: shortUsd,
    liquidationCoverageHours: coverageHours,
    liquidationUndercounted: snap ? snap.undercounted !== false : null,
  };
  const warnings = [];
  const reasons = [];

  if (side !== 'long' && side !== 'short') {
    return fail('bad_side', 'side must be long or short', metrics, warnings);
  }

  // 1. Liquidity. Fail closed when the ticker is missing.
  if (!Number.isFinite(quoteVolume)) {
    return fail('liquidity_unavailable', '24h volume unavailable — skipping', metrics, warnings);
  }
  if (quoteVolume < cfg.minQuoteVolume) {
    return fail('thin_liquidity', `24h volume ${usd(quoteVolume)} is below ${usd(cfg.minQuoteVolume)} — thin market`, metrics, warnings);
  }
  reasons.push(`Liquidity ${usd(quoteVolume)} 24h`);

  // 2. Funding. Positive funding = longs pay; negative = shorts pay.
  if (!Number.isFinite(fundingRate)) {
    return fail('funding_unavailable', 'funding rate unavailable — skipping', metrics, warnings);
  }
  const fundingPct = fundingRate * 100;
  const crowdedLong = fundingRate >= cfg.maxFundingAgainst;
  const crowdedShort = fundingRate <= -cfg.maxFundingAgainst;
  if (side === 'long' && crowdedLong) {
    return fail('funding_crowded_side', `funding ${pct(fundingPct)} — longs are crowded and paying`, metrics, warnings);
  }
  if (side === 'short' && crowdedShort) {
    return fail('funding_crowded_side', `funding ${pct(fundingPct)} — shorts are crowded and paying`, metrics, warnings);
  }
  reasons.push(`Funding ${pct(fundingPct)} (${fundingRate >= 0 ? 'longs pay' : 'shorts pay'})`);

  // 3. Open interest. Falling OI means positions are closing, not building.
  if (!Number.isFinite(oiChangePct)) {
    return fail('open_interest_unavailable', 'open interest change unavailable — skipping', metrics, warnings);
  }
  if (oiChangePct < cfg.minOiChangePct) {
    return fail('open_interest_closing', `open interest ${pct(oiChangePct, 2)} — positions are closing`, metrics, warnings);
  }
  reasons.push(`Open interest ${pct(oiChangePct, 2)}`);

  // 4. Liquidations, only once enough of the sampled stream has been seen.
  if (!snap || !snap.available) {
    warnings.push('liquidation sample unavailable — liquidation filter inactive');
  } else {
    const sameSideUsd = side === 'long' ? longUsd : shortUsd;
    const share = quoteVolume > 0 ? sameSideUsd / quoteVolume : 0;
    if (coverageHours >= cfg.minLiquidationCoverageHours) {
      if (share >= cfg.maxLiquidationShare) {
        return fail(
          'liquidation_cascade',
          `sampled ${side} liquidations ${usd(sameSideUsd)} are ${(share * 100).toFixed(2)}% of 24h volume — forced flow still heavy`,
          metrics,
          warnings,
        );
      }
      reasons.push(`Sampled liq ${usd(longUsd)} long / ${usd(shortUsd)} short (undercounts)`);
    } else {
      warnings.push(`liquidation sample covers ${coverageHours.toFixed(1)}h (< ${cfg.minLiquidationCoverageHours}h) — filter inactive and undercounts`);
    }
  }

  return { ok: true, reasons, warnings, metrics };
}

module.exports = { evaluateMarketFilters, DEFAULTS };
