'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createAutoTrader } = require('./autoTrader');
const { rankByVolume, volumeChange } = require('./marketUniverse');

const NOW = 10_000_000;
const candles = (lastVol = 30) => Array.from({ length: 30 }, (_, i) => ({
  c: 100, v: i === 29 ? lastVol : 10, closeTime: NOW - (30 - i) * 1000,
}));
const record = {
  id: 'r1', source: 'signal-scanner', symbol: 'SOLUSDT', side: 'long',
  timeframe: '5m', expiresAt: NOW + 1000, reasons: ['EMA cross'],
};
const baseCtx = {
  quoteVolume: 80_000_000,
  fundingRate: 0.0001,
  openInterestChangePct: 1.2,
  liquidations: { available: false, coverageMs: 0 },
};

function rig(mode, engineMode, opts = {}) {
  const lastVol = opts.lastVol == null ? 30 : opts.lastVol;
  const approved = [];
  const created = [];
  const plans = {
    createPlan: async ({ signal }) => {
      created.push(signal);
      return {
        ok: true, duplicate: false,
        plan: {
          id: 'p1',
          enginePreview: { ok: true, mode: engineMode, will_send: engineMode !== 'shadow' },
        },
      };
    },
    approve: async (id) => { approved.push(id); return { ok: true }; },
  };
  const trader = createAutoTrader({
    plans,
    binance: { klines: async () => candles(lastVol) },
    marketContext: async () => ({ ...baseCtx, ...(opts.ctx || {}) }),
    mode,
    now: () => NOW,
    tradeGuard: opts.tradeGuard,
    maxPerHour: opts.maxPerHour,
  });
  return { trader, approved, created };
}

test('auto submits only when the engine is also automatic', async () => {
  const yes = rig('auto', 'auto_small');
  assert.strictEqual((await yes.trader.onRecord(record)).action, 'submitted');
  assert.deepStrictEqual(yes.approved, ['p1']);
  for (const engineMode of ['shadow', 'approve_each']) {
    const no = rig('auto', engineMode);
    assert.strictEqual((await no.trader.onRecord(record)).action, 'card');
    assert.strictEqual(no.approved.length, 0);
  }
});

test('cards mode never approves; quiet volume and other sources are skipped', async () => {
  const cards = rig('cards', 'auto');
  assert.strictEqual((await cards.trader.onRecord(record)).action, 'card');
  assert.strictEqual(cards.approved.length, 0);
  assert.strictEqual((await rig('auto', 'auto', { lastVol: 10 }).trader.onRecord(record)).action, 'skipped');
  assert.strictEqual((await cards.trader.onRecord({ ...record, source: 'arbitrage' })).action, 'ignored');
  assert.strictEqual((await rig('off', 'auto').trader.onRecord(record)).action, 'off');
});

test('plan reasons carry volume, liquidity, funding and open interest', async () => {
  const r = rig('cards', 'auto');
  await r.trader.onRecord(record);
  assert.strictEqual(r.created.length, 1);
  const reasons = r.created[0].reasons.join('\n');
  assert.match(reasons, /Volume \$3\.0K \(3\.00x 20-bar avg\)/);
  assert.match(reasons, /Liquidity \$80\.0M 24h/);
  assert.match(reasons, /Funding \+0\.0100%/);
  assert.match(reasons, /Open interest \+1\.20%/);
  assert.match(reasons, /liquidations? sample unavailable/i);
});

test('market filters block thin liquidity, crowded funding, closing OI and liquidation cascades', async () => {
  const thin = rig('cards', 'auto', { ctx: { quoteVolume: 10_000_000 } });
  let out = await thin.trader.onRecord(record);
  assert.strictEqual(out.action, 'skipped');
  assert.strictEqual(out.code, 'thin_liquidity');

  const funding = rig('cards', 'auto', { ctx: { fundingRate: 0.0008 } });
  out = await funding.trader.onRecord(record);
  assert.strictEqual(out.code, 'funding_crowded_side');

  const oi = rig('cards', 'auto', { ctx: { openInterestChangePct: -1.2 } });
  out = await oi.trader.onRecord(record);
  assert.strictEqual(out.code, 'open_interest_closing');

  const liq = rig('cards', 'auto', {
    ctx: {
      liquidations: {
        available: true, coverageMs: 24 * 3_600_000, undercounted: true,
        longUsd: 2_000_000, shortUsd: 10_000,
      },
    },
  });
  out = await liq.trader.onRecord(record);
  assert.strictEqual(out.code, 'liquidation_cascade');
});

test('context fetch failures and trade guard fail closed', async () => {
  const approved = [];
  const plans = {
    createPlan: async () => { approved.push('created'); return { ok: true }; },
    approve: async () => ({ ok: true }),
  };
  const broken = createAutoTrader({
    plans,
    binance: { klines: async () => candles(30) },
    marketContext: async () => { throw new Error('binance down'); },
    mode: 'auto',
    now: () => NOW,
  });
  const out = await broken.onRecord(record);
  assert.strictEqual(out.action, 'skipped');
  assert.strictEqual(out.code, 'context_unavailable');
  assert.strictEqual(approved.length, 0);

  const guarded = rig('auto', 'auto', { tradeGuard: () => ({ blocked: true, reason: 'high impact event' }) });
  const g = await guarded.trader.onRecord(record);
  assert.strictEqual(g.action, 'skipped');
  assert.match(g.reason, /high impact/);
});

test('hourly cap is enforced', async () => {
  const r = rig('cards', 'auto', { maxPerHour: 1 });
  assert.strictEqual((await r.trader.onRecord(record)).action, 'card');
  const second = await r.trader.onRecord({ ...record, id: 'r2' });
  assert.strictEqual(second.action, 'skipped');
  assert.match(second.reason, /hourly limit/);
});

test('volume ranking and change', () => {
  const ranked = rankByVolume([
    { symbol: 'AUSDT', quoteVolume: '60000000' },
    { symbol: 'BUSDT', quoteVolume: '90000000' },
    { symbol: 'CUSDT', quoteVolume: '1' },
    { symbol: 'DUSDT', quoteVolume: '120000000' },
  ], { size: 2 });
  assert.deepStrictEqual(ranked.map(r => r.symbol), ['DUSDT', 'BUSDT']);
  assert.strictEqual(volumeChange(candles(30), NOW).ratio, 3);
  assert.strictEqual(volumeChange(candles(30).slice(0, 20), NOW), null);
});
