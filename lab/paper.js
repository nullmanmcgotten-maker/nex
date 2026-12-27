'use strict';
/**
 * lab/paper.js — paper trading: run a tested strategy on LIVE candles with pretend money.
 *
 * Every time a candle closes the account (1) pulls the newest closed candles, (2) regenerates the strategy's signals
 * on the whole history, (3) replays the account from its start time through the SAME simulator the backtests use
 * (engine.simulate with keepOpen), and (4) reports open positions, pending orders for the candle that just opened,
 * the equity curve and the trade log. Because live and backtest share one engine, any difference between paper and
 * backtest results is real market behaviour (gaps between signal and fill, missed data), not a second implementation.
 */
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const { simulate, normalizeStrategy } = require('./engine');
const { buildMetrics } = require('./metrics');
const { compileSpec } = require('./spec');
const { TF_MS } = require('./data');
const bridge = require('./pybridge');

const r4 = x => Math.round(x * 1e4) / 1e4, r2 = x => Math.round(x * 100) / 100;

function createPaper({ store, library, runner, dataDir, now = () => Date.now() }) {
  const dir = path.join(dataDir, 'paper'); fs.mkdirSync(dir, { recursive: true });
  const busy = new Set();
  const file = id => path.join(dir, path.basename(id) + '.json');
  const load = id => { try { return JSON.parse(fs.readFileSync(file(id), 'utf8')); } catch (_) { return null; } };
  const save = a => { const tmp = file(a.id) + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(a)); fs.renameSync(tmp, file(a.id)); };
  const all = () => fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => load(f.slice(0, -5))).filter(Boolean);

  /** Signals for one strategy over the stored candles — same routes as backtests. */
  async function generate(entry, targets, tf) {
    const names = targets.map(t => bridge.pairName(t.exchange, t.market, t.symbol)), datas = targets.map(t => store.load({ ...t, tf }));
    const signals = {};
    if (entry.kind === 'visual') { const c = compileSpec(library.readSpec(entry)); datas.forEach((d, i) => { signals[names[i]] = c.generate(d); }); return { cfg: c.strategy, signals, datas, names, warnings: [] }; }
    if (entry.kind === 'python') { const res = await bridge.generateSignals({ store, file: library.pathOf(entry), className: entry.className, targets, tf }); names.forEach(n => { signals[n] = res.pairs[n].signals; }); return { cfg: res.config, signals, datas, names, warnings: res.warnings }; }
    throw new Error('Paper trading runs single-pair-signal strategies (Python and visual). Ranking and carry strategies rebalance on a schedule and are not paper-traded yet.');
  }

  function create(req) {
    const entry = library.get(req.strategyId); if (!entry || entry.status === 'error') throw new Error('Pick a working strategy.');
    if (entry.kind === 'portfolio') throw new Error('Paper trading supports Python and visual strategies. Ranking and carry strategies are not paper-traded yet.');
    if (!(req.targets || []).length) throw new Error('Pick at least one pair.');
    if (req.targets.length > 25) throw new Error('At most 25 pairs per paper account.');
    const tf = req.tf || entry.timeframe, step = TF_MS[tf]; if (!step) throw new Error('Unknown timeframe ' + tf);
    const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    const startedAt = Math.floor(now() / step) * step;                                   // start of the candle we are in
    const a = { id, name: req.name || `${entry.name} paper`, strategyId: entry.id, strategyName: entry.name, targets: req.targets, tf, startedAt, createdAt: now(), status: 'running',
      run: { capital: +req.run?.capital || 10000, stake: req.run?.stake || { type: 'pct', value: 10 }, maxOpenTrades: +req.run?.maxOpenTrades || 3, feePct: req.run?.feePct ?? 0.05, slippagePct: req.run?.slippagePct ?? 0.02, leverage: +req.run?.leverage || 1, funding: req.run?.funding !== false },
      lastBar: null, snapshot: null, lastError: null, nextTryAt: 0 };
    save(a); return a;
  }

  async function tick(id, { force = false } = {}) {
    const a = load(id); if (!a) throw new Error('Unknown paper account.');
    if (busy.has(id)) return a; busy.add(id);
    try {
      const entry = library.get(a.strategyId); if (!entry) throw new Error('The strategy was deleted.');
      const step = TF_MS[a.tf], lastClosed = Math.floor(now() / step) * step - step;
      const warm = 900 * step;                                                          // history before the start so indicators are warm
      for (const t of a.targets) await store.download({ ...t, tf: a.tf, startMs: a.startedAt - warm });
      const gen = await generate(entry, a.targets, a.tf);
      const S = normalizeStrategy(gen.cfg);
      const pairs = gen.datas.map((d, i) => ({ pair: gen.names[i], data: d, signals: gen.signals[gen.names[i]], funding: a.targets[i].market === 'perp' ? store.loadFunding(a.targets[i]) : [] }));
      const sim = simulate({ pairs, strategy: gen.cfg, run: { ...a.run, fromMs: a.startedAt, keepOpen: true }, tfMs: step });
      const m = buildMetrics({ ...sim, trades: sim.trades });
      const lastBar = Math.max(...gen.datas.map(d => d.t[d.n - 1]));
      const lvl = (side, px, f) => (f ? r4(side === 'long' ? px * (1 - f) : px * (1 + f)) : null);
      const tp = (side, px) => (S.takeProfit ? r4(side === 'long' ? px * (1 + S.takeProfit) : px * (1 - S.takeProfit)) : null);
      const pending = [];
      for (const p of sim.pending || []) {
        const tgt = a.targets[gen.names.indexOf(p.pair)]; let fo = null;
        try { fo = tgt ? await store.formingOpen({ ...tgt, tf: a.tf }) : null; } catch (_) {}
        const px = fo ? fo.open : p.refPrice;
        pending.push({ ...p, formingOpen: fo ? fo.open : null, lastPrice: fo ? fo.last : null, stop: p.action === 'enter' ? lvl(p.side, px, S.stoploss) : null, takeProfit: p.action === 'enter' ? tp(p.side, px) : null, fillsAt: lastClosed + 2 * step, expiresAt: lastClosed + 2 * step });
      }
      const open = (sim.open || []).map(o => ({ ...o, stop: lvl(o.side, o.entry, S.stoploss), takeProfit: tp(o.side, o.entry), unrealizedPct: r2(o.unrealizedPnl / o.margin * 100) }));
      // gap between the signal candle's close and the fill price, in the adverse direction (what next-open fills really cost)
      const byPair = new Map(pairs.map(p => [p.pair, p.data]));
      const gaps = sim.trades.map(t => { const d = byPair.get(t.pair); if (!d) return null; let lo = 0, hi = d.t.length - 1, i = -1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (d.t[mid] === t.entryT) { i = mid; break; } if (d.t[mid] < t.entryT) lo = mid + 1; else hi = mid - 1; } if (i < 1) return null; const ref = d.c[i - 1]; return (t.side === 'long' ? t.entry / ref - 1 : 1 - t.entry / ref) * 100; }).filter(x => x != null);
      const eq = sim.equity, stride = Math.max(1, Math.ceil(eq.t.length / 300)), curve = []; for (let i = 0; i < eq.t.length; i += stride) curve.push([eq.t[i], r2(eq.v[i])]);
      const equityNow = eq.v.length ? eq.v[eq.v.length - 1] : a.run.capital;
      a.snapshot = {
        asOf: now(), lastBar, equity: r2(equityNow), returnPct: r2((equityNow / a.run.capital - 1) * 100), open, pending, curve,
        trades: sim.trades.slice(-150).map(t => [t.entryT, t.exitT, t.pair, t.side, t.entry, t.exit, r2(t.pnl), r2(t.pnlPct), t.reason, t.bars]),
        summary: { trades: m.summary.trades, winRate: m.summary.winRate, profitFactor: m.summary.profitFactor, maxDrawdownPct: m.summary.maxDrawdownPct, wins: m.summary.wins, losses: m.summary.losses },
        gap: gaps.length ? { n: gaps.length, avgAdversePct: r4(gaps.reduce((s, x) => s + x, 0) / gaps.length), worstPct: r4(Math.max(...gaps)) } : null,
        warnings: gen.warnings, config: { stoploss: S.stoploss, takeProfit: S.takeProfit, canShort: S.canShort },
      };
      a.lastBar = lastBar; a.lastError = null; a.lastTickAt = now(); a.nextTryAt = 0; save(a);
      return a;
    } catch (e) {
      const b = load(id) || a; b.lastError = e.message; b.nextTryAt = now() + 5 * 60e3; save(b); return b;
    } finally { busy.delete(id); }
  }

  /** Called by the server every ~30s: tick every running account whose newest closed candle has not been processed yet. */
  async function schedulerPass() {
    for (const a of all()) {
      if (a.status !== 'running' || busy.has(a.id) || now() < (a.nextTryAt || 0)) continue;
      const step = TF_MS[a.tf], lastClosed = Math.floor(now() / step) * step - step;
      if (now() - (lastClosed + step) < 8000) continue;                                  // let the exchange finalise the candle
      if (a.lastBar == null || a.lastBar < lastClosed) await tick(a.id);
    }
  }
  let timer = null;
  const startScheduler = () => { if (timer) return; timer = setInterval(() => { schedulerPass().catch(() => {}); }, 30e3); if (timer.unref) timer.unref(); };

  function setStatus(id, status) { const a = load(id); if (!a) return null; a.status = status; save(a); return a; }
  function remove(id) { const f = file(id); if (fs.existsSync(f)) { fs.unlinkSync(f); return true; } return false; }
  const brief = a => ({ id: a.id, name: a.name, strategyId: a.strategyId, strategyName: a.strategyName, tf: a.tf, pairs: a.targets.map(t => t.symbol), status: a.status, startedAt: a.startedAt, lastError: a.lastError, lastTickAt: a.lastTickAt || null,
    equity: a.snapshot && a.snapshot.equity, returnPct: a.snapshot && a.snapshot.returnPct, openCount: a.snapshot ? a.snapshot.open.length : 0, pendingCount: a.snapshot ? a.snapshot.pending.length : 0, trades: a.snapshot && a.snapshot.summary.trades });
  const list = () => all().sort((x, y) => y.createdAt - x.createdAt).map(brief);

  /** Verdict of the newest backtest that included this strategy (shown next to a live signal so you know what it earned). */
  function latestVerdict(strategyId) {
    try {
      for (const r of runner.listRuns().sort((x, y) => y.createdAt - x.createdAt)) {
        const full = runner.getRun(r.id); const x = (full.results || []).find(q => q.strategyId === strategyId && !q.error);
        if (x) return { grade: x.validation.grade, passMark: x.validation.passMark ? x.validation.passMark.pass : null, returnPct: x.metrics.summary.totalReturnPct, runId: r.id };
      }
    } catch (_) {}
    return null;
  }

  /** Fresh setups from every running paper account — the Trade Signals tab shows these. */
  function liveSignals() {
    const out = [];
    for (const a of all()) {
      if (a.status !== 'running' || !a.snapshot) continue;
      const verdict = latestVerdict(a.strategyId);
      for (const p of a.snapshot.pending) if (p.action === 'enter') {
        const tgt = (a.targets || []).find(t => bridge.pairName(t.exchange, t.market, t.symbol) === p.pair) || {};
        out.push({ id: `${a.id}:${p.pair}:${p.signalT}`, account: a.id, strategyId: a.strategyId, strategy: a.strategyName, exchange: tgt.exchange || null, market: tgt.market || null, symbol: tgt.symbol || null, pair: p.pair, side: p.side, tf: a.tf, signalT: p.signalT, signalClose: p.refPrice, entry: p.formingOpen || p.refPrice, entryIsLive: p.formingOpen != null, stop: p.stop, takeProfit: p.takeProfit, expiresAt: p.expiresAt, verdict });
      }
    }
    return out.sort((x, y) => y.signalT - x.signalT);
  }

  return { create, tick, schedulerPass, startScheduler, setStatus, remove, get: load, list, liveSignals, latestVerdict, generate };
}
module.exports = { createPaper };
