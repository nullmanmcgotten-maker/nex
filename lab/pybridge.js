'use strict';
/** lab/pybridge.js — runs user Python strategies in a subprocess (lab/py/pyrunner.py). */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const RUNNER = path.join(__dirname, 'py', 'pyrunner.py');
const { oiPeriodFor, OI_PERIODS } = require('./data');

class PyError extends Error { constructor(msg, detail) { super(msg); this.detail = detail || null; } }

let cached = null;
function findPython(force) {
  if (cached && !force) return cached;
  const cands = [];
  if (process.env.NEXUS_PYTHON) cands.push([process.env.NEXUS_PYTHON, []]);
  cands.push(['python3', []], ['python', []], ['py', ['-3']]);
  const problems = [];
  for (const [cmd, pre] of cands) {
    const r = spawnSync(cmd, [...pre, '-c', 'import sys,pandas,numpy;print(sys.version.split()[0]+"|"+pandas.__version__+"|"+numpy.__version__)'], { encoding: 'utf8', timeout: 20000 });
    if (r.error) { problems.push(`${cmd}: not found`); continue; }
    if (r.status === 0) { const [py, pd, np] = r.stdout.trim().split('|'); cached = { ok: true, cmd, pre, version: py, pandas: pd, numpy: np }; return cached; }
    problems.push(`${cmd}: ${/No module named '?(\w+)/.exec(r.stderr || '') ? 'missing package ' + /No module named '?(\w+)/.exec(r.stderr)[1] : 'failed to start'}`);
  }
  cached = { ok: false, problems, help: 'Install Python 3.9+ from python.org, then run: pip install pandas numpy' };
  return cached;
}

