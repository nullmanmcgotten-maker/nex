'use strict';
// Agent 7: asks online AI models ("judges") for opinions. No votes, no decisions, no orders.
// models: [{ name, ask: async (prompt) => string }]
function createRouter(models, { timeoutMs = 20000 } = {}) {
  const withTimeout = (promise) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), timeoutMs);
    promise.then(resolve, reject).finally(() => clearTimeout(t));
  });
  return {
    ask: (prompt) => Promise.all(models.map(async (m) => {
      try { return { model: m.name, text: String(await withTimeout(m.ask(prompt))).slice(0, 2000) }; }
      catch (e) { return { model: m.name, error: e.message }; }
    })),
  };
}
module.exports = { createRouter };
