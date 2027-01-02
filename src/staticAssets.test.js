'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('hot page sends the settings guard header when changing auto level', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'hot.html'), 'utf8');
  const onchange = html.split('\n').find(line => line.includes('l.onchange'));
  assert.ok(onchange, 'hot page has an auto-level handler');
  assert.ok(onchange.includes("'X-Nexus-Settings':'1'"));
  assert.ok(onchange.includes("method:'POST'"));
});
