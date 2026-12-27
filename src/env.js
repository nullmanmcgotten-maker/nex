/**
 * env.js — Explicit market environment: "crypto" (Crypto & Stocks) vs "forex".
 *
 * FX pairs and crypto/equities are different markets with different feeds,
 * tools and news, so the app runs in ONE environment at a time. The choice is
 * persisted in localStorage (nexus_env) and read by every view; switching never
 * deletes or moves underlying positions/watchlist rows (data.js keeps them and
 * filters via the env-aware getters).
 *
 * This file only does declarative DOM sync (buttons, selects, body[data-env]).
 * Heavy re-renders live in the onEnvChange hook registered by main.js.
 */
(function () {
  const MODES = {
    crypto: {
      label: 'Crypto & Stocks',
      short: 'Crypto + stocks only',
      announce: 'Switched to Crypto & Stocks workspace — crypto and equities shown.',
    },
    forex: {
      label: 'Forex',
      short: 'FX pairs only',
      announce: 'Switched to Forex workspace — FX pairs, macro and FX news shown.',
    },
  };

  const listeners = [];
  const mode = () => (window.NEXUS_ENV === 'forex' ? 'forex' : 'crypto');

  function setSelectOptions(sel, allowed, forceValue) {
    if (!sel) return false;
    let firstOk = null, curOk = false;
    Array.from(sel.options).forEach(o => {
      const ok = allowed.includes(o.value);
      o.hidden = !ok;
      o.disabled = !ok;
      if (ok) {
        if (!firstOk) firstOk = o;
        if (o.value === sel.value) curOk = true;
      }
    });
    if (forceValue && allowed.includes(forceValue) && sel.value !== forceValue) {
      sel.value = forceValue;
      return true;
    }
    if (!curOk && firstOk) { sel.value = firstOk.value; return true; }
    return false;
  }

  function syncEnvDom(env, opts) {
    opts = opts || {};
    if (document.body) document.body.dataset.env = env;
    if (document.documentElement) document.documentElement.dataset.env = env;

    document.querySelectorAll('.env-btn').forEach(b => {
      const on = b.dataset.env === env;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });

    const envTypes = env === 'forex' ? ['forex'] : ['stock', 'crypto'];
    ['assetType', 'cockpitType', 'wType', 'mtType'].forEach(id => {
      setSelectOptions(document.getElementById(id), envTypes, envTypes[0]);
    });
    setSelectOptions(document.getElementById('fundTypeSelect'), ['auto', ...envTypes], 'auto');

    // News: Forex workspace = FX + macro/central-bank categories (default Forex);
    // Crypto & Stocks = markets/crypto/stocks/macro categories.
    const newsSel = document.getElementById('newsCategory');
    if (newsSel) {
      const forexCats = ['forex', 'economy', 'regulators', 'centralbanks'];
      const cryptoCats = ['markets', 'crypto', 'stocks', 'economy', 'regulators', 'centralbanks'];
      const allowed = env === 'forex' ? forexCats : cryptoCats;
      const fallback = env === 'forex' ? 'forex' : 'markets';
      // Force the env default when the current selection is not valid for this env.
      const cur = newsSel.value;
      setSelectOptions(newsSel, allowed, allowed.includes(cur) ? cur : fallback);
    }

    // Stress test: crypto-only scenarios disappear in Forex (default USD Surge).
    const stress = document.getElementById('stressScenario');
    if (stress) {
      const allowed = env === 'forex'
        ? ['stock_bear', 'usd_surge', 'rate_hike', 'black_swan']
        : ['crypto_crash', 'stock_bear', 'usd_surge', 'rate_hike', 'bull_run', 'black_swan'];
      const fallback = env === 'forex' ? 'usd_surge' : 'crypto_crash';
      setSelectOptions(stress, allowed, allowed.includes(stress.value) ? stress.value : fallback);
    }

    // Screener type filter: FX only in Forex; stocks/crypto in Crypto & Stocks.
    const scrType = document.getElementById('screenerType');
    if (scrType) {
      const allowed = env === 'forex' ? ['all', 'forex'] : ['all', 'stock', 'crypto'];
      const before = scrType.value;
      setSelectOptions(scrType, allowed, allowed.includes(before) ? before : 'all');
      if (scrType.value !== before && typeof window.updateScreenerType === 'function') {
        try { window.updateScreenerType(scrType.value); } catch (e) {}
      }
    }

    const placeholders = env === 'forex'
      ? { addSymbol: 'Symbol  (e.g. EUR/USD)', addQty: 'Units (e.g. 10000)', cockpitSymbol: 'e.g. EUR/USD or GBPUSD', fundSymInput: 'EUR/USD', wSym: 'EUR/USD', wName: 'Euro / US Dollar', advTASymInput: 'Symbol, e.g. EUR/USD' }
      : { addSymbol: 'Symbol  (e.g. AAPL, BTC)', addQty: 'Quantity', cockpitSymbol: 'e.g. AAPL, BTC', fundSymInput: 'AAPL · BTC', wSym: 'Symbol', wName: 'Name (optional)', advTASymInput: 'Symbol, e.g. BTC' };
    Object.entries(placeholders).forEach(([id, text]) => {
      const el = document.getElementById(id);
      if (el) el.placeholder = text;
    });

    const status = document.getElementById('envStatus');
    if (status) {
      status.textContent = opts.announce ? MODES[env].announce : MODES[env].short;
    }
  }

  window.getEnv = mode;
  window.envModeInfo = () => MODES[mode()];
  window.onEnvChange = function (fn) {
    if (typeof fn === 'function') listeners.push(fn);
  };

  window.setEnv = function (next) {
    const env = next === 'forex' ? 'forex' : 'crypto';
    const prev = mode();
    if (prev === env) { syncEnvDom(env); return env; }
    window.NEXUS_ENV = env;
    try { localStorage.setItem('nexus_env', env); } catch (e) {}
    syncEnvDom(env, { announce: true });
    listeners.forEach(fn => {
      try { fn(env, prev); } catch (e) { console.warn('[env] change listener failed:', e); }
    });
    return env;
  };

  window.syncEnvDom = syncEnvDom;
  syncEnvDom(mode(), { announce: false });
})();
