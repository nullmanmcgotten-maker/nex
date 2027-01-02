'use strict';
/**
 * rateLimiter.js — one shared limiter for the whole Node process.
 *
 * Caps requests in a sliding window, optionally spaces requests by a minimum
 * interval, and backs off for 10 minutes on Binance 429/418 responses.
 */
function createRateLimiter({
  max = 1000,
  windowMs = 300_000,
  minIntervalMs = 0,
  backoffMs = 600_000,
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  let hits = [];
  let last = null;
  let blockedUntil = 0;

  function noteStatus(status) {
    const code = Number(status);
    if (code === 429 || code === 418) blockedUntil = Math.max(blockedUntil, now() + backoffMs);
  }

  async function acquire() {
    for (;;) {
      const t = now();
      if (t < blockedUntil) {
        await sleep(Math.min(blockedUntil - t, 1000));
        continue;
      }
      hits = hits.filter(x => t - x < windowMs);
      let wait = 0;
      if (minIntervalMs > 0 && last != null && t - last < minIntervalMs) wait = minIntervalMs - (t - last);
      if (hits.length >= max) wait = Math.max(wait, windowMs - (t - hits[0]));
      if (wait > 0) {
        await sleep(wait);
        continue;
      }
      hits.push(t);
      last = t;
      return;
    }
  }

  async function run(fn) {
    await acquire();
    try {
      return await fn();
    } catch (e) {
      const status = Number(e && (e.status || e.statusCode));
      if (status) noteStatus(status);
      throw e;
    }
  }

  return {
    acquire,
    run,
    noteStatus,
    isBlocked: () => now() < blockedUntil,
    stats: () => ({ hits: hits.length, max, windowMs, blockedUntil }),
  };
}

module.exports = { createRateLimiter };
