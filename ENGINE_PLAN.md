# NEXUS unified engine: review of what exists, and the build plan

Reviewed from nexus-lab.zip. All 149 existing automated tests pass (Node 22). I could not test anything against Telegram or Binance from my sandbox, so everything below that touches the network is untested by me.

---

## 0. Do this first: your zip contains live credentials

The zip includes `signal-bot/reader.session` (a logged-in Telegram session for your personal reader account), `signal-bot/config.yaml` (api_id, api_hash, a bot token, a chat id, 48 group names), `signals.db` (1,381 stored group messages) and `data/users.json` (user records). I only looked at key names and row counts, not at the secret values.
Anyone who gets that session file can read that Telegram account, including its private chats.
1. In Telegram: Settings, Devices, end the session used by the signal bot. Log in again for the bot afterwards.
2. In BotFather: revoke and regenerate the bot token. Put the new one in environment variables, not in the folder.
3. Never share or commit the folder again. Add `*.session`, `config.yaml`, `config.json`, `.env`, `data/` and `*.db` to a `.gitignore`, and keep secrets outside the project.
4. Use a Binance API key with trading allowed but withdrawals disabled, restricted to your machine's IP address.

---

## 1. What you have today (what I found)

Three separate systems that do not share a signal format:

| System | Where | What it does | Problem |
|---|---|---|---|
| Strategy Lab | `lab/`, `src/lab*.js` | Backtests, sweeps, walk-forward, pass mark, paper trading, guarded live orders (`lab/live.js`, Binance perps) | Only runs strategies. Cannot execute a Telegram call. |
| JS signal engine | `src/signalEngine/` | Reads a few channels (teleproto), parses, Approve/Reject buttons, outcome tracking, breakeven logic, an indicator-based signal source | Hands approved signals to `bridge.py` / TonyBot, which is not in the zip, so nobody can audit the last step before real money. Its indicator signal source is not one of your validated strategies. |
| Python signal-bot | `signal-bot/` | Reads 48 groups (Telethon), filters, OCR, parser, multi-group consensus, alerts | Separate parser, separate database, separate alert path. Duplicates the JS engine. |

Specific facts that shape the plan:
- **The Telegram stream is mostly noise.** In about 6 days the bot saw 1,381 messages: 616 chatter, 255 profit-brag posts, 199 updates, 109 spam, and 151 "signals". Only 50 of those 151 have a side, an entry, targets and a stop; 52 have no stop at all. Top pairs are tiny coins (AT, EVAA, TAG, WOO, BTW, FIGHT, BABY). Many of these may not be Binance perpetuals, or are too illiquid to trade at size.
- **No signal has ever been scored.** All 151 rows are still status "new". Nobody knows which groups, if any, make money.
- **Breakeven logic never moves a real stop** (`exitManager.js` only updates a database row and sends a message).
- **Two execution paths.** `lab/live.js` is well built (testnet default, dry-run first, typed confirmation, exchange-side stop on every entry, daily-loss halt, kill file, repeat-proof order ids, write-ahead ledger), but it only acts on paper-account signals from strategies.
- **The Lab's paper and backtest share one simulator** (`engine.simulate`), which is exactly the right foundation.

---

## 2. Target design: one engine, one signal format

```
  SOURCES (adapters)                    ONE ENGINE                         OUTPUTS

  Strategy Runner  --\                                              /--> Shadow tracker (no money)
   (Lab strategies,    \                                           /
    paper signals)      \--> Signal ---> Filter ---> Risk engine --+--> Paper account
                        /    store        & score    (one gate)    \
  Telegram reader  ----/    (SQLite,                                \--> Executor (Binance, guarded)
   (Python bot,             one table,                                      |
    posts to engine)        one state                                       v
                            machine)                              Position manager (stops, partials,
  External strategy repos --/                                      reconcile with exchange)

        All outcomes flow back into: Source scorecards ---> Autonomy level of each source
        Strategy lifecycle, decay monitor, daily report, dashboard "Engine" tab, kill switch
```

### 2.1 The Signal record (single table for everything)
Fields: id, source type (strategy, telegram, external), source id (strategy name plus version, or group id), pair, side, entry (market, limit or zone), stop, targets, suggested leverage, timeframe, created at, expires at, raw reference (message id or candle time), source score, status.
Status flow: received, filtered, risk-passed, awaiting approval, approved, submitted, open, closed, plus rejected, expired, failed. Every transition is written to an audit log with a reason.

