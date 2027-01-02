'use strict';
const test = require('node:test'), assert = require('node:assert');
const os = require('os'), fs = require('fs'), path = require('path');
const { createAutoSettings } = require('./autoSettings');
test('settings persist and reject unknown values', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'auto-')), 'auto.json');
  createAutoSettings(file).set({ level: 'cards', sources: ['arbitrage', 'trade-signals'] });
  const s = createAutoSettings(file);
  s.set({ level: 'yolo' });
  assert.strictEqual(s.get().level, 'cards');
  assert.deepStrictEqual(s.get().sources, ['trade-signals']);
});
