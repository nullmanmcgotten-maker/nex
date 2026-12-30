'use strict';
// Agent 1: turns NEXUS scanner, pattern and bias results into raw signals.
// Wire emit() to scanner.js / perpSignals.js, and add entry/stop/targets with entryPlanner.js.
function createAgent1(bus) {
  return {
    emit(s) {
      const setup = s.setup || 'unknown';
      // One id per setup per candle: a different setup, side or timeframe is never swallowed.
      const id = `nexus:${s.symbol}:${s.timeframe}:${setup}:${s.side}:${s.candleTime}`;
      return bus.publish('agent1', 'signal.raw', { ...s, id, setup, source: s.source || 'nexus', market: 'perp' });
    },
  };
}
module.exports = { createAgent1 };
