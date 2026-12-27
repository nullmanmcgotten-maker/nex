# Signal engine — setup

This app now includes an in-process Telegram signal engine (previously a
separate Go service, `signalbot`). One process, one `npm start`.

## What it does

Watches Telegram channels you choose, extracts complete trade setups
(coin, entry, take-profit, stop-loss) from the noise, scores how complete
each one is, and — only for setups that clear your confidence threshold —
saves them and optionally pushes a Bot API alert to your own chat. The
dashboard's Trade Signals tab shows them alongside a cross-check against
Nexus's own RSI/MACD/BB/EMA reading for the same asset.

**What it is not:** a signal quality filter. Completeness (does the
message have an entry/TP/SL) is not the same as the channel being good at
calling trades. Nothing here is financial advice, and no combination of
parsing and technical-indicator agreement removes market risk.

## Setup

1. `npm install`
2. Get `api_id` / `api_hash` from <https://my.telegram.org> (this is your
   personal Telegram account's API credentials — the engine logs in as
   you, the same way the Telegram Desktop app would, so it can read
   channels you follow).
3. Get a bot token from [@BotFather](https://t.me/BotFather) and your
   numeric chat ID from [@userinfobot](https://t.me/userinfobot) — this is
   only for push alerts; you can skip this and just view signals in the
   dashboard.
4. `cp config.example.json config.json`, fill in the values above, set
   `channels` to the usernames you want watched, and set
   `signalEngine.enabled: true`.
5. `npm start`. First run prompts for your phone number, login code, and
   2FA password (if set) right in the terminal — after that a session file
   is written and you won't be prompted again.

If you skip steps 2–4 entirely (no `config.json`, or
`signalEngine.enabled: false`), the rest of the dashboard works exactly as
before — portfolio tracking, charts, backtester, etc. are unaffected.

## Nexus's own TA as a signal source (`taSource`)

By default the only thing that generates a signal is a Telegram channel
message. `signalEngine.taSource` makes Nexus's own indicators.js bias (the
same "Bias: BULLISH/BEARISH" line you'd otherwise only see on a chart)
generate a proposal the same way — saved as `pending`, pushed to your
Telegram as an Approve/Reject prompt, and on approval, picked up by
`bridge.py` and risk-gated by TonyBot exactly like a parsed Telegram call.

This does **not** require `telegram.apiId`/`apiHash` (no MTProto login, no
channel watching) — it only needs `notification.botToken`/`chatId` (a
regular Bot API bot) so it has somewhere to send the Approve/Reject prompt.
You can run `taSource` with `channels: []` and no Telegram account login at
all if you don't want channel parsing, just Nexus's own signals.

```json
"signalEngine": {
  "enabled": true,
  "taSource": {
    "enabled": true,
    "symbols": ["SOL", "ETH", "BTC"],
    "timeframe": "1h",
    "minNetConfluence": 3,
    "minAdx": 20,
    "maxLeverage": 10,
    "cooldownMs": 2700000,
    "streakThreshold": 3
  }
}
```

- `symbols` — bare tickers to scan (fetched as `<SYMBOL>USDT` perps from
  Binance's public futures API, no key needed).
- `minNetConfluence` — how many more bullish than bearish indicator reads
  are needed before a proposal fires (out of ~10 indicators in
  `indicators.js`). Higher = fewer, higher-conviction proposals.
- `minAdx` — skips proposing a directional trade when ADX shows the trend
  is too weak to trust (chop).
- `cooldownMs` — minimum time between two proposals on the *same* coin,
  regardless of outcome. This exists specifically to stop rapid re-entry
  into the same symbol within minutes of the last attempt.
- `streakThreshold` / `streakLookbackMs` / `streakCooldownMs` — if a coin
  racks up this many rejected/failed signals in a row within the lookback
  window, it's paused for `streakCooldownMs`. This is a blunt instrument on
  purpose: it doesn't know *why* a symbol keeps losing, it just stops
  proposing more of the same until you've had a cooldown period.
- `maxLeverage` / `suggestLeverage` — the leverage the proposal itself
  suggests. This is advisory only; TonyBot's own risk engine (`.env`'s
  `MAX_LEVERAGE`) is the actual enforcement point and can reject a trade
  regardless of what a signal suggested.

None of this is a prediction of future performance — see
`signalConfluence.js`'s header comment: agreement across indicators is
corroborating evidence, not confirmation.

## Architecture

```
Telegram (MTProto, via teleproto)
      │
      ▼
src/signalEngine/ingest.js     watches configured channels, hands off
                                 raw messages
      │  {channelId, channelName, messageId, text, postedAt}
      ▼
src/signalEngine/pipeline.js   dedup check → parse → notify → persist
      │                                │
      │                                ▼
      │                        src/signalEngine/parser.js
      │                        normalize → hard exclude filters → field
      │                        extraction → confidence score + breakdown
      │
      ├──────────────► src/signalEngine/store.js     (SQLite via node:sqlite)
      └──────────────► src/signalEngine/notifier.js  (Bot API, retry, MarkdownV2)

server.js  exposes GET /api/signals and /api/signals/health
      │
      ▼
src/telegramSignals.js (front-end)  renders signals + confidence breakdown
      │
      ▼
src/signalConfluence.js (front-end)  cross-checks direction against
                                       Nexus's own TA (indicators.js) using
                                       live Binance candles
```

Every layer under `src/signalEngine/` is plain, dependency-free JS you can
unit test with fake inputs — see `src/signalEngine/*.test.js`. The only
external dependency in the whole engine is `teleproto` (the Telegram
client), used solely by `ingest.js`.

## Tuning false positives / false negatives

Edit `config.json`:
- `filters.excludePatterns` — regexes that hard-reject a message regardless
  of what numbers it contains (promo posts, "target hit" celebrations,
  chit-chat). Add a pattern here if a channel's noise keeps getting
  through.
- `filters.minConfidence` (0–1) — raise it if incomplete setups are
  slipping through as signals; lower it if real setups with unusual
  formatting are getting dropped. See `src/signalEngine/classify.js` for
  what each field is worth.

## Running the tests

```
npm test
```

Covers the parser (ported from the original Go test suite, plus new cases
that caught two real bugs during the port — see git history / code
comments in `extract.js`), config validation, and an end-to-end pipeline
test using a real in-memory-adjacent SQLite file (no live Telegram
connection required).

## What isn't verified here

This was built and tested in a sandbox with no network path to Telegram's
MTProto servers or the Bot API. Everything in `src/signalEngine/` that
doesn't touch the network has a passing test. `ingest.js` (the actual
Telegram connection) and `notifier.js`'s live HTTP calls have not been
exercised against real Telegram infrastructure — run `npm start` with a
real `config.json` and watch the console on first launch before trusting
this unattended.

---

# Data sources & API keys (Settings tab)

NEXUS works with **zero keys** (the keyless floor, L0). Missing keys only
hide or degrade the feature that depends on them — every provider card in
**Settings → API keys** shows what it unlocks, its free-tier terms, a signup
link, a usage meter, and a **Test key** button. **Test all sources** probes
every provider in parallel (configured + keyless) and reports which answered.

## How keys are stored

- Keys are saved **server-side only**, in `data/secrets.json` with file mode
  `0600` (owner read/write). Use `NEXUS_SECRETS_FILE` to put the vault
  somewhere else. Writes are atomic.
- Environment variables override the file, so you can keep keys out of the
  vault entirely:
  `FMP_API_KEY`, `FINNHUB_API_KEY`, `ALPHAVANTAGE_API_KEY`,
  `TWELVEDATA_API_KEY`, `OANDA_API_TOKEN`, `FRED_API_KEY`,
  `COINGECKO_DEMO_API_KEY`, `COINMARKETCAL_API_KEY`, `CRYPTOPANIC_API_KEY`,
  `ALPACA_KEY_ID`, `ALPACA_SECRET_KEY`, `ETHERSCAN_API_KEY`,
  `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_BOT_TOKEN`,
  `TELEGRAM_CHAT_ID`.
- The browser never receives a raw key — only masked hints such as `••••1234`.
  Keys are never written to `localStorage`, never included in exports/zips,
  and are redacted from error messages.
- `data/secrets.json` is not served by the web server (requests for `/data/...`
  and `/config.json` return 404). **`/api/research/*` and `/api/lab/*` only
  accept loopback connections** — open NEXUS at `http://localhost:3000` on the
  same computer. Requests arriving through a
  proxy/forwarding header or with a non-local `Host`/`Origin` are rejected,
  and every state-changing call needs the `X-Nexus-Settings: 1` (or
  `X-Nexus-Lab: 1`) header.
- Telegram credentials entered in Tools → Telegram are also saved to the
  vault (the old `nexus_tg` localStorage entry is removed on load).

## Recommended starting keys

Nothing below is required. In rough order of usefulness:

| Provider | Env var | Free tier (check current terms) | Unlocks |
|---|---|---|---|
| **Twelve Data** | `TWELVEDATA_API_KEY` | 8 calls/min, 800/day, non-commercial | Forex candles (charts + Strategy Lab intraday) |
| **OANDA Practice** | `OANDA_API_TOKEN` | Free practice account | Deep forex history (5s–monthly, back to ~2005) for Lab backtests; demo orders later. Set `OANDA_ENV=live` only for a live account |
| **FRED** | `FRED_API_KEY` | Free | Macro series (yields, spreads, USD index) via the official API; keyless CSV fallback works without it |
| **FMP** | `FMP_API_KEY` | Free personal tier | Stock fundamentals (P/E, market cap, target) |
| **Finnhub** | `FINNHUB_API_KEY` | ~60 calls/min, personal use | Stock quote/fallback fundamentals, calendar backup |
| **CoinGecko Demo** | `COINGECKO_DEMO_API_KEY` | Free demo key | Higher, steadier crypto fundamentals limits (keyless also works) |
| **Telegram** | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` (plus `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` for the signal engine) | Free | Test alerts from the Settings/Tools panels and the signal engine |

## Keyless sources (always on)

- **Yahoo Finance** (server-side session with cookie + crumb) — stock quotes/fundamentals fallback
- **SEC EDGAR** — US stock fundamentals from XBRL company facts
- **Frankfurter / ECB** — daily forex reference rates and the forex fundamentals card
- **FRED CSV** — macro series without a key
- **ForexFactory** — economic calendar, fetched server-side (no third-party CORS proxy)
- **CoinGecko / DefiLlama** — crypto market data, stablecoin supply, DeFi TVL
- **RSS feeds** — expanded News tab (markets, stocks, crypto, forex, economy, regulators, central banks) with per-feed switches, de-duplication, tags and symbol extraction

## Fallback chains

Settings shows each need's ordered chain and which source answered:

- **Stock fundamentals:** FMP → Finnhub → Yahoo Finance → SEC EDGAR → Alpha Vantage
- **Forex data & demo:** Twelve Data → OANDA practice → Frankfurter (daily only)
- **Macro:** FRED (keyed) → FRED CSV (keyless)
- **Crypto:** CoinGecko → DefiLlama
- **Calendar:** ForexFactory → Finnhub
- **Events/news:** CoinMarketCal → CryptoPanic → RSS

## Budget governor

Each provider has a per-minute and per-day budget in `src/governor.js`
(persisted to `data/usage.json`, reset daily at UTC midnight). Interactive
clicks are served first; background refreshes may only use 80% of a budget
(20% is reserved for your clicks). The Settings cards show live usage.

## Forex in the Strategy Lab (Phase 1.5)

In **Strategy Lab → ① Data**, choose exchange **forex**:

- Pairs: `EUR/USD`, `GBP/USD`, `USD/JPY` (any order/comma/space works — normalized to `EURUSD`).
- Timeframes: `1m … 1d`. Keyless ECB daily history via Frankfurter covers years of `1d`; intraday timeframes need an OANDA practice token (recommended, deep history) or a Twelve Data key.
- If a keyed source only covers part of the requested range (free-plan history limits), the next source fills in; every download shows its candles/gaps.
- Forex trades 24/5, so weekend closures are **not** counted as gaps.
- The Test setup screen includes a "Forex spread (0.5 pip / side)" cost preset.

## Volume Lab data: taker-buy flow (idea.txt)

Binance klines include taker-buy base and quote volume plus total quote volume.
Those three numbers are stored in a small sidecar next to each candle file:

- `data/lab/candles/<exchange>__<market>__<SYMBOL>__<tf>.flow.bin` — 4 little-endian
  float64 per closed candle: `t(ms), takerBuyBase, takerBuyQuote, quoteVolume`
  (32 bytes). The main 6-float `.bin` format is unchanged, so existing data and
  the Python runner keep working. The sidecar is not listed as a separate dataset.
- Downloads and imports of Binance candles write flow automatically (including
  incremental head/tail ranges). Deleting a dataset deletes its sidecar.
- **Existing Binance datasets** downloaded before flow storage show "no flow"
  in **Strategy Lab → ① Data**. Press **↻ Backfill taker-buy flow** (all missing
  datasets) or the per-row **Backfill** button; it re-reads the klines for the
  stored range only and reports coverage %. Gaps in coverage usually mean the
  exchange no longer serves those old candles.
- Bybit / Hyperliquid (and any non-Binance source) publish no taker-buy flow,
  so their flow coverage stays 0. Forex "volume" is only tick-count **proxy**
  volume (or zero for daily ECB rates) and is labelled as such.
- Backfilled and newly downloaded flow enables these strategy indicators/columns:
  `delta`, `cvd`, `absorption` (`absorption_flag` in Python), `rvol`,
  `volume_profile` fields `poc` / `vah` / `val`, and `vwap_anchor`.
  Bars without flow give NaN for `delta` / `cvd` / `absorption`; rules using
  them simply do not fire there, and the strategy test shows a warning when
  flow is missing or when forex proxy volume is used.

## Market environments: Crypto & Stocks | Forex

Crypto/equities and FX behave differently (feeds, sessions, volume, tools), so
NEXUS runs **one environment at a time**. Use the **Environment** switch in the
bar above the tabs (`🪙 Crypto & Stocks` / `💱 Forex`). The choice is saved in
`localStorage` (`nexus_env`) and restored on reload; the accent colour changes
(green for Crypto & Stocks, blue for Forex) so the active workspace is obvious.

- **Crypto & Stocks** — stocks, ETFs and crypto. Shows Perps, Trade Signals,
  Alpha Feeds, Order Book, DEX Screener, Trending, Backtester, Advanced TA and
  the crypto macro cards (funding, derivatives, gas, DeFi TVL) / Fear & Greed.
- **Forex** — FX pairs only. Those crypto-only tabs and cards are hidden (not
  just emptied); the nav collapses to tabs that make sense for FX. The heatmap
  becomes the FX major-pairs board, Global Markets leads with **FX & Dollar**,
  news defaults to the **Forex** category (macro / central banks / regulators
  remain), macro news defaults to **FX**, and the stress tester offers only
  FX-relevant scenarios (`crypto_crash` / `bull_run` are removed).
- **Your data is never deleted or moved.** Portfolios and the watchlist keep
  every position in their raw arrays; the active environment only filters the
  view. Adding/removing a position or watchlist item in either environment
  writes through to the raw store, so switching back shows everything again.
  Default data already includes FX pairs (`EUR/USD`, `GBP/USD`, `USD/JPY`,
  `AUD/USD`) so Forex is useful on first open.
- **Everything follows the switch**: Overview (positions, allocation, watchlist,
  ticker, mini chart), Screener (FX type only in Forex), TradingView / Charts
  symbol pickers (FX majors when no FX positions are held), Fundamentals quick
  picks and type selector, Trade Cockpit, Pattern Scanner, Expert tools,
  Portfolio History (`nexus_port_history_forex` vs `nexus_port_history_crypto`)
  and live feed fetches.
- **Strategy Lab** keeps one setup per environment. In Forex it opens on the
  `forex` exchange with `EUR/USD GBP/USD USD/JPY` at `1d`; the exchange list
  only offers `forex`. In Crypto & Stocks the exchange list excludes `forex`
  and defaults to `binance` / `perp` / `BTC ETH SOL` / `1h`.
- If the tab you were on is hidden in the new environment, the app moves you
  to the first valid tab in the same nav group.

## GUI layout and accessibility

- The app is a **viewport-fit shell**: `body` is `100dvh` with `overflow:hidden`;
  the topbar, portfolio/environment bar and both navigation rows stay fixed
  while the active tab panel fills the remaining height and scrolls internally.
- **Other tabs share the same polish as Perps**: consistent card headers that
  wrap on narrow screens, the `.subbar` environment/portfolio bar, responsive
  grid classes for Tools / Macro / Backtester / Monte Carlo (`tools-grid`,
  `macro-cards-grid`, `bt-form-grid`, `mc-form-grid`) that collapse to one
  column, and real keyboard-operable rows/cards (`role=button`, `tabindex=0`,
  Enter/Space) for positions, watchlist cards, screener rows, global-markets
  rows and heatmap tiles.
- **Perps** is a single-screen workspace: compact toolbar (load/scan, source,
  signal, sort, search, thresholds popover), a table that fills the remaining
  height with a sticky header, and a sidebar with mini-tabs for **Movers /
  Alerts / Launches / Track record**. Rows are keyboard-focusable
  (`Enter`/`Space` opens the chart); pin buttons are real buttons.
- Every tab panel has a sticky **per-tab guide** bar (title, one-line purpose,
  and an expandable *How to use* / *Key terms* section) — `Esc` closes it.
- Navigation uses ARIA tablist/tab/tabpanel roles with arrow-key, Home/End
  support; there is a skip link, visible focus rings, a live status region for
  Perps, brighter muted-text contrast and `prefers-reduced-motion` support.

## Tests

```
npm test                                            # app + signal engine (incl. key vault, governor, research)
node --test lab/data.test.js lab/api.test.js        # lab data + API (backtest e2e needs Python with pandas/numpy)
```
