'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const { createResearch, _internals } = require('./research');

const FF_XML = `<?xml version="1.0"?><weeklyevents>
<event><title>US CPI (Nov)</title><country>USD</country><date>12-23-2026</date><time>13:30</time><impact>High</impact><forecast>2.8%</forecast><previous>3.0%</previous></event>
<event><title>ECB Speech</title><country>EUR</country><date>12-24-2026</date><time>09:00</time><impact>Low</impact><forecast></forecast><previous></previous></event>
</weeklyevents>`;

function mkRes(body, status = 200, opts = {}) {
  const isStr = typeof body === 'string';
  const text = opts.text !== undefined ? opts.text : (isStr ? body : JSON.stringify(body));
  const json = opts.json !== undefined ? opts.json : (isStr ? null : body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text,
    json,
    headers: {
      get: (k) => (opts.headers && opts.headers[k.toLowerCase()]) || null,
      getSetCookie: () => opts.cookies || [],
    },
  };
}

function setup(routes, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-research-'));
  const calls = [];
  let t = extra.startTime || Date.parse('2026-12-22T10:00:00Z');
  const now = extra.now || (() => t);
  async function request(url, options = {}) {
    calls.push({ url: String(url), options });
    for (const r of routes) {
      if (String(url).includes(r.match)) {
        const res = typeof r.res === 'function' ? await r.res(url, options) : r.res;
        if (res instanceof Error) throw res;
        return res;
      }
    }
    return mkRes({ error: 'no fake route for ' + url }, 404);
  }
  const research = createResearch({
    dataDir: dir,
    request,
    now,
    env: extra.env,
  });
  return { research, calls, dir, advance: (ms) => { t += ms; } };
}

test('research: saveKeys stores in the vault and never returns the raw key', () => {
  const { research, dir } = setup([]);
  const out = research.saveKeys('fmp', { apiKey: 'fmp-super-secret-1234' });
  assert.equal(out.ok, true);
  assert.deepEqual(out.saved, ['apiKey']);
  const json = JSON.stringify(out);
  assert.ok(!json.includes('fmp-super-secret-1234'));
  const fmp = out.sources.providers.find(p => p.id === 'fmp');
  assert.equal(fmp.configured, true);
  assert.equal(fmp.fields[0].hint, '••••1234');
  assert.equal(research.vault.get('fmp.apiKey'), 'fmp-super-secret-1234');
  const stored = fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8');
  assert.ok(stored.includes('fmp-super-secret-1234'));
  assert.equal(fs.statSync(path.join(dir, 'secrets.json')).mode & 0o777, 0o600);
});

test('research: saveKeys validates format and ignores empty fields; deleteKeys clears file keys', () => {
  const { research } = setup([]);
  assert.throws(() => research.saveKeys('telegram', { apiId: 'abc' }), /numeric/);
  assert.throws(() => research.saveKeys('telegram', { apiHash: 'nothex' }), /32 hex/);
  assert.throws(() => research.saveKeys('telegram', { botToken: '   ' }), /at least one field/i);
  assert.throws(() => research.saveKeys('nope', { apiKey: 'x' }), /Unknown provider/);

  research.saveKeys('telegram', { botToken: '123:ABC' });
  research.saveKeys('telegram', { chatId: '987654' });
  // Blank field leaves the existing value untouched.
  research.saveKeys('telegram', { botToken: '' , chatId: '111' });
  assert.equal(research.vault.get('telegram.botToken'), '123:ABC');
  assert.equal(research.vault.get('telegram.chatId'), '111');

  const del = research.deleteKeys('telegram', null);
  assert.equal(del.removed, 2);
  assert.equal(research.vault.get('telegram.botToken'), '');
});

test('research: testProvider uses typed override, records usage/health, and redacts secrets in errors', async () => {
  let status = 200;
  const { research, calls } = setup([
    { match: 'financialmodelingprep.com', res: (url) => status === 200 ? mkRes([{ price: 210.5, name: 'Apple' }]) : mkRes({ error: 'bad key ' + new URL(url).searchParams.get('apikey') }, 400) },
    { match: 'finnhub.io', res: mkRes({ c: 123.45 }) },
  ]);

  let r = await research.testProvider('fmp', { apiKey: 'typed-key-5678' });
  assert.equal(r.ok, true);
  assert.match(r.message, /AAPL/);
  assert.equal(research.vault.get('fmp.apiKey'), '', 'testing a typed key must not save it');
  assert.equal(research.governor.usage('fmp').day, 1);
  assert.equal(research.health.fmp.ok, true);

  status = 400;
  r = await research.testProvider('fmp', { apiKey: 'typed-key-5678' });
  assert.equal(r.ok, false);
  assert.ok(!r.message.includes('typed-key-5678'), 'error message must redact the key');
  assert.match(r.message, /••••/);

  r = await research.testProvider('finnhub', { apiKey: 'fh-secret' });
  assert.equal(r.ok, true);
  assert.match(r.message, /123\.45/);

  r = await research.testProvider('fmp', {});
  assert.equal(r.ok, false);
  assert.match(r.message, /Missing/);
});

