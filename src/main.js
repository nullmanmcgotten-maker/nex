/**
 * main.js — Bootstrap. No simulation. All browser-side real data.
 */
window.addEventListener('DOMContentLoaded', () => {
  applyTheme(localStorage.getItem('nexus_theme')    || 'default');
  applyDensity(localStorage.getItem('nexus_density') || 'normal');
  checkShareParam();
  initEnvWorkspace();
  initTabs();

  // Render UI with cached/stored data first
  updateAll();
  buildPerfChart();
  buildConverter();
  renderAlerts();
  renderJournal();
  renderScannerAlerts();
  startClock();
  checkPushPermission();
  renderThemePanel();
  renderTelegramPanel();

  // ── ALL REAL DATA — browser fetches directly ────────────────────────────────
  startCryptoWS();       // Binance WS + REST snapshot   (real-time)
  startForexPolling();   // open.er-api.com               (every 60s)
  startStockPolling();   // Yahoo Finance v7               (every 15s)
  startGlobalMarkets();  // Yahoo Finance v7 bulk          (every 90s)
  startHeatmapPolling(); // Binance bulk + Yahoo bulk      (every 30s)
  startPortfolioHistory();
  startTrendingPolling(); // localStorage snapshots       (every 60s)
  fetchAINews();         // rss2json + allorigins          (on demand)
  startMacroNewsPolling(); // severity-scored macro alerts (every 3 min)
  startDataHealthTracking(); // pill + dropdown, no fetches of its own — just observes apiFetch/hlPost
  startPerpAlertPolling(); // re-scores top perps every 5min so 🎯/🔥/⚡ alerts fire even off-tab

  // Expert tools (lazy - render on tab click)

  // Signal scanner on real price history
  setInterval(runSignalScanner, 30000);
  // Redraw charts with fresh history
  setInterval(() => { buildPerfChart(); buildMiniChart(); }, 60000);
  // Screener refresh
  setInterval(renderScreener, 10000);

  // ── BACKGROUND WARM-UP ────────────────────────────────────────────────────
  // Fetch tab data + chart OHLC asynchronously after first paint so switching
  // tabs or opening a chart renders from cache instead of blocking on click.
  setTimeout(() => {
    preloadTabData();
    if (typeof prefetchChartsInBackground === 'function') prefetchChartsInBackground();
  }, 600);

  // ── TAB VISIBILITY RECOVERY ──────────────────────────────────────────────
  // Browsers throttle backgrounded tabs (Chrome clamps setInterval/setTimeout
  // to ~1/min after ~5 min hidden) and can silently drop a long-idle
  // WebSocket without firing onclose promptly — laptop sleep/wake and VPN/
  // network changes are the most common triggers. Left alone, that can look
  // exactly like "the app died, I need to restart something" even though
  // every polling loop above would eventually self-heal on its own; this
  // just makes it immediate instead of waiting on a throttled timer. (The
  // service worker was a second, bigger contributor to that same symptom —
  // see sw.js v3 for why /api/news and /proxy were being served stale
  // forever regardless of what the server was doing; that's fixed now too.)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    ensureCryptoWSConnected(); // forces reconnect immediately if the WS dropped while backgrounded, no-op otherwise
    fetchInitialCryptoPrices();
    fetchLiveForex();
    pollStockPrices();
    updateAll();
  });
});

// ── MARKET ENVIRONMENT (Crypto & Stocks | Forex) ─────────────────────────────
// env.js owns persistence + declarative DOM sync (selects, placeholders, status).
// Here we re-render the views that read environment-filtered positions/watchlist
// and make sure the active tab is still valid after crypto-only tabs disappear.
function ensureActiveTabForEnv() {
  const nav = document.getElementById('mainNav');
  const group = nav?.dataset.activeGroup || 'overview';
  if (typeof window._navShowGroup === 'function') window._navShowGroup(group);
  const active = document.querySelector('.nav-tab.active');
  const activeOk = active && !active.classList.contains('hidden') &&
    (!active.dataset.envOnly || active.dataset.envOnly === getEnv());
  if (activeOk) return;
  const first = document.querySelector(`.nav-tab[data-group="${group}"]:not(.hidden)`)
    || document.querySelector('.nav-tab:not(.hidden)');
  if (first) first.click();
}

