'use strict';
/**
 * lab/live.js — RETIRED legacy direct-exchange executor.
 *
 * Order sending moved to the Rust engine (engine/, bound to 127.0.0.1:8787,
 * risk gate + ledger + reconciliation + kill switch). Only that engine may
 * talk to an exchange. This module deliberately contains NO network calls and
 * NO order endpoints: arming, processing and killing are disabled so two
 * systems can never trade one account.
 *
 * It remains only as a read-only status shim for the old Lab endpoints
 * (GET /api/lab/live) and to explain where execution went.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONFIRM = 'ENABLE LIVE TRADING';
const DEFAULT_LIMITS = { maxPositionUsd: 100, maxOpenPositions: 1, maxDailyLossPct: 2 };
const RETIRED_MSG = 'Legacy direct live execution is disabled — the Rust engine handles orders (see the Execution Engine panel in Trade Signals).';

// Kept only for callers/imports that still reference the helper; never used to send anything.
const sign = (secret, query) => crypto.createHmac('sha256', secret).update(query).digest('hex');

function createLive({ dataDir, now = () => Date.now() } = {}) {
  const dir = dataDir ? path.join(dataDir, 'live') : null;
  const stateFile = dir ? path.join(dir, 'state.json') : null;
  const loadState = () => {
    if (!stateFile) return {};
    try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (_) { return {}; }
  };

  /** Read-only view for GET /api/lab/live. Old armed accounts are reported disarmed. */
  function status() {
    const st = loadState();
    const accounts = {};
    for (const [id, acc] of Object.entries(st.accounts || {})) {
      accounts[id] = { ...acc, armed: false };
    }
    return {
      retired: true,
      available: false,
      net: 'disabled',
      keysPresent: false,
      liveFlag: false,
      halted: RETIRED_MSG,
      message: RETIRED_MSG,
      defaults: DEFAULT_LIMITS,
      confirmPhrase: CONFIRM,
      accounts,
      positions: [],
      events: [{ t: now(), level: 'warn', msg: RETIRED_MSG }],
    };
  }

  /** Never arms; legacy endpoint returns 410 with this message. */
  function arm() { throw new Error(RETIRED_MSG); }
  function disarm(paperId) { return { paperId: paperId || null, disarmed: true, retired: true }; }
  /** Never sends or cancels orders; use the engine kill switch (POST /api/engine/kill). */
  async function kill() { throw new Error(RETIRED_MSG); }
  function reset() { throw new Error(RETIRED_MSG); }
  /** Never places orders for a paper account. */
  async function process() { return { skipped: RETIRED_MSG, retired: true }; }

  return { arm, disarm, kill, reset, status, process, _retired: true };
}

module.exports = { createLive, sign, CONFIRM, DEFAULT_LIMITS, RETIRED_MSG };
