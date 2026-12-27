'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  decStr, normalizeSymbol, resolveVenueSymbol, paperSignalToEngine, taSignalToEngine, createEngineBridge,
} = require('./engineBridge');
const { EngineHttpError, EngineUnavailableError } = require('./engineClient');

test('decStr produces plain decimal strings, never exponent notation', () => {
  assert.equal(decStr(65000), '65000');
  assert.equal(decStr(65000.5), '65000.5');
  assert.equal(decStr(' 65000.500 '), '65000.5');
  assert.equal(decStr(1.085), '1.085');
  assert.equal(decStr(1e-7), '0.0000001');
  assert.equal(decStr(0), '0');
  assert.equal(decStr(-0), '0');
  assert.equal(decStr(NaN), null);
  assert.equal(decStr(''), null);
  assert.equal(decStr('abc'), null);
  assert.equal(decStr(null), null);
});

test('normalizeSymbol maps perp and OANDA symbols', () => {
  assert.equal(normalizeSymbol('binance-perp', 'BTC/USDT:USDT'), 'BTCUSDT');
  assert.equal(normalizeSymbol('binance-perp', 'ethusdt'), 'ETHUSDT');
  assert.equal(normalizeSymbol('binance-perp', ''), '');
  assert.equal(normalizeSymbol('oanda', 'EUR/USD'), 'EUR_USD');
  assert.equal(normalizeSymbol('oanda', 'eur-usd'), 'EUR_USD');
  assert.equal(normalizeSymbol('oanda', 'EURUSD'), 'EUR_USD');
  assert.equal(normalizeSymbol('oanda', 'EUR_USD'), 'EUR_USD');
  assert.equal(normalizeSymbol('oanda', 'nope'), '');
});

test('resolveVenueSymbol matches Lab targets to engine venues', () => {
  assert.deepEqual(resolveVenueSymbol({ exchange: 'binance', market: 'perp', symbol: 'BTCUSDT' }), { venue: 'binance-perp', symbol: 'BTCUSDT' });
  assert.deepEqual(resolveVenueSymbol({ exchange: 'forex', market: 'spot', symbol: 'EURUSD' }), { venue: 'oanda', symbol: 'EUR_USD' });
  assert.deepEqual(resolveVenueSymbol({ exchange: 'forex', pair: 'GBP/JPY' }), { venue: 'oanda', symbol: 'GBP_JPY' });
  assert.deepEqual(resolveVenueSymbol({ pair: 'SOL/USDT:USDT' }), { venue: 'binance-perp', symbol: 'SOLUSDT' });
  assert.deepEqual(resolveVenueSymbol({ pair: 'EUR/USD' }), { venue: 'oanda', symbol: 'EUR_USD' });
  assert.equal(resolveVenueSymbol({ exchange: 'hyperliquid', market: 'perp', symbol: 'BTC' }), null);
  assert.equal(resolveVenueSymbol(null), null);
});

