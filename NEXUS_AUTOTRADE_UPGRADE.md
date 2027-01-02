# NEXUS upgrade plan: auto trading, Binance market data, hot coins, GUI

Developer specification. Written 1 January 2027 from a review of the `nex-main` code.

**Priority order: (1) make orders go through, (2) auto trading, (3) market data and buy/sell %, (4) hot coins, (5) analysis, (6) GUI.**

---

## 0. Owner requirements and where they are covered

| Requirement | Section |
|---|---|
| A calculated position cannot be sent | 2 |
| Auto trading (most important) | 4 |
| Binance "Trading Data" features | 5 |
| Buy and sell percentage for every coin | 5.3 |
| Trade coins with the hype of the day | 6 |
| More analysis and trading information | 7 |
| GUI expansion | 8 |
| Testing and go-live | 10 |

Assumption: "the Data tab" means Binance Futures' **Trading Data** page (open interest, long/short ratios, taker buy/sell volume, basis, funding). Change Section 5 if another screen was meant.

---

## 1. Where the code is today

```
Signal sources            Node server (:3123)                 Rust engine (127.0.0.1:8787)      Binance
scanner, patterns,  -->   signalHub -> autoTrader     -->     risk gate -> sizing -> ledger -->  USDT-M
Lab, NEXUS TA,            -> entryPlanner -> planStore        -> entry -> stop/TP                perps
Telegram, manual                                              -> reconciler, kill switch
```

Keep this design. The engine is the only component that places orders, writes to SQLite before sending, and has a kill switch. **Do not add a second order path.**

Already built: Approve/Reject cards, per-source modes, tiered exits (TP1/TP2/trail), sessions, reminders, signal hub, market filters.

Tests run during this review:

| Suite | Result |
|---|---|
| `npm test` | 271 passed |
| `agentsplan/agents` | 15 passed |
| `signal-bot` (Python) | 70 passed |
| `cargo test` (engine) | **Not run**: crates could not be downloaded in the review environment |

Nothing was run against a live or testnet Binance account. Your logs and engine ledger have not been seen, so Section 2 lists causes proven in code; confirm which one you are hitting with 2.9.

---

## 2. P0: why a calculated position is not sent

### 2.1 The planner and the engine size differently (reproduced)

`planStore` never gives `entryPlanner` the exchange `stepSize` or `minNotional`. The planner shows a quantity; the engine then floors it to the step and rejects it.

| Coin | Planner shows (cap $50) | Engine result |
|---|---|---|
| BTCUSDT at an example price of 90,000 | 0.000556 BTC, $50 | step 0.001 → **0 → `size_below_minimum`** |
| ETHUSDT at 3,000 | 0.016667 ETH | 0.016 ($48), accepted size |
| SOLUSDT at 150 | 0.333 SOL | 0.33 ($49.50), accepted size |

BTCUSDT also has a 50 USDT minimum notional and a 0.001 minimum quantity. With the $50 cap it cannot trade when 0.001 BTC costs more than $50. ETHUSDT's minimum is 20 USDT and many other coins are 5 USDT. Always read the live values from `exchangeInfo`.

**Fix**
- `planStore.createPlan`: load the symbol's `stepSize`, `minQty`, `minNotional`, `tickSize` and pass them to the planner (`binancePublic.validateSymbol` already reads step and tick).
- Card and GUI must show the **engine preview quantity** as the quantity. If the preview fails, disable Approve and show the reason.
- Show "This coin needs at least $X; your cap is $Y". Never raise the cap or risk automatically.

### 2.2 `auto_small` shrinks the cap to $12.50

`auto_small_factor = 0.25` times `maxPositionUsd = 50`. That is below BTC and ETH minimums. Either use a larger cap or do not use `auto_small` for those coins.

### 2.3 Default modes send nothing

- The engine reads `data/engine/config.json`, **not** `engine/engine.example.json`. Without it, scanner sources default to `shadow`.
- A mode saved from the dashboard overrides the config file.
- `AUTOTRADE` defaults to `off`. Full auto needs `AUTOTRADE=auto` **and** engine mode `auto` or `auto_small`.

### 2.4 The UI says "sent" when nothing was sent

`planStore.finishApproval` (about line 380) maps every other engine status, including `SHADOW` and `PAPER`, to `sent`.
**Fix:** add `recorded_shadow` and `recorded_paper` statuses labelled "No order: source is in Shadow/Paper".

### 2.5 Many signals are rejected before a card exists

