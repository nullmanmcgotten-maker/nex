'use strict';
// Agent 3: reports and proposes. It never changes settings or places orders.
const { gradeOf } = require('./lib/confidence');

function createAgent3(bus) {
  return {
    async review(id) {
      const rejected = {};
      for (const d of bus.read('signal.decision')) {
        if (d.action !== 'submitted') rejected[d.detail] = (rejected[d.detail] || 0) + 1;
      }
      const outcomes = bus.read('trade.outcome');
      const pairs = [...new Set(outcomes.map((o) => JSON.stringify([o.source, o.setup])))];
      const sources = pairs.map((p) => {
        const [source, setup] = JSON.parse(p);
        const g = gradeOf(outcomes, source, setup);
        const unfilled = outcomes.filter((o) => o.source === source && o.setup === setup &&
          (o.exit === 'unfilled' || o.filled === false)).length;
        // Manual review only: nothing here promotes a source to auto.
        const proposal = g.n >= 30 && g.mean <= 0 ? 'move to shadow' : g.grade === 'A' ? 'eligible for manual review (never auto)' : 'keep';
        return { source, setup, ...g, unfilled, proposal };
      });
      const report = { id, rejected, sources };
      await bus.publish('agent3', 'supervisor.report', report);
      return report;
    },
  };
}
module.exports = { createAgent3 };