function initEnvWorkspace() {
  if (typeof syncEnvDom === 'function') syncEnvDom(getEnv(), { announce: false });
  if (typeof window._syncMacroForEnv === 'function') window._syncMacroForEnv(getEnv());
  onEnvChange(env => {
    // Per-environment portfolio history snapshots keep the performance chart honest
    if (typeof loadPortfolioHistory === 'function') loadPortfolioHistory();
    // 1. Tabs, filters and stale selections left behind by hidden controls
    ensureActiveTabForEnv();
    const activeTag = document.querySelector('.tag-filter-btn.active');
    if (activeTag && activeTag.dataset.envOnly && activeTag.dataset.envOnly !== getEnv()) {
      _activeNewsTag = 'all';
      document.querySelectorAll('.tag-filter-btn').forEach(b => b.classList.toggle('active', b.id === 'nf-all'));
    }
    if (typeof resetPositionFilter === 'function') resetPositionFilter();
    const macroTab = document.querySelector('.macro-news-tab.active');
    if (macroTab && macroTab.dataset.envOnly && macroTab.dataset.envOnly !== getEnv()) {
      const fx = document.querySelector('.macro-news-tab[data-cat="fx"]');
      if (fx) {
        _activeMacroNewsTab = 'fx';
        document.querySelectorAll('.macro-news-tab').forEach(b => b.classList.toggle('active', b === fx));
      }
    }
    // A hidden news/macro feed panel that was mid-fetch is fine — the calls below refetch.
    // 2. Re-render every view whose data/controls depend on the environment
    updateAll();
    if (typeof populateFundSymSelect === 'function') populateFundSymSelect();
    if (typeof onNewsCategoryChange === 'function') onNewsCategoryChange();
    if (typeof renderMacroNewsPanel === 'function') renderMacroNewsPanel();
    if (typeof renderMacroAlertHistory === 'function') renderMacroAlertHistory();
    if (typeof renderGlobalMarkets === 'function') renderGlobalMarkets();
    if (typeof window._syncMacroForEnv === 'function') window._syncMacroForEnv(env);
    if (typeof buildTVChartPicker === 'function') buildTVChartPicker();
    if (typeof runPatternScan === 'function') runPatternScan();
    if (typeof LAB !== 'undefined' && LAB && typeof LAB.onEnvChange === 'function') {
      try { LAB.onEnvChange(env); } catch (e) { console.warn('[env] lab sync failed:', e); }
    }
    const activeTab = document.querySelector('.nav-tab.active')?.dataset.tab;
    if (activeTab === 'expert' && typeof renderExpertTools === 'function') renderExpertTools();
    if (activeTab === 'macro' && typeof renderMacroDashboard === 'function') renderMacroDashboard();
    if (activeTab === 'lab' && typeof labOnShow === 'function') labOnShow();
    if (activeTab === 'tradesignals') { if (typeof window.renderEnginePanel === 'function') window.renderEnginePanel(); if (typeof window.renderPlanPanel === 'function') window.renderPlanPanel(); if (typeof window.renderSessionPanel === 'function') window.renderSessionPanel(); }
    if (TRADING_TABS.has(activeTab)) {
      if (typeof window.refreshTradingHeader === 'function') Promise.resolve(window.refreshTradingHeader()).catch(() => {});
      if (typeof window.renderTradingScreen === 'function') window.renderTradingScreen(activeTab);
    }
    // 3. Kick the live feeds for the newly selected environment
    if (env === 'forex') {
      if (typeof fetchLiveForex === 'function') fetchLiveForex();
    } else {
      if (typeof startCryptoWS === 'function') startCryptoWS();
      if (typeof pollStockPrices === 'function') pollStockPrices();
    }
    if (typeof fetchHeatmapData === 'function') {
      Promise.resolve(fetchHeatmapData()).then(() => {
        if (typeof renderHeatmap === 'function') renderHeatmap();
      }).catch(() => {});
    }
    if (typeof prefetchChartsInBackground === 'function') prefetchChartsInBackground();
    preloadTabData();
  });
}

