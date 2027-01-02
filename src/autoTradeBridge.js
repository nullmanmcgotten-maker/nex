'use strict';
/**
 * autoTradeBridge.js — server-side glue between the scanner/pattern autoTrader
 * and the shared four-agent state.
 *
 * The autoTrader runs inside the NEXUS server (not in an agent process), so it
 * needs the same settings, clash context and shared-record bookkeeping as
 * Agent 2:
 *   - mutes, open trades, open coins and opposing signals apply to every
 *     scanner/pattern signal too;
 *   - an engine halt or an unreachable engine fails closed;
 *   - skip/block/card decisions are recorded once in the shared store.
 */
const AUTOTRADE_SOURCES = ['signal-scanner', 'pattern-scanner'];

function gradeForSignal(store, record) {
  if (store && typeof store.getGrades === 'function') {
    const source = String((record && record.source) || 'unknown');
    const setup = String((record && record.setup) || source);
    const grades = store.getGrades() || {};
    const key = typeof store.gradeKey === 'function' ? store.gradeKey(source, setup) : `${source}||${setup}`;
    const g = grades[key] || grades[`${source}||${source}`];
    const grade = g && String(g.grade || '').toUpperCase();
    if (['A', 'B', 'C'].includes(grade)) return grade;
  }
  return Number(record && record.score) >= 70 ? 'B' : 'C';
}

/**
 * Build the clash context for the autoTrader.
 *
 * Includes:
 *   - shared agent settings (mutes, autoApprove);
 *   - shared signal records;
 *   - pending plans (so a card that has not reached Agent 2 yet still blocks
 *     an opposing signal);
 *   - recent hub signals not materialised in the shared store yet (closes the
 *     race between hub publish and Agent 1's polling tick);
 *   - open positions from the engine, plus its halt state.
 */
async function buildClashInput({ store, hub = null, plans = null, engine = null, now = Date.now } = {}) {
  if (!store) throw new Error('agent record store is unavailable');
  const settings = store.getSettings();
  const records = store.list({ kind: 'signal', limit: 5000 });
  const seen = new Set(records.map(r => String(r.id)));

  // Pending plans are cards even if the shared record is still NEW.
  if (plans && typeof plans.list === 'function') {
    let list = [];
    try { list = plans.list({ status: 'pending', limit: 500 }); } catch (_) { list = []; }
    for (const p of Array.isArray(list) ? list : []) {
      if (!p || !p.symbol || (p.side !== 'long' && p.side !== 'short')) continue;
      const sid = String(p.signalId || p.id || '');
      if (!sid) continue;
      const existing = records.find(r => String(r.id) === sid);
      if (existing) {
        existing.state = 'CARD';
        existing.planId = existing.planId || p.id || null;
      } else {
        records.push({
          id: sid,
          kind: 'signal',
          state: 'CARD',
          type: 'signal',
          symbol: p.symbol,
          side: p.side,
          source: p.source || 'unknown',
          createdAt: Number(p.createdAt) || 0,
          expiresAt: Number(p.expiresAt) || 0,
          planId: p.id || null,
        });
        seen.add(sid);
      }
    }
  }

  // Hub signals not yet copied into the shared store by Agent 1 still count
  // for opposing-signal conflicts, but never for missed candles or arbitrage.
  if (hub && typeof hub.list === 'function') {
    let hubRecords = [];
    try { hubRecords = hub.list({ type: 'signal', limit: 500 }); } catch (_) { hubRecords = []; }
    const t = now();
    for (const h of Array.isArray(hubRecords) ? hubRecords : []) {
      if (!h || !h.id || seen.has(String(h.id))) continue;
      if (h.type !== 'signal' || h.directional === false || h.missed) continue;
      if (h.side !== 'long' && h.side !== 'short') continue;
      if (!h.symbol || !(Number(h.expiresAt) > t)) continue;
      records.push({
        id: String(h.id),
        kind: 'signal',
        state: 'NEW',
        type: 'signal',
        symbol: h.symbol,
        side: h.side,
        source: h.source || 'unknown',
        createdAt: Number(h.createdAt) || 0,
        expiresAt: Number(h.expiresAt) || 0,
        grade: h.grade,
        volumeJump: h.volumeJump,
      });
      seen.add(String(h.id));
    }
  }

  let openSymbols = [];
  let engineHalted = false;
  if (engine) {
    if (typeof engine.status !== 'function') throw new Error('engine status unavailable');
    const status = await engine.status();
    if (!status || typeof status !== 'object' || status.ok === false) {
      throw new Error((status && (status.error || status.code)) || 'engine status unavailable');
    }
    engineHalted = !!status.halted;
    openSymbols = (Array.isArray(status.open_positions) ? status.open_positions : [])
      .map(p => p && p.symbol)
      .filter(Boolean);
  }

  return { settings, records, openSymbols, engineHalted };
}

