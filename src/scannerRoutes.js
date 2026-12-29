'use strict';
/**
 * scannerRoutes.js — loopback-only HTTP API for the server-side scanner.
 *
 * GET  /api/scanner/config
 * GET  /api/scanner/search?q=BTC
 * GET  /api/scanner/candles?symbol=BTCUSDT&tf=1h&limit=200
 * POST /api/scanner/add          { symbol, timeframes? }
 * POST /api/scanner/remove       { symbol }
 * POST /api/scanner/pause        { symbol, paused }
 * POST /api/scanner/timeframes   { symbol, timeframes }
 * POST /api/scanner/scan
 */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const HOST_OK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const ORIGIN_OK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const MAX_BODY = 64 * 1024;

function guard(req) {
  const peer = req.socket && req.socket.remoteAddress;
  if (!LOOPBACK.has(peer)) return 'The scanner API is only available from the computer running NEXUS.';
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.forwarded) return 'The scanner API cannot be used through a proxy.';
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

function createScannerRoutes({ scanner } = {}) {
  if (!scanner) throw new Error('createScannerRoutes needs a scanner');

  async function handle(req, res, p) {
    const denied = guard(req);
    if (denied) return send(res, 403, { error: denied });
    try {
      const m = req.method;
      const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

      if (p === '/api/scanner/config') {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        return send(res, 200, { ok: true, ...scanner.getConfig() });
      }
      if (p === '/api/scanner/search') {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        const q = u.searchParams.get('q') || '';
        const limit = Number(u.searchParams.get('limit')) || 20;
        try { return send(res, 200, { ok: true, results: await scanner.searchCoins(q, limit) }); }
        catch (e) { return send(res, 502, { ok: false, error: e.message }); }
      }
      if (p === '/api/scanner/candles') {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        const out = await scanner.candlesForSearch({
          symbol: u.searchParams.get('symbol') || '',
          tf: u.searchParams.get('tf') || '1h',
          limit: Number(u.searchParams.get('limit')) || 200,
        });
        return send(res, out.ok ? 200 : 400, out);
      }
      if (p === '/api/scanner/add') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const b = await readBody(req);
        const out = await scanner.addCoin({ symbol: b.symbol || b.sym, timeframes: b.timeframes, timeframe: b.timeframe });
        return send(res, out.ok ? 200 : 400, out);
      }
      if (p === '/api/scanner/remove') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const b = await readBody(req);
        const out = scanner.removeCoin(b.symbol);
        return send(res, out.ok ? 200 : 404, out);
      }
      if (p === '/api/scanner/pause') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const b = await readBody(req);
        const out = scanner.setPaused(b.symbol, b.paused);
        return send(res, out.ok ? 200 : 404, out);
      }
      if (p === '/api/scanner/timeframes') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const b = await readBody(req);
        const out = scanner.setTimeframes(b.symbol, b.timeframes);
        if (out.ok) await scanner.candlesForSearch({ symbol: b.symbol, tf: out.coin.timeframes[0], limit: 30 }).catch(() => {});
        return send(res, out.ok ? 200 : 400, out);
      }
      if (p === '/api/scanner/scan') {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const out = await scanner.scanOnce();
        return send(res, 200, out);
      }
      return send(res, 404, { error: 'Unknown scanner endpoint' });
    } catch (e) {
      return send(res, e && e.status ? e.status : 500, { error: (e && e.message) || 'scanner error' });
    }
  }
  return { handle };
}

module.exports = { createScannerRoutes, guard };