// Warm tab data in the background, staggered so it never competes with the
// active view's interactive requests. Each warm-up is idempotent/cache-aware;
// env switches start a fresh run and cancel the previous queue.
let _preloadRunSeq = 0;
function _preloadQueue(tasks, run) {
  let i = 0;
  const next = () => {
    if (i >= tasks.length || run !== _preloadRunSeq) return;
    const task = tasks[i++];
    try { const r = task(); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch (e) { console.warn('[preload]', e); }
    setTimeout(next, 110);
  };
  setTimeout(next, 80);
}
function preloadTabData() {
  const run = ++_preloadRunSeq;
  const env = typeof getEnv === 'function' ? getEnv() : (window.NEXUS_ENV || 'crypto');
  const tasks = [
    () => typeof fetchEconomicCalendar === 'function' && fetchEconomicCalendar(),
    () => typeof renderSettingsTab === 'function' && renderSettingsTab(),
    () => typeof labOnShow === 'function' && labOnShow(),
    () => typeof renderMacroDashboard === 'function' && renderMacroDashboard(),
    () => typeof renderMacroNewsPanel === 'function' && renderMacroNewsPanel(),
    () => typeof renderExpertTools === 'function' && renderExpertTools(),
    () => typeof runMonteCarlo === 'function' && runMonteCarlo(),
    () => typeof runPatternScan === 'function' && runPatternScan(),
    () => typeof buildTVChartPicker === 'function' && buildTVChartPicker(),
    () => typeof populateFundSymSelect === 'function' && populateFundSymSelect(),
    () => typeof renderPnlCalendar === 'function' && renderPnlCalendar(),
  ];
  if (env !== 'forex') {
    tasks.push(
      () => typeof fetchTrending === 'function' && fetchTrending(),
      () => typeof loadAllPerps === 'function' && loadAllPerps(),
      () => { if (typeof loadDexScreener === 'function' && !(typeof _dexResults !== 'undefined' && _dexResults.length)) return loadDexScreener(); },
      () => { if (typeof loadTelegramSignals === 'function' && !(typeof _tgSignals !== 'undefined' && _tgSignals.length)) return loadTelegramSignals(); },
      () => typeof renderAlphaFeedsTab === 'function' && renderAlphaFeedsTab(),
      () => { if (typeof renderTradeSignalsTab === 'function') renderTradeSignalsTab(); if (typeof renderTelegramSignalsPanel === 'function') renderTelegramSignalsPanel(); },
      () => { if (typeof updateSignalTrackOutcomes === 'function') updateSignalTrackOutcomes(); if (typeof renderSignalTrackRecord === 'function') renderSignalTrackRecord(); if (typeof renderNewListingsPanel === 'function') renderNewListingsPanel(); },
    );
  }
  _preloadQueue(tasks, run);
}

function initTabs() {
  initTabA11y();
  initRovingKeydown();
  initNavGroups();
  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.envOnly && btn.dataset.envOnly !== getEnv()) return;
      document.querySelectorAll('.nav-tab').forEach(b => {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
        b.tabIndex = -1;
      });
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      btn.tabIndex = 0;
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      const panel = document.getElementById('tab-'+btn.dataset.tab);
      if (panel) panel.classList.add('active');
      // remember the last-opened tab per group, so re-clicking a group
      // restores where the user left off instead of always resetting to its first tab
      if (btn.dataset.group) {
        try { localStorage.setItem('nexus_lastTab_'+btn.dataset.group, btn.dataset.tab); } catch(e) {}
      }
      if (btn.dataset.tab==='calendar')  { fetchEconomicCalendar(); if (typeof window.renderReminderPanel === 'function') window.renderReminderPanel(); }
      if (btn.dataset.tab==='analytics') { renderAnalytics(); renderJournal(); renderScannerAlerts(); renderAdvancedRisk(); renderCorrelationMatrix(); }
      if (btn.dataset.tab==='themes')      renderThemePanel();
      if (btn.dataset.tab==='settings')    renderSettingsTab();
      if (btn.dataset.tab==='trending')    fetchTrending();
      if (btn.dataset.tab==='montecarlo')    runMonteCarlo();
      if (btn.dataset.tab==='expert')      renderExpertTools();
      if (btn.dataset.tab==='tools')       { renderTelegramPanel(); }
      if (btn.dataset.tab==='tvcharts')    buildTVChartPicker();
      if (btn.dataset.tab==='backtest')    {} // ready on click
      if (btn.dataset.tab==='macro')       { renderMacroDashboard(); renderMacroNewsPanel(); renderMacroAlertHistory(); }
      if (btn.dataset.tab==='patterns')    runPatternScan();
      if (btn.dataset.tab==='fundamentals'){ populateFundSymSelect(); }
      if (btn.dataset.tab==='pnlcal')      renderPnlCalendar();
      if (btn.dataset.tab==='heatmap')   { renderHeatmap(); fetchHeatmapData().then(renderHeatmap); }
      if (btn.dataset.tab==='perps' && !window._perpsAll.length) loadAllPerps();
      if (btn.dataset.tab==='perps') renderPerpAlertHistory();
      if (btn.dataset.tab==='perps') { updateSignalTrackOutcomes(); renderSignalTrackRecord(); renderNewListingsPanel(); }
      if (btn.dataset.tab==='dexscreen' && !_dexResults.length) loadDexScreener();
      if (btn.dataset.tab==='tradesignals') { if (typeof window.renderEnginePanel === 'function') window.renderEnginePanel(); if (typeof window.renderPlanPanel === 'function') window.renderPlanPanel(); if (typeof window.renderSessionPanel === 'function') window.renderSessionPanel(); if (typeof window.renderHubPanel === 'function') window.renderHubPanel(); renderTradeSignalsTab(); renderTelegramSignalsPanel(); if (!_tgSignals.length) loadTelegramSignals(); }
      if (btn.dataset.tab==='scanner') { if (typeof window.renderScannerPanel === 'function') window.renderScannerPanel(); if (typeof window.loadHubSignals === 'function') window.loadHubSignals({ initial: true }); }
      if (btn.dataset.tab==='alpha')        renderAlphaFeedsTab();
      if (btn.dataset.tab==='lab' && window.labOnShow) labOnShow();
      if (TRADING_TABS.has(btn.dataset.tab)) {
        if (typeof window.refreshTradingHeader === 'function') Promise.resolve(window.refreshTradingHeader()).catch(() => {});
        if (typeof window.renderTradingScreen === 'function') window.renderTradingScreen(btn.dataset.tab);
      }
    });
  });
  // open the first tab of whichever group is active on load (Portfolio, by default)
  document.querySelector('.nav-tab[data-group="overview"]')?.click();
}

// ── NAV GROUPS — two-tier nav: a small set of category buttons filters which
// tabs are visible in the row below, so 28 tabs don't sit in one endless
// horizontal scroll strip. Purely a display/filter layer — it doesn't touch
// the existing per-tab click handlers or side effects above.
function initNavGroups() {
  const groupBtns = document.querySelectorAll('.nav-group-btn');
  const nav = document.getElementById('mainNav');
  if (!groupBtns.length || !nav) return;

  function showGroup(group, opts) {
    opts = opts || {};
    groupBtns.forEach(b => {
      const on = b.dataset.group === group;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    });
    nav.dataset.activeGroup = group;
    const tabsInGroup = [];
    document.querySelectorAll('.nav-tab').forEach(t => {
      const envOk = !t.dataset.envOnly || t.dataset.envOnly === getEnv();
      const belongs = t.dataset.group === group && envOk;
      t.classList.toggle('hidden', !belongs);
      if (belongs) tabsInGroup.push(t);
    });
    if (opts.openTab) {
      // restore the last tab the user was on within this group, if any and still present
      let restored = null;
      try {
        const lastTab = localStorage.getItem('nexus_lastTab_'+group);
        if (lastTab) restored = tabsInGroup.find(t => t.dataset.tab === lastTab);
      } catch(e) {}
      (restored || tabsInGroup[0])?.click();
    }
  }

  groupBtns.forEach(btn => {
    btn.addEventListener('click', () => showGroup(btn.dataset.group, { openTab: true }));
  });

  // initial state: show the default group's tabs (bootstrap click happens in initTabs)
  showGroup('overview');
  // env switches re-filter the visible tabs through the same closure
  window._navShowGroup = showGroup;
  // restore the Perps sidebar mini-tab (Movers / Alerts / Launches / Track record)
  try {
    const side = localStorage.getItem('nexus_perp_side_tab');
    if (side && typeof setPerpSideTab === 'function') setPerpSideTab(side);
  } catch (e) {}
}

