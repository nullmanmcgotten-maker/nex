# NEXUS Strategy Lab

Freqtrade-style backtesting inside NEXUS. Runs on your own PC only (loopback), because it executes your Python.

## Start
    npm install   (once)
    pip install pandas numpy      (only needed for .py strategies)
    node server.js                -> open http://localhost:3000 -> Trade & Signals -> Strategy Lab
Windows: Python is found via `py -3`; override with NEXUS_PYTHON. Data lives in ./data/lab (override: NEXUS_DATA).

## Flow
1. Data: choose exchange (Binance / Bybit / Hyperliquid), market, pairs, timeframes, history length -> Download.
   Re-downloading only fetches what is missing. Gaps are flagged.
2. Strategies: drop many .py files, a .zip of them, or exported visual .json at once. Or build one visually (nothing is saved as .py).
   Python formats: Freqtrade IStrategy class (populate_indicators / populate_entry_trend / populate_exit_trend, @informative)
   or the simple format (see lab/examples/ema_cross_simple.py).
3. Test setup: pick strategies x pairs, capital, stake, leverage, fees, slippage, funding, date range.
4. Results: leaderboard, equity curves, per-strategy win/loss, per-month trades and P&L, drawdown, per-pair, trade list (CSV).

## How it simulates
Signal on candle i fills at the open of candle i+1. Fees and slippage per side, perp funding, leverage with liquidation, shorts,
stoploss / take-profit / ROI table / trailing / time exit. Gaps fill at the open; stops are checked before targets inside a candle.
Lookahead guard re-runs signals on truncated data; strategies that peek are graded "invalid".
Validation: 30% unseen-data split, doubled fees/slippage, 1000-run trade shuffle, minimum trade count, profit factor.

## Limits (be aware)
- Freqtrade per-trade callbacks (custom_stoploss, custom_exit, ...) are not simulated; you get a warning.
- Candle data cannot show what happened inside a candle beyond the stop-first rule.
- A good backtest is not a guarantee. Trust the unseen-data column and the robustness tests more than the headline return.
- Paper trading / live execution are not part of this release.

---

# v3 additions

**Tabs ⑤ Sweeps and ⑥ Paper & Live; pass mark, walk-forward and Stage B in ③/④.**

- **Funding / open interest in Python:** strategies get `funding_rate` and `open_interest` columns (no lookahead; OI becomes visible one OI period after its timestamp). Binance keeps only ~30 days of OI history, Bybit much more. See `lab/examples/s5_funding_fade.py` and `s7_oi_divergence.py` (S7 uses a fixed 3% stop instead of ATR).
- **Ranking (S4) and carry (S6):** add them from the form at the top of ② Strategies. S4 sizes each leg as a % of equity (default 10%) because it has no stop.
- **Pass mark:** your Stage A rule is the default (300 trades, net R > 0, t ≥ 2, 3 of 5 years positive, max 10% drawdown in any year). Editable in ③. Results show every check and a per-year table.
- **Stage B:** most recent year, runs only if Stage A passes, and only once per strategy version (ledger in `<data>/stageb-ledger.json`).
- **Walk-forward:** rolling train/test windows; shows how many test windows were profitable.
- **Sweeps:** vary up to 3 settings (max 150 cells); in-sample vs held-back results, plateau check and an overfit verdict.
- **Paper trading:** follows live candles with the backtest engine (Python and visual strategies). Fresh setups also appear in Trade Signals under "From your Strategy Lab".
- **Real orders (off by default):** Binance USDⓈ-M only. Dry-run works without keys. Real orders need `NEXUS_LIVE=1`, `NEXUS_BINANCE_KEY`, `NEXUS_BINANCE_SECRET` in the server environment; testnet unless `NEXUS_LIVE_NET=mainnet`. Typed confirmation, per-position cap, max open positions, daily-loss halt, exchange-side stop on every entry, kill switch (button or a file named `KILL` in `<data>/live/`). Tested against mocks only: run it on testnet in dry-run first.
