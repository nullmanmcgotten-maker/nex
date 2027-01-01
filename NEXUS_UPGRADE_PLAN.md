# NEXUS upgrade plan: developer spec

## 1. Goal

Turn signals from Trade Signals, the Signal Scanner, pattern detection, Telegram and lab strategies into clear notifications and well-managed Binance perp trades. A trade can be approved by button, edited, rejected or (for proven sources) run automatically. Add event reminders and chart search for any coin.

## 2. Where the code is today

| Area | Today | Change needed |
|---|---|---|
| Signal Scanner (`src/analytics.js`) | Scans only your portfolio positions, in the browser, with browser alerts only | User-managed coin list, scanning on the server |
| Perp alerts (`src/perps.js`) | Pushes confluence, funding, arbitrage and new listings. Strong LONG/SHORT bias cards are displayed but not pushed | Push every actionable signal |
| Charts (`src/tradingview.js`) | Picker shows positions and watchlist | Search any coin |
| Engine (`engine/`) | Risk gate, approval endpoint, one stop and one target | Tiered targets, break-even, trailing, reject |
| Events (`src/providers.js`) | ForexFactory and CoinMarketCal providers | Reminders |

**Anything that must work with the browser closed runs on the server.** That covers scanning, notifications, reminders and strategy sessions.

## 3. Phase 0: stabilise the engine (before anything else)

- [ ] `cargo test` passes.
- [ ] Binance testnet: entry, stop and target work; a triggered stop or target marks the trade `Closed` and removes the other order.
- [ ] Kill the engine mid-order and restart: no duplicate, no position without a stop.

No new order features go live until this passes.

## 4. Phase 1: signal hub and notifications

All sources emit one record:

```json
{ "id": "perps:ARBUSDT:short:1h:<candle_time>", "source": "trade-signals",
  "symbol": "ARBUSDT", "side": "short", "timeframe": "1h",
  "reasons": ["..."], "price": "0.8000", "createdAt": 0, "expiresAt": 0 }
```

- Move scanner and confluence logic into server modules. The browser only displays results.
- Sources: Trade Signals composite, Signal Scanner, pattern scanner, Telegram (after its gate), lab strategies.
- Channels: in-app, browser push, Telegram bot. The user toggles each per source.
- Deduplicate by ID, with a cooldown per symbol and source.
- Keep arbitrage as its own notification type. It is not a directional trade: never turn it into a long or short order.

**Done when:** an `ARBUSDT: SHORT bias` signal reaches Telegram with the browser closed, once.

## 5. Phase 2: scanner coin list and chart search

- Coin list in the GUI: add, remove, pause, choose timeframes. Stored on the server.
- Search box backed by Binance futures `exchangeInfo` (all trading USDT perpetuals). Reject unknown symbols.
- The scanner loads candle history when a coin is added, so it works at once.
- The chart page uses the same search for any coin, with a button "Add to scanner". The TradingView embed stays; our TA and pattern results show beside it, computed from our own candles.
- Cap the list (start at 50) and respect Binance rate limits.

**Done when:** a coin added in the GUI is scanned on the next candle and survives a restart.

## 6. Phase 3: entry planner and approval

### 6.1 Entry planner

A module `EntryPlanner.propose(signal, candles, settings)` returns a plan. It never places orders.

| Field | Auto default | User can change |
|---|---|---|
| Entry | Market, or limit at a retest of the level | Type and price |
| Stop | Beyond the last swing high (short) or low (long), plus 0.2 to 0.5 ATR | Price or ATR multiple |
| TP1 / TP2 | 1R / 2R, or nearby support or resistance | Price or R |
| Split | 40 / 30 / 30 | Any split totalling 100 |
| Runner | ATR trail | ATR, percentage or swing step |
| Risk | % of equity | Within server limits |

These defaults are starting points to test, not proven values.

Formulas (`d` = +1 long, -1 short):

