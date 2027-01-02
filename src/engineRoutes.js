'use strict';
/**
 * engineRoutes.js — loopback-only HTTP proxy between the browser and the Rust
 * engine. The shared secrets never leave the server: the browser talks to
 * these routes, the server talks to 127.0.0.1:8787 with X-Nexus-Secret, and
 * manual tickets use the dedicated X-Nexus-Manual-Secret key.
 *
 * Security mirrors lab/api.js: socket peer must be loopback, no proxy headers,
 * Host must be localhost/127.0.0.1/[::1], cross-site Origins rejected, and
 * every state-changing call needs X-Nexus-Settings: 1 (a header a third-party
 * web page cannot send without a CORS preflight, which this server never
 * approves).
 */
const crypto = require('crypto');
const { normalizeSymbol } = require('./engineBridge');
const { decStr } = require('./engineBridge');

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const HOST_OK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const ORIGIN_OK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const MAX_BODY = 64 * 1024;
const VENUES = new Set(['binance-perp', 'oanda']);
const MODES = new Set(['shadow', 'paper', 'approve_each', 'auto_small', 'auto']);
const MODE_ALIASES = { 'approve-each': 'approve_each', 'auto-small': 'auto_small' };

function guard(req) {
  const peer = req.socket && req.socket.remoteAddress;
  if (!LOOPBACK.has(peer)) return 'The execution engine API is only available from the computer running NEXUS.';
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.forwarded) return 'The execution engine API cannot be used through a proxy.';
  if (!HOST_OK.test(req.headers.host || '')) return 'Unexpected Host header.';
  if (req.headers.origin && !ORIGIN_OK.test(req.headers.origin)) return 'Cross-site request blocked.';
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-nexus-settings'] !== '1') return 'Missing X-Nexus-Settings header.';
  return null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => {
      n += c.length;
      if (n > MAX_BODY) { reject(Object.assign(new Error('Request body is too large'), { status: 413 })); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      if (!n) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
      } catch (_) { reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && v.trim()) { const n = Number(v); return Number.isFinite(n) ? n : NaN; }
  return NaN;
}

