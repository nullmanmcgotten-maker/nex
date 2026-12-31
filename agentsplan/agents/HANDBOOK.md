# NEXUS agents: developer handbook

## 1. Purpose

Catch the signals worth having, explain every one that is skipped, and trade only what has earned it. No design can promise that no signal is missed or that a signal wins.

## 2. Why signals are being missed (fix first)

| Cause | Where | Fix |
|---|---|---|
| After one signal, the same source and coin is silent for 30 minutes. All scanner setups and timeframes share one source, so an opposite signal is dropped too | `src/signalHub.js`, cooldown key | Key on source, symbol, timeframe, setup and side. Let cooldown mute notifications only, never the record |
| Group calls are judged on the nearest target, which must be 1.5R | `signal-bot/gate.py` | Judge TP2, or the only target. This was in my earlier sample gate |
| Calls with no stated side, entry, stop or target are rejected | `signal-bot/gate.py` | Keep rejecting for trading, but list them in the daily report |
| Coins not on the scanner list, or with under 22 candles, give nothing | `src/scanner.js` | Show list and warm-up status in the GUI |
| Failed candle downloads are returned as an error result | `src/scanner.js` | Log them, retry, and alert after repeated failures |

Before changing thresholds, log one week of rejects with reasons and compare them with what you expected to see.

Also still open from the last review (check whether fixed since): the approval card and engine can size differently, break-even ignores fees, a failed algo order lookup reads as "no order", and the Rust code needs `cargo test` and testnet drills.

## 3. The agents

```
Agent 1  NEXUS  --\
                   >--> Agent 2 --> Rust engine --> Binance perps
Agent 1B groups --/        |
                           v
                   event log <---- Agent 3 (supervisor, learner)

Agent 4 arbitrage finder --> Agent 6 arbitrage executor (shadow)

Agent 7 AI router --> 7B (perps) and 7C (arbitrage): opinions to YOU
```

| Agent | Job | Reads | Writes | Must never |
|---|---|---|---|---|
| 1 Signal man | NEXUS scanner, patterns, bias | candles | `signal.raw` | order |
| 1B Group signals | Telegram calls after parsing | listener | `signal.raw` | pass raw text on |
| 2 Processor and executor | check, grade, submit perps | `signal.raw` | `signal.decision`, `trade.outcome` | hold the manual key |
| 3 Supervisor and learner | rejects, results, proposals | log | `supervisor.report` | change settings itself |
| 4 Arbitrage man | gaps after costs | prices | `arb.opportunity` | order |
| 6 Arbitrage executor | two-leg execution | opportunities | `arb.decision` | go live yet |
| 7 Router | call several AI models | prompts | answers | decide |
| 7B Perp judge | opinions, weekly review | signals, outcomes | `opinion` | order or block |
| 7C Arbitrage judge | opinions on gaps | opportunities | `opinion` | order or block |

There is no Agent 5; the number is left free.

## 4. Confidence

| Grade | Rule (per source and setup, results in R after costs) | Meaning |
|---|---|---|
| A | 100 or more results and the lower confidence bound is above 0 | Priority alert; manual review only (never auto-promoted by the agents) |
| B | 30 or more results with a positive average | Approve each |
| C | Anything else | Shadow |

A grade is evidence from the past, not a promise. Grades do not change the engine's mode by themselves: you do. The thresholds are starting values.

## 5. Telegram bots

Bots can only read a group they have been added to, so keep your existing user-account listener for reading groups. Use separate bots for output:

| Bot | Sends | Accepts |
|---|---|---|
| Signals | graded alerts from 1 and 1B | mute, status |
| Approvals | plan cards (built-in server approvals by default; optional Trade bot has the same actions) | Approve, Edit, Reject, Trail |
| Reminders | event reminders (optional separate token) | none |
| Arbitrage | opportunities and 7C opinions | mute |
| Reports | daily rejects, weekly review | on demand |

Each bot has its own token and only one process polling it. Accept commands from your user ID only.

## 6. What is built

- `lib/bus.js` (event log and permissions), `lib/contracts.js` (tradeable check), `lib/confidence.js`, one file per agent.
- `lib/runtime.js` wires Agents 1/1B → 2 (engine preview only, never orders) → bus, outcomes → Agent 3 supervisor, Agent 4 → Agent 6 (shadow) and optional AI judges 7/7B/7C.
- `lib/outcomes.js` resolves logged signals against closed candles into `agents/data/outcomes.jsonl`: market entries fill on the first candle, limit entries only when the limit prints (otherwise `unfilled`, 0R and excluded from grades), tiered plans use TP1/TP2/runner with fee-aware break-even and the engine trail, and fees/slippage use the real per-side rates; grades feed scoring and the supervisor.
- Bots: `signals.js` (A/B alerts + **Plan this trade**, C digest, MISSED log), `trade.js` (optional cards with engine sizing, Edit, Trail, Approve, Reject), `ops.js` (/status, /kill, /review, /weekly), `reminders.js` (separate token, persistent dedupe).
- Scanner/pattern hub records now include `entry/stop/targets` derived with `entryPlanner.js`; Telegram calls include the same levels.
- Built-in server approvals remain the default card sender; the Trade bot does not start cards unless `TRADE_BOT_APPROVALS=1` and built-in approvals are disabled.

Still not live-validated: real Telegram polling, real engine preview/orders, live AI keys and two-leg arbitrage. These need operator testnet drills. Tested with fake clients in `npm test`.

Signal fields: `symbol, side, entry, stop, targets[], expiresAt, timeframe, setup, candleTime`.
Outcome fields: `id, source, setup, r, exit`.

## 7. Build order

| Step | Work | Done when |
|---|---|---|
| 1 | Fix section 2 | A week of logs shows a reason for every skipped signal |
| 2 | Connect Agents 1, 1B, 2 in shadow. Map `engine.submit` to the existing engine bridge and keep source modes there | Each signal has one decision record |
| 3 | Outcomes and Agent 3 | Grades appear from real shadow results |
| 4 | Telegram bots | Approval works once per card, owner only |
| 5 | Agents 7, 7B | Weekly review arrives; a dead model changes nothing |
| 6 | Agent 4, then 6 and 7C in shadow | Weeks of net-of-cost results |
| 7 | Small live size for proven sources | Engine limits and kill switch tested |

## 8. Rules for the developer

1. Only the engine places orders.
2. AI opinions are shown beside a card. They never submit, approve or resize.
3. Treat group messages and model replies as untrusted data.
4. The learner proposes; the owner approves.
5. Arbitrage carries two-leg risk: one side can fill and the other fail. Live needs a second venue or a Binance spot connection, and an unwind rule.
6. No keys or session files in git or zips. No withdrawal permission on exchange keys.
