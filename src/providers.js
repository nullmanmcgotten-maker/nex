'use strict';
/**
 * providers.js — provider registry for the NEXUS data backbone.
 *
 * One place describes every data source: what job it does, where to get a key,
 * free-tier limits, licence/terms tag, and how its fields map to environment
 * variables (see keyVault.js). The research API and the Settings screen are
 * both driven from this registry, so adding a source is a single entry here.
 */

const PROVIDERS = [
  // ── Fundamentals ────────────────────────────────────────────────────────
  {
    id: 'fmp', name: 'FMP', fullName: 'Financial Modeling Prep', need: 'fundamentals',
    role: 'Stock fundamentals & ratios',
    description: 'Full statements, ratios, analyst data. On-demand lookups only — the free tier is small.',
    fields: [{ key: 'apiKey', env: 'FMP_API_KEY', label: 'API key', secret: true, required: true }],
    limits: { perMinute: null, perDay: 250 }, limitNote: '~250 calls/day on the free plan (end-of-day data).',
    terms: { code: 'personal', label: 'Free · personal use', note: 'Check FMP terms before hosting publicly.' },
    signup: 'https://site.financialmodelingprep.com/developer/docs/pricing',
  },
  {
    id: 'finnhub', name: 'Finnhub', fullName: 'Finnhub', need: 'fundamentals',
    role: 'Quotes, metrics, economic calendar',
    description: 'Free personal tier: ~60 calls/min. Stock candles are premium; quotes/metrics are used here.',
    fields: [{ key: 'apiKey', env: 'FINNHUB_API_KEY', label: 'API key', secret: true, required: true }],
    limits: { perMinute: 60, perDay: null }, limitNote: '~60 calls/min (free tier limits may change).',
    terms: { code: 'personal', label: 'Free · personal use', note: 'Personal use only on the free tier.' },
    signup: 'https://finnhub.io/register',
  },
  {
    id: 'yahoo', keyless: true, name: 'Yahoo Finance', fullName: 'Yahoo Finance (server-side)', need: 'fundamentals',
    role: 'Quotes, fundamentals, stock history',
    description: 'Fetched by the NEXUS server with a cookie/crumb session — the browser cannot call it reliably.',
    fields: [], limits: {}, limitNote: 'No key. Unofficial endpoint — may rate-limit.',
    terms: { code: 'keyless', label: 'Keyless · unofficial', note: 'Unofficial public endpoint; may be rate-limited.' },
    signup: 'https://finance.yahoo.com',
  },
  {
    id: 'sec-edgar', keyless: true, name: 'SEC EDGAR', fullName: 'SEC EDGAR', need: 'fundamentals',
    role: 'Official company filings & XBRL facts',
    description: 'Keyless official US filing data (companyfacts XBRL). Slower and less complete than a quote API, but authoritative.',
    fields: [], limits: {}, limitNote: 'No key. Be polite with request rate (SEC asks for a descriptive User-Agent).',
    terms: { code: 'keyless', label: 'Public · US government', note: 'Public filings data.' },
    signup: 'https://www.sec.gov/edgar/sec-api-documentation',
  },
  {
    id: 'alphavantage', name: 'Alpha Vantage', fullName: 'Alpha Vantage', need: 'fundamentals',
    role: 'Last-resort fundamentals backup',
    description: 'Very tight free quota (~25 calls/day). Kept last in the chain as a backup only.',
    fields: [{ key: 'apiKey', env: 'ALPHAVANTAGE_API_KEY', label: 'API key', secret: true, required: true }],
    limits: { perMinute: 5, perDay: 25 }, limitNote: '~25 calls/day on the free tier.',
    terms: { code: 'personal', label: 'Free · personal use', note: 'Free tier is very limited.' },
    signup: 'https://www.alphavantage.co/support/#api-key',
  },

  // ── Forex ───────────────────────────────────────────────────────────────
  {
    id: 'twelvedata', name: 'Twelve Data', fullName: 'Twelve Data', need: 'forex',
    role: 'Forex / stock / crypto candles',
    description: 'Forex candles for charts and Strategy Lab backtests. Free plan is small and non-commercial.',
    fields: [{ key: 'apiKey', env: 'TWELVEDATA_API_KEY', label: 'API key', secret: true, required: true }],
    limits: { perMinute: 8, perDay: 800 }, limitNote: 'Free plan: 8 calls/min, 800/day.',
    terms: { code: 'non-commercial', label: 'Free · non-commercial', note: 'Free plan is not licensed for commercial use.' },
    signup: 'https://twelvedata.com/pricing',
  },
  {
    id: 'oanda', name: 'OANDA Practice', fullName: 'OANDA REST API (practice)', need: 'forex',
    role: 'Forex candles & demo trading',
    description: 'Practice-account token. Deep forex history (5s to monthly) and demo orders. Tested against the practice host by default.',
    fields: [{ key: 'apiToken', env: 'OANDA_API_TOKEN', label: 'Practice API token', secret: true, required: true }],
    limits: { perMinute: null, perDay: null }, limitNote: 'Rate limits are not stated on the free practice tier.',
    terms: { code: 'free-demo', label: 'Free practice account', note: 'Practice account mirrors the live API; check OANDA terms.' },
    signup: 'https://www.oanda.com/uk-en/trading/platforms/rest-api/',
  },
  {
    id: 'frankfurter', keyless: true, name: 'Frankfurter (ECB)', fullName: 'Frankfurter / ECB daily rates', need: 'forex',
    role: 'Keyless daily forex reference rates',
    description: 'ECB daily reference rates, MIT-licensed. Daily closes only — no intraday candles.',
    fields: [], limits: {}, limitNote: 'No key. Daily rates only; not for intraday charts.',
    terms: { code: 'keyless', label: 'Keyless · MIT / ECB', note: 'ECB daily reference rates.' },
    signup: 'https://frankfurter.dev/',
  },

  // ── Macro ────────────────────────────────────────────────────────────────
  {
    id: 'fred', name: 'FRED', fullName: 'FRED (St. Louis Fed)', need: 'macro',
    role: 'Policy rates, yields, inflation, employment',
    description: 'FRED API key gives clean JSON series (DGS10, DFF, CPIAUCSL, UNRATE, ...).',
    fields: [{ key: 'apiKey', env: 'FRED_API_KEY', label: 'API key', secret: true, required: true }],
    limits: { perMinute: 120, perDay: null }, limitNote: 'Free key; generous limits.',
    terms: { code: 'public', label: 'Free · public data', note: 'Federal Reserve economic data.' },
    signup: 'https://fred.stlouisfed.org/docs/api/api_key.html',
  },
  {
    id: 'fred-csv', keyless: true, name: 'FRED CSV', fullName: 'FRED keyless CSV', need: 'macro',
    role: 'Keyless macro series fallback',
    description: 'Downloads the same FRED series as CSV without a key (fredgraph.csv).',
    fields: [], limits: {}, limitNote: 'No key. Slower / heavier than the JSON API.',
    terms: { code: 'keyless', label: 'Keyless · public data', note: 'Federal Reserve economic data.' },
    signup: 'https://fred.stlouisfed.org/',
  },

  // ── Crypto ───────────────────────────────────────────────────────────────
  {
    id: 'coingecko', keyless: true, name: 'CoinGecko', fullName: 'CoinGecko', need: 'crypto',
    role: 'Crypto market caps, supply, prices',
    description: 'Works keyless (~5 calls/min). Adding a free Demo key raises the rate limit.',
    fields: [{ key: 'demoKey', env: 'COINGECKO_DEMO_API_KEY', label: 'Demo API key (optional)', secret: true, required: false }],
    limits: { perMinute: 5, perDay: null }, limitNote: 'Keyless ~5 calls/min; a Demo key raises the limit (unconfirmed exact number).',
    terms: { code: 'keyless', label: 'Works keyless', note: 'Keyless is shared and slow; Demo key is faster.' },
    signup: 'https://www.coingecko.com/en/api/pricing',
  },
  {
    id: 'defillama', keyless: true, name: 'DefiLlama', fullName: 'DefiLlama', need: 'crypto',
    role: 'TVL, fees, stablecoin flows',
    description: 'Keyless DeFi protocol TVL and chain data.',
    fields: [], limits: {}, limitNote: 'No key. Public API.',
    terms: { code: 'keyless', label: 'Keyless · free', note: 'Public API.' },
    signup: 'https://defillama.com/',
  },

  // ── Events & news ────────────────────────────────────────────────────────
  {
    id: 'coinmarketcal', name: 'CoinMarketCal', fullName: 'CoinMarketCal', need: 'events',
    role: 'Crypto event calendar (unlocks, listings)',
    description: 'Crypto events with impact tags. Free tier limits not verified in this round.',
    fields: [{ key: 'apiKey', env: 'COINMARKETCAL_API_KEY', label: 'API key', secret: true, required: true }],
    limits: { perMinute: null, perDay: null }, limitNote: 'Free-tier limits not verified — check at signup.',
    terms: { code: 'unverified', label: 'Free · limits unverified', note: 'Check terms at signup.' },
    signup: 'https://www.coinmarketcal.com/developer',
  },
  {
    id: 'cryptopanic', name: 'CryptoPanic', fullName: 'CryptoPanic', need: 'events',
    role: 'Crypto news with sentiment votes',
    description: 'Crypto headlines with community sentiment. Free tier limits not verified.',
    fields: [{ key: 'apiKey', env: 'CRYPTOPANIC_API_KEY', label: 'Auth token', secret: true, required: true }],
    limits: { perMinute: null, perDay: null }, limitNote: 'Free-tier limits not verified — check at signup.',
    terms: { code: 'unverified', label: 'Free · limits unverified', note: 'Check terms at signup.' },
    signup: 'https://cryptopanic.com/developers/api/',
  },
  {
    id: 'rss', keyless: true, name: 'RSS feeds', fullName: 'Public RSS feeds', need: 'events',
    role: 'Markets, crypto, forex & macro headlines',
    description: 'Server-side RSS fetch with dedup; works without any key.',
    fields: [], limits: {}, limitNote: 'No key.',
    terms: { code: 'keyless', label: 'Keyless · public feeds', note: 'Public RSS feeds.' },
    signup: 'https://news.google.com/',
  },

  // ── Calendar ─────────────────────────────────────────────────────────────
  {
    id: 'forexfactory', keyless: true, name: 'ForexFactory', fullName: 'ForexFactory calendar feed', need: 'calendar',
    role: 'Economic calendar (this week)',
    description: 'Fetched directly by the NEXUS server — no third-party CORS proxy.',
    fields: [], limits: {}, limitNote: 'No key. Unofficial public XML feed.',
    terms: { code: 'keyless', label: 'Keyless · unofficial', note: 'Unofficial feed; may be rate-limited.' },
    signup: 'https://www.forexfactory.com/calendar',
  },

  // ── Stocks / trading ─────────────────────────────────────────────────────
  {
    id: 'alpaca', name: 'Alpaca', fullName: 'Alpaca Markets', need: 'stocks',
    role: 'Stock candles & paper trading',
    description: 'Free plan: IEX-only equities data, 200 historical calls/min, paper trading.',
    fields: [
      { key: 'keyId', env: 'ALPACA_KEY_ID', label: 'API key ID', secret: false, required: true },
      { key: 'secretKey', env: 'ALPACA_SECRET_KEY', label: 'API secret', secret: true, required: true },
    ],
    limits: { perMinute: 200, perDay: null }, limitNote: 'Free plan: 200 historical calls/min (IEX-only equities data).',
    terms: { code: 'free', label: 'Free · paper + IEX data', note: 'Check Alpaca terms for commercial use.' },
    signup: 'https://alpaca.markets/',
  },

  // ── On-chain ─────────────────────────────────────────────────────────────
  {
    id: 'etherscan', name: 'Etherscan', fullName: 'Etherscan family', need: 'onchain',
    role: 'Whale transfers, token holders',
    description: 'Etherscan-family API key (Ethereum and compatible explorers).',
    fields: [{ key: 'apiKey', env: 'ETHERSCAN_API_KEY', label: 'API key', secret: true, required: true }],
    limits: { perMinute: 5, perDay: 100000 }, limitNote: 'Free tier ~5 calls/sec, 100k/day (may change).',
    terms: { code: 'free', label: 'Free · personal use', note: 'Check Etherscan terms.' },
    signup: 'https://etherscan.io/apis',
  },

  // ── Telegram ─────────────────────────────────────────────────────────────
  {
    id: 'telegram', name: 'Telegram', fullName: 'Telegram API + Bot', need: 'telegram',
    role: 'Bot alerts and channel signal reading',
    description: 'Bot token + chat ID power server-side alerts. API ID/hash come from my.telegram.org for channel reading.',
    fields: [
      { key: 'apiId', env: 'TELEGRAM_API_ID', label: 'API ID', secret: false, required: false, placeholder: 'e.g. 1234567 (optional for alerts)', pattern: '^\\d+$', patternMessage: 'API ID must be numeric' },
      { key: 'apiHash', env: 'TELEGRAM_API_HASH', label: 'API hash', secret: true, required: false, placeholder: '32-character hex hash (optional for alerts)', pattern: '^[a-fA-F0-9]{32}$', patternMessage: 'API hash must be 32 hex characters' },
      { key: 'botToken', env: 'TELEGRAM_BOT_TOKEN', label: 'Bot token', secret: true, required: false, placeholder: '123456:ABC-DEF...' },
      { key: 'chatId', env: 'TELEGRAM_CHAT_ID', label: 'Chat ID', secret: false, required: false, placeholder: 'e.g. 123456789 or @channel', pattern: '^-?\\d+$|^@[A-Za-z0-9_]{4,}$', patternMessage: 'Chat ID must be a number or @channel' },
    ],
    limits: {}, limitNote: 'Free. Bot API is generous; avoid spamming.',
    terms: { code: 'free', label: 'Free · your own account', note: 'Use your own credentials; never share session files.' },
    signup: 'https://my.telegram.org',
  },
];

