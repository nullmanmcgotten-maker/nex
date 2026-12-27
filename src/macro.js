/**
 * macro.js — Macro dashboard + on-chain + DeFi + crypto derivatives
 * FRED API (free, no key for basic), Binance futures, DefiLlama, blockchain.info
 */

// ── CRYPTO FUNDING RATES (Binance futures — free, no key) ─────────────────────
async function fetchFundingRates() {
  const el = document.getElementById('fundingRatesPanel');
  if (!el) return;
  try {
    const res  = await fetch('https://fapi.binance.com/fapi/v1/fundingRate?limit=1', { signal: AbortSignal.timeout(8000) });
    // Binance futures fundingInfo for top pairs
    const url2 = 'https://fapi.binance.com/fapi/v1/premiumIndex';
    const res2 = await fetch(url2, { signal: AbortSignal.timeout(8000) });
    if (!res2.ok) throw new Error('HTTP '+res2.status);
    const data = await res2.json();
    const pairs = ['BTCUSDT','ETHUSDT','SOLUSDT','BNBUSDT','XRPUSDT','ADAUSDT','DOGEUSDT','AVAXUSDT'];
    const filtered = data.filter(d => pairs.includes(d.symbol));
    el.innerHTML = `
      <div class="macro-grid">
        ${filtered.map(d => {
          const fr  = parseFloat(d.lastFundingRate)*100;
          const isPos = fr >= 0;
          const signal = fr > 0.05 ? '⚠ Longs heavy' : fr < -0.05 ? '⚠ Shorts heavy' : '✓ Balanced';
          return `<div class="macro-card">
            <div class="macro-sym">${d.symbol.replace('USDT','')}/USDT</div>
            <div class="macro-val ${isPos?'up':'dn'}">${isPos?'+':''}${fr.toFixed(4)}%</div>
            <div class="macro-hint">${signal}</div>
            <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:2px;">
              Mark: $${parseFloat(d.markPrice).toLocaleString(undefined,{maximumFractionDigits:2})}
            </div>
          </div>`;
        }).join('')}
      </div>
      <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:10px;">
        Binance Perpetuals · Funding rates paid every 8h · Positive = longs pay shorts · Updated live
      </div>`;
  } catch(e) {
    if (el) el.innerHTML = `<div style="color:var(--muted);font-family:var(--mono);font-size:12px;padding:12px;">⚠ Funding rates: ${e.message}</div>`;
  }
}

