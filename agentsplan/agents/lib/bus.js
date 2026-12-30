'use strict';
// Append-only event log with per-agent publish permissions.
// In one process the agent name is trusted. Across processes, give each agent its own key.
const fs = require('fs');

const PERMISSIONS = {
  'signal.raw': ['agent1', 'agent1b'],
  'signal.decision': ['agent2'],
  'trade.outcome': ['agent2'],
  'arb.opportunity': ['agent4'],
  'arb.decision': ['agent6'],
  'opinion': ['agent7b', 'agent7c'],
  'supervisor.report': ['agent3'],
};

function createBus(file) {
  const events = [];
  const seen = new Set();
  const subs = {};
  if (file && fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      const e = JSON.parse(line);
      events.push(e);
      seen.add(`${e.topic}:${e.data.id}`);
    }
  }
  return {
    on(topic, fn) { (subs[topic] = subs[topic] || []).push(fn); },
    async publish(agent, topic, data) {
      if (!(PERMISSIONS[topic] || []).includes(agent)) throw new Error(`${agent} may not publish ${topic}`);
      if (!data || !data.id) throw new Error('event needs an id');
      const key = `${topic}:${data.id}`;
      if (seen.has(key)) return false;
      const e = { at: Date.now(), agent, topic, data };
      if (file) fs.appendFileSync(file, JSON.stringify(e) + '\n');
      seen.add(key);
      events.push(e);
      for (const fn of subs[topic] || []) {
        try { await fn(data); } catch (err) { console.error(`handler failed on ${topic}: ${err.message}`); }
      }
      return true;
    },
    read: (topic) => events.filter((e) => e.topic === topic).map((e) => e.data),
  };
}
module.exports = { createBus };