const TRADING_TABS = new Set(['autotrade', 'positions', 'hotcoins', 'marketdata', 'orderflow', 'coin', 'performance', 'health']);

// ── ACCESSIBILITY + LEARNABILITY SYSTEM ─────────────────────────────────────
// Every tab panel gets role=tabpanel + a compact per-tab header explaining what
// the tab is for, how to use it, and what its key terms mean. The header is
// sticky inside the panel and expandable with a real button (aria-expanded).
const TAB_GUIDES = {
  overview: { title: 'Overview', what: 'Your whole portfolio at a glance — total value, allocation, top movers and performance for the active market environment.',
    tips: ['Use the Environment switch in the bar above the tabs to flip the whole app between Crypto & Stocks and Forex. Positions, watchlist, ticker, heatmap, news and tool defaults follow the switch; nothing is deleted.', 'Click a position row (or focus it and press Enter) to open its chart with technical overlays.', 'Hero numbers and allocation update from live feeds; a stale feed is flagged in the topbar Data pill.', 'Use Journal and P&L Calendar for realised trade history.'],
    keys: { 'Environment': 'Crypto & Stocks (crypto + equities) or Forex (FX pairs). Each keeps its own positions, watchlist rows, history and Lab setup.', 'Portfolio value': 'Total marked-to-market value of tracked positions in the active environment.', 'Allocation': 'Share of portfolio value per asset or sleeve.', 'Data pill': 'Health of each data source; click for last update and fallback status.' } },
  analytics: { title: 'Analytics', what: 'Risk and return analytics — drawdown, volatility, correlation and risk panels built from your portfolio history.',
    tips: ['The first load takes a few seconds while price history is collected.', 'The correlation matrix needs at least two symbols with overlapping history.'],
    keys: { 'Drawdown': 'Fall from a previous equity peak, usually shown as a percentage.', 'Correlation': 'How closely two assets move together, from −1 to +1.' } },
  markets: { title: 'Markets', what: 'Live global markets board — indices, commodities, crypto and forex in one table.',
    tips: ['Use the search box to filter by symbol or name.', 'Global markets refresh every 90 seconds from Yahoo Finance.'],
    keys: { 'VIX': 'Volatility index — the equity market’s fear gauge.' } },
  heatmap: { title: 'Heatmap', what: 'Sector and market heatmap coloured by percentage change for the active environment.',
    tips: ['Forex workspace shows the FX major-pairs board; Crypto & Stocks shows equities and crypto sectors.', 'Hover or focus a tile for its price and change; click to chart.', 'Data refreshes every 30 seconds.'],
    keys: { '% change': 'Move versus the previous close.' } },
  screener: { title: 'Screener', what: 'Live momentum screener ranking the active environment’s positions and watchlist by signal strength.',
    tips: ['Rows refresh every 10 seconds; click a row or press Enter to open its chart.', 'In Forex workspace the list is FX pairs only; switch environment to screen stocks/crypto.', 'Score combines trend, momentum and volume factors.'],
    keys: { 'Score': 'Composite momentum score — higher means stronger momentum.' } },
  charts: { title: 'Charts', what: 'Primary charting workspace for one asset with candlesticks, overlays and indicators.',
    tips: ['Pick a symbol and timeframe in the toolbar.', 'Toggle indicators from the toolbar — levels are drawn on the price canvas.'],
    keys: { 'OHLC': 'Open, high, low and close of a candle.', 'RSI': 'Relative strength index; 70+ overbought, 30- oversold.' } },
  scanner: { title: 'Signal scanner', what: 'Scans tracked markets for breakouts, RSI extremes and momentum shifts.',
    tips: ['Runs automatically every 30 seconds.', 'Alerts can also be pushed to Telegram from Tools.'],
    keys: { 'Signal': 'A detected pattern or threshold breach — not an order.' } },
  orderbook: { title: 'Order book', what: 'Live Binance order book for the chosen symbol — top bid and ask levels.',
    tips: ['Select a symbol and press Connect to start the WebSocket stream.', 'Depth updates roughly every 100 ms.'],
    keys: { 'Bid': 'Highest price a buyer is currently offering.', 'Ask': 'Lowest price a seller is currently asking.', 'Spread': 'Ask minus bid.' } },
  perps: { title: 'Perpetual futures', what: 'Compare perpetual futures across CEX (Binance) and DEX (Hyperliquid) — price, funding, volume, RSI and composite signals in one screen. Available in the Crypto & Stocks environment.',
    tips: ['Switch Environment to Crypto & Stocks to use Perps — it is hidden in Forex workspace.', 'Press Load All Perps once, then filter/sort/search in the toolbar; the table fills the screen and scrolls on its own.', 'Click a row (or focus it and press Enter) to open its chart; press the pin button to always scan a symbol.', 'Sidebar mini-tabs hold Movers, Alerts, New Launches and Signal Track Record. Thresholds live behind the ⚙ Thresholds button and apply to the next scan.', 'RSI compares 1h and 4h momentum; 🎯 marks price near a volume POC or S/R level; a signal is a hint to investigate, not an order.'],
    keys: { 'Funding': 'Periodic payment between longs and shorts; positive means longs pay.', 'RSI 1h/4h': 'Relative strength index on 1-hour and 4-hour candles.', 'Confluence 🎯': 'Price sits within the proximity threshold of a volume POC or support/resistance level.', 'Composite': 'Score voting across RSI, funding, trend, S/R and volatility factors.', 'Extreme funding 🔥': '|Funding| at or above the threshold — a crowded, mean-reversion-prone trade.', 'Track record': 'Forward-tested win rate of live 🎯 signals at 1h, 4h and 24h — small samples are noisy.' } },
  dexscreen: { title: 'DEX Screener', what: 'On-chain DEX pairs with liquidity, volume and price change.',
    tips: ['Search a token or load the default watchlist.', 'On-chain metrics are best-effort and can lag; treat them as indicative.'],
    keys: { 'Liquidity': 'Total value pooled in the pair’s DEX liquidity pool.' } },
  cockpit: { title: 'Trade cockpit', what: 'Plan a trade — entry, stop, target and position size — before you act.',
    tips: ['Enter symbol, entry and risk first; position size is derived from stop distance and account risk.', 'Nothing is ordered from here — it is a plan-and-journal workspace.'],
    keys: { 'Position size': 'Quantity such that hitting the stop loses the chosen percentage of capital.', 'R': 'Reward-to-risk ratio (target distance ÷ stop distance).' } },
  tradesignals: { title: 'Trade signals', what: 'Filtered strong composite signals from Perps, plus extreme funding, arbitrage spreads and new launches.',
    tips: ['Only signals clearing the strong bar (score ≥ 0.5 and 3+ agreeing factors) appear here.', 'Click a card to open the chart; read the factor list before acting.'],
    keys: { 'Composite bias': 'Sum of independent factor votes; strong needs a high score and several agreeing factors.' } },
  alpha: { title: 'Alpha feeds', what: 'Curated crypto and stock idea feeds collected in one place.',
    tips: ['Cards open the original source in a new tab.', 'Freshness is shown per source.'],
    keys: {} },
  news: { title: 'News', what: 'News and research across 7 categories and ~50 RSS feeds with keyword, tag and per-feed controls.',
    tips: ['The category list adapts to the Environment: Forex defaults to Forex + macro/central-bank categories; Crypto & Stocks adds Crypto and Stocks.', 'Refresh forces a fresh fetch; if sources fail, cached articles are shown with a stale warning.', 'Tags are auto-extracted symbols, FX pairs and macro themes.'],
    keys: { 'Stale': 'Showing last cached articles because live sources failed.', 'Partner tag': 'Symbol or currency pair extracted from the headline.' } },
  watchlist: { title: 'Watchlist', what: 'Your personal watchlist with live prices and quick add/remove.',
    tips: ['Use + Add to add a symbol of any supported type.', 'Prices come from the same live feeds as Overview.'],
    keys: {} },
  journal: { title: 'Journal', what: 'Trade journal — every logged trade with P&L, notes and status.',
    tips: ['Log a trade manually from the toolbar.', 'Closed trades feed the P&L Calendar and analytics.'],
    keys: { 'R': 'Realised profit or loss on the trade.' } },
  calendar: { title: 'Economic calendar', what: 'Upcoming economic releases with impact, actual versus forecast values.',
    tips: ['High-impact events are highlighted first.', 'If every provider fails, a static checklist is shown as a last resort and labelled as such.'],
    keys: { 'Impact': 'How much an event has historically moved markets.', 'Actual': 'Released value; a dot means not published yet.' } },
  tools: { title: 'Tools', what: 'Utility hub — Telegram bot alerts, signal push and helper tools.',
    tips: ['Telegram credentials are stored server-side in the vault, not in browser storage.', 'All fields are optional; test the bot before enabling alerts.'],
    keys: { 'Bot token': 'Token from @BotFather; stored only in the local server vault (data/secrets.json, mode 0600).' } },
  themes: { title: 'Themes', what: 'Appearance — colour theme, density and display preferences.',
    tips: ['Changes apply instantly and persist in localStorage.', 'Density compacts tables and spacing.'],
    keys: {} },
  expert: { title: 'Expert tools', what: 'Advanced technical studies and diagnostics beyond the core indicators.',
    tips: ['Panels render lazily when this tab opens.', 'Outputs are analytical, not trade instructions.'],
    keys: { 'Wyckoff': 'Effort-versus-result reading of accumulation and distribution phases.' } },
  tvcharts: { title: 'TradingView charts', what: 'Full TradingView chart embeds for a chosen symbol and interval.',
    tips: ['Pick a symbol and interval in the toolbar.', 'The embed needs internet access to TradingView.'],
    keys: {} },
  lab: { title: 'Strategy Lab', what: 'Download Binance / Bybit / Hyperliquid / forex candles, build or upload strategies, backtest, sweep and paper-trade them locally.',
    tips: ['Work left to right: ① Data → ② Strategies → ③ Test setup → ④ Results → ⑤ Sweeps → ⑥ Paper & Live.', 'Binance downloads store taker-buy flow so strategies can use delta, cvd, absorption, rvol, volume profile and anchored VWAP. Older Binance datasets show “no flow” — press Backfill taker-buy flow in Data.', 'Forex volume is only a tick-count proxy; other exchanges publish no taker-buy flow, so delta/CVD are NaN there.', 'Python is only needed for .py strategy files — visual strategies and all data tools work without it.'],
    keys: { 'Flow sidecar': 'Small .flow.bin next to each Binance dataset holding taker-buy base/quote and quote volume.', 'Delta': 'Buy-aggressor volume minus sell-aggressor volume for one bar.', 'CVD': 'Running sum of delta.', 'RVOL': 'Volume relative to the average at the same time of day.', 'POC': 'Price with the highest traded volume in the lookback window.', 'Anchored VWAP': 'Volume-weighted average price reset at each high-volume spike.' } },
  backtest: { title: 'Backtester', what: 'Backtest portfolio strategies with costs, slippage and a trade-by-trade breakdown.',
    tips: ['Choose the period and run; review equity curve, trades and drawdown.', 'Use Strategy Lab for deep candle-level tests with execution rules.'],
    keys: { 'Slippage': 'Assumed adverse fill difference applied to each trade.' } },
  macro: { title: 'Macro', what: 'Macro dashboard — yield curve, macro news severity and regime alerts.',
    tips: ['The yield curve reads FRED (keyed API, keyless CSV fallback) and falls back to Yahoo if both fail.', 'Provenance tags show which source served each figure; stale values are flagged.'],
    keys: { 'Yield curve': 'Government bond yields across maturities; inversion (short > long) has historically preceded recessions.', '10y–2y': 'Spread between 10-year and 2-year Treasury yields.' } },
  patterns: { title: 'Pattern scanner', what: 'Classic chart and candlestick patterns detected across tracked symbols.',
    tips: ['Patterns need enough price history to form.', 'Click a detected pattern to inspect it on the chart.'],
    keys: { 'Head & shoulders': 'Reversal pattern with a central peak flanked by two lower peaks.' } },
  advancedta: { title: 'Advanced TA', what: 'Advanced technical analysis — order flow, Ichimoku, harmonics, Wyckoff and market structure studies.',
    tips: ['Choose a symbol and study in the toolbar.', 'Live order flow uses aggregated trades and needs a WebSocket connection.'],
    keys: { 'CVD': 'Cumulative volume delta.', 'Absorption': 'High volume with little price movement — one side is absorbing the other.' } },
  fundamentals: { title: 'Fundamentals', what: 'Company fundamentals — income statement, balance sheet, cash flow and valuation ratios.',
    tips: ['Search or use the quick picks to load a company.', 'Statements are normalised across US-GAAP and IFRS filers; missing fields show —.', 'Figures are reported, not estimates — check the filing date under each statement.'],
    keys: { 'P/E': 'Price divided by trailing earnings per share.', 'Free cash flow': 'Operating cash flow minus capital expenditure.' } },
  pnlcal: { title: 'P&L Calendar', what: 'Realised profit and loss by day, built from journal and trade history.',
    tips: ['Green days are net positive, red days net negative.', 'Close trades or log them manually to populate the calendar.'],
    keys: { 'Daily P&L': 'Sum of realised profit or loss of trades closed that day.' } },
  montecarlo: { title: 'Monte Carlo', what: 'Resamples recent returns to project a range of possible equity paths.',
    tips: ['Set the horizon and trial count, then run.', 'Projections are probabilistic, not forecasts.'],
    keys: { 'Percentile band': 'Range containing the middle share of simulated paths.' } },
  trending: { title: 'Trending', what: 'Assets gaining attention across crypto and markets, ranked by momentum and search interest.',
    tips: ['Snapshots build up locally over time.', 'Click a row to open its chart.'],
    keys: {} },
  autotrade: { title: 'Auto Trade', what: 'Automated signal-to-order pipeline — global and per-source auto levels, filters, risk limits, the decision funnel and the recent decision log.',
    tips: ['The header strip above every screen shows venue mode, engine online/halted, effective auto level, equity and the kill switch.', 'Effective level is the lower of the Node setting and the engine per-source mode: off/paper never send, approve waits for cards/owner approval, auto_small/auto send only when the engine source mode also permits it.', 'Use per-source overrides to keep a noisy source off or paper while another runs; select “inherit” to remove an override.', 'Decision funnel counts every stage from received to protected; use the stage filter to isolate rejections.'],
    keys: { 'Effective level': 'Lower of the Node auto level and the Rust engine mode for that source.', 'Paper': 'Simulated/recorded only — no exchange order.', 'Approve': 'Signal parks awaiting an owner/card approval before sending.', 'Auto_small': 'Sends automatically with reduced position caps.', 'Funnel': 'Counts of signals at each pipeline stage and rejection code.' } },
  positions: { title: 'Positions', what: 'Open engine positions, awaiting-approval tickets, recent fills/fees/funding and the trade ledger, with manual close, stop-move, approve, kill/close-all and resume controls.',
    tips: ['Close 25%/50%/100% sends a reduce-only partial or full close to the engine.', 'Move stop only moves protection toward profit; the engine rejects a stop that widens risk.', 'Kill cancels working orders, closes positions and halts new entries; Resume clears the halt only when no positions remain.', 'All actions are loopback-only and require the server running on this machine.'],
    keys: { 'Stop': 'Protective stop price stored on the trade.', 'Reduce-only': 'An exit order that can shrink a position but never flip it.', 'Funding': 'Periodic perp payment recorded from income events.', 'Kill switch': 'Halt flag that blocks all new entries until the owner resumes.' } },
  hotcoins: { title: 'Hot Coins', what: 'Coins ranked by a 1h hype score built from volume, price move, open interest, trade count and taker imbalance.',
    tips: ['Overheated coins are excluded from automatic execution.', 'Click a symbol to open its Coin detail page.', 'Scores refresh from the server cache; snapshots persist locally for forward-return tracking.'],
    keys: { 'Hype score': 'Composite of unusual activity factors, higher means more unusual.', 'Buy % / Sell %': 'Aggressive (taker) buy and sell share.', 'Trending': 'Whether the coin appears in the trending snapshot.' } },
  marketdata: { title: 'Market Data', what: 'Local collected 5-minute metrics and candles for a symbol, plus a price chart and the collector/store health summary.',
    tips: ['Enter a symbol such as BTCUSDT and pick a timeframe, then Load.', 'Candles fall back to live Binance klines when the local store has no bars yet.', 'Buy % is taker-buy quote volume divided by total quote volume.'],
    keys: { 'Quote volume': 'USDT notional traded in the candle.', 'Delta': 'Aggressive buys minus aggressive sells.', 'Collector': 'Background poller that stores metrics/candles locally.' } },
  orderflow: { title: 'Order Flow', what: 'Buy/sell pressure by timeframe, CVD series, order-book imbalance and recent aggregate trades for a symbol.',
    tips: ['Use the symbol box to switch markets.', 'Buy/Sell % comes from taker volume in klines; book imbalance uses depth within ±0.5% and ±1% of mid.', 'CVD is the running sum of taker delta.'],
    keys: { 'CVD': 'Cumulative volume delta — running sum of buy minus sell aggressive volume.', 'Imbalance': 'Bid versus ask depth share near mid.', 'Aggregate trades': 'Recent public trades with aggressor side.' } },
  coin: { title: 'Coin', what: 'Single-coin detail — ticker, flow snapshot, latest metrics, hype history with forward returns and recent candles.',
    tips: ['Search any Binance USDT perpetual symbol.', 'Hype history includes 15m/1h/4h/24h forward returns recorded by the maintenance job.', 'Buttons jump to Order Flow or Market Data for the same symbol.'],
    keys: { 'Forward return': 'Percentage price change measured after a hype snapshot.', 'Buy %': 'Taker-buy share for the latest bar.', 'Hype state': 'Classification of the latest hype score.' } },
  performance: { title: 'Performance', what: 'Closed-trade reports from the engine ledger and fills: net PnL after fees and funding, grouped by source, coin, exit type and hour.',
    tips: ['Net = realised PnL − fees + funding; shadow/paper rows are excluded.', 'Exit type is derived from the engine close reason and TP/trail state.', 'Data comes from engine /status trades and recent fills.'],
    keys: { 'Net PnL': 'Realised PnL minus fees plus funding.', 'Profit factor': 'Gross winning net divided by gross losing net.', 'R': 'Net PnL divided by initial stop risk.' } },
  health: { title: 'Health', what: 'System health — engine status, market store and collector counts, decision-log size and connection requirements.',
    tips: ['Start the Rust engine and Node server from the repo root so data/secrets.json and data/engine/* align.', 'The engine is the only process that sends exchange orders; secrets never reach the browser.'],
    keys: { 'Halted': 'Engine has tripped the kill switch or daily-loss guard.', 'Collector blocked': 'Rate limiter is backing off after an exchange error.' } },
  settings: { title: 'Settings & API keys', what: 'API keys and provider health. Keys live only on the server (data/secrets.json, mode 0600) or environment variables — never in the browser.',
    tips: ['Add each provider’s key with its own field and Save, then press Test key or Test all.', 'Usage meters show per-minute and per-day budget use; your clicks get priority over background refreshes.', 'Keys are never stored in browser storage, exported, or returned raw — only masked hints and configured flags come back.', 'A keyless floor (L0) works with zero keys: missing keys only hide the features that depend on them.'],
    keys: { 'Vault': 'Server-side key store, reachable only from this computer with matching Host and Origin.', 'Keyless floor (L0)': 'Everything that can work without keys does; missing keys only hide dependent features.', 'Governor': 'Budget manager that limits background refreshes and prioritises interactive clicks.' } },
};

