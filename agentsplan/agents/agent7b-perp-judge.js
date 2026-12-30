'use strict';
// Agent 7B: opinions on perp signals, plus the weekly trade review.
// Only structured fields go to the models. Raw group text could carry instructions.
const pick = (s) => ({ symbol: s.symbol, side: s.side, entry: s.entry, stop: s.stop, targets: s.targets, setup: s.setup });

function createAgent7b(bus, router) {
  return {
    async opine(signal) {
      const answers = await router.ask(
        `Give an opinion on this perp signal. Say support, caution or oppose, with reasons.\n${JSON.stringify(pick(signal))}`);
      await bus.publish('agent7b', 'opinion', { id: signal.id, answers });
      return answers;
    },
    async weekly(weekId, outcomes) {
      // Numbers are computed here; the models only comment on them.
      const total = outcomes.reduce((a, o) => a + o.r, 0);
      const stats = { trades: outcomes.length, wins: outcomes.filter((o) => o.r > 0).length, totalR: total };
      const rows = outcomes.map((o) => ({ source: o.source, setup: o.setup, r: o.r, exit: o.exit }));
      const answers = await router.ask(
        `Review this week: what gave wins, what went wrong.\n${JSON.stringify({ stats, rows })}`);
      await bus.publish('agent7b', 'opinion', { id: `weekly:${weekId}`, stats, answers });
      return { stats, answers };
    },
  };
}
module.exports = { createAgent7b };
