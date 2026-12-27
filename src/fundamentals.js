/**
 * fundamentals.js — universal fundamentals card (stock, crypto, forex).
 *
 * All data is fetched by the NEXUS server via /api/research/fundamentals,
 * which walks the provider registry fallback chain:
 *   stocks:  FMP → Finnhub → Yahoo (server-side session) → SEC EDGAR → Alpha Vantage
 *   crypto:  CoinGecko (keyless or Demo key)
 *   forex:   Frankfurter / ECB daily reference rates
 * Keys never reach the browser. If every source fails the last good cached
 * value is shown (marked stale) instead of an empty panel.
 */
const _fundCache = {};

function _fundProvTag(p) {
  if (!p) return '';
  const cls = p.stale || p.cached && p.ageMs > 15 * 60 * 1000 ? 'stale' : '';
  const age = p.fetchedAt ? _fundAge(p.fetchedAt) : '';
  const key = p.keyUsed === 'file' ? 'vault key' : p.keyUsed === 'env' ? 'environment key' : 'keyless';
  const bits = [p.source, key, p.cached ? `cached ${age}` : age];
  if (p.stale) bits.push('STALE');
  return `<span class="prov-tag ${cls}" title="Fetched ${esc(p.fetchedAt || '')}">${p.stale ? '⚠' : '<span class="dot"></span>'} ${esc(bits.filter(Boolean).join(' · '))}</span>`;
}
function _fundAge(iso) {
  const t = Date.parse(iso);
  if (!isFinite(t)) return '';
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86400) + 'd ago';
}

async function fetchFundamentals(sym, type = 'auto') {
  const key = `${String(type || 'auto')}:${String(sym || '').toUpperCase()}`;
  if (_fundCache[key] && Date.now() - _fundCache[key].ts < 120000) return _fundCache[key].data;
  const res = await fetch(`/api/research/fundamentals?symbol=${encodeURIComponent(sym)}&type=${encodeURIComponent(type || 'auto')}`, { credentials: 'same-origin' });
  let json = null;
  try { json = await res.json(); } catch (_) {}
  if (!res.ok || !json || !json.ok) {
    const err = new Error((json && json.error) || `Request failed (HTTP ${res.status})`);
    err.tried = json && json.tried;
    err.status = res.status;
    throw err;
  }
  _fundCache[key] = { data: json.data, ts: Date.now() };
  return json.data;
}

