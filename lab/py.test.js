'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path'); const { spawnSync } = require('child_process');
const { createStore } = require('./data');
const bridge = require('./pybridge');
const I = require('./ind');
const EX = path.join(__dirname, 'examples');
const H = 3600e3, T0 = Date.UTC(2023, 0, 1);

function makeRows(n, seed = 5) {
  let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const rows = []; let p = 100;
  for (let i = 0; i < n; i++) { const o = p; p *= 1 + Math.sin(i / 70) * 0.003 + (rnd() - 0.5) * 0.012; rows.push([T0 + i * H, o, Math.max(o, p) * 1.003, Math.min(o, p) * 0.997, p, 100 + rnd() * 80]); }
  return rows;
}
function setup(n = 5000) {
  const store = createStore({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'lab-py-')), pauseMs: 0 });
  store.importRows({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h', rows: makeRows(n) });
  return store;
}
const target = { exchange: 'binance', market: 'perp', symbol: 'BTCUSDT' };
const count = a => a.reduce((x, y) => x + y, 0);
const py = bridge.findPython();

test('python runner is available (pandas + numpy)', () => { assert.ok(py.ok, JSON.stringify(py)); });

test('inspect reads class settings, parameters, and warns about unsupported callbacks', async () => {
  const r = await bridge.inspectFile(path.join(EX, 'rsi_dip_freqtrade.py'));
  const s = r.strategies[0];
  assert.equal(s.kind, 'freqtrade'); assert.equal(s.className, 'RsiDipUptrend');
  assert.equal(s.config.timeframe, '1h'); assert.equal(s.config.stoploss, -0.04); assert.deepEqual(s.config.minimal_roi, { '0': 0.08, '720': 0.03 });
  assert.equal(s.params[0].name, 'rsi_buy'); assert.equal(s.params[0].default, 32);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lab-cb-')), 'cb.py');
  fs.writeFileSync(tmp, 'from freqtrade.strategy import IStrategy\nclass S(IStrategy):\n  timeframe="1h"\n  def custom_stoploss(self, pair, trade, current_time, current_rate, current_profit, **kw):\n    return -0.01\n');
  const r2 = await bridge.inspectFile(tmp); assert.match(r2.strategies[0].warnings[0], /custom_stoploss.*not simulated/);
  const simple = await bridge.inspectFile(path.join(EX, 'ema_cross_simple.py'));
  assert.equal(simple.strategies[0].kind, 'simple'); assert.equal(simple.strategies[0].config.takeProfit, 0.06); assert.equal(simple.strategies[0].config.can_short, true);
});

test('freqtrade-style strategy with a 4h informative runs (4h resampled from 1h) and produces signals', async () => {
  const store = setup();
  const r = await bridge.generateSignals({ store, file: path.join(EX, 'rsi_dip_freqtrade.py'), targets: [target], tf: '1h' });
  const p = r.pairs['BTC/USDT:USDT'];
  assert.equal(p.n, 5000); assert.ok(count(p.signals.enterLong) > 5, 'entries: ' + count(p.signals.enterLong)); assert.ok(count(p.signals.exitLong) > 5);
  assert.equal(count(p.signals.enterShort), 0);
});

test('simple-format strategy produces long and short signals', async () => {
  const r = await bridge.generateSignals({ store: setup(), file: path.join(EX, 'ema_cross_simple.py'), targets: [target], tf: '1h' });
  const p = r.pairs['BTC/USDT:USDT']; assert.ok(count(p.signals.enterLong) > 10 && count(p.signals.enterShort) > 10);
});

test('lookahead check: catches a strategy that peeks, passes honest ones (incl. informative merge)', async () => {
  const store = setup(3000);
  const bad = await bridge.generateSignals({ store, file: path.join(EX, '_cheater_lookahead.py'), targets: [target], tf: '1h', lookahead: true });
  assert.equal(bad.pairs['BTC/USDT:USDT'].lookahead.ok, false);
  for (const f of ['rsi_dip_freqtrade.py', 'ema_cross_simple.py']) {
    const ok = await bridge.generateSignals({ store, file: path.join(EX, f), targets: [target], tf: '1h', lookahead: true });
    assert.equal(ok.pairs['BTC/USDT:USDT'].lookahead.ok, true, f + ' ' + JSON.stringify(ok.pairs['BTC/USDT:USDT'].lookahead));
  }
});

test('errors are explained: missing package, missing data, wrong row count', async () => {
  const store = setup(500);
  await assert.rejects(bridge.generateSignals({ store, file: path.join(EX, '_broken_import.py'), targets: [target], tf: '1h' }), /not_a_real_package_xyz.*pip install/);
  await assert.rejects(bridge.generateSignals({ store, file: path.join(EX, 'ema_cross_simple.py'), targets: [target], tf: '5m' }), /No 5m data.*Data tab/);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lab-rows-')), 'rows.py');
  fs.writeFileSync(tmp, 'TIMEFRAME="1h"\ndef populate(df):\n  return df.iloc[10:]\n');
  await assert.rejects(bridge.generateSignals({ store, file: tmp, targets: [target], tf: '1h' }), /same dataframe/);
  const tmp2 = path.join(path.dirname(tmp), 'boom.py'); fs.writeFileSync(tmp2, 'TIMEFRAME="1h"\ndef populate(df):\n  return df["nope"]\n');
  await assert.rejects(bridge.generateSignals({ store, file: tmp2, targets: [target], tf: '1h' }), e => /nope/.test(e.message) && /boom\.py/.test(e.where));
});

test('JS indicators match the Python/TA-Lib-style implementation', () => {
  const rows = makeRows(600, 9); const c = Float64Array.from(rows.map(r => r[4])), h = Float64Array.from(rows.map(r => r[2])), l = Float64Array.from(rows.map(r => r[3]));
  const script = `
import sys, json; sys.path.insert(0, ${JSON.stringify(path.join(__dirname, 'py'))})
import numpy as np, pandas as pd
from nexus_lab import _ta as T
d = json.load(sys.stdin); c, h, l = [pd.Series(d[k]) for k in ('c','h','l')]
m = T.macd(c); b = T.bbands(c, 20, 2, 2); a = T.dmi(h, l, c, 14)
L = lambda s: [None if x != x else x for x in s.tolist()]
print(json.dumps({'rsi': L(T.rsi(c,14)), 'ema': L(T.ema(c,21)), 'sma': L(T.sma(c,20)), 'macdh': L(m[2]), 'bbu': L(b[0]), 'atr': L(T.atr(h,l,c,14)), 'adx': L(a[0]), 'pdi': L(a[1])}))`;
  const r = spawnSync(py.cmd, [...py.pre, '-c', script], { input: JSON.stringify({ c: [...c], h: [...h], l: [...l] }), encoding: 'utf8', maxBuffer: 1e8 });
  assert.equal(r.status, 0, r.stderr);
  const P = JSON.parse(r.stdout);
  const cmp = (name, js) => { let worst = 0, compared = 0; for (let i = 0; i < js.length; i++) { const a = js[i], b = P[name][i]; if (isNaN(a) !== (b === null)) assert.fail(`${name}: NaN mismatch at ${i} (js ${a}, py ${b})`); if (!isNaN(a)) { worst = Math.max(worst, Math.abs(a - b)); compared++; } } assert.ok(compared > 400, name); assert.ok(worst < 1e-6, `${name} worst diff ${worst}`); };
  cmp('rsi', I.rsi(c, 14)); cmp('ema', I.ema(c, 21)); cmp('sma', I.sma(c, 20)); cmp('macdh', I.macd(c).hist); cmp('bbu', I.bbands(c, 20, 2).upper);
  cmp('atr', I.atr(h, l, c, 14)); cmp('adx', I.adx(h, l, c, 14).adx); cmp('pdi', I.adx(h, l, c, 14).plusDI);
});