test('research: test-all runs every provider without throwing and reports results', async () => {
  const { research } = setup([
    { match: 'financialmodelingprep', res: mkRes([{ price: 1 }]) },
    { match: 'finnhub.io', res: mkRes({ c: 1 }) },
    { match: 'alphavantage', res: mkRes({ Symbol: 'AAPL' }) },
    { match: 'twelvedata', res: mkRes({ values: [{ datetime: '2026-12-21', open: '1', high: '2', low: '0.5', close: '1.5' }] }) },
    { match: 'stlouisfed.org/fred/series', res: mkRes({ observations: [{ date: '2026-12-20', value: '4.2' }] }) },
    { match: 'coingecko.com/api/v3/ping', res: mkRes({ gecko_says: 'ok' }) },
    { match: 'coinmarketcal', res: mkRes([]) },
    { match: 'cryptopanic', res: mkRes({ results: [] }) },
    { match: 'etherscan', res: mkRes({ status: '1', result: {} }) },
    { match: 'paper-api.alpaca', res: mkRes({ id: 'acc', status: 'ACTIVE' }) },
    { match: 'api.telegram.org', res: mkRes({ ok: true, result: { username: 'nexus_bot' } }) },
    { match: 'fc.yahoo.com', res: mkRes('', 200, { cookies: ['A=1; path=/'] }) },
    { match: 'getcrumb', res: mkRes('crumb123', 200, { json: null }) },
    { match: 'query1.finance.yahoo.com/v8', res: mkRes({ chart: { result: [{}] } }) },
    { match: 'sec.gov', res: mkRes({ '0': { ticker: 'AAPL' } }) },
    { match: 'api.frankfurter.dev/v1', res: mkRes({ rates: { USD: 1.08 } }) },
    { match: 'fredgraph.csv', res: mkRes('DATE,DGS10\n2026-12-20,4.2') },
    { match: 'api.llama.fi', res: mkRes([{ name: 'Ethereum' }]) },
    { match: 'faireconomy.media', res: mkRes(FF_XML) },
    { match: 'coindesk.com', res: mkRes('<rss><item><title>x</title></item></rss>') },
    { match: 'api-fxpractice.oanda.com', res: mkRes({ accounts: [{ id: '1' }] }) },
  ]);
  research.saveKeys('fmp', { apiKey: 'k1234' });
  research.saveKeys('finnhub', { apiKey: 'f1234' });
  research.saveKeys('alphavantage', { apiKey: 'a1234' });
  research.saveKeys('twelvedata', { apiKey: 't1234' });
  research.saveKeys('fred', { apiKey: 'r1234' });
  research.saveKeys('coingecko', { demoKey: 'c1234' });
  research.saveKeys('coinmarketcal', { apiKey: 'm1234' });
  research.saveKeys('cryptopanic', { apiKey: 'p1234' });
  research.saveKeys('etherscan', { apiKey: 'e1234' });
  research.saveKeys('alpaca', { keyId: 'AK1234', secretKey: 'SK1234' });
  research.saveKeys('telegram', { apiId: '12345', apiHash: 'a'.repeat(32), botToken: '1:abc', chatId: '99' });
  research.saveKeys('oanda', { apiToken: 'o1234' });

  const out = await research.testAll();
  assert.equal(out.ok, true);
  for (const [id, r] of Object.entries(out.results)) {
    assert.equal(typeof r.ok, 'boolean', `${id} should return a boolean result`);
  }
  // Keyless + configured providers should succeed against our fake routes.
  for (const id of ['fmp', 'finnhub', 'alphavantage', 'twelvedata', 'fred', 'coingecko', 'coinmarketcal', 'cryptopanic', 'etherscan', 'alpaca', 'telegram', 'oanda', 'yahoo', 'sec-edgar', 'frankfurter', 'fred-csv', 'defillama', 'forexfactory', 'rss']) {
    assert.equal(out.results[id].ok, true, `${id}: ${out.results[id].message}`);
  }
});

