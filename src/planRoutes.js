'use strict';
/**
 * planRoutes.js — loopback-only HTTP API for entry plans (Phase 3).
 *
 * GET    /api/plans                      list plans (expired swept first)
 * GET    /api/plans/{id}                 one plan
 * POST   /api/plans                      propose a plan (needs candles or candle provider)
 * PATCH  /api/plans/{id}                 edit + recalculate a pending plan
 * POST   /api/plans/{id}/approve         approve and submit once (also /api/plans/approve/{id} and /api/approve/{id})
 * POST   /api/plans/{id}/reject          reject (also /api/plans/reject/{id} and /api/reject/{id})
 */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const HOST_OK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const ORIGIN_OK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const MAX_BODY = 256 * 1024;
const TOP_LEVEL_SETTINGS = [
  'equity', 'balance', 'riskPct', 'leverage', 'feeRate', 'slippageRate', 'maxCostR',
  'atrPeriod', 'stopAtrMult', 'swingLookback', 'swingWindow', 'tp1R', 'tp2R', 'minTp2R',
  'trail', 'trailEnabled', 'trailMode', 'trailAtrMult', 'trailPct', 'trailSwingStep',
  'split', 'maxPositionUsd', 'stepSize', 'qtyPrecision', 'minNotional', 'pricePrecision',
  'expirySeconds', 'entryType', 'entryPrice', 'stopPrice', 'takeProfitR', 'takeProfitPrice',
  'tp1Price', 'tp2Price', 'ignoreLevels',
];

function guard(req) {
  const peer = req.socket && req.socket.remoteAddress;
  if (!LOOPBACK.has(peer)) return 'The plan API is only available from the computer running NEXUS.';
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.forwarded) return 'The plan API cannot be used through a proxy.';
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

function send(res, code, body) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function collectSettings(body) {
  const s = body && body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings) ? { ...body.settings } : {};
  if (body && typeof body === 'object') {
    for (const k of TOP_LEVEL_SETTINGS) {
      if (body[k] !== undefined && s[k] === undefined) s[k] = body[k];
    }
  }
  return s;
}

function signalFromBody(body) {
  if (body.signal && typeof body.signal === 'object') return body.signal;
  const sig = {
    id: body.signalId || body.signal_id || body.id || undefined,
    symbol: body.symbol,
    side: body.side,
    source: body.source || body.category || 'trade-signals',
    timeframe: body.timeframe || '1h',
    reasons: Array.isArray(body.reasons) ? body.reasons : (body.reason ? [body.reason] : []),
    price: body.price != null ? body.price : body.entryPrice,
  };
  return sig;
}

function decodeId(raw) {
  try { return decodeURIComponent(raw); } catch (_) { return null; }
}

function errorStatus(result) {
  const code = result && result.code;
  if (code === 'not_found') return 404;
  if (code === 'expired' || code === 'already_acted' || code === 'in_progress' || code === 'not_pending' || code === 'price_moved') return 409;
  if (code === 'engine_not_configured' || code === 'engine_offline') return 503;
  if (code === 'engine_error' || code === 'engine_http' || code === 'price_unavailable') return 502;
  return 400;
}

