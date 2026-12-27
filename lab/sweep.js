'use strict';
/**
 * lab/sweep.js — parameter sweeps with an over-fitting read-out.
 *
 * A sweep re-runs one strategy over a grid of settings (stop-loss, target, indicator periods, Python parameters,
 * ranking or carry settings). Picking the best cell of a grid is exactly how curve-fitting happens, so every sweep
 * is judged on three things the headline number hides:
 *   1. In-sample vs unseen data: does the ranking of settings on the first 70% predict the ranking on the last 30%?
 *   2. Plateau vs spike: is the winner surrounded by similar neighbours, or is it a lone lucky cell?
 *   3. Number of trials: the more settings you try, the higher a t-stat has to be before it means anything.
 */
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const { simulate } = require('./engine');
const { buildMetrics } = require('./metrics');
const { compileSpec } = require('./spec');
const { simulateRanking, simulateCarryMany } = require('./portfolio');
const { TF_MS } = require('./data');
const A = require('./analysis');
const bridge = require('./pybridge');

const MAX_COMBOS = 150, MAX_PY_COMBOS = 40;
const r2 = x => Math.round(x * 100) / 100;
const clone = o => JSON.parse(JSON.stringify(o));

function getPath(o, parts) { return parts.reduce((x, k) => (x == null ? x : x[k]), o); }
function setPath(o, parts, v) { const last = parts[parts.length - 1], parent = getPath(o, parts.slice(0, -1)); if (parent == null) throw new Error('Unknown spec path ' + parts.join('.')); parent[last] = v; }

/** Every number inside a visual spec that a person would reasonably vary. */
function specLeaves(spec) {
  const out = [];
  const walk = (node, parts) => {
    if (Array.isArray(node)) { node.forEach((x, i) => walk(x, parts.concat(String(i)))); return; }
    if (node && typeof node === 'object') { for (const [k, v] of Object.entries(node)) walk(v, parts.concat(k)); return; }
    if (typeof node === 'number' && parts[0] !== 'version' && parts[parts.length - 1] !== 'ago' && parts[parts.length - 1] !== 'canShort') out.push({ parts, value: node });
  };
  walk(spec, []);
  return out.map(l => {
    const ctx = l.parts.slice(0, -1).reduce((x, k) => (x == null ? x : x[k]), spec) || {};
    const where = l.parts[0] === 'risk' ? 'Risk' : `${l.parts[0]} rule ${(+l.parts[2] || 0) + 1}`;
    const what = ctx.ind ? `${ctx.ind} ${l.parts[l.parts.length - 1]}` : l.parts[l.parts.length - 1] === 'value' ? 'number' : l.parts.slice(-2).join(' ');
    return { key: 'spec:' + l.parts.join('.'), label: `${where}: ${what}`, value: l.value, suggest: suggestAround(l.value) };
  });
}

function suggestAround(v) {
  if (!isFinite(v) || v === 0) return [v];
  const isInt = Number.isInteger(v) && Math.abs(v) >= 3;
  const mult = [0.5, 0.75, 1, 1.25, 1.5];
  const vals = mult.map(m => isInt ? Math.max(1, Math.round(v * m)) : +(v * m).toPrecision(3));
  return [...new Set(vals)].sort((a, b) => a - b);
}
function suggestRange(low, high, def, isInt) {
  if (low == null || high == null || low === high) return suggestAround(def);
  const k = 5, vals = []; for (let i = 0; i < k; i++) { const x = low + (high - low) * i / (k - 1); vals.push(isInt ? Math.round(x) : +x.toPrecision(3)); }
  if (def != null && !vals.includes(def)) vals.push(def);
  return [...new Set(vals)].sort((a, b) => a - b);
}

