'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http'); const fs = require('fs'); const os = require('os'); const path = require('path'); const { spawn } = require('child_process');
const { createLabApi } = require('./api');
const H = 3600e3, T0 = Date.UTC(2024, 0, 1);
const candle = i => [T0 + i * H, 100 + i * 0.01 + Math.sin(i / 30) * 3, 104 + Math.sin(i / 30) * 3, 97 + Math.sin(i / 30) * 3, 100.5 + i * 0.01 + Math.sin((i + 1) / 30) * 3, 10];

function call(port, method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { Host: `127.0.0.1:${port}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, res => {
      let t = ''; res.on('data', c => t += c); res.on('end', () => { let j = null; try { j = JSON.parse(t); } catch (_) {} resolve({ status: res.statusCode, json: j, text: t }); });
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}
const post = (port, url, body, h = {}) => call(port, 'POST', url, body, { 'X-Nexus-Lab': '1', ...h });

test('lab API: guards, download job, upload, backtest, results', async () => {
  const mock = async url => {
    const u = new URL(url); if (u.pathname !== '/fapi/v1/klines') { if (u.pathname.includes('fundingRate')) return []; throw new Error('unmocked ' + url); }
    const s = +u.searchParams.get('startTime'), e = +u.searchParams.get('endTime'), out = [];
    for (let i = Math.max(0, Math.floor((s - T0) / H)); i < 6000 && out.length < 1500; i++) { const c = candle(i); if (c[0] > e) break; if (c[0] >= s) out.push(c.map(String).concat(['0'])); }
    return out;
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-api-'));
  const lab = createLabApi({ dataDir, fetchJson: mock, pauseMs: 0 });
  const srv = http.createServer((req, res) => { const p = new URL(req.url, 'http://x').pathname; if (p.startsWith('/api/lab/')) lab.handle(req, res, p); else { res.writeHead(404); res.end(); } });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const port = srv.address().port;
  try {
    assert.equal((await call(port, 'GET', '/api/lab/status')).status, 200);
    assert.equal((await post(port, '/api/lab/data/download', { jobs: [{}] }, { Host: 'evil.example.com' })).status, 403, 'DNS-rebinding Host rejected');
    assert.equal((await call(port, 'POST', '/api/lab/strategies/upload', { files: [] })).status, 403, 'missing CSRF header rejected');
    assert.equal((await post(port, '/api/lab/data/download', { jobs: [{}] }, { Origin: 'https://evil.example.com' })).status, 403, 'cross-origin rejected');
    assert.equal((await post(port, '/api/lab/data/download', { jobs: [{}] }, { 'X-Forwarded-For': '8.8.8.8' })).status, 403, 'proxied request rejected');

    const now = T0 + 5500 * H;
    const dl = await post(port, '/api/lab/data/download', { jobs: [{ exchange: 'binance', market: 'perp', symbol: 'btc', tf: '1h', fromMs: T0, toMs: now }, { exchange: 'bybit', market: 'perp', symbol: 'ETH', tf: '8h' }] });
    assert.equal(dl.status, 200);
    let job; for (let i = 0; i < 100; i++) { job = (await call(port, 'GET', '/api/lab/jobs/' + dl.json.jobId)).json; if (job.status === 'done') break; await new Promise(r => setTimeout(r, 50)); }
    assert.equal(job.status, 'done'); assert.equal(job.items[0].status, 'done'); assert.ok(job.items[0].result.candles >= 5000, JSON.stringify(job.items[0]));
    assert.equal(job.items[1].status, 'error'); assert.match(job.items[1].error, /does not offer 8h/);
    const data = (await call(port, 'GET', '/api/lab/data')).json.datasets; assert.equal(data.length, 1); assert.equal(data[0].symbol, 'BTCUSDT');

    const ex = await post(port, '/api/lab/examples/add', {}); assert.ok(ex.json.results.every(r => r.ok), JSON.stringify(ex.json.results));
    const bad = await post(port, '/api/lab/strategies/visual', { spec: { timeframe: '1h', entryLong: { op: 'and', rules: [{ left: { ind: 'rsi', period: 0 }, cmp: '<', right: { value: 30 } }] } } });
    assert.equal(bad.status, 400); assert.ok(bad.json.validation.length);
    const vis = await post(port, '/api/lab/strategies/visual', { spec: { version: 1, name: 'rsi bounce', timeframe: '1h', entryLong: { op: 'and', rules: [{ left: { ind: 'rsi', period: 14 }, cmp: '<', right: { value: 35 } }] }, exitLong: { op: 'and', rules: [{ left: { ind: 'rsi', period: 14 }, cmp: '>', right: { value: 55 } }] }, risk: { stoploss: 0.03, rr: 2 } } });
    assert.equal(vis.status, 200);
    const list = (await call(port, 'GET', '/api/lab/strategies')).json.strategies; assert.ok(list.length >= 3);
    const detail = await call(port, 'GET', '/api/lab/strategies/' + vis.json.strategy.id); assert.equal(detail.json.spec.name, 'rsi bounce');

    const bt = await post(port, '/api/lab/backtest', { strategyIds: [vis.json.strategy.id], targets: [{ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT' }], run: { capital: 5000 } });
    assert.equal(bt.status, 200);
    let run; for (let i = 0; i < 200; i++) { run = (await call(port, 'GET', '/api/lab/runs/' + bt.json.runId)).json; if (run.status !== 'running') break; await new Promise(r => setTimeout(r, 100)); }
    assert.equal(run.status, 'done'); assert.ok(!run.results[0].error, run.results[0].error); assert.ok(run.results[0].metrics.summary.trades > 5);
    assert.equal((await call(port, 'GET', '/api/lab/runs')).json.runs.length, 1);
    assert.equal((await post(port, '/api/lab/backtest', { strategyIds: [], targets: [] })).status, 400);
  } finally { srv.close(); }
});

test('lab API: forex exchange is listed and downloads through the injected history feed', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-api-fx-'));
  const times = [2, 3, 4, 5, 8].map(d => Date.UTC(2024, 0, d));
  const seen = [];
  const lab = createLabApi({ dataDir, pauseMs: 0, forexHistory: async (q) => {
    seen.push(q);
    return { candles: times.filter(t => t >= q.startMs && t <= q.endMs).map((t, i) => ({ t, o: 1.1, h: 1.1 + i / 100, l: 1.09, c: 1.1 + i / 1000, v: 0 })) };
  } });
  const srv = http.createServer((req, res) => { const p = new URL(req.url, 'http://x').pathname; if (p.startsWith('/api/lab/')) lab.handle(req, res, p); else { res.writeHead(404); res.end(); } });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const port = srv.address().port;
  try {
    const st = (await call(port, 'GET', '/api/lab/status')).json;
    assert.ok(st.exchanges.forex, 'forex exchange exposed to the UI');
    assert.deepEqual(st.exchanges.forex.markets, ['spot']);
    assert.ok(st.exchanges.forex.timeframes.includes('1d') && !st.exchanges.forex.timeframes.includes('3m'));
    const dl = await post(port, '/api/lab/data/download', { jobs: [{ exchange: 'forex', market: 'spot', symbol: 'EUR/USD', tf: '1d', fromMs: Date.UTC(2024, 0, 1) }] });
    assert.equal(dl.status, 200);
    let job; for (let i = 0; i < 100; i++) { job = (await call(port, 'GET', '/api/lab/jobs/' + dl.json.jobId)).json; if (job.status === 'done') break; await new Promise(r => setTimeout(r, 50)); }
    assert.equal(job.items[0].status, 'done', JSON.stringify(job.items[0]));
    assert.equal(job.items[0].result.symbol, 'EURUSD');
    assert.equal(job.items[0].result.candles, 5);
    assert.equal(job.items[0].result.gaps, 0);
    assert.equal(seen[0].symbol, 'EUR/USD'); assert.equal(seen[0].base, undefined);
    const data = (await call(port, 'GET', '/api/lab/data')).json.datasets;
    assert.equal(data.length, 1); assert.equal(data[0].exchange, 'forex'); assert.equal(data[0].symbol, 'EURUSD');
    const bad = await post(port, '/api/lab/data/download', { jobs: [{ exchange: 'forex', market: 'spot', symbol: 'BTC', tf: '1d', fromMs: Date.UTC(2024, 0, 1) }] });
    let bj; for (let i = 0; i < 100; i++) { bj = (await call(port, 'GET', '/api/lab/jobs/' + bad.json.jobId)).json; if (bj.status === 'done') break; await new Promise(r => setTimeout(r, 50)); }
    assert.match(bj.items[0].error, /Forex pair must look like/);
  } finally { srv.close(); }
});

const { createStore } = require('./data');

test('lab API: taker-buy flow backfill job fills the flow sidecar for legacy Binance datasets', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-api-flow-'));
  const now = T0 + 30 * H;
  const fmt = c => [String(c[0]), String(c[1]), String(c[2]), String(c[3]), String(c[4]), String(c[5]), String(c[5]), String(c[5] * c[4]), '5', '6', String(6 * c[4]), '0'];
  const mock = async url => {
    const u = new URL(url);
    if (u.pathname.includes('fundingRate')) return [];
    if (u.pathname === '/fapi/v1/klines') {
      const s = +u.searchParams.get('startTime'), e = +u.searchParams.get('endTime'), out = [];
      for (let i = 0; i < 40; i++) { const c = candle(i); if (c[0] >= s && c[0] <= e) out.push(fmt(c)); }
      return out;
    }
    throw new Error('unmocked ' + url);
  };
  const store = createStore({ dataDir, fetchJson: mock, pauseMs: 0, now: () => now });
  store.importRows({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h', rows: [0, 1, 2, 3, 4].map(candle) });
  const lab = createLabApi({ dataDir, store });
  const srv = http.createServer((req, res) => { const p = new URL(req.url, 'http://x').pathname; if (p.startsWith('/api/lab/')) lab.handle(req, res, p); else { res.writeHead(404); res.end(); } });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); const port = srv.address().port;
  try {
    let before = (await call(port, 'GET', '/api/lab/data')).json.datasets;
    assert.equal(before.length, 1); assert.equal(before[0].flowCandles, 0); assert.equal(before[0].volumeKind, 'real');
    assert.equal((await post(port, '/api/lab/data/flow', { jobs: [] })).status, 400);
    assert.equal((await call(port, 'POST', '/api/lab/data/flow', { jobs: [{ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h' }] })).status, 403, 'CSRF header required');
    const dl = await post(port, '/api/lab/data/flow', { jobs: [{ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', tf: '1h' }, { exchange: 'bybit', market: 'perp', symbol: 'BTCUSDT', tf: '1h' }] });
    assert.equal(dl.status, 200);
    let job; for (let i = 0; i < 100; i++) { job = (await call(port, 'GET', '/api/lab/jobs/' + dl.json.jobId)).json; if (job.status === 'done') break; await new Promise(r => setTimeout(r, 50)); }
    assert.equal(job.kind, 'flow');
    assert.equal(job.items[0].status, 'done', JSON.stringify(job.items[0])); assert.equal(job.items[0].result.flowPct, 100); assert.equal(job.items[0].result.flowCandles, 5);
    assert.equal(job.items[1].status, 'error'); assert.match(job.items[1].error, /does not publish taker-buy volume/);
    const after = (await call(port, 'GET', '/api/lab/data')).json.datasets;
    assert.equal(after[0].flowPct, 100); assert.equal(after[0].flowCandles, 5);
    assert.equal((await call(port, 'POST', '/api/lab/data/delete-all', {})).status, 403, 'CSRF header required');
    const del = await post(port, '/api/lab/data/delete-all', {});
    assert.equal(del.status, 200); assert.equal(del.json.removed, 1); assert.equal(del.json.files, 2);
    assert.equal((await call(port, 'GET', '/api/lab/data')).json.datasets.length, 0);
    assert.equal((await post(port, '/api/lab/data/delete-all', {})).json.removed, 0, 'idempotent when already empty');
  } finally { srv.close(); }
});

test('server.js: app files are public, secrets and server code are not (and PORT is configurable)', async () => {
  const port = 3500 + Math.floor(Math.random() * 400);
  const root = path.join(__dirname, '..'); fs.writeFileSync(path.join(root, 'config.json'), '{"telegram":{"api_hash":"SECRET"}}');
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await call(port, 'GET', '/')).status === 200) break; } catch (_) {} await new Promise(r => setTimeout(r, 100)); }
    for (const [url, want] of [['/', 200], ['/index.html', 200], ['/src/styles.css', 200], ['/src/main.js', 200], ['/manifest.json', 200],
      ['/config.json', 404], ['/server.js', 404], ['/package.json', 404], ['/lab/api.js', 404], ['/lab/py/pyrunner.py', 404], ['/data/lab/strategies/index.json', 404],
      ['/.env', 404], ['/src/../config.json', 404], ['/%2e%2e/config.json', 404], ['/src/%2e%2e/config.json', 404], ['/..%2fconfig.json', 404], ['/src/signalEngine/parser.test.js', 404]]) {
      const r = await call(port, 'GET', url); assert.equal(r.status, want, `${url} -> ${r.status}`);
      if (want === 404) assert.ok(!/SECRET/.test(r.text), url + ' leaked');
    }
    assert.equal((await call(port, 'GET', '/api/lab/status')).status, 200);
  } finally { child.kill(); fs.rmSync(path.join(root, 'config.json'), { force: true }); }
});
