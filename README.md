# NEXUS

Local trading stack for the NEXUS dashboard: Strategy Lab, NEXUS TA, a Python
Telegram signal-bot, and a Rust execution engine that is the **only component
allowed to place orders** on Binance USDⓈ-M perps or OANDA forex.

- **Dashboard + Node server** (`server.js`, `src/`, `lab/`, `index.html`)
  scores signals, runs paper strategies, and proxies the engine API.
- **Rust engine** (`engine/`) owns the risk gate, sizing, per-source modes,
  the SQLite write-ahead ledger, reconciliation, stop/target protection, the
  kill switch and the exchange adapters.
- **Python signal-bot** (`signal-bot/`) reads Telegram, parses/gates setups,
  tracks them in shadow and posts tradeable signals to the engine.

All exchange credentials and engine secrets stay server-side. The engine
binds `127.0.0.1:8787` only; the browser only talks to the Node server.

## Architecture

```
signal sources                         one gate              one executor
Lab paper strategies ─┐
NEXUS TA scanner ──────┼─► Node server :3123 ─┐                ┌─► engine (Rust) ─► Binance perps
manual ticket ─────────┘   (bridge + proxy)   ├─► POST /signals┤   risk gate, ledger,  or OANDA forex
Telegram groups ──► signal-bot (Python) ──────┘                 │   reconciler, modes,
                    Telethon + gate + shadow                     │   kill switch
                                                                 └─ SQLite ledger
```

## Where automatic trading happens

Automatic execution happens **only inside the Rust engine**. No other process
has exchange API calls or order endpoints.

The path for every signal is:

1. **Source posts a signal to the engine** (`POST /signals`, JSON with string
   prices, a stop, and an expiry):
   - **Lab paper strategies** — the Node scheduler calls `paper.schedulerPass()`
     every 30 s and bridges fresh pending entries through
     `src/engineBridge.js` as `source: "strategy:<strategyId>"` (limit entry,
     stop, expiry). See `lab/api.js`.
   - **NEXUS TA** — `src/signalEngine/taSignalSource.js` proposals are bridged
     by `engineBridge.pushTaSignal()` as `source: "nexus-ta"` when the scanner
     is enabled in `config.json`.
   - **Telegram** — `signal-bot/listener.py` gates setups and
     `signal-bot/poster.py` posts them with `X-Nexus-Secret` as
     `source: "telegram:<group>"`. Groups start in Shadow.
   - **Manual tickets** — the dashboard form calls `POST /api/engine/signal`,
     and the Node proxy submits with the dedicated manual key as
     `source: "manual"`.
2. **The engine resolves the source's mode** (`engine/src/modes.rs`):
   stored ledger override → config `modes` rule (wildcards supported) →
   default (`shadow` for most sources, `auto` for `manual`).
3. **`Engine::submit_signal`** (`engine/src/executor.rs`) applies the mode:

| Mode | What happens on a new signal |
| --- | --- |
| `shadow` | Recorded and scored; **no order**. |
| `paper` | Recorded as simulated; **no order**. |
| `approve_each` | Risk gate runs, then waits in the dashboard for operator approval. `POST /approve/{id}` re-runs the risk gate before sending. Manual tickets skip this queue. |
| `auto_small` | Risk gate runs and the entry is sent automatically, with tighter risk/position/exposure caps (`auto_small_factor`, default `0.25`). |
| `auto` | Risk gate runs and the entry is sent automatically at normal caps. |

The engine's testnet defaults are 1% risk, $50 max position, 3x leverage,
3% daily loss, one open position, isolated margin, and built-in funding /
open-interest / liquidity checks on scanner plans (`AUTOTRADE=cards` or
`auto`; off by default).

4. **For `auto_small` / `auto` (and approved `approve_each`)** the engine:
   writes `SENDING` to SQLite first, calls `venue.place_entry()` in the
   Binance/OANDA adapter, records the fill or `UNKNOWN`, then places the
   stop and optional take-profit via `protect()`. A shared async lock spans
   the risk check and entry send so two signals cannot both pass the limits.

**Default state is safe:** sources not listed in config or stored modes start
in `shadow`; `manual` starts in `auto`, skips the approval queue, and still
always goes through the full risk gate. The example engine config sets
`strategy:*` to `paper` and `telegram:*`/`nexus-ta` to `shadow`, so a fresh
install does not auto-trade until you change a source's mode.

### How to turn auto trading on for a source

Use the dashboard: **Trade Signals → ⚙ Execution Engine → Modes**, pick a
source (for example `strategy:my_strategy`, `nexus-ta`, or
`telegram:<group id>`) and set `auto_small` or `auto`. The Node route
`POST /api/engine/modes` forwards to the engine's `POST /modes`, which
persists the override in the ledger database. You can also pre-seed `modes`
in `data/engine/config.json` (see `engine/engine.example.json`).

Mode changes today are **operator-driven**: the engine auto-demotes a source
one step on a daily-loss/drawdown breach or kill, but nothing automatically
promotes a source (the qualification helper in `modes.rs` is not wired to a
scheduler). Verify in `engine/src/modes.rs` if you want to automate promotion.

