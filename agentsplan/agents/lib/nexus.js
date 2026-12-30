'use strict';
// Client for the local NEXUS app. It must run on the same machine: the API accepts loopback only.
function createNexus(base = 'http://127.0.0.1:3000', fetchImpl = fetch) {
  async function request(method, path, body) {
    const res = await fetchImpl(base + path, {
      method, signal: AbortSignal.timeout(15_000),
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-Nexus-Settings': '1' },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
    });
    return res.json();
  }
  return {
    signals: since => request('GET', `/api/hub/signals?limit=500&since=${since}`),
    pendingPlans: () => request('GET', '/api/plans?status=pending&limit=100'),
    approve: id => request('POST', `/api/plans/${encodeURIComponent(id)}/approve`),
    reject: id => request('POST', `/api/plans/${encodeURIComponent(id)}/reject`),
    engineStatus: () => request('GET', '/api/engine/status'),
    kill: () => request('POST', '/api/engine/kill'),
  };
}
module.exports = { createNexus };