function initTabA11y() {
  const nav = document.getElementById('mainNav'), groups = document.getElementById('navGroups');
  if (nav) { nav.setAttribute('role', 'tablist'); nav.setAttribute('aria-label', 'Tabs in the selected group'); }
  if (groups) {
    groups.setAttribute('role', 'tablist'); groups.setAttribute('aria-label', 'Tab groups');
    groups.querySelectorAll('.nav-group-btn').forEach(b => { b.setAttribute('role', 'tab'); b.setAttribute('aria-controls', 'mainNav'); });
  }
  document.querySelectorAll('.nav-tab').forEach(btn => {
    const tab = btn.dataset.tab; if (!tab) return;
    btn.id = 'nav-tab-' + tab;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-controls', 'tab-' + tab);
    btn.setAttribute('aria-selected', btn.classList.contains('active') ? 'true' : 'false');
    btn.tabIndex = btn.classList.contains('active') ? 0 : -1;
  });
  document.querySelectorAll('.tab-panel').forEach(p => {
    const tab = (p.id || '').replace(/^tab-/, '');
    p.setAttribute('role', 'tabpanel');
    if (document.getElementById('nav-tab-' + tab)) p.setAttribute('aria-labelledby', 'nav-tab-' + tab);
    if (!p.hasAttribute('tabindex')) p.tabIndex = 0;
    injectTabGuide(p, tab);
  });
}

