'use strict';
// Agent 1B: receives parsed calls from the Python listener (signal-bot/). Raw text stays there.
function createAgent1b(bus) {
  return {
    emit(c) {
      const id = `tg:${c.chatId}:${c.messageId}:${c.revision || 0}`;
      const { symbol, side, entry, stop, targets, expiresAt } = c;
      return bus.publish('agent1b', 'signal.raw',
        { id, source: `telegram:${c.chatId}`, setup: 'call', market: 'perp', symbol, side, entry, stop, targets, expiresAt });
    },
  };
}
module.exports = { createAgent1b };