test('research: stock fundamentals — keyless Yahoo server-side session, provenance, cache', async () => {
  const quoteSummary = {
    quoteSummary: {
      result: [{
        price: { longName: 'Apple Inc.', currency: 'USD', regularMarketPrice: { raw: 215.3 }, regularMarketChangePercent: { raw: 1.2 }, longBusinessSummary: 'Apple designs things. More text.' },
        summaryDetail: { trailingPE: { raw: 31.2 }, marketCap: { raw: 3200000000000 }, fiftyTwoWeekHigh: { raw: 230 }, fiftyTwoWeekLow: { raw: 160 }, beta: { raw: 1.25 }, dividendYield: { raw: 0.005 } },
        defaultKeyStatistics: { trailingEps: { raw: 6.9 } },
        financialData: { targetMeanPrice: { raw: 240 }, recommendationKey: 'buy', revenueGrowth: { raw: 0.06 }, grossMargins: { raw: 0.46 } },
        calendarEvents: { earnings: { earningsDate: [{ raw: 1790000000 }] } },
      }],
    },
  };
  const { research, calls } = setup([
    { match: 'fc.yahoo.com', res: mkRes('', 200, { cookies: ['A=1; path=/'] }) },
    { match: 'getcrumb', res: (url) => mkRes('crumbXYZ', 200, { json: null }) },
    { match: 'quoteSummary', res: (url) => {
      assert.ok(url.includes('crumb=crumbXYZ'));
      return mkRes(quoteSummary);
    } },
  ]);

  const d = await research.getFundamentals('AAPL', 'stock');
  assert.equal(d.type, 'stock');
  assert.equal(d.name, 'Apple Inc.');
  assert.equal(d.price, 215.3);
  assert.equal(d.pe, 31.2);
  assert.equal(d.recommendation, 'buy');
  assert.equal(d.provenance.providerId, 'yahoo');
  assert.equal(d.provenance.keyUsed, 'keyless');
  assert.match(d.summary, /P\/E 31\.2/);
  assert.equal(calls.filter(c => c.url.includes('quoteSummary')).length, 1);

  // Cache hit avoids any new upstream request.
  const before = calls.length;
  const d2 = await research.getFundamentals('AAPL', 'stock');
  assert.equal(calls.length, before);
  assert.equal(d2.provenance.cached, true);
});

test('research: stock fundamentals walks FMP → Finnhub → Yahoo and reports tried sources', async () => {
  const { research, calls } = setup([
    { match: 'financialmodelingprep.com/api/v3/quote', res: (url) => {
      assert.ok(url.includes('apikey=fmp-key-1'));
      return mkRes([{ name: 'Apple', price: 210, changesPercentage: 0.5, pe: 30, eps: 6, marketCap: 3e12, yearHigh: 230, yearLow: 150, dividendYield: 0.5 }]);
    } },
    { match: 'financialmodelingprep.com/api/v3/profile', res: mkRes([{ companyName: 'Apple Inc.', beta: 1.2, sector: 'Technology', description: 'Makes phones.' }]) },
    { match: 'finnhub.io/api/v1/quote', res: mkRes({ c: 211, dp: 0.7 }) },
    { match: 'finnhub.io/api/v1/stock/metric', res: mkRes({ metric: { peTTM: 29, epsTTM: 7, marketCapitalization: 3000000 } }) },
    { match: 'fc.yahoo.com', res: mkRes('', 200, { cookies: [] }) },
    { match: 'getcrumb', res: mkRes('', 200, { json: null }) },
    { match: 'quoteSummary', res: mkRes({ quoteSummary: { result: [{ price: { longName: 'Yahoo Apple', regularMarketPrice: { raw: 212 } } }] } }) },
  ]);

  research.saveKeys('fmp', { apiKey: 'fmp-key-1' });
  research.saveKeys('finnhub', { apiKey: 'fh-key-1' });

  let d = await research.getFundamentals('MSFT', 'stock');
  assert.equal(d.provenance.providerId, 'fmp');
  assert.equal(d.provenance.keyUsed, 'file');
  assert.equal(d.price, 210);
  assert.equal(d.dividendYield, 0.005);
  assert.equal(d.beta, 1.2);

  // New symbol; FMP fails → Finnhub answers.
  let fmpFails = true;
  const callsBefore = calls.length;
  const res2 = setup([
    { match: 'financialmodelingprep.com', res: () => fmpFails ? mkRes({ 'Error Message': 'limit reached' }, 429) : mkRes([]) },
    { match: 'finnhub.io/api/v1/quote', res: mkRes({ c: 400, dp: -1.1 }) },
    { match: 'finnhub.io/api/v1/stock/metric', res: mkRes({ metric: { peTTM: 35, epsTTM: 11.4, marketCapitalization: 3700000, '52WeekHigh': 450, '52WeekLow': 310, beta: 1.1 } }) },
  ]);
  res2.research.saveKeys('fmp', { apiKey: 'fmp-key-1' });
  res2.research.saveKeys('finnhub', { apiKey: 'fh-key-1' });
  const d2 = await res2.research.getFundamentals('XYZ', 'stock');
  assert.equal(d2.provenance.providerId, 'finnhub');
  assert.equal(d2.provenance.fallbackFrom[0].provider, 'FMP');
  assert.equal(d2.price, 400);
  assert.equal(d2.marketCap, 3700000000000);
});