function injectTabGuide(panel, tab) {
  const g = TAB_GUIDES[tab];
  if (!g || panel.querySelector(':scope > .tab-guide')) return;
  const wrap = document.createElement('div');
  wrap.className = 'tab-guide'; wrap.dataset.guideTab = tab;
  const tips = g.tips || [], keys = g.keys || {};
  const hasMore = tips.length || Object.keys(keys).length;
  wrap.innerHTML = `<div class="tab-guide-bar"><h2 class="tab-guide-title">${esc(g.title)}</h2><p class="tab-guide-what">${esc(g.what)}</p>` +
    (hasMore ? `<button type="button" class="tab-guide-btn" aria-expanded="false" aria-controls="tabGuide-${esc(tab)}">How to use ▾</button>` : '') + `</div>` +
    (hasMore ? `<div class="tab-guide-more" id="tabGuide-${esc(tab)}" hidden>` +
      (tips.length ? `<div><h4>How to use</h4><ul>${tips.map(t => `<li>${esc(t)}</li>`).join('')}</ul></div>` : '') +
      (Object.keys(keys).length ? `<div><h4>Key terms</h4><dl class="tab-guide-glossary">${Object.entries(keys).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></div>` : '') + `</div>` : '');
  panel.insertBefore(wrap, panel.firstChild);
  const btn = wrap.querySelector('.tab-guide-btn'), more = wrap.querySelector('.tab-guide-more');
  if (btn && more) btn.addEventListener('click', () => {
    const open = more.hidden;
    more.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.textContent = open ? 'Hide help ▴' : 'How to use ▾';
  });
}

