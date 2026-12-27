'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const { createLive, sign, CONFIRM } = require('./live');

const ENV = { NEXUS_LIVE: '1', NEXUS_BINANCE_KEY: 'k', NEXUS_BINANCE_SECRET: 'secret' };
const tgt = [{ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT' }];
const pairName = 'BTC/USDT:USDT';
function fakePaper(pending = [], open = []) {
  const acc = { id: 'p1', name: 'Test', targets: tgt, run: { stake: { type: 'pct', value: 10 }, leverage: 1 }, snapshot: { equity: 10000, lastBar: 1, open, pending } };
  return { acc, get: id => (id === 'p1' ? acc : null) };
}
function fakeExchange({ equity = 10000, failStop = false, positionsList = [] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url), p = u.pathname, q = Object.fromEntries(u.searchParams); calls.push({ method: init.method, p, q, headers: init.headers });
    const ok = b => ({ ok: true, status: 200, text: async () => JSON.stringify(b) });
    if (p === '/fapi/v1/exchangeInfo') return ok({ symbols: [{ symbol: 'BTCUSDT', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'MARKET_LOT_SIZE', stepSize: '0.001', minQty: '0.001' }, { filterType: 'PRICE_FILTER', tickSize: '0.1' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] }] });
    if (p === '/fapi/v2/account') return ok({ totalWalletBalance: String(equity), totalUnrealizedProfit: '0' });
    if (p === '/fapi/v2/positionRisk') return ok(positionsList);
    if (p === '/fapi/v1/order' && init.method === 'POST' && failStop && /STOP_MARKET/.test(q.type)) return { ok: false, status: 400, text: async () => JSON.stringify({ code: -2021, msg: 'Order would immediately trigger.' }) };
    return ok({ ok: true });
  };
  return { calls, fetchImpl };
}
const enter = { action: 'enter', pair: pairName, side: 'long', signalT: 1000, refPrice: 50000, formingOpen: 50000, stop: 49000, takeProfit: 52000 };
const arm = (live, over = {}) => live.arm('p1', { confirm: CONFIRM, dryRun: false, maxPositionUsd: 100, maxOpenPositions: 2, maxDailyLossPct: 3, ...over });
const mk = (paper, ex, env = ENV, now = () => 1700000000000) => createLive({ paper, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'live-')), env, fetchImpl: ex.fetchImpl, now });

test('HMAC signature matches the published Binance example vector', () => {
  const secret = 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j';
  const q = 'symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559';
  assert.equal(sign(secret, q), 'c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71');
});

test('arming needs the typed phrase, limits, and the server flag + keys for real orders', () => {
  const live = mk(fakePaper(), fakeExchange());
  assert.throws(() => live.arm('p1', { dryRun: true, maxPositionUsd: 1, maxOpenPositions: 1, maxDailyLossPct: 1 }), /Type exactly/);
  assert.throws(() => live.arm('p1', { confirm: CONFIRM, maxPositionUsd: 100, maxOpenPositions: 2 }), /limit/);
  assert.throws(() => live.arm('p1', { confirm: CONFIRM, maxPositionUsd: 100, maxOpenPositions: 2, maxDailyLossPct: 50 }), /20%/);
  const off = mk(fakePaper(), fakeExchange(), {});
  assert.throws(() => arm(off), /NEXUS_LIVE=1/);
  assert.equal(off.status().net, 'testnet');
  assert.throws(() => mk(fakePaper(), fakeExchange(), { NEXUS_LIVE: '1' }).arm('p1', { confirm: CONFIRM, dryRun: false, maxPositionUsd: 1, maxOpenPositions: 1, maxDailyLossPct: 1 }), /KEY/);
});

test('dry-run logs what it would do and sends nothing to the exchange', async () => {
  const ex = fakeExchange(), live = mk(fakePaper([enter]), ex);
  arm(live, { dryRun: true }); await live.process('p1');
  assert.equal(ex.calls.length, 0); const s = live.status();
  assert.ok(s.events.some(e => /\[dry-run\] would BUY BTCUSDT/.test(e.msg)));
  await live.process('p1'); assert.equal(live.status().events.filter(e => /would BUY/.test(e.msg)).length, 1, 'same signal is never processed twice');
});

