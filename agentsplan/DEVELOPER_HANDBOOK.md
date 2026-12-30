# NEXUS agents: developer handbook

## 1. Goal

No signal is lost silently. The strongest ones reach the owner quickly, through separate Telegram bots, and nothing trades without the engine's risk checks.

"Strong" means it scores well on the rules below. It does not mean it will make money.

## 2. Why signals are being missed

| Cause | Status |
|---|---|
| The hub's 30-minute cooldown was per source and coin, so one 1h signal blocked 15m and 4h signals, even opposite ones | Reproduced. Fixed in the patch |
| After a restart the scanner fetched only 3 candles onto an old cache, leaving a hole that distorts indicators | Found in code. Fixed in the patch |
| The scanner checks only the newest closed candle, so a signal during an outage is never seen | Open (task T1) |
| Telegram calls go to the engine, not the hub, so they are not alerted with the rest | Open (task T2) |
| The Telegram gate rejects calls with a missing side, entry, stop or target, reward under 1.5x, or price too far from entry | Intended. Rejections need a review list (task T3) |

Apply the patch from the repository root:

```
git apply fix-missed-signals.patch
```

## 3. Agents

Telegram **bots** send messages and buttons. **Reading** groups stays with your existing Telethon user session, because a bot only sees chats it has been added to.

| Agent | Token | Job | May trade? |
|---|---|---|---|
| Listener (existing `signal-bot`) | User session | Read groups, parse, gate | No |
| Signals | `TG_SIGNALS_TOKEN` | Score and alert | No |
| Trade | `TG_TRADE_TOKEN` | Cards with Approve and Reject | Only by approving a plan |
| Ops | `TG_OPS_TOKEN` | `/status`, `/kill`, failure alerts | Only to stop |
| Reminders (later, task T6) | Own token | Event reminders | No |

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

1. In BotFather, create three bots with `/newbot`.
2. Open each bot in Telegram and press **Start**, or it cannot message you.
3. Get your numeric Telegram user ID.
4. Copy `agents/.env.example` to `agents/.env` and fill it in. Never zip or commit it.
5. In `server.js`, remove `telegramApprovals.start()`, so you do not get two sets of cards.
6. In hub settings, turn off the hub's Telegram channel, so you do not get duplicate alerts.
7. Run `cd agents && npm test && npm start`.

Each token may be polled by one process only.

## 5. Scoring and tiers

| Rule | Points |
|---|---|
| Any directional signal | 40 |
| Each other agreeing setup within 4 hours (up to 3) | +10 |
| 1h to 3h timeframe, or 4h and higher | +10 or +15 |
| Telegram call that passed the gate | +10 |
| Each opposing setup on the same or higher timeframe (up to 2) | -20 |

| Tier | Score | Action |
|---|---|---|
| A | 70 or more | Alert at once |
| B | 50 to 69 | Alert at once |
| C | Under 50 | Hourly digest |
| MISSED | Expired before processing | Logged |

A and B differ only by label for now. All weights are **starting guesses**. Every signal the agent sees is written to `agents/data/signals.jsonl`. Task T4 adds each outcome (target or stop first, result in R after fees). Once a setup or group has about 100 resolved signals, set its score from those results.

## 6. Scaffold

```
agents/
  run.js           starts the agents
  lib/telegram.js  queued sends, retries, polling
  lib/nexus.js     calls the local app
  lib/journal.js   signal log
  lib/score.js     scoring
  bots/            signals.js, trade.js, ops.js
  test/            5 tests
```

Tested with fake Telegram and app clients only. It has not been run against real bots or your running app.

## 7. Developer tasks, in order

**T1. Scan every missed candle.** Store the last scanned candle time per coin and timeframe, then evaluate each closed candle after it. Old ones are logged as MISSED, not traded.
*Done when:* stopping the app for an hour and restarting lists the signals from that hour.

**T2. Report Telegram calls to the hub** from `signal-bot/listener.py`, without blocking the listener:

```python
import json, urllib.request

def report_to_hub(sig_id, chat_id, pair, side, price, base="http://127.0.0.1:3000"):
    body = {"id": f"telegram:{sig_id}", "type": "signal", "source": f"telegram:{chat_id}",
            "symbol": pair.replace("/", ""), "side": side, "price": str(price)}
    req = urllib.request.Request(f"{base}/api/hub/publish", data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "X-Nexus-Settings": "1"})
    with urllib.request.urlopen(req, timeout=5) as res:
        return json.load(res)
```

This snippet is untested. Call it with `asyncio.to_thread` and retry failures.
*Done when:* a test group message produces one alert.

**T3. Review list.** Show every rejected Telegram call with its reason, so you can see whether the gate is too strict.

**T4. Outcome tracking** for every logged signal, including ones you skip.

**T5. "Plan this trade" button** on A and B alerts, which creates a plan card in the app.

**T6. Reminders bot:** send the existing reminder service's messages with their own token.

## 8. Fix before live money

- The card's quantity and risk can differ from the order, because the engine sizes it with its own settings. Set the engine to 0.25% risk, 2% daily loss and 1 open trade.
- Break-even ignores fees.
- In `engine/src/venue/binance.rs`, a failed algo order lookup is treated as a missing order.
- Deleting a Telegram call does not cancel an order already in the engine.
- Run `cargo test` and the testnet drills.

## 9. Rules

- New sources and groups start in Shadow.
- Only the owner's ID can tap buttons or send commands.
- Separate tokens. Revoke any token that leaks.
- If an agent fails, the Ops bot says so. If the whole process stops, nothing can, so run it under a process manager that restarts it.
