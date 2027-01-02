'use strict';
// "Why not traded": one JSON line per signal stage.
const fs = require('fs'), path = require('path');
function createDecisionLog(file) {
  return {
    record(row) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, JSON.stringify({ ts: Date.now(), ...row }) + '\n');
      } catch (_) { /* logging must never block trading */ }
    },
    list(limit = 200) {
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return []; }
      return text.split('\n').filter(Boolean).slice(-limit).flatMap(l => { try { return [JSON.parse(l)]; } catch (_) { return []; } });
    },
    funnel() {
      const out = {};
      for (const r of this.list(5000)) {
        const k = `${r.stage}:${r.result}${r.code ? ':' + r.code : ''}`;
        out[k] = (out[k] || 0) + 1;
      }
      return out;
    },
  };
}
module.exports = { createDecisionLog };
