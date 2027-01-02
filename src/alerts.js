'use strict';
// Telegram alerts from the engine's status, polled by the server.
function createAlerts({ status, notify, log = () => {} }) {
  let fails = 0, down = false, halted = false, open = null, bad = null;
  const send = async text => {
    try { await notify(`NEXUS: ${text}`); } catch (e) { log('alert not sent', e.message); }
  };
  async function check() {
    let st;
    try { st = await status(); if (!st || !Array.isArray(st.open_positions)) throw new Error('bad status'); }
    catch (_) {
      if (++fails === 3 && !down) { down = true; await send('engine is unreachable. Check open positions on Binance.'); }
      return;
    }
    fails = 0;
    if (down) { down = false; await send('engine is reachable again.'); }
    const stopped = !!(st.halted || st.kill_file);
    if (stopped !== halted) { halted = stopped; await send(stopped ? 'trading is HALTED.' : 'trading resumed.'); }
    const now = new Map(st.open_positions.map(t => [t.id, t.symbol]));
    const problems = (st.trades || []).filter(t => /unknown|failed/i.test(String(t.status)));
    if (open) { // first poll only records the starting point
      for (const [id, symbol] of now) if (!open.has(id)) await send(`${symbol} position opened.`);
      for (const [id, symbol] of open) if (!now.has(id)) await send(`${symbol} is no longer an open position.`);
      for (const t of problems) if (!bad.has(`${t.id}:${t.status}`)) await send(`${t.symbol} trade is ${t.status}. Check it on Binance.`);
    }
    open = now;
    bad = new Set(problems.map(t => `${t.id}:${t.status}`));
  }
  return {
    check,
    start(ms = 5000) {
      let busy = false;
      const t = setInterval(async () => { if (busy) return; busy = true; try { await check(); } finally { busy = false; } }, ms);
      t.unref();
      return t;
    },
  };
}
module.exports = { createAlerts };
