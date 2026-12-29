'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const EP = require('./entryPlanner');

function ramp(n = 80, start = 100, step = 0.2) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = start + i * step;
    const c = o + step;
    out.push({ t: i * 60000, o, h: c + 0.2, l: o - 0.2, c, v: 100 });
  }
  return out;
}

function flat(n = 80, center = 100, spread = 1) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = center;
    const c = center + Math.sin(i * 0.7) * 0.2;
    out.push({ t: i * 60000, o, h: center + spread, l: center - spread, c, v: 100 });
  }
  // add a clean swing high near 102 inside the window for blocking tests
  out[70] = { t: 70 * 60000, o: 100, h: 102, l: 99.5, c: 100.2, v: 100 };
  out[69].h = 100.8; out[71].h = 100.8;
  return out;
}

const baseSignal = (side = 'long', extra = {}) => ({
  id: 'sig-1', symbol: 'BTCUSDT', side, source: 'trade-signals', timeframe: '1h',
  reasons: ['EMA cross'], price: 116, ...extra,
});
const baseSettings = { equity: 1000, riskPct: 0.5, leverage: 2, stepSize: 0.001, minNotional: 5, feeRate: 0.0002, slippageRate: 0.0001, now: 1700000000000 };

test('propose builds a trail plan with 40/30/30 split, ATR stop, fees and sizing', () => {
  const candles = ramp();
  const r = EP.propose(baseSignal('long'), candles, baseSettings);
  assert.equal(r.ok, true, r.error);
  const p = r.plan;
  assert.equal(p.symbol, 'BTCUSDT');
  assert.equal(p.side, 'long');
  assert.equal(p.entryPrice, 116);
  assert.ok(p.stop < p.entryPrice);
  assert.equal(p.r, Math.round((p.entryPrice - p.stop) * 1e4) / 1e4);
  assert.deepEqual(p.split, [40, 30, 30]);
  assert.equal(p.targets.length, 3);
  assert.equal(p.targets[0].label, 'TP1');
  assert.equal(p.targets[1].label, 'TP2');
  assert.equal(p.targets[2].runner, true);
  assert.equal(p.targets[0].pct, 40);
  assert.equal(p.targets[1].pct, 30);
  assert.equal(p.targets[2].pct, 30);
  assert.ok(p.targets[0].price > p.entryPrice && p.targets[1].price > p.targets[0].price);
  assert.ok(p.costR > 0 && p.costR < 0.2);
  assert.ok(p.qty > 0);
  assert.equal(p.riskBudget, 5);
  assert.ok(p.moneyLostIfStop <= 5.3, `loss ${p.moneyLostIfStop} includes costs near risk budget`);
  assert.equal(p.expirySeconds, undefined);
  assert.equal(p.expiresAt - p.createdAt, 300000);
  assert.equal(p.calcMs >= 0, true);
});

test('scalp expiry is 60 seconds and short plans mirror prices', () => {
  const down = ramp().map((c, i) => {
    const v = 130 - i * 0.2;
    return { ...c, o: v, c: v - 0.2, h: v + 0.2, l: v - 0.4 };
  });
  const r = EP.propose(baseSignal('short', { timeframe: '5m', price: down[down.length - 1].c }), down, baseSettings);
  assert.equal(r.ok, true, r.error);
  const p = r.plan;
  assert.equal(p.side, 'short');
  assert.ok(p.stop > p.entryPrice);
  assert.ok(p.targets[0].price < p.entryPrice);
  assert.ok(p.targets[1].price < p.targets[0].price);
  assert.equal(p.expiresAt - p.createdAt, 60000);
});

test('rejects bad signal, side, symbol and candles', () => {
  assert.equal(EP.propose(null, ramp(), baseSettings).code, 'bad_signal');
  assert.equal(EP.propose(baseSignal('flat'), ramp(), baseSettings).code, 'bad_side');
  assert.equal(EP.propose(baseSignal('long', { symbol: '' }), ramp(), baseSettings).code, 'bad_symbol');
  assert.equal(EP.propose(baseSignal('long'), ramp(10), baseSettings).code, 'no_candles');
  const broken = ramp().map(c => ({ ...c, c: 0 }));
  assert.equal(EP.propose(baseSignal('long'), broken, baseSettings).code, 'no_candles');
  const zero = Array.from({ length: 30 }, (_, i) => ({ t: i, o: 100, h: 100, l: 100, c: 100, v: 1 }));
  assert.equal(EP.propose(baseSignal('long', { price: 100 }), zero, baseSettings).code, 'no_atr');
});

