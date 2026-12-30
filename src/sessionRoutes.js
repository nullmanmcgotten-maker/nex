'use strict';
/**
 * sessionRoutes.js — loopback-only HTTP API for timed strategy sessions (Phase 5).
 *
 * GET    /api/sessions                 list sessions (status/mode filters)
 * POST   /api/sessions                 create + start a session
 * GET    /api/sessions/eligibility     ?strategy=  auto-mode eligibility check
 * GET    /api/sessions/{id}            one session with live stats
 * POST   /api/sessions/{id}/pause      pause (saves time left)
 * POST   /api/sessions/{id}/resume     resume / Start
 * POST   /api/sessions/{id}/start      alias for resume
 * POST   /api/sessions/{id}/stop       stop (body.closeAll=true closes paper trades)
 * POST   /api/sessions/{id}/close-all  stop + close all
 * POST   /api/sessions/{id}/tick       force a tick (tests/manual refresh)
 */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const HOST_OK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const ORIGIN_OK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const MAX_BODY = 128 * 1024;

function guard(req) {
  const peer = req.socket && req.socket.remoteAddress;
  if (!LOOPBACK.has(peer)) return 'The session API is only available from the computer running NEXUS.';
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.forwarded) return 'The session API cannot be used through a proxy.';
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

function decodeId(raw) {
  try { return decodeURIComponent(raw); } catch (_) { return null; }
}

function errorStatus(result) {
  const code = result && result.code;
  if (code === 'not_found') return 404;
  if (code === 'auto_not_eligible') return 403;
  if (code === 'ended' || code === 'paused' || code === 'duplicate_signal' || code === 'symbol_busy' || code === 'cooldown' || code === 'max_trades' || code === 'high_impact_event' || code === 'arbitrage') return 409;
  if (code === 'plans_unavailable' || code === 'engine_not_configured' || code === 'engine_offline') return 503;
  return 400;
}

function createSessionRoutes({ sessions, log } = {}) {
  if (!sessions) throw new Error('createSessionRoutes needs sessions');

  async function handle(req, res, p) {
    const denied = guard(req);
    if (denied) return send(res, 403, { error: denied });
    try {
      const m = req.method;
      const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const sub = p.startsWith('/api/sessions/') ? p.slice('/api/sessions/'.length) : '';

      if (p === '/api/sessions') {
        if (m === 'GET') {
          const list = sessions.list({
            status: u.searchParams.get('status') || undefined,
            mode: u.searchParams.get('mode') || undefined,
          });
          return send(res, 200, { ok: true, sessions: list, serverTime: Date.now() });
        }
        if (m === 'POST') {
          const body = await readBody(req);
          const out = await sessions.create(body);
          return send(res, out.ok ? 200 : errorStatus(out), out);
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      if (p === '/api/sessions/eligibility') {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        const strategy = u.searchParams.get('strategy') || '';
        if (!strategy) return send(res, 400, { error: 'strategy is required' });
        const out = await sessions.eligibilityFor(strategy);
        return send(res, 200, {
          ok: true, strategy, eligible: out && out.ok === true,
          reason: (out && out.reason) || null,
          strategyId: (out && out.strategyId) || null,
          backtest: (out && out.backtest) || null,
          paper: (out && out.paper) || null,
        });
      }

      if (sub) {
        const parts = sub.split('/').filter(Boolean).map(decodeId);
        if (!parts[0]) return send(res, 404, { error: 'Unknown session endpoint' });
        const id = parts[0];
        if (parts.length === 1) {
          if (m === 'GET') {
            const s = sessions.get(id);
            if (!s) return send(res, 404, { error: 'session not found' });
            return send(res, 200, { ok: true, session: s });
          }
          return send(res, 405, { error: 'Method not allowed' });
        }
        if (parts.length === 2) {
          const action = parts[1];
          if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
          const body = await readBody(req);
          if (action === 'pause') {
            const out = sessions.pause(id);
            return send(res, out.ok ? 200 : errorStatus(out), out);
          }
          if (action === 'resume' || action === 'start') {
            const out = sessions.resume(id);
            return send(res, out.ok ? 200 : errorStatus(out), out);
          }
          if (action === 'stop') {
            const out = await sessions.stop(id, { closeAll: body.closeAll === true, reason: body.reason });
            return send(res, out.ok ? 200 : errorStatus(out), out);
          }
          if (action === 'close-all') {
            const out = await sessions.stop(id, { closeAll: true, reason: body.reason || 'stopped_close_all' });
            return send(res, out.ok ? 200 : errorStatus(out), out);
          }
          if (action === 'tick') {
            const s = await sessions.tickSession(id, Number.isFinite(Number(body.now)) ? { now: Number(body.now) } : {});
            if (!s) return send(res, 404, { error: 'session not found' });
            return send(res, 200, { ok: true, session: s });
          }
        }
      }
      return send(res, 404, { error: 'Unknown session endpoint' });
    } catch (e) {
      if (log) log('warn', 'session route error', { err: e && e.message });
      return send(res, e && e.status ? e.status : 500, { error: (e && e.message) || 'session error' });
    }
  }

  return { handle };
}

module.exports = { createSessionRoutes, guard };
