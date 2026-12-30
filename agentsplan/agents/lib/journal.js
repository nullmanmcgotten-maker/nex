'use strict';
// Append-only record of every signal and what was done with it. Nothing is dropped without a line here.
const fs = require('fs');
const path = require('path');
function createJournal(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rows = [];
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      try { if (line) rows.push(JSON.parse(line)); } catch (_) { /* half-written line */ }
    }
  }
  const done = new Set(rows.map(r => r.id));
  return {
    rows,
    has: id => done.has(id),
    add(row) { fs.appendFileSync(file, JSON.stringify(row) + '\n'); rows.push(row); done.add(row.id); },
  };
}
module.exports = { createJournal };