test('paperSignalToEngine maps limit entry, required stop, expiry and deterministic id', () => {
  const now = 1700000000000;
  const row = {
    id: 'acc1:BTC/USDT:USDT:1699999990000', account: 'acc1', strategyId: 'ema_cross', strategy: 'EMA Cross', exchange: 'binance', market: 'perp', symbol: 'BTCUSDT',
    pair: 'BTC/USDT:USDT', side: 'long', tf: '5m', signalT: now - 1000, entry: 65000, stop: 64000, takeProfit: 67000, expiresAt: now + 60000,
  };
  const { signal, skipped } = paperSignalToEngine(row, { now });
  assert.equal(skipped, null);
  assert.equal(signal.id, `strategy:ema_cross:5m:BTCUSDT:${now - 1000}`);
  assert.equal(signal.source, 'strategy:ema_cross');
  assert.equal(signal.venue, 'binance-perp');
  assert.equal(signal.symbol, 'BTCUSDT');
  assert.equal(signal.side, 'LONG');
  assert.deepEqual(signal.entry, { type: 'limit', price: '65000' });
  assert.equal(signal.stop, '64000');
  assert.equal(signal.take_profit, '67000');
  assert.equal(signal.created_at, now - 1000);
  assert.equal(signal.expires_at, now + 60000);
  assert.equal(signal.candle_close_at, now - 1000 + 5 * 60 * 1000);
  // deterministic on repeat
  assert.deepEqual(paperSignalToEngine(row, { now }).signal, signal);

  const fx = paperSignalToEngine({ strategy: 'fx carry', exchange: 'forex', symbol: 'EURUSD', pair: 'EUR/USD', side: 'short', tf: '1h', signalT: now - 500, entry: 1.09, stop: 1.095, expiresAt: now + 60000 }, { now });
  assert.equal(fx.signal.venue, 'oanda');
  assert.equal(fx.signal.symbol, 'EUR_USD');
  assert.equal(fx.signal.side, 'SHORT');
  assert.deepEqual(fx.signal.entry, { type: 'limit', price: '1.09' });
  assert.equal(fx.signal.take_profit, undefined);

  assert.equal(paperSignalToEngine({ ...row, stop: null }, { now }).skipped, 'stop_missing');
  assert.equal(paperSignalToEngine({ ...row, expiresAt: now - 1 }, { now }).skipped, 'expired');
  assert.equal(paperSignalToEngine({ ...row, exchange: 'hyperliquid' }, { now }).skipped, 'unsupported_venue');
  assert.equal(paperSignalToEngine({ ...row, side: 'flat' }, { now }).skipped, 'bad_side');
  assert.equal(paperSignalToEngine(null, { now }).skipped, 'bad_signal');
});

test('taSignalToEngine maps NEXUS TA proposals with first target and candle close', () => {
  const now = 1700000000000;
  const sig = {
    coin: 'BTC', pair: 'BTCUSDT', direction: 'LONG', entryMin: 65000, entryMax: 65200, takeProfits: [67000, 68000], stopLoss: 64000,
    timeframe: '1h', createdAt: now - 2000, confidence: 0.9,
  };
  const { signal, skipped } = taSignalToEngine(sig, { now });
  assert.equal(skipped, null);
  assert.equal(signal.id, `nexus-ta:BTC:1h:${now - 2000}`);
  assert.equal(signal.source, 'nexus-ta');
  assert.equal(signal.venue, 'binance-perp');
  assert.equal(signal.symbol, 'BTCUSDT');
  assert.equal(signal.side, 'LONG');
  assert.deepEqual(signal.entry, { type: 'limit', price: '65200' });
  assert.equal(signal.stop, '64000');
  assert.equal(signal.take_profit, '67000');
  assert.equal(signal.candle_close_at, now - 2000 + 3600000);
  assert.equal(signal.expires_at, now - 2000 + 15 * 60000);

  const short = taSignalToEngine({ ...sig, coin: 'ETHUSDT', direction: 'SHORT', entryMin: 3000, entryMax: 3050, stopLoss: 3100, takeProfits: [2800], expiresAt: now + 1000, candleCloseAt: now - 10 }, { now });
  assert.equal(short.signal.symbol, 'ETHUSDT');
  assert.equal(short.signal.side, 'SHORT');
  assert.deepEqual(short.signal.entry, { type: 'limit', price: '3050' });
  assert.equal(short.signal.expires_at, now + 1000);
  assert.equal(short.signal.candle_close_at, now - 10);

  assert.equal(taSignalToEngine({ ...sig, stopLoss: null }, { now }).skipped, 'stop_missing');
  assert.equal(taSignalToEngine({ ...sig, expiresAt: now - 1 }, { now }).skipped, 'expired');
  assert.equal(taSignalToEngine({ ...sig, coin: '' }, { now }).skipped, 'bad_symbol');
});

function fakeBridgeClient(overrides = {}) {
  const submitted = [];
  return {
    submitted,
    health: async () => ({ status: 'ok', venue: 'binance-perp', halted: false }),
    submitSignal: async (s) => { submitted.push(s); return { id: s.id, status: 'APPROVED', duplicate: false }; },
    ...overrides,
  };
}

