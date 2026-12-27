'use strict';
/** lab/runner.js — runs a batch of strategies over a set of pairs and stores the results. */
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const { simulate, lookaheadCheck } = require('./engine');
const { buildMetrics } = require('./metrics');
const { compileSpec } = require('./spec');
const { runValidation, regrade } = require('./validate');
const A = require('./analysis');
const { simulateRanking, simulateCarryMany } = require('./portfolio');
const { TF_MS } = require('./data');
const bridge = require('./pybridge');

const MAX_TRADES_STORED = 5000, DAY = 86400e3;

function createRunner({ store, library, dataDir }) {
  const dir = path.join(dataDir, 'results'); fs.mkdirSync(dir, { recursive: true });
  const runs = new Map();                                   // in-memory progress for active/recent runs

  const ledgerFile = path.join(dataDir, 'stageb-ledger.json');
  const ledger = () => { try { return JSON.parse(fs.readFileSync(ledgerFile, 'utf8')); } catch (_) { return {}; } };

  function persist(run) { fs.writeFileSync(path.join(dir, run.id + '.json'), JSON.stringify(run)); }
  function listRuns() {
    return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => { try { const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); return { id: r.id, createdAt: r.createdAt, status: r.status, request: r.request, leaderboard: (r.results || []).map(x => ({ strategyId: x.strategyId, name: x.name, error: x.error, summary: x.metrics && x.metrics.summary, grade: x.validation && x.validation.grade })) }; } catch (_) { return null; } }).filter(Boolean).sort((a, b) => b.createdAt - a.createdAt).slice(0, 50);
  }
  function getRun(id) {
    if (runs.has(id) && runs.get(id).status === 'running') return runs.get(id);
    const f = path.join(dir, path.basename(id) + '.json'); if (!fs.existsSync(f)) return runs.get(id) || null;
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  }
  function deleteRun(id) { const f = path.join(dir, path.basename(id) + '.json'); if (fs.existsSync(f)) { fs.unlinkSync(f); return true; } return false; }

  async function runOne(entry, req, tf, targets) {
    const t0 = Date.now(); const warnings = [];
    const datas = targets.map(t => store.load({ ...t, tf, toMs: req.toMs }));
    const names = targets.map(t => bridge.pairName(t.exchange, t.market, t.symbol));
    const isPortfolio = entry.kind === 'portfolio';
    let strategyCfg, signalsByPair = {}, lookahead = null, simFn = simulate, spots = [], sourceText = '';
    if (isPortfolio) {
      const spec = library.readSpec(entry); sourceText = JSON.stringify(spec); strategyCfg = entry.config;
      if (entry.portfolio === 'ranking') {
        simFn = simulateRanking;
        if (targets.length < strategyCfg.topN + Math.max(strategyCfg.bottomN, 0) || targets.length < 2) throw new Error(`Cross-sectional ranking needs at least ${Math.max(2, strategyCfg.topN + strategyCfg.bottomN)} pairs (you picked ${targets.length}). Add more pairs on the Test setup step.`);
      } else {
        simFn = simulateCarryMany;
        spots = targets.map(t => { if (t.market !== 'perp') throw new Error('Funding carry runs on perp pairs (the spot leg is loaded automatically).'); try { return store.load({ exchange: t.exchange, market: 'spot', symbol: t.symbol, tf, toMs: req.toMs }); } catch (e) { throw new Error(`Funding carry needs the SPOT ${t.symbol} ${tf} candles too. Download the spot market for this pair in the Data tab.`); } });
        targets.forEach((t, i) => { if (!store.loadFunding(t).length) throw new Error(`No funding history for ${t.symbol}. Re-download the perp pair (funding is included on Binance and Bybit).`); });
      }
    } else if (entry.kind === 'visual') {
      const spec = library.readSpec(entry); sourceText = JSON.stringify(spec);
      const compiled = compileSpec(spec); strategyCfg = compiled.strategy;
      datas.forEach((d, i) => { signalsByPair[names[i]] = compiled.generate(d); });
      if (req.validate.lookahead) { const r = lookaheadCheck(compiled.generate, datas[0]); lookahead = { ok: r.ok, problems: r.problems }; }
    } else {
      sourceText = library.readSource(entry);
      const res = await bridge.generateSignals({ store, file: library.pathOf(entry), className: entry.className, targets, tf, toMs: req.toMs, lookahead: !!req.validate.lookahead });
      strategyCfg = res.config; warnings.push(...res.warnings);
      for (const n of names) signalsByPair[n] = res.pairs[n].signals;
      if (req.validate.lookahead) { const probs = Object.entries(res.pairs).flatMap(([p, v]) => (v.lookahead && !v.lookahead.ok ? v.lookahead.problems.map(x => ({ ...x, pair: p })) : [])); lookahead = { ok: probs.length === 0, problems: probs }; }
    }
    if (lookahead && !lookahead.ok) warnings.push('LOOKAHEAD: this strategy uses information from the future (its signals change when later candles are removed). Its backtest results are not real.');
    const windowFrom = Math.max(req.fromMs ?? -Infinity, Math.min(...datas.map(d => d.t[0])));
    const windowTo = Math.min(req.toMs ?? Infinity, Math.max(...datas.map(d => d.t[d.n - 1] + TF_MS[tf])));
    if (req.fromMs != null && req.fromMs < windowFrom - TF_MS[tf]) warnings.push(`Data starts ${new Date(windowFrom).toISOString().slice(0, 10)} — you asked for ${new Date(req.fromMs).toISOString().slice(0, 10)}. Download more history to cover the whole range.`);
    // Stage B: the most recent 365 days are held back, untouched, until Stage A has passed.
    let analysisTo = windowTo, stageBFrom = null;
    if (req.stageB) {
      if (windowTo - windowFrom < 3 * 365 * DAY) warnings.push('Stage B holdout skipped: it needs at least 3 years of data (2+ for Stage A and the final 365 days held back).');
      else { stageBFrom = windowTo - 365 * DAY; analysisTo = stageBFrom; }
    }
    const run = { ...req.run, fromMs: windowFrom, toMs: analysisTo };
    if (run.leverage === 'auto') run.leverage = strategyCfg.suggestedLeverage || 1;
    const pairs = datas.map((d, i) => ({ pair: names[i], data: d, signals: signalsByPair[names[i]], spot: spots[i], funding: targets[i].market === 'perp' ? store.loadFunding(targets[i]) : [] }));
    const base = { pairs, strategy: strategyCfg, run, tfMs: TF_MS[tf], window: { fromMs: windowFrom, toMs: analysisTo }, simFn };
    const sim = simFn(base);
    const metrics = buildMetrics(sim);
    const validation = runValidation(base, sim, metrics, req.validate);
    if (lookahead) validation.lookahead = lookahead;
    if (lookahead && !lookahead.ok) { validation.grade = 'invalid'; validation.checks.unshift({ name: 'No lookahead', pass: false, detail: 'Signals depend on future candles.' }); }
    else if (lookahead) { validation.checks.unshift({ name: 'No lookahead', pass: true, detail: 'Signals are identical when later candles are removed.' }); regrade(validation); }

    // your frozen pass mark
    const isCarry = entry.portfolio === 'carry';
    const pm = isCarry ? A.carryMark(sim) : A.stageA(sim, req.passMark);
    validation.passMark = pm; validation.passMark.kind = isCarry ? 'carry' : 'stageA';
    const wasInvalid = validation.grade === 'invalid';
    validation.checks.push({ name: isCarry ? 'Carry pass mark' : 'Your Stage A pass mark', pass: pm.pass, detail: pm.checks.map(c => `${c.pass ? '✔' : '✘'} ${c.name}: ${c.value} (need ${c.need})`).join(' · ') });
    regrade(validation); if (wasInvalid) validation.grade = 'invalid';
    if (req.walkForward) validation.walkForward = A.walkForward({ fromMs: windowFrom, toMs: analysisTo, trainMonths: req.walkForward.trainMonths || 12, testMonths: req.walkForward.testMonths || 3, simulateFn: (a, b) => simFn({ ...base, run: { ...run, fromMs: a, toMs: b } }) });
    if (stageBFrom != null) {
      if (!pm.pass) validation.stageB = { status: 'not_run', message: 'Stage A did not pass, so the final year stays untouched.' };
      else {
        const key = crypto.createHash('sha1').update([sourceText, names.slice().sort().join(','), tf, JSON.stringify(pm.rule)].join('|')).digest('hex');
        const led = ledger();
        if (led[key]) validation.stageB = { ...led[key].result, status: 'already_spent', spentAt: led[key].at, message: 'Stage B was already run for this exact strategy version, pairs and pass mark. It can be spent only once; change the strategy (a new version) and use new data to run it again.' };
        else {
          const sb = simFn({ ...base, run: { ...run, fromMs: stageBFrom, toMs: windowTo } });
          const b = buildMetrics(sb).summary, { r } = A.rMultiples(sb.trades, sb.config.strategy.stoploss || 0), netR = A.mean(r);
          const result = { fromMs: stageBFrom, toMs: windowTo, trades: b.trades, returnPct: b.totalReturnPct, maxDdPct: b.maxDrawdownPct, winRate: b.winRate, netR: Math.round(netR * 100) / 100, pass: b.totalReturnPct > 0 && netR > 0 && b.maxDrawdownPct <= pm.rule.maxDdPerYearPct };
          const all = ledger(); all[key] = { at: Date.now(), result }; fs.writeFileSync(ledgerFile, JSON.stringify(all, null, 1));
          validation.stageB = { ...result, status: 'spent', spentAt: Date.now(), message: 'Stage B is now spent for this strategy version.' };
        }
      }
    }
    return {
      strategyId: entry.id, name: entry.name, kind: entry.kind, timeframe: tf, pairs: names,
      window: { fromMs: windowFrom, toMs: analysisTo, stageBFrom }, leverage: run.leverage, config: strategyCfg,
      metrics, validation, warnings: [...warnings, ...metrics.warnings.map(w => w.text)],
      trades: sim.trades.slice(-MAX_TRADES_STORED).map(t => [t.entryT, t.exitT, t.pair, t.side, t.entry, t.exit, +t.pnl.toFixed(4), +t.pnlPct.toFixed(3), t.reason, t.bars]),
      tradesTruncated: sim.trades.length > MAX_TRADES_STORED, seconds: (Date.now() - t0) / 1000,
    };
  }

  /** Starts a run in the background and returns its id immediately. */
  function start(request) {
    const req = {
      strategyIds: request.strategyIds || [], targets: request.targets || [], tf: request.tf || null,
      fromMs: request.fromMs ?? null, toMs: request.toMs ?? null, run: request.run || {},
      validate: { lookahead: true, oos: 0.3, feeStress: true, monteCarlo: true, ...(request.validate || {}) },
      passMark: A.normalizePassMark(request.passMark), stageB: !!request.stageB,
      walkForward: request.walkForward ? { trainMonths: Math.max(1, +request.walkForward.trainMonths || 12), testMonths: Math.max(1, +request.walkForward.testMonths || 3) } : null,
    };
    if (!req.strategyIds.length) throw new Error('Pick at least one strategy.');
    if (!req.targets.length) throw new Error('Pick at least one pair (download data first).');
    const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    const run = { id, createdAt: Date.now(), status: 'running', request: req, progress: { done: 0, total: req.strategyIds.length, current: null }, results: [] };
    runs.set(id, run);
    (async () => {
      for (const sid of req.strategyIds) {
        const entry = library.get(sid); run.progress.current = entry ? entry.name : sid;
        if (!entry) { run.results.push({ strategyId: sid, name: sid, error: 'Strategy no longer exists.' }); run.progress.done++; continue; }
        if (entry.status === 'error') { run.results.push({ strategyId: sid, name: entry.name, error: entry.error }); run.progress.done++; continue; }
        try {
          const tf = req.tf || entry.timeframe;
          run.results.push(await runOne(entry, req, tf, req.targets));
        } catch (e) {
          run.results.push({ strategyId: sid, name: entry.name, error: e.message + (e.where ? ` (${e.where})` : '') });
        }
        run.progress.done++;
      }
      run.status = 'done'; run.progress.current = null; persist(run);
    })().catch(e => { run.status = 'failed'; run.error = e.message; persist(run); });
    return id;
  }
  return { start, getRun, listRuns, deleteRun };
}
module.exports = { createRunner };