function baseRecord(store, record, extra = {}) {
  return {
    id: String(record.id),
    kind: 'signal',
    type: 'signal',
    state: 'NEW',
    symbol: record.symbol,
    side: record.side,
    source: record.source,
    sourceLabel: record.sourceLabel || '',
    setup: record.setup || record.source,
    timeframe: record.timeframe || '',
    price: record.price,
    entry: record.entry,
    stop: record.stop,
    targets: record.targets,
    reasons: record.reasons || [],
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    grade: gradeForSignal(store, record),
    volumeJump: record.volumeJump,
    volumeLastUsd: record.volumeLastUsd,
    ...extra,
  };
}

function advanceIfPossible(store, actor, id, to, opts) {
  const cur = store.get(id);
  if (!cur) return null;
  if (cur.kind !== 'signal') return null;
  if (cur.state === to) return { ok: true, duplicate: true, record: cur };
  if (to === 'SKIPPED' && cur.state !== 'NEW' && cur.state !== 'BLOCKED') return null;
  if (to === 'BLOCKED' && cur.state !== 'NEW') return null;
  return store.advance(actor, id, to, opts);
}

/**
 * Record an autoTrader decision in the shared store.
 *
 * Successes are created as Agent 1's raw NEW signal so Agent 1 can post it in
 * Signals and Agent 2 can attach the plan/card. Filtered signals are SKIPPED
 * with a reason; opposing signals are BLOCKED (both sides).
 */
function recordAutoDecision(store, record, result) {
  if (!store || !record || !result) return { ok: false, code: 'invalid' };
  if (record.type !== 'signal') return { ok: false, code: 'ignored' };
  if (!AUTOTRADE_SOURCES.includes(record.source)) return { ok: false, code: 'ignored' };
  if (!record.id || !record.symbol || !['long', 'short'].includes(record.side)) {
    return { ok: false, code: 'invalid_record' };
  }
  const id = String(record.id);
  let target = null;
  let reason = null;
  const action = result.action;
  if (action === 'skipped') {
    target = 'SKIPPED';
    reason = result.reason || 'skipped by market filters';
  } else if (action === 'off') {
    target = 'SKIPPED';
    reason = 'AUTOTRADE is off (qualifying scanner cards disabled)';
  } else if (action === 'blocked') {
    target = 'BLOCKED';
    reason = result.reason || 'signal conflict';
  } else if (action === 'error') {
    target = 'SKIPPED';
    reason = `auto-trade error: ${result.reason || 'unknown error'}`;
  } else if (action === 'ignored') {
    if (record.missed) {
      target = 'SKIPPED';
      reason = 'missed candle';
    } else {
      return { ok: false, code: 'ignored' };
    }
  } else if (['card', 'submitted', 'duplicate'].includes(action)) {
    target = 'NEW';
  } else {
    return { ok: false, code: 'ignored' };
  }

  const existing = store.get(id);
  if (target === 'NEW') {
    if (!existing) {
      return store.create('agent1', baseRecord(store, record, { state: 'NEW' }));
    }
    return { ok: true, duplicate: true, record: existing };
  }

  const opts = {
    reason,
    ...(result.code ? { patch: { code: result.code } } : {}),
  };
  if (target === 'SKIPPED') {
    if (!existing) {
      return store.create('agent1', baseRecord(store, record, {
        state: 'SKIPPED',
        reason,
        ...(result.code ? { code: result.code } : {}),
      }));
    }
    const out = advanceIfPossible(store, 'agent1', id, 'SKIPPED', opts);
    return out || { ok: true, duplicate: true, record: existing };
  }

  // target === 'BLOCKED'
  let out = null;
  if (!existing) {
    const made = store.create('agent1', baseRecord(store, record, { state: 'NEW' }));
    if (made && made.ok) {
      out = advanceIfPossible(store, 'agent2', id, 'BLOCKED', opts);
    } else {
      out = made;
    }
  } else {
    out = advanceIfPossible(store, 'agent2', id, 'BLOCKED', opts);
  }

  // Opposing long/short on one coin blocks both until one expires.
  for (const otherId of Array.isArray(result.blockOpposing) ? result.blockOpposing : []) {
    if (!otherId || String(otherId) === id) continue;
    const other = store.get(String(otherId));
    if (!other || other.kind !== 'signal' || other.state !== 'NEW') continue;
    store.advance('agent2', String(otherId), 'BLOCKED', { reason });
  }
  return out || { ok: true, duplicate: true, record: store.get(id) };
}

module.exports = {
  AUTOTRADE_SOURCES,
  gradeForSignal,
  buildClashInput,
  recordAutoDecision,
};
