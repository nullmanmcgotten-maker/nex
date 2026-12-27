/**
 * index.js — in-process signal engine bootstrap for the unified Nexus server.
 *
 * Telegram group reading/parsing now lives in the Python `signal-bot/`
 * (Telethon NewMessage/edits/deletions, hard gate, shadow scoring, posts
 * signals to the Rust engine). This module is retained as:
 *   - the READ-ONLY legacy store for GET /api/signals + /api/signals/health,
 *   - the NEXUS TA proposal scanner (TaSignalSource), whose new proposals
 *     are bridged to the Rust engine as source "nexus-ta",
 *   - the outcome resolver for the legacy store.
 * The old JS Telegram listener and Approve/Reject approval bot are retired
 * so two systems can never act on the same call or trade one account.
 *
 * If `signalEngine.enabled` is false or missing in config.json, `start()`
 * does nothing and getRecentSignals()/getHealth() report that plainly.
 */
'use strict';

const configMod = require('./config');
const { open: openStore } = require('./store');
const { TelegramBotNotifier } = require('./notifier');
const { TaSignalSource } = require('./taSignalSource');
const { OutcomeResolver } = require('./outcomeResolver');
const { createEngineClient } = require('../engineClient');
const { createEngineBridge } = require('../engineBridge');

function makeLogger(prefix) {
  return (level, msg, meta) => {
    const line = `[${prefix}] ${level.toUpperCase()} ${msg}`;
    if (level === 'error') console.error(line, meta || '');
    else if (level === 'debug') { /* quiet by default */ }
    else console.log(line, meta || '');
  };
}

class SignalEngine {
  constructor() {
    this.enabled = false;
    this.store = null;
    this.pipeline = null;
    this.listener = null;
    this.approvalBot = null;
    this.taSource = null;
    this.outcomeResolver = null;
    this.engineBridge = null;
    this.pruneTimer = null;
    this.startedAt = null;
    this.lastError = null;
  }

  /** @param {string} configPath */
  async start(configPath) {
    const log = makeLogger('signalEngine');
    let cfg;
    try {
      cfg = configMod.load(configPath);
    } catch (e) {
      this.lastError = e.message;
      log('error', 'config load failed, signal engine staying off', { err: e.message });
      return;
    }

    if (!cfg.signalEngine.enabled) {
      log('info', 'signalEngine.enabled is false in config.json — skipping (rest of Nexus runs normally)');
      return;
    }

    this.store = openStore(cfg.storage.sqlitePath);

    let notifier = null;
    if (cfg.notification.botToken && cfg.notification.chatId) {
      notifier = new TelegramBotNotifier(cfg.notification.botToken, cfg.notification.chatId);
    }

    // Bridge to the Rust execution engine. If the engine isn't configured
    // (no shared secret yet) or is offline, TA proposals still save locally
    // and the bridge quietly skips — the Lab/dashboard keep working.
    try {
      this.engineBridge = createEngineBridge({ client: createEngineClient(), log });
    } catch (e) {
      this.engineBridge = null;
      log('warn', 'engine client unavailable — NEXUS TA proposals will not be bridged', { err: e.message });
    }

    log('info', 'Telegram groups are read by the Python signal-bot (signal-bot/); the legacy JS listener and approval bot are retired');

    this.taSource = new TaSignalSource(this.store, null, log, {
      ...(cfg.signalEngine.taSource || {}),
      onSignal: (sig) => (this.engineBridge ? this.engineBridge.pushTaSignal(sig) : null),
    });
    this.taSource.start();

    this.outcomeResolver = new OutcomeResolver(this.store, log, cfg.signalEngine.outcomeResolver, undefined, notifier);
    this.outcomeResolver.start();

    // Prune the dedup table on a daily interval. Signal audit rows are never pruned.
    const retainMs = cfg.storage.retainProcessedDays * 24 * 60 * 60 * 1000;
    this.pruneTimer = setInterval(() => {
      try {
        const n = this.store.pruneProcessed(retainMs);
        if (n) log('info', 'pruned processed-message rows', { count: n });
      } catch (e) {
        log('error', 'prune failed', { err: e.message });
      }
    }, 24 * 60 * 60 * 1000);
    this.pruneTimer.unref?.();

    this.enabled = true;
    this.startedAt = Date.now();
    log('info', 'signal engine running (read-only feed + NEXUS TA proposals)', { taSourceEnabled: !!this.taSource.cfg.enabled });
  }

  async stop() {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.taSource) this.taSource.stop();
    if (this.outcomeResolver) this.outcomeResolver.stop();
    if (this.store) this.store.close();
  }

  getPerformance(opts) {
    if (!this.store) return null;
    return this.store.getStats(opts || {});
  }

  getRecentSignals(limit) {
    if (!this.store) return [];
    return this.store.recentSignals(limit);
  }

  getHealth() {
    return {
      status: 'ok',
      signalEngineEnabled: this.enabled,
      startedAt: this.startedAt,
      lastError: this.lastError,
      telegramReader: 'python-signal-bot',
    };
  }
}

module.exports = { SignalEngine };