### 2.2 Autonomy levels, per source (the key safety idea)
Every source (each strategy version and each Telegram group) sits at exactly one level and moves up only on evidence:
1. **Shadow:** signals are tracked to their outcome using candles, never traded.
2. **Paper:** simulated account.
3. **Approve-each:** real order on testnet or tiny size, you tap Approve in Telegram.
4. **Auto-small:** real orders without a tap, hard small caps.
5. **Auto-normal:** normal size.
New sources start at Shadow. Promotion needs the gate in section 4. Any breach (daily loss, drawdown beyond the backtest's 95th percentile, rolling expectancy turning negative) demotes automatically.

### 2.3 Telegram: keep Python for reading, make the engine the single place for logic
- Keep the Python bot's Telethon reader, OCR, filters and 48-group setup (it is the one actually running).
- Stop it from sending its own alerts. Instead it posts normalized signals to the engine over localhost with a shared secret. Remove the duplicate teleproto reader in the JS engine once this works.
- Use one parser. The 1,381 stored messages are a ready-made test set: label a sample by hand once, then every parser change is checked against it.
- Add pair validity checks before anything else: does this symbol exist as a Binance USDT-M perpetual, what is its 24-hour volume, is the price still near the entry zone.

### 2.4 Strategies become a source like any other
The Lab's paper account already produces pending orders (side, stop, target, bar time). A small adapter converts each into a Signal. Replace the indicator-confluence source (`taSignalSource.js`) with real Lab strategies, so every automated trade comes from something that passed your pass mark.

### 2.5 Risk engine: one gate, no bypass
Nothing reaches the executor without passing it. Reuse what exists (`sizing.js`, cooldown and streak pause, `live.js` limits) and add:
- risk per trade as a percent of equity, sized from the stop distance (not a fixed dollar stake)
- maximum open positions, plus a cap on same-direction positions (crypto coins move together)
- maximum total exposure and leverage cap
- required stop, minimum reward-to-risk, signal expiry, price-moved-too-far check
- liquidity and spread check, symbol must be tradable
- daily loss halt and a weekly drawdown halt, global kill switch

### 2.6 Executor and position manager
- Generalise `lab/live.js` so it accepts any approved Signal, not only paper pending orders.
- Drop the dependency on the external `bridge.py` / TonyBot unless you want to keep it as a plug-in.
- Make breakeven, trailing and partial targets amend the REAL exchange stop order.
- Add a reconcile loop (every minute and on startup): compare the ledger with the exchange's open positions and orders, and repair or halt on any mismatch.
- Keep: testnet default, dry-run before live, exchange-side stop on every entry, deterministic order ids, write-ahead ledger.

### 2.7 Scorecards (what makes Telegram safe to use at all)
Track every signal to its outcome, executed or not, using candle data (`outcomeResolver.js` already does this for executed trades; extend it to shadow signals). Per source report: signals, resolved, win rate, average win and loss, expectancy after costs, profit factor, t-statistic, worst drawdown, how often the signal was too late to fill. Show a minimum-sample warning until there are enough resolved signals.

---

## 3. Strategy maintenance and creation (the lifecycle)

States: draft, backtested, validated (pass mark), walk-forward, final test (once), paper, live-small, live, retired.
- **Registry:** each strategy has an id, version, frozen rules file and a status. Rule changes after seeing results create a NEW version that starts again at draft (this is the protocol you already follow).
- **Nightly jobs (replaces your manual daily report):** refresh candle data, re-run the live strategies' backtests, compare paper and live results to the backtest, produce the daily HTML report automatically, flag decay.
- **Decay monitor:** demote a strategy when its drawdown exceeds the backtest's 95th percentile, or its rolling expectancy turns negative over a set number of trades.
- **Trials ledger:** count every strategy tested. The more you try, the higher the bar (for example t-statistic 3 instead of 2 once you have tried 8 or more), because some will pass by luck.
- **Creation paths:** visual builder, Python files, outside repos (drop a zip, automatic compatibility screen, then the same pipeline), and AI-assisted drafts. Each new idea must come with a written hypothesis and pass criteria before its first run.
- **Static checks on upload:** look-ahead guard, empty-table safety (the crash you just hit), unsupported callbacks, imports.

---

## 4. Promotion gates (write these before building)
- Shadow to Paper: at least 100 resolved signals (Telegram groups) or the full Stage A pass mark plus unseen-period profit (strategies); positive expectancy after costs.
- Paper to Approve-each: at least 4 weeks paper, results within the backtest's expected range, drawdown inside limit.
- Approve-each to Auto-small: at least 30 live-small trades with slippage in line with the assumption; no halt events.
- Auto-small to Auto-normal: at least 3 months, profit after real costs, drawdown within limit.
- Telegram groups never skip Shadow. Treat a group as unproven until its scorecard says otherwise.

---

## 5. Build phases

| Phase | What | Done when |
|---|---|---|
| 0 | Security cleanup (section 0), `.gitignore`, secrets into environment variables, backups of SQLite | Session revoked, token regenerated, nothing secret left in the folder |
| 1 | Unified Signal table and audit log; Python bot posts to it; strategy adapter; pair validity checks; shadow tracker and scorecards | Every signal from both sources appears in one table and gets an outcome; per-source scorecard page |
| 2 | Risk engine as the single gate; executor generalised; reconcile loop; real stop amendment; testnet end to end | Testnet run of 2 weeks with zero unreconciled positions, kill switch tested |
| 3 | Strategy registry, nightly jobs, automatic daily report, decay monitor, trials ledger | Report appears without manual export; a deliberately broken strategy gets auto-demoted |
| 4 | External repo intake, AI-assisted creation loop, funding and open-interest strategies | A repo zip goes through screening and verdicts with no manual steps |
| 5 | Auto-small on one proven strategy only | Gates in section 4 met |

Recommended first sprint: Phase 0 plus the first half of Phase 1 (Unified Signal table, strategy adapter, Python bot posting, shadow tracking). It adds no trading risk and answers the question the project cannot answer today: which of your sources actually make money.

---

## 6. Decisions I need from you
1. Language: keep Node as the engine core, with Python only for Telegram reading and strategy files? (My recommendation: yes.)
2. Exchange: Binance USDT-M only for now?
3. Risk budget: maximum risk per trade (for example 0.5% to 1% of equity), maximum daily loss, maximum open positions.
4. Approval: should every Telegram-sourced trade always need your tap, even at the highest level? (My recommendation: yes.)
5. Which Telegram groups should be included at the start? 48 is a lot to judge at once.

## 7. Limits of this review
- I read the structure and the main files, not every line of the 20,000 lines of code.
- I could not see TonyBot's `bridge.py`, so I do not know how it handles stops, sizing or failures.
- Nothing here has been run against real Telegram or Binance. Every network step needs testnet first.
- No design removes market risk. The scorecards and gates reduce the chance of trading something unproven; they cannot promise profit.
