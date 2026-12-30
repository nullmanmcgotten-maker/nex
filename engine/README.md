# NEXUS engine (Rust)

The only component allowed to send orders to an exchange. Everything else
(Lab strategies, NEXUS TA, Python Telegram `signal-bot/`, manual tickets in
the dashboard) posts signals to this engine over loopback HTTP. The engine
owns the risk gate, sizing, per-source modes, the SQLite write-ahead ledger,
reconciliation, the kill switch and the Binance/OANDA venue adapters.

## Signal flow and where automatic trading happens

Automatic trading happens **only in this engine**, in `Engine::submit_signal`
→ `Engine::send_approved_locked` (`src/executor.rs`), when the source's
resolved mode is `auto_small` or `auto` (or a manual ticket, which defaults to
`auto`). `shadow` and `paper` never send orders; `approve_each` waits for an
operator `POST /approve/{id}`, which re-runs the risk gate and then sends.

1. A source posts a signal to `POST /signals` (or sets `mode` in
   `data/engine/config.json` for startup defaults).
   - Lab paper strategies: Node scheduler every 30 s bridges pending entries as
     `source: "strategy:<id>"` (`lab/api.js` → `src/engineBridge.js`).
   - NEXUS TA proposals: `source: "nexus-ta"` via the same bridge.
   - Telegram: `signal-bot/` posts gated setups as `source: "telegram:<group>"`.
   - Manual ticket: dashboard → Node `/api/engine/signal` → engine with the
     dedicated manual key, `source: "manual"`.
2. `resolve_mode` (`src/modes.rs`) picks the mode: stored ledger override →
   config `modes` rule (exact, `prefix*`, or `family:*`) → default (`shadow`,
   except `manual` → `auto`).
3. The mode is applied in `submit_signal_locked`:

| Mode | Behaviour |
| --- | --- |
| `shadow` | Recorded as `SHADOW`; no order. |
| `paper` | Recorded as `PAPER`; no order. |
| `approve_each` | Runs the risk gate, stops at `RECEIVED`/`awaiting_approval`; operator approval re-checks the risk gate and sends. Manual tickets skip this queue. |
| `auto_small` | Risk gate + automatic entry with tightened caps from `RiskConfig::small(auto_small_factor)`. |
| `auto` | Risk gate + automatic entry at configured caps. |

4. When sending: ledger `RECEIVED` → `APPROVED` → `SENDING` (written before
   the network call) → venue `place_entry` → `FILLED` or `UNKNOWN` or
   `FAILED` → `PROTECTED` (stop/target placed) → `CLOSED` (stop/target fill,
   manual close, or kill). A shared `trade_lock` serialises the risk check and
   entry send so concurrent signals cannot both pass the limits. If the stop
   cannot be placed the engine immediately closes the position; the reconciler
   retries while the ledger row remains `FILLED`.
5. Background loops in `src/main.rs`: the reconciler (`reconcile_interval_ms`,
   default 5 s) resolves pending/unknown entries, expires unfilled limits,
   protects fills, re-checks protected stops/targets, cancels siblings on a
   fill, and retries failed closes while halted. The risk watcher
   (`risk_interval_ms`, default 5 s) trips the kill switch on daily-loss or
   drawdown breach and auto-demotes modes on breaches. Non-positive equity
   snapshots and malformed account responses are treated as account errors
   (ignored), not as a -100% loss.

**When does auto trading actually start?** Only after an operator promotes a
source via the dashboard (**Trade Signals → ⚙ Execution Engine → Modes**),
`POST /modes`, or config `modes`. Unset sources default to `shadow`; `manual`
defaults to `auto` but still goes through the full risk gate (it only skips
the approval queue). The engine auto-demotes on breaches, but promotion is
manual today — `modes::maybe_promote` has qualification rules in code but is
not wired to a scheduler. `src/main.rs` starts the reconciler and risk watcher
timers; the Node server starts the Lab paper scheduler.

## Endpoints (127.0.0.1:8787, loopback bind enforced)

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | none | `{status, venue, halted}` |
| POST | `/signals` | `X-Nexus-Secret` (non-manual) or `X-Nexus-Manual-Secret` (`source: "manual"`) | Submit a signal (prices as strings) |
| POST | `/approve/{id}` | `X-Nexus-Secret` | Approve a signal awaiting approval |
| GET | `/status` | `X-Nexus-Secret` | Halted flag, open positions, awaiting approval, ledger rows, modes, audit |
| POST | `/kill` | `X-Nexus-Secret` | Cancel working orders, close positions, halt |
| GET/POST | `/modes` | `X-Nexus-Secret` | List / set per-source modes |

The browser never calls these directly; the Node server proxies a safe
subset under `/api/engine/*` (loopback + `X-Nexus-Settings: 1` guard) and
keeps the shared secret server-side.

## Build and run

Rust toolchain: `rustup` (stable). From the project root:

```bash
cd engine
cp engine.example.json ../data/engine/config.json   # optional; defaults are sane
cargo run --release
```

