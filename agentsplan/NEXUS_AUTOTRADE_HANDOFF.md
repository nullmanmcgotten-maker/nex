# NEXUS auto trading: developer handoff

## 1. Why it behaves as it does

| Symptom | Cause |
|---|---|
| Only arbitrage alerts | The signals bot alerts only tier A or B (score 50+). Without recorded results a scanner signal tops out at 45 (a single 15m signal scores 20), so everything falls into the hourly digest |
| No buttons | Buttons come with A/B alerts or plan cards. Nothing created plan cards from scanner signals |
| Auto stays in Shadow | `signal-scanner` and `pattern-scanner` are not in the engine's modes, so they default to Shadow. API keys do not change a mode |
| Only your own coins | The scanner reads only its saved list (1h by default) |
| No auto trading from the scanner | Agent 2 only calls the engine preview. No code submitted scanner signals |

## 2. What the new files add

| File | Does |
|---|---|
| `src/marketUniverse.js` | Top 20 USDT perps by 24h volume (at least $50M), volume change per candle, refreshed every 15 min |
| `src/marketFilters.js` | Liquidity ($50M min), funding crowding, open-interest change and liquidations filters beside price |
| `src/liquidationTracker.js` | Rolling 24h sampler of Binance's all-market forceOrder stream; always marked `undercounted` |
| `src/marketContext.js` | Cached 24h ticker + premiumIndex funding + openInterestHist change + liquidation snapshot |
| `src/autoTrader.js` | 5m and 15m scanner/pattern signals with volume >=1.5x average and passing market filters become plan cards (max 6/hour); enforces mute/open-coin/opposing-signal/halt clash rules and orders simultaneous candidates by grade then volume jump |
| `src/autoTradeBridge.js` | Gives the server-side autoTrader the shared mutes/settings, shared records, pending cards, hub race records, engine opens and halt state; records skip/block/card decisions back into the shared store |
| `src/signalClash.js` | One clash/priority implementation shared by Agent 2 and `src/autoTrader.js` |
| `src/engineRisk.js` | Reads `data/engine/config.json` for planner defaults, falling back to the operator testnet profile |
| `server.js` | Wires scanner -> plan cards/auto, universe sync, liquidation sampler and planner risk defaults |

Entry and stop still come from price. Volume and market context only add
reasons to the card and act as filters; they never submit an order.

### Operator testnet risk profile

Both `engine/engine.example.json` and the Rust `RiskConfig` defaults use:

| Setting | Value |
|---|---|
| `riskPct` | `1` |
| `maxPositionUsd` | `50` (positions target the $25-$50 range) |
| `maxLeverage` / `leverage` | `3` |
| `maxDailyLossPct` | `3` |
| `maxOpen` | `1` |
| `maxSameDirection` | `1` |
| `maxTotalExposureUsd` | `50` |

The Binance adapter sets **ISOLATED** margin and the configured leverage
before every entry and refuses the entry if either cannot be established.
Liquidation moves with leverage, not with reserve balance; stops can fill
worse on sharp wicks.

### Market-filter limits and caveats

- Price entry/stop unaffected; filters run before a plan card is created.
- 24h quote volume below **$50M** is skipped as thin.
- Funding at or above +0.05% blocks longs; at or below -0.05% blocks shorts.
- Open interest shrinking more than 0.5% on the signal timeframe is skipped.
- Same-side sampled liquidations are checked only after 6h of coverage; the
  Binance all-market stream sends at most one order per coin per second, so
  the 24h liquidation total is a lower bound and is labelled that way.

The thresholds are starting values, not proven ones. Your own coins stay on the list. After a restart, previously auto-added coins are treated as yours, so trim the list if needed.

`AUTOTRADE=off` (default) does nothing. `cards` sends buttons for every qualifying signal unless the owner has set `/auto on`, in which case it also auto-approves. `auto` always auto-approves. Either approval path still requires the engine's mode for that source to be `auto` or `auto_small` and the preview to allow sending. Clash checks fail closed if the engine status is unreachable. Muted coins, open trades/open positions, engine halt and opposing long/short signals block or skip scanner/pattern signals exactly like other signals.

## 3. Setup (testnet first)