function initRovingKeydown() {
  document.addEventListener('keydown', ev => {
    const t = ev.target;
    if (t && t.matches && t.matches('[role="tab"]')) {
      const list = t.closest('[role="tablist"]'); if (!list) return;
      const tabs = [...list.querySelectorAll('[role="tab"]')].filter(x => !x.classList.contains('hidden') && !x.disabled && x.offsetParent !== null);
      const i = tabs.indexOf(t);
      if (i >= 0 && ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(ev.key)) {
        ev.preventDefault();
        let j = i;
        if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') j = (i + 1) % tabs.length;
        else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') j = (i - 1 + tabs.length) % tabs.length;
        else if (ev.key === 'Home') j = 0;
        else if (ev.key === 'End') j = tabs.length - 1;
        tabs[j].focus(); tabs[j].click();
      }
    }
    if (ev.key === 'Escape') {
      document.querySelectorAll('.tab-guide-more:not([hidden])').forEach(m => {
        m.hidden = true;
        const b = m.parentElement.querySelector('.tab-guide-btn');
        if (b) { b.setAttribute('aria-expanded', 'false'); b.textContent = 'How to use ▾'; }
      });
      const th = document.getElementById('perpThresholds'); if (th && th.open) th.open = false;
    }
  });
  // Clicking outside closes the Perps thresholds popover.
  document.addEventListener('click', ev => {
    const th = document.getElementById('perpThresholds');
    if (th && th.open && !th.contains(ev.target)) th.open = false;
  });
}