### Where signals go after the entry

- The engine's reconciler runs on its own timer (default 5 s,
  `reconcile_interval_ms`) in `engine/src/reconcile.rs`:
  skips in-flight sends and waits `unknown_grace_ms` before declaring a
  missing order failed; looks up `SENDING`/`UNKNOWN` entries; cancels
  expired or partially filled limit entries and protects what filled;
  re-checks `PROTECTED` trades and closes/cancels when a stop or target
  fills or a protective order goes missing; retries closes while halted.
- The risk watcher (default 5 s) checks daily loss/drawdown, trips the kill
  switch on a breach, and demotes modes. Non-positive or unparseable equity
  snapshots are ignored as account errors, not treated as a -100% loss.
  `POST /kill` cancels working orders, closes open positions and writes the
  KILL file.
- Exchange adapters are `engine/src/venue/binance.rs` (perps; conditional
  orders use `/fapi/v1/algoOrder`) and `engine/src/venue/oanda.rs` (forex).
  `venue: "fake"` is an offline simulator used by tests and smoke runs.

## Safety rules

- **Risk gate always runs** in fixed order: halt/KILL → expiry/price drift →
  stop/target side → daily loss/drawdown → open/same-direction/exposure caps
  → tradability/spread → position sizing, step rounding, minimum size and
  leverage cap. See `engine/src/risk.rs`.
- **Two server-side engine credentials** (`data/secrets.json`, mode `0600`,
  generated with the OS CSPRNG on first start):
  - `keys.engineSecret` (`X-Nexus-Secret`) — status, approvals, kill, modes
    and non-manual signals.
  - `keys.manualSecret` (`X-Nexus-Manual-Secret`) — only `source: "manual"`
    tickets, so another service holding the general key cannot get automatic
    execution by claiming to be manual.
- **Loopback only** — engine binds `127.0.0.1:8787`; Node engine routes are
  loopback-only, reject proxy headers/cross-site origins, and require
  `X-Nexus-Settings: 1` for state changes.
- **No secret reaches the browser**, logs, or error messages.

## Quick start

```bash
# 1. Rust engine (testnet/practice defaults)
cd engine && cargo build --release
cp engine.example.json ../data/engine/config.json   # optional
cd .. && ./engine/target/release/nexus-engine        # 127.0.0.1:8787

# 2. Node dashboard (proxies /api/engine/*, bridges Lab + NEXUS TA)
PORT=3123 node server.js                              # http://localhost:3123

# 2b. Optional four-agent Telegram mode (suppresses built-in card/alert senders)
# AUTOTRADE=cards sends scanner/pattern cards; the owner's /auto on in the
# Executor chat then promotes them to auto-approval once the engine mode is auto/auto_small.
NEXUS_FOUR_AGENTS=1 AUTOTRADE=cards PORT=3123 node server.js
# In another terminal, configure agentsplan/agents/.env (see .env.example)
cd agentsplan/agents && npm start

# 3. Optional Python Telegram signal-bot
cd signal-bot
python3 -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt
cp config.example.json config.json                    # edit apiId/apiHash/groups
python3 listener.py
```

Before using real money, start with `venue: "fake"` or Binance
`mode: "testnet"` / OANDA `mode: "practice"` and tiny `maxPositionUsd`.
Full setup, credential tables and key sources are in
[SETUP.md](SETUP.md). Engine endpoints, config reference and mode semantics
are in [engine/README.md](engine/README.md). Telegram reader details are in
[signal-bot/README.md](signal-bot/README.md).

## Repository layout

| Path | Owns |
| --- | --- |
| `engine/` | Rust risk gate, executor, SQLite ledger, reconciler, kill switch, Binance/OANDA adapters, HTTP API |
| `src/engineClient.js`, `src/engineRoutes.js`, `src/enginePanel.js` | Node-side secret handling/proxy and the dashboard Execution Engine panel |
| `src/engineBridge.js`, `lab/` | Strategy Lab paper engine + signal bridge to the engine |
| `src/signalEngine/` | Legacy read-only signals feed, NEXUS TA scanner, outcome resolver |
| `signal-bot/` | Python Telegram reader/parser/gate/poster |
| `agentsplan/agents/` | Four Telegram agents (Signal Man, Executor, Supervisor, Arbitrage Man) + shared-record clients |
| `agentsplan/NEXUS_AUTOTRADE_HANDOFF.md` | Four-agent setup, handoff notes and testnet drill checklist |
| `SETUP.md` | Full local setup, data sources, credentials, tests |

## Tests

```bash
# Rust engine (unit/regression tests)
cd engine && cargo test

# Node dashboard/server (includes engine client + routes, shared record store/routes)
npm test

# Four Telegram agents
cd agentsplan/agents && npm test && cd ../..

# Python signal-bot (stdlib only)
python3 -m unittest discover -s signal-bot -p 'test_*.py'
```
