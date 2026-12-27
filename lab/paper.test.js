'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { createStore } = require('./data'); const { createLibrary } = require('./library'); const { createRunner } = require('./runner'); const { createPaper } = require('./paper');
const H = 3600e3, START = Date.UTC(2024, 0, 1);

function candle(t) { const i = (t - START) / H, p = 100 + 8 * Math.sin(i / 11) + 0.05 * i, o = 100 + 8 * Math.sin((i - 1) / 11) + 0.05 * (i - 1); return [t, o, Math.max(o, p) + 0.3, Math.min(o, p) - 0.3, p, 50]; }
function setup(clock) {
  const fetchJson = async url => {
    const m = /klines\?symbol=\w+&interval=1h&startTime=(\d+)&endTime=(\d+)/.exec(url); if (!m) return [];
    const out = []; for (let t = Math.ceil(+m[1] / H) * H; t <= +m[2] && t <= clock.now; t += H) out.push(candle(t).map((v, k) => (k === 0 ? v : String(v))));
    return out;
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-paper-'));
  const store = createStore({ dataDir, pauseMs: 0, fetchJson, now: () => clock.now });
  const library = createLibrary({ dataDir }), runner = createRunner({ store, library, dataDir });
  const paper = createPaper({ store, library, runner, dataDir, now: () => clock.now });
  return { store, library, runner, paper, dataDir };
}
const visual = { version: 1, name: 'Oscillator buy', timeframe: '1h', entryLong: { op: 'and', rules: [{ left: { ind: 'rsi', period: 14 }, cmp: '<', right: { value: 40 } }] }, exitLong: { op: 'and', rules: [{ left: { ind: 'rsi', period: 14 }, cmp: '>', right: { value: 60 } }] }, risk: { stoploss: 0.03, rr: 2 } };
const tgt = [{ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT' }];

test('paper account replays live candles through the backtest engine and exposes open/pending/equity', async () => {
  const clock = { now: START + 400 * H + 20e3 };
  const { library, paper } = setup(clock);
  const e = library.addVisual(visual);
  const a = paper.create({ strategyId: e.id, targets: tgt, run: { capital: 10000, funding: false } });
  assert.equal(a.startedAt, START + 400 * H);
  let t1 = await paper.tick(a.id); assert.equal(t1.lastError, null, t1.lastError);
  assert.ok(t1.snapshot && t1.snapshot.equity === 10000, 'nothing has happened yet');
  clock.now += 120 * H;                                                               // 5 days later
  const t2 = await paper.tick(a.id); assert.equal(t2.lastError, null, t2.lastError);
  const s = t2.snapshot; assert.ok(s.summary.trades + s.open.length > 0, 'the strategy traded');
  assert.ok(s.curve.length > 10 && s.lastBar === START + 519 * H);
  if (s.open.length) { const o = s.open[0]; assert.ok(o.stop && o.takeProfit && o.stop < o.entry, 'stop and target levels are shown'); }
  assert.ok(s.gap == null || typeof s.gap.avgAdversePct === 'number');
  assert.equal(paper.list()[0].id, a.id);
});

test('scheduler only ticks after a NEW candle has closed (and waits for the exchange to finalise it)', async () => {
  const clock = { now: START + 400 * H + 20e3 };
  const { library, paper } = setup(clock);
  const e = library.addVisual(visual); const a = paper.create({ strategyId: e.id, targets: tgt, run: { funding: false } });
  await paper.schedulerPass(); assert.equal(paper.get(a.id).lastBar, START + 399 * H, 'first pass processes the newest closed candle');
  const stamp = paper.get(a.id).lastTickAt; clock.now += 10 * 60e3; await paper.schedulerPass(); assert.equal(paper.get(a.id).lastTickAt, stamp, 'no new candle, no work');
  clock.now = START + 401 * H + 3e3; await paper.schedulerPass(); assert.equal(paper.get(a.id).lastTickAt, stamp, 'candle just closed but not finalised yet');
  clock.now = START + 401 * H + 20e3; await paper.schedulerPass(); assert.equal(paper.get(a.id).lastBar, START + 400 * H);
});

test('errors are kept on the account with a back-off, not thrown; unsupported kinds are refused clearly', async () => {
  const clock = { now: START + 400 * H + 20e3 };
  const { library, paper, store } = setup(clock);
  const e = library.addVisual(visual); const a = paper.create({ strategyId: e.id, targets: tgt, run: {} });
  store.download = async () => { throw new Error('exchange unreachable'); };
  const r = await paper.tick(a.id); assert.match(r.lastError, /unreachable/); assert.ok(r.nextTryAt > clock.now);
  const pf = library.addPortfolio({ strategy: 'ranking' }); assert.throws(() => paper.create({ strategyId: pf.id, targets: tgt }), /not paper-traded/);
});

test('live signals list fresh pending entries with levels and the latest backtest verdict', () => {
  const clock = { now: START + 400 * H + 20e3 };
  const { library, paper, dataDir } = setup(clock);
  const e = library.addVisual(visual); const a = paper.create({ strategyId: e.id, targets: tgt, run: {} });
  const acc = paper.get(a.id); acc.snapshot = { pending: [{ pair: 'BTC/USDT:USDT', action: 'enter', side: 'long', signalT: START + 399 * H, refPrice: 100, formingOpen: 100.5, stop: 97.5, takeProfit: 106, expiresAt: START + 402 * H }, { pair: 'BTC/USDT:USDT', action: 'exit', side: 'long', signalT: 1, refPrice: 1 }], open: [], summary: {}, curve: [] };
  fs.writeFileSync(path.join(dataDir, 'paper', a.id + '.json'), JSON.stringify(acc));
  const sig = paper.liveSignals(); assert.equal(sig.length, 1); assert.equal(sig[0].entry, 100.5); assert.equal(sig[0].stop, 97.5); assert.equal(sig[0].side, 'long');
});