function runJob(job, { timeoutMs = 10 * 60 * 1000 } = {}) {
  const py = findPython();
  if (!py.ok) return Promise.reject(new PyError('Python with pandas and numpy was not found. ' + py.help, py.problems));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-py-'));
  const jobFile = path.join(dir, 'job.json'), outFile = path.join(dir, 'out.json');
  fs.writeFileSync(jobFile, JSON.stringify({ ...job, out: outFile }));
  return new Promise((resolve, reject) => {
    const child = spawn(py.cmd, [...py.pre, RUNNER, jobFile], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' }, cwd: dir });
    let err = '', killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stderr.on('data', d => { if (err.length < 8000) err += d; });
    child.on('error', e => { clearTimeout(timer); cleanup(); reject(new PyError('Could not start Python: ' + e.message)); });
    child.on('close', code => {
      clearTimeout(timer);
      try {
        if (killed) return reject(new PyError(`The strategy ran longer than ${Math.round(timeoutMs / 1000)}s and was stopped.`));
        if (!fs.existsSync(outFile)) return reject(new PyError('The Python runner crashed' + (err ? ': ' + err.trim().split('\n').slice(-3).join(' | ') : ''), err));
        const res = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        if (!res.ok) { const e = new PyError(res.error.message || 'Strategy failed', res.error); e.type = res.error.type; e.where = res.error.where; return reject(e); }
        resolve(res);
      } catch (e) { reject(e instanceof PyError ? e : new PyError('Bad runner output: ' + e.message)); }
      finally { cleanup(); }
    });
    function cleanup() { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
  });
}

const pairName = (exchange, market, symbol) => {
  if (exchange === 'hyperliquid') return `${symbol}/USDC:USDC`;
  if (exchange === 'forex' && /^[A-Za-z]{6}$/.test(symbol)) return `${symbol.slice(0, 3).toUpperCase()}/${symbol.slice(3).toUpperCase()}`;
  const m = /^(.*?)(USDT|USDC|BUSD|USD)$/.exec(symbol); const base = m ? m[1] : symbol, quote = m ? m[2] : 'USDT';
  return market === 'perp' ? `${base}/${quote}:${quote}` : `${base}/${quote}`;
};

/** Inspect a strategy file: which strategies it defines, their settings, unsupported callbacks. */
const inspectFile = file => runJob({ mode: 'inspect', file }, { timeoutMs: 60000 });

/**
 * Run a Python strategy over stored candles.
 * @returns { config, warnings, pairs: { [pairName]: { n, signals:{enterLong..:Uint8Array}, lookahead? } } }
 */
async function generateSignals({ store, file, className, targets, tf, toMs, lookahead, paramOverrides }) {
  const manifest = {}; const pairs = [];
  for (const d of store.list()) {
    const tg = targets[0];
    if (d.exchange === tg.exchange && d.market === tg.market) { const p = store.pathFor({ ...d, symbol: d.symbol }); if (p) manifest[`${d.symbol}|${d.tf}`] = p; }
  }
  const flowWarn = { flow: false, proxy: false };
  for (const t of targets) {
    const f = store.pathFor({ exchange: t.exchange, market: t.market, symbol: t.symbol, tf });
    if (!f) throw new PyError(`No ${tf} data for ${t.symbol}. Download it in the Data tab first.`);
    const flowFile = t.exchange === 'binance' && typeof store.flowPathFor === 'function' ? store.flowPathFor({ exchange: t.exchange, market: t.market, symbol: t.symbol, tf }) : null;
    if (t.exchange === 'binance' && !flowFile) flowWarn.flow = true;
    if (t.exchange === 'forex') flowWarn.proxy = true;
    const extra = { fundingFile: t.market === 'perp' ? store.fundingFile({ exchange: t.exchange, symbol: t.symbol }) : null, flowFile, volumeKind: t.exchange === 'forex' ? 'proxy' : 'real' };
    let period = oiPeriodFor(tf), oiFile = t.market === 'perp' ? store.oiFile({ exchange: t.exchange, symbol: t.symbol, period }) : null;
    if (!oiFile && t.market === 'perp') { const alt = store.listOI().find(o => o.exchange === t.exchange && o.symbol === t.symbol.toUpperCase()); if (alt) { period = alt.period; oiFile = store.oiFile({ exchange: t.exchange, symbol: t.symbol, period }); } }
    pairs.push({ pair: pairName(t.exchange, t.market, t.symbol), key: t.symbol, file: f, ...extra, oiFile, oiPeriodMs: OI_PERIODS[period] });
  }
  const res = await runJob({ mode: lookahead ? 'lookahead' : 'signals', file, className, pairs, timeframe: tf, manifest, toMs, paramOverrides: paramOverrides || {} });
  const out = { config: res.config, warnings: res.warnings || [], pairs: {}, seconds: res.seconds };
  let src = ''; try { src = fs.readFileSync(file, 'utf8'); } catch (_) {}
  const covs = Object.values(res.pairs).map(p => p.coverage || {});
  const usesFlow = /(?:^|[^A-Za-z0-9_])(delta|cvd|absorption_flag|taker_buy_base|taker_buy_quote|quote_volume)(?:$|[^A-Za-z0-9_])/m.test(src);
  if (/absorption_flag/.test(src) && covs.some(c => !c.flow)) out.warnings.push('Your strategy uses absorption_flag, but taker-buy flow is missing for at least one pair (only Binance klines publish it). Re-download those pairs or run "Backfill taker-buy flow" in the Data tab; bars without flow are NaN.');
  if (usesFlow && flowWarn.flow && !covs.every(c => c.flow)) out.warnings.push('Your strategy uses taker-buy flow columns (delta / cvd / absorption_flag), but at least one Binance dataset has no flow sidecar yet. Run "Backfill taker-buy flow" in the Data tab; missing rows are NaN.');
  if (/(?:^|[^A-Za-z0-9_])(volume|rvol|volume_sma|absorption_flag|delta|cvd)(?:$|[^A-Za-z0-9_])/m.test(src) && flowWarn.proxy) out.warnings.push('Forex has no true volume: Twelve Data/OANDA give tick volume and daily ECB rates give zero. Volume columns on forex are a PROXY and are weighted lower — treat them as a liquidity hint, not real traded size.');
  if (/funding_rate/.test(src) && covs.some(c => (c.funding || 0) < 0.9)) out.warnings.push(`Your strategy uses funding_rate but funding history covers only ${Math.round(Math.min(...covs.map(c => c.funding || 0)) * 100)}% of the test window for at least one pair. Rows without data are NaN, so signals there are skipped. Download the pair again to fetch funding history.`);
  if (/open_interest/.test(src) && covs.some(c => (c.oi || 0) < 0.9)) out.warnings.push(`Your strategy uses open_interest but open-interest history covers only ${Math.round(Math.min(...covs.map(c => c.oi || 0)) * 100)}% of the test window for at least one pair (Binance keeps only about 30 days; Bybit keeps much longer). Rows without data are NaN.`);
  for (const [name, item] of Object.entries(res.pairs)) {
    const sig = {}; for (const [k, idx] of Object.entries(item.signals)) { const a = new Uint8Array(item.n); for (const i of idx) a[i] = 1; sig[k] = a; }
    out.pairs[name] = { n: item.n, signals: sig, lookahead: item.lookahead };
  }
  return out;
}

module.exports = { findPython, runJob, inspectFile, generateSignals, pairName, PyError };
