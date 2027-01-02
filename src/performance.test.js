'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { computePerformance, exitTypeOf } = require('./performance');

test('performance aggregates net PnL, R, profit factor and groups', () => {
  const t0 = Date.UTC(2027, 0, 1, 10, 0, 0);
  const trades = [
    {
      id: 'w1', source: 'signal-scanner', symbol: 'SOLUSDT', side: 'Long', status: 'CLOSED',
      filled_qty: '1', avg_fill_price: '100', stop: '98', realized_pnl: '5', closed_at: t0,
      take_profit: '104', reason: 'take profit', exit: {},
    },
    {
      id: 'l1', source: 'pattern-scanner', symbol: 'SOLUSDT', side: 'Short', status: 'CLOSED',
      filled_qty: '1', avg_fill_price: '100', stop: '102', realized_pnl: '-2', closed_at: t0 + 3600_000,
      reason: 'stop loss', exit: {},
    },
    {
      id: 'open', source: 'signal-scanner', symbol: 'BTCUSDT', side: 'Long', status: 'PROTECTED',
      filled_qty: '0.1', avg_fill_price: '90000', stop: '89000', realized_pnl: null, exit: {},
    },
    {
      id: 'shadow', source: 'signal-scanner', symbol: 'ETHUSDT', side: 'Long', status: 'SHADOW',
      realized_pnl: '100', closed_at: t0, exit: {},
    },
  ];
  const fills = [
    { trade_id: 'w1', fee: '0.5', funding: '-0.1' },
    { trade_id: 'l1', fee: '0.4', funding: '0' },
  ];
  const p = computePerformance({ trades, fills, now: t0 });
  assert.equal(p.overall.count, 2);
  assert.ok(Math.abs(p.overall.totalNet - (4.4 - 2.4)) < 1e-9);
  assert.equal(p.overall.wins, 1);
  assert.equal(p.overall.winRate, 0.5);
  assert.ok(p.overall.avgR > 0);
  assert.ok(p.bySource['signal-scanner'].count === 1);
  assert.ok(p.bySource['pattern-scanner'].count === 1);
  assert.equal(p.byCoin.SOLUSDT.count, 2);
  assert.equal(p.byHour['10'].count, 1);
  assert.equal(p.byHour['11'].count, 1);
  assert.equal(exitTypeOf({ reason: 'time stop: 0.1R' }), 'time_stop');
  assert.equal(exitTypeOf({ reason: 'manual close' }), 'manual');
  assert.ok(p.overall.fees > 0);
});