function _fundVal(v, kind) {
  if (v == null || v === '' || (typeof v === 'number' && !isFinite(v))) return '—';
  if (kind === 'money') {
    const a = Math.abs(v);
    if (a >= 1e12) return '$' + (v / 1e12).toFixed(2) + 'T';
    if (a >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (v / 1e6).toFixed(2) + 'M';
    if (a >= 1e3) return '$' + v.toLocaleString('en-US', { maximumFractionDigits: 1 });
    return '$' + Number(v).toLocaleString('en-US', { maximumFractionDigits: 4 });
  }
  if (kind === 'pct') return (Number(v) * 100).toFixed(2) + '%';
  if (kind === 'pctRaw') return (Number(v) >= 0 ? '+' : '') + Number(v).toFixed(2) + '%';
  if (kind === 'price') return '$' + Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  if (kind === 'num') return Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (kind === 'compact') {
    const a = Math.abs(Number(v));
    if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    if (a >= 1e3) return (v / 1e3).toFixed(2) + 'K';
    return String(v);
  }
  return esc(String(v));
}

function _fundCard(label, value, cls) {
  return `<div class="fund-card"><div class="fund-l">${esc(label)}</div><div class="fund-v ${cls || ''}">${value}</div></div>`;
}

function _fundTriedHtml(tried) {
  if (!Array.isArray(tried) || !tried.length) return '';
  return `<div style="margin-top:10px;font-family:var(--mono);font-size:10px;color:var(--muted);line-height:1.6;">Tried: ${tried.map(t => `${esc(t.provider)} — ${esc(t.error)}`).join(' · ')}</div>`;
}

async function renderFundamentals(sym, type) {
  const el = document.getElementById('fundamentalsPanel');
  if (!el) return;
  const input = document.getElementById('fundSymInput');
  const typeSel = document.getElementById('fundTypeSelect');
  sym = String(sym || (input && input.value) || document.getElementById('fundSymSelect')?.value || '').trim();
  type = type || (typeSel && typeSel.value) || 'auto';
  if (!sym) {
    el.innerHTML = `<div style="padding:24px;text-align:center;font-family:var(--mono);font-size:12px;color:var(--muted);">Enter a stock ticker (AAPL), crypto symbol (BTC) or forex pair (EUR/USD).</div>`;
    return;
  }
  if (input) input.value = sym;
  el.innerHTML = `<div style="font-family:var(--mono);font-size:12px;color:var(--muted);padding:16px;">Loading ${esc(sym)} — walking the provider fallback chain…</div>`;
  let d;
  try {
    d = await fetchFundamentals(sym, type);
  } catch (e) {
    el.innerHTML = `<div style="font-family:var(--mono);font-size:12px;padding:16px;line-height:1.6;">
      <div style="color:var(--amber);">⚠ No fundamentals source could answer for ${esc(sym)}.</div>
      <div style="color:var(--muted);margin-top:6px;">${esc(e.message || '')}</div>
      ${_fundTriedHtml(e.tried)}
      <div style="color:var(--muted);margin-top:10px;">Add a free key in <b>Tools → ⚙️ Settings</b> (FMP, Finnhub, Twelve Data, CryptoPanic…), or try another symbol/asset type.</div>
    </div>`;
    return;
  }
  const p = d.provenance || {};
  const title = `${esc(d.name || d.symbol)} <span style="color:var(--muted);font-weight:400;">(${esc(d.symbol)})</span>`;
  let grid = '';
  let extra = '';
  if (d.type === 'crypto') {
    grid = [
      _fundCard('Price', _fundVal(d.price, 'price')),
      _fundCard('Market Cap', _fundVal(d.marketCap, 'money')),
      _fundCard('24h Change', _fundVal(d.change24h, 'pctRaw'), d.change24h >= 0 ? 'up' : 'dn'),
      _fundCard('30d Change', _fundVal(d.change30d, 'pctRaw'), d.change30d >= 0 ? 'up' : 'dn'),
      _fundCard('24h Volume', _fundVal(d.volume24h, 'money')),
      _fundCard('Fully Diluted', _fundVal(d.fullyDiluted, 'money')),
      _fundCard('Circulating Supply', d.circulatingSupply != null ? _fundVal(d.circulatingSupply, 'compact') + ' ' + esc(d.symbol) : '—'),
      _fundCard('Total / Max Supply', (d.totalSupply != null ? _fundVal(d.totalSupply, 'compact') : '—') + ' / ' + (d.maxSupply != null ? _fundVal(d.maxSupply, 'compact') : '—')),
      _fundCard('All-time High', _fundVal(d.ath, 'price')),
      _fundCard('From ATH', _fundVal(d.athChange, 'pctRaw'), d.athChange >= 0 ? 'up' : 'dn'),
      _fundCard('Rank', d.rank ? '#' + esc(String(d.rank)) : '—'),
      _fundCard('Categories', d.categories && d.categories.length ? esc(d.categories.slice(0, 2).join(', ')) : '—'),
    ].join('');
    if (d.description) extra += `<div style="margin-top:12px;font-size:12px;line-height:1.6;color:var(--muted2);">${esc(d.description)}</div>`;
  } else if (d.type === 'forex') {
    const chgCls = d.change30d >= 0 ? 'up' : 'dn';
    grid = [
      _fundCard('Exchange Rate', d.rate != null ? `<span>${Number(d.rate).toFixed(5)}</span>` : '—'),
      _fundCard('Pair', `${esc(d.base)}/${esc(d.quote)}`),
      _fundCard('30d Change', _fundVal(d.change30d, 'pctRaw'), chgCls),
      _fundCard('30d High', d.high30d != null ? Number(d.high30d).toFixed(5) : '—'),
      _fundCard('30d Low', d.low30d != null ? Number(d.low30d).toFixed(5) : '—'),
      _fundCard('Reference Date', d.date ? esc(d.date) : '—'),
    ].join('');
    if (d.history && d.history.length) {
      const vals = d.history.slice(-30).map(x => x.value);
      const mn = Math.min(...vals), mx = Math.max(...vals);
      const w = 280, h = 46;
      const pts = vals.map((v, i) => `${(i / Math.max(1, vals.length - 1) * w).toFixed(1)},${(h - ((v - mn) / Math.max(1e-9, mx - mn)) * (h - 4) - 2).toFixed(1)}`).join(' ');
      extra += `<div style="margin-top:14px;"><div class="fund-l" style="margin-bottom:6px;">30-DAY ECB REFERENCE RATE</div><svg viewBox="0 0 ${w} ${h}" width="100%" height="56" preserveAspectRatio="none"><polyline fill="none" stroke="var(--accent)" stroke-width="1.6" points="${pts}"/></svg></div>`;
    }
    if (d.description) extra += `<div style="margin-top:10px;font-size:12px;color:var(--muted2);">${esc(d.description)}</div>`;
  } else {
    const upside = d.target && d.price ? ((d.target - d.price) / d.price * 100) : null;
    const recColor = { buy: 'var(--green)', strongbuy: 'var(--green)', hold: 'var(--amber)', sell: 'var(--red)', strongsell: 'var(--red)' }[d.recommendation] || 'var(--muted)';
    grid = [
      _fundCard('Price', _fundVal(d.price, 'price')),
      _fundCard('Day Change', _fundVal(d.changePct, 'pctRaw'), d.changePct >= 0 ? 'up' : 'dn'),
      _fundCard('P/E Ratio', d.pe != null ? Number(d.pe).toFixed(1) : '—'),
      _fundCard('Fwd P/E', d.fwdPe != null ? Number(d.fwdPe).toFixed(1) : '—'),
      _fundCard('EPS', d.eps != null ? '$' + Number(d.eps).toFixed(2) : '—'),
      _fundCard('Market Cap', _fundVal(d.marketCap, 'money')),
      _fundCard('52W High', _fundVal(d.w52h, 'price')),
      _fundCard('52W Low', _fundVal(d.w52l, 'price')),
      _fundCard('Beta', d.beta != null ? Number(d.beta).toFixed(2) : '—'),
      _fundCard('Dividend Yield', d.dividendYield != null ? (Number(d.dividendYield) * 100).toFixed(2) + '%' : '—'),
      _fundCard('Analyst Target', d.target != null ? _fundVal(d.target, 'price') + (upside != null ? ` (${upside >= 0 ? '+' : ''}${upside.toFixed(1)}%)` : '') : '—', upside >= 0 ? 'up' : 'dn'),
      _fundCard('Recommendation', d.recommendation ? `<span style="color:${recColor};text-transform:uppercase;">${esc(d.recommendation)}</span>` : '—'),
      _fundCard('Revenue Growth', d.revenueGrowth != null ? (Number(d.revenueGrowth) * 100).toFixed(1) + '%' : '—', d.revenueGrowth >= 0 ? 'up' : 'dn'),
      _fundCard('Gross Margin', d.grossMargins != null ? (Number(d.grossMargins) * 100).toFixed(1) + '%' : '—'),
      _fundCard('Revenue (SEC)', d.revenue != null ? _fundVal(d.revenue, 'money') : '—'),
      _fundCard('Net Income (SEC)', d.netIncome != null ? _fundVal(d.netIncome, 'money') : '—'),
    ].join('');
    if (d.earningsDate) extra += `<div style="margin-top:12px;padding:10px;background:rgba(245,166,35,.08);border:1px solid rgba(245,166,35,.2);border-radius:6px;font-family:var(--mono);font-size:12px;color:var(--amber);">📅 Next Earnings: ${new Date(d.earningsDate * 1000).toLocaleDateString('en', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</div>`;
    if (d.sector) extra += `<div style="margin-top:10px;font-family:var(--mono);font-size:11px;color:var(--muted);">Sector: ${esc(d.sector)}</div>`;
    if (d.description) extra += `<div style="margin-top:8px;font-size:12px;line-height:1.6;color:var(--muted2);">${esc(d.description)}</div>`;
  }
  el.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px;">
      <div style="font-family:var(--mono);font-size:13px;font-weight:700;color:var(--text);">${title} <span class="badge ${d.type === 'crypto' ? 'badge-purple' : d.type === 'forex' ? 'badge-blue' : 'badge-green'}" style="margin-left:6px;">${esc(d.type)}</span></div>
      ${_fundProvTag(p)}
    </div>
    <div style="background:var(--bg3);border:1px solid var(--border);border-radius:7px;padding:10px 12px;margin-bottom:12px;font-family:var(--mono);font-size:11.5px;color:var(--muted2);line-height:1.5;">
      <b style="color:var(--text);">What this means:</b> ${esc(d.summary || '—')}
    </div>
    ${d.warning ? `<div style="margin-bottom:10px;font-family:var(--mono);font-size:11px;color:var(--amber);">⚠ ${esc(d.warning)}</div>` : ''}
    <div class="fund-grid">${grid}</div>
    ${extra}
    <div style="font-family:var(--mono);font-size:10px;color:var(--muted);margin-top:12px;">
      Source: ${esc(p.source || '—')} · ${p.cached ? 'cached' : 'live fetch'} ${p.fetchedAt ? _fundAge(p.fetchedAt) : ''} · Configure keys in Tools → ⚙️ Settings · Not financial advice
    </div>`;
}