| Gate | Effect | Change |
|---|---|---|
| Round-trip cost 0.2% must be ≤ 0.2R (`maxCostR`) | Any stop closer than **1.0%** is rejected. Common on 5m/15m | Trade 15m/1h, use your real fee tier, consider maker entries. Do not simply raise the limit |
| `level_before_1_5R` | Any swing level within 1.5R kills the plan | Log it; backtest on vs off |
| Volume ≥ 1.5x average | Filters quiet signals | Make it a setting |
| `autoTrader` handles only `signal-scanner` and `pattern-scanner` | `trade-signals` cards are never auto traded | Route all sources through one pipeline (4.2) |
| Timeframes `5m`, `15m` only | Coins scanned on the default `1h` only are skipped | Make it a setting |
| `maxOpen = 1`, `maxSameDirection = 1` | One open trade blocks everything else | Keep for testing; raise later with a portfolio risk limit |

### 2.6 Testnet orders, mainnet prices

`binancePublic.js` always uses `fapi.binance.com`. A testnet engine sizes and checks against testnet prices. Plans built on mainnet candles can fail with wrong-side stop or price-moved errors.
**Fix:** one setting for environment; planner prices, filters and orders must come from the same environment. Market analysis may stay on mainnet, but re-price the plan from the execution venue before sending.

Also verify the testnet base URL. The engine uses `https://testnet.binancefuture.com`; Binance's current docs list `https://demo-fapi.binance.com`. Make it configurable.

### 2.7 Account setup checks (add to engine startup, show in GUI)

- API key has Futures permission, no withdrawal, IP restriction.
- Position mode is **one-way**. Entry orders send no `positionSide` and algo orders send `BOTH`, which hedge mode rejects.
- Clock offset against `/fapi/v1/time`. The engine signs with the local clock, `recvWindow` 5000.
- Engine and Node read the same `data/secrets.json`. Start both from the repo root.

### 2.8 "Why not traded" log (build this first)

Every signal gets one row per stage:

```
signal_id, symbol, source, stage, result, code, message, numbers_json, ts
stage: received | market_filter | planner | engine_preview | mode | approval | sent | filled | protected
```

The GUI shows it as a funnel: "124 signals → 31 passed filters → 6 planned → 2 sent", with the reason for each drop.

### 2.9 Diagnose your current setup

```bash
ls data/engine/config.json            # must exist
curl -s http://127.0.0.1:8787/health  # engine up
curl -s http://127.0.0.1:3123/api/plans
```
Then read `status`, `engineReason` and `enginePreview.code` on a plan, and check Execution Engine → Modes.

**Done when:** on testnet, one manual approval and one auto signal each show entry, stop and targets on the exchange.

---

## 3. P0: safety defects to fix before auto mode

### 3.1 Partially filled limit entry keeps resting
`executor.rs` `record_entry_placement` (about line 677) protects as soon as `filled_qty > 0` and ignores the order status. The reconciler cancels remainders only for `SENDING`/`UNKNOWN` rows. The rest of the order can fill later **without a matching stop**. Lab and NEXUS TA send limit entries.
**Fix:** if partially filled, cancel the remainder, read the final quantity, then protect. Add a fake-venue test.

### 3.2 Futures WebSocket URLs are retired
Binance split USDⓈ-M streams into `/public`, `/market`, `/private` and decommissioned the old paths on 23 April 2026. Old URLs can connect and stay silent.

| File | Now | Change to |
|---|---|---|
| `src/liquidationTracker.js` | `wss://fstream.binance.com/ws/!forceOrder@arr` | `wss://fstream.binance.com/market/ws/!forceOrder@arr` |
| `engine/src/market.rs` | `wss://fstream.binance.com/stream?streams=` | `wss://fstream.binance.com/market/stream?streams=` |

Add a "no message for N seconds" alarm to every socket. The engine also fills a `CandleStore` that nothing reads; remove it or use it.

### 3.3 Other requirements
- Use the Binance user data stream (`/private`) for fills and stop triggers. Keep the 5 s reconciler as backup.
- Every position has an exchange-side stop. If it cannot be placed, close (already done; test it on testnet).
- Alert by Telegram on: kill, unprotected position, engine offline, stale data, order rejected.
- The PC must stay on. For unattended trading use a server with a fixed IP, a process manager and auto-restart. Keep ports loopback-only and use an SSH tunnel or VPN.

---

## 4. P1: auto trading (the core)

### 4.1 Levels