const NEEDS = [
  { id: 'fundamentals', label: 'Stock Fundamentals', icon: '🏦', chain: ['fmp', 'finnhub', 'yahoo', 'sec-edgar', 'alphavantage'], note: 'FMP → Finnhub → Yahoo → SEC EDGAR → Alpha Vantage backup' },
  { id: 'forex', label: 'Forex Data & Demo', icon: '💱', chain: ['twelvedata', 'oanda', 'frankfurter'], note: 'Twelve Data → OANDA practice → Frankfurter (daily only)' },
  { id: 'macro', label: 'Macro & Rates', icon: '🌐', chain: ['fred', 'fred-csv'], note: 'FRED API → FRED keyless CSV' },
  { id: 'crypto', label: 'Crypto Market Data', icon: '🪙', chain: ['coingecko', 'defillama'], note: 'CoinGecko (keyless or Demo key) → DefiLlama' },
  { id: 'events', label: 'Crypto Events & News', icon: '📅', chain: ['coinmarketcal', 'cryptopanic', 'rss'], note: 'CoinMarketCal → CryptoPanic → RSS' },
  { id: 'calendar', label: 'Economic Calendar', icon: '🗓', chain: ['forexfactory', 'finnhub'], note: 'ForexFactory (server-side) → Finnhub' },
  { id: 'stocks', label: 'Stocks & Paper Trading', icon: '📈', chain: ['alpaca', 'yahoo'], note: 'Alpaca → Yahoo' },
  { id: 'onchain', label: 'On-chain Data', icon: '⛓', chain: ['etherscan'], note: 'Etherscan family' },
  { id: 'telegram', label: 'Telegram Alerts & Signals', icon: '📱', chain: ['telegram'], note: 'Telegram API + Bot credentials' },
];