// ── DEFI TVL (DefiLlama — free, CORS open) ────────────────────────────────────
async function fetchDefiTVL() {
  const el = document.getElementById('defiTVLPanel');
  if (!el) return;
  try {
    const res  = await fetch('https://api.llama.fi/protocols', { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error('HTTP '+res.status);
    const data = await res.json();
    const top  = data.sort((a,b) => b.tvl - a.tvl).slice(0, 12);
    el.innerHTML = `
      <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-bottom:10px;letter-spacing:.1em;text-transform:uppercase;">Top DeFi Protocols by TVL</div>
      ${top.map((p,i) => {
        const tvl = p.tvl >= 1e9 ? '$'+(p.tvl/1e9).toFixed(2)+'B' : '$'+(p.tvl/1e6).toFixed(0)+'M';
        const chg = p.change_1d;
        const isUp = chg >= 0;
        return `<div style="display:flex;align-items:center;justify-content:space-between;padding:7px 0;border-bottom:1px solid var(--border);">
          <div style="display:flex;align-items:center;gap:8px;">
            <span style="font-family:var(--mono);font-size:10px;color:var(--muted);width:16px;">${i+1}</span>
            <img src="${p.logo}" style="width:20px;height:20px;border-radius:50%;object-fit:cover;" onerror="this.style.display='none'">
            <div>
              <div style="font-family:var(--mono);font-size:13px;font-weight:600;">${p.name}</div>
              <div style="font-family:var(--mono);font-size:10px;color:var(--muted);">${p.category}</div>
            </div>
          </div>
          <div style="text-align:right;">
            <div style="font-family:var(--mono);font-size:13px;font-weight:600;">${tvl}</div>
            <div style="font-family:var(--mono);font-size:11px;color:${isUp?'var(--green)':'var(--red)'};">${isUp?'+':''}${chg?.toFixed(2)||0}%</div>
          </div>
        </div>`;
      }).join('')}
      <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:8px;">Source: DefiLlama · Free API · No key</div>`;
  } catch(e) {
    if (el) el.innerHTML = `<div style="color:var(--muted);font-family:var(--mono);font-size:12px;padding:12px;">⚠ DeFi TVL: ${e.message}</div>`;
  }
}

// ── CRYPTO DERIVATIVES DASHBOARD ─────────────────────────────────────────────
async function fetchDerivatives() {
  const el = document.getElementById('derivativesPanel');
  if (!el) return;
  try {
    // Binance futures open interest
    const [oiRes, lsRes] = await Promise.allSettled([
      fetch('https://fapi.binance.com/fapi/v1/openInterest?symbol=BTCUSDT', {signal:AbortSignal.timeout(6000)}),
      fetch('https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=BTCUSDT&period=5m&limit=1', {signal:AbortSignal.timeout(6000)}),
    ]);

    let oiHtml = '', lsHtml = '';
    if (oiRes.status==='fulfilled' && oiRes.value.ok) {
      const oi = await oiRes.value.json();
      const oiVal = parseFloat(oi.openInterest);
      const oiUsd = oiVal * parseFloat(oi.time||0);
      oiHtml = `<div class="macro-card"><div class="macro-sym">BTC Open Interest</div><div class="macro-val">${fmtNum(oiVal,0)} BTC</div></div>`;
    }
    if (lsRes.status==='fulfilled' && lsRes.value.ok) {
      const ls = await lsRes.value.json();
      if (ls[0]) {
        const ratio = parseFloat(ls[0].longShortRatio);
        const longPct = parseFloat(ls[0].longAccount)*100;
        const shortPct= parseFloat(ls[0].shortAccount)*100;
        lsHtml = `<div class="macro-card">
          <div class="macro-sym">BTC Long/Short</div>
          <div class="macro-val ${ratio>1?'up':'dn'}">${ratio.toFixed(3)}</div>
          <div class="macro-hint">🟢 ${longPct.toFixed(1)}% long · 🔴 ${shortPct.toFixed(1)}% short</div>
        </div>`;
      }
    }
    el.innerHTML = `<div class="macro-grid">${oiHtml}${lsHtml}</div>
      <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:10px;">Binance Futures · Free public endpoints</div>`;
  } catch(e) {
    if (el) el.innerHTML = `<div style="color:var(--muted);font-family:var(--mono);font-size:12px;padding:12px;">⚠ Derivatives: ${e.message}</div>`;
  }
}

// ── GAS TRACKER (Ethereum) ────────────────────────────────────────────────────
async function fetchGasTracker() {
  const el = document.getElementById('gasTrackerPanel');
  if (!el) return;
  try {
    // Blocknative gas API (free, no key for basic)
    const res = await fetch('https://api.blocknative.com/gasprices/blockprices', {
      headers: { 'Authorization': '' }, signal: AbortSignal.timeout(6000)
    });
    if (!res.ok) throw new Error('HTTP '+res.status);
    const data = await res.json();
    const bp   = data.blockPrices?.[0];
    const prices = bp?.estimatedPrices || [];
    el.innerHTML = `
      <div class="macro-grid">
        ${prices.slice(0,4).map(p => `
          <div class="macro-card">
            <div class="macro-sym">${p.confidence}% confidence</div>
            <div class="macro-val">${p.maxFeePerGas} Gwei</div>
            <div class="macro-hint">Max: ${p.maxFeePerGas} · Priority: ${p.maxPriorityFeePerGas}</div>
          </div>`).join('')}
      </div>
      <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:8px;">Blocknative · Ethereum gas prices</div>`;
  } catch(e) {
    // Fallback: ethgasstation
    try {
      const res2 = await fetch('https://ethgasstation.info/json/ethgasAPI.json', {signal:AbortSignal.timeout(6000)});
      const d = await res2.json();
      el.innerHTML = `
        <div class="macro-grid">
          <div class="macro-card"><div class="macro-sym">Slow</div><div class="macro-val">${(d.safeLow/10).toFixed(1)}</div><div class="macro-hint">Gwei</div></div>
          <div class="macro-card"><div class="macro-sym">Standard</div><div class="macro-val">${(d.average/10).toFixed(1)}</div><div class="macro-hint">Gwei</div></div>
          <div class="macro-card"><div class="macro-sym">Fast</div><div class="macro-val">${(d.fast/10).toFixed(1)}</div><div class="macro-hint">Gwei</div></div>
          <div class="macro-card"><div class="macro-sym">Instant</div><div class="macro-val">${(d.fastest/10).toFixed(1)}</div><div class="macro-hint">Gwei</div></div>
        </div>
        <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:8px;">EthGasStation · Ethereum gas prices</div>`;
    } catch(e2) {
      if (el) el.innerHTML = `<div style="color:var(--muted);font-family:var(--mono);font-size:12px;padding:12px;">⚠ Gas tracker offline</div>`;
    }
  }
}

// ── MACRO: YIELD CURVE + DXY ─────────────────────────────────────────────────
async function fetchServerMacro(series) {
  const res = await fetch(`/api/research/macro?series=${encodeURIComponent(series)}`, { signal: AbortSignal.timeout(12000) });
  let j = null; try { j = await res.json(); } catch (e) {}
  if (!res.ok || !j || !j.ok) throw new Error((j && j.error) || ('HTTP ' + res.status));
  return j;
}

async function renderMacroCurve() {
  const el = document.getElementById('yieldCurvePanel');
  if (!el) return;
  el.innerHTML = '<div style="color:var(--muted);font-family:var(--mono);font-size:12px;padding:12px;">Loading yield data…</div>';

  // FRED via the local server: keyless CSV by default, official API when a FRED
  // key is saved in Settings → API keys. Falls back to the Yahoo values from the
  // Global Markets tab if the server cannot reach FRED.
  const ids = ['DGS2', 'DGS10', 'DGS30', 'DGS3MO', 'T10Y2Y', 'DTWEXBGS'];
  const settled = await Promise.allSettled(ids.map(fetchServerMacro));
  const byId = {}; ids.forEach((id, i) => { byId[id] = settled[i].status === 'fulfilled' ? settled[i].value : null; });
  const latest = id => byId[id] && byId[id].latest != null ? Number(byId[id].latest.value) : null;
  const asOf = id => byId[id] && byId[id].latest ? byId[id].latest.date : '';
  const delta = id => byId[id] && byId[id].change != null ? Number(byId[id].change) : null;

  const y2 = latest('DGS2'), y10 = latest('DGS10'), y30 = latest('DGS30'), y3m = latest('DGS3MO');
  let spread = latest('T10Y2Y');
  if (spread == null && y2 != null && y10 != null) spread = y10 - y2;
  const broadUsd = latest('DTWEXBGS');
  const stale = ids.some(id => byId[id] && byId[id].stale);
  const warning = ids.map(id => byId[id] && byId[id].warning).find(Boolean);
  const prov = ids.map(id => byId[id] && byId[id].provenance).find(Boolean);
  const tried = [];
  settled.forEach((r, i) => { if (r.status === 'rejected') tried.push({ provider: 'FRED ' + ids[i], error: r.reason && r.reason.message ? r.reason.message : String(r.reason) }); });
  const fb = ids.map(id => byId[id] && byId[id].provenance && byId[id].provenance.fallbackFrom).find(a => a && a.length) || [];
  const serverOk = [y2, y10, y30, y3m, spread, broadUsd].some(v => v != null);

  if (serverOk) {
    const inverted = spread != null && spread < 0;
    const bps = c => `${(Math.abs(c) * 100).toFixed(1)} bps`;
    const yCard = (label, val, id) => val == null ? '' : `<div class="macro-card">
        <div class="macro-sym">${label}</div>
        <div class="macro-val">${val.toFixed(2)}%</div>
        <div class="macro-hint" ${delta(id) != null ? `style="color:${delta(id) >= 0 ? 'var(--red)' : 'var(--green)'};"` : ''}>${delta(id) != null ? `${delta(id) >= 0 ? '▲' : '▼'} ${bps(delta(id))}` : (asOf(id) ? 'as of ' + asOf(id) : '')}</div>
      </div>`;
    let usdCard = '';
    if (broadUsd != null) {
      const d = delta('DTWEXBGS');
      const pct = d != null && broadUsd - d !== 0 ? (d / (broadUsd - d)) * 100 : null;
      usdCard = `<div class="macro-card">
        <div class="macro-sym">USD Broad Index</div>
        <div class="macro-val">${broadUsd.toFixed(2)}</div>
        <div class="macro-hint" ${pct != null ? `style="color:${pct >= 0 ? 'var(--green)' : 'var(--red)'};"` : ''}>${pct != null ? `${pct >= 0 ? '▲' : '▼'} ${Math.abs(pct).toFixed(2)}%` : (asOf('DTWEXBGS') ? 'as of ' + asOf('DTWEXBGS') : '')}</div>
      </div>`;
    }
    el.innerHTML = `
      <div class="macro-grid">
        ${spread != null ? `<div class="macro-card">
          <div class="macro-sym">2Y-10Y Spread</div>
          <div class="macro-val ${inverted ? 'dn' : 'up'}">${spread.toFixed(2)}%</div>
          <div class="macro-hint">${inverted ? '⚠ Inverted (recession signal)' : '✓ Normal curve'}</div>
        </div>` : ''}
        ${yCard('US 2Y Yield', y2, 'DGS2')}
        ${yCard('US 10Y Yield', y10, 'DGS10')}
        ${yCard('US 30Y Yield', y30, 'DGS30')}
        ${yCard('US 3M T-Bill', y3m, 'DGS3MO')}
        ${usdCard}
      </div>
      <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:10px;">
        Data: ${esc(prov && prov.source || 'FRED')} · ${spread == null ? '' : (inverted ? '⚠ Yield curve inverted — historically precedes recession by 12-18 months' : 'Yield curve healthy')}
        ${stale ? `<div style="color:var(--amber);margin-top:4px;">⚠ ${esc(warning || 'FRED unreachable — showing last good data')}</div>` : ''}
        ${(tried.length || fb.length) ? `<div style="margin-top:4px;">Tried: ${[...fb, ...tried].map(t => esc(t.provider + ' — ' + t.error)).join(' · ')}</div>` : ''}
      </div>`;
    return;
  }

  // Fallback: live global markets data (Yahoo, loaded on the Global Markets tab)
  const t10 = globalMarkets.find(g=>g.sym==='US 10Y');
  const t2  = globalMarkets.find(g=>g.sym==='US 2Y');
  const t30 = globalMarkets.find(g=>g.sym==='US 30Y');
  const dxy = globalMarkets.find(g=>g.sym==='DXY');

  if (!t10||!t2) { el.innerHTML='<div style="color:var(--muted);font-family:var(--mono);font-size:12px;padding:12px;line-height:1.7;">⚠ Yield data unavailable — FRED is unreachable from the server and Global Markets has not loaded.<br>Check your connection, then press Refresh All.</div>'; return; }

  const spreadY = safeNum(t10.val) - safeNum(t2.val);
  const invertedY = spreadY < 0;

  el.innerHTML = `
    <div class="macro-grid">
      <div class="macro-card">
        <div class="macro-sym">2Y-10Y Spread</div>
        <div class="macro-val ${invertedY?'dn':'up'}">${spreadY.toFixed(2)}%</div>
        <div class="macro-hint">${invertedY?'⚠ Inverted (recession signal)':'✓ Normal curve'}</div>
      </div>
      <div class="macro-card">
        <div class="macro-sym">US 2Y Yield</div>
        <div class="macro-val">${safeNum(t2.val).toFixed(2)}%</div>
        <div class="macro-hint" style="color:${t2.chg>=0?'var(--red)':'var(--green)'};">${t2.chg>=0?'▲':'▼'} ${Math.abs(t2.chg).toFixed(2)}bps</div>
      </div>
      <div class="macro-card">
        <div class="macro-sym">US 10Y Yield</div>
        <div class="macro-val">${safeNum(t10.val).toFixed(2)}%</div>
        <div class="macro-hint" style="color:${t10.chg>=0?'var(--red)':'var(--green)'};">${t10.chg>=0?'▲':'▼'} ${Math.abs(t10.chg).toFixed(2)}bps</div>
      </div>
      ${t30?`<div class="macro-card">
        <div class="macro-sym">US 30Y Yield</div>
        <div class="macro-val">${safeNum(t30.val).toFixed(2)}%</div>
        <div class="macro-hint" style="color:${t30.chg>=0?'var(--red)':'var(--green)'};">${t30.chg>=0?'▲':'▼'} ${Math.abs(t30.chg).toFixed(2)}bps</div>
      </div>`:''}
      ${dxy?`<div class="macro-card">
        <div class="macro-sym">DXY Dollar Index</div>
        <div class="macro-val">${safeNum(dxy.val).toFixed(2)}</div>
        <div class="macro-hint" style="color:${dxy.chg>=0?'var(--green)':'var(--red)'};">${dxy.chg>=0?'▲':'▼'} ${Math.abs(dxy.chg).toFixed(2)}%</div>
      </div>`:''}
    </div>
    <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:10px;">
      Data: Yahoo Finance (fallback — FRED unreachable) · ${invertedY?'⚠ Yield curve inverted — historically precedes recession by 12-18 months':'Yield curve healthy'}
    </div>`;
}

// ── STRESS TEST ───────────────────────────────────────────────────────────────
function runStressTest() {
  const scenario = document.getElementById('stressScenario')?.value || 'crypto_crash';
  const el = document.getElementById('stressResult');
  if (!el) return;
  const env = typeof getEnv === 'function' ? getEnv() : 'crypto';
  const fxOnly = env === 'forex';

  const SCENARIOS = {
    crypto_crash:  { name:'Crypto Crash -40%',   crypto:-40, stock:-5,  forex:0,   color:'var(--red)'   },
    stock_bear:    { name:'Stock Bear Market -30%',crypto:-15, stock:-30, forex:2,   color:'var(--red)'   },
    usd_surge:     { name:'USD Surge +10%',        crypto:-12, stock:-3,  forex:-8,  color:'var(--amber)' },
    rate_hike:     { name:'Fed Rate Hike Shock',   crypto:-20, stock:-15, forex:5,   color:'var(--amber)' },
    bull_run:      { name:'Crypto Bull +100%',     crypto:100, stock:10,  forex:-2,  color:'var(--green)' },
    black_swan:    { name:'Black Swan -60%',        crypto:-60, stock:-40, forex:10,  color:'var(--red)'   },
  };

  const sc  = SCENARIOS[scenario] || SCENARIOS.usd_surge;
  let impact = 0;
  positions.forEach(p => {
    const pctChg = sc[p.type] / 100 || 0;
    impact += posDisplayValue(p) * pctChg;
  });
  const total = totalPortfolioValue();
  const pct   = (impact/total*100).toFixed(2);
  const isPos = impact >= 0;
  const impactCols = fxOnly
    ? [['FX IMPACT', sc.forex]]
    : [['CRYPTO IMPACT', sc.crypto], ['STOCKS IMPACT', sc.stock], ['FX IMPACT', sc.forex]];

  el.innerHTML = `
    <div style="background:var(--bg3);border:1px solid ${isPos?'rgba(0,212,170,.3)':'rgba(255,77,106,.3)'};border-radius:8px;padding:16px;">
      <div style="font-family:var(--mono);font-size:14px;font-weight:700;margin-bottom:10px;">${sc.name}</div>
      <div style="display:grid;grid-template-columns:repeat(${impactCols.length},minmax(0,1fr));gap:10px;margin-bottom:12px;">
        ${impactCols.map(([label, val]) => `<div><div style="font-family:var(--mono);font-size:10px;color:var(--muted);">${label}</div><div style="font-family:var(--mono);font-size:16px;font-weight:700;color:${val>=0?'var(--green)':'var(--red)'};">${val>=0?'+':''}${val}%</div></div>`).join('')}
      </div>
      <div style="border-top:1px solid var(--border);padding-top:12px;">
        <div style="font-family:var(--mono);font-size:12px;color:var(--muted);margin-bottom:4px;">PORTFOLIO IMPACT</div>
        <div style="font-family:var(--mono);font-size:28px;font-weight:700;color:${isPos?'var(--green)':'var(--red)'};">${isPos?'+':'-'}$${fmtNum(Math.abs(impact))}</div>
        <div style="font-family:var(--mono);font-size:14px;color:${isPos?'var(--green)':'var(--red)'};">${isPos?'+':''}${pct}% of portfolio</div>
        <div style="font-family:var(--mono);font-size:12px;color:var(--muted);margin-top:6px;">Portfolio after: $${fmtNum(total+impact)}</div>
      </div>
    </div>`;
}

// ── INIT ALL MACRO ────────────────────────────────────────────────────────────
let _macroDashEnv = null, _macroDashAt = 0, _macroDashPending = null;
function renderMacroDashboard(force) {
  renderMacroCurve();
  const env = typeof getEnv === 'function' ? getEnv() : 'crypto';
  if (env === 'forex') {
    // Crypto-only macro blocks are hidden in the Forex workspace — don't fetch them.
    _macroDashEnv = 'forex'; _macroDashAt = 0;
    ['fundingRatesPanel','derivativesPanel','gasTrackerPanel','defiTVLPanel'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '<div style="color:var(--muted);font-family:var(--mono);font-size:12px;padding:12px;">Hidden in Forex workspace.</div>';
    });
    return;
  }
  const now = Date.now();
  if (!force) {
    if (_macroDashPending === env) return;
    if (_macroDashEnv === env && now - _macroDashAt < 90000) return;
  }
  _macroDashEnv = env; _macroDashAt = now; _macroDashPending = env;
  Promise.allSettled([fetchFundingRates(), fetchDerivatives(), fetchDefiTVL(), fetchGasTracker()])
    .finally(() => { if (_macroDashPending === env) _macroDashPending = null; });
}

// Called by main.js on environment switch: keep stress controls + hint in sync.
window._syncMacroForEnv = function (env) {
  const hint = document.getElementById('stressEnvHint');
  if (hint) hint.textContent = env === 'forex'
    ? 'FX-only scenarios · applies to your FX positions'
    : 'Applies to crypto + equity positions';
  const sel = document.getElementById('stressScenario');
  if (sel && env === 'forex' && (sel.value === 'crypto_crash' || sel.value === 'bull_run')) sel.value = 'usd_surge';
  const res = document.getElementById('stressResult');
  if (res) res.innerHTML = '';
};
