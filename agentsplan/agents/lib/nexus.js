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
  const enc = encodeURIComponent;
  return {
    signals: since => request('GET', `/api/hub/signals?limit=500&since=${since}`),
    pendingPlans: () => request('GET', '/api/plans?status=pending&limit=100'),
    getPlan: id => request('GET', `/api/plans/${enc(id)}`),
    patchPlan: (id, patch, settings = {}) => request('PATCH', `/api/plans/${enc(id)}`, { patch, settings }),
    refreshPreview: id => request('POST', `/api/plans/${enc(id)}/preview`, {}),
    approve: (id, opts = {}) => request('POST', `/api/plans/${enc(id)}/approve`, opts),
    reject: (id, opts = {}) => request('POST', `/api/plans/${enc(id)}/reject`, opts),
    createPlan: body => request('POST', '/api/plans', body),
    engineStatus: () => request('GET', '/api/engine/status'),
    previewAgentSignal: signal => request('POST', '/api/engine/agent-preview', { signal }),
    kill: () => request('POST', '/api/engine/kill', {}),
    candles: (symbol, tf = '1h', limit = 200) => request('GET', `/api/scanner/candles?symbol=${enc(symbol)}&tf=${enc(tf)}&limit=${enc(limit)}`),
    remindersNotifications: limit => request('GET', `/api/reminders/notifications?limit=${enc(limit || 50)}`),
    reminderAck: (id, channel = 'telegram') => request('POST', `/api/reminders/notifications/${enc(id)}/delivered`, { channel }),
  };
}
module.exports = { createNexus };