const ENGINE_DIMS = [
  { key: 'eng:stoploss', label: 'Stop-loss (% price move)', suggest: [1, 2, 3, 4, 5] },
  { key: 'eng:takeProfit', label: 'Take-profit (% price move)', suggest: [2, 4, 6, 8, 10] },
  { key: 'eng:timeExitBars', label: 'Time exit (bars)', suggest: [12, 24, 48, 96] },
];
const RANKING_DIMS = [
  { key: 'pf:lookbackDays', label: 'Lookback (days)', suggest: [14, 21, 30, 45, 60] }, { key: 'pf:rebalanceDays', label: 'Rebalance every (days)', suggest: [3, 7, 14] },
  { key: 'pf:topN', label: 'Long basket size', suggest: [3, 5, 8] }, { key: 'pf:bottomN', label: 'Short basket size', suggest: [0, 3, 5, 8] }, { key: 'pf:stoploss', label: 'Leg stop-loss (%)', suggest: [0, 10, 15, 20] },
];
const CARRY_DIMS = [
  { key: 'pf:avgDays', label: 'Funding average (days)', suggest: [3, 7, 14] }, { key: 'pf:openAbove', label: 'Open when avg funding above', suggest: [0.00005, 0.0001, 0.00015, 0.0002] },
  { key: 'pf:closeBelow', label: 'Close when avg funding below', suggest: [-0.00005, 0, 0.00005] }, { key: 'pf:maxHoldDays', label: 'Max hold (days)', suggest: [14, 30, 60] },
];

function describe(entry, library) {
  if (entry.kind === 'portfolio') return { dims: entry.portfolio === 'ranking' ? RANKING_DIMS : CARRY_DIMS };
  if (entry.kind === 'visual') return { dims: [...specLeaves(library.readSpec(entry)), ...ENGINE_DIMS] };
  const py = (entry.params || []).filter(p => typeof p.default === 'number').map(p => ({ key: 'py:' + p.name, label: `Parameter ${p.name}`, value: p.default, suggest: suggestRange(p.low, p.high, p.default, p.type === 'IntParameter') }));
  return { dims: [...py, ...ENGINE_DIMS] };
}

function grid(dims) {
  let combos = [{}];
  for (const d of dims) combos = combos.flatMap(c => d.values.map(v => ({ ...c, [d.key]: v })));
  return combos;
}

function applyEngine(cfg, combo) {
  const c = { ...cfg };
  for (const [k, v] of Object.entries(combo)) {
    if (!k.startsWith('eng:')) continue;
    const f = k.slice(4);
    if (f === 'stoploss') c.stoploss = v > 0 ? -v / 100 : null;
    else if (f === 'takeProfit') c.takeProfit = v > 0 ? v / 100 : null;
    else if (f === 'timeExitBars') c.timeExitBars = v > 0 ? v : null;
  }
  return c;
}

function summarize(sim) {
  const s = buildMetrics(sim).summary, { r } = A.rMultiples(sim.trades, sim.config.strategy.stoploss || 0);
  return { returnPct: s.totalReturnPct, sharpe: s.sharpe, profitFactor: s.profitFactor, maxDdPct: s.maxDrawdownPct, trades: s.trades, winRate: s.winRate, t: r2(A.tStat(r)) };
}

/** Pure statistics on a finished grid (separately testable). */
function analyse(results, dims, metric) {
  const n = results.length, key = metric === 'return' ? 'returnPct' : 'sharpe';
  const isScore = results.map(r => r.is[key]), oosScore = results.map(r => r.oos[key]);
  let best = 0; isScore.forEach((v, i) => { if (v > isScore[best]) best = i; });
  const idxOf = dims.map(d => [...d.values].sort((a, b) => a - b));
  const pos = r => dims.map((d, k) => idxOf[k].indexOf(r.params[d.key]));
  const P = results.map(pos), bestP = P[best];
  const neighbours = []; results.forEach((r, i) => { if (i === best) return; let diff = 0, adj = true; for (let k = 0; k < dims.length; k++) { const dd = Math.abs(P[i][k] - bestP[k]); diff += dd; if (dd > 1) adj = false; } if (adj && diff === 1) neighbours.push(i); });
  const nbMedian = neighbours.length ? A.median(neighbours.map(i => isScore[i])) : null;
  const plateau = nbMedian == null || isScore[best] <= 0 ? null : r2(nbMedian / isScore[best]);
  const rho = A.spearman(isScore, oosScore), hurdle = A.noiseTHurdle(n), bestT = results[best].is.t;
  const oosBest = results[best].oos, oosMedian = r2(A.median(oosScore));
  const profitableOos = results.filter(r => r.oos.returnPct > 0).length;
  const notes = [];
  if (n >= 4 && rho != null) notes.push(rho >= 0.5 ? `Settings that did well in the training period also did well on unseen data (rank correlation ${rho}). That is what a real edge looks like.` : rho >= 0.1 ? `Weak link between training and unseen results (rank correlation ${rho}).` : `Settings that won in training did NOT win on unseen data (rank correlation ${rho}). The grid is mostly fitting noise.`);
  if (plateau != null) notes.push(plateau >= 0.7 ? 'The best setting sits on a plateau: its neighbours score almost as well, so a small change in market conditions will not break it.' : plateau >= 0.4 ? 'The best setting is somewhat peaky: neighbours score noticeably lower.' : 'The best setting is a lone spike: its neighbours score far lower. That is the classic over-fit shape.');
  if (n > 1) notes.push(`${n} settings were tried. With that many trials, pure noise would produce a best t-stat near ${hurdle}; the winner's is ${bestT}${bestT >= hurdle ? ', which clears that bar' : ', which does not clear that bar'}.`);
  notes.push(`${profitableOos} of ${n} settings were profitable on the unseen slice; the best-in-training setting returned ${oosBest.returnPct}% there (median setting ${oosMedian}${key === 'sharpe' ? ' Sharpe' : '%'}).`);
  let verdict;
  if (n < 4) verdict = 'too_few';
  else if ((rho != null && rho < 0.1) || (isScore[best] > 0 && oosBest.returnPct <= 0)) verdict = 'overfit';
  else if ((plateau != null && plateau < 0.4) || bestT < hurdle) verdict = 'fragile';
  else verdict = 'stable';
  return { best, bestParams: results[best].params, trials: n, metric: key, spearman: rho, plateau, neighbourMedian: nbMedian == null ? null : r2(nbMedian), noiseHurdleT: hurdle, bestT, oosOfBest: oosBest, medianOos: oosMedian, profitableOos, verdict, notes };
}

