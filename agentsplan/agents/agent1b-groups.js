'use strict';
// Agent 1B: receives parsed calls from the Python listener (signal-bot/). Raw text stays there.
function createAgent1b(bus) {
  return {
    emit(c) {
      const id = `tg:${c.chatId}:${c.messageId}:${c.revision || 0}`;
      const { symbol, side, entry, stop, targets, expiresAt } = c;
      const extra = {};
      for (const k of ['entryType', 'exitPlan', 'takeProfit', 'split', 'trailEnabled', 'trailMode', 'atr', 'feeRate', 'slippageRate']) {
        if (c[k] !== undefined) extra[k] = c[k];
      }
      return bus.publish('agent1b', 'signal.raw',
        { id, source: `telegram:${c.chatId}`, setup: 'call', market: 'perp', symbol, side, entry, stop, targets, expiresAt, ...extra });
    },
  };
}
module.exports = { createAgent1b };
