'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path'); const { spawnSync } = require('child_process');
const { createStore } = require('./data');
const { createLibrary } = require('./library');
const { createRunner } = require('./runner');
const bridge = require('./pybridge');
const EX = path.join(__dirname, 'examples');
const H = 3600e3, T0 = Date.UTC(2022, 0, 1);

function rows(n, seed) {
  let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647; const out = []; let p = 100;
  for (let i = 0; i < n; i++) { const o = p; p *= 1 + Math.sin(i / 90) * 0.0035 + (rnd() - 0.495) * 0.013; out.push([T0 + i * H, o, Math.max(o, p) * 1.003, Math.min(o, p) * 0.997, p, 100 + rnd() * 80]); }
  return out;
}
const wait = async (runner, id) => { for (let i = 0; i < 600; i++) { const r = runner.getRun(id); if (r.status !== 'running') return r; await new Promise(r => setTimeout(r, 100)); } throw new Error('run timed out'); };
const visual = { version: 1, name: 'RSI dip in 4h uptrend', timeframe: '1h',
  entryLong: { op: 'and', rules: [{ left: { ind: 'ema', period: 21, tf: '4h' }, cmp: '>', right: { ind: 'ema', period: 55, tf: '4h' } }, { left: { ind: 'rsi', period: 14 }, cmp: '<', right: { value: 33 } }] },
  exitLong: { op: 'and', rules: [{ left: { ind: 'rsi', period: 14 }, cmp: '>', right: { value: 60 } }] },
  risk: { stoploss: 0.03, rr: 2 } };

test('bulk upload (files + zip + visual json), batch run over two pairs, graded results', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-e2e-'));
  const store = createStore({ dataDir, pauseMs: 0 }); const library = createLibrary({ dataDir }); const runner = createRunner({ store, library, dataDir });
  store.importRows({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h', rows: rows(9000, 5) });
  store.importRows({ exchange: 'binance', market: 'perp', symbol: 'ETHUSDT', tf: '1h', rows: rows(9000, 8) });

  const zipPath = path.join(dataDir, 'pack.zip');
  const z = spawnSync('python3', ['-c', `import zipfile,sys;z=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED);z.write(sys.argv[2],'bundle/ema_cross_simple.py');z.write(sys.argv[3],'bundle/_cheater_lookahead.py');z.close()`, zipPath, path.join(EX, 'ema_cross_simple.py'), path.join(EX, '_cheater_lookahead.py')]);
  assert.equal(z.status, 0, String(z.stderr));
  const res = await library.addFiles([
    { name: 'rsi_dip_freqtrade.py', text: fs.readFileSync(path.join(EX, 'rsi_dip_freqtrade.py'), 'utf8') },
    { name: '_broken_import.py', text: fs.readFileSync(path.join(EX, '_broken_import.py'), 'utf8') },
    { name: 'pack.zip', b64: fs.readFileSync(zipPath).toString('base64') },
    { name: 'dip.json', text: JSON.stringify(visual) },
    { name: 'notes.txt', text: 'hi' },
  ]);
  const byFile = Object.fromEntries(res.map(r => [r.file, r]));
  assert.equal(byFile['rsi_dip_freqtrade.py'].ok, true);
  assert.equal(byFile['ema_cross_simple.py'].ok, true, 'zip entries were unpacked');
  assert.equal(byFile['_broken_import.py'].ok, false); assert.match(byFile['_broken_import.py'].error, /pip install/);
  assert.equal(byFile['dip.json'].ok, true); assert.equal(byFile['notes.txt'].ok, false);
  const ids = library.list().filter(e => e.status === 'ok').map(e => e.id);
  assert.equal(ids.length, 4, ids.join(','));

  const targets = [{ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT' }, { exchange: 'binance', market: 'perp', symbol: 'ETHUSDT' }];
  const id = runner.start({ strategyIds: ids, targets, run: { capital: 10000, stake: { type: 'pct', value: 15 }, maxOpenTrades: 2, feePct: 0.05, slippagePct: 0.02, leverage: 1 } });
  const done = await wait(runner, id);
  assert.equal(done.status, 'done'); assert.equal(done.results.length, 4);
  const R = Object.fromEntries(done.results.map(r => [r.strategyId, r]));
  for (const r of done.results) assert.ok(!r.error, r.strategyId + ': ' + r.error);
  const cheater = R['_cheater_lookahead'] || Object.values(R).find(r => /cheater/.test(r.strategyId));
  assert.equal(cheater.validation.grade, 'invalid'); assert.ok(cheater.warnings.some(w => /LOOKAHEAD/.test(w)));
  const honest = Object.values(R).filter(r => r !== cheater);
  for (const r of honest) {
    assert.equal(r.validation.lookahead.ok, true, r.name);
    assert.ok(r.metrics.summary.trades > 20, `${r.name}: ${r.metrics.summary.trades} trades`);
    assert.ok(r.metrics.monthly.length >= 10, 'monthly table');
    assert.ok(r.metrics.byPair.length === 2, 'both pairs traded: ' + JSON.stringify(r.metrics.byPair.map(p => p.key)));
    assert.ok(r.validation.oos && r.validation.feeStress && r.validation.monteCarlo, 'validation ran');
    assert.ok(r.trades.length > 0 && r.metrics.curves.equity.length > 10);
    const sumMonthTrades = r.metrics.monthly.reduce((a, m) => a + m.trades, 0); assert.equal(sumMonthTrades, r.metrics.summary.trades);
  }
  assert.ok(runner.listRuns().some(x => x.id === id), 'run persisted');
  assert.ok(runner.getRun(id).results.length === 4);
});
