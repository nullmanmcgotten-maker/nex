'use strict';
// Turns scanner and pattern signals into plan cards (buttons), and in "auto"
// mode approves them when the ENGINE also says the source may trade by itself.
// Every candidate must pass price-volume plus liquidity, funding, open-interest
// and (once sampled) liquidation filters before a plan is created.
const { volumeChange } = require('./marketUniverse');
const { evaluateMarketFilters } = require('./marketFilters');
const { createMarketContext } = require('./marketContext');

const SOURCES = ['signal-scanner', 'pattern-scanner'];

function usd(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '$—';
  if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (Math.abs(n) >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(2)}`;
}

function createAutoTrader({
  plans,
  binance,
  marketContext,
  liquidations = null,
  tradeGuard,
  mode = 'off',
  timeframes = ['5m', '15m'],
  minVolumeRatio = 1.5,
  maxPerHour = 6,
  filterOptions = {},
  now = Date.now,
  log = () => {},
  onDecision = null,
}) {
  const recent = [];
  let queue = Promise.resolve();
  const contextSource = marketContext || createMarketContext({ binance, liquidations, now });
  const getContext = typeof contextSource === 'function'
    ? contextSource
    : (symbol, tf) => contextSource.get(symbol, tf);

  async function handle(record) {
    const skip = (reason, extra = {}) => {
      log('skipped', record.symbol, record.timeframe, reason);
      return { action: 'skipped', reason, ...extra };
    };
    if (mode !== 'cards' && mode !== 'auto') return { action: 'off' };
    if (!record || !SOURCES.includes(record.source)) return { action: 'ignored' };
    if (record.type && record.type !== 'signal') return { action: 'ignored' };
    if (record.side !== 'long' && record.side !== 'short') return skip('no direction');
    if (record.missed) return skip('missed candle');
    if (!timeframes.includes(record.timeframe)) return skip('timeframe not traded');
    if (!(Number(record.expiresAt) > now())) return skip('expired');
    while (recent.length && now() - recent[0] > 3600_000) recent.shift();
    if (recent.length >= maxPerHour) return skip('hourly limit');
    const guard = tradeGuard ? tradeGuard(now()) : null;
    if (guard && guard.blocked) return skip(guard.reason);

    let candles;
    try { candles = await binance.klines(record.symbol, record.timeframe, 300); }
    catch (e) { return skip(`candles unavailable: ${e && e.message ? e.message : e}`, { code: 'candles_unavailable' }); }
    const vol = volumeChange(candles, now());
    if (!vol) return skip('not enough volume data');
    if (vol.ratio < minVolumeRatio) return skip(`volume only ${vol.ratio.toFixed(2)}x average`);

    let ctx;
    try {
      ctx = await getContext(record.symbol, record.timeframe);
    } catch (e) {
      return skip(`market context unavailable: ${e && e.message ? e.message : e}`, { code: 'context_unavailable' });
    }
    const mf = evaluateMarketFilters({ side: record.side, ...(ctx || {}) }, filterOptions);
    if (!mf.ok) return skip(mf.reason, { code: mf.code, metrics: mf.metrics });

    const reasons = [
      `Volume ${usd(vol.lastUsd)} (${vol.ratio.toFixed(2)}x 20-bar avg)`,
      ...mf.reasons,
      ...(mf.warnings || []).map(w => `Note: ${w}`),
      ...(record.reasons || []),
    ].slice(0, 12);
    const made = await plans.createPlan({ signal: { ...record, reasons }, candles: candles.filter(c => c.closeTime < now()) });
    if (!made.ok) return skip(made.error || made.code);
    if (made.duplicate) return { action: 'duplicate' };
    recent.push(now());
    if (mode !== 'auto') return { action: 'card', id: made.plan.id };

    // approve() would also answer the engine's "awaiting approval", so only
    // call it when the engine's own mode for this source is automatic.
    const pv = made.plan.enginePreview;
    const engineAuto = pv && pv.ok && pv.will_send !== false && ['auto', 'auto_small'].includes(String(pv.mode));
    if (!engineAuto) {
      log('left as a card', record.symbol, `engine mode ${(pv && pv.mode) || 'unknown'}`);
      return { action: 'card', id: made.plan.id };
    }
    const out = await plans.approve(made.plan.id, { source: 'autotrader' });
    if (!out.ok) return skip(out.error || out.code);
    return { action: 'submitted', id: made.plan.id };
  }

  return {
    // One at a time, so the hourly limit holds.
    onRecord(record) {
      queue = queue.then(async () => {
        let result;
        try {
          result = await handle(record);
        } catch (e) {
          log('failed', record && record.symbol, e.message);
          result = { action: 'error', reason: e.message };
        }
        if (typeof onDecision === 'function') {
          try { await onDecision(record, result); }
          catch (e) { log('decision callback failed', record && record.id, e && e.message); }
        }
        return result;
      });
      return queue;
    },
  };
}

module.exports = { createAutoTrader, SOURCES };