```
R      = |entry - stop|
TP_n   = entry + d * n * R
qty    = equity * riskPct / (R + fees and slippage per unit)
BE     = entry * (1 + d * (roundTripFee + buffer))
trail  : long  = max(previousStop, highestSinceTP2 - k * ATR)
         short = min(previousStop, lowestSinceTP2  + k * ATR)
```

Reject a plan if the stop is on the wrong side, TP2 is under 1.5R, or the stop is beyond the estimated liquidation price. If a resistance or support level sits before 1.5R, skip the trade instead of pushing TP2 past it.

### 6.2 Approval card

Shows symbol, side, source and reasons, entry, stop, targets, split, quantity, position value, leverage, margin, estimated liquidation, live balance, and **money lost if the stop is hit**.

Buttons: **Approve**, **Edit**, **Reject**.

- Every edit is recalculated and re-checked by the engine.
- The card expires (suggested: 60 s for scalps, 5 min otherwise).
- On Approve, check the price again. If it moved more than 0.25R, ask again.
- After any action, disable the buttons and show: approved, rejected, expired, sent, filled or failed.
- Telegram inline buttons: accept callbacks only from the owner's user ID, once per plan.
- New endpoints: `POST /plans`, `PATCH /plans/{id}`, `POST /approve/{id}`, `POST /reject/{id}`.

**Done when:** a double tap or an expired card can never create a second or stale order.

### 6.3 Exit choice on the approval card

The card has a **Trail** switch.

| Trail | Targets | What happens |
|---|---|---|
| On | TP1 40%, TP2 30%, TP3 30% | TP3 is the runner: no fixed price, it exits on the trailing stop. Break-even move after TP1 |
| Off | One TP for 100% | Accept the system value (2R) or type your own. The stop stays where it is |

A typed TP must be on the profit side. Show its R value, and warn below 1.5R. Trail on or off is saved with the trade.

## 7. Phase 4: let winners run (long and short)

### 7.1 Orders

1. Send the entry.
2. Place the stop for the filled quantity first.
3. Place TP1 and TP2 as reduce-only orders.
4. When TP1 fills, move the stop to break-even for the remaining quantity.
5. When TP2 fills, start the trailing stop on the runner.

Rules:

- When moving a stop, place the new one, confirm it, then cancel the old one. Never leave a gap. Verify on testnet that Binance accepts both reduce-only stops briefly.
- The stop only moves in the profit direction.
- Handle partial fills, and round each part to the symbol's step size. If a part is below the minimum, merge it into the next and show this on the card.
- One open trade per symbol at first.
- Ledger states: `Protected -> TP1_Done -> TP2_Done (runner) -> Closed`. Recover each after restart.
- Start with an engine-managed ATR trail. A native Binance trailing stop can come later.

### 7.2 Reward for a 40 / 30 / 30 split (before fees)

| Outcome | Result |
|---|---|
| Stopped before TP1 | -1R |
| TP1, then break-even | +0.4R |
| TP1 and TP2, runner at break-even | +1.0R |
| Runner exits at 5R | +2.5R |
| Runner exits at 10R | +4.0R |

Fees matter most for scalping. If round-trip cost is 0.10% and the stop is 0.25% away, costs are **0.4R per trade**. Use your account's real fee rate and block plans where cost exceeds 0.2R.

### 7.3 Example: short ARBUSDT (illustrative prices)

Equity 1,000 USDT, risk 0.5% (5 USDT), entry 0.8000, stop 0.8200, so R = 0.02. Quantity is 250 ARB (fees ignored), position value 200 USDT.

| Part | Quantity | Exit | Profit |
|---|---|---|---|
| TP1 | 100 | 0.7800 | 2.0 USDT |
| TP2 | 75 | 0.7600 | 3.0 USDT |
| Runner at 5R | 75 | 0.7000 | 7.5 USDT |

Total: 12.5 USDT = 2.5R. A lower position-value cap in the risk settings would reduce the quantity.