| Level | Behaviour |
|---|---|
| Off | Alerts only |
| Paper | Simulated fills and results |
| Approve | Card with buttons |
| Auto small | Automatic at reduced size |
| Auto | Automatic at configured limits |

These map to the existing engine modes, per source. One GUI switch plus a per-source table. The GUI must show the **effective** level: the lower of the Node setting and the engine mode. Replace the `AUTOTRADE` environment variable with a stored setting.

### 4.2 One pipeline for every source

```
signal -> dedupe -> data freshness -> coin eligibility -> market filters -> score
       -> plan (exchange filters) -> engine preview -> portfolio checks
       -> mode -> send -> protect -> manage -> close -> review
```

- New module `src/autoPipeline.js`, replacing the source whitelist in `autoTrader.js`.
- Arbitrage stays non-directional and never enters this pipeline.
- Telegram keeps its gate and starts in shadow.
- Idempotent by signal ID at every step.

### 4.3 Position sizing

```
riskUsd   = equity * riskPct
qtyRisk   = riskUsd / (|entry - stop| + cost per unit)
qtyCap    = min(maxPositionUsd, equity * leverage) / entry
qty       = floor_to_step(min(qtyRisk, qtyCap))
reject if qty < minQty or qty * entry < minNotional
```

The engine is the only authority. With a $50 cap and a 1.5% stop the real risk is about $0.75 plus costs, whatever `riskPct` says. Show which limit decided the size ("capped by max position").

For tiered exits, each part must be at least one step. If not, merge parts (the engine already does) and show it before approval.

### 4.4 Limits (all editable, enforced in the engine)

| Setting | Start value |
|---|---|
| Risk per trade | 0.5% |
| Max position notional | Owner decides; ≥ $150 if BTC is wanted at the example price |
| Leverage | 3x isolated |
| Max open trades | 1, later 3 |
| Max total open risk (new) | 1.5% |
| Max same direction | 1, later 2 |
| Daily loss stop | 3% |
| Max drawdown | 6% |
| Max trades per day (new) | 6 |
| Pause after consecutive losses (new) | 3 losses → 4 h |
| Cooldown per coin (new) | 60 min |
| Max spread | 0.10% |
| Max funding against the trade | 0.05% |
| Stale data limit (new) | 10 s price, 2 candles |

Start values are defaults to test, not proven values.

### 4.5 Trade management

Existing: stop first, TP1/TP2, move to break-even, ATR trail, recovery after restart. Add:

- Time stop: close if not at +0.5R after N candles.
- Close or reduce on an opposite signal (setting).
- Reduce before high-impact events and expensive funding (setting).
- Manual buttons: close 25/50/100%, move stop to break-even. A stop only moves toward profit.
- Record fills, fees and funding from `userTrades` and `income` so results are net.

### 4.6 Promotion rule

Each source and strategy moves up only with evidence, after fees:

| Move | Minimum |
|---|---|
| Shadow → Paper | 100 resolved signals with positive average R |
| Paper → Approve | 4 weeks in line with backtest |
| Approve → Auto small | 30 real or testnet trades, no unresolved errors |
| Auto small → Auto | 3 months positive after costs |

The owner clicks to promote. Demotion on breach stays automatic. Testnet fills do not show real slippage or profit.

### 4.7 API additions

```
GET  /api/auto/status       effective level, limits, halts, reasons
POST /api/auto/level        {source, level}
GET  /api/auto/funnel       counts and reject codes
GET  /api/auto/decisions    the 2.8 rows
POST /api/trades/{id}/close {percent}
POST /api/trades/{id}/stop  {price}
GET  /api/performance       by source, coin, hour, exit type
```
The first group of changes must go through the existing loopback guard. `POST` trade actions go to the engine.

---

## 5. P2: market data layer and Binance Trading Data

### 5.1 New modules

```
src/market/collector.js   polling and WebSocket, shared rate limiter
src/market/store.js       SQLite (node:sqlite), history and retention
src/market/flow.js        buy/sell %, CVD
src/market/routes.js      /api/market/*
```

### 5.2 Data to collect

| Feature | Source |
|---|---|
| Open interest and history | `/fapi/v1/openInterest`, `/futures/data/openInterestHist` |
| Top trader long/short (accounts) | `/futures/data/topLongShortAccountRatio` |
| Top trader long/short (positions) | `/futures/data/topLongShortPositionRatio` |
| All accounts long/short | `/futures/data/globalLongShortAccountRatio` |
| Taker buy/sell volume | `/futures/data/takerlongshortRatio` |
| Basis | `/futures/data/basis` |
| Funding | `/fapi/v1/premiumIndex`, `/fapi/v1/fundingRate` |
| 24h stats | `/fapi/v1/ticker/24hr` |
| Order book | `depth` stream (`/public`) |
| Trades | `aggTrade` stream (`/market`) |
| Liquidations | `!forceOrder@arr` (`/market`), a sample and an undercount |

