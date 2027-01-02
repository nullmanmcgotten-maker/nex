'use strict';
/**
 * store.js — SQLite storage for market 1m history and hot-coin score history
 * (spec §9). Uses node:sqlite like the rest of the server, with no external
 * dependencies. Retention: 1m candles 30 days, metrics/hype at least 1 year.
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DAY_MS = 86_400_000;

function createMarketStore(file = ':memory:') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try { db.exec('PRAGMA busy_timeout = 5000'); } catch (_) {}
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_1m(
      symbol TEXT NOT NULL, ts INTEGER NOT NULL,
      o REAL, h REAL, l REAL, c REAL,
      quote_vol REAL, taker_buy_quote REAL, trades INTEGER,
      PRIMARY KEY(symbol, ts)
    );
    CREATE INDEX IF NOT EXISTS idx_market_1m_ts ON market_1m(ts);
    CREATE TABLE IF NOT EXISTS hype(
      symbol TEXT NOT NULL, ts INTEGER NOT NULL,
      score REAL, state TEXT, factors TEXT, price REAL,
      buy_pct REAL, ret_15m REAL, ret_1h REAL, ret_4h REAL, ret_24h REAL,
      PRIMARY KEY(symbol, ts)
    );
    CREATE INDEX IF NOT EXISTS idx_hype_symbol_ts ON hype(symbol, ts);
  `);

  const upsertKline = db.prepare(`
    INSERT INTO market_1m(symbol, ts, o, h, l, c, quote_vol, taker_buy_quote, trades)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol, ts) DO UPDATE SET
      o=excluded.o, h=excluded.h, l=excluded.l, c=excluded.c,
      quote_vol=excluded.quote_vol, taker_buy_quote=excluded.taker_buy_quote, trades=excluded.trades
  `);
  const upsertHype = db.prepare(`
    INSERT INTO hype(symbol, ts, score, state, factors, price, buy_pct)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol, ts) DO UPDATE SET
      score=excluded.score, state=excluded.state, factors=excluded.factors,
      price=excluded.price, buy_pct=excluded.buy_pct
  `);

  function saveKlines1m(symbol, rows) {
    const sym = String(symbol || '').toUpperCase();
    const list = Array.isArray(rows) ? rows : [rows];
    let saved = 0;
    for (const k of list) {
      if (!k) continue;
      const ts = Number(k.t != null ? k.t : k.openTime);
      if (!Number.isFinite(ts)) continue;
      const qv = Number(k.quoteVolume);
      const taker = Number(k.takerBuyQuote);
      upsertKline.run(
        sym, Math.floor(ts), Number(k.o), Number(k.h), Number(k.l), Number(k.c),
        Number.isFinite(qv) ? qv : 0,
        Number.isFinite(taker) ? taker : 0,
        Number.isFinite(Number(k.trades)) ? Math.floor(Number(k.trades)) : 0,
      );
      saved++;
    }
    return saved;
  }

  function history1m(symbol, limit = 1500) {
    return db.prepare(
      'SELECT ts AS t, ts AS openTime, ts + 59999 AS closeTime, o, h, l, c, quote_vol AS quoteVolume, taker_buy_quote AS takerBuyQuote, trades FROM market_1m WHERE symbol = ? ORDER BY ts DESC LIMIT ?'
    ).all(String(symbol || '').toUpperCase(), Math.max(1, Math.min(10_000, Number(limit) || 1500))).reverse();
  }

  function saveHype(symbol, ts, row = {}) {
    const sym = String(symbol || row.symbol || '').toUpperCase();
    if (!sym) return false;
    const factors = row.factors && typeof row.factors === 'object' ? JSON.stringify(row.factors) : (row.factors ? String(row.factors) : null);
    const score = Number.isFinite(Number(row.score)) ? Number(row.score) : null;
    const price = Number.isFinite(Number(row.price)) ? Number(row.price) : null;
    const buyPct = Number.isFinite(Number(row.buyPct)) ? Number(row.buyPct) : null;
    upsertHype.run(sym, Math.floor(Number(ts) || Date.now()), score, row.state || null, factors, price, buyPct);
    return true;
  }

  function hypeHistory(symbol, limit = 200) {
    const rows = db.prepare(
      'SELECT symbol, ts, score, state, factors, price, buy_pct, ret_15m, ret_1h, ret_4h, ret_24h FROM hype WHERE symbol = ? ORDER BY ts DESC LIMIT ?'
    ).all(String(symbol || '').toUpperCase(), Math.max(1, Math.min(5000, Number(limit) || 200))).reverse();
    return rows.map(r => ({ ...r, factors: r.factors ? safeJson(r.factors) : null }));
  }

  function latestHype(limit = 50) {
    const rows = db.prepare(`
      SELECT h.* FROM hype h
      JOIN (SELECT symbol, MAX(ts) AS ts FROM hype GROUP BY symbol) m
        ON h.symbol = m.symbol AND h.ts = m.ts
      ORDER BY h.score DESC LIMIT ?
    `).all(Math.max(1, Math.min(500, Number(limit) || 50)));
    return rows.map(r => ({ ...r, factors: r.factors ? safeJson(r.factors) : null }));
  }

  const HORIZONS = [
    ['ret_15m', 15 * 60_000], ['ret_1h', 60 * 60_000],
    ['ret_4h', 4 * 60 * 60_000], ['ret_24h', 24 * 60 * 60_000],
  ];
  function updateHypeReturns({ prices = {}, now = Date.now } = {}) {
    const t = typeof now === 'function' ? now() : Number(now);
    const rows = db.prepare(
      'SELECT symbol, ts, price, ret_15m, ret_1h, ret_4h, ret_24h FROM hype WHERE price IS NOT NULL AND (ret_15m IS NULL OR ret_1h IS NULL OR ret_4h IS NULL OR ret_24h IS NULL)'
    ).all();
    let updated = 0;
    const setStmt = {
      ret_15m: db.prepare('UPDATE hype SET ret_15m = ? WHERE symbol = ? AND ts = ?'),
      ret_1h: db.prepare('UPDATE hype SET ret_1h = ? WHERE symbol = ? AND ts = ?'),
      ret_4h: db.prepare('UPDATE hype SET ret_4h = ? WHERE symbol = ? AND ts = ?'),
      ret_24h: db.prepare('UPDATE hype SET ret_24h = ? WHERE symbol = ? AND ts = ?'),
    };
    for (const r of rows) {
      const cur = prices[r.symbol] != null ? Number(prices[r.symbol]) : NaN;
      if (!Number.isFinite(cur) || !(cur > 0) || !(r.price > 0)) continue;
      for (const [col, horizon] of HORIZONS) {
        if (r[col] == null && t - r.ts >= horizon) {
          setStmt[col].run((cur / r.price - 1) * 100, r.symbol, r.ts);
          updated++;
        }
      }
    }
    return updated;
  }

  function prune({ now = Date.now, keep1mDays = 30, keepHypeDays = 365 } = {}) {
    const t = typeof now === 'function' ? now() : Number(now);
    const a = db.prepare('DELETE FROM market_1m WHERE ts < ?').run(t - keep1mDays * DAY_MS);
    const b = db.prepare('DELETE FROM hype WHERE ts < ?').run(t - keepHypeDays * DAY_MS);
    return { klines: Number(a.changes || 0), hype: Number(b.changes || 0) };
  }

  function counts() {
    const k = db.prepare('SELECT COUNT(*) AS n FROM market_1m').get();
    const h = db.prepare('SELECT COUNT(*) AS n FROM hype').get();
    return { klines1m: Number(k && k.n) || 0, hype: Number(h && h.n) || 0 };
  }

  function symbols() {
    return db.prepare('SELECT DISTINCT symbol FROM market_1m ORDER BY symbol').all().map(r => r.symbol);
  }

  return {
    saveKlines1m, history1m, saveHype, hypeHistory, latestHype,
    updateHypeReturns, prune, counts, symbols,
    close: () => { try { db.close(); } catch (_) {} },
  };
}

function safeJson(text) {
  try { return JSON.parse(text); } catch (_) { return null; }
}

module.exports = { createMarketStore };
