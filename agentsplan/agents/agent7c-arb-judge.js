'use strict';
// Agent 7C: opinions on arbitrage only.
function createAgent7c(bus, router) {
  return {
    async opine(o) {
      const view = { symbol: o.symbol, buy: o.buy, sell: o.sell, netPct: o.netPct };
      const answers = await router.ask(`What could stop this arbitrage from working?\n${JSON.stringify(view)}`);
      await bus.publish('agent7c', 'opinion', { id: `arb:${o.id}`, answers });
      return answers;
    },
  };
}
module.exports = { createAgent7c };
