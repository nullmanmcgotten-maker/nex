'use strict';
// Turns scanner and pattern signals into plan cards (buttons), and in "auto"
// mode approves them when the ENGINE also says the source may trade by itself.
// Every candidate must pass the shared clash rules (mute, open coin, opposing
// signal) plus price-volume, liquidity, funding, open-interest and (once
// sampled) liquidation filters before a plan is created.
const { volumeChange } = require('./marketUniverse');
const { evaluateMarketFilters } = require('./marketFilters');
const { createMarketContext } = require('./marketContext');
const { findClash, comparePriority } = require('./signalClash');
const { scoreCoin } = require('./market/hype');
const { DIRECTIONAL_SOURCES, isDirectionalSource, stageForResult, decideAutoAction } = require('./autoPipeline');
const { normalizeLevel } = require('./autoSettings');

const SOURCES = DIRECTIONAL_SOURCES;

function usd(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '$—';
  if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (Math.abs(n) >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(2)}`;
}

function createAutoTrader({
  plans,
  binance,
  marketContext,
  liquidations = null,
  tradeGuard,
  mode = 'off',
  getSettings = null,
  timeframes = ['5m', '15m'],
  minVolumeRatio = 1.5,
  maxPerHour = 6,
  filterOptions = {},
  now = Date.now,
  log = () => {},
  onDecision = null,
  onStage = null,
  getClashInput = null,
  gradeFor = null,
}) {
  const recent = [];
  const seen = new Set();
  const pendingItems = [];
  let running = false;
  let seq = 0;
  const contextSource = marketContext || createMarketContext({ binance, liquidations, now });
  const getContext = typeof contextSource === 'function'
    ? contextSource
    : (symbol, tf) => contextSource.get(symbol, tf);

  function skipResult(reason, extra = {}) {
    return { action: 'skipped', reason, ...extra };
  }
  function blockedResult(clash) {
    return {
      action: 'blocked',
      reason: clash.reason || 'signal conflict',
      code: clash.code || 'signal_conflict',
      ...(Array.isArray(clash.blockOpposing) && clash.blockOpposing.length
        ? { blockOpposing: clash.blockOpposing }
        : {}),
    };
  }
  function evidenceGrade(record) {
    const explicit = String((record && record.grade) || '').toUpperCase();
    if (['A', 'B', 'C'].includes(explicit)) return explicit;
    if (typeof gradeFor === 'function') {
      try {
        const g = String(gradeFor(record) || '').toUpperCase();
        if (['A', 'B', 'C'].includes(g)) return g;
      } catch (_) { /* fall through */ }
    }
    return Number(record && record.score) >= 70 ? 'B' : 'C';
  }
  async function loadClashInput() {
    if (typeof getClashInput !== 'function') return null;
    try {
      const input = await getClashInput();
      if (!input || typeof input !== 'object') return null;
      return {
        settings: input.settings && typeof input.settings === 'object' ? input.settings : {},
        records: Array.isArray(input.records) ? input.records : [],
        openSymbols: Array.isArray(input.openSymbols) ? input.openSymbols : [],
        engineHalted: input.engineHalted === true,
      };
    } catch (e) {
      return { error: e && e.message ? e.message : String(e) };
    }
  }
  function clashResult(record, ctx) {
    if (!ctx) return { ok: true };
    if (ctx.error) {
      return { ok: false, action: 'skipped', code: 'clash_check_failed', reason: `clash check unavailable: ${ctx.error}` };
    }
    if (ctx.engineHalted) {
      return { ok: false, action: 'skipped', code: 'engine_halted', reason: 'engine halted — owner must /resume' };
    }
    return findClash({
      id: record.id,
      symbol: record.symbol,
      side: record.side,
      settings: ctx.settings,
      records: ctx.records,
      openSymbols: ctx.openSymbols,
      now: now(),
    });
  }
  function logResult(record, result) {
    if (!result) return;
    if (result.action === 'skipped' || result.action === 'blocked') {
      log(result.action, record && record.symbol, record && record.timeframe, result.reason);
    }
  }
  async function emit(item, result) {
    logResult(item.record, result);
    if (typeof onStage === 'function' && item.record && result && result.action !== 'ignored' && result.action !== 'duplicate') {
      try {
        await onStage(item.record, {
          stage: stageForResult(result),
          result: result.action,
          code: result.code || null,
          message: result.reason || null,
        });
      } catch (_) { /* stage logging must never block trading */ }
    }
    if (typeof onDecision === 'function') {
      try { await onDecision(item.record, result); }
      catch (e) { log('decision callback failed', item.record && item.record.id, e && e.message); }
    }
    item.resolve(result);
  }

  async function processBatch(batch) {
    const ctx = await loadClashInput();
    const rawCfg = getSettings ? getSettings() : {};
    const cfg = {
      level: rawCfg && rawCfg.level ? rawCfg.level : mode,
      sources: rawCfg && Array.isArray(rawCfg.sources) ? rawCfg.sources : SOURCES,
      timeframes: rawCfg && Array.isArray(rawCfg.timeframes) ? rawCfg.timeframes : timeframes,
      minVolumeRatio: rawCfg && Number.isFinite(Number(rawCfg.minVolumeRatio)) ? Number(rawCfg.minVolumeRatio) : minVolumeRatio,
      perSource: rawCfg && rawCfg.perSource && typeof rawCfg.perSource === 'object' ? rawCfg.perSource : {},
    };
    const immediate = [];
    let viable = [];
    for (const item of batch) {
      const record = item.record;
      const source = record && (record.source === 'nexus-ta' ? 'trade-signals' : record.source);
      const sourceLevelRaw = cfg.perSource && cfg.perSource[source] != null ? cfg.perSource[source] : cfg.level;
      const sourceLevel = normalizeLevel(sourceLevelRaw);
      let result = null;
      if (sourceLevel === 'off') result = { action: 'off' };
      else if (!record || !cfg.sources.includes(source) || !isDirectionalSource(source)) result = { action: 'ignored' };
      else if (record.type && record.type !== 'signal') result = { action: 'ignored' };
      else if (record.side !== 'long' && record.side !== 'short') result = skipResult('no direction');
      else if (record.missed) result = skipResult('missed candle');
      else if (!cfg.timeframes.includes(record.timeframe)) result = skipResult('timeframe not traded');
      else if (!(Number(record.expiresAt) > now())) result = skipResult('expired');
      else if (record.id && seen.has(record.id)) result = { action: 'duplicate' };
      else if (recent.length >= maxPerHour) result = skipResult('hourly limit');
      else {
        const guard = tradeGuard ? tradeGuard(now()) : null;
        if (guard && guard.blocked) result = skipResult(guard.reason);
        else {
          const clash = clashResult(record, ctx);
          if (!clash.ok) {
            result = clash.action === 'blocked'
              ? blockedResult(clash)
              : skipResult(clash.reason, { code: clash.code, ...(clash.metrics ? { metrics: clash.metrics } : {}) });
          } else {
            viable.push(item);
          }
        }
      }
      if (result) immediate.push({ item, result });
    }

    // Opposing long/short candidates arriving in the same batch block both.
    if (viable.length > 1) {
      const blocked = new Set();
      const intra = [];
      for (const item of viable) {
        if (blocked.has(item)) continue;
        const sym = String(item.record.symbol || '').toUpperCase();
        const side = item.record.side;
        const opposite = viable.filter(x => x !== item && !blocked.has(x)
          && String(x.record.symbol || '').toUpperCase() === sym
          && x.record.side !== side
          && (x.record.side === 'long' || x.record.side === 'short'));
        if (!opposite.length) continue;
        const all = [item, ...opposite];
        for (const x of all) blocked.add(x);
        for (const x of all) {
          const others = all.filter(y => y !== x).map(y => String(y.record.id)).filter(Boolean);
          intra.push({
            item: x,
            result: {
              action: 'blocked',
              code: 'opposing_signal',
              reason: `opposing ${String(side).toUpperCase()}/${String(opposite[0].record.side).toUpperCase()} signal on ${sym} — both blocked until one expires`,
              ...(others.length ? { blockOpposing: others } : {}),
            },
          });
        }
      }
      if (blocked.size) {
        viable = viable.filter(x => !blocked.has(x));
        immediate.push(...intra);
      }
    }

    const candidates = [];
    for (const item of viable) {
      const record = item.record;
      let candles;
      try { candles = await binance.klines(record.symbol, record.timeframe, 300); }
      catch (e) {
        immediate.push({ item, result: skipResult(`candles unavailable: ${e && e.message ? e.message : e}`, { code: 'candles_unavailable' }) });
        continue;
      }
      const vol = volumeChange(candles, now());
      if (!vol) { immediate.push({ item, result: skipResult('not enough volume data') }); continue; }
      if (vol.ratio < cfg.minVolumeRatio) {
        immediate.push({ item, result: skipResult(`volume only ${vol.ratio.toFixed(2)}x average`) });
        continue;
      }

      let market;
      try { market = await getContext(record.symbol, record.timeframe); }
      catch (e) {
        immediate.push({ item, result: skipResult(`market context unavailable: ${e && e.message ? e.message : e}`, { code: 'context_unavailable' }) });
        continue;
      }
      const mf = evaluateMarketFilters({ side: record.side, ...(market || {}) }, filterOptions);
      if (!mf.ok) {
        immediate.push({ item, result: skipResult(mf.reason, { code: mf.code, metrics: mf.metrics }) });
        continue;
      }

      const reasons = [
        `Volume ${usd(vol.lastUsd)} (${vol.ratio.toFixed(2)}x 20-bar avg)`,
        ...mf.reasons,
        ...(mf.warnings || []).map(w => `Note: ${w}`),
        ...(record.reasons || []),
      ].slice(0, 12);
      const grade = evidenceGrade(record);
      const volumeJump = Number.isFinite(Number(record.volumeJump)) ? Number(record.volumeJump) : vol.ratio;
      candidates.push({
        item,
        record,
        reasons,
        candles: candles.filter(c => c.closeTime < now()),
        grade,
        volumeJump: Math.max(Number.isFinite(volumeJump) ? volumeJump : 0, 0),
        createdAt: Number(record.createdAt) || 0,
      });
    }

    // Immediate skips/blocks update the shared store before candidates commit
    // (an opposing signal found here can block an existing NEW record too).
    for (const entry of immediate) await emit(entry.item, entry.result);

    candidates.sort((a, b) => comparePriority(a, b) || (a.item.seq - b.item.seq));
    for (const cand of candidates) {
      const { item, record } = cand;
      const source = record && (record.source === 'nexus-ta' ? 'trade-signals' : record.source);
      const sourceLevel = normalizeLevel(
        cfg.perSource && cfg.perSource[source] != null ? cfg.perSource[source] : cfg.level
      );
      let result;
      try {
        if (recent.length >= maxPerHour) {
          result = skipResult('hourly limit');
        } else {
          const freshCtx = await loadClashInput();
          const clash = clashResult(record, freshCtx);
          if (!clash.ok) {
            result = clash.action === 'blocked'
              ? blockedResult(clash)
              : skipResult(clash.reason, { code: clash.code, ...(clash.metrics ? { metrics: clash.metrics } : {}) });
          } else {
            const made = await plans.createPlan({ signal: { ...record, reasons: cand.reasons }, candles: cand.candles });
            if (!made.ok) result = skipResult(made.error || made.code);
            else if (made.duplicate) result = { action: 'duplicate' };
            else {
              recent.push(now());
              if (record.id) seen.add(record.id);
              const settings = freshCtx && freshCtx.settings ? freshCtx.settings : {};
              const pv = made.plan.enginePreview;
              const engineAuto = !!(pv && pv.ok && pv.will_send !== false
                && ['auto', 'auto_small'].includes(String(pv.mode)));
              const decision = decideAutoAction({
                nodeLevel: sourceLevel,
                perSource: cfg.perSource,
                source,
                engineMode: (pv && pv.mode) || 'shadow',
                engineWillSend: !!(pv && pv.ok && pv.will_send !== false),
                autoApprove: settings.autoApprove === true,
              });
              const autoRequested = decision.nodeLevel !== 'paper'
                && (['auto', 'auto_small'].includes(decision.nodeLevel) || (decision.nodeLevel === 'approve' && settings.autoApprove === true));
              if (!autoRequested) result = { action: 'card', id: made.plan.id };
              else {
                // A very large 24h move is not chased automatically: it stays a card.
                let overheated = null;
                try {
                  const h = await binance.klines(record.symbol, '1h', 169);
                  const change24h = h.length > 25 ? (h[h.length - 1].c / h[h.length - 25].c - 1) * 100 : 0;
                  const hot = scoreCoin(h, { change24h });
                  if (hot && hot.state === 'Overheated') overheated = { code: 'overheated', reason: 'overheated coin' };
                } catch (_) { overheated = { code: 'heat_unknown', reason: 'could not check overheating' }; }
                if (overheated) {
                  result = { action: 'card', id: made.plan.id, ...overheated };
                } else if (!engineAuto || !decision.approve) {
                  // approve() would also answer the engine's "awaiting approval", so
                  // only call it when both the Node level and the engine mode are automatic.
                  log('left as a card', record.symbol, `engine mode ${(pv && pv.mode) || 'unknown'} node level ${decision.nodeLevel}`);
                  result = { action: 'card', id: made.plan.id };
                } else {
                  const out = await plans.approve(made.plan.id, { source: 'autotrader' });
                  if (!out.ok) result = skipResult(out.error || out.code);
                  else result = { action: 'submitted', id: made.plan.id };
                }
              }
            }
          }
        }
      } catch (e) {
        log('failed', record && record.symbol, e.message);
        result = { action: 'error', reason: e.message };
      }
      await emit(item, result);
    }
  }

  async function pump() {
    if (running) return;
    running = true;
    try {
      // Collect scanner/pattern signals emitted in the same turn so they can
      // be ordered by grade then volume jump instead of arrival order.
      await new Promise(resolve => setImmediate(resolve));
      while (pendingItems.length) {
        const batch = pendingItems.splice(0);
        await processBatch(batch);
      }
    } finally {
      running = false;
      if (pendingItems.length) pump();
    }
  }

  return {
    // One batch at a time, so hourly limits and clash rules hold.
    onRecord(record) {
      return new Promise(resolve => {
        pendingItems.push({ record, resolve, seq: ++seq });
        if (!running) pump();
      });
    },
  };
}

module.exports = { createAutoTrader, SOURCES };
