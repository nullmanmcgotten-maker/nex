'use strict';
// Agent 6: shadow only. Live needs two connected venues and a two-leg executor in the engine.
function createAgent6(bus, { mode = 'shadow' } = {}) {
  if (mode !== 'shadow') throw new Error('arbitrage execution is not built: shadow only');
  bus.on('arb.opportunity', (o) =>
    bus.publish('agent6', 'arb.decision', { id: o.id, action: 'shadow', netPct: o.netPct }));
}
module.exports = { createAgent6 };
