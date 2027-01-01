'use strict';
/**
 * agentRoutes.js — loopback-only HTTP API for the four-agent shared record store.
 *
 * GET  /api/agents/records?kind=&state=&states=a,b&symbol=&source=&planId=&since=&limit=
 * GET  /api/agents/records/{id}
 * POST /api/agents/records                { actor, record }
 * POST /api/agents/records/{id}/advance   { actor, to, reason?, patch?, detail? }
 * POST /api/agents/records/{id}/plan      { actor }
 * POST /api/agents/records/{id}/annotate  { actor, patch }
 * GET  /api/agents/grades
 * POST /api/agents/grades                 { actor, patch }
 * GET  /api/agents/settings
 * POST /api/agents/settings               { actor, patch }
 * GET  /api/agents/proposals?state=&source=
 * POST /api/agents/proposals              { actor, proposal }
 * POST /api/agents/proposals/{id}/respond { actor, decision, note? }
 * GET  /api/agents/summary
 */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const HOST_OK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const ORIGIN_OK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const MAX_BODY = 128 * 1024;
const CODE_STATUS = {
  not_found: 404,
  forbidden_actor: 403,
  reason_required: 400,
  invalid_record: 400,
  invalid_state: 400,
  invalid_transition: 409,
  invalid_patch: 400,
  invalid_grades: 400,
  invalid_settings: 400,
  invalid_proposal: 400,
  invalid_decision: 400,
  already_decided: 409,
  not_available: 409,
  wrong_kind: 400,
  actor_required: 400,
  nothing_to_update: 400,
};

function guard(req) {
  const peer = req.socket && req.socket.remoteAddress;
  if (!LOOPBACK.has(peer)) return 'The agents API is only available from the computer running NEXUS.';
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.forwarded) return 'The agents API cannot be used through a proxy.';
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

function decodePart(raw) {
  try { return decodeURIComponent(raw); } catch (_) { return null; }
}

function createAgentRoutes({ store } = {}) {
  if (!store) throw new Error('createAgentRoutes needs an agent record store');

  function result(res, out) {
    if (out && out.ok) return send(res, 200, out);
    const code = (out && out.code) || 'error';
    return send(res, CODE_STATUS[code] || 400, out || { ok: false, error: 'request failed' });
  }

  async function handle(req, res, p) {
    const denied = guard(req);
    if (denied) return send(res, 403, { error: denied });
    try {
      const m = req.method;
      const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

      if (p === '/api/agents/summary') {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        return send(res, 200, {
          ok: true,
          counts: store.counts(),
          settings: store.getSettings(),
          grades: store.getGrades(),
          pendingProposals: store.listProposals({ state: 'PENDING' }).length,
          serverTime: Date.now(),
        });
      }

      if (p === '/api/agents/records') {
        if (m === 'GET') {
          const statesRaw = u.searchParams.get('states');
          const filter = {
            kind: u.searchParams.get('kind') || undefined,
            state: u.searchParams.get('state') || undefined,
            states: statesRaw ? statesRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined,
            symbol: u.searchParams.get('symbol') || undefined,
            source: u.searchParams.get('source') || undefined,
            planId: u.searchParams.get('planId') || undefined,
            since: u.searchParams.get('since') || undefined,
            limit: u.searchParams.get('limit') || undefined,
          };
          return send(res, 200, { ok: true, records: store.list(filter), serverTime: Date.now() });
        }
        if (m === 'POST') {
          const body = await readBody(req);
          const out = store.create(body.actor, body.record);
          return result(res, out);
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      let mm = /^\/api\/agents\/records\/([^/]+)$/.exec(p);
      if (mm) {
        if (m !== 'GET') return send(res, 405, { error: 'Method not allowed' });
        const id = decodePart(mm[1]);
        if (!id) return send(res, 400, { error: 'Invalid record id' });
        const record = store.get(id);
        if (!record) return send(res, 404, { ok: false, code: 'not_found', error: 'record not found' });
        return send(res, 200, { ok: true, record });
      }

      mm = /^\/api\/agents\/records\/([^/]+)\/advance$/.exec(p);
      if (mm) {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const id = decodePart(mm[1]);
        if (!id) return send(res, 400, { error: 'Invalid record id' });
        const body = await readBody(req);
        const out = store.advance(body.actor, id, body.to, {
          reason: body.reason,
          patch: body.patch,
          detail: body.detail,
        });
        return result(res, out);
      }

      mm = /^\/api\/agents\/records\/([^/]+)\/plan$/.exec(p);
      if (mm) {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const id = decodePart(mm[1]);
        if (!id) return send(res, 400, { error: 'Invalid record id' });
        const body = await readBody(req);
        return result(res, store.requestPlan(body.actor, id));
      }

      mm = /^\/api\/agents\/records\/([^/]+)\/annotate$/.exec(p);
      if (mm) {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const id = decodePart(mm[1]);
        if (!id) return send(res, 400, { error: 'Invalid record id' });
        const body = await readBody(req);
        return result(res, store.annotate(body.actor, id, body.patch));
      }

      if (p === '/api/agents/grades') {
        if (m === 'GET') return send(res, 200, { ok: true, grades: store.getGrades() });
        if (m === 'POST') {
          const body = await readBody(req);
          return result(res, store.setGrades(body.actor, body.patch || body.grades));
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      if (p === '/api/agents/settings') {
        if (m === 'GET') return send(res, 200, { ok: true, settings: store.getSettings() });
        if (m === 'POST') {
          const body = await readBody(req);
          return result(res, store.patchSettings(body.actor, body.patch || body.settings));
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      if (p === '/api/agents/proposals') {
        if (m === 'GET') {
          return send(res, 200, {
            ok: true,
            proposals: store.listProposals({
              state: u.searchParams.get('state') || undefined,
              source: u.searchParams.get('source') || undefined,
              setup: u.searchParams.get('setup') || undefined,
              limit: u.searchParams.get('limit') || undefined,
            }),
          });
        }
        if (m === 'POST') {
          const body = await readBody(req);
          return result(res, store.createProposal(body.actor, body.proposal));
        }
        return send(res, 405, { error: 'Method not allowed' });
      }

      mm = /^\/api\/agents\/proposals\/([^/]+)\/respond$/.exec(p);
      if (mm) {
        if (m !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const id = decodePart(mm[1]);
        if (!id) return send(res, 400, { error: 'Invalid proposal id' });
        const body = await readBody(req);
        return result(res, store.respondProposal(body.actor, id, body.decision, body.note));
      }

      return send(res, 404, { error: 'Unknown agents endpoint' });
    } catch (e) {
      return send(res, e && e.status ? e.status : 500, { error: (e && e.message) || 'agents error' });
    }
  }

  return { handle };
}

module.exports = { createAgentRoutes, guard };