### 7.4 Speed targets

| Step | Target |
|---|---|
| Plan calculation | under 1 ms |
| Approval received to order sent | under 100 ms |
| Order to exchange reply | measure it; depends on network |

Nanoseconds are not a useful target here: network and human approval take far longer. Log the time of each step.

**Done when:** testnet long and short trades pass every outcome in 7.2, including a restart between TP1 and TP2.

## 8. Phase 5: timed strategy sessions

The user picks: strategy, coin, timeframe, duration, mode (paper, approve each, auto), risk per trade, maximum trades, maximum session loss, cooldown.

- Buttons: Start, Pause, Stop, with time left and results so far.
- The session ends on time, trade limit or loss limit.
- Ending stops new entries. Open trades keep their stops and targets unless the user chooses Close all.
- Global engine limits and the kill switch always override a session.
- Require a backtest with fees on unseen data, then paper trading, before auto mode.
- Pattern signals follow the same rule.

**Done when:** a 30-minute paper session stops on time and never exceeds its limits, even after a restart.

## 9. Phase 6: event reminders

Can be built alongside Phases 1 to 5.

- Views: **Today**, **Tomorrow**, **Upcoming**.
- Sources: economic calendar, crypto events and the user's own events. The current ForexFactory feed covers only this week.
- Daily digest at a time the user chooses.
- Custom reminders: per event or category, one-off or repeating, offsets such as 1 day, 1 hour or 15 minutes.
- Store times in UTC, show them in the user's time zone.
- Send by in-app, push or Telegram. No duplicates after a restart; re-schedule if an event moves.
- Optional: warn on, or block, new trades around high-impact events.

```
Event    { id, source, title, category, impact, startsAt }
Reminder { id, eventId?, repeat, offsetMinutes, time, channels, enabled, lastSentAt }
```

**Done when:** a reminder arrives on time with the browser closed.

## 10. Build order

| Order | Work | Depends on |
|---|---|---|
| 1 | Phase 0: engine tests | none |
| 2 | Phase 1: signal hub | none |
| 3 | Phase 2: coin list and search | Phase 1 |
| 4 | Phase 3: planner and approval | Phases 0, 1 |
| 5 | Phase 4: tiered exits | Phases 0, 3 |
| 6 | Phase 5: sessions | Phase 4 |
| Any time | Phase 6: reminders | Notification channels |

## 11. Release rules

- Paper, then testnet, then small live size.
- Every new source starts in shadow. Telegram working does not mean its signals are profitable.
- Judge each source by results after costs before allowing auto.
- API keys have trading permission only, **no withdrawal**, and an IP restriction where possible.

## 12. Owner decisions and starting settings

- **One user only** (the owner), with one Binance account. Protect the GUI with a login and accept Telegram buttons only from the owner's ID.
- **Strategies are selectable.** New ones are added over time; none is hard-coded.
- **Approval is required** for every trade at first.

| Setting | Starting value (editable) |
|---|---|
| Split with Trail on | 40 / 30 / 30 |
| Risk per trade | 1% of equity |
| Max position notional | $50 (target $25–$50) |
| Daily loss limit | 3% of equity, then no new entries until the next day |
| Open positions | 1 |
| Leverage | 3x, isolated margin |
| Market liquidity | 24h quote volume at least $50M; skip thin coins |
| Market context filters | Funding rate, open-interest change and sampled liquidations alongside price; entry/stop still from price |

**First session test**

- Strategy: `lab/examples/ema_cross_simple.py` (EMA 12/48, long and short), changed from 1h to 15m.
- Coin: SOLUSDT on testnet. Check that each of the three parts meets the step size in `exchangeInfo`.
- Length: 24 hours, at most 5 trades, session loss limit 1%.
- Stops and targets come from the entry planner, not the file's 3% and 6%. An opposite signal closes what remains.

This tests that the system works. It does not show that the strategy makes money.