The engine reads its config from `data/engine/config.json` (override with
`NEXUS_ENGINE_CONFIG`). Data paths default under `NEXUS_DATA` (default
`data`). `venue` must be `binance-perp`, `oanda` or `fake`; note only one
venue per engine process, and the configured venue must match the signal's
`venue`.

### Shared secrets

There are two independent credentials, both server-side only:

- `keys.engineSecret` (`NEXUS_ENGINE_SECRET`): status, approvals, kill,
  modes, and signals from strategies/TA/Telegram.
- `keys.manualSecret` (`NEXUS_MANUAL_SECRET`): ONLY `source: "manual"`
  tickets. A request claiming `source: "manual"` is rejected unless it
  presents `X-Nexus-Manual-Secret`; the general engine key is not enough,
  so another service holding it cannot get automatic execution by
  pretending to be a manual order. The manual key does not authorize any
  other endpoint or non-manual source.

On first start the engine generates any missing secret with the operating
system CSPRNG (`getrandom`) as 32 random bytes hex and writes both into
`data/secrets.json` with mode `0600`; the Node server reads the same file
(or the env vars). If using env vars, export the same values for both
processes. Secrets are never returned to the browser.

### Reconciliation and safety

- The reconciler skips entries still inside the local `place_entry` call
  and waits `unknown_grace_ms` before marking a not-yet-visible order as
  failed, so a real fill is never turned into a stopless position.
- Limit entries that are unfilled or partly filled are cancelled once the
  signal expires; partly filled quantity is protected immediately.
- `FILLED` trades are retried until protected or closed. `PROTECTED` trades
  are rechecked every pass: a stop or target fill closes the ledger row and
  cancels the sibling order; a missing protection is replaced or the
  position is closed.
- `close()` never cancels protective orders before the closing order
  succeeds. A failed close (including during a kill) leaves the stop live
  and is retried by the reconciler while halted.
- The risk check and entry send for signals/approvals run under one shared
  lock, so concurrent signals cannot both pass position/exposure limits.

### Exchange credentials (server-side env only)

- Binance perps: `NEXUS_BINANCE_KEY`, `NEXUS_BINANCE_SECRET`. `mode:
  "testnet"` uses `https://testnet.binancefuture.com`; `"mainnet"` uses
  production. Conditional orders use the Algo endpoints
  (`POST /fapi/v1/algoOrder`, `triggerPrice`, `clientAlgoId`).
- OANDA forex: `NEXUS_OANDA_TOKEN`, `NEXUS_OANDA_ACCOUNT`. `mode:
  "practice"` uses `https://api-fxpractice.oanda.com`; `"live"` uses
  production.
- `venue: "fake"` with no credentials is for offline testing.

Start with testnet/practice and a tiny `maxPositionUsd` first.

## Config reference

See `engine.example.json`. Fields (camelCase aliases accepted for `risk`):

- `venue`, `mode`, `symbols`, `timeframe`, `strategy`
- `risk`: `riskPct` (default `0.25`), `maxPositionUsd`, `maxOpen` (default
  `1`), `maxSameDirection`, `maxTotalExposureUsd`, `maxDailyLossPct`
  (default `2`), `maxDrawdownPct`, `maxSpreadPct`, `maxPriceMovePct`,
  `maxLeverage`
- `feeRate` / `slippageRate`: per-side fee and slippage assumptions used for
  fee-aware break-even and trailing-stop floors (default `0.0005` each; the
  break-even stop after TP1 includes the full round trip of fees + slippage)
- `modes`: per-source starting modes (`shadow`, `paper`, `approve_each`,
  `auto_small`, `auto`; wildcard keys like `telegram:*` / `strategy:*`
  supported). Unset sources start in `shadow`; `manual` starts in `auto`
  (still risk-gated, but skips `approve_each`). `auto_small` and `auto` are
  the modes that send entries automatically; runtime overrides set through
  `POST /modes` are stored in the ledger and take precedence over config.
- `auto_small_factor`: multiplier applied to risk/size caps in `auto_small`
- `addr`, `db_path`, `kill_file`, `ws_enabled`, `ws_interval`
- `reconcile_interval_ms`, `risk_interval_ms`, `unknown_grace_ms`

## Kill switch / halt

`POST /kill` (or the dashboard button) cancels working orders, closes open
positions, writes the `KILL` file and the `halted` flag in the ledger.
While halted, every new signal is rejected. To resume: resolve anything on
the exchange, delete the `KILL` file, clear the `halted` meta flag in the
ledger (or start with a fresh ledger after checking positions), and
restart the engine.

## Tests

```bash
cd engine
cargo test
```

Covers the signal contract, risk gate ordering and sizing, modes and
demotion, write-ahead ledger/dedupe/audit, executor lifecycle (including
timeouts -> UNKNOWN -> lookup, partial fills, stop failure -> close),
reconciler/kill, Binance algo order params, OANDA payloads and the market
kline finality/backfill helpers.
