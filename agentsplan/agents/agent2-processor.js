'use strict';
// Agent 2: the only agent that hands signals to the engine. Perps only.
// The engine still decides mode, size and risk. Never give this agent the manual key.
const { signalProblems } = require('./lib/contracts');
const { gradeOf } = require('./lib/confidence');

function createAgent2(bus, engine, { isHalted = () => false } = {}) {
  bus.on('signal.raw', async (s) => {
    const problems = signalProblems(s);
    const { grade, n } = gradeOf(bus.read('trade.outcome'), s.source, s.setup);
    let action = 'rejected';
    let detail = problems.join(',');
    if (!problems.length && isHalted()) detail = 'halted';
    else if (!problems.length) {
      try {
        const res = await engine.submit(s);
        if (res && res.ok === false) {
          action = 'rejected';
          detail = `engine:${res.code || res.reason || 'rejected'}`;
        } else {
          action = 'submitted';
          detail = res && res.mode ? `preview ${res.mode}${res.will_send === false ? ' (no order)' : ''}` : ((res && res.status) || '');
        }
      } catch (e) {
        action = 'error'; // Unknown result: resend only with the same id.
        detail = e.message;
      }
    }
    // Every signal gets a record, so a miss can always be explained.
    await bus.publish('agent2', 'signal.decision', { id: s.id, source: s.source, setup: s.setup, grade, n, action, detail });
  });
  return {
    /** Call when the engine or shadow book closes a trade. r is the result in R after costs. */
    recordOutcome: (o) => bus.publish('agent2', 'trade.outcome', o),
  };
}
module.exports = { createAgent2 };