test('real entry: signed testnet market order, then exchange-side stop and target, size capped and rounded', async () => {
  const ex = fakeExchange(), live = mk(fakePaper([enter]), ex);
  arm(live, { maxPositionUsd: 100 }); await live.process('p1');
  const orders = ex.calls.filter(c => c.p === '/fapi/v1/order');
  assert.deepEqual(orders.map(o => o.q.type), ['MARKET', 'STOP_MARKET', 'TAKE_PROFIT_MARKET']);
  assert.equal(orders[0].q.quantity, '0.002', '$100 / 50000 = 0.002 BTC, never the 10% stake of $1000');
  assert.equal(orders[1].q.closePosition, 'true'); assert.equal(orders[1].q.side, 'SELL'); assert.equal(orders[1].q.stopPrice, '49000.0');
  assert.ok(orders.every(o => o.headers['X-MBX-APIKEY'] === 'k' && /^[0-9a-f]{64}$/.test(o.q.signature)));
  assert.ok(ex.calls.every(c => !/mainnet|fapi\.binance\.com/.test(c.p)), 'testnet host is used by default');
  await live.process('p1'); assert.equal(ex.calls.filter(c => c.p === '/fapi/v1/order').length, 3, 'no duplicate entry on the next pass');
  assert.equal(live.status().positions.length, 1);
});

test('if the protective stop cannot be placed the position is closed again', async () => {
  const ex = fakeExchange({ failStop: true }), live = mk(fakePaper([enter]), ex);
  arm(live); await live.process('p1');
  const orders = ex.calls.filter(c => c.p === '/fapi/v1/order');
  assert.equal(orders.at(-1).q.reduceOnly, 'true'); assert.equal(orders.at(-1).q.side, 'SELL');
  assert.equal(live.status().positions.length, 0); assert.ok(live.status().events.some(e => /unprotected/.test(e.msg)));
});

test('entries without a stop-loss, too many positions, and non-Binance pairs are skipped', async () => {
  const ex = fakeExchange(), a = { ...enter, signalT: 1, stop: null }, b = { ...enter, signalT: 2 }, c = { ...enter, signalT: 3 }, d = { ...enter, signalT: 4, pair: 'ETH/USDT:USDT' };
  const live = mk(fakePaper([a, b, c, d]), ex); arm(live, { maxOpenPositions: 1 }); await live.process('p1');
  assert.equal(ex.calls.filter(x => x.p === '/fapi/v1/order' && x.q.type === 'MARKET').length, 1);
  assert.ok(live.status().events.some(e => /require a stop-loss/.test(e.msg)));
});

test('daily loss limit halts, cancels orders and closes positions; kill switch does the same', async () => {
  let eq = 10000; const pos = [{ symbol: 'BTCUSDT', positionAmt: '0.002', entryPrice: '50000' }];
  const calls = []; const fetchImpl = async (url, init) => { const u = new URL(url), p = u.pathname, q = Object.fromEntries(u.searchParams); calls.push({ p, q, method: init.method }); const ok = b => ({ ok: true, status: 200, text: async () => JSON.stringify(b) }); if (p === '/fapi/v2/account') return ok({ totalWalletBalance: String(eq), totalUnrealizedProfit: '0' }); if (p === '/fapi/v2/positionRisk') return ok(pos); return ok({}); };
  const live = mk(fakePaper([]), { fetchImpl }); arm(live); await live.process('p1');       // records day-start equity
  eq = 9600; await live.process('p1');                                                      // -4% > 3%
  assert.match(live.status().halted, /daily loss/); assert.ok(calls.some(c => c.method === 'DELETE' && c.p === '/fapi/v1/allOpenOrders'));
  assert.ok(calls.some(c => c.p === '/fapi/v1/order' && c.q.reduceOnly === 'true'));
  assert.equal(live.status().accounts.p1.armed, false);
  live.reset(); arm(live); const n = calls.length; await live.kill(); assert.ok(calls.length > n); assert.match(live.status().halted, /kill switch/);
});

test('a KILL file in the live folder halts at the next pass', async () => {
  const ex = fakeExchange(), paper = fakePaper([enter]), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-'));
  const live = createLive({ paper, dataDir: dir, env: ENV, fetchImpl: ex.fetchImpl, now: () => 1700000000000 }); arm(live);
  fs.writeFileSync(path.join(dir, 'live', 'KILL'), ''); await live.process('p1');
  assert.ok(live.status().halted); assert.equal(ex.calls.filter(c => c.p === '/fapi/v1/order' && c.q.type === 'MARKET' && !c.q.reduceOnly).length, 0, 'no new entries while halted');
});