function createSweeper({ store, library, dataDir }) {
  const dir = path.join(dataDir, 'sweeps'); fs.mkdirSync(dir, { recursive: true });
  const active = new Map();
  const persist = s => fs.writeFileSync(path.join(dir, s.id + '.json'), JSON.stringify(s));
  const getSweep = id => { if (active.has(id) && active.get(id).status === 'running') return active.get(id); const f = path.join(dir, path.basename(id) + '.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : active.get(id) || null; };
  const listSweeps = () => fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => { try { const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); return { id: s.id, createdAt: s.createdAt, status: s.status, strategy: s.strategyName, trials: s.combos, verdict: s.analysis && s.analysis.verdict }; } catch (_) { return null; } }).filter(Boolean).sort((a, b) => b.createdAt - a.createdAt);
  const deleteSweep = id => { const f = path.join(dir, path.basename(id) + '.json'); if (fs.existsSync(f)) { fs.unlinkSync(f); return true; } return false; };

  function start(request) {
    const entry = library.get(request.strategyId); if (!entry || entry.status === 'error') throw new Error('Pick a working strategy to sweep.');
    const dims = (request.dims || []).filter(d => d && d.key && Array.isArray(d.values) && d.values.length).map(d => ({ key: String(d.key), label: d.label || d.key, values: [...new Set(d.values.map(Number).filter(isFinite))] })).filter(d => d.values.length);
    if (!dims.length) throw new Error('Choose at least one setting to vary.');
    if (dims.length > 3) throw new Error('Vary at most 3 settings at once (more cells means more luck, not more insight).');
    const combos = grid(dims); if (combos.length > MAX_COMBOS) throw new Error(`That grid has ${combos.length} cells (max ${MAX_COMBOS}). Use fewer values.`);
    const pyKeys = dims.filter(d => d.key.startsWith('py:')).map(d => d.key);
    if (pyKeys.length && new Set(combos.map(c => pyKeys.map(k => c[k]).join('|'))).size > MAX_PY_COMBOS) throw new Error(`Python settings need a fresh signal run per combination; keep them to ${MAX_PY_COMBOS} combinations or fewer.`);
    if (!(request.targets || []).length) throw new Error('Pick at least one pair.');
    const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    const sweep = { id, createdAt: Date.now(), status: 'running', strategyId: entry.id, strategyName: entry.name, dims, combos: combos.length, metric: request.metric === 'return' ? 'return' : 'sharpe', progress: { done: 0, total: combos.length }, results: [], request: { targets: request.targets, tf: request.tf || null, run: request.run || {}, fromMs: request.fromMs ?? null, toMs: request.toMs ?? null, oos: Math.min(0.5, Math.max(0.15, +request.oos || 0.3)) } };
    active.set(id, sweep);
    (async () => { try { await execute(sweep, entry, combos); sweep.status = 'done'; } catch (e) { sweep.status = 'failed'; sweep.error = e.message; } persist(sweep); })();
    return id;
  }

  async function execute(sweep, entry, combos) {
    const req = sweep.request, tf = req.tf || entry.timeframe, targets = req.targets;
    const datas = targets.map(t => store.load({ ...t, tf, toMs: req.toMs }));
    const names = targets.map(t => bridge.pairName(t.exchange, t.market, t.symbol));
    const wFrom = Math.max(req.fromMs ?? -Infinity, Math.min(...datas.map(d => d.t[0]))), wTo = Math.min(req.toMs ?? Infinity, Math.max(...datas.map(d => d.t[d.n - 1] + TF_MS[tf])));
    const split = Math.floor(wFrom + (wTo - wFrom) * (1 - req.oos));
    const isPf = entry.kind === 'portfolio', simFn = isPf ? (entry.portfolio === 'ranking' ? simulateRanking : simulateCarryMany) : simulate;
    const spots = isPf && entry.portfolio === 'carry' ? targets.map(t => store.load({ exchange: t.exchange, market: 'spot', symbol: t.symbol, tf, toMs: req.toMs })) : [];
    const pairsBase = datas.map((d, i) => ({ pair: names[i], data: d, spot: spots[i], funding: targets[i].market === 'perp' ? store.loadFunding(targets[i]) : [] }));
    const baseRun = { ...req.run, fromMs: wFrom, toMs: wTo };
    const spec = entry.kind === 'visual' ? library.readSpec(entry) : null;
    const pyCache = new Map(), visCache = new Map();
    let baseCfg = entry.config;

    for (const combo of combos) {
      let cfg = baseCfg, signals = {};
      if (isPf) { cfg = { ...entry.config }; for (const [k, v] of Object.entries(combo)) if (k.startsWith('pf:')) cfg[k.slice(3)] = v; }
      else if (entry.kind === 'visual') {
        const sk = JSON.stringify(Object.entries(combo).filter(([k]) => k.startsWith('spec:')));
        if (!visCache.has(sk)) { const s2 = clone(spec); for (const [k, v] of Object.entries(combo)) if (k.startsWith('spec:')) setPath(s2, k.slice(5).split('.'), v); const comp = compileSpec(s2); visCache.set(sk, { cfg: comp.strategy, sig: Object.fromEntries(datas.map((d, i) => [names[i], comp.generate(d)])) }); }
        const hit = visCache.get(sk); cfg = hit.cfg; signals = hit.sig;
      } else {
        const po = Object.fromEntries(Object.entries(combo).filter(([k]) => k.startsWith('py:')).map(([k, v]) => [k.slice(3), v])), sk = JSON.stringify(po);
        if (!pyCache.has(sk)) { const res = await bridge.generateSignals({ store, file: library.pathOf(entry), className: entry.className, targets, tf, toMs: req.toMs, paramOverrides: po }); pyCache.set(sk, { cfg: res.config, sig: Object.fromEntries(names.map(n => [n, res.pairs[n].signals])) }); }
        const hit = pyCache.get(sk); cfg = hit.cfg; signals = hit.sig;
      }
      if (!isPf) cfg = applyEngine(cfg, combo);
      const pairs = pairsBase.map(p => ({ ...p, signals: signals[p.pair] }));
      const mk = (a, b) => simFn({ pairs, strategy: cfg, run: { ...baseRun, fromMs: a, toMs: b }, tfMs: TF_MS[tf] });
      const full = summarize(mk(wFrom, wTo)), is = summarize(mk(wFrom, split)), oos = summarize(mk(split, wTo));
      sweep.results.push({ params: combo, full, is, oos });
      sweep.progress.done++;
    }
    sweep.window = { fromMs: wFrom, toMs: wTo, splitMs: split };
    sweep.analysis = analyse(sweep.results, sweep.dims, sweep.metric);
  }
  return { start, getSweep, listSweeps, deleteSweep, describe: id => { const e = library.get(id); if (!e) throw new Error('Unknown strategy'); return describe(e, library); } };
}
module.exports = { createSweeper, analyse, describe, specLeaves, grid, applyEngine, suggestAround };