const BY_ID = Object.fromEntries(PROVIDERS.map(p => [p.id, p]));
const NEED_BY_ID = Object.fromEntries(NEEDS.map(n => [n.id, n]));

function getProvider(id) { return BY_ID[id] || null; }
function fieldKey(providerId, fieldKeyName) { return `${providerId}.${fieldKeyName}`; }

/** Resolve effective values for every field in a provider (secrets included). Server-only. */
function resolveValues(provider, vault, overrides) {
  const out = {};
  for (const f of provider.fields) {
    const k = fieldKey(provider.id, f.key);
    let v = '';
    if (overrides && typeof overrides[f.key] === 'string' && overrides[f.key].trim()) v = overrides[f.key].trim();
    else v = vault.get(k, f.env);
    out[f.key] = v;
  }
  return out;
}

/**
 * Configuration status of one provider. Never includes secret values.
 * status: 'configured' | 'keyless' | 'partial' | 'not-set'
 */
function providerStatus(provider, vault, overrides) {
  const fields = provider.fields.map((f) => {
    const k = fieldKey(provider.id, f.key);
    const st = vault.fieldStatus(k, f.env);
    const val = resolveValues({ ...provider, fields: [f] }, vault, overrides)[f.key];
    return {
      key: f.key, label: f.label, secret: f.secret !== false,
      required: f.required !== false, placeholder: f.placeholder || '',
      pattern: f.pattern || null, patternMessage: f.patternMessage || null,
      configured: !!val,
      source: st.envManaged ? 'env' : (val ? (overrides && overrides[f.key] ? 'input' : st.source) : 'none'),
      envVar: f.env, envManaged: st.envManaged,
      hint: val ? vault.maskHint(val) : '',
    };
  });
  const required = fields.filter(f => f.required);
  const anySet = fields.some(f => f.configured);
  const allRequired = required.length > 0 && required.every(f => f.configured);
  let status, configured, enhanced = false;
  if (provider.keyless) {
    configured = true;
    enhanced = anySet;
    status = anySet ? 'configured' : 'keyless';
  } else if (required.length === 0) {
    configured = anySet;
    status = anySet ? 'configured' : 'not-set';
  } else if (allRequired) {
    configured = true;
    status = 'configured';
  } else {
    configured = false;
    status = anySet ? 'partial' : 'not-set';
  }
  return { configured, status, enhanced, fields };
}

function providerInfo(provider) {
  return {
    id: provider.id, name: provider.name, fullName: provider.fullName, need: provider.need, role: provider.role,
    description: provider.description, signup: provider.signup, limits: provider.limits || {},
    limitNote: provider.limitNote || '', terms: provider.terms || { code: 'unknown', label: 'Unknown', note: '' },
    keyless: !!provider.keyless,
  };
}

module.exports = { PROVIDERS, NEEDS, BY_ID, NEED_BY_ID, getProvider, fieldKey, resolveValues, providerStatus, providerInfo };
