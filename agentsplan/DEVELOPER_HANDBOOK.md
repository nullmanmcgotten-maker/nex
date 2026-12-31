# NEXUS agents: developer handbook

## 1. Goal

No signal is lost silently. The strongest ones reach the owner quickly, through separate Telegram bots, and nothing trades without the engine's risk checks.

"Strong" means it scores well on the rules below. It does not mean it will make money.

## 2. Why signals are being missed

| Cause | Status |
|---|---|
| The hub's 30-minute cooldown was per source and coin, so one 1h signal blocked 15m and 4h signals, even opposite ones | Reproduced. Fixed in the patch |
| After a restart the scanner fetched only 3 candles onto an old cache, leaving a hole that distorts indicators | Found in code. Fixed in the patch |
| The scanner checks only the newest closed candle, so a signal during an outage is never seen | Fixed (T1): `scan-state.json` resumes after the last scanned candle; older candles are logged `MISSED` and never alerted/traded |
| Telegram calls go to the engine, not the hub, so they are not alerted with the rest | Fixed (T2): `signal-bot/listener.py` reports gated calls to `POST /api/hub/publish` in the background with retries |
| The Telegram gate rejects calls with a missing side, entry, stop or target, reward under 1.5x, or price too far from entry | Intended. Rejected calls are logged with reasons to `signal-bot/rejects.jsonl` and shown in the hub panel (T3); the gate now judges reward/risk on TP2 (or the only target) |

The first two fixes are in the applied `agentsplan/fix-missed-signals.patch`; do not apply it again.

## 3. Agents

Telegram **bots** send messages and buttons. **Reading** groups stays with your existing Telethon user session, because a bot only sees chats it has been added to.

| Agent | Token | Job | May trade? |
|---|---|---|---|
| Listener (existing `signal-bot`) | User session | Read groups, parse, gate | No |
| Signals | `TG_SIGNALS_TOKEN` | Score and alert | No |
| Trade (optional card sender) | `TG_TRADE_TOKEN` | Cards with Approve, Edit, Reject, Trail and engine sizing | Only by approving a plan |
| Ops | `TG_OPS_TOKEN` | `/status`, `/kill`, `/review`, `/weekly`, failure alerts | Only to stop |
| Reminders (T6) | `TG_REMINDERS_TOKEN` | Event reminders from the reminder service | No |
| Reports / Arbitrage (optional) | `TG_REPORTS_TOKEN` / `TG_ARB_TOKEN` | Supervisor, weekly review, AI opinions, shadow arbitrage | No |

```
Scanner, patterns, TA ----\
                           > hub -> Signals agent -> alerts
Telegram listener (T2) ---/

App plans -> Trade agent -> your tap -> app -> Rust engine -> exchange
Ops agent -> status and kill
```

These are fixed programs. No AI model decides trades.

## 4. Setup

Needs Node 18+, running on the same machine as NEXUS (its API accepts local calls only).

1. In BotFather, create bots with `/newbot` for **Signals**, **Ops** and (optionally) **Trade**; give **Reports**, **Arbitrage** and **Reminders** their own tokens too if used.
2. Open each bot in Telegram and press **Start**, or it cannot message you.
3. Get your numeric Telegram user ID.
4. Copy `agents/.env.example` to `agents/.env` and fill it in. Never zip or commit it.
5. Built-in NEXUS approvals (`telegramApprovals.start()` in `server.js`) remain the card sender by default. Leave `TRADE_BOT_APPROVALS` unset; only set it to `1` if you remove `telegramApprovals.start()` so the same plan is not sent as two cards.
6. In hub settings, turn off the hub's Telegram channel, so you do not get duplicate alerts from the hub and the Signals bot.
7. Optional: set `NEXUS_EXTERNAL_REMINDER_BOT=1` on the server so the main bot does not send reminders; the Reminders bot sends them and marks them delivered.
8. Run `cd agents && npm test && npm start`.

Each token may be polled by one process only.

Note: built-in approvals include Trail; the signals bot's **Plan this trade** button creates a pending plan card through the app.

## 5. Scoring and tiers

Scoring combines context with the source/setup record. `confidence.gradeOf` grades recorded outcomes for that **source and setup** (results in R after costs):

| Grade | Rule | Points |
|---|---|---|
| A | 100+ results and lower 90% confidence bound above 0 | +55 |
| B | 30+ results with positive average | +35 |
| C | Anything less, or no history | +0 |

So a new Telegram group starts at C, not B; its own results raise or lower it. Grades are evidence, never permission: only the engine's mode and risk checks decide whether anything is sent.

| Rule | Points |
|---|---|
| Directional signal | +20 |
| Source/setup evidence grade (above) | +0 / +35 / +55 |
| Each other agreeing setup within 4 hours (up to 3); all Telegram groups count as one voice | +5 each |
| Timeframe 1h to 3h, or 4h and higher | +5 or +10 |
| Telegram call that passed the gate | +5 |
| Each opposing setup on the same or higher timeframe (up to 2) | -15 each |