function createPlanRoutes({ plans, getCandles, tradeGuard, log } = {}) {
  if (!plans) throw new Error('createPlanRoutes needs plans');
  const guardEvents = typeof tradeGuard === 'function' ? tradeGuard : null;
  async function eventBlock(ctx) {
    if (!guardEvents) return null;
    try {
      const g = await guardEvents(Date.now(), ctx);
      if (g && g.blocked) return { ok: false, code: 'high_impact_event', error: g.reason || 'blocked around a high-impact event', guard: g };
    } catch (_) { /* guard failures never block trading */ }
    return null;
  }

  async function handle(req, res, p) {
    const denied = guard(req);
    if (denied) return send(res, 403, { error: denied });
    try {
      const m = req.method;
      const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

      if (p === '/api/plans') {
        if (m === 'GET') {
          const list = plans.list({
            status: u.searchParams.get('status') || undefined,
            symbol: u.searchParams.get('symbol') || undefined,
            source: u.searchParams.get('source') || undefined,
            limit: u.searchParams.get('limit') || undefined,
          });
          return send(res, 200, { ok: true, plans: list, serverTime: Date.now() });
        }
        if (m === 'POST') {
          const body = await readBody(req);
          const signal = signalFromBody(body);
          let candles = Array.isArray(body.candles) ? body.candles : null;
          const blocked = await eventBlock({ action: 'create_plan', symbol: signal.symbol, side: signal.side });
          if (blocked) return send(res, 409, blocked);
          if (!candles) {
            if (typeof getCandles !== 'function') return send(res, 400, { ok: false, code: 'no_candles', error: 'candles are required' });
            const tf = body.candlesTf || body.candlesTimeframe || body.timeframe || signal.timeframe || '1h';
            try {
              const fetched = await getCandles(signal.symbol, tf);
              const arr = Array.isArray(fetched) ? fetched : (fetched && Array.isArray(fetched.candles) ? fetched.candles : null);
              if (!arr) return send(res, 400, { ok: false, code: 'no_candles', error: fetched && fetched.error ? fetched.error : 'could not load candles' });
              candles = arr;
            } catch (e) {
              return send(res, 502, { ok: false, code: 'candles_unavailable', error: `could not load candles: ${e && e.message ? e.message : e}` });
            }
          }
          const out = await plans.createPlan({
            signal,
            candles,
            settings: collectSettings(body),
            venue: body.venue || body.settings?.venue,
          });
          if (!out.ok) return send(res, 400, out);
          return send(res, 200, out);
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      // POST /api/plans/{id}/preview — refresh engine sizing preview only
      const mPreview = /^\/api\/plans\/([^/]+)\/preview$/.exec(p);
      if (mPreview) {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        await readBody(req);
        const id = decodeId(mPreview[1]);
        if (!id) return send(res, 400, { error: 'Invalid plan id' });
        const out = await plans.refreshPreview(id);
        return send(res, out.ok ? 200 : errorStatus(out), out);
      }

      // POST /api/plans/{id}/approve | reject ; POST /api/plans/approve/{id} | reject/{id}
      let mApprove = /^\/api\/plans\/([^/]+)\/approve$/.exec(p);
      let mReject = /^\/api\/plans\/([^/]+)\/reject$/.exec(p);
      if (!mApprove && !mReject) {
        mApprove = /^\/api\/plans\/approve\/([^/]+)$/.exec(p);
        mReject = /^\/api\/plans\/reject\/([^/]+)$/.exec(p);
      }
      if (!mApprove) mApprove = /^\/api\/approve\/([^/]+)$/.exec(p);
      if (!mReject) mReject = /^\/api\/reject\/([^/]+)$/.exec(p);

      if (mApprove) {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const id = decodeId(mApprove[1]);
        if (!id) return send(res, 400, { error: 'Invalid plan id' });
        const body = await readBody(req);
        const existing = plans.get(id);
        const blocked = await eventBlock({ action: 'approve_plan', symbol: existing && existing.symbol, side: existing && existing.side });
        if (blocked) return send(res, 409, blocked);
        const out = await plans.approve(id, {
          confirmPriceMove: body.confirmPriceMove === true,
          source: body.source === 'telegram' ? 'telegram' : 'dashboard',
        });
        return send(res, out.ok ? 200 : errorStatus(out), out);
      }
      if (mReject) {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const id = decodeId(mReject[1]);
        if (!id) return send(res, 400, { error: 'Invalid plan id' });
        const body = await readBody(req);
        const out = await plans.reject(id, { source: body.source === 'telegram' ? 'telegram' : 'dashboard' });
        return send(res, out.ok ? 200 : errorStatus(out), out);
      }

      if (p.startsWith('/api/plans/')) {
        const rest = p.slice('/api/plans/'.length);
        if (rest && !rest.includes('/')) {
          const id = decodeId(rest);
          if (!id) return send(res, 400, { error: 'Invalid plan id' });
          if (m === 'GET') {
            const plan = plans.get(id);
            if (!plan) return send(res, 404, { error: 'plan not found' });
            return send(res, 200, { ok: true, plan });
          }
          if (m === 'PATCH') {
            const body = await readBody(req);
            const patch = body.patch && typeof body.patch === 'object' ? { ...body.patch, ...(body.settings ? {} : {}) } : { ...body };
            delete patch.settings;
            const out = await plans.patchPlan(id, patch, collectSettings(body));
            return send(res, out.ok ? 200 : errorStatus(out), out);
          }
          return send(res, 405, { error: 'Method not allowed' });
        }
      }

      return send(res, 404, { error: 'Unknown plan endpoint' });
    } catch (e) {
      if (log) log('warn', 'plan route error', { err: e && e.message });
      return send(res, e && e.status ? e.status : 500, { error: (e && e.message) || 'plan error' });
    }
  }

  return { handle };
}

module.exports = { createPlanRoutes, guard, signalFromBody, collectSettings };
