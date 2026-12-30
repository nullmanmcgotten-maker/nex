'use strict';
// Agent 4: finds price gaps that remain after costs.
function createAgent4(bus, { minNetPct = 0.15, feePct = 0.05, slippagePct = 0.05 } = {}) {
  // Four fills (open and close on both venues), each with fee and slippage.
  const costPct = 4 * (feePct + slippagePct);
  return {
    async check({ id, symbol, buy, sell }) {
      const grossPct = ((sell.price - buy.price) / buy.price) * 100;
      const netPct = grossPct - costPct;
      if (!(netPct >= minNetPct)) return null;
      const opp = { id, symbol, buy, sell, grossPct, netPct };
      await bus.publish('agent4', 'arb.opportunity', opp);
      return opp;
    },
  };
}
module.exports = { createAgent4 };