test('rejects bad entry, wrong-side stop, zero risk and leverage/liquidation', () => {
  const candles = ramp();
  assert.equal(EP.propose(baseSignal('long'), candles, { ...baseSettings, entryType: 'stop' }).code, 'bad_entry_type');
  assert.equal(EP.propose(baseSignal('long'), candles, { ...baseSettings, entryPrice: 0 }).code, 'bad_entry');
  assert.equal(EP.propose(baseSignal('long'), candles, { ...baseSettings, stopPrice: 120 }).code, 'stop_wrong_side');
  assert.equal(EP.propose(baseSignal('short'), candles, { ...baseSettings, stopPrice: 110 }).code, 'stop_wrong_side');
  assert.equal(EP.propose(baseSignal('long'), candles, { ...baseSettings, stopPrice: 116 }).code, 'stop_wrong_side');
  // stop inside liquidation distance for 2x leverage (116 * 0.5 = 58)
  assert.equal(EP.propose(baseSignal('long'), candles, { ...baseSettings, stopPrice: 50 }).code, 'stop_beyond_liquidation');
  assert.equal(EP.propose(baseSignal('short'), candles, { ...baseSettings, stopPrice: 200 }).code, 'stop_beyond_liquidation');
  assert.equal(EP.propose(baseSignal('long'), candles, { ...baseSettings, leverage: 0.5 }).code, 'bad_leverage');
});