1. `data/engine/config.json` can be copied from `engine/engine.example.json` (the engine does not read the example file). The example includes the operator risk profile above.
2. Keep `"mode": "testnet"` and keep `"signal-scanner": "approve_each"` and `"pattern-scanner": "approve_each"` under `modes` while validating.
3. Set `NEXUS_BINANCE_KEY` and `NEXUS_BINANCE_SECRET` to **testnet** keys (trading only, never withdrawal).
4. From the repo root, start the engine: `cargo run --release --manifest-path engine/Cargo.toml`.
5. Start NEXUS with the four-agent server flags so the built-in card/alert senders stay quiet:
   ```bash
   NEXUS_FOUR_AGENTS=1 AUTOTRADE=cards PORT=3123 node server.js
   ```
   `NEXUS_AGENT_TELEGRAM=1` is accepted as an alias. In this mode the server disables `telegramApprovals.start()`, `planStore` Telegram notify/edit, and `hub.notify`; `autoTrader` remains active. Scanner/pattern signals still pass through `src/autoTrader.js` (volume, liquidity, funding, OI, liquidation filters, mutes, open-coin/engine-open checks, opposing-signal block-both, engine halt) and are recorded as shared records; Agent 2 only sends their cards once the plan exists. With `AUTOTRADE=cards`, the owner's `/auto on` is enough to auto-approve scanner/pattern plans once the engine source mode is `auto_small` or `auto` — no `AUTOTRADE=auto` restart is needed. `AUTOTRADE=off` still disables the scanner path.
6. Create four BotFather bots, one token each, one process per token. In BotFather: **Privacy Mode ON**, **Bot-to-Bot Communication Mode OFF**. Add all four bots to one private group and create the Topics **Signals**, **Trades**, **Reviews**, **Arbitrage**, **Control**. The server reads the group as a separate Telegram user account; only owner numeric user ID commands/buttons are accepted.
7. Copy `agentsplan/agents/.env.example` to `agentsplan/agents/.env` and fill the four tokens, `TG_OWNER_ID`, the negative group `TG_CHAT_ID`, and the five topic IDs. Keep this file server-side; it is gitignored. Do not put tokens in the browser or chat.
8. Start the agents from `agentsplan/agents`: `npm start` (or `node run.js`). The agents talk only to the local NEXUS server (`NEXUS_URL`, default `http://127.0.0.1:3000`); only the Rust engine places exchange orders.
9. Optional AI opinions are configured in the agents env (`OPENAI_*`, `ANTHROPIC_*`, `OPENROUTER_*`). They are advisory only and never submit, approve or resize.
10. Arbitrage is shadow-only. Tune with `AGENT_ARB_COST_PCT` / `AGENT_ARB_MIN_NET_PCT`; `/mute_arb` silences coins.
11. When cards and testnet orders work with approve-each, use Agent 2 `/auto on` (sets scanner/pattern engine modes to `auto_small` and shared `autoApprove`) or the dashboard to switch modes. With `AUTOTRADE=cards` this already enables scanner auto-approval; `AUTOTRADE=auto` is an explicit legacy override and still works.

With `maxPositionUsd=50`, `auto_small` scales the cap to $12.50. If that is under the exchange minimum, use `auto` on testnet or keep `approve_each`. A mode saved from the dashboard overrides the config file, so check **Execution Engine > Modes** if Shadow persists.

`AUTOTRADE=off` (default) does nothing; `cards` sends buttons for qualifying scanner signals and honors shared `/auto on`; `auto` also approves. Both auto paths require the engine mode for that source to be `auto` or `auto_small` and the engine preview to report `will_send !== false`.

## 4. The four agents (built)

Each agent has its own bot token and Telegram topic and owns one part of the shared record in `src/agentRecordStore.js`. Only the Rust engine places orders. One signal ID flows end to end: `NEW -> SKIPPED (reason)` or Agent 2 `CARD -> APPROVED|REJECTED|EXPIRED -> SENT -> PROTECTED -> TP1 -> TP2 -> CLOSED -> Agent 3 REVIEWED`. Repeated updates/taps are idempotent; Agent 2 processes one signal at a time.

| Agent | Bot / Topic | Owns | Buttons and commands | Done when |
|---|---|---|---|---|
| 1. Signal Man | `TG_SIGNALS_TOKEN` / Signals | Hub signals -> shared record `NEW` or `SKIPPED` with reason; posts in Signals | Plan, Mute coin; `/coins`, `/volume [n]`, `/mute [SYMBOL]`, `/unmute SYMBOL` | Every signal shows as sent or skipped with a reason |
| 2. Processor and Executor | `TG_TRADE_TOKEN` / Trades | Cards, owner approvals, reject/trail, engine status, open positions, fills through `CLOSED`, conflicts/expiry; posts in Trades | Approve, Edit, Reject, Trail; `/auto on [source]`, `/auto off [source]`, `/positions`, `/close [SYMBOL|all]`, `/kill CONFIRM`, `/resume CONFIRM`, `/status` | A testnet trade runs from signal to close; duplicate taps never submit twice |
| 3. Supervisor and Learner | `TG_REPORTS_TOKEN` / Reviews | Reviews closed trades, R/confidence grades, source proposals, optional advisory AI opinions; posts in Reviews | Accept/Decline proposal; `/review`, `/weekly` | Explicit proposals never change settings or trades without owner tap |
| 4. Arbitrage Man | `TG_ARB_TOKEN` / Arbitrage | Spot/perp post-cost gaps as `kind=arb`, `directional:false`, `SHADOW`; shadow marks and hypothetical PnL; posts in Arbitrage | Mute; `/arb`, `/mute_arb [SYMBOL]`, `/unmute_arb [SYMBOL]` | Never sends a directional order or enters the trade state machine |

