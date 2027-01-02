//! Engine configuration. A config file picks venue, mode, symbols, timeframe, strategy,
//! risk limits and per-source modes. API keys stay in environment variables.

use crate::modes::Mode;
use crate::risk::RiskConfig;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

fn d(v: &str) -> Decimal {
    Decimal::from_str_exact(v).unwrap()
}
fn default_venue() -> String { "binance-perp".into() }
fn default_mode() -> String { "testnet".into() }
fn default_tf() -> String { "5m".into() }
fn default_addr() -> String { "127.0.0.1:8787".into() }
fn default_kill() -> String { "data/engine/KILL".into() }
fn default_db() -> String { "data/engine/engine.db".into() }
fn default_interval() -> u64 { 5_000 }
fn small_factor() -> Decimal { d("0.25") }
fn default_fee_rate() -> Decimal { d("0.0005") }
fn default_slippage_rate() -> Decimal { d("0.0005") }
fn yes() -> bool { true }
fn ws_tf() -> String { "1m".into() }
fn no_candles() -> u32 { 0 }
fn time_stop_r() -> Decimal { d("0.5") }
fn no_bool() -> bool { false }

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EngineConfig {
    #[serde(default = "default_venue")]
    pub venue: String,
    /// "testnet" | "mainnet" for Binance, "practice" | "live" for OANDA.
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default)]
    pub symbols: Vec<String>,
    #[serde(default = "default_tf")]
    pub timeframe: String,
    #[serde(default)]
    pub strategy: String,
    #[serde(default)]
    pub risk: RiskConfig,
    /// Per-source mode overrides, e.g. {"telegram:*": "shadow", "strategy:ema@v1": "paper"}.
    #[serde(default)]
    pub modes: HashMap<String, Mode>,
    #[serde(default = "small_factor", with = "crate::signal::dec_str")]
    pub auto_small_factor: Decimal,
    /// Per-side taker fee rate used for break-even and cost-aware exits.
    #[serde(default = "default_fee_rate", alias = "feeRate", with = "crate::signal::dec_str")]
    pub fee_rate: Decimal,
    /// Per-side slippage assumption used for break-even and cost-aware exits.
    #[serde(default = "default_slippage_rate", alias = "slippageRate", with = "crate::signal::dec_str")]
    pub slippage_rate: Decimal,
    #[serde(default = "default_interval")]
    pub reconcile_interval_ms: u64,
    #[serde(default = "default_interval")]
    pub risk_interval_ms: u64,
    #[serde(default = "default_addr")]
    pub addr: String,
    #[serde(default = "default_kill")]
    pub kill_file: String,
    #[serde(default = "default_db")]
    pub db_path: String,
    /// Binance WebSocket candle stream (Phase 6 speed).
    #[serde(default = "yes")]
    pub ws_enabled: bool,
    #[serde(default = "ws_tf")]
    pub ws_interval: String,
    /// How long a re-sent signal id is considered a duplicate. O(1): primary key forever.
    #[serde(default = "default_interval")]
    pub unknown_grace_ms: u64,
    /// Time stop: close a trade that has not reached `time_stop_r` after this many
    /// candles of `timeframe`. 0 disables the time stop.
    #[serde(default = "no_candles", alias = "timeStopCandles")]
    pub time_stop_candles: u32,
    #[serde(default = "time_stop_r", alias = "timeStopR", with = "crate::signal::dec_str")]
    pub time_stop_r: Decimal,
    /// Close an open trade on the same symbol when an opposite signal arrives.
    #[serde(default = "no_bool", alias = "oppositeSignalExit")]
    pub opposite_signal_exit: bool,
    /// Run the Binance user-data `/private` stream (fills and stop triggers).
    #[serde(default = "yes")]
    pub user_stream_enabled: bool,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            venue: default_venue(),
            mode: default_mode(),
            symbols: Vec::new(),
            timeframe: default_tf(),
            strategy: String::new(),
            risk: RiskConfig::default(),
            modes: HashMap::new(),
            auto_small_factor: small_factor(),
            fee_rate: default_fee_rate(),
            slippage_rate: default_slippage_rate(),
            reconcile_interval_ms: default_interval(),
            risk_interval_ms: default_interval(),
            addr: default_addr(),
            kill_file: default_kill(),
            db_path: default_db(),
            ws_enabled: true,
            ws_interval: ws_tf(),
            unknown_grace_ms: default_interval(),
            time_stop_candles: no_candles(),
            time_stop_r: time_stop_r(),
            opposite_signal_exit: no_bool(),
            user_stream_enabled: true,
        }
    }
}

impl EngineConfig {
    pub fn load(path: &Path) -> Result<Self, String> {
        if !path.exists() {
            return Ok(Self::default());
        }
        let text = std::fs::read_to_string(path).map_err(|e| format!("read {}: {e}", path.display()))?;
        serde_json::from_str(&text).map_err(|e| format!("parse {}: {e}", path.display()))
    }

    pub fn venue_matches(&self, signal_venue: &str) -> bool {
        self.venue == signal_venue
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_config_shape_parses_with_string_prices_and_aliases() {
        let cfg: EngineConfig = serde_json::from_str(r#"{
            "venue": "binance-perp",
            "mode": "testnet",
            "symbols": ["BTCUSDT"],
            "timeframe": "5m",
            "strategy": "ema_cross@v1",
            "risk": { "riskPct": "0.5", "maxPositionUsd": "100", "maxOpen": 3, "maxDailyLossPct": "3", "leverage": "2" },
            "modes": { "telegram:*": "shadow", "strategy:ema_cross@v1": "paper" }
        }"#).unwrap();
        assert_eq!(cfg.venue, "binance-perp");
        assert_eq!(cfg.risk.risk_pct, d("0.5"));
        assert_eq!(cfg.risk.max_position_usd, d("100"));
        assert_eq!(cfg.risk.max_open, 3);
        assert_eq!(cfg.risk.max_daily_loss_pct, d("3"));
        assert_eq!(cfg.risk.max_leverage, d("2"));
        // unspecified limits take safe defaults
        assert_eq!(cfg.risk.max_same_direction, 1);
        assert_eq!(cfg.modes.get("telegram:*"), Some(&Mode::Shadow));
        assert_eq!(cfg.modes.get("strategy:ema_cross@v1"), Some(&Mode::Paper));
        assert_eq!(cfg.addr, "127.0.0.1:8787");
        assert!(cfg.venue_matches("binance-perp"));
        assert!(!cfg.venue_matches("oanda"));
    }

    #[test]
    fn default_config_is_loopback_only_with_safe_risk_and_cost_defaults() {
        let cfg = EngineConfig::default();
        assert!(cfg.addr.starts_with("127.0.0.1:"));
        assert_eq!(cfg.risk.max_leverage, d("3"));
        assert_eq!(cfg.risk.risk_pct, d("1"));
        assert_eq!(cfg.risk.max_position_usd, d("50"));
        assert_eq!(cfg.risk.max_open, 1);
        assert_eq!(cfg.risk.max_daily_loss_pct, d("3"));
        assert_eq!(cfg.fee_rate, d("0.0005"));
        assert_eq!(cfg.slippage_rate, d("0.0005"));
    }
}
