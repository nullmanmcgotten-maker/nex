'use strict';
/**
 * lab/live.js — guarded real-order execution (Binance USDⓈ-M futures only).
 *
 * This module can lose real money. It is built to be hard to switch on by accident and hard to run away:
 *   • OFF unless the server was started with NEXUS_LIVE=1 and API keys in the ENVIRONMENT (keys are never stored or sent to the browser).
 *   • TESTNET unless NEXUS_LIVE_NET=mainnet is set explicitly.
 *   • Every armed account starts in DRY-RUN (orders are only logged) until it is armed with dryRun=false.
 *   • Arming needs a typed confirmation and three hard limits: max position size (USD), max open positions, max daily loss (%).
 *   • Every entry gets an exchange-side STOP_MARKET (closePosition) before the function returns; if the stop cannot be placed the position
 *     is closed again immediately. So the protection survives this app crashing or your PC going to sleep.
 *   • Daily-loss breach, a KILL file in the live folder, or the kill endpoint cancels all orders, closes all positions and halts everything.
 *   • Client order ids are deterministic, so a restart or a retry can never place the same entry twice.
 * It acts on the SAME signals the paper account shows. Test on testnet first. There is no guarantee of profit and no protection against
 * exchange outages, gaps through your stop, or a strategy that stops working.
 */
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const bridge = require('./pybridge');

const NETS = { testnet: 'https://testnet.binancefuture.com', mainnet: 'https://fapi.binance.com' };
const CONFIRM = 'ENABLE LIVE TRADING';
const DEFAULT_LIMITS = { maxPositionUsd: 100, maxOpenPositions: 3, maxDailyLossPct: 3 };

const sign = (secret, query) => crypto.createHmac('sha256', secret).update(query).digest('hex');
const decimals = step => { const s = String(step); return s.includes('.') ? s.replace(/0+$/, '').split('.')[1].length : 0; };
const floorStep = (v, step) => { const d = decimals(step); return (Math.floor(v / step + 1e-9) * step).toFixed(d); };
const cid = key => 'nx' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 30);        // <= 36 chars, [a-z0-9]