| Tier | Score | Action |
|---|---|---|
| A | 70 or more | Alert at once, with **Plan this trade** button |
| B | 50 to 69 | Alert at once, with **Plan this trade** button |
| C | Under 50 | Hourly digest |
| MISSED | Expired before processing | Logged, no alert, no plan |

Every signal the agent sees is written to `agents/data/signals.jsonl`. Task T4's outcome tracker (`lib/outcomes.js`) resolves logged signals against closed candles into `agents/data/outcomes.jsonl`: market entries fill on the first candle, limit entries only if the limit price actually trades (otherwise `unfilled`, 0R, excluded from grades), tiered plans fill TP1/TP2/runner per the real split with the stop moved to fee-aware break-even after TP1 and the engine trail after TP2, and real per-side fee + slippage rates are charged on entry and every exit notional (stop first when both stop and target are touched in one candle; expiry marks to the last close). The outcome-based grade feeds the next scoring pass and Agent 3's supervisor report; unfilled signals are reported as evidence but never counted as trades, and no source is auto-promoted (manual review only after the testnet/paper acceptance). Weights are starting values and should be reviewed against resolved results.

## 6. What is wired

```
agents/
  run.js              process entry; starts all loops with safe defaults
  lib/runtime.js      bus wiring: Agent 1/1B -> 2 -> engine preview; outcomes -> 3; 4 -> 6; 7/7B/7C
  lib/outcomes.js     T4 outcome tracker + persistent store
  lib/score.js        evidence-weighted scoring
  lib/models.js       optional AI judge clients (opinions only)
  lib/arbSource.js    spot/perp price gap monitor
  lib/telegram.js     queued sends, retries, polling
  lib/nexus.js        calls the local app (signals, plans, preview, candles, reminders)
  lib/journal.js      signal log
  bots/               signals.js, trade.js, ops.js, reminders.js
  test/               agents + feature tests
```

- **Agent 1/1B → Agent 2:** hub scanner/pattern signals (with `entry/stop/targets` derived by `entryPlanner`) and Telegram calls become `signal.raw`; Agent 2 checks contracts and calls the engine's `POST /preview` through `/api/engine/agent-preview`. That path never writes the ledger or sends an order. Decisions, including rejections, are recorded on the bus.
- **Agent 3 supervisor:** `/review`, scheduled every 6 hours and sent to the Reports bot.
- **Arbitrage Agents 4/6:** spot vs perp scan every 5 minutes (disable with `AGENT_ARB_ENABLED=0`), always `shadow`; alerts go to the Arbitrage/Reports bot and never reach the perp engine path.
- **AI judges 7/7B/7C:** optional via `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY`; opinions are sent beside alerts and weekly reviews, never used to submit, approve, resize or block.
- **Signals bot:** A/B alerts + **Plan this trade** button (creates the plan through the app); C digest hourly; MISSED logged only. Owner-only callbacks.
- **Trade bot:** optional approval surface with engine sizing/warnings, Approve, Edit, Reject, Trail and price-move confirm. Disabled unless `TRADE_BOT_APPROVALS=1`.
- **Reminders bot (T6):** polls `/api/reminders/notifications`, sends Telegram reminders with its own token, persists sent IDs in `agents/data/reminders-sent.json`, and marks each delivered. The server supports `POST /api/reminders/notifications/{id}/delivered`.

Tested with fake Telegram, app and model clients. Live bots, real engine, testnet orders and restart drills still need operator acceptance.

## 7. Developer tasks

**T1. Scan every missed candle.** Done — `scan-state.json` plus missed-candle evaluation in `src/scanner.js`.
**T2. Report Telegram calls to the hub.** Done — background reporting in `signal-bot/listener.py` / `poster.py`.
**T3. Review list.** Done — `signal-bot/rejects.py`, `/api/hub/telegram-rejects`, hub panel.
**T4. Outcome tracking.** Done — `agents/lib/outcomes.js`; every logged signal including skipped/missed has a record; resolved every 10 minutes and published as `trade.outcome`.
**T5. "Plan this trade" button.** Done — A/B alerts in `agents/bots/signals.js`; owner-only callback creates a plan via `/api/plans`.
**T6. Reminders bot.** Done — `agents/bots/reminders.js` plus the delivery-ack route.

## 8. Before live money

- Engine risk defaults were hardened to 0.25% risk per trade, 2% max daily loss, 1 open trade. Confirm the running release binary was rebuilt from this code (`cargo build --release`) and its config matches.
- Approval cards show the engine's own sizing/quantity, Shadow/Paper warnings and any engine rejection; break-even includes fees; ambiguous Binance algo-order lookup errors are reported/retried rather than treated as a missing stop/order.
- Deleting a Telegram call still does not cancel an order already in the engine.
- Run `cargo test --manifest-path engine/Cargo.toml --lib`, `npm test`, the Python suites and the agents tests, then testnet drills before small live size.
- Live acceptance still requires operator Binance testnet keys, live Telegram, testnet trades and process-restart checks.

## 9. Rules

- New sources and groups start in Shadow.
- Only the owner's ID can tap buttons or send commands.
- Separate tokens. Revoke any token that leaks.
- If an agent fails, the Ops bot says so. If the whole process stops, nothing can, so run it under a process manager that restarts it.