Rules:
- The `/futures/data` history covers only about the last 30 days, so **record it from day one**.
- Those endpoints are limited per IP (1000 requests per 5 minutes on several). Do not poll all coins. **Tier 1** (all coins): bulk tickers, funding, klines/streams. **Tier 2** (top 50 plus hot and open coins): every `/futures/data` metric each 5 min, about 250–300 requests. **Tier 3** (the coin on screen or about to be traded): depth and aggTrade.
- Use one shared rate limiter for the whole process and back off on 429/418.
- Every value carries a timestamp. The GUI greys out stale values.

### 5.3 Buy and sell percentage

Every trade has one buyer and one seller, so "percentage of buyers" means **aggressive (taker) volume**:

```
buyPct  = takerBuyQuoteVolume / quoteVolume * 100
sellPct = 100 - buyPct
delta   = takerBuyQuote - (quoteVolume - takerBuyQuote)
CVD     = running sum of delta
```

- Binance klines already contain taker buy volume (fields 9 and 10; quote volume is field 7). `binancePublic.klines` (about line 110) drops them. **Add them.**
- All coins: subscribe to `kline_1m` on `/market/stream` and roll up 5m, 15m, 1h, 4h, 24h.
- Show three separate numbers and label them; they measure different things:
  1. Taker buy/sell % (who is hitting the market)
  2. Long/short **account** ratio (how accounts are positioned)
  3. Order book bid/ask % within 0.5% and 1% (resting orders, can be faked)

---

## 6. P3: hot coins ("hype of the day")

New module `src/market/hype.js`, refreshed every minute.

**Eligibility (all required):** USDT perpetual and `TRADING`; 24h quote volume ≥ $50M; spread ≤ 0.10%; listed ≥ 7 days; exchange minimum fits your cap.

**Score 0–100** (starting weights, to be tested):

| Factor | Weight |
|---|---|
| Last 1h volume against the same hour over 7 days | 30 |
| 1h and 24h price move, scaled by ATR | 20 |
| Open interest change 1h and 4h | 15 |
| Trade count surge | 10 |
| Taker buy/sell imbalance | 15 |
| Trending on CoinGecko (`/search/trending`) or in news | 10 |

Normalise each factor to 0–1 across eligible coins.

**Direction and state:** `Building` (price, volume and OI rising, taker buying), `Breakout`, `Overheated` (very large move and crowded funding: do not chase), `Fading`. Mirror these for shorts.

**Use in trading:** the top N (default 10) join the scanner automatically and leave when the score drops; open positions are never dropped. **Hype alone never opens a trade.** It selects coins; a strategy gives entry and stop. Overheated coins are blocked in auto mode.

Store every score and the price 15m, 1h, 4h and 24h later, so the weights can be checked against results.

---

## 7. P4: analysis and strategies

- **Confluence score** with visible parts: trend (higher timeframe), momentum, volume/flow, OI and funding, key levels, market regime (BTC trend and volatility).
- **Levels:** VWAP, anchored VWAP, volume profile (POC, VAH, VAL), previous day high/low.
- **Strategies to test first:** breakout with volume and rising OI; pullback to VWAP/EMA in trend; liquidity sweep and reclaim. Each one needs entry, stop, exit and an invalidation rule.
- **Lab:** backtest with fees, slippage and funding, walk-forward, out-of-sample. The live code and the backtest must use the same rule functions.
- **Journal:** for each trade store the feature values at entry, maximum favourable and adverse movement, exit type and net R.
- **Reports:** win rate, average R, profit factor, drawdown, by source, coin, hour and hype state.
- AI opinions stay advisory. They never send, approve or resize.

---

## 8. P5: GUI expansion

The app has many tabs already. Group them into **Trade, Markets, Research, Portfolio, Settings**, then add:

| Screen | Contents |
|---|---|
| **Auto Trade** | Master level, per-source table, limits, today's P&L and risk used, funnel, latest decisions, kill button |
| **Positions** | Live P&L, R, stop, targets, trail state, close and break-even buttons |
| **Hot Coins** | Score, factors, buy/sell bars, state, "watch" and "plan trade" |
| **Market Data** | Per coin: OI, three long/short ratios, taker volume, basis, funding; periods 5m–1d |
| **Order Flow** | Buy/sell % by timeframe, CVD, book imbalance, liquidations |
| **Coin page** | Chart with levels, all of the above, signals and past trades |
| **Performance** | Section 7 reports |
| **Health** | Engine, sockets, data age, API weight, clock offset, last errors |

