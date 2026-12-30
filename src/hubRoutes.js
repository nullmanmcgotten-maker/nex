'use strict';
/**
 * hubRoutes.js — loopback-only HTTP API for the signal hub.
 *
 * GET  /api/hub/signals?limit=&since=&source=&type=&symbol=
 * GET  /api/hub/settings
 * POST /api/hub/settings               { cooldownMs?, sources: { cat: { inApp, browserPush, telegram } } }
 * POST /api/hub/publish                (ingest one record; also used by external local sources)
 * POST /api/hub/test                   (publish a sample record through the normal fan-out)
 * GET  /api/hub/telegram-rejects       (review list of gate-rejected Telegram calls)
 */
const fs = require('fs');
const { SOURCE_CATEGORIES, SOURCE_LABELS } = require('./signalHub');

function readRejects(file, limit = 100) {
  if (!file) return [];
  let lines;
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch (_) { return []; }
  const rows = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') rows.push(row);
    } catch (_) { /* skip partial/corrupt line */ }
  }
  return rows.slice(-limit).reverse();
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const HOST_OK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const ORIGIN_OK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const MAX_BODY = 64 * 1024;

function guard(req) {
  const peer = req.socket && req.socket.remoteAddress;
  if (!LOOPBACK.has(peer)) return 'The signal hub API is only available from the computer running NEXUS.';
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.forwarded) return 'The signal hub API cannot be used through a proxy.';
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

function createHubRoutes({ hub, rejectsFile } = {}) {
  if (!hub) throw new Error('createHubRoutes needs a hub');

  async function handle(req, res, p) {
    const denied = guard(req);
    if (denied) return send(res, 403, { error: denied });
    try {
      const m = req.method;
      const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

      if (p === '/api/hub/signals') {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        const signals = hub.list({
          limit: u.searchParams.get('limit'),
          since: u.searchParams.get('since'),
          source: u.searchParams.get('source'),
          type: u.searchParams.get('type'),
          symbol: u.searchParams.get('symbol'),
        });
        return send(res, 200, { ok: true, signals, serverTime: Date.now() });
      }

      if (p === '/api/hub/telegram-rejects') {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        const limit = Math.min(Math.max(Number(u.searchParams.get('limit')) || 100, 1), 500);
        const since = Number(u.searchParams.get('since'));
        let rejects = readRejects(rejectsFile, 500);
        if (Number.isFinite(since) && since > 0) rejects = rejects.filter(r => Number(r.at) > since);
        return send(res, 200, { ok: true, rejects: rejects.slice(0, limit), serverTime: Date.now() });
      }

      if (p === '/api/hub/settings') {
        if (m === 'GET') {
          return send(res, 200, {
            ok: true,
            settings: hub.settings(),
            categories: SOURCE_CATEGORIES.map(id => ({ id, label: SOURCE_LABELS[id] || id })),
          });
        }
        if (m === 'POST') {
          const b = await readBody(req);
          const settings = hub.updateSettings(b);
          return send(res, 200, { ok: true, settings });
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      if (p === '/api/hub/publish') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const body = await readBody(req);
        const list = Array.isArray(body.records) ? body.records : [body.record || body];
        if (!list.length || list.length > 50) return send(res, 400, { error: 'Provide 1–50 records' });
        const results = [];
        for (const rec of list) results.push(await hub.publish(rec));
        return send(res, 200, { ok: true, results });
      }

      if (p === '/api/hub/test') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const body = await readBody(req);
        const cat = SOURCE_CATEGORIES.includes(body.source) ? body.source : 'trade-signals';
        const now = Date.now();
        const rec = {
          id: `test:${cat}:${now.toString(36)}:${Math.random().toString(36).slice(2, 8)}`,
          type: body.type === 'arbitrage' ? 'arbitrage' : 'signal',
          source: body.source && String(body.source).trim() ? String(body.source).trim() : cat,
          sourceLabel: 'Test notification',
          symbol: String(body.symbol || 'ARBUSDT').toUpperCase(),
          side: body.side || 'short',
          timeframe: body.timeframe || '1h',
          reasons: ['Test signal from the NEXUS signal hub'],
          price: body.price != null ? String(body.price) : '0.8000',
          createdAt: now,
          expiresAt: now + 15 * 60 * 1000,
        };
        const out = await hub.publish(rec);
        return send(res, 200, { ok: out.accepted, ...out });
      }

      return send(res, 404, { error: 'Unknown signal hub endpoint' });
    } catch (e) {
      return send(res, e && e.status ? e.status : 500, { error: (e && e.message) || 'hub error' });
    }
  }

  return { handle };
}

module.exports = { createHubRoutes, guard, readRejects };