test('rejects a resistance level before 1.5R and TP2 below 1.5R', () => {
  const candles = flat();
  // long entry 100, stop 90 => R=10; swing high 102 is before 1.5R=15
  const r = EP.propose(baseSignal('long', { price: 100 }), candles, {
    ...baseSettings, entryPrice: 100, stopPrice: 90, leverage: 5,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'level_before_1_5R');
  // explicit TP2 at 1.2R is rejected
  const r2 = EP.propose(baseSignal('long', { price: 100 }), candles, {
    ...baseSettings, entryPrice: 100, stopPrice: 90, leverage: 5, ignoreLevels: true, tp1Price: 105, tp2Price: 112,
  });
  assert.equal(r2.code, 'tp2_below_1_5R');
  // wrong side targets
  const r3 = EP.propose(baseSignal('long', { price: 100 }), candles, {
    ...baseSettings, entryPrice: 100, stopPrice: 90, leverage: 5, ignoreLevels: true, tp1Price: 95, tp2Price: 130,
  });
  assert.equal(r3.code, 'take_profit_wrong_side');
  // TP1 beyond TP2
  const r4 = EP.propose(baseSignal('long', { price: 100 }), candles, {
    ...baseSettings, entryPrice: 100, stopPrice: 90, leverage: 5, ignoreLevels: true, tp1Price: 130, tp2Price: 120,
  });
  assert.equal(r4.code, 'tp1_beyond_tp2');
});

test('rejects costs above 0.2R, bad split, small size, equity and risk', () => {
  const candles = ramp();
  // huge round-trip fee relative to a tight stop
  const tight = EP.propose(baseSignal('long'), candles, {
    ...baseSettings, entryPrice: 116, stopPrice: 115.9, leverage: 2, ignoreLevels: true,
    feeRate: 0.01, slippageRate: 0.01,
  });
  assert.equal(tight.code, 'cost_too_high');
  const split = EP.propose(baseSignal('long'), candles, { ...baseSettings, split: [50, 30, 10] });
  assert.equal(split.code, 'bad_split');
  const tiny = EP.propose(baseSignal('long'), candles, { ...baseSettings, equity: 10, riskPct: 0.01, minNotional: 5 });
  assert.equal(tiny.ok, false);
  assert.equal(tiny.code, 'size_below_minimum');
  assert.equal(EP.propose(baseSignal('long'), candles, { ...baseSettings, equity: 0 }).code, 'bad_equity');
  assert.equal(EP.propose(baseSignal('long'), candles, { ...baseSettings, riskPct: 0 }).code, 'bad_risk');
  assert.equal(EP.propose(baseSignal('long'), candles, { ...baseSettings, riskPct: 101 }).code, 'bad_risk');
});

test('step size floors quantity and notional cap limits position value', () => {
  const candles = ramp();
  const r = EP.propose(baseSignal('long'), candles, {
    ...baseSettings, stepSize: 0.1, maxPositionUsd: 20,
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.plan.qty % 0.1 < 1e-9, true);
  assert.ok(r.plan.positionValue <= 20 + 1e-6);
  assert.ok(r.plan.margin <= 10 + 1e-6);
  const r2 = EP.propose(baseSignal('long'), candles, { ...baseSettings, stepSize: 1000 });
  assert.equal(r2.code, 'size_below_minimum');
});

test('trail off uses a single TP, warns below 1.5R, and computes fees/sizing', () => {
  const candles = ramp();
  const r = EP.propose(baseSignal('long'), candles, {
    ...baseSettings, trail: false, takeProfitR: 2,
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.plan.trailEnabled, false);
  assert.deepEqual(r.plan.split, [100]);
  assert.equal(r.plan.targets.length, 1);
  assert.equal(r.plan.targets[0].label, 'TP');
  assert.equal(r.plan.targets[0].pct, 100);
  assert.equal(r.plan.targets[0].r, 2);

  const low = EP.propose(baseSignal('long'), candles, {
    ...baseSettings, trail: false, takeProfitPrice: 124, // ~0.67R on the default stop
  });
  assert.equal(low.ok, true, low.error);
  assert.ok(low.plan.targets[0].r < 1.5);
  assert.ok(low.plan.warnings.some(w => w.includes('1.5R')));

  const wrong = EP.propose(baseSignal('long'), candles, {
    ...baseSettings, trail: false, takeProfitPrice: 100,
  });
  assert.equal(wrong.code, 'take_profit_wrong_side');
});

test('replan recomputes qty/targets and preserves warning for below-1.5R TP', () => {
  const candles = ramp();
  const r = EP.propose(baseSignal('long'), candles, baseSettings);
  assert.equal(r.ok, true, r.error);
  const plan = r.plan;
  assert.equal(plan.id, null);

  const off = EP.replan(plan, { trailEnabled: false, takeProfitPrice: 122, riskPct: 1 }, { now: 1700000000000 + 5000 });
  assert.equal(off.ok, true, off.error);
  assert.equal(off.plan.trailEnabled, false);
  assert.equal(off.plan.targets.length, 1);
  assert.ok(off.plan.targets[0].r < 1.5);
  assert.ok(off.plan.warnings.some(w => w.includes('below 1.5R')));
  assert.ok(off.plan.qty > plan.qty);
  assert.equal(off.plan.createdAt, plan.createdAt);

  const bad = EP.replan(plan, { stop: 200 });
  assert.equal(bad.code, 'stop_wrong_side');
  const badSplit = EP.replan(plan, { split: [10, 10, 10] });
  assert.equal(badSplit.code, 'bad_split');
  const badTp = EP.replan(plan, { trailEnabled: false, takeProfitPrice: 90 });
  assert.equal(badTp.code, 'take_profit_wrong_side');

  const trailOn = EP.replan(plan, { stop: 112, tp1Price: 118, tp2Price: 125 });
  assert.equal(trailOn.ok, true, trailOn.error);
  assert.equal(trailOn.plan.targets[0].r, 0.5);
  assert.equal(trailOn.plan.r, 4);
  // TP2 = 2.25R -> valid
  assert.equal(trailOn.plan.targets[1].r, 2.25);
});

test('validateSplit only accepts positive percentages summing to 100', () => {
  assert.deepEqual(EP.validateSplit([40, 30, 30]), [40, 30, 30]);
  assert.equal(EP.validateSplit([50, 50, 10]), null);
  assert.equal(EP.validateSplit([0, 100]), null);
  assert.equal(EP.validateSplit([]), null);
  assert.equal(EP.validateSplit('40/30/30'), null);
});
