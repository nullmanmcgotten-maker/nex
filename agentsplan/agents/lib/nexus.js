'use strict';
// Client for the local NEXUS server. Loopback only: every call goes to the
// machine running NEXUS and the shared local secret never leaves it.
function createNexus(base = process.env.NEXUS_URL || 'http://127.0.0.1:3000', fetchImpl = fetch) {
  async function request(method, path, body) {
    const init = {
      method,
      signal: AbortSignal.timeout(20_000),
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-Nexus-Settings': '1' },
    };
    if (method !== 'GET') init.body = JSON.stringify(body || {});
    const res = await fetchImpl(base + path, init);
    let json = null;
    try { json = await res.json(); } catch (_) {}
    if (!res.ok) {
      const err = new Error((json && (json.error || json.code)) || `NEXUS HTTP ${res.status}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }
  const enc = encodeURIComponent;
  const qs = (obj) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(obj || {})) {
      if (v !== undefined && v !== null && v !== '') p.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    const s = p.toString();
    return s ? `?${s}` : '';
  };
  // Agent record APIs return { ok:false, code, error } with HTTP 4xx; callers
  // usually want the body, so this wrapper swallows non-2xx into the body shape.
  async function requestSoft(method, path, body) {
    try { return await request(method, path, body); }
    catch (e) { return e.body && typeof e.body === 'object' ? e.body : { ok: false, code: 'nexus_error', error: e.message }; }
  }
  return {
    signals: (since) => request('GET', `/api/hub/signals?limit=500&since=${enc(since || 0)}`),
    hubSettings: () => request('GET', '/api/hub/settings'),
    scannerConfig: () => request('GET', '/api/scanner/config'),
    tradeGuard: (at) => request('GET', `/api/reminders/guard${qs({ at })}`),
    plans: (filter = {}) => request('GET', `/api/plans${qs(filter)}`),
    pendingPlans: () => request('GET', '/api/plans?status=pending&limit=100'),
    getPlan: (id) => requestSoft('GET', `/api/plans/${enc(id)}`),
    patchPlan: (id, patch, settings = {}) => requestSoft('PATCH', `/api/plans/${enc(id)}`, { patch, settings }),
    refreshPreview: (id) => requestSoft('POST', `/api/plans/${enc(id)}/preview`, {}),
    approve: (id, opts = {}) => requestSoft('POST', `/api/plans/${enc(id)}/approve`, opts),
    reject: (id, opts = {}) => requestSoft('POST', `/api/plans/${enc(id)}/reject`, opts),
    createPlan: (body) => requestSoft('POST', '/api/plans', body),
    engineStatus: () => requestSoft('GET', '/api/engine/status'),
    engineModes: () => requestSoft('GET', '/api/engine/modes'),
    setMode: (source, mode, reason) => requestSoft('POST', '/api/engine/modes', { source, mode, reason }),
    kill: (reason) => requestSoft('POST', '/api/engine/kill', { reason }),
    close: (symbol, reason) => requestSoft('POST', '/api/engine/close', { symbol, reason }),
    resume: (reason) => requestSoft('POST', '/api/engine/resume', { reason }),
    candles: (symbol, tf = '1h', limit = 200) => requestSoft('GET', `/api/scanner/candles${qs({ symbol, tf, limit })}`),
    // Shared agent records
    agentRecords: (filter = {}) => requestSoft('GET', `/api/agents/records${qs(filter)}`),
    getAgentRecord: (id) => requestSoft('GET', `/api/agents/records/${enc(id)}`),
    createAgentRecord: (actor, record) => requestSoft('POST', '/api/agents/records', { actor, record }),
    advanceRecord: (actor, id, to, opts = {}) => requestSoft('POST', `/api/agents/records/${enc(id)}/advance`, { actor, to, ...opts }),
    requestPlan: (actor, id) => requestSoft('POST', `/api/agents/records/${enc(id)}/plan`, { actor }),
    annotateRecord: (actor, id, patch) => requestSoft('POST', `/api/agents/records/${enc(id)}/annotate`, { actor, patch }),
    getGrades: () => requestSoft('GET', '/api/agents/grades'),
    setGrades: (actor, patch) => requestSoft('POST', '/api/agents/grades', { actor, patch }),
    getSettings: () => requestSoft('GET', '/api/agents/settings'),
    patchSettings: (actor, patch) => requestSoft('POST', '/api/agents/settings', { actor, patch }),
    listProposals: (filter = {}) => requestSoft('GET', `/api/agents/proposals${qs(filter)}`),
    createProposal: (actor, proposal) => requestSoft('POST', '/api/agents/proposals', { actor, proposal }),
    respondProposal: (actor, id, decision, note) => requestSoft('POST', `/api/agents/proposals/${enc(id)}/respond`, { actor, decision, note }),
    agentSummary: () => requestSoft('GET', '/api/agents/summary'),
    _request: request,
  };
}
module.exports = { createNexus };