test('bridge pushes venue-matching signals, remembers ids, skips duplicates', async () => {
  const client = fakeBridgeClient();
  const b = createEngineBridge({ client, now: () => 1700000000000 });
  const sig = { id: 'manual:1', venue: 'binance-perp' };
  const r1 = await b.pushSignals([sig, { id: 'fx:1', venue: 'oanda' }]);
  assert.equal(r1.sent, 1);
  assert.equal(r1.skipped, 1);
  assert.equal(r1.failed, 0);
  assert.equal(r1.offline, false);
  assert.deepEqual(client.submitted.map(s => s.id), ['manual:1']);
  const r2 = await b.pushSignals([sig]);
  assert.equal(r2.sent, 0);
  assert.equal(r2.skipped, 1);
  assert.equal(client.submitted.length, 1, 'remembered id is not re-posted');
  // engine duplicate response counts as duplicate, not sent
  const c2 = fakeBridgeClient({ submitSignal: async (s) => ({ id: s.id, duplicate: true }) });
  const b2 = createEngineBridge({ client: c2 });
  const r3 = await b2.pushSignals([{ id: 'x', venue: 'binance-perp' }]);
  assert.equal(r3.duplicates, 1);
  assert.equal(r3.sent, 0);
});

test('bridge reports offline and does not remember failed network calls', async () => {
  let up = false;
  const submitted = [];
  const client = fakeBridgeClient({
    health: async () => { if (!up) throw new EngineUnavailableError('down'); return { venue: 'binance-perp' }; },
    submitSignal: async (s) => { submitted.push(s); return { id: s.id }; },
  });
  const b = createEngineBridge({ client });
  const r1 = await b.pushSignals([{ id: 's1', venue: 'binance-perp' }]);
  assert.equal(r1.offline, true);
  assert.equal(r1.failed, 1);
  assert.equal(b._remembered.size, 0);
  up = true;
  const r2 = await b.pushSignals([{ id: 's1', venue: 'binance-perp' }]);
  assert.equal(r2.sent, 1);
});

test('bridge retries 5xx failures, remembers 4xx rejections', async () => {
  let n = 0;
  let serverFailures = 1;
  const client = fakeBridgeClient({
    submitSignal: async (s) => {
      n++;
      if (s.id === 'server-err' && serverFailures-- > 0) throw new EngineHttpError('boom', 500, {});
      if (s.id === 'bad-req') throw new EngineHttpError('expired', 400, {});
      return { id: s.id };
    },
  });
  const b = createEngineBridge({ client });
  const r1 = await b.pushSignals([{ id: 'server-err', venue: 'binance-perp' }, { id: 'bad-req', venue: 'binance-perp' }]);
  assert.equal(r1.failed, 2);
  assert.equal(r1.errors.length, 2);
  assert.equal(b._remembered.has('server-err'), false);
  assert.equal(b._remembered.has('bad-req'), true);
  const r2 = await b.pushSignals([{ id: 'server-err', venue: 'binance-perp' }, { id: 'bad-req', venue: 'binance-perp' }]);
  assert.equal(r2.sent, 1);
  assert.equal(r2.skipped, 1);
  assert.equal(n, 3);
});

test('pushPaperSignals and pushTaSignal map then push', async () => {
  const now = 1700000000000;
  const client = fakeBridgeClient();
  const b = createEngineBridge({ client, now: () => now });
  const row = { strategyId: 'ema', exchange: 'binance', market: 'perp', symbol: 'BTCUSDT', side: 'long', tf: '5m', signalT: now - 1000, entry: 65000, stop: 64000, expiresAt: now + 60000 };
  const rp = await b.pushPaperSignals([row, { ...row, stop: 0 }]);
  assert.equal(rp.mapped, 1);
  assert.equal(rp.sent, 1);
  assert.ok(rp.skipped >= 1);
  assert.equal(client.submitted[0].source, 'strategy:ema');
  const rt = await b.pushTaSignal({ coin: 'ETH', direction: 'LONG', entryMin: 3000, entryMax: 3010, takeProfits: [3200], stopLoss: 2900, timeframe: '1h', createdAt: now - 1000 });
  assert.equal(rt.mapped, 1);
  assert.equal(rt.sent, 1);
  assert.equal(client.submitted[1].source, 'nexus-ta');
  const rb = await b.pushTaSignal({ coin: 'ETH', direction: 'LONG', entryMin: 3000, stopLoss: 0, createdAt: now - 1000 });
  assert.equal(rb.mapped, 0);
  assert.equal(rb.skipped, 1);
  assert.equal(rb.reason, 'stop_missing');
});