function createLive({ paper, dataDir, env = process.env, fetchImpl = (typeof fetch === 'function' ? fetch : null), now = () => Date.now() }) {
  const dir = path.join(dataDir, 'live'); fs.mkdirSync(dir, { recursive: true });
  const stateFile = path.join(dir, 'state.json'), killFile = path.join(dir, 'KILL');
  const load = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (_) { return { accounts: {}, ledger: {}, events: [], halted: null, dayStart: null }; } };
  const save = st => { st.events = st.events.slice(-300); const t = stateFile + '.tmp'; fs.writeFileSync(t, JSON.stringify(st)); fs.renameSync(t, stateFile); };
  const net = () => (env.NEXUS_LIVE_NET === 'mainnet' ? 'mainnet' : 'testnet');
  const available = () => env.NEXUS_LIVE === '1' && !!env.NEXUS_BINANCE_KEY && !!env.NEXUS_BINANCE_SECRET;
  const log = (st, level, msg, extra) => st.events.push({ t: now(), level, msg, ...(extra || {}) });
  const exInfo = new Map();

  async function http(method, p, params = {}, signed = false) {
    if (!fetchImpl) throw new Error('This Node version has no fetch (need Node 18+).');
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
    if (signed) { q.set('recvWindow', '5000'); q.set('timestamp', String(now())); q.set('signature', sign(env.NEXUS_BINANCE_SECRET, q.toString())); }
    const res = await fetchImpl(NETS[net()] + p + '?' + q.toString(), { method, headers: signed ? { 'X-MBX-APIKEY': env.NEXUS_BINANCE_KEY } : {} });
    const text = await res.text(); let json; try { json = JSON.parse(text); } catch (_) { json = { raw: text }; }
    if (!res.ok) { const e = new Error(`Binance ${res.status}: ${json.msg || text.slice(0, 160)}${json.code ? ' (' + json.code + ')' : ''}`); e.code = json.code; throw e; }
    return json;
  }
  async function symbolRules(symbol) {
    if (!exInfo.size) { const j = await http('GET', '/fapi/v1/exchangeInfo'); for (const s of j.symbols || []) { const f = Object.fromEntries((s.filters || []).map(x => [x.filterType, x])); exInfo.set(s.symbol, { step: +(f.MARKET_LOT_SIZE || f.LOT_SIZE).stepSize, minQty: +(f.MARKET_LOT_SIZE || f.LOT_SIZE).minQty, tick: +f.PRICE_FILTER.tickSize, minNotional: +((f.MIN_NOTIONAL && (f.MIN_NOTIONAL.notional || f.MIN_NOTIONAL.minNotional)) || 5) }); } }
    const r = exInfo.get(symbol); if (!r) throw new Error(`${symbol} is not a Binance USDⓈ-M perpetual.`); return r;
  }
  const account = () => http('GET', '/fapi/v2/account', {}, true);
  const positions = async symbol => (await http('GET', '/fapi/v2/positionRisk', symbol ? { symbol } : {}, true)).map(p => ({ symbol: p.symbol, amt: +p.positionAmt, entry: +p.entryPrice })).filter(p => p.amt !== 0);
  const equityOf = a => +a.totalWalletBalance + +a.totalUnrealizedProfit;

  async function emergencyClose(st, reason) {
    st.halted = reason; log(st, 'error', `HALT: ${reason}. Cancelling all orders and closing all positions.`);
    if (!available()) return;
    try {
      for (const p of await positions()) {
        try { await http('DELETE', '/fapi/v1/allOpenOrders', { symbol: p.symbol }, true); } catch (_) {}
        await http('POST', '/fapi/v1/order', { symbol: p.symbol, side: p.amt > 0 ? 'SELL' : 'BUY', type: 'MARKET', quantity: Math.abs(p.amt), reduceOnly: 'true', newClientOrderId: cid(`kill:${p.symbol}:${now()}`) }, true);
        log(st, 'warn', `Closed ${p.symbol} (${p.amt}).`);
      }
      for (const a of Object.values(st.accounts)) a.armed = false;
    } catch (e) { log(st, 'error', 'Emergency close FAILED — close positions by hand on the exchange: ' + e.message); }
  }

  const symbolOf = (acc, pair) => { const t = (acc.targets || []).find(x => bridge.pairName(x.exchange, x.market, x.symbol) === pair); return t ? { symbol: t.symbol.toUpperCase(), exchange: t.exchange, market: t.market } : null; };

  /** Run after every paper tick. Turns the paper account's pending orders into exchange orders (or dry-run log lines). */
  async function process(paperId) {
    const st = load(), cfg = st.accounts[paperId];
    if (!cfg || !cfg.armed) return { skipped: 'not armed' };
    const acc = paper.get(paperId); if (!acc || !acc.snapshot) return { skipped: 'no snapshot yet' };
    if (st.halted || fs.existsSync(killFile)) { if (!st.halted) { await emergencyClose(st, 'KILL file present'); save(st); } return { skipped: 'halted: ' + st.halted }; }
    const dry = cfg.dryRun !== false, results = [];
    try {
      let eq = null;
      if (!dry) {
        if (!available()) throw new Error('Live keys are not available in the server environment.');
        const a = await account(); eq = equityOf(a); const day = new Date(now()).toISOString().slice(0, 10);
        if (!st.dayStart || st.dayStart.date !== day) st.dayStart = { date: day, equity: eq };
        const pct = (eq / st.dayStart.equity - 1) * 100;
        if (pct <= -cfg.limits.maxDailyLossPct) { await emergencyClose(st, `daily loss limit hit (${pct.toFixed(2)}% ≤ -${cfg.limits.maxDailyLossPct}%)`); save(st); return { halted: st.halted }; }
      }
      const stake = acc.run.stake || { type: 'pct', value: 10 }, lev = Math.max(1, Math.min(cfg.limits.leverage || acc.run.leverage || 1, 20));
      const openNow = dry ? Object.values(st.ledger).filter(l => l.account === paperId && l.status === 'dry-open').length : (await positions()).length;
      let openCount = openNow;

      // 1. exits requested by the strategy, and positions the paper account has already closed
      const paperOpen = new Set((acc.snapshot.open || []).map(o => o.pair));
      for (const [key, l] of Object.entries(st.ledger)) {
        if (l.account !== paperId || !/open$/.test(l.status)) continue;
        const exitSignal = (acc.snapshot.pending || []).find(p => p.action === 'exit' && p.pair === l.pair);
        const stillPendingEntry = (acc.snapshot.pending || []).some(q => q.action === 'enter' && q.pair === l.pair);
        const newerBar = acc.snapshot.lastBar > (l.barAtEntry == null ? -Infinity : l.barAtEntry);   // the paper account has had a chance to fill it
        if (!exitSignal && (paperOpen.has(l.pair) || stillPendingEntry || !newerBar)) continue;
        const reason = exitSignal ? 'strategy exit' : 'paper position closed';
        if (dry) { l.status = 'dry-closed'; log(st, 'info', `[dry-run] would close ${l.symbol} (${reason})`); results.push({ key, closed: true, dry: true }); openCount--; continue; }
        try {
          const pos = await positions(l.symbol); try { await http('DELETE', '/fapi/v1/allOpenOrders', { symbol: l.symbol }, true); } catch (_) {}
          for (const p of pos) await http('POST', '/fapi/v1/order', { symbol: p.symbol, side: p.amt > 0 ? 'SELL' : 'BUY', type: 'MARKET', quantity: Math.abs(p.amt), reduceOnly: 'true', newClientOrderId: cid(`${key}:exit:${acc.snapshot.lastBar}`) }, true);
          l.status = 'closed'; l.closedAt = now(); log(st, 'info', `Closed ${l.symbol} (${reason}).`); results.push({ key, closed: true }); openCount--;
        } catch (e) { log(st, 'error', `Closing ${l.symbol} failed: ${e.message}`); }
      }
      // 2. new entries
      for (const p of acc.snapshot.pending || []) {
        if (p.action !== 'enter') continue;
        const key = `${paperId}:${p.pair}:${p.signalT}`; if (st.ledger[key]) continue;
        const m = symbolOf(acc, p.pair); if (!m || m.exchange !== 'binance' || m.market !== 'perp') { st.ledger[key] = { account: paperId, pair: p.pair, status: 'skipped', reason: 'only Binance perps can be traded live', at: now() }; log(st, 'warn', `Skipped ${p.pair}: only Binance USDⓈ-M perps are supported for live orders.`); continue; }
        if (openCount >= cfg.limits.maxOpenPositions) { st.ledger[key] = { account: paperId, pair: p.pair, status: 'skipped', reason: 'max open positions', at: now() }; log(st, 'warn', `Skipped ${p.pair}: already at ${cfg.limits.maxOpenPositions} open positions.`); continue; }
        const px = p.formingOpen || p.refPrice, equity = eq != null ? eq : acc.snapshot.equity;
        let notional = (stake.type === 'fixed' ? +stake.value : equity * (+stake.value || 10) / 100) * lev; notional = Math.min(notional, cfg.limits.maxPositionUsd);
        const side = p.side === 'long' ? 'BUY' : 'SELL', exit = p.side === 'long' ? 'SELL' : 'BUY';
        if (dry) { st.ledger[key] = { account: paperId, pair: p.pair, symbol: m.symbol, side: p.side, status: 'dry-open', barAtEntry: acc.snapshot.lastBar, notional: +notional.toFixed(2), entryRef: px, stop: p.stop, takeProfit: p.takeProfit, at: now() }; log(st, 'info', `[dry-run] would ${side} ${m.symbol} ≈ $${notional.toFixed(2)} at ~${px}, stop ${p.stop}, target ${p.takeProfit}`); results.push({ key, dry: true }); openCount++; continue; }
        try {
          const r = await symbolRules(m.symbol), qty = floorStep(notional / px, r.step);
          if (+qty < r.minQty || +qty * px < r.minNotional) { st.ledger[key] = { account: paperId, pair: p.pair, status: 'skipped', reason: `size below exchange minimum (qty ${qty})`, at: now() }; log(st, 'warn', `Skipped ${m.symbol}: $${notional.toFixed(2)} is below the exchange minimum order size.`); continue; }
          if (!p.stop) { st.ledger[key] = { account: paperId, pair: p.pair, status: 'skipped', reason: 'strategy has no stop-loss', at: now() }; log(st, 'warn', `Skipped ${m.symbol}: live orders require a stop-loss, and this strategy has none.`); continue; }
          try { await http('POST', '/fapi/v1/marginType', { symbol: m.symbol, marginType: 'ISOLATED' }, true); } catch (e) { if (e.code !== -4046) throw e; }
          await http('POST', '/fapi/v1/leverage', { symbol: m.symbol, leverage: lev }, true);
          st.ledger[key] = { account: paperId, pair: p.pair, symbol: m.symbol, side: p.side, status: 'sending', at: now() }; save(st);       // write-ahead: a crash cannot lead to a duplicate
          await http('POST', '/fapi/v1/order', { symbol: m.symbol, side, type: 'MARKET', quantity: qty, newClientOrderId: cid(key + ':entry') }, true);
          const tick = r.tick, rnd = v => (Math.round(v / tick) * tick).toFixed(decimals(tick));
          try {
            await http('POST', '/fapi/v1/order', { symbol: m.symbol, side: exit, type: 'STOP_MARKET', stopPrice: rnd(p.stop), closePosition: 'true', workingType: 'MARK_PRICE', newClientOrderId: cid(key + ':stop') }, true);
            if (p.takeProfit) await http('POST', '/fapi/v1/order', { symbol: m.symbol, side: exit, type: 'TAKE_PROFIT_MARKET', stopPrice: rnd(p.takeProfit), closePosition: 'true', workingType: 'MARK_PRICE', newClientOrderId: cid(key + ':tp') }, true);
          } catch (e) {
            log(st, 'error', `Protective order FAILED for ${m.symbol} (${e.message}). Closing the position now rather than leaving it unprotected.`);
            await http('POST', '/fapi/v1/order', { symbol: m.symbol, side: exit, type: 'MARKET', quantity: qty, reduceOnly: 'true', newClientOrderId: cid(key + ':abort') }, true);
            st.ledger[key].status = 'aborted'; save(st); continue;
          }
          st.ledger[key] = { account: paperId, pair: p.pair, symbol: m.symbol, side: p.side, status: 'open', barAtEntry: acc.snapshot.lastBar, qty, entryRef: px, stop: p.stop, takeProfit: p.takeProfit, at: now() };
          log(st, 'info', `Opened ${p.side} ${m.symbol} qty ${qty} (≈ $${(+qty * px).toFixed(2)}), stop ${p.stop}${p.takeProfit ? ', target ' + p.takeProfit : ''}.`); results.push({ key, opened: true }); openCount++;
        } catch (e) { if (st.ledger[key] && st.ledger[key].status === 'sending') st.ledger[key].status = 'error'; log(st, 'error', `Order for ${m.symbol} failed: ${e.message}`); }
      }
    } catch (e) { log(st, 'error', 'Live sync failed: ' + e.message); }
    save(st); return { results };
  }

  function arm(paperId, body = {}) {
    if (!paper.get(paperId)) throw new Error('Unknown paper account.');
    if (body.confirm !== CONFIRM) throw new Error(`Type exactly "${CONFIRM}" to arm an account.`);
    const dryRun = body.dryRun !== false;
    if (!dryRun) {
      if (env.NEXUS_LIVE !== '1') throw new Error('Real orders are disabled. Start the server with NEXUS_LIVE=1 (and NEXUS_BINANCE_KEY / NEXUS_BINANCE_SECRET in the environment).');
      if (!available()) throw new Error('NEXUS_BINANCE_KEY and NEXUS_BINANCE_SECRET must be set in the server environment.');
    }
    const L = { maxPositionUsd: +body.maxPositionUsd, maxOpenPositions: +body.maxOpenPositions, maxDailyLossPct: +body.maxDailyLossPct, leverage: +body.leverage || 1 };
    for (const k of ['maxPositionUsd', 'maxOpenPositions', 'maxDailyLossPct']) if (!(L[k] > 0)) throw new Error(`Set a limit for ${k} (must be above 0). Suggested: ${JSON.stringify(DEFAULT_LIMITS)}.`);
    if (L.maxDailyLossPct > 20) throw new Error('Daily loss limit above 20% is not allowed.');
    const st = load(); st.accounts[paperId] = { armed: true, dryRun, limits: L, armedAt: now() }; st.halted = null; log(st, 'warn', `${dryRun ? 'DRY-RUN' : 'LIVE (' + net() + ')'} armed for ${paper.get(paperId).name} with limits ${JSON.stringify(L)}.`); save(st); return status();
  }
  function disarm(paperId) { const st = load(); if (st.accounts[paperId]) st.accounts[paperId].armed = false; log(st, 'info', 'Disarmed ' + paperId); save(st); return status(); }
  async function kill(reason = 'kill switch pressed') { const st = load(); await emergencyClose(st, reason); save(st); return status(); }
  function reset() { const st = load(); st.halted = null; try { fs.unlinkSync(killFile); } catch (_) {} log(st, 'info', 'Halt cleared. Accounts stay disarmed until armed again.'); save(st); return status(); }
  function status() {
    const st = load();
    return { available: available(), net: net(), keysPresent: !!env.NEXUS_BINANCE_KEY && !!env.NEXUS_BINANCE_SECRET, liveFlag: env.NEXUS_LIVE === '1', halted: st.halted || (fs.existsSync(killFile) ? 'KILL file present' : null), accounts: st.accounts, events: st.events.slice(-60).reverse(),
      positions: Object.values(st.ledger).filter(l => /open$/.test(l.status)), confirmPhrase: CONFIRM, defaults: DEFAULT_LIMITS };
  }
  return { arm, disarm, kill, reset, status, process, _sign: sign, _cid: cid, _floorStep: floorStep };
}
module.exports = { createLive, sign, CONFIRM, DEFAULT_LIMITS };
