'use strict';
/**
 * autoPipeline.js — shared decision helpers for the unified auto-trading
 * pipeline (spec §4.1/4.2). Every directional signal source goes through the
 * same stages; arbitrage is non-directional and never enters.
 *
 * Stages: received | market_filter | planner | engine_preview | mode |
 *         approval | sent | filled | protected
 */
const { LEVEL_RANK, normalizeLevel, engineLevel, lowerLevel } = require('./autoSettings');

const STAGES = [
  'received', 'market_filter', 'planner', 'engine_preview',
  'mode', 'approval', 'sent', 'filled', 'protected',
];
// Every directional source. Arbitrage is excluded by design.
const DIRECTIONAL_SOURCES = ['signal-scanner', 'pattern-scanner', 'trade-signals', 'telegram', 'lab'];

function sourceAlias(source) {
  return source === 'nexus-ta' ? 'trade-signals' : source;
}
function isDirectionalSource(source) {
  return DIRECTIONAL_SOURCES.includes(sourceAlias(source));
}

/**
 * Map an autoTrader result to the funnel stage that made the decision.
 * Keeps the decision log readable as "signals -> passed filters -> planned -> sent".
 */
function stageForResult(result) {
  if (!result) return 'received';
  const action = result.action;
  const code = String(result.code || '');
  if (action === 'off') return 'mode';
  if (action === 'ignored') return 'received';
  if (action === 'duplicate') return 'received';
  if (action === 'card') return 'mode';
  if (action === 'submitted') return 'sent';
  if (action === 'blocked') return 'market_filter';
  if (action === 'error') return 'planner';
  if (action === 'skipped') {
    if (['candles_unavailable', 'context_unavailable', 'clash_check_failed', 'engine_halted',
      'coin_muted', 'open_trade_on_coin', 'hourly_limit'].includes(code)) return 'market_filter';
    if (['overheated', 'heat_unknown'].includes(code)) return 'mode';
    if (code === 'plan_rejected' || code === 'plan_duplicate') return 'planner';
    if (code === 'engine_rejected') return 'engine_preview';
    return 'market_filter';
  }
  return 'received';
}

/**
 * Decide what the Node pipeline may do for one source.
 * Effective level = lower of Node setting (per-source override or global) and
 * the engine's mode for that source.
 */
function decideAutoAction({ nodeLevel, perSource = null, source = null, engineMode = 'shadow', engineWillSend = true, autoApprove = false } = {}) {
  const chosenRaw = source && perSource && perSource[source] != null ? perSource[source] : nodeLevel;
  const chosen = normalizeLevel(chosenRaw);
  if (chosen === 'off') return { createPlan: false, approve: false, effective: 'off' };
  const node = chosen;
  const eng = engineLevel(engineMode);
  const effective = lowerLevel(node, eng);
  const engineAuto = ['auto', 'auto_small'].includes(String(engineMode || '')) && engineWillSend !== false;
  let approve = false;
  if (engineAuto) {
    if (node === 'auto' || node === 'auto_small') approve = true;
    else if (node === 'approve' && autoApprove === true) approve = true;
  }
  return { createPlan: true, approve, effective, nodeLevel: node, engineLevel: eng };
}

function createStageTracker(record) {
  const rows = [];
  return {
    rows,
    mark(stage, result, code = null, message = null, data = null) {
      rows.push({
        signal_id: record && record.id != null ? record.id : null,
        symbol: record && record.symbol ? record.symbol : null,
        source: record && record.source ? record.source : null,
        stage: STAGES.includes(stage) ? stage : 'received',
        result,
        code: code || null,
        message: message || null,
        ...(data ? { data } : {}),
      });
    },
  };
}

module.exports = {
  STAGES,
  DIRECTIONAL_SOURCES,
  LEVEL_RANK,
  sourceAlias,
  isDirectionalSource,
  stageForResult,
  decideAutoAction,
  createStageTracker,
};