Rules enforced in code:
- Only the owner numeric user ID in `TG_OWNER_ID` may use commands or buttons; callbacks from anyone else are answered unauthorized and ignored.
- Only the owning agent may advance its state (`agentRecordStore` rejects other actors).
- Opposing long/short signals on the same coin block both until one expires; an open trade on a coin skips new signals with a reason; daily loss/`/kill` blocks new entries until owner `/resume CONFIRM`; high-impact events block new entries; AI opinions never block, approve or resize.
- Agent 1 never builds or sends orders; Agent 2 never invents signals; Agent 3 never changes settings/trades; Agent 4 never sends directional orders. Agent outage alerts the owner in Control and leaves exchange stops in place.
- Built-in bot mapping: Signals -> Agent 1; Trade + built-in approvals/ops commands -> Agent 2; Reports -> Agent 3; Arbitrage -> Agent 4.

## 5. Testnet drill checklist (before live money)

Run these on Binance testnet with `approve_each` first, then repeat with `auto_small`/`auto`:

- [ ] `npm test`, `cd agentsplan/agents && npm test`, `python3 -m unittest discover -s signal-bot -p 'test_*.py'`, and `cargo test --manifest-path engine/Cargo.toml` all pass.
- [ ] Engine report shows **ISOLATED** margin and **3x** leverage before each entry; `maxPositionUsd=50`, `riskPct=1`, `maxOpen=1`.
- [ ] Owner-only: a second Telegram account's `/kill`, `/auto on` and button taps are rejected; non-owner callbacks only get "Not authorized".
- [ ] Topic routing: signals in Signals, cards/positions in Trades, reviews in Reviews, arb in Arbitrage, alerts/status in Control; no duplicate cards from built-in approvals.
- [ ] Every hub signal appears once as `NEW` or `SKIPPED` with a reason; repeated ticks do not duplicate records/posts.
- [ ] Scanner/pattern signals that fail $50M volume, funding, OI, liquidation or `AUTOTRADE=off` show as `SKIPPED` with reason; no order. A muted coin, a coin with an open trade/position, or a halted/offline engine also skips scanner/pattern signals with a reason.
- [ ] Approve-each card: Approve submits exactly one order; double-tap reports already handled and sends no second order; Reject sends nothing; Trail toggle updates the pending plan/card.
- [ ] Conflicts: opposing long/short on one coin blocks both with reason (including scanner/pattern signals and pending cards); signal on a coin with an open trade is skipped; simultaneous signals are ordered by grade then volume jump; high-impact event blocks a new entry.
- [ ] `auto` gate: card only when engine preview is `approve_each`; auto-submits only when shared autoApprove (`/auto on`) or `AUTOTRADE=auto` AND engine mode is `auto`/`auto_small` AND `will_send !== false`.
- [ ] Testnet long and short: fill -> `PROTECTED` (stop visible on exchange) -> `TP1` (stop moves to fee-aware break-even) -> `TP2` (trail starts) -> `CLOSED`, then Agent 3 `REVIEWED` with R and grade.
- [ ] Restart the engine and agents while a trade is open between TP1 and TP2: open trade, stop and targets recover; no duplicate entry; Agent 2 continues from the correct state.
- [ ] `/positions`, `/status`, `/close SYMBOL`, `/kill CONFIRM`, `/resume CONFIRM`: kill closes/cancels and halts; resume refuses while a position is open and clears only after close.
- [ ] Daily-loss limit or kill halt stops all new entries; only the owner can resume.
- [ ] Agent outage test: stop one agent; Control receives one outage alert; exchange-side stops remain; other agents continue; restart sends one recovery notice.
- [ ] Arbitrage `/arb` shows post-cost gaps in shadow only; `/mute_arb` silences a coin; no arb record ever becomes `CARD`, `APPROVED`, `SENT` or an engine order.
- [ ] AI opinion (if keys configured) appears on a card as advisory only; it never submits, approves, resizes or blocks. Unconfigured AI keys simply omit opinions.
- [ ] Keys have **no withdrawal permission**; secrets stay in gitignored server files and never appear in browser, logs or chat.
- [ ] Only after all testnet drills pass: small live size, keys without withdrawal, keep approve-each until evidence supports `auto_small`/`auto`.

Testnet fills do not prove profit; judge each source on results after fees before promoting it. A mode saved from the dashboard overrides config, so check **Execution Engine > Modes** if Shadow persists.