// ── NEWS TAG FILTER ───────────────────────────────────────────────────────────
let _activeNewsTag = 'all';
function setNewsTag(tag, btn) {
  _activeNewsTag = tag;
  document.querySelectorAll('.tag-filter-btn').forEach(b => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  applyNewsFilter();
}

// Patch applyNewsFilter to also filter by tag (news.js uses _activeNewsTag)
const _origApplyFilter = applyNewsFilter;
function applyNewsFilter() {
  const q     = (document.getElementById('newsSearch')?.value||'').toLowerCase().trim();
  const tag   = _activeNewsTag || 'all';
  let   items = window._allNewsItems || [];
  if (q)          items = items.filter(i => i.title.toLowerCase().includes(q) || (i.source||'').toLowerCase().includes(q) || (i.symbols||[]).some(s => s.toLowerCase().includes(q)));
  if (tag!=='all') items = items.filter(i => i.tag === tag);
  const cnt = document.getElementById('newsCount');
  if (cnt) cnt.textContent = items.length + ' articles';
  renderNews(items.slice(0,12));
}

function populateFundSymSelect() {
  const el = document.getElementById('fundSymSelect');
  if (!el) return;
  const env = typeof getEnv === 'function' ? getEnv() : 'crypto';
  const held = positions.map(p=>p.sym);
  const watched = watchlist.map(w=>w.sym);
  const defaults = env === 'forex'
    ? ['EUR/USD','GBP/USD','USD/JPY','AUD/USD','USD/CAD','USD/CHF','NZD/USD','EUR/GBP','EUR/JPY','GBP/JPY']
    : ['AAPL','MSFT','NVDA','AMZN','TSLA','BTC','ETH','SOL','XRP','BNB'];
  const all = [...new Set([...held,...watched,...defaults])];
  const cur = el.value;
  el.innerHTML = '<option value="">Quick pick…</option>' + all.map(s=>`<option value="${esc(s)}">${esc(s)}</option>`).join('');
  if (cur && all.includes(cur)) el.value = cur;
}