/** Build a validated manual Signal payload (prices as strings) from a ticket body. */
function buildManualSignal(body, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const makeId = typeof opts.makeId === 'function' ? opts.makeId : () => `manual:${now.toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const b = body && typeof body === 'object' ? body : {};
  const bad = msg => ({ error: msg });

  const venue = String(b.venue || '').trim().toLowerCase();
  if (!VENUES.has(venue)) return bad('venue must be "binance-perp" or "oanda"');
  const symbol = normalizeSymbol(venue, b.symbol);
  if (!symbol) return bad(venue === 'oanda' ? 'symbol must look like EUR_USD (or EUR/USD)' : 'symbol must look like BTCUSDT');
  const side = String(b.side || '').trim().toUpperCase();
  if (side !== 'LONG' && side !== 'SHORT') return bad('side must be LONG or SHORT');

  let entryType = String(b.entryType || '').trim().toLowerCase();
  let entryPriceRaw;
  if (!entryType && b.entry && typeof b.entry === 'object') {
    entryType = String(b.entry.type || '').trim().toLowerCase();
    entryPriceRaw = b.entry.price;
  } else {
    entryPriceRaw = b.entryPrice != null ? b.entryPrice : (b.entry && typeof b.entry === 'object' ? b.entry.price : b.entry);
  }
  if (!entryType) entryType = 'limit';
  if (entryType !== 'market' && entryType !== 'limit') return bad('entryType must be "market" or "limit"');
  let entry;
  let limitNum = null;
  if (entryType === 'limit') {
    limitNum = num(entryPriceRaw);
    if (!Number.isFinite(limitNum) || limitNum <= 0) return bad('limit entry requires entryPrice greater than zero');
    entry = { type: 'limit', price: decStr(limitNum) };
  } else {
    entry = { type: 'market' };
  }

  const stopNum = num(b.stop != null ? b.stop : b.stopLoss);
  if (!Number.isFinite(stopNum) || stopNum <= 0) return bad('stop is required and must be greater than zero');
  const stop = decStr(stopNum);

  let takeProfit;
  const tpRaw = b.takeProfit != null ? b.takeProfit : (b.take_profit != null ? b.take_profit : (b.tp != null ? b.tp : ''));
  if (tpRaw !== '' && tpRaw != null) {
    const tpNum = num(tpRaw);
    if (!Number.isFinite(tpNum) || tpNum <= 0) return bad('takeProfit must be greater than zero (or leave it blank)');
    takeProfit = decStr(tpNum);
  }

  if (entryType === 'limit') {
    if (side === 'LONG' && !(stopNum < limitNum)) return bad('LONG stop must be below the limit entry');
    if (side === 'SHORT' && !(stopNum > limitNum)) return bad('SHORT stop must be above the limit entry');
    if (takeProfit != null) {
      if (side === 'LONG' && !(Number(takeProfit) > limitNum)) return bad('LONG takeProfit must be above the limit entry');
      if (side === 'SHORT' && !(Number(takeProfit) < limitNum)) return bad('SHORT takeProfit must be below the limit entry');
    }
  }

  let expiresAt;
  if (b.expiresAt != null && b.expiresAt !== '') {
    const e = num(b.expiresAt);
    if (!Number.isFinite(e) || e <= now) return bad('expiresAt must be a future epoch-millisecond timestamp');
    expiresAt = Math.round(e);
  } else {
    const mins = b.expiresInMinutes != null && b.expiresInMinutes !== '' ? num(b.expiresInMinutes) : 15;
    if (!Number.isFinite(mins) || mins < 1 || mins > 1440) return bad('expiresInMinutes must be between 1 and 1440');
    expiresAt = Math.round(now + mins * 60_000);
  }

  let id;
  if (typeof b.id === 'string' && b.id.trim()) {
    id = b.id.trim();
    if (id.length > 200) return bad('id is too long');
  } else {
    id = String(makeId()).slice(0, 200);
  }

  const signal = {
    id,
    source: 'manual',
    venue,
    symbol,
    side,
    entry,
    stop,
    created_at: Math.round(now),
    expires_at: expiresAt,
  };
  if (takeProfit != null) signal.take_profit = takeProfit;
  if (Number.isFinite(b.candle_close_at) && b.candle_close_at > 0) signal.candle_close_at = Math.round(b.candle_close_at);
  return { signal };
}

function normalizeMode(raw) {
  const m = String(raw || '').trim().toLowerCase();
  const norm = MODE_ALIASES[m] || m;
  return MODES.has(norm) ? norm : null;
}

function send(res, code, body) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function errorResponse(res, e) {
  const code = e && e.code;
  const msg = String((e && e.message) || e || 'engine error');
  if (code === 'engine_not_configured') return send(res, 503, { error: msg, code, online: false });
  if (code === 'engine_offline') return send(res, 503, { error: msg, code, online: false });
  if (code === 'engine_http') {
    const st = Number(e.status) || 502;
    if (st === 401 || st === 403) {
      return send(res, 502, { error: 'engine rejected the credentials — check NEXUS_ENGINE_SECRET / NEXUS_MANUAL_SECRET or data/secrets.json keys.engineSecret / keys.manualSecret', code: 'engine_auth', online: true });
    }
    if (st === 404) return send(res, 404, { error: msg, code: 'engine_not_found', online: true });
    if (st === 409) return send(res, 409, { error: msg, code: 'engine_conflict', online: true });
    if (st >= 400 && st < 500) return send(res, st, { error: msg, code: 'engine_bad_request', online: true });
    return send(res, 502, { error: msg, code: 'engine_error', online: true });
  }
  if (e && Number.isFinite(e.status) && e.status >= 400 && e.status < 500) {
    return send(res, e.status, { error: msg });
  }
  return send(res, 502, { error: msg, code: 'engine_error' });
}

function createEngineRoutes({ client } = {}) {
  if (!client) throw new Error('createEngineRoutes needs an engine client');

  async function handle(req, res, p) {
    const denied = guard(req);
    if (denied) return send(res, 403, { error: denied });
    try {
      const m = req.method;

      if (p === '/api/engine/status') {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        let health;
        try { health = await client.health(); } catch (e) {
          return send(res, 200, { online: false, configured: false, code: (e && e.code) || 'engine_offline', error: String((e && e.message) || e) });
        }
        try {
          const status = await client.status();
          return send(res, 200, { online: true, configured: true, health, status });
        } catch (e) {
          return send(res, 200, {
            online: !(e && e.code === 'engine_offline'),
            configured: !(e && e.code === 'engine_not_configured'),
            health,
            code: (e && e.code) || 'engine_error',
            error: String((e && e.message) || e),
          });
        }
      }

      // Agent 2 shadow/risk check: same venue/account/risk gate as /signals but
      // never writes the ledger or sends an order (maps to engine POST /preview).
      if (p === '/api/engine/agent-preview') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const body = await readBody(req);
        const signal = body && Object.prototype.hasOwnProperty.call(body, 'signal') ? body.signal : body;
        if (!signal || typeof signal !== 'object' || Array.isArray(signal)) return send(res, 400, { error: 'signal object is required' });
        const out = await client.previewSignal(signal);
        return send(res, 200, out || { ok: true });
      }

      if (p === '/api/engine/signal') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const body = await readBody(req);
        const built = buildManualSignal(body, { now: Date.now() });
        if (built.error) return send(res, 400, { error: built.error });
        const out = await client.submitManualSignal(built.signal);
        return send(res, 200, out || { ok: true });
      }

      if (p.startsWith('/api/engine/approve/')) {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        let id;
        try { id = decodeURIComponent(p.slice('/api/engine/approve/'.length)); } catch (_) { return send(res, 400, { error: 'Invalid signal id' }); }
        if (!id.trim()) return send(res, 400, { error: 'Signal id is required' });
        const out = await client.approve(id);
        return send(res, 200, out || { ok: true });
      }

      if (p === '/api/engine/kill') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const body = await readBody(req);
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : 'kill switch pressed in dashboard';
        const out = await client.kill(reason);
        return send(res, 200, out || { halted: true });
      }

      if (p === '/api/engine/close') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const body = await readBody(req);
        const symbol = typeof body.symbol === 'string' && body.symbol.trim() ? body.symbol.trim().slice(0, 32) : null;
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : 'manual close in dashboard';
        const out = await client.close(symbol, reason);
        return send(res, 200, out || { ok: true });
      }

      if (p === '/api/engine/resume') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const body = await readBody(req);
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : 'owner resumed';
        const out = await client.resume(reason);
        return send(res, 200, out || { halted: false });
      }

      if (p === '/api/engine/modes') {
        if (m === 'GET') {
          const out = await client.getModes();
          return send(res, 200, out || { modes: [] });
        }
        if (m === 'POST') {
          const body = await readBody(req);
          const source = String(body.source || '').trim();
          if (!source || source.length > 200) return send(res, 400, { error: 'source is required' });
          const mode = normalizeMode(body.mode);
          if (!mode) return send(res, 400, { error: 'mode must be shadow, paper, approve_each, auto_small or auto' });
          const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : 'set by operator';
          const out = await client.setMode(source, mode, reason);
          return send(res, 200, out || { source, mode });
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      if (p.startsWith('/api/trades/')) {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const rest = p.slice('/api/trades/'.length);
        const mClose = /^([^/]+)\/close$/.exec(rest);
        const mStop = /^([^/]+)\/stop$/.exec(rest);
        if (!mClose && !mStop) return send(res, 404, { error: 'Unknown trade action' });
        let id;
        try { id = decodeURIComponent((mClose || mStop)[1]); } catch (_) { return send(res, 400, { error: 'Invalid trade id' }); }
        if (!id.trim()) return send(res, 400, { error: 'Trade id is required' });
        const body = await readBody(req);
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : undefined;
        if (mClose) {
          const percent = body.percent == null ? 100 : Number(body.percent);
          if (!Number.isFinite(percent) || percent <= 0 || percent > 100) return send(res, 400, { error: 'percent must be > 0 and <= 100' });
          if (typeof client.closeTrade !== 'function') return send(res, 503, { error: 'engine client does not support trade close' });
          const out = await client.closeTrade(id, percent, reason);
          return send(res, 200, out || { ok: true });
        }
        let price;
        if (typeof body.price === 'number' && Number.isFinite(body.price) && body.price > 0) price = String(body.price);
        else if (typeof body.price === 'string' && /^\d+(\.\d+)?$/.test(body.price.trim()) && Number(body.price) > 0) price = body.price.trim();
        if (!price) return send(res, 400, { error: 'price must be a positive decimal' });
        if (typeof client.moveStop !== 'function') return send(res, 503, { error: 'engine client does not support stop moves' });
        const out = await client.moveStop(id, price, reason);
        return send(res, 200, out || { ok: true });
      }

      return send(res, 404, { error: 'Unknown engine endpoint' });
    } catch (e) {
      if (e && Number.isFinite(e.status) && e.status >= 400 && e.status < 500 && !e.code) {
        return send(res, e.status, { error: e.message });
      }
      return errorResponse(res, e);
    }
  }

  return { handle };
}

module.exports = { createEngineRoutes, buildManualSignal, normalizeMode, guard };
