# NEXUS engine (Rust)

The only component allowed to send orders to an exchange. Everything else
(Lab strategies, NEXUS TA, Python Telegram `signal-bot/`, manual tickets in
the dashboard) posts signals to this engine over loopback HTTP. The engine
owns the risk gate, sizing, per-source modes, the SQLite write-ahead ledger,
reconciliation, the kill switch and the Binance/OANDA venue adapters.

## Endpoints (127.0.0.1:8787, loopback bind enforced)

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | none | `{status, venue, halted}` |
| POST | `/signals` | `X-Nexus-Secret` | Submit a signal (prices as strings) |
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

### Shared secret

If `NEXUS_ENGINE_SECRET` is set, it is used. Otherwise the first start
generates a 32-byte hex secret and stores it in `data/secrets.json` under
`keys.engineSecret` with mode `0600`; the Node server reads the same file
(or the same env var). If using both processes with an env var, export the
same `NEXUS_ENGINE_SECRET` in both environments. The secret is never
returned to the browser.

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
- `risk`: `riskPct`, `maxPositionUsd`, `maxOpen`, `maxSameDirection`,
  `maxTotalExposureUsd`, `maxDailyLossPct`, `maxDrawdownPct`,
  `maxSpreadPct`, `maxPriceMovePct`, `maxLeverage`
- `modes`: per-source starting modes (`shadow`, `paper`, `approve_each`,
  `auto_small`, `auto`; wildcard keys like `telegram:*` / `strategy:*`
  supported). Unset sources: Telegram/first-seen strategies start in
  `shadow`, `manual` starts in `auto`.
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