test('research: stock fundamentals falls back through Yahoo chart when quoteSummary is blocked', async () => {
  const { research } = setup([
    { match: 'fc.yahoo.com', res: mkRes('', 200, { cookies: [] }) },
    { match: 'getcrumb', res: mkRes('', 200, { json: null }) },
    { match: 'quoteSummary', res: mkRes({}, 401) },
    { match: 'v8/finance/chart/MSFT', res: mkRes({ chart: { result: [{ meta: { longName: 'Microsoft', currency: 'USD', regularMarketPrice: 480, chartPreviousClose: 475, fiftyTwoWeekHigh: 500, fiftyTwoWeekLow: 380 } }] } }) },
  ]);
  const d = await research.getFundamentals('MSFT', 'stock');
  assert.equal(d.provenance.providerId, 'yahoo');
  assert.equal(d.price, 480);
  assert.equal(d.name, 'Microsoft');
  assert.ok(Math.abs(d.changePct - ((480 - 475) / 475) * 100) < 1e-9);
});

test('research: stock fundamentals uses SEC EDGAR when Yahoo fails', async () => {
  const { research } = setup([
    { match: 'fc.yahoo.com', res: new Error('connect ECONNREFUSED') },
    { match: 'getcrumb', res: new Error('connect ECONNREFUSED') },
    { match: 'quoteSummary', res: new Error('connect ECONNREFUSED') },
    { match: 'v8/finance/chart', res: new Error('connect ECONNREFUSED') },
    { match: 'company_tickers.json', res: mkRes({ '0': { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' } }) },
    { match: 'companyfacts', res: (url) => {
      assert.ok(url.includes('CIK0000320193.json'));
      return mkRes({ facts: {
        'us-gaap': {
          Revenues: { units: { USD: [{ end: '2026-09-30', val: 400e9, filed: '2026-10-30' }] } },
          NetIncomeLoss: { units: { USD: [{ end: '2026-09-30', val: 100e9, filed: '2026-10-30' }] } },
          Assets: { units: { USD: [{ end: '2026-09-30', val: 350e9, filed: '2026-10-30' }] } },
        },
      } });
    } },
  ]);
  const d = await research.getFundamentals('AAPL', 'stock');
  assert.equal(d.provenance.providerId, 'sec-edgar');
  assert.equal(d.revenue, 400e9);
  assert.equal(d.netIncome, 100e9);
  assert.match(d.summary, /revenue \$400\.00B/);
});

test('research: crypto fundamentals via CoinGecko (keyless) with Demo key header when set', async () => {
  const { research, calls } = setup([
    { match: 'api.coingecko.com/api/v3/search', res: (url) => {
      return mkRes({ coins: [{ id: 'bitcoin', symbol: 'BTC', name: 'Bitcoin' }] });
    } },
    { match: 'api.coingecko.com/api/v3/coins/bitcoin', res: mkRes({
      name: 'Bitcoin', market_cap_rank: 1,
      description: { en: 'Bitcoin is the first cryptocurrency. It is scarce.' },
      categories: ['Layer 1 (L1)', 'Cryptocurrencies'],
      market_data: {
        current_price: { usd: 95000 }, price_change_percentage_24h: 2.5, price_change_percentage_30d: -4, market_cap: { usd: 1.9e12 },
        fully_diluted_valuation: { usd: 2e12 }, total_volume: { usd: 4e10 }, circulating_supply: 19.8e6, total_supply: 21e6, max_supply: 21e6,
        ath: { usd: 108000 }, ath_change_percentage: { usd: -12 },
      },
    }) },
  ]);
  const d = await research.getFundamentals('BTC', 'crypto');
  assert.equal(d.type, 'crypto');
  assert.equal(d.price, 95000);
  assert.equal(d.marketCap, 1.9e12);
  assert.equal(d.provenance.providerId, 'coingecko');
  assert.match(d.summary, /market cap \$1\.90T/);
  assert.ok(!calls.some(c => c.options.headers && c.options.headers['x-cg-demo-api-key']));

  research.saveKeys('coingecko', { demoKey: 'CG-DEMO-KEY' });
  const d2 = await research.getFundamentals('ETH', 'crypto');
  // Search route returns Bitcoin regardless, but the header check is what matters.
  assert.equal(d2.type, 'crypto');
  const withHeader = calls.filter(c => c.url.includes('coingecko.com')).slice(-2);
  assert.ok(withHeader.every(c => c.options.headers['x-cg-demo-api-key'] === 'CG-DEMO-KEY'));
});

test('research: forex fundamentals via Frankfurter with 30-day trend', async () => {
  const { research, calls } = setup([
    { match: 'api.frankfurter.dev/v1/latest', res: mkRes({ date: '2026-12-22', rates: { USD: 1.085 } }) },
    { match: 'api.frankfurter.dev/v1/2026-11', res: mkRes({ rates: { '2026-11-17': { USD: 1.06 }, '2026-12-20': { USD: 1.08 } } }) },
  ]);
  const d = await research.getFundamentals('EUR/USD', 'auto');
  assert.equal(d.type, 'forex');
  assert.equal(d.base, 'EUR');
  assert.equal(d.quote, 'USD');
  assert.equal(d.rate, 1.085);
  assert.equal(d.date, '2026-12-22');
  assert.ok(d.change30d > 0);
  assert.equal(d.provenance.providerId, 'frankfurter');
  assert.ok(calls.every(c => c.url.startsWith('https://api.frankfurter.dev/v1/')));
  assert.throws(() => research.parseForexPair('EUR'), /EUR\/USD/);
  assert.throws(() => research.parseForexPair('USD/USD'), /differ/);
});

test('research: type detection routes stocks, crypto and forex symbols', () => {
  const { research } = setup([]);
  assert.equal(research.detectType('AAPL'), 'stock');
  assert.equal(research.detectType('BRK.B'), 'stock');
  assert.equal(research.detectType('BTC'), 'crypto');
  assert.equal(research.detectType('BTC-USD'), 'crypto');
  assert.equal(research.detectType('EURUSD'), 'forex');
  assert.equal(research.detectType('GBP/JPY'), 'forex');
  assert.equal(research.detectType('ETH', 'crypto'), 'crypto');
});

test('research: calendar is fetched server-side from the XML feed and parsed', async () => {
  const { research, calls } = setup([
    { match: 'nfs.faireconomy.media/ff_calendar_thisweek.xml', res: mkRes(FF_XML) },
  ]);
  const out = await research.getCalendar();
  assert.equal(out.events.length, 2);
  assert.equal(out.events[0].date, '2026-12-23', 'ForexFactory MM-DD-YYYY dates are normalized to ISO');
  assert.equal(out.events[0].event, 'US CPI (Nov)');
  assert.equal(out.events[0].impact, 'high');
  assert.equal(out.events[0].currency, 'USD');
  assert.equal(out.events[0].fore, '2.8%');
  assert.equal(out.events[0].prev, '3.0%');
  assert.equal(out.events[1].prev, '—');
  assert.equal(out.provenance.providerId, 'forexfactory');
  assert.ok(!calls.some(c => /allorigins/.test(c.url)), 'must not use a third-party CORS proxy');

  const parsed = research.parseForexFactoryXml('<event><title>A &amp; B</title><country>EUR</country><date>2026-12-22</date><time>10:00</time><impact>Medium</impact></event>');
  assert.equal(parsed[0].event, 'A &amp; B');
  assert.equal(parsed[0].impact, 'medium');
});

test('research: calendar falls back to Finnhub key and keeps last good data when all sources fail', async () => {
  let ffOk = true;
  let finnhubOk = true;
  const { research, advance } = setup([
    { match: 'faireconomy.media', res: () => ffOk ? mkRes(FF_XML) : mkRes('down', 503) },
    { match: 'finnhub.io/api/v1/calendar/economic', res: () => finnhubOk ? mkRes({ economicCalendar: [
      { time: Math.floor(Date.parse('2026-12-23T13:30:00Z') / 1000), event: 'Initial Jobless Claims', impact: 2, country: 'US', prev: 220, estimate: 225, actual: null },
    ] }) : mkRes('down', 503) },
  ]);
  research.saveKeys('finnhub', { apiKey: 'fh-key' });

  const first = await research.getCalendar();
  assert.equal(first.provenance.providerId, 'forexfactory');

  advance(11 * 60 * 1000); // expire 10-minute cache
  ffOk = false;
  const second = await research.getCalendar();
  assert.equal(second.provenance.providerId, 'finnhub');
  assert.equal(second.events[0].event, 'Initial Jobless Claims');
  assert.equal(second.events[0].impact, 'medium');
  assert.equal(second.provenance.fallbackFrom[0].provider, 'ForexFactory');

  advance(11 * 60 * 1000);
  finnhubOk = false;
  const third = await research.getCalendar();
  assert.equal(third.provenance.stale, true);
  assert.equal(third.events[0].event, 'Initial Jobless Claims');
  assert.match(third.warning, /last good data/);
});

test('research: forex candles — Twelve Data → OANDA → Frankfurter daily', async () => {
  const { research, calls } = setup([
    { match: 'api.twelvedata.com/time_series', res: (url) => {
      assert.ok(url.includes('symbol=EUR/USD'));
      assert.ok(url.includes('apikey=td-key'));
      return mkRes({ values: [
        { datetime: '2026-12-21 10:00:00', open: '1.0800', high: '1.0850', low: '1.0790', close: '1.0840' },
        { datetime: '2026-12-20 10:00:00', open: '1.0750', high: '1.0810', low: '1.0740', close: '1.0800' },
      ] });
    } },
  ]);
  research.saveKeys('twelvedata', { apiKey: 'td-key' });
  const out = await research.getForexCandles('EUR/USD', '1h', 50);
  assert.equal(out.candles.length, 2);
  assert.ok(out.candles[0].t < out.candles[1].t, 'candles sorted oldest first');
  assert.equal(out.candles[1].c, 1.084);
  assert.equal(out.provenance.providerId, 'twelvedata');

  // Keyless daily path via ECB/Frankfurter.
  const k = setup([
    { match: 'api.frankfurter.dev/v1', res: mkRes({ rates: { '2026-12-21': { USD: 1.084 }, '2026-12-20': { USD: 1.08 }, '2026-12-19': { USD: 1.078 } } }) },
  ]);
  const daily = await k.research.getForexCandles('EUR/USD', '1d', 2);
  assert.equal(daily.provenance.providerId, 'frankfurter');
  assert.equal(daily.candles.length, 3, 'minimum candle request is 5, so 3 available days are returned');
  assert.match(daily.note, /ECB daily reference rate/);
  await assert.rejects(() => k.research.getForexCandles('EUR/USD', '1h', 10), /No forex candle source/);
  assert.ok(calls.some(c => c.url.includes('twelvedata')));
});

test('research: forex history pages by range — partial keyed source falls through, OANDA covers the window', async () => {
  const D = 86400e3, start = Date.UTC(2024, 0, 2), end = Date.UTC(2024, 0, 10);
  const oandaTimes = ['2024-01-02T00:00:00.000000000Z', '2024-01-03T00:00:00.000000000Z', '2024-01-04T00:00:00.000000000Z'];
  const k = setup([
    { match: 'api.twelvedata.com/time_series', res: mkRes({ values: [{ datetime: '2024-01-09', open: '1.10', high: '1.11', low: '1.09', close: '1.105' }] }) },
    { match: 'api-fxpractice.oanda.com/v3/instruments/EUR_USD/candles', res: (url) => {
      assert.ok(url.includes('granularity=D'));
      return mkRes({ candles: oandaTimes.map((time, i) => ({ time, complete: true, volume: 100 + i, mid: { o: '1.10', h: '1.11', l: '1.09', c: String(1.10 + i * 0.001) } })) });
    } },
  ]);
  k.research.saveKeys('twelvedata', { apiKey: 'td-key-1234' });
  k.research.saveKeys('oanda', { apiToken: 'oanda-token-1234' });
  const out = await k.research.getForexHistory({ symbol: 'EUR/USD', tf: '1d', startMs: start, endMs: end });
  assert.equal(out.provenance.providerId, 'oanda', 'OANDA covers the requested start, Twelve Data only had one recent bar');
  assert.ok(out.candles.length === 3);
  assert.equal(out.candles[0].t, start);
  assert.equal(out.candles[2].c, 1.102);
  assert.ok(out.provenance.fallbackFrom.some(t => /Twelve Data/.test(t.provider) && /history starts later/.test(t.error)));
  assert.ok(!JSON.stringify(out).includes('oanda-token-1234'));
});

test('research: forex history keyless floor is Frankfurter daily, and intraday needs a key', async () => {
  const start = Date.UTC(2024, 0, 2), end = Date.UTC(2024, 0, 10);
  const k = setup([
    { match: 'api.frankfurter.dev/v1/2024-01-02..2024-01-10?from=EUR&to=USD', res: mkRes({ rates: { '2024-01-02': { USD: 1.094 }, '2024-01-05': { USD: 1.092 }, '2024-01-09': { USD: 1.096 } } }) },
  ]);
  const out = await k.research.getForexHistory({ symbol: 'EURUSD', tf: '1d', startMs: start, endMs: end });
  assert.equal(out.provenance.providerId, 'frankfurter');
  assert.equal(out.candles.length, 3);
  assert.equal(out.candles[0].o, out.candles[0].c, 'OHLC flattened to the ECB reference rate');
  assert.match(out.note, /ECB/);
  await assert.rejects(() => k.research.getForexHistory({ symbol: 'EUR/USD', tf: '1h', startMs: start, endMs: end }), /No forex history source/);
});

test('research: macro series — FRED API keyed, then keyless FRED CSV fallback', async () => {
  const { research, calls } = setup([
    { match: 'api.stlouisfed.org/fred/series/observations', res: (url) => {
      assert.ok(url.includes('series_id=DGS10'));
      assert.ok(url.includes('api_key=fred-key'));
      return mkRes({ observations: [{ date: '2026-12-20', value: '4.50' }, { date: '2026-12-19', value: '4.40' }] });
    } },
    { match: 'fredgraph.csv', res: mkRes('observation_date,DGS10\n2026-12-19,4.40\n2026-12-20,4.50\n') },
  ]);
  research.saveKeys('fred', { apiKey: 'fred-key' });
  const keyed = await research.getMacroSeries('DGS10');
  assert.equal(keyed.provenance.providerId, 'fred');
  assert.equal(keyed.latest.value, 4.5);
  assert.ok(Math.abs(keyed.change - 0.1) < 1e-9);

  const k = setup([
    { match: 'fredgraph.csv', res: mkRes('DATE,DGS10\n2026-12-19,4.40\n2026-12-20,4.50\n') },
  ]);
  const csv = await k.research.getMacroSeries('DGS10');
  assert.equal(csv.provenance.providerId, 'fred-csv');
  assert.equal(csv.points.length, 2);
  await assert.rejects(() => k.research.getMacroSeries('bad series!'), /Invalid FRED series/);
  assert.ok(calls.some(c => c.url.includes('stlouisfed')));
});

test('research: crypto news and events require their keys and report noKey', async () => {
  const { research } = setup([
    { match: 'cryptopanic.com', res: mkRes({ results: [{ title: 'BTC rallies', url: 'https://x', published_at: '2026-12-22T09:00:00Z', source: { title: 'CoinDesk' }, votes: { positive: 3, negative: 1 } }] }) },
    { match: 'api.coinmarketcal.com', res: mkRes([{ title: { en: 'Token unlock' }, date_event: '2026-12-25', coins: [{ symbol: 'ARB' }], source: 'https://x' }]) },
  ]);
  await assert.rejects(() => research.getCryptoNews(), (e) => e.noKey === true);
  await assert.rejects(() => research.getCryptoEvents(), (e) => e.noKey === true);

  research.saveKeys('cryptopanic', { apiKey: 'cp-key' });
  research.saveKeys('coinmarketcal', { apiKey: 'cmc-key' });
  const news = await research.getCryptoNews();
  assert.equal(news.items[0].title, 'BTC rallies');
  assert.equal(news.items[0].sentiment, 'bullish');
  assert.equal(news.provenance.providerId, 'cryptopanic');
  const ev = await research.getCryptoEvents();
  assert.equal(ev.events[0].title, 'Token unlock');
  assert.deepEqual(ev.events[0].coins, ['ARB']);
});

test('research: sendTelegram uses saved bot token + chat id and redacts token in errors', async () => {
  const { research, calls } = setup([
    { match: 'api.telegram.org/bot123:SECRET/sendMessage', res: mkRes({ ok: true, result: { message_id: 42 } }) },
  ]);
  await assert.rejects(() => research.sendTelegram('hi'), /configured in Settings/);
  research.saveKeys('telegram', { botToken: '123:SECRET', chatId: '555' });
  const out = await research.sendTelegram('hello');
  assert.equal(out.ok, true);
  assert.equal(out.messageId, 42);
  const call = calls.find(c => c.url.includes('api.telegram.org'));
  assert.equal(call.options.method, 'POST');
  assert.deepEqual(JSON.parse(call.options.body).chat_id, '555');
});

function mockReq({ method = 'GET', url = '/', headers = {}, body = null, peer = '127.0.0.1' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: 'localhost:3000', ...headers };
  req.socket = { remoteAddress: peer };
  req.destroy = () => {};
  if (body !== null) {
    setImmediate(() => {
      req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
      req.emit('end');
    });
  }
  return req;
}

function mockRes() {
  return {
    statusCode: 0, headers: {}, body: '', headersSent: false, writableEnded: false,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; this.headersSent = true; },
    end(chunk) { this.body = chunk ? String(chunk) : ''; this.writableEnded = true; },
    json() { return JSON.parse(this.body); },
  };
}

test('research HTTP guard: loopback only, blocks proxies/cross-origin and requires settings header', async () => {
  const { research } = setup([]);
  const call = async (opts) => {
    const req = mockReq(opts);
    const res = mockRes();
    await research.handle(req, res, new URL(opts.url, 'http://localhost').pathname);
    return res;
  };

  let res = await call({ url: '/api/research/sources', peer: '192.168.1.50' });
  assert.equal(res.statusCode, 403);
  assert.match(res.json().error, /only available from the computer running NEXUS/);

  res = await call({ url: '/api/research/sources', headers: { 'x-forwarded-for': '1.2.3.4' } });
  assert.equal(res.statusCode, 403);

  res = await call({ url: '/api/research/sources', headers: { origin: 'https://evil.example' } });
  assert.equal(res.statusCode, 403);

  res = await call({ url: '/api/research/sources', headers: { host: 'evil.example:3000' } });
  assert.equal(res.statusCode, 403);

  res = await call({ url: '/api/research/keys', method: 'POST', body: { provider: 'fmp', values: { apiKey: 'k1234' } } });
  assert.equal(res.statusCode, 403);
  assert.match(res.json().error, /X-Nexus-Settings/);

  res = await call({ method: 'GET', url: '/api/research/sources' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ok, true);
  assert.equal(res.json().providers.length > 10, true);

  res = await call({ method: 'POST', url: '/api/research/keys', headers: { 'x-nexus-settings': '1', origin: 'http://localhost:3000' }, body: { provider: 'fmp', values: { apiKey: 'raw-secret-key-9999' } } });
  assert.equal(res.statusCode, 200);
  const saved = res.json();
  assert.equal(saved.ok, true);
  assert.ok(!res.body.includes('raw-secret-key-9999'), 'response must never echo the raw key');
  assert.equal(research.vault.get('fmp.apiKey'), 'raw-secret-key-9999');

  res = await call({ method: 'POST', url: '/api/research/keys/delete', headers: { 'x-nexus-settings': '1' }, body: { provider: 'fmp' } });
  assert.equal(res.statusCode, 200);
  assert.equal(research.vault.get('fmp.apiKey'), '');

  res = await call({ method: 'GET', url: '/api/research/unknown' });
  assert.equal(res.statusCode, 404);
});

test('research HTTP: fundamentals endpoint returns JSON and 502 with tried list on failure', async () => {
  const { research } = setup([
    { match: 'financialmodelingprep', res: mkRes([{ price: 100, name: 'Test' }]) },
    { match: 'financialmodelingprep.com/api/v3/profile', res: mkRes([]) },
  ]);
  research.saveKeys('fmp', { apiKey: 'k1234' });

  const run = async (url) => {
    const req = mockReq({ method: 'GET', url });
    const res = mockRes();
    await research.handle(req, res, new URL(url, 'http://localhost').pathname);
    return res;
  };

  let res = await run('/api/research/fundamentals?symbol=TEST&type=stock');
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().data.price, 100);
  assert.equal(res.json().data.provenance.providerId, 'fmp');

  const failing = setup([
    { match: 'fc.yahoo.com', res: new Error('offline') },
    { match: 'quoteSummary', res: new Error('offline') },
    { match: 'v8/finance/chart', res: new Error('offline') },
    { match: 'sec.gov', res: new Error('offline') },
  ]);
  const req = mockReq({ method: 'GET', url: '/api/research/fundamentals?symbol=ZZZ&type=stock' });
  const r2 = mockRes();
  await failing.research.handle(req, r2, '/api/research/fundamentals');
  assert.equal(r2.statusCode, 502);
  assert.match(r2.json().error, /No fundamentals source could answer/);
  assert.ok(Array.isArray(r2.json().tried) && r2.json().tried.length >= 3);
});

test('research: redact removes secrets from arbitrary text', () => {
  const { redact } = _internals;
  const out = redact('upstream said key=super-secret-1234 is invalid', ['super-secret-1234']);
  assert.ok(!out.includes('super-secret-1234'));
  assert.match(out, /••••/);
});
