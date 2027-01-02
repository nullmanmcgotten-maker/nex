//! Venue trait + shared order/account types. One implementation per exchange:
//! `binance.rs` for USDⓈ-M perps, `oanda.rs` for forex, `fake.rs` for tests.

pub mod binance;
pub mod fake;
pub mod oanda;

use crate::signal::{Entry, Side};
use async_trait::async_trait;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Rules {
    pub tradable: bool,
    #[serde(with = "crate::signal::dec_str")]
    pub last_price: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub spread_pct: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub step_size: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub min_qty: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub min_notional: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub tick_size: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub max_leverage: Decimal,
    /// Quote currency -> account currency conversion (1 for USDT-quoted perps).
    #[serde(with = "crate::signal::dec_str")]
    pub conversion_rate: Decimal,
    pub note: Option<String>,
    /// Exchange timestamp of the price snapshot, when the venue provides one.
    #[serde(default)]
    pub price_as_of_ms: Option<i64>,
    /// Close time of the newest closed reference candle, when available.
    #[serde(default)]
    pub last_candle_close_ms: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VenuePosition {
    pub symbol: String,
    pub side: Side,
    #[serde(with = "crate::signal::dec_str")]
    pub qty: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub entry_price: Decimal,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AccountSnapshot {
    #[serde(with = "crate::signal::dec_str")]
    pub equity: Decimal,
    pub account_currency: String,
    pub positions: Vec<VenuePosition>,
    /// Sum of open position notionals in account currency.
    #[serde(with = "crate::signal::dec_str")]
    pub exposure_account: Decimal,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Order {
    pub client_id: String,
    pub symbol: String,
    /// Direction of the position being opened.
    pub side: Side,
    #[serde(with = "crate::signal::dec_str")]
    pub qty: Decimal,
    pub entry: Entry,
    pub reduce_only: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VenueOrderStatus {
    New,
    PartiallyFilled,
    Filled,
    Canceled,
    Rejected,
    Expired,
}

impl VenueOrderStatus {
    pub fn is_terminal_failure(&self) -> bool {
        matches!(self, VenueOrderStatus::Canceled | VenueOrderStatus::Rejected | VenueOrderStatus::Expired)
    }
    pub fn has_fill(&self) -> bool {
        matches!(self, VenueOrderStatus::Filled | VenueOrderStatus::PartiallyFilled)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Fill {
    /// Exchange order id when supplied by the venue; client id is the fallback.
    #[serde(default)]
    pub order_id: String,
    #[serde(with = "crate::signal::dec_str")]
    pub filled_qty: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub avg_price: Decimal,
    pub status: VenueOrderStatus,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Position {
    pub client_id_base: String,
    pub symbol: String,
    pub side: Side,
    #[serde(with = "crate::signal::dec_str")]
    pub qty: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub entry_price: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub stop: Decimal,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub take_profit: Option<Decimal>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProtectiveKind {
    StopMarket,
    TakeProfitMarket,
}

/// A single reduce-only conditional exit order. `side` is the position side
/// (the venue adapter sends the opposite side), `trigger` is the stop/target price.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProtectiveOrder {
    pub client_id: String,
    pub symbol: String,
    pub side: Side,
    pub kind: ProtectiveKind,
    #[serde(with = "crate::signal::dec_str")]
    pub qty: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub trigger: Decimal,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VenueOrder {
    pub client_id: String,
    /// Exchange-assigned order id. Client ids are retained separately because
    /// Binance userTrades reports the numeric orderId, not the client order id.
    #[serde(default)]
    pub order_id: String,
    pub status: VenueOrderStatus,
    #[serde(with = "crate::signal::dec_str")]
    pub filled_qty: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub avg_price: Decimal,
}

#[derive(Clone, Debug)]
pub enum VenueError {
    /// The request may or may not have reached the exchange. Maps to UNKNOWN, never FAILED.
    Timeout(String),
    /// Transport failure after the request was sent; also ambiguous.
    Network(String),
    /// Exchange explicitly refused the request.
    Rejected(String),
    /// A protection order was refused.
    ProtectionFailed(String),
    Other(String),
}

impl VenueError {
    pub fn is_ambiguous(&self) -> bool {
        matches!(self, VenueError::Timeout(_) | VenueError::Network(_) | VenueError::Other(_))
    }
}

/// One execution reported by the exchange (`userTrades` / fills).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VenueUserTrade {
    pub id: String,
    pub order_id: String,
    pub price: Decimal,
    pub qty: Decimal,
    pub fee: Decimal,
    pub fee_asset: String,
    pub realized_pnl: Decimal,
    pub side: String,
    pub ts: i64,
}

/// One income record (funding, commission rebate, etc.).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VenueIncome {
    pub id: String,
    pub symbol: String,
    pub income_type: String,
    pub income: Decimal,
    pub asset: String,
    pub ts: i64,
}

impl fmt::Display for VenueError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            VenueError::Timeout(m) => write!(f, "timeout: {m}"),
            VenueError::Network(m) => write!(f, "network: {m}"),
            VenueError::Rejected(m) => write!(f, "rejected: {m}"),
            VenueError::ProtectionFailed(m) => write!(f, "protection failed: {m}"),
            VenueError::Other(m) => write!(f, "error: {m}"),
        }
    }
}

#[async_trait]
pub trait Venue: Send + Sync {
    fn name(&self) -> &'static str;
    async fn rules(&self, symbol: &str) -> Result<Rules, VenueError>;
    async fn account(&self) -> Result<AccountSnapshot, VenueError>;
    async fn place_entry(&self, order: &Order) -> Result<Fill, VenueError>;
    async fn place_protection(&self, pos: &Position) -> Result<(), VenueError>;
    /// Place one reduce-only stop order. Must not cancel any existing stop.
    async fn place_stop(&self, order: &ProtectiveOrder) -> Result<(), VenueError>;
    /// Place one reduce-only take-profit order (used for TP1/TP2 partial exits).
    async fn place_take_profit(&self, order: &ProtectiveOrder) -> Result<(), VenueError>;
    async fn find_order(&self, client_id: &str) -> Result<Option<VenueOrder>, VenueError>;
    /// Cancel one working order (or dependent protection order) by client id.
    /// Idempotent: an order that is already gone or already terminal is not an error.
    async fn cancel_order(&self, client_id: &str) -> Result<(), VenueError>;
    /// Close the open position on `symbol`. Adapters must not remove the protective
    /// orders before the closing order succeeds; cancellation happens after the close
    /// (or when there is no open position).
    /// Close the open position and return the resulting order when the venue
    /// provides one. This lets the ledger record the actual exit price and order id.
    async fn close(&self, symbol: &str) -> Result<Option<VenueOrder>, VenueError>;
    /// Venues whose lookup needs a symbol (Binance) cache it here before sending or reconciling.
    fn remember_symbol(&self, _client_id: &str, _symbol: &str) {}
    /// Partially reduce an open position. Only implemented by venues that support it.
    async fn close_partial(&self, _symbol: &str, _side: Side, _qty: Decimal) -> Result<Option<VenueOrder>, VenueError> {
        Err(VenueError::Rejected("partial close is not supported by this venue".into()))
    }
    /// Executions for a symbol since a timestamp (used for fee/net-PnL accounting).
    async fn user_trades(&self, _symbol: &str, _since_ms: i64) -> Result<Vec<VenueUserTrade>, VenueError> {
        Ok(Vec::new())
    }
    /// Funding / commission income for a symbol since a timestamp.
    async fn income(&self, _symbol: &str, _since_ms: i64) -> Result<Vec<VenueIncome>, VenueError> {
        Ok(Vec::new())
    }
}
