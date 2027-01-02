'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

test('index.html wires the header strip, trading tabs, panels and script order', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(html, /id="nexusHeaderStatus"/);
  for (const tab of ['autotrade', 'positions', 'hotcoins', 'marketdata', 'orderflow', 'coin', 'performance', 'health']) {
    assert.match(html, new RegExp(`data-tab="${tab}"`), `nav tab ${tab}`);
    assert.match(html, new RegExp(`id="tab-${tab}"`), `panel ${tab}`);
  }
  assert.ok(!html.includes('/hot.html'), 'legacy hot.html nav link removed');
  const tcIdx = html.indexOf('src="src/tradingConsole.js"');
  const mainIdx = html.indexOf('src="src/main.js"');
  assert.ok(tcIdx > 0 && mainIdx > tcIdx, 'tradingConsole.js loads before main.js');
});

test('trading console header shows live mode colour and preserves tab guide on render', async () => {
  const listeners = { click: [], change: [] };
  const guide = { className: 'tab-guide' };
  const autoRoot = {
    _html: '',
    insertedGuide: null,
    querySelector(sel) { return sel === ':scope > .tab-guide' ? guide : null; },
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = v; },
    firstChild: null,
    insertBefore(node) { this.insertedGuide = node; },
  };
  const classSet = new Set();
  const host = {
    innerHTML: '', dataset: {},
    classList: { toggle(name, on) { if (on) classSet.add(name); else classSet.delete(name); }, contains(n) { return classSet.has(n); } },
  };
  const byId = { nexusHeaderStatus: host, 'tab-autotrade': autoRoot };
  let engineMode = 'MAINNET';
  const fetch = async (url) => {
    const u = String(url);
    let body = {};
    if (u === '/api/engine/status') body = { online: true, status: { mode: engineMode, halted: false, equity: '123.45', account_currency: 'USDT' } };
    else if (u === '/api/auto/status') body = {
      level: 'auto', overallEffective: 'auto', engineOnline: true, engineMode, halted: false,
      sources: [{ source: 'signal-scanner', nodeLevel: 'auto', engineMode: 'auto', effective: 'auto' }],
      perSource: {}, limits: { maxOpen: 1, maxSameDirection: 1 },
      configuredSources: ['signal-scanner'], configuredTimeframes: ['5m'], minVolumeRatio: 1.5,
      settingsSources: ['signal-scanner'], settingsTimeframes: ['5m'],
    };
    else if (u.startsWith('/api/auto/funnel')) body = { counts: { 'received:ok:': 1 } };
    else if (u.startsWith('/api/auto/decisions')) body = { rows: [{ ts: 1, symbol: 'BTCUSDT', source: 'signal-scanner', stage: 'received', result: 'ok', code: 'ok', message: 'accepted' }] };
    return { ok: true, status: 200, json: async () => body };
  };
  const document = {
    getElementById: id => byId[id] || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => { (listeners[ev] || (listeners[ev] = [])).push(fn); },
  };
  const window = { addEventListener() {} };
  const sandbox = {
    window, document, fetch, console,
    AbortSignal: undefined, Chart: undefined,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'tradingConsole.js'), 'utf8'), sandbox, { filename: 'tradingConsole.js' });

  await window.refreshTradingHeader();
  assert.equal(host.dataset.mode, 'MAINNET');
  assert.equal(classSet.has('is-live'), true, 'live header gets is-live class');
  assert.match(host.innerHTML, /MAINNET/);
  assert.match(host.innerHTML, /AUTO auto/);
  assert.match(host.innerHTML, /123\.45 USDT/);
  assert.match(host.innerHTML, /data-tc-act="kill"/);

  window.renderTradingScreen('autotrade');
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.match(autoRoot.innerHTML, /Auto Trade/);
  assert.match(autoRoot.innerHTML, /signal-scanner/);
  assert.equal(autoRoot.insertedGuide, guide, 'tab guide kept across setPanel re-renders');

  engineMode = 'TESTNET';
  await window.refreshTradingHeader();
  assert.equal(classSet.has('is-live'), false, 'testnet header is not live-coloured');
  assert.match(host.innerHTML, /TESTNET/);
});