Header on every screen: `TESTNET/LIVE`, effective auto level, halted state, equity, kill button. Use a different header colour for live. Make Auto Trade, Positions and kill usable on a phone, through a secure tunnel only.

---

## 9. Data model (new tables)

```
decisions(id, signal_id, symbol, source, stage, result, code, message, data, ts)
market_1m(symbol, ts, o,h,l,c, quote_vol, taker_buy_quote, trades)
metrics_5m(symbol, ts, oi, ls_global, ls_top_acct, ls_top_pos, taker_ratio, basis, funding)
hype(symbol, ts, score, factors, state, ret_15m, ret_1h, ret_4h, ret_24h)
fills(trade_id, order_id, price, qty, fee, funding, ts)
trade_review(trade_id, features, mfe_r, mae_r, exit_type, net_r)
```
Keep 1m data 30 days, 5m metrics and decisions at least 1 year. Money and quantities in the engine stay decimal strings.

---

## 10. Testing and release

### 10.1 Automated
- All four suites pass, **including `cargo test`**.
- New tests: exchange filters in planner; planner quantity equals engine quantity; partial limit fill; shadow/paper status; hedge-mode and clock-skew refusal; buy/sell % maths; rate limiter.

### 10.2 Testnet drills
- [ ] Long and short: entry, stop visible, TP1, break-even, TP2, trail, close.
- [ ] Partial limit fill leaves no resting or unprotected quantity.
- [ ] Restart engine mid-order and between TP1 and TP2: no duplicate, no missing stop.
- [ ] Disconnect the network while a trade is open; reconnect and reconcile.
- [ ] Double tap on Approve sends one order.
- [ ] Daily loss limit and kill switch block new trades.
- [ ] Stale data blocks new trades.
- [ ] Auto mode runs 2 weeks with zero unexplained ledger or exchange differences.

### 10.3 Going live
Testnet → live with Approve at minimum size → Auto small → Auto, following 4.6. Use a separate futures sub-account holding only money you can afford to lose.

---

## 11. Work order

| # | Task | Size | Needs |
|---|---|---|---|
| 1 | Decision log and funnel (2.8) | S | – |
| 2 | Exchange filters in planner, correct statuses (2.1, 2.4) | S | – |
| 3 | Environment consistency and startup checks (2.6, 2.7) | M | – |
| 4 | Partial fill fix and WebSocket URLs (3.1, 3.2) | S | – |
| 5 | Testnet drills for manual and approve | M | 2–4 |
| 6 | Unified pipeline, auto levels, new limits (4) | L | 5 |
| 7 | User data stream, fills, fees, alerts | M | 5 |
| 8 | Collector, store, buy/sell % (5) | L | – |
| 9 | Hot coins (6) | M | 8 |
| 10 | Auto Trade and Positions screens | M | 6 |
| 11 | Market Data, Order Flow, Hot Coins screens | L | 8, 9 |
| 12 | Strategies, backtests, reports (7) | L, ongoing | 7, 8 |

S is small, M medium, L large. The developer should put dates on them after task 5. Task 8 can run alongside tasks 5–7, and should start early because history cannot be collected later.

**First milestone:** tasks 1–5. **Second:** 6, 7, 10. **Third:** 8, 9, 11.

---

## 12. Decisions the owner must make

1. Account size and `maxPositionUsd` (decides which coins can be traded).
2. Maximum loss per trade and per day in money.
3. Timeframes: scalp (5m) or intraday (15m/1h). The cost rule favours 15m/1h.
4. Long only, or long and short.
5. Which source goes to auto first. Recommendation: one scanner strategy that passes backtest.
6. Where it runs: home PC or server.

---

## 13. Limits of this plan

No strategy here has been shown to be profitable. Auto trading repeats losses as reliably as wins. Hype coins move fast, and a stop can fill far worse than its price. This is a software specification, not financial advice.

## References
- Binance WebSocket URL change: https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/websocket-market-streams/Important-WebSocket-Change-Notice
- Taker buy/sell volume: https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Taker-BuySell-Volume
- Open interest statistics: https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Open-Interest-Statistics
- General info and testnet URL: https://developers.binance.com/docs/derivatives/futures-data/general-info
