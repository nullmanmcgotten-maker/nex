'use strict';
/**
 * research.js — Phase 0/1 data backbone for NEXUS.
 *
 * - /api/research/sources      registry + key status (masked) + usage + health
 * - /api/research/keys         save key fields into the server-side vault
 * - /api/research/keys/delete  remove a file-stored key field
 * - /api/research/keys/test    test a provider with typed or saved credentials
 * - /api/research/test-all     test every source (keyless + configured)
 * - /api/research/fundamentals ?symbol=&type=  stock/crypto/forex card
 * - /api/research/calendar     server-side economic calendar (no CORS proxy)
 * - /api/research/macro        ?series=DGS10  FRED series with fallback
 * - /api/research/candles      ?symbol=EUR/USD&tf=1d&limit=200  forex candles
 * - /api/research/telegram/send server-side Telegram test alert
 *
 * SECURITY: every endpoint is loopback-only + Host/Origin checked (same guard
 * shape as lab/api.js). State-changing calls require X-Nexus-Settings: 1.
 * Secrets never leave the server: status responses only contain masked hints.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { describeError } = require('./httpJson');
const { createKeyVault } = require('./keyVault');
const {
  PROVIDERS, NEEDS, getProvider, fieldKey, resolveValues, providerStatus, providerInfo,
} = require('./providers');
const { createGovernor } = require('./governor');

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const HOST_OK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const ORIGIN_OK = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const UA = 'Mozilla/5.0 (compatible; NexusPortfolio/4.1; +local-research)';
const MAX_BODY = 64 * 1024;
const FIAT = new Set(['USD','EUR','GBP','JPY','CHF','AUD','CAD','NZD','CNY','SEK','NOK','DKK','PLN','CZK','HUF','TRY','ZAR','MXN','BRL','INR','KRW','SGD','HKD','THB','IDR','PHP','MYR','ILS','AED','SAR','RUB','RON','BGN','ISK']);
const CRYPTO = new Set(['BTC','ETH','SOL','XRP','BNB','DOGE','ADA','AVAX','DOT','LINK','LTC','MATIC','POL','TRX','TON','SHIB','PEPE','SUI','NEAR','APT','ARB','OP','ATOM','UNI','XLM','BCH','ETC','FIL','ICP','HBAR','VET','INJ','WIF','BONK','HYPE','AAVE','MKR','GRT','ALGO','RNDR','RENDER','FET','TIA','SEI','STX','IMX','LDO','QNT','TAO','ENA','JUP','WLD','ONDO','PENDLE','FTM','S','MOVE','KAS','XMR','CRO','OKB','LEO','USDT','USDC','DAI','WBTC','WETH']);

function getSetCookies(res) {
  try {
    if (res.headers && typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie() || [];
    const raw = res.headers && typeof res.headers.get === 'function' ? res.headers.get('set-cookie') : null;
    if (!raw) return [];
    return Array.isArray(raw) ? raw : [raw];
  } catch (_) { return []; }
}

async function defaultRequest(url, opts = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs || 20000);
  if (timer.unref) timer.unref();
  try {
    const res = await fetch(url, {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: opts.body,
      signal: ctl.signal,
      redirect: 'follow',
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return {
      status: res.status,
      ok: res.ok,
      text,
      json,
      headers: { get: (k) => res.headers.get(k), getSetCookie: () => (typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []) },
    };
  } catch (e) {
    throw new Error(e && e.name === 'AbortError' ? 'timeout' : describeError(e));
  } finally {
    clearTimeout(timer);
  }
}

function redact(msg, secrets) {
  let s = String(msg || '');
  for (const v of secrets || []) {
    if (v && String(v).length >= 4) s = s.split(String(v)).join('••••');
  }
  return s.length > 240 ? s.slice(0, 237) + '…' : s;
}

function httpError(res, secrets) {
  let msg = `HTTP ${res.status}`;
  if (res.status === 401 || res.status === 403) msg = `Key rejected (HTTP ${res.status})`;
  else if (res.status === 429) msg = 'Rate limited (HTTP 429)';
  else if (res.status === 404) msg = 'Endpoint not found (HTTP 404) — provider API may have changed';
  else {
    const j = res.json;
    let detail = j && (j.error || j.message || j['Error Message'] || j.Note || j.Information || j.detail);
    if (detail && typeof detail === 'object') detail = detail.message || JSON.stringify(detail);
    if (detail) msg += ': ' + String(detail).slice(0, 160);
  }
  return new Error(redact(msg, secrets));
}

function firstSentence(text) {
  if (!text) return '';
  const plain = String(text).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!plain) return '';
  const m = plain.match(/^.{0,220}?[.!?](\s|$)/);
  return (m ? m[0] : plain.slice(0, 220)).trim();
}

function fmtCompact(n) {
  const v = Number(n);
  if (!isFinite(v) || v === 0) return '—';
  const a = Math.abs(v);
  if (a >= 1e12) return '$' + (v / 1e12).toFixed(2) + 'T';
  if (a >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return '$' + (v / 1e6).toFixed(2) + 'M';
  if (a >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
  return '$' + v.toFixed(2);
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '' || v === 'None' || v === '-' || v === '.') return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

function createResearch(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || process.env.NEXUS_DATA || path.join(__dirname, '..', 'data'));
  const vault = opts.vault || createKeyVault({
    file: opts.secretsFile || process.env.NEXUS_SECRETS_FILE || path.join(dataDir, 'secrets.json'),
    ...(opts.env ? { env: opts.env } : {}),
  });
  const governor = opts.governor || createGovernor({
    providers: PROVIDERS,
    storeFile: opts.usageFile === undefined ? path.join(dataDir, 'usage.json') : opts.usageFile,
    now: opts.now,
  });
  const customRequest = typeof opts.request === 'function';
  const request = opts.request || defaultRequest;
  const now = opts.now || (() => Date.now());

  const health = {}; // providerId -> { ok, message, checkedAt, latencyMs, lastOk, lastError }
  const cache = new Map(); // key -> { ts, value }
  let yahooAuth = null;

  function cacheKey(parts) { return parts.join('|'); }
  function getCache(key, ttlMs) {
    const c = cache.get(key);
    if (!c) return null;
    const age = now() - c.ts;
    if (age <= ttlMs) return { value: c.value, age, stale: false };
    return { value: c.value, age, stale: true };
  }
  function setCache(key, value) { cache.set(key, { ts: now(), value }); }

  function recordHealth(id, ok, message, latencyMs) {
    const prev = health[id] || {};
    health[id] = {
      ok,
      message: message || (ok ? 'OK' : 'Failed'),
      checkedAt: new Date(now()).toISOString(),
      latencyMs: latencyMs == null ? null : Math.round(latencyMs),
      lastOk: ok ? now() : (prev.lastOk || null),
      lastError: ok ? (prev.lastError || null) : now(),
    };
  }

  function secretsOf(values) { return Object.values(values || {}).filter(v => v && typeof v === 'string'); }

  function validateValues(provider, values) {
    for (const f of provider.fields) {
      const v = values[f.key];
      if (!v) continue;
      if (f.pattern && !new RegExp(f.pattern).test(v)) throw new Error(`${f.label}: ${f.patternMessage || 'invalid format'}`);
      if (v.length > 1024) throw new Error(`${f.label} is too long`);
      if (/[\x00-\x1f\x7f]/.test(v)) throw new Error(`${f.label} contains invalid characters`);
    }
    const missing = provider.fields.filter(f => f.required !== false && !values[f.key]);
    if (missing.length) throw new Error(`Missing ${missing.map(f => f.label).join(', ')}`);
  }

  async function rawCall(provider, priority, fn) {
    const check = governor.canUse(provider.id, priority);
    if (!check.ok) {
      const e = new Error(`Budget: ${check.reason}`);
      e.budget = true;
      throw e;
    }
    const t0 = now();
    try {
      const out = await fn();
      governor.record(provider.id);
      recordHealth(provider.id, true, 'ok', now() - t0);
      return out;
    } catch (e) {
      recordHealth(provider.id, false, redact(e.message, []), now() - t0);
      throw e;
    }
  }

  async function reqJson(url, options, secrets) {
    const res = await request(url, options);
    if (!res.ok) throw httpError(res, secrets);
    if (res.json !== null && res.json !== undefined) return res.json;
    try { return JSON.parse(res.text); } catch (_) { throw new Error('bad JSON response'); }
  }

  // ── Yahoo server-side session (cookie + crumb) ─────────────────────────
  async function getYahooAuth(force) {
    if (!force && yahooAuth && now() - yahooAuth.ts < 30 * 60 * 1000) return yahooAuth;
    let cookie = '';
    try {
      const r = await request('https://fc.yahoo.com/', { headers: { 'User-Agent': UA, 'Accept': '*/*' }, timeoutMs: 10000 });
      const sc = getSetCookies(r);
      cookie = sc.map(c => String(c).split(';')[0]).filter(Boolean).join('; ');
    } catch (_) { /* cookie may still be optional for some endpoints */ }
    let crumb = '';
    try {
      const r2 = await request('https://query1.finance.yahoo.com/v1/test/getcrumb', {
        headers: { 'User-Agent': UA, ...(cookie ? { Cookie: cookie } : {}) }, timeoutMs: 10000,
      });
      if (r2.ok && r2.text && r2.text.length < 80 && !r2.text.includes('<')) crumb = r2.text.trim();
    } catch (_) {}
    yahooAuth = { cookie, crumb, ts: now() };
    return yahooAuth;
  }

  function yv(x) { return x && typeof x === 'object' && !Array.isArray(x) ? (x.raw !== undefined ? x.raw : x) : x; }

  async function fetchYahooSummary(symbol) {
    const auth = await getYahooAuth();
    const mods = 'price,summaryDetail,defaultKeyStatistics,financialData,recommendationTrend,calendarEvents';
    const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=${mods}${auth.crumb ? '&crumb=' + encodeURIComponent(auth.crumb) : ''}`;
    const res = await request(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json', ...(auth.cookie ? { Cookie: auth.cookie } : {}) }, timeoutMs: 15000 });
    if (res.status === 401 || res.status === 403) {
      const fresh = await getYahooAuth(true);
      if (fresh.crumb || fresh.cookie) {
        const url2 = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=${mods}${fresh.crumb ? '&crumb=' + encodeURIComponent(fresh.crumb) : ''}`;
        const res2 = await request(url2, { headers: { 'User-Agent': UA, 'Accept': 'application/json', ...(fresh.cookie ? { Cookie: fresh.cookie } : {}) }, timeoutMs: 15000 });
        if (res2.ok) return res2.json;
        throw httpError(res2, []);
      }
    }
    if (!res.ok) throw httpError(res, []);
    let json = res.json;
    if (!json) { try { json = JSON.parse(res.text); } catch (_) { throw new Error('bad JSON response'); } }
    return json;
  }

  // ── provider test routines ─────────────────────────────────────────────
  const TESTS = {
    async fmp(v) {
      const j = await reqJson(`https://financialmodelingprep.com/api/v3/quote/${encodeURIComponent('AAPL')}?apikey=${encodeURIComponent(v.apiKey)}`, {}, secretsOf(v));
      if (Array.isArray(j) && j[0] && numOrNull(j[0].price) != null) return { message: 'Key valid — quote AAPL ok' };
      const m = j && j['Error Message'] ? j['Error Message'] : (Array.isArray(j) && !j.length ? 'empty response (check plan/symbol access)' : 'unexpected response');
      throw new Error(redact(m, secretsOf(v)));
    },
    async finnhub(v) {
      const j = await reqJson(`https://finnhub.io/api/v1/quote?symbol=AAPL&token=${encodeURIComponent(v.apiKey)}`, {}, secretsOf(v));
      if (j && numOrNull(j.c) != null) return { message: `Key valid — AAPL ${j.c}` };
      throw new Error('Unexpected response (missing quote)');
    },
    async alphavantage(v) {
      const j = await reqJson(`https://www.alphavantage.co/query?function=OVERVIEW&symbol=AAPL&apikey=${encodeURIComponent(v.apiKey)}`, {}, secretsOf(v));
      if (j && j.Error && j.Error !== 'None') throw new Error(redact(String(j.Error), secretsOf(v)));
      if (j && (j.Information || j.Note)) return { message: 'Key accepted, but rate-limited right now: ' + redact(String(j.Information || j.Note), secretsOf(v)).slice(0, 100) };
      if (j && j.Symbol) return { message: 'Key valid — OVERVIEW ok' };
      throw new Error('Unexpected response (no Symbol)');
    },
    async twelvedata(v) {
      const j = await reqJson(`https://api.twelvedata.com/time_series?symbol=EUR/USD&interval=1day&outputsize=1&apikey=${encodeURIComponent(v.apiKey)}`, {}, secretsOf(v));
      if (j && Array.isArray(j.values) && j.values.length) return { message: 'Key valid — EUR/USD daily candle ok' };
      throw new Error(redact((j && (j.message || j.error)) || 'Unexpected response', secretsOf(v)));
    },
    async fred(v) {
      const j = await reqJson(`https://api.stlouisfed.org/fred/series/observations?series_id=DGS10&api_key=${encodeURIComponent(v.apiKey)}&file_type=json&limit=1&sort_order=desc`, {}, secretsOf(v));
      if (j && Array.isArray(j.observations)) return { message: 'Key valid — DGS10 observation ok' };
      throw new Error(redact((j && (j.error_message || j.error)) || 'Unexpected response', secretsOf(v)));
    },
    async coingecko(v) {
      const headers = { 'Accept': 'application/json' };
      if (v.demoKey) headers['x-cg-demo-api-key'] = v.demoKey;
      const j = await reqJson('https://api.coingecko.com/api/v3/ping', { headers }, secretsOf(v));
      if (j && (j.gecko_says || j.status)) return { message: v.demoKey ? 'Demo key valid — ping ok' : 'Keyless ping ok' };
      throw new Error('Unexpected response');
    },
    async coinmarketcal(v) {
      const j = await reqJson('https://api.coinmarketcal.com/v1/events?max=1&page=1', { headers: { 'x-api-key': v.apiKey, 'Accept': 'application/json' } }, secretsOf(v));
      if (Array.isArray(j) || (j && Array.isArray(j.events)) || (j && j.data)) return { message: 'Key valid — events endpoint ok' };
      throw new Error(redact((j && (j.message || j.error)) || 'Unexpected response', secretsOf(v)));
    },
    async cryptopanic(v) {
      const j = await reqJson(`https://cryptopanic.com/api/v1/posts/?auth_token=${encodeURIComponent(v.apiKey)}&public=true`, {}, secretsOf(v));
      if (j && Array.isArray(j.results)) return { message: `Key valid — ${j.results.length} posts ok` };
      throw new Error(redact((j && (j.error || j.detail || j.message)) || 'Unexpected response', secretsOf(v)));
    },
    async etherscan(v) {
      const j = await reqJson(`https://api.etherscan.io/api?module=stats&action=ethprice&apikey=${encodeURIComponent(v.apiKey)}`, {}, secretsOf(v));
      if (j && String(j.status) === '1') return { message: 'Key valid — ethprice ok' };
      throw new Error(redact((j && (j.result || j.message)) || 'Unexpected response', secretsOf(v)));
    },
    async oanda(v) {
      const host = process.env.OANDA_ENV === 'live' ? 'https://api-fxtrade.oanda.com' : 'https://api-fxpractice.oanda.com';
      const j = await reqJson(`${host}/v3/accounts`, { headers: { Authorization: `Bearer ${v.apiToken}`, 'Accept-Datetime-Format': 'RFC3339' } }, secretsOf(v));
      if (j && Array.isArray(j.accounts)) return { message: `Token valid — ${j.accounts.length} practice account(s)` };
      throw new Error('Unexpected response');
    },
    async alpaca(v) {
      const j = await reqJson('https://paper-api.alpaca.markets/v2/account', {
        headers: { 'APCA-API-KEY-ID': v.keyId, 'APCA-API-SECRET-KEY': v.secretKey, 'Accept': 'application/json' },
      }, secretsOf(v));
      if (j && j.id && j.status) return { message: `Keys valid — paper account ${j.status}` };
      throw new Error('Unexpected response');
    },
    async telegram(v) {
      if (!v.botToken) {
        if (v.apiId && v.apiHash) return { message: 'API ID/hash format OK — add a bot token to test the Bot API and send alerts' };
        throw new Error('Enter a bot token (and chat ID for alerts), or API ID + API hash for channel reading');
      }
      const base = `https://api.telegram.org/bot${v.botToken}`;
      const me = await reqJson(`${base}/getMe`, {}, secretsOf(v));
      if (!me || !me.ok) throw new Error(redact((me && me.description) || 'Bot token rejected', secretsOf(v)));
      if (v.chatId) {
        const chat = await reqJson(`${base}/getChat?chat_id=${encodeURIComponent(v.chatId)}`, {}, secretsOf(v));
        if (!chat || !chat.ok) throw new Error(redact((chat && chat.description) || 'Chat ID rejected', secretsOf(v)));
        return { message: `Bot @${me.result.username} ok — chat "${chat.result.title || chat.result.username || chat.result.id}" found` };
      }
      return { message: `Bot @${me.result.username} valid — add a chat ID to enable alerts` };
    },
    async yahoo() {
      const j = await reqJson('https://query1.finance.yahoo.com/v8/finance/chart/AAPL?range=1d&interval=1d', { headers: { 'User-Agent': UA, 'Accept': 'application/json' } }, []);
      if (j && j.chart && Array.isArray(j.chart.result)) return { message: 'Yahoo chart endpoint reachable' };
      throw new Error('Unexpected response');
    },
    async 'sec-edgar'() {
      const res = await request('https://www.sec.gov/files/company_tickers.json', { headers: { 'User-Agent': 'Nexus Research local@example.com', 'Accept': 'application/json' }, timeoutMs: 15000 });
      if (!res.ok) throw httpError(res, []);
      const j = res.json || JSON.parse(res.text || '{}');
      if (j && Object.keys(j).length) return { message: 'SEC EDGAR ticker map reachable' };
      throw new Error('Unexpected response');
    },
    async frankfurter() {
      const j = await reqJson('https://api.frankfurter.dev/v1/latest?from=EUR&to=USD', {}, []);
      if (j && j.rates && numOrNull(j.rates.USD) != null) return { message: `ECB daily rate reachable — EUR/USD ${j.rates.USD}` };
      throw new Error('Unexpected response');
    },
    async 'fred-csv'() {
      const res = await request('https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10', { headers: { 'User-Agent': UA }, timeoutMs: 15000 });
      if (!res.ok) throw httpError(res, []);
      if (res.text && /^\s*DATE|observation_date|\d{4}-\d{2}-\d{2}/i.test(res.text)) return { message: 'FRED CSV endpoint reachable' };
      throw new Error('Unexpected response');
    },
    async defillama() {
      const j = await reqJson('https://api.llama.fi/v2/chains', { headers: { 'Accept': 'application/json' } }, []);
      if (Array.isArray(j) && j.length) return { message: `DefiLlama reachable — ${j.length} chains` };
      throw new Error('Unexpected response');
    },
    async forexfactory() {
      const res = await request('https://nfs.faireconomy.media/ff_calendar_thisweek.xml', { headers: { 'User-Agent': UA }, timeoutMs: 15000 });
      if (!res.ok) throw httpError(res, []);
      if (res.text && /<event[\s>]/i.test(res.text)) return { message: 'ForexFactory feed reachable' };
      throw new Error('No events in feed');
    },
    async rss() {
      const res = await request('https://www.coindesk.com/arc/outboundfeeds/rss/', { headers: { 'User-Agent': UA }, timeoutMs: 15000 });
      if (!res.ok) throw httpError(res, []);
      if (res.text && /<item[\s>]/i.test(res.text)) return { message: 'RSS reachable' };
      throw new Error('No items in feed');
    },
  };

  async function testProvider(id, overrides) {
    const provider = getProvider(id);
    if (!provider) return { ok: false, error: 'Unknown provider' };
    const values = resolveValues(provider, vault, overrides || {});
    const secrets = secretsOf(values);
    for (const f of provider.fields) {
      const v = values[f.key];
      if (v && f.pattern && !new RegExp(f.pattern).test(v)) {
        const msg = `${f.label}: ${f.patternMessage || 'invalid format'}`;
        recordHealth(id, false, msg, null);
        return { ok: false, message: msg };
      }
    }
    if (!provider.keyless) {
      const missing = provider.fields.filter(f => f.required !== false && !values[f.key]);
      if (missing.length) {
        const msg = `Missing ${missing.map(f => f.label).join(', ')}`;
        recordHealth(id, false, msg, null);
        return { ok: false, message: msg };
      }
    }
    const fn = TESTS[id];
    if (!fn) return { ok: false, message: 'No test implemented for this provider yet' };
    const check = governor.canUse(id, 'interactive');
    if (!check.ok) {
      const msg = `Budget: ${check.reason}`;
      recordHealth(id, false, msg, null);
      return { ok: false, message: msg };
    }
    const t0 = now();
    try {
      const out = await fn(values, provider);
      governor.record(id);
      const message = (out && out.message) || 'OK';
      recordHealth(id, true, message, now() - t0);
      return { ok: true, message, latencyMs: Math.round(now() - t0) };
    } catch (e) {
      const message = redact(e.message || 'Failed', secrets);
      recordHealth(id, false, message, now() - t0);
      return { ok: false, message, latencyMs: Math.round(now() - t0) };
    }
  }

  // ── Fundamentals ───────────────────────────────────────────────────────
  function detectType(symbol, type) {
    if (type && ['stock', 'crypto', 'forex'].includes(type)) return type;
    const s = String(symbol || '').trim().toUpperCase();
    const fx = s.match(/^([A-Z]{3})[\/\-_]?([A-Z]{3})$/);
    if (fx && FIAT.has(fx[1]) && FIAT.has(fx[2])) return 'forex';
    if (s.includes('-USD') || s.includes('/USDT') || CRYPTO.has(s)) return 'crypto';
    return 'stock';
  }

  function makeSummary(type, d) {
    if (type === 'stock') {
      const bits = [];
      if (d.pe != null) bits.push(`P/E ${Number(d.pe).toFixed(1)}`);
      if (d.marketCap) bits.push(`market cap ${fmtCompact(d.marketCap)}`);
      if (d.recommendation) bits.push(`analyst view ${d.recommendation}`);
      return bits.length ? bits.join(' · ') : 'Stock fundamentals snapshot.';
    }
    if (type === 'crypto') {
      const bits = [];
      if (d.marketCap) bits.push(`market cap ${fmtCompact(d.marketCap)}`);
      if (d.change24h != null) bits.push(`24h ${d.change24h >= 0 ? '+' : ''}${Number(d.change24h).toFixed(2)}%`);
      if (d.circulatingSupply != null) bits.push(`circulating ${fmtCompact(d.circulatingSupply).replace('$', '')} ${d.symbol}`);
      return bits.length ? bits.join(' · ') : 'Crypto market snapshot.';
    }
    if (d.rate != null) {
      return `1 ${d.base} = ${Number(d.rate).toFixed(5)} ${d.quote}` + (d.change30d != null ? ` · 30d ${d.change30d >= 0 ? '+' : ''}${Number(d.change30d).toFixed(2)}%` : '');
    }
    return 'Forex reference rate.';
  }

  async function stockFmp(sym, v) {
    const key = encodeURIComponent(v.apiKey);
    const q = await reqJson(`https://financialmodelingprep.com/api/v3/quote/${encodeURIComponent(sym)}?apikey=${key}`, {}, secretsOf(v));
    if (!Array.isArray(q) || !q[0]) throw new Error(redact((q && q['Error Message']) || 'No data for symbol', secretsOf(v)));
    const x = q[0];
    let profile = null;
    try {
      const p = await reqJson(`https://financialmodelingprep.com/api/v3/profile/${encodeURIComponent(sym)}?apikey=${key}`, {}, secretsOf(v));
      profile = Array.isArray(p) ? p[0] : null;
    } catch (_) {}
    const d = {
      symbol: sym, name: x.name || profile?.companyName || sym, type: 'stock', currency: 'USD',
      price: numOrNull(x.price), changePct: numOrNull(x.changesPercentage), pe: numOrNull(x.pe), fwdPe: null,
      eps: numOrNull(x.eps), marketCap: numOrNull(x.marketCap), w52h: numOrNull(x.yearHigh), w52l: numOrNull(x.yearLow),
      beta: numOrNull(profile?.beta), dividendYield: numOrNull(x.dividendYield) != null ? numOrNull(x.dividendYield) / 100 : null,
      target: null, recommendation: null, revenueGrowth: null, grossMargins: null, earningsDate: null,
      sector: profile?.sector || null, description: firstSentence(profile?.description), metrics: [],
    };
    d.summary = makeSummary('stock', d);
    return d;
  }

  async function stockFinnhub(sym, v) {
    const tok = encodeURIComponent(v.apiKey);
    const q = await reqJson(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(sym)}&token=${tok}`, {}, secretsOf(v));
    if (!q || numOrNull(q.c) == null) throw new Error('No quote for symbol');
    let m = {};
    try {
      const r = await reqJson(`https://finnhub.io/api/v1/stock/metric?symbol=${encodeURIComponent(sym)}&metric=all&token=${tok}`, {}, secretsOf(v));
      m = (r && r.metric) || {};
    } catch (_) {}
    const pct = (x) => numOrNull(x) == null ? null : numOrNull(x) / 100;
    const d = {
      symbol: sym.toUpperCase(), name: sym.toUpperCase(), type: 'stock', currency: 'USD',
      price: numOrNull(q.c), changePct: numOrNull(q.dp),
      pe: numOrNull(m.peTTM), fwdPe: null, eps: numOrNull(m.epsTTM),
      marketCap: numOrNull(m.marketCapitalization) != null ? numOrNull(m.marketCapitalization) * 1e6 : null,
      w52h: numOrNull(m['52WeekHigh']), w52l: numOrNull(m['52WeekLow']),
      beta: numOrNull(m.beta), dividendYield: pct(m.dividendYieldIndicatedAnnual != null ? m.dividendYieldIndicatedAnnual : m.dividendYieldIndicators),
      target: null, recommendation: null,
      revenueGrowth: pct(m.revenueGrowthTTMYoy), grossMargins: pct(m.grossMarginTTM), earningsDate: null,
      metrics: [],
    };
    d.summary = makeSummary('stock', d);
    return d;
  }

  async function stockYahoo(sym) {
    let j = null;
    let usedModules = false;
    try {
      j = await fetchYahooSummary(sym);
      usedModules = true;
    } catch (e) {
      // fallback: chart endpoint (works without crumb)
      const r = await request(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1d&interval=1d`, { headers: { 'User-Agent': UA, 'Accept': 'application/json' } });
      if (!r.ok) throw e;
      const cj = r.json || JSON.parse(r.text || '{}');
      const meta = cj?.chart?.result?.[0]?.meta;
      if (!meta) throw e;
      const price = numOrNull(meta.regularMarketPrice);
      const prev = numOrNull(meta.chartPreviousClose ?? meta.previousClose);
      const d = {
        symbol: sym.toUpperCase(), name: meta.longName || meta.shortName || sym.toUpperCase(), type: 'stock', currency: meta.currency || 'USD',
        price, changePct: price != null && prev ? ((price - prev) / prev) * 100 : null,
        pe: null, fwdPe: null, eps: null, marketCap: null, w52h: numOrNull(meta.fiftyTwoWeekHigh), w52l: numOrNull(meta.fiftyTwoWeekLow),
        beta: null, dividendYield: null, target: null, recommendation: null, revenueGrowth: null, grossMargins: null, earningsDate: null,
        description: '', metrics: [],
      };
      d.summary = makeSummary('stock', d);
      return d;
    }
    const r = j && j.quoteSummary && j.quoteSummary.result && j.quoteSummary.result[0];
    if (!r) throw new Error('No data for symbol');
    const p = r.price || {}, sd = r.summaryDetail || {}, ks = r.defaultKeyStatistics || {}, fd = r.financialData || {}, ce = r.calendarEvents || {};
    const d = {
      symbol: sym.toUpperCase(), name: yv(p.longName) || yv(p.shortName) || sym.toUpperCase(), type: 'stock', currency: yv(p.currency) || 'USD',
      price: numOrNull(yv(p.regularMarketPrice)), changePct: numOrNull(yv(p.regularMarketChangePercent)),
      pe: numOrNull(yv(sd.trailingPE)), fwdPe: numOrNull(yv(sd.forwardPE)),
      eps: numOrNull(yv(ks.trailingEps)), marketCap: numOrNull(yv(sd.marketCap)),
      w52h: numOrNull(yv(sd.fiftyTwoWeekHigh)), w52l: numOrNull(yv(sd.fiftyTwoWeekLow)),
      beta: numOrNull(yv(sd.beta)), dividendYield: numOrNull(yv(sd.dividendYield)),
      target: numOrNull(yv(fd.targetMeanPrice)), recommendation: yv(fd.recommendationKey) || null,
      revenueGrowth: numOrNull(yv(fd.revenueGrowth)), grossMargins: numOrNull(yv(fd.grossMargins)),
      earningsDate: numOrNull(yv(ce?.earnings?.earningsDate?.[0])),
      sector: yv(p.sector) || null, description: firstSentence(yv(p.longBusinessSummary) || ''),
      metrics: [],
    };
    d.summary = makeSummary('stock', d);
    return d;
  }

  const _secCache = { tickers: null, ts: 0 };
  async function secTickers() {
    if (_secCache.tickers && now() - _secCache.ts < 24 * 3600 * 1000) return _secCache.tickers;
    const res = await request('https://www.sec.gov/files/company_tickers.json', { headers: { 'User-Agent': 'Nexus Research local@example.com', 'Accept': 'application/json' }, timeoutMs: 15000 });
    if (!res.ok) throw httpError(res, []);
    const j = res.json || JSON.parse(res.text || '{}');
    const map = {};
    for (const row of Object.values(j || {})) {
      if (row && row.ticker) map[String(row.ticker).toUpperCase()] = { cik: row.cik_str, title: row.title };
    }
    _secCache.tickers = map; _secCache.ts = now();
    return map;
  }
  function secLatest(facts, concepts, unit) {
    // EDGAR companyfacts groups concepts under us-gaap / dei / ifrs-full,
    // each concept holding { units: { USD: [ { end, val, filed, form } ] } }.
    const pools = [];
    for (const ns of ['us-gaap', 'ifrs-full', 'dei']) if (facts && facts[ns] && typeof facts[ns] === 'object') pools.push(facts[ns]);
    for (const pool of pools) {
      for (const c of concepts) {
        const arr = pool[c] && pool[c].units && pool[c].units[unit];
        if (!Array.isArray(arr) || !arr.length) continue;
        const sorted = arr.filter(x => x && x.val != null).sort((a, b) => String(b.end).localeCompare(String(a.end)) || String(b.filed).localeCompare(String(a.filed)));
        if (sorted[0]) return sorted[0];
      }
    }
    return null;
  }
  async function stockSec(sym) {
    const map = await secTickers();
    const ent = map[sym.toUpperCase()];
    if (!ent) throw new Error('Ticker not found in SEC EDGAR map (US-listed companies only)');
    const cik = String(ent.cik).padStart(10, '0');
    const res = await request(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, { headers: { 'User-Agent': 'Nexus Research local@example.com', 'Accept': 'application/json' }, timeoutMs: 20000 });
    if (!res.ok) throw httpError(res, []);
    const j = res.json || JSON.parse(res.text || '{}');
    const f = j.facts || {};
    const rev = secLatest(f, ['Revenues', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'SalesRevenueNet'], 'USD');
    const ni = secLatest(f, ['NetIncomeLoss', 'ProfitLoss'], 'USD');
    const eps = secLatest(f, ['EarningsPerShareDiluted', 'EarningsPerShareBasic'], 'USD/shares');
    const assets = secLatest(f, ['Assets'], 'USD');
    const liab = secLatest(f, ['Liabilities'], 'USD');
    const equity = secLatest(f, ['StockholdersEquity'], 'USD');
    const shares = secLatest(f, ['EntityCommonStockSharesOutstanding'], 'shares');
    if (!rev && !ni && !assets) throw new Error('No XBRL company facts found for this ticker');
    const d = {
      symbol: sym.toUpperCase(), name: ent.title || sym.toUpperCase(), type: 'stock', currency: 'USD',
      price: null, changePct: null, pe: (ni && eps && eps.val > 0) ? null : null, fwdPe: null, eps: eps ? eps.val : null,
      marketCap: null, w52h: null, w52l: null, beta: null, dividendYield: null, target: null, recommendation: null,
      revenueGrowth: null, grossMargins: null, earningsDate: null,
      revenue: rev ? rev.val : null, netIncome: ni ? ni.val : null, assets: assets ? assets.val : null,
      liabilities: liab ? liab.val : null, equity: equity ? equity.val : null, sharesOutstanding: shares ? shares.val : null,
      filingDate: (rev || ni || assets)?.filed || null, description: '', metrics: [],
    };
    d.summary = makeSummary('stock', d) + (d.revenue ? ` · revenue ${fmtCompact(d.revenue)}` : '') + (d.netIncome ? ` · net income ${fmtCompact(d.netIncome)}` : '');
    return d;
  }

  async function stockAlphaVantage(sym, v) {
    const j = await reqJson(`https://www.alphavantage.co/query?function=OVERVIEW&symbol=${encodeURIComponent(sym)}&apikey=${encodeURIComponent(v.apiKey)}`, {}, secretsOf(v));
    if (j && j.Error) throw new Error(redact(String(j.Error), secretsOf(v)));
    if (j && (j.Information || j.Note)) throw new Error(redact(String(j.Information || j.Note), secretsOf(v)));
    if (!j || !j.Symbol) throw new Error('No data for symbol');
    const d = {
      symbol: sym.toUpperCase(), name: j.Name || sym.toUpperCase(), type: 'stock', currency: 'USD',
      price: null, changePct: null, pe: numOrNull(j.PERatio), fwdPe: numOrNull(j.ForwardPE), eps: numOrNull(j.EPS),
      marketCap: numOrNull(j.MarketCapitalization), w52h: numOrNull(j['52WeekHigh']), w52l: numOrNull(j['52WeekLow']),
      beta: numOrNull(j.Beta), dividendYield: numOrNull(j.DividendYield), target: numOrNull(j.AnalystTargetPrice),
      recommendation: null, revenueGrowth: numOrNull(j.RevenueGrowthYOY ?? j.QuarterlyRevenueGrowthYOY), grossMargins: numOrNull(j.GrossProfitTTM) && numOrNull(j.RevenueTTM) ? numOrNull(j.GrossProfitTTM) / numOrNull(j.RevenueTTM) : null,
      earningsDate: null, sector: j.Sector || null, description: firstSentence(j.Description), metrics: [],
    };
    d.summary = makeSummary('stock', d);
    return d;
  }

  const FUND_STEPS = [
    { id: 'fmp', fn: stockFmp },
    { id: 'finnhub', fn: stockFinnhub },
    { id: 'yahoo', fn: (sym) => stockYahoo(sym) },
    { id: 'sec-edgar', fn: (sym) => stockSec(sym) },
    { id: 'alphavantage', fn: stockAlphaVantage },
  ];

  function provenance(provider, extra) {
    const st = providerStatus(provider, vault);
    let mode = 'keyless';
    if (provider.fields.length) {
      const sources = st.fields.map(f => f.source);
      mode = sources.includes('env') ? 'env' : (sources.includes('file') ? 'file' : 'keyless');
    }
    return {
      source: provider.name, providerId: provider.id, keyUsed: mode,
      fetchedAt: new Date(now()).toISOString(),
      ...(extra || {}),
    };
  }

  async function getStockFundamentals(sym, priority) {
    const ck = cacheKey(['fund', 'stock', sym]);
    const cached = getCache(ck, 5 * 60 * 1000);
    if (cached && !cached.stale) return { ...cached.value, provenance: { ...cached.value.provenance, cached: true, ageMs: cached.age } };
    const tried = [];
    for (const step of FUND_STEPS) {
      const provider = getProvider(step.id);
      if (!provider) continue;
      const st = providerStatus(provider, vault);
      if (!st.configured) { tried.push({ provider: provider.name, error: 'no key configured' }); continue; }
      try {
        const values = resolveValues(provider, vault);
        const data = await rawCall(provider, priority, () => step.fn(sym, values));
        data.provenance = provenance(provider, { fallbackFrom: tried });
        setCache(ck, data);
        return data;
      } catch (e) {
        tried.push({ provider: provider.name, error: redact(e.message, []) });
      }
    }
    if (cached) return { ...cached.value, stale: true, warning: 'All sources failed — showing last good data', provenance: { ...cached.value.provenance, cached: true, stale: true, ageMs: cached.age, tried } };
    const err = new Error('No fundamentals source could answer for ' + sym);
    err.tried = tried;
    throw err;
  }

  async function getCryptoFundamentals(symRaw, priority) {
    const sym = String(symRaw || '').trim().toUpperCase().replace(/-USD$|\/USDT$/i, '');
    const ck = cacheKey(['fund', 'crypto', sym]);
    const cached = getCache(ck, 5 * 60 * 1000);
    if (cached && !cached.stale) return { ...cached.value, provenance: { ...cached.value.provenance, cached: true, ageMs: cached.age } };
    const provider = getProvider('coingecko');
    const values = resolveValues(provider, vault);
    const headers = { 'Accept': 'application/json' };
    if (values.demoKey) headers['x-cg-demo-api-key'] = values.demoKey;
    try {
      const data = await rawCall(provider, priority, async () => {
        const search = await reqJson(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(sym)}`, { headers }, secretsOf(values));
        const coins = (search && search.coins) || [];
        const hit = coins.find(c => String(c.symbol || '').toUpperCase() === sym) || coins[0];
        if (!hit) throw new Error('Coin not found on CoinGecko');
        const c = await reqJson(`https://api.coingecko.com/api/v3/coins/${encodeURIComponent(hit.id)}?localization=false&tickers=false&community_data=false&developer_data=false&sparkline=false`, { headers }, secretsOf(values));
        const md = c.market_data || {};
        const d = {
          symbol: sym, name: c.name || sym, type: 'crypto', currency: 'USD',
          price: numOrNull(md.current_price?.usd), change24h: numOrNull(md.price_change_percentage_24h),
          change30d: numOrNull(md.price_change_percentage_30d), marketCap: numOrNull(md.market_cap?.usd),
          fullyDiluted: numOrNull(md.fully_diluted_valuation?.usd), volume24h: numOrNull(md.total_volume?.usd),
          circulatingSupply: numOrNull(md.circulating_supply), totalSupply: numOrNull(md.total_supply), maxSupply: numOrNull(md.max_supply),
          ath: numOrNull(md.ath?.usd), athChange: numOrNull(md.ath_change_percentage?.usd),
          rank: c.market_cap_rank || null, categories: (c.categories || []).filter(Boolean).slice(0, 5),
          description: firstSentence(c.description?.en),
        };
        d.summary = makeSummary('crypto', d);
        d.provenance = provenance(provider, { coinId: hit.id });
        return d;
      });
      setCache(ck, data);
      return data;
    } catch (e) {
      if (cached) return { ...cached.value, stale: true, warning: 'CoinGecko failed — showing last good data', provenance: { ...cached.value.provenance, cached: true, stale: true, ageMs: cached.age } };
      throw e;
    }
  }

  function parseForexPair(symbol) {
    const m = String(symbol || '').trim().toUpperCase().match(/^([A-Z]{3})[\/\-_]?([A-Z]{3})$/);
    if (!m) throw new Error('Forex symbol must look like EUR/USD or EURUSD');
    if (m[1] === m[2]) throw new Error('Base and quote currencies must differ');
    return { base: m[1], quote: m[2] };
  }

  async function getForexFundamentals(symbol, priority) {
    const { base, quote } = parseForexPair(symbol);
    const ck = cacheKey(['fund', 'forex', base + quote]);
    const cached = getCache(ck, 15 * 60 * 1000);
    if (cached && !cached.stale) return { ...cached.value, provenance: { ...cached.value.provenance, cached: true, ageMs: cached.age } };
    const provider = getProvider('frankfurter');
    try {
      const data = await rawCall(provider, priority, async () => {
        const latest = await reqJson(`https://api.frankfurter.dev/v1/latest?from=${base}&to=${quote}`, {}, []);
        const rate = numOrNull(latest?.rates?.[quote]);
        if (rate == null) throw new Error(`No rate for ${base}/${quote} (ECB reference currencies only)`);
        const start = new Date(now() - 35 * 86400000).toISOString().slice(0, 10);
        let hist = null;
        try {
          const h = await reqJson(`https://api.frankfurter.dev/v1/${start}..?from=${base}&to=${quote}`, {}, []);
          hist = Object.entries(h?.rates || {}).map(([date, r]) => ({ date, value: numOrNull(r?.[quote]) })).filter(x => x.value != null).sort((a, b) => a.date.localeCompare(b.date));
        } catch (_) {}
        const values = hist ? hist.map(x => x.value) : [];
        const first = values[0], last = values[values.length - 1];
        const d = {
          symbol: `${base}/${quote}`, name: `${base}/${quote}`, type: 'forex', currency: quote, base, quote, rate,
          date: latest?.date || null,
          change30d: first && last ? ((last - first) / first) * 100 : null,
          high30d: values.length ? Math.max(...values) : null,
          low30d: values.length ? Math.min(...values) : null,
          history: hist || [],
          description: `ECB daily reference rate from ${latest?.date || 'latest available date'}.`,
        };
        d.summary = makeSummary('forex', d);
        d.provenance = provenance(provider, {});
        return d;
      });
      setCache(ck, data);
      return data;
    } catch (e) {
      if (cached) return { ...cached.value, stale: true, warning: 'Frankfurter failed — showing last good data', provenance: { ...cached.value.provenance, cached: true, stale: true, ageMs: cached.age } };
      throw e;
    }
  }

  async function getFundamentals(symbol, type, priority = 'interactive') {
    const sym = String(symbol || '').trim();
    if (!sym) throw new Error('Missing symbol');
    if (sym.length > 24) throw new Error('Symbol too long');
    const kind = detectType(sym, type);
    if (kind === 'forex') return getForexFundamentals(sym, priority);
    if (kind === 'crypto') return getCryptoFundamentals(sym, priority);
    return getStockFundamentals(sym.toUpperCase(), priority);
  }

  // ── Economic calendar ──────────────────────────────────────────────────
  function normalizeCalDate(raw) {
    const s = String(raw || '').trim();
    let m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/); // ForexFactory: MM-DD-YYYY
    if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);       // already ISO
    if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    return s;
  }

  function parseForexFactoryXml(xml) {
    const out = [];
    const rx = /<event[\s>]([\s\S]*?)<\/event>/gi;
    let m;
    const tag = (block, name) => {
      const r = new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i');
      const x = r.exec(block);
      return x ? x[1].replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, '').trim() : '';
    };
    while ((m = rx.exec(xml)) !== null) {
      const b = m[1];
      const e = {
        date: normalizeCalDate(tag(b, 'date')), time: tag(b, 'time'), event: tag(b, 'title'), impact: (tag(b, 'impact') || 'low').toLowerCase(),
        currency: tag(b, 'country'), prev: tag(b, 'previous') || '—', fore: tag(b, 'forecast') || '—', actual: tag(b, 'actual') || '',
      };
      if (e.event) out.push(e);
    }
    return out;
  }

  async function getCalendar(priority = 'interactive') {
    const ck = cacheKey(['calendar']);
    const cached = getCache(ck, 10 * 60 * 1000);
    if (cached && !cached.stale) return { ...cached.value, provenance: { ...cached.value.provenance, cached: true, ageMs: cached.age } };
    const tried = [];
    const ff = getProvider('forexfactory');
    try {
      const out = await rawCall(ff, priority, async () => {
        const res = await request('https://nfs.faireconomy.media/ff_calendar_thisweek.xml', { headers: { 'User-Agent': UA }, timeoutMs: 15000 });
        if (!res.ok) throw httpError(res, []);
        const events = parseForexFactoryXml(res.text || '');
        if (!events.length) throw new Error('Feed contained no events');
        return events;
      });
      const data = { events: out, provenance: provenance(ff, {}) };
      setCache(ck, data);
      return data;
    } catch (e) {
      tried.push({ provider: ff.name, error: redact(e.message, []) });
    }
    const fh = getProvider('finnhub');
    if (providerStatus(fh, vault).configured) {
      try {
        const values = resolveValues(fh, vault);
        const events = await rawCall(fh, priority, async () => {
          const j = await reqJson(`https://finnhub.io/api/v1/calendar/economic?token=${encodeURIComponent(values.apiKey)}`, {}, secretsOf(values));
          const rows = (j && j.economicCalendar) || [];
          return rows.map(r => ({
            date: r.time ? new Date(r.time * 1000).toISOString().slice(0, 10) : '',
            time: r.time ? new Date(r.time * 1000).toISOString().slice(11, 16) : '',
            event: r.event || '', impact: r.impact === 3 ? 'high' : r.impact === 2 ? 'medium' : r.impact === 1 ? 'low' : (String(r.impact || '').toLowerCase() || 'low'),
            currency: r.country || '', prev: r.prev != null ? String(r.prev) : '—', fore: r.estimate != null ? String(r.estimate) : '—', actual: r.actual != null ? String(r.actual) : '',
          })).filter(e => e.event);
        });
        if (events.length) {
          const data = { events, provenance: provenance(fh, { fallbackFrom: tried }) };
          setCache(ck, data);
          return data;
        }
        tried.push({ provider: fh.name, error: 'empty calendar' });
      } catch (e) { tried.push({ provider: fh.name, error: redact(e.message, []) }); }
    } else {
      tried.push({ provider: fh.name, error: 'no key configured' });
    }
    if (cached) return { ...cached.value, stale: true, warning: 'Calendar sources failed — showing last good data', provenance: { ...cached.value.provenance, cached: true, stale: true, ageMs: cached.age, tried } };
    const err = new Error('Economic calendar unreachable');
    err.tried = tried;
    throw err;
  }

  // ── Macro series (FRED) ────────────────────────────────────────────────
  async function getMacroSeries(seriesRaw, priority = 'interactive') {
    const series = String(seriesRaw || 'DGS10').trim().toUpperCase();
    if (!/^[A-Z0-9]{1,24}$/.test(series)) throw new Error('Invalid FRED series id');
    const ck = cacheKey(['macro', series]);
    const cached = getCache(ck, 30 * 60 * 1000);
    if (cached && !cached.stale) return { ...cached.value, provenance: { ...cached.value.provenance, cached: true, ageMs: cached.age } };
    const tried = [];
    const fred = getProvider('fred');
    if (providerStatus(fred, vault).configured) {
      try {
        const values = resolveValues(fred, vault);
        const data = await rawCall(fred, priority, async () => {
          const j = await reqJson(`https://api.stlouisfed.org/fred/series/observations?series_id=${series}&api_key=${encodeURIComponent(values.apiKey)}&file_type=json&sort_order=desc&limit=24`, {}, secretsOf(values));
          const obs = (j && j.observations) || [];
          const points = obs.filter(o => o.value !== '.' && numOrNull(o.value) != null).map(o => ({ date: o.date, value: Number(o.value) })).reverse();
          if (!points.length) throw new Error('No observations for series');
          return points;
        });
        const latest = data[data.length - 1], prev = data.length > 1 ? data[data.length - 2] : null;
        const out = { series, points: data, latest, change: latest && prev ? latest.value - prev.value : null, provenance: provenance(fred, {}) };
        setCache(ck, out);
        return out;
      } catch (e) { tried.push({ provider: fred.name, error: redact(e.message, []) }); }
    } else tried.push({ provider: fred.name, error: 'no key configured' });
    const csv = getProvider('fred-csv');
    try {
      const data = await rawCall(csv, priority, async () => {
        const res = await request(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${series}`, { headers: { 'User-Agent': UA }, timeoutMs: 15000 });
        if (!res.ok) throw httpError(res, []);
        const lines = String(res.text || '').split(/\r?\n/).filter(Boolean);
        const points = [];
        for (let i = 1; i < lines.length; i++) {
          const [date, v] = lines[i].split(',');
          if (date && numOrNull(v) != null) points.push({ date, value: Number(v) });
        }
        if (!points.length) throw new Error('No observations in CSV');
        return points.slice(-24);
      });
      const latest = data[data.length - 1], prev = data.length > 1 ? data[data.length - 2] : null;
      const out = { series, points: data, latest, change: latest && prev ? latest.value - prev.value : null, provenance: provenance(csv, { fallbackFrom: tried }) };
      setCache(ck, out);
      return out;
    } catch (e) {
      tried.push({ provider: csv.name, error: redact(e.message, []) });
      if (cached) return { ...cached.value, stale: true, warning: 'Macro sources failed — showing last good data', provenance: { ...cached.value.provenance, cached: true, stale: true, ageMs: cached.age, tried } };
      const err = new Error('Macro source unreachable'); err.tried = tried; throw err;
    }
  }

  // ── Forex candles (Twelve Data → OANDA → Frankfurter daily) ────────────
  const TD_INTERVAL = { '1m': '1min', '5m': '5min', '15m': '15min', '30m': '30min', '1h': '1h', '2h': '2h', '4h': '4h', '1d': '1day', '1w': '1week' };
  const OANDA_GRAN = { '1m': 'M1', '5m': 'M5', '15m': 'M15', '30m': 'M30', '1h': 'H1', '2h': 'H2', '4h': 'H4', '1d': 'D', '1w': 'W' };

  async function tdCandles(base, quote, tf, limit, v) {
    const interval = TD_INTERVAL[tf];
    if (!interval) throw new Error(`Twelve Data does not support timeframe ${tf}`);
    const j = await reqJson(`https://api.twelvedata.com/time_series?symbol=${base}/${quote}&interval=${interval}&outputsize=${Math.min(5000, limit)}&apikey=${encodeURIComponent(v.apiKey)}`, {}, secretsOf(v));
    if (!j || !Array.isArray(j.values) || !j.values.length) throw new Error(redact((j && (j.message || j.error)) || 'No candles returned', secretsOf(v)));
    const rows = j.values.map(r => ({
      t: Date.parse(String(r.datetime).replace(' ', 'T') + (String(r.datetime).length <= 10 ? 'T00:00:00Z' : 'Z')),
      o: Number(r.open), h: Number(r.high), l: Number(r.low), c: Number(r.close), v: Number(r.volume) || 0,
    })).filter(c => isFinite(c.t) && isFinite(c.c)).sort((a, b) => a.t - b.t);
    if (!rows.length) throw new Error('No usable candles');
    return rows;
  }
  async function oandaCandles(base, quote, tf, limit, v) {
    const gran = OANDA_GRAN[tf];
    if (!gran) throw new Error(`OANDA does not support timeframe ${tf}`);
    const host = process.env.OANDA_ENV === 'live' ? 'https://api-fxtrade.oanda.com' : 'https://api-fxpractice.oanda.com';
    const j = await reqJson(`${host}/v3/instruments/${base}_${quote}/candles?granularity=${gran}&count=${Math.min(5000, limit)}&price=M`, { headers: { Authorization: `Bearer ${v.apiToken}`, 'Accept-Datetime-Format': 'RFC3339' } }, secretsOf(v));
    const rows = ((j && j.candles) || []).filter(c => c.complete !== false).map(c => {
      const m = c.mid || {};
      return { t: Date.parse(c.time), o: Number(m.o), h: Number(m.h), l: Number(m.l), c: Number(m.c), v: Number(c.volume) || 0 };
    }).filter(c => isFinite(c.t) && isFinite(c.c)).sort((a, b) => a.t - b.t);
    if (!rows.length) throw new Error('No candles returned');
    return rows;
  }
  async function frankfurterCandles(base, quote, tf, limit) {
    if (tf !== '1d' && tf !== '1w') throw new Error('Frankfurter is daily only — add a Twelve Data or OANDA key for intraday candles');
    const start = new Date(now() - Math.max(30, limit) * 86400000 * 1.6).toISOString().slice(0, 10);
    const j = await reqJson(`https://api.frankfurter.dev/v1/${start}..?from=${base}&to=${quote}`, {}, []);
    const days = Object.entries(j?.rates || {}).map(([date, r]) => ({ t: Date.parse(date + 'T00:00:00Z'), c: numOrNull(r?.[quote]) })).filter(x => x.c != null && isFinite(x.t)).sort((a, b) => a.t - b.t);
    let rows = days.map(x => ({ t: x.t, o: x.c, h: x.c, l: x.c, c: x.c, v: 0 }));
    if (tf === '1w') {
      const weekly = new Map();
      for (const r of rows) { const d = new Date(r.t); const k = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - d.getUTCDay()); weekly.set(k, r); }
      rows = [...weekly.entries()].map(([k, r]) => ({ ...r, t: k }));
    }
    if (!rows.length) throw new Error('No daily rates returned');
    return rows.slice(-limit);
  }

  async function getForexCandles(symbol, tf = '1d', limit = 200, priority = 'interactive') {
    const { base, quote } = parseForexPair(symbol);
    const lim = Math.max(5, Math.min(5000, Number(limit) || 200));
    const ck = cacheKey(['fx-candles', base + quote, tf, lim]);
    const cached = getCache(ck, tf === '1d' ? 60 * 60 * 1000 : 5 * 60 * 1000);
    if (cached && !cached.stale) return { ...cached.value, provenance: { ...cached.value.provenance, cached: true, ageMs: cached.age } };
    const tried = [];
    const steps = [
      { id: 'twelvedata', fn: (v) => tdCandles(base, quote, tf, lim, v) },
      { id: 'oanda', fn: (v) => oandaCandles(base, quote, tf, lim, v) },
      { id: 'frankfurter', fn: () => frankfurterCandles(base, quote, tf, lim) },
    ];
    for (const step of steps) {
      const provider = getProvider(step.id);
      if (!providerStatus(provider, vault).configured) { tried.push({ provider: provider.name, error: 'no key configured' }); continue; }
      try {
        const values = resolveValues(provider, vault);
        const candles = await rawCall(provider, priority, () => step.fn(values));
        const out = { symbol: `${base}/${quote}`, tf, candles, note: step.id === 'frankfurter' ? 'ECB daily reference rate — OHLC flattened to the daily close.' : undefined, provenance: provenance(provider, { fallbackFrom: tried }) };
        setCache(ck, out);
        return out;
      } catch (e) { tried.push({ provider: provider.name, error: redact(e.message, []) }); }
    }
    if (cached) return { ...cached.value, stale: true, warning: 'Candle sources failed — showing last good data', provenance: { ...cached.value.provenance, cached: true, stale: true, ageMs: cached.age, tried } };
    const err = new Error('No forex candle source could answer'); err.tried = tried; throw err;
  }

  // ── Forex history by date range (Strategy Lab downloads) ───────────────
  // Unlike the fixed-limit endpoint above these page through a [startMs, endMs]
  // window. Twelve Data and OANDA are tried first; Frankfurter (ECB daily) is
  // the keyless floor. If a keyed source only covers part of the window (free
  // plan history limits) the next source gets a chance to fill in the rest.
  const pad2 = (n) => String(n).padStart(2, '0');
  function parseFxRowTime(raw) {
    const s = String(raw || '').trim();
    if (!s) return NaN;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(s + 'T00:00:00Z');
    // "2026-12-21 14:00:00" (Twelve Data, UTC) or "2026-12-21T14:00:00.000000000Z" (OANDA)
    let iso = s.includes(' ') ? s.replace(' ', 'T') : s;
    iso = iso.replace(/(\.\d{3})\d+/, '$1');
    if (!/[Zz]|[+-]\d{2}:?\d{2}$/.test(iso)) iso += 'Z';
    return Date.parse(iso);
  }
  async function tdHistory(base, quote, tf, startMs, endMs, v) {
    const interval = TD_INTERVAL[tf];
    if (!interval) throw new Error(`Twelve Data does not support timeframe ${tf}`);
    const step = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '30m': 1800e3, '1h': 3600e3, '2h': 7200e3, '4h': 14400e3, '1d': 86400e3 }[tf] || 86400e3;
    const seen = new Map();
    let end = endMs;
    for (let page = 0; page < 40; page++) {
      const fmt = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`; };
      const url = `https://api.twelvedata.com/time_series?symbol=${base}/${quote}&interval=${interval}&start_date=${encodeURIComponent(fmt(startMs))}&end_date=${encodeURIComponent(fmt(end))}&outputsize=5000&timezone=UTC&apikey=${encodeURIComponent(v.apiKey)}`;
      const j = await reqJson(url, {}, secretsOf(v));
      if (!j || !Array.isArray(j.values) || !j.values.length) {
        if (page === 0) throw new Error(redact((j && (j.message || j.error)) || 'No candles returned', secretsOf(v)));
        break;
      }
      let oldest = Infinity;
      for (const r of j.values) {
        const t = parseFxRowTime(r.datetime);
        if (!isFinite(t)) continue;
        if (t < oldest) oldest = t;
        if (!seen.has(t)) seen.set(t, { t, o: Number(r.open), h: Number(r.high), l: Number(r.low), c: Number(r.close), v: Number(r.volume) || 0 });
      }
      if (oldest <= startMs || oldest >= end || j.values.length < 2) break;
      end = oldest - step;
    }
    const rows = [...seen.values()].filter(r => isFinite(r.t) && isFinite(r.c) && r.t >= startMs && r.t <= endMs).sort((a, b) => a.t - b.t);
    if (!rows.length) throw new Error('No usable candles in the requested range');
    return rows;
  }
  async function oandaHistory(base, quote, tf, startMs, endMs, v) {
    const gran = OANDA_GRAN[tf];
    if (!gran) throw new Error(`OANDA does not support timeframe ${tf}`);
    const step = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '30m': 1800e3, '1h': 3600e3, '2h': 7200e3, '4h': 14400e3, '1d': 86400e3 }[tf] || 86400e3;
    const host = process.env.OANDA_ENV === 'live' ? 'https://api-fxtrade.oanda.com' : 'https://api-fxpractice.oanda.com';
    const seen = new Map();
    let from = startMs;
    for (let page = 0; page < 200 && from <= endMs; page++) {
      const qs = `granularity=${gran}&from=${Math.floor(from / 1000)}&to=${Math.floor(endMs / 1000)}&price=M`;
      const j = await reqJson(`${host}/v3/instruments/${base}_${quote}/candles?${qs}`, { headers: { Authorization: `Bearer ${v.apiToken}`, 'Accept-Datetime-Format': 'RFC3339' } }, secretsOf(v));
      const candles = (j && j.candles) || [];
      if (!candles.length) { if (page === 0) throw new Error('No candles returned'); break; }
      let lastT = -Infinity;
      for (const c of candles) {
        if (c.complete === false) continue;
        const m = c.mid || {};
        const t = parseFxRowTime(c.time);
        if (!isFinite(t) || !isFinite(Number(m.c))) continue;
        if (t > lastT) lastT = t;
        if (!seen.has(t)) seen.set(t, { t, o: Number(m.o), h: Number(m.h), l: Number(m.l), c: Number(m.c), v: Number(c.volume) || 0 });
      }
      if (!isFinite(lastT) || lastT < from || lastT + step > endMs || candles.length < 4000) break;
      from = lastT + step;
    }
    const rows = [...seen.values()].filter(r => r.t >= startMs && r.t <= endMs).sort((a, b) => a.t - b.t);
    if (!rows.length) throw new Error('No usable candles in the requested range');
    return rows;
  }
  async function frankfurterHistory(base, quote, tf, startMs, endMs) {
    if (tf !== '1d') throw new Error('Frankfurter is daily only — add a Twelve Data or OANDA key in Settings → API keys for intraday forex candles');
    const clamp = (d) => { const s = new Date(d).toISOString().slice(0, 10); return s < '1999-01-04' ? '1999-01-04' : s; };
    const from = clamp(startMs), to = clamp(Math.min(endMs, now()));
    if (from > to) throw new Error('No daily rates in the requested range');
    const j = await reqJson(`https://api.frankfurter.dev/v1/${from}..${to}?from=${base}&to=${quote}`, {}, []);
    const rows = Object.entries((j && j.rates) || {}).map(([date, r]) => {
      const c = numOrNull(r && r[quote]);
      return c == null ? null : { t: Date.parse(date + 'T00:00:00Z'), o: c, h: c, l: c, c, v: 0 };
    }).filter(x => x && isFinite(x.t) && x.t >= startMs && x.t <= endMs).sort((a, b) => a.t - b.t);
    if (!rows.length) throw new Error('No daily rates returned for this pair/range');
    return rows;
  }
  async function getForexHistory({ symbol, tf = '1d', startMs, endMs, priority = 'interactive' }) {
    const { base, quote } = parseForexPair(symbol);
    const step = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '30m': 1800e3, '1h': 3600e3, '2h': 7200e3, '4h': 14400e3, '1d': 86400e3 }[tf];
    if (!step) throw new Error(`Unsupported forex timeframe "${tf}"`);
    const start = Number(startMs), end = Number(endMs) || now();
    if (!isFinite(start) || !isFinite(end) || start >= end) throw new Error('Invalid forex history range');
    const tried = [];
    let best = null;
    const steps = [
      { id: 'twelvedata', fn: (v) => tdHistory(base, quote, tf, start, end, v) },
      { id: 'oanda', fn: (v) => oandaHistory(base, quote, tf, start, end, v) },
      { id: 'frankfurter', fn: () => frankfurterHistory(base, quote, tf, start, end) },
    ];
    for (const s of steps) {
      const provider = getProvider(s.id);
      if (!providerStatus(provider, vault).configured) { tried.push({ provider: provider.name, error: 'no key configured' }); continue; }
      try {
        const values = resolveValues(provider, vault);
        const candles = await rawCall(provider, priority, () => s.fn(values));
        const coversStart = candles[0].t <= start + 3 * step;
        const candidate = { candles, provider, coversStart };
        if (coversStart) { best = candidate; break; }
        if (!best || candles[0].t < best.candles[0].t) best = candidate;
        tried.push({ provider: provider.name, error: 'history starts later than requested — trying next source' });
      } catch (e) { tried.push({ provider: provider.name, error: redact(e.message, []) }); }
    }
    if (!best) {
      const err = new Error('No forex history source could answer'); err.tried = tried; throw err;
    }
    return {
      symbol: `${base}/${quote}`, tf, candles: best.candles,
      note: best.provider.id === 'frankfurter' ? 'ECB daily reference rate — OHLC flattened to the daily close.' : undefined,
      provenance: provenance(best.provider, { fallbackFrom: tried }),
    };
  }

  // ── Crypto events / news (CryptoPanic, CoinMarketCal) ─────────────────
  async function getCryptoNews(priority = 'interactive') {
    const ck = cacheKey(['crypto-news']);
    const cached = getCache(ck, 5 * 60 * 1000);
    if (cached && !cached.stale) return { ...cached.value, provenance: { ...cached.value.provenance, cached: true, ageMs: cached.age } };
    const provider = getProvider('cryptopanic');
    if (!providerStatus(provider, vault).configured) {
      const err = new Error('CryptoPanic key not configured'); err.noKey = true; throw err;
    }
    try {
      const values = resolveValues(provider, vault);
      const items = await rawCall(provider, priority, async () => {
        const j = await reqJson(`https://cryptopanic.com/api/v1/posts/?auth_token=${encodeURIComponent(values.apiKey)}&public=true&kind=news`, {}, secretsOf(values));
        return ((j && j.results) || []).map(r => ({
          title: r.title, link: r.url || r.original_url || '#', source: (r.source && (r.source.title || r.source.domain)) || r.domain || 'CryptoPanic',
          pubDate: r.published_at || '', sentiment: (r.votes && (r.votes.positive > r.votes.negative ? 'bullish' : r.votes.negative > r.votes.positive ? 'bearish' : 'neutral')) || 'neutral',
        })).filter(i => i.title);
      });
      const out = { items, provenance: provenance(provider, {}) };
      setCache(ck, out);
      return out;
    } catch (e) {
      if (cached) return { ...cached.value, stale: true, warning: 'CryptoPanic failed — showing last good data', provenance: { ...cached.value.provenance, cached: true, stale: true, ageMs: cached.age } };
      throw e;
    }
  }

  async function getCryptoEvents(priority = 'interactive') {
    const ck = cacheKey(['crypto-events']);
    const cached = getCache(ck, 30 * 60 * 1000);
    if (cached && !cached.stale) return { ...cached.value, provenance: { ...cached.value.provenance, cached: true, ageMs: cached.age } };
    const provider = getProvider('coinmarketcal');
    if (!providerStatus(provider, vault).configured) {
      const err = new Error('CoinMarketCal key not configured'); err.noKey = true; throw err;
    }
    try {
      const values = resolveValues(provider, vault);
      const events = await rawCall(provider, priority, async () => {
        const j = await reqJson('https://api.coinmarketcal.com/v1/events?max=20&page=1&sort_by=hot', { headers: { 'x-api-key': values.apiKey, 'Accept': 'application/json' } }, secretsOf(values));
        const rows = Array.isArray(j) ? j : (j && (j.events || j.data)) || [];
        return rows.map(e => ({
          title: e.title?.['en'] || e.title || e.name || '', date: e.date_event || e.date || '', coins: (e.coins || []).map(c => c.symbol || c).filter(Boolean),
          source: e.source || e.link || '', description: e.description?.['en'] || '',
        })).filter(e => e.title);
      });
      const out = { events, provenance: provenance(provider, {}) };
      setCache(ck, out);
      return out;
    } catch (e) {
      if (cached) return { ...cached.value, stale: true, warning: 'CoinMarketCal failed — showing last good data', provenance: { ...cached.value.provenance, cached: true, stale: true, ageMs: cached.age } };
      throw e;
    }
  }

  // ── source status / save / delete ──────────────────────────────────────
  function publicSources() {
    const provs = PROVIDERS.map(p => {
      const st = providerStatus(p, vault);
      const u = governor.usage(p.id);
      return { ...providerInfo(p), configured: st.configured, status: st.status, enhanced: st.enhanced, fields: st.fields, usage: u, health: health[p.id] || null };
    });
    return {
      ok: true,
      generatedAt: new Date(now()).toISOString(),
      vaultFile: path.relative(path.resolve(__dirname, '..'), vault.file) || 'data/secrets.json',
      needs: NEEDS.map(n => ({ ...n })),
      providers: provs,
    };
  }

  function saveKeys(providerId, values) {
    const provider = getProvider(providerId);
    if (!provider) throw new Error('Unknown provider');
    if (!values || typeof values !== 'object') throw new Error('Missing values');
    const saved = [];
    const merged = resolveValues(provider, vault, {});
    for (const f of provider.fields) {
      const raw = values[f.key];
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== 'string') throw new Error(`${f.label} must be text`);
      const v = raw.trim();
      if (!v) continue; // leave existing saved value untouched
      if (f.pattern && !new RegExp(f.pattern).test(v)) throw new Error(`${f.label}: ${f.patternMessage || 'invalid format'}`);
      if (v.length > 1024) throw new Error(`${f.label} is too long`);
      if (/[\x00-\x1f\x7f]/.test(v)) throw new Error(`${f.label} contains invalid characters`);
      vault.set(fieldKey(provider.id, f.key), v);
      saved.push(f.key);
    }
    if (!saved.length) throw new Error('Enter at least one field to save');
    return { ok: true, provider: provider.id, saved, sources: publicSources() };
  }

  function deleteKeys(providerId, field) {
    const provider = getProvider(providerId);
    if (!provider) throw new Error('Unknown provider');
    const fields = field ? provider.fields.filter(f => f.key === field) : provider.fields;
    if (!fields.length) throw new Error('Unknown field');
    const envManaged = fields.filter(f => vault.source(fieldKey(provider.id, f.key), f.env) === 'env');
    if (envManaged.length) {
      throw new Error(`Managed by environment variable ${envManaged.map(f => f.env).join(', ')} — remove it from the environment to clear this key`);
    }
    let removed = 0;
    for (const f of fields) if (vault.remove(fieldKey(provider.id, f.key))) removed++;
    return { ok: true, provider: provider.id, removed, sources: publicSources() };
  }

  async function testAll() {
    const pairs = await Promise.all(PROVIDERS.map(async (p) => [p.id, await testProvider(p.id)]));
    const results = Object.fromEntries(pairs);
    return { ok: true, results, sources: publicSources() };
  }

  /**
   * Call any Telegram Bot API method server-side. The token never leaves the
   * server and errors are redacted. `payload` is sent as JSON.
   */
  async function telegramApi(method, payload = {}, opts = {}) {
    const provider = getProvider('telegram');
    const values = resolveValues(provider, vault);
    if (!values.botToken) throw new Error('Telegram bot token must be configured in Settings first');
    if (/[^A-Za-z0-9_]/.test(String(method || ''))) throw new Error('Invalid Telegram method');
    const body = JSON.stringify(payload || {});
    const url = `https://api.telegram.org/bot${values.botToken}/${method}`;
    let j;
    if (customRequest) {
      j = await reqJson(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      }, secretsOf(values));
    } else {
      // Use https with family:4 — global fetch can fail with an empty "fetch failed"
      // on hosts with a broken IPv6 path (same issue documented in httpJson.js).
      const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 20000;
      j = await new Promise((resolve, reject) => {
        const req = https.request(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'NexusPortfolio/4.1' },
          timeout: timeoutMs,
          family: 4,
        }, res => {
          let data = ''; res.on('data', c => { data += c; });
          res.on('end', () => {
            try { resolve(JSON.parse(data)); }
            catch (_) { reject(new Error(`Telegram returned HTTP ${res.statusCode} (non-JSON)`)); }
          });
        });
        req.on('error', e => reject(new Error(describeError(e))));
        req.on('timeout', () => { req.destroy(); reject(new Error('Telegram request timed out')); });
        req.end(body);
      });
    }
    if (!j || !j.ok) throw new Error(redact((j && j.description) || `Telegram ${method} failed`, secretsOf(values)));
    return j.result;
  }

  async function sendTelegram(text, opts = {}) {
    const provider = getProvider('telegram');
    const values = resolveValues(provider, vault);
    if (!values.botToken || !values.chatId) throw new Error('Telegram bot token and chat ID must be configured in Settings first');
    const payload = {
      chat_id: opts.chatId || values.chatId,
      text: String(text || 'NEXUS test alert'),
      parse_mode: opts.parse_mode || 'HTML',
    };
    if (opts.reply_markup) payload.reply_markup = opts.reply_markup;
    if (opts.disable_notification) payload.disable_notification = true;
    const res = await telegramApi('sendMessage', payload);
    return { ok: true, messageId: res && res.message_id };
  }

  async function editTelegram(messageId, text, opts = {}) {
    const provider = getProvider('telegram');
    const values = resolveValues(provider, vault);
    if (!values.botToken || !values.chatId) throw new Error('Telegram bot token and chat ID must be configured in Settings first');
    const payload = {
      chat_id: opts.chatId || values.chatId,
      message_id: Number(messageId),
      text: String(text || ''),
      parse_mode: opts.parse_mode || 'HTML',
    };
    if (opts.reply_markup) payload.reply_markup = opts.reply_markup;
    return telegramApi('editMessageText', payload);
  }

  // ── HTTP plumbing ──────────────────────────────────────────────────────
  function guard(req) {
    const peer = req.socket && req.socket.remoteAddress;
    if (!LOOPBACK.has(peer)) return 'Keys and source settings are only available from the computer running NEXUS.';
    if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers.forwarded) return 'Settings cannot be changed through a proxy.';
    if (!HOST_OK.test(req.headers.host || '')) return 'Unexpected Host header.';
    if (req.headers.origin && !ORIGIN_OK.test(req.headers.origin)) return 'Cross-site request blocked.';
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-nexus-settings'] !== '1') return 'Missing X-Nexus-Settings header.';
    return null;
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []; let n = 0;
      req.on('data', c => { n += c.length; if (n > MAX_BODY) { reject(Object.assign(new Error('Request body too large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
      req.on('end', () => {
        if (!n) return resolve({});
        try { const j = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(j && typeof j === 'object' ? j : {}); }
        catch (_) { reject(Object.assign(new Error('Invalid JSON body'), { code: 400 })); }
      });
      req.on('error', reject);
    });
  }

  function send(res, code, body) {
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  async function handle(req, res, p) {
    const denied = guard(req);
    if (denied) return send(res, 403, { error: denied });
    try {
      const m = req.method;
      const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      if (p === '/api/research/sources' && m === 'GET') return send(res, 200, publicSources());

      if (p === '/api/research/keys' && m === 'POST') {
        const b = await readBody(req);
        try { return send(res, 200, saveKeys(String(b.provider || ''), b.values || {})); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (p === '/api/research/keys/delete' && m === 'POST') {
        const b = await readBody(req);
        try { return send(res, 200, deleteKeys(String(b.provider || ''), b.field ? String(b.field) : null)); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (p === '/api/research/keys/test' && m === 'POST') {
        const b = await readBody(req);
        if (!getProvider(String(b.provider || ''))) return send(res, 400, { error: 'Unknown provider' });
        const result = await testProvider(String(b.provider || ''), b.values && typeof b.values === 'object' ? b.values : {});
        return send(res, 200, { ...result, sources: publicSources() });
      }
      if (p === '/api/research/test-all' && m === 'POST') {
        const out = await testAll();
        return send(res, 200, out);
      }
      if (p === '/api/research/fundamentals' && m === 'GET') {
        const symbol = u.searchParams.get('symbol') || '';
        const type = u.searchParams.get('type') || 'auto';
        try {
          const data = await getFundamentals(symbol, type === 'auto' ? '' : type);
          return send(res, 200, { ok: true, data });
        } catch (e) {
          return send(res, 502, { error: e.message, tried: e.tried || null });
        }
      }
      if (p === '/api/research/calendar' && m === 'GET') {
        try { return send(res, 200, { ok: true, ...(await getCalendar()) }); }
        catch (e) { return send(res, 502, { error: e.message, tried: e.tried || null }); }
      }
      if (p === '/api/research/macro' && m === 'GET') {
        try { return send(res, 200, { ok: true, ...(await getMacroSeries(u.searchParams.get('series') || 'DGS10')) }); }
        catch (e) { return send(res, 502, { error: e.message, tried: e.tried || null }); }
      }
      if (p === '/api/research/candles' && m === 'GET') {
        try {
          const symbol = u.searchParams.get('symbol') || 'EUR/USD';
          const tf = u.searchParams.get('tf') || '1d';
          const limit = Number(u.searchParams.get('limit')) || 200;
          return send(res, 200, { ok: true, ...(await getForexCandles(symbol, tf, limit)) });
        } catch (e) { return send(res, 502, { error: e.message, tried: e.tried || null }); }
      }
      if (p === '/api/research/crypto-news' && m === 'GET') {
        try { return send(res, 200, { ok: true, ...(await getCryptoNews()) }); }
        catch (e) { return send(res, e.noKey ? 404 : 502, { error: e.message }); }
      }
      if (p === '/api/research/crypto-events' && m === 'GET') {
        try { return send(res, 200, { ok: true, ...(await getCryptoEvents()) }); }
        catch (e) { return send(res, e.noKey ? 404 : 502, { error: e.message }); }
      }
      if (p === '/api/research/telegram/send' && m === 'POST') {
        const b = await readBody(req);
        try { return send(res, 200, await sendTelegram(b.text || '🟢 NEXUS connected! Alerts will appear here.')); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      return send(res, 404, { error: 'Unknown research endpoint' });
    } catch (e) {
      return send(res, e.code === 413 || e.code === 400 ? e.code : 500, { error: e.message || 'Research error' });
    }
  }

  return {
    handle, vault, governor, publicSources, saveKeys, deleteKeys, testProvider, testAll,
    getFundamentals, getCalendar, getMacroSeries, getForexCandles, getForexHistory, getCryptoNews, getCryptoEvents, sendTelegram, editTelegram, telegramApi,
    detectType, parseForexPair, parseForexFactoryXml: (xml) => parseForexFactoryXml(xml), health,
  };
}

module.exports = { createResearch, defaultRequest, _internals: { redact, httpError } };
