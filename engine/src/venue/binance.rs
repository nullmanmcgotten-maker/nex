//! Binance USDⓈ-M futures adapter.
//! Conditional orders (STOP_MARKET / TAKE_PROFIT_MARKET) go to the new Algo Order endpoints
//! (`POST /fapi/v1/algoOrder` with `algoType=CONDITIONAL` and `triggerPrice`), NOT the old
//! `/fapi/v1/order` path that rejects them with -4120. Entries stay on `/fapi/v1/order`.
//! Client order ids are deterministic, so unknown entries are looked up by client id.

use super::{
    AccountSnapshot, Fill, Order, Position, ProtectiveKind, ProtectiveOrder, Rules, Venue, VenueError,
    VenueIncome, VenueOrder, VenueOrderStatus, VenuePosition, VenueUserTrade,
};
use crate::executor::now_ms;
use crate::risk::round_to_step;
use crate::signal::{dec_str::parse_decimal, Entry, Side};
use async_trait::async_trait;
use hmac::{Hmac, Mac};
use rust_decimal::Decimal;
use serde_json::Value;
use sha2::Sha256;
use std::collections::HashMap;
use std::str::FromStr;
use std::sync::Mutex;
use std::time::Duration;

pub const MAINNET: &str = "https://fapi.binance.com";
pub const TESTNET: &str = "https://testnet.binancefuture.com";

pub fn sign_query(secret: &str, query: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("hmac accepts any key size");
    mac.update(query.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

fn fmt_dec(d: Decimal) -> String {
    d.normalize().to_string()
}

#[derive(Clone, Debug)]
pub struct SymbolInfo {
    pub symbol: String,
    pub tradable: bool,
    pub step_size: Decimal,
    pub min_qty: Decimal,
    pub min_notional: Decimal,
    pub tick_size: Decimal,
}

/// Parse one symbol from `/fapi/v1/exchangeInfo`.
pub fn parse_exchange_symbol(v: &Value) -> Option<SymbolInfo> {
    let symbol = v.get("symbol")?.as_str()?.to_string();
    let status = v.get("status").and_then(|x| x.as_str()).unwrap_or("");
    let contract = v.get("contractType").and_then(|x| x.as_str()).unwrap_or("PERPETUAL");
    let filters = v.get("filters").and_then(|f| f.as_array())?;
    let mut step = Decimal::ZERO;
    let mut min_qty = Decimal::ZERO;
    let mut tick = Decimal::ZERO;
    let mut min_notional = Decimal::from(5);
    for f in filters {
        let ty = f.get("filterType").and_then(|x| x.as_str()).unwrap_or("");
        match ty {
            "LOT_SIZE" | "MARKET_LOT_SIZE" => {
                if let Some(s) = f.get("stepSize").and_then(|x| x.as_str()).and_then(|s| Decimal::from_str(s).ok()) {
                    if s > Decimal::ZERO {
                        step = s;
                    }
                }
                if let Some(m) = f.get("minQty").and_then(|x| x.as_str()).and_then(|s| Decimal::from_str(s).ok()) {
                    min_qty = min_qty.max(m);
                }
            }
            "PRICE_FILTER" => {
                if let Some(t) = f.get("tickSize").and_then(|x| x.as_str()).and_then(|s| Decimal::from_str(s).ok()) {
                    if t > Decimal::ZERO {
                        tick = t;
                    }
                }
            }
            "MIN_NOTIONAL" => {
                if let Some(n) = f
                    .get("notional")
                    .or_else(|| f.get("minNotional"))
                    .and_then(|x| x.as_str())
                    .and_then(|s| Decimal::from_str(s).ok())
                {
                    if n > Decimal::ZERO {
                        min_notional = n;
                    }
                }
            }
            _ => {}
        }
    }
    if step <= Decimal::ZERO {
        step = Decimal::new(1, 3);
    }
    if ticks_zero(tick) {
        tick = Decimal::new(1, 2);
    }
    Some(SymbolInfo {
        symbol,
        tradable: status == "TRADING" && contract == "PERPETUAL",
        step_size: step,
        min_qty,
        min_notional,
        tick_size: tick,
    })
}

fn ticks_zero(v: Decimal) -> bool {
    v <= Decimal::ZERO
}

/// Equity from `/fapi/v2/account`. `totalWalletBalance` is required: a missing or
/// malformed field is an API error, never a zero-balance account.
fn parse_account_equity(acct: &Value) -> Result<Decimal, VenueError> {
    let wallet = acct
        .get("totalWalletBalance")
        .and_then(|x| x.as_str())
        .and_then(|s| parse_decimal(s).ok())
        .ok_or_else(|| VenueError::Other("/fapi/v2/account: missing or invalid totalWalletBalance".into()))?;
    let unrealized = acct
        .get("totalUnrealizedProfit")
        .and_then(|x| x.as_str())
        .and_then(|s| parse_decimal(s).ok())
        .unwrap_or(Decimal::ZERO);
    Ok(wallet + unrealized)
}

/// Params for a regular entry order (`POST /fapi/v1/order`).
pub fn entry_order_params(order: &Order, tick: Decimal) -> Result<Vec<(String, String)>, String> {
    let side = match order.side {
        Side::Long => "BUY",
        Side::Short => "SELL",
    };
    let mut p: Vec<(String, String)> = vec![
        ("symbol".into(), order.symbol.clone()),
        ("side".into(), side.into()),
        ("quantity".into(), fmt_dec(order.qty)),
        ("newClientOrderId".into(), order.client_id.clone()),
        ("newOrderRespType".into(), "RESULT".into()),
    ];
    match &order.entry {
        Entry::Market => p.push(("type".into(), "MARKET".into())),
        Entry::Limit { price } => {
            let px = round_to_step(*price, tick);
            p.push(("type".into(), "LIMIT".into()));
            p.push(("timeInForce".into(), "GTC".into()));
            p.push(("price".into(), fmt_dec(px)));
        }
    }
    if order.reduce_only {
        p.push(("reduceOnly".into(), "true".into()));
    }
    Ok(p)
}

/// Params for a conditional protection order on the NEW Algo Order endpoint.
/// Note `triggerPrice` (not `stopPrice`) and `clientAlgoId` (not `newClientOrderId`).
pub fn algo_order_params(
    symbol: &str,
    exit_side: &str,
    kind: &str,
    qty: Decimal,
    trigger: Decimal,
    client_algo_id: &str,
) -> Vec<(String, String)> {
    let cid: String = client_algo_id.chars().take(36).collect();
    vec![
        ("algoType".into(), "CONDITIONAL".into()),
        ("symbol".into(), symbol.to_string()),
        ("side".into(), exit_side.to_uppercase()),
        ("type".into(), kind.to_string()),
        ("triggerPrice".into(), fmt_dec(trigger)),
        ("quantity".into(), fmt_dec(qty)),
        ("positionSide".into(), "BOTH".into()),
        ("workingType".into(), "MARK_PRICE".into()),
        ("reduceOnly".into(), "true".into()),
        ("clientAlgoId".into(), cid),
    ]
}

fn exchange_order_id(v: &Value, client_id: &str) -> String {
    v.get("orderId")
        .or_else(|| v.get("actualOrderId"))
        .and_then(|id| id.as_str().map(str::to_string).or_else(|| id.as_u64().map(|n| n.to_string())))
        .filter(|id| !id.is_empty() && id != "0")
        .unwrap_or_else(|| client_id.to_string())
}

fn map_status(s: &str) -> VenueOrderStatus {
    match s.to_ascii_uppercase().as_str() {
        "PARTIALLY_FILLED" => VenueOrderStatus::PartiallyFilled,
        "NEW" | "PENDING_NEW" => VenueOrderStatus::New,
        "FILLED" => VenueOrderStatus::Filled,
        "CANCELED" | "CANCELLED" | "EXPIRED_IN_MATCH" => VenueOrderStatus::Canceled,
        "EXPIRED" => VenueOrderStatus::Expired,
        "REJECTED" => VenueOrderStatus::Rejected,
        _ => VenueOrderStatus::New,
    }
}

/// Parse an order from `/fapi/v1/order` response into the venue-neutral shape.
pub fn parse_order_json(v: &Value, client_id: &str) -> Option<VenueOrder> {
    if !v.is_object() || v.get("orderId").is_none() && v.get("clientOrderId").is_none() {
        return None;
    }
    let status_s = v.get("status").and_then(|x| x.as_str()).unwrap_or("NEW");
    let executed = v
        .get("executedQty")
        .and_then(|x| x.as_str())
        .and_then(|s| parse_decimal(s).ok())
        .unwrap_or(Decimal::ZERO);
    let avg = v
        .get("avgPrice")
        .and_then(|x| x.as_str())
        .and_then(|s| parse_decimal(s).ok())
        .unwrap_or(Decimal::ZERO);
    let avg = if avg > Decimal::ZERO {
        avg
    } else if executed > Decimal::ZERO {
        v.get("cumQuote")
            .and_then(|x| x.as_str())
            .and_then(|s| parse_decimal(s).ok())
            .map(|q| q / executed)
            .unwrap_or(Decimal::ZERO)
    } else {
        Decimal::ZERO
    };
    Some(VenueOrder {
        client_id: client_id.to_string(),
        order_id: exchange_order_id(v, client_id),
        status: map_status(status_s),
        filled_qty: executed,
        avg_price: avg,
    })
}

/// Parse a conditional order from `/fapi/v1/algoOrder` into the venue-neutral shape.
pub fn parse_algo_order_json(v: &Value, client_id: &str) -> Option<VenueOrder> {
    let status_s = v.get("algoStatus").and_then(|x| x.as_str())?;
    let executed = v
        .get("executedQty")
        .and_then(|x| x.as_str())
        .and_then(|s| parse_decimal(s).ok())
        .unwrap_or(Decimal::ZERO);
    let avg = v
        .get("avgPrice")
        .and_then(|x| x.as_str())
        .and_then(|s| parse_decimal(s).ok())
        .unwrap_or(Decimal::ZERO);
    let status = match status_s.to_ascii_uppercase().as_str() {
        "NEW" | "TRIGGERING" => VenueOrderStatus::New,
        "CANCELED" | "CANCELLED" => VenueOrderStatus::Canceled,
        "EXPIRED" => VenueOrderStatus::Expired,
        "REJECTED" => VenueOrderStatus::Rejected,
        "FINISHED" | "TRIGGERED" => {
            if executed > Decimal::ZERO {
                VenueOrderStatus::Filled
            } else {
                VenueOrderStatus::New
            }
        }
        _ => VenueOrderStatus::New,
    };
    Some(VenueOrder {
        client_id: client_id.to_string(),
        order_id: exchange_order_id(v, client_id),
        status,
        filled_qty: executed,
        avg_price: avg,
    })
}

/// Exchange order id created by a triggered algo order, if there is one.
fn triggered_order_id(v: &Value) -> Option<String> {
    let status = v.get("algoStatus")?.as_str()?.to_ascii_uppercase();
    if status != "TRIGGERED" && status != "FINISHED" {
        return None;
    }
    let id = v.get("actualOrderId")?;
    let id = id.as_str().map(str::to_string).or_else(|| id.as_u64().map(|n| n.to_string()))?;
    if id.is_empty() || id == "0" {
        None
    } else {
        Some(id)
    }
}

pub struct BinanceVenue {
    api_key: String,
    api_secret: String,
    base_url: String,
    client: reqwest::Client,
    leverage: u32,
    symbol_info: Mutex<HashMap<String, SymbolInfo>>,
    symbols_by_client: Mutex<HashMap<String, String>>,
}

impl BinanceVenue {
    pub fn new(testnet: bool, api_key: String, api_secret: String, leverage: u32) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            api_key,
            api_secret,
            base_url: if testnet {
                // Only the two known test hosts may be selected, so keys cannot be sent elsewhere.
                match std::env::var("NEXUS_BINANCE_BASE") {
                    Ok(u) if u == "https://demo-fapi.binance.com" => u,
                    _ => TESTNET.into(),
                }
            } else {
                MAINNET.into()
            },
            client,
            leverage: leverage.max(1),
            symbol_info: Mutex::new(HashMap::new()),
            symbols_by_client: Mutex::new(HashMap::new()),
        }
    }

    /// Startup checks: clock skew and one-way position mode. Err means do not trade.
    /// Network failures only warn, so a restart can still manage open trades later.
    pub async fn preflight(&self) -> Result<(), String> {
        match self.request("GET", "/fapi/v1/time", vec![], false).await {
            Ok(v) => {
                let server = v["serverTime"].as_i64().unwrap_or(0);
                let local = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                if server > 0 && (local - server).abs() > 1000 {
                    return Err(format!("clock is {} ms off Binance; sync the system time", local - server));
                }
            }
            Err(_) => tracing::warn!("preflight: could not read server time"),
        }
        if !self.api_key.is_empty() {
            // API key permission / validity check. A futures key must be able to read
            // the futures account and trade; withdrawal is not part of futures endpoints
            // and should be disabled on the key itself.
            match self.request("GET", "/fapi/v2/account", vec![], true).await {
                Ok(v) => {
                    if v.get("canTrade").and_then(|x| x.as_bool()) == Some(false) {
                        return Err("API key cannot trade futures (canTrade=false)".into());
                    }
                    if v.get("canWithdraw").and_then(|x| x.as_bool()) == Some(true) {
                        tracing::warn!("preflight: account reports canWithdraw=true — use a futures-only key with withdrawals disabled");
                    }
                }
                Err(e) => {
                    return Err(format!(
                        "API key check failed (needs futures permission on {}): {e}",
                        self.base_url
                    ));
                }
            }
            match self.request("GET", "/fapi/v1/positionSide/dual", vec![], true).await {
                Ok(v) if v["dualSidePosition"].as_bool() == Some(true) => {
                    return Err("account is in hedge mode; switch to one-way position mode".into());
                }
                Ok(_) => {}
                Err(e) => {
                    return Err(format!(
                        "could not read position mode (needs futures permission): {e}"
                    ));
                }
            }
        }
        tracing::info!(base = %self.base_url, key_configured = !self.api_key.is_empty(), "binance startup checks passed (time, one-way mode, key permissions)");
        Ok(())
    }

    /// Create a user-data listen key for the `/private` WebSocket stream.
    pub async fn create_listen_key(&self) -> Result<String, VenueError> {
        let v = self.request("POST", "/fapi/v1/listenKey", vec![], true).await?;
        v.get("listenKey")
            .and_then(|x| x.as_str())
            .map(str::to_string)
            .ok_or_else(|| VenueError::Other("listenKey missing in response".into()))
    }

    /// Refresh the 60-minute listen key (Binance requires keepalive every 30 min).
    pub async fn keepalive_listen_key(&self, key: &str) -> Result<(), VenueError> {
        self.request("PUT", "/fapi/v1/listenKey", vec![("listenKey".into(), key.to_string())], true)
            .await
            .map(|_| ())
    }

    pub fn is_mainnet(&self) -> bool {
        self.base_url == MAINNET
    }

    pub fn from_env(testnet: bool, leverage: u32) -> Self {
        Self::new(
            testnet,
            std::env::var("NEXUS_BINANCE_KEY").unwrap_or_default(),
            std::env::var("NEXUS_BINANCE_SECRET").unwrap_or_default(),
            leverage,
        )
    }

    pub fn is_testnet(&self) -> bool {
        self.base_url == TESTNET
    }

    async fn request(&self, method: &str, path: &str, mut params: Vec<(String, String)>, signed: bool) -> Result<Value, VenueError> {
        if signed && (self.api_key.is_empty() || self.api_secret.is_empty()) {
            return Err(VenueError::Rejected(
                "NEXUS_BINANCE_KEY / NEXUS_BINANCE_SECRET are not set in the environment".into(),
            ));
        }
        if signed {
            params.push(("recvWindow".into(), "5000".into()));
            params.push(("timestamp".into(), now_ms().to_string()));
        }
        let mut qs = serde_urlencoded::to_string(&params).map_err(|e| VenueError::Other(e.to_string()))?;
        if signed {
            let sig = sign_query(&self.api_secret, &qs);
            qs.push_str("&signature=");
            qs.push_str(&sig);
        }
        let url = if qs.is_empty() {
            format!("{}{}", self.base_url, path)
        } else {
            format!("{}{}?{}", self.base_url, path, qs)
        };
        let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| VenueError::Other(e.to_string()))?;
        let mut req = self.client.request(m, &url);
        if signed {
            req = req.header("X-MBX-APIKEY", &self.api_key);
        }
        let resp = req.send().await.map_err(|e| {
            if e.is_timeout() {
                VenueError::Timeout(format!("{path}: {e}"))
            } else if e.is_connect() || e.is_request() || e.is_body() {
                VenueError::Network(format!("{path}: {e}"))
            } else {
                VenueError::Other(format!("{path}: {e}"))
            }
        })?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        let parsed: Option<Value> = serde_json::from_str(&text).ok();
        if !status.is_success() {
            let json = parsed.as_ref().unwrap_or(&Value::Null);
            let code = json.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
            let msg = json.get("msg").and_then(|m| m.as_str()).unwrap_or(&text.chars().take(200).collect::<String>()).to_string();
            let detail = format!("HTTP {} ({}) {}", status.as_u16(), code, msg);
            if status.is_server_error() {
                // Server-side failures after sending an order are ambiguous.
                return Err(VenueError::Network(detail));
            }
            return Err(VenueError::Rejected(detail));
        }
        match parsed {
            Some(v) => Ok(v),
            // A 2xx HTML/proxy/maintenance page must never look like an empty JSON object:
            // downstream parsers defaulting missing fields to zero would see equity = 0.
            None => Err(VenueError::Other(format!(
                "{path}: HTTP {} non-JSON response ({} bytes)",
                status.as_u16(),
                text.len()
            ))),
        }
    }

    async fn load_exchange_info(&self) -> Result<(), VenueError> {
        if !self.symbol_info.lock().unwrap().is_empty() {
            return Ok(());
        }
        let json = self.request("GET", "/fapi/v1/exchangeInfo", vec![], false).await?;
        let mut map = HashMap::new();
        if let Some(arr) = json.get("symbols").and_then(|s| s.as_array()) {
            for s in arr {
                if let Some(info) = parse_exchange_symbol(s) {
                    map.insert(info.symbol.clone(), info);
                }
            }
        }
        let mut guard = self.symbol_info.lock().unwrap();
        if guard.is_empty() {
            *guard = map;
        }
        Ok(())
    }

    async fn symbol_info(&self, symbol: &str) -> Result<SymbolInfo, VenueError> {
        self.load_exchange_info().await?;
        let guard = self.symbol_info.lock().unwrap();
        guard
            .get(symbol)
            .cloned()
            .ok_or_else(|| VenueError::Rejected(format!("{symbol} is not a Binance USDⓈ-M perpetual")))
    }

    async fn find_algo_order(&self, client_id: &str) -> Result<Option<VenueOrder>, VenueError> {
        match self
            .request("GET", "/fapi/v1/algoOrder", vec![("clientAlgoId".into(), client_id.to_string())], true)
            .await
        {
            Ok(json) => {
                // The algo record has no fill quantity. Once triggered, read the real order.
                let parsed = parse_algo_order_json(&json, client_id);
                match (triggered_order_id(&json), json.get("symbol").and_then(|x| x.as_str())) {
                    (Some(order_id), Some(symbol)) => {
                        let params = vec![("symbol".into(), symbol.to_string()), ("orderId".into(), order_id)];
                        let order = self.request("GET", "/fapi/v1/order", params, true).await?;
                        Ok(parse_order_json(&order, client_id).or(parsed))
                    }
                    _ => Ok(parsed),
                }
            }
            Err(VenueError::Rejected(m)) if m.contains("-2013") || m.to_lowercase().contains("does not exist") => Ok(None),
            Err(e) => Err(e),
        }
    }

    async fn cancel_symbol_orders(&self, symbol: &str) {
        let _ = self
            .request("DELETE", "/fapi/v1/allOpenOrders", vec![("symbol".into(), symbol.into())], true)
            .await;
        let _ = self
            .request("DELETE", "/fapi/v1/algoOpenOrders", vec![("symbol".into(), symbol.into())], true)
            .await;
    }

    async fn cancel_algo_order(&self, symbol: &str, client_id: &str) -> Result<(), VenueError> {
        let params = vec![
            ("symbol".into(), symbol.to_string()),
            ("clientAlgoId".into(), client_id.chars().take(36).collect::<String>()),
        ];
        match self.request("DELETE", "/fapi/v1/algoOrder", params, true).await {
            Ok(_) => Ok(()),
            Err(VenueError::Rejected(m)) if is_unknown_order(&m) => Ok(()),
            Err(e) => Err(e),
        }
    }

    async fn place_conditional(&self, order: &ProtectiveOrder) -> Result<(), VenueError> {
        let info = self.symbol_info(&order.symbol).await?;
        let exit_side = match order.side {
            Side::Long => "SELL",
            Side::Short => "BUY",
        };
        let kind = match order.kind {
            ProtectiveKind::StopMarket => "STOP_MARKET",
            ProtectiveKind::TakeProfitMarket => "TAKE_PROFIT_MARKET",
        };
        let trigger = round_to_step(order.trigger, info.tick_size);
        let params = algo_order_params(&order.symbol, exit_side, kind, order.qty, trigger, &order.client_id);
        if let Err(e) = self.request("POST", "/fapi/v1/algoOrder", params, true).await {
            let duplicate = e.to_string().to_lowercase().contains("duplicate") || e.to_string().contains("-4116");
            if !duplicate {
                return Err(VenueError::ProtectionFailed(format!("{kind} algo order failed: {e}")));
            }
            // A duplicate client id may mean the order is already live. Verify by lookup:
            // an errored lookup is ambiguous and must be reported for retry, never treated
            // as proof the order is missing.
            match self.find_algo_order(&order.client_id).await {
                Ok(Some(_)) => {}
                Ok(None) => {
                    return Err(VenueError::ProtectionFailed(format!("{kind} algo order failed: {e}")));
                }
                Err(lookup_err) => {
                    return Err(VenueError::Other(format!(
                        "{kind} algo order duplicate ({}); lookup failed and will be retried: {}",
                        order.client_id, lookup_err
                    )));
                }
            }
        }
        self.remember_symbol(&order.client_id, &order.symbol);
        Ok(())
    }

    /// Isolated margin and the configured leverage are part of the risk policy.
    /// Refuse the entry if either cannot be established; Binance error -4046
    /// ("No need to change margin type") means the symbol is already isolated.
    async fn configure_isolated_leverage(&self, symbol: &str) -> Result<(), VenueError> {
        match self
            .request("POST", "/fapi/v1/marginType", vec![("symbol".into(), symbol.to_string()), ("marginType".into(), "ISOLATED".into())], true)
            .await
        {
            Ok(_) => {}
            Err(VenueError::Rejected(m))
                if m.contains("-4046") || m.to_lowercase().contains("no need to change margin type") => {}
            Err(e) => {
                return Err(VenueError::Rejected(format!(
                    "could not set ISOLATED margin on {symbol}: {e}"
                )));
            }
        }
        self.request(
            "POST",
            "/fapi/v1/leverage",
            vec![("symbol".into(), symbol.to_string()), ("leverage".into(), self.leverage.to_string())],
            true,
        )
        .await
        .map_err(|e| VenueError::Rejected(format!(
            "could not set leverage {}x on {symbol}: {e}",
            self.leverage
        )))?;
        Ok(())
    }

}

/// Deterministic exit client ids use suffixes `-s`, `-s1`, ..., `-p1`, `-p2`, `-t`.
/// They live on the Algo Order endpoint, unlike entries (`-e`) on `/fapi/v1/order`.
fn is_algo_client_id(client_id: &str) -> bool {
    let Some((_, tail)) = client_id.rsplit_once('-') else { return false };
    if tail == "s" || tail == "t" || tail == "p1" || tail == "p2" {
        return true;
    }
    if let Some(rest) = tail.strip_prefix('s') {
        return !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit());
    }
    false
}

fn is_unknown_order(msg: &str) -> bool {
    let low = msg.to_lowercase();
    msg.contains("-2011")
        || msg.contains("-2013")
        || low.contains("unknown order")
        || low.contains("does not exist")
        || low.contains("not found")
}

#[async_trait]
impl Venue for BinanceVenue {
    fn name(&self) -> &'static str {
        "binance-perp"
    }

    fn remember_symbol(&self, client_id: &str, symbol: &str) {
        self.symbols_by_client.lock().unwrap().insert(client_id.to_string(), symbol.to_string());
    }

    async fn rules(&self, symbol: &str) -> Result<Rules, VenueError> {
        let info = self.symbol_info(symbol).await?;
        let book = self
            .request("GET", "/fapi/v1/ticker/bookTicker", vec![("symbol".into(), symbol.to_string())], false)
            .await?;
        let bid = book.get("bidPrice").and_then(|x| x.as_str()).and_then(|s| parse_decimal(s).ok()).unwrap_or(Decimal::ZERO);
        let ask = book.get("askPrice").and_then(|x| x.as_str()).and_then(|s| parse_decimal(s).ok()).unwrap_or(Decimal::ZERO);
        let last_price = if bid > Decimal::ZERO && ask > Decimal::ZERO {
            (bid + ask) / Decimal::from(2)
        } else {
            Decimal::ZERO
        };
        let spread_pct = if last_price > Decimal::ZERO && ask >= bid {
            ((ask - bid) / last_price) * Decimal::from(100)
        } else {
            Decimal::ZERO
        };
        let price_as_of_ms = book.get("time").and_then(|x| x.as_i64()).filter(|t| *t > 0);
        let last_candle_close_ms = match self
            .request(
                "GET",
                "/fapi/v1/klines",
                vec![
                    ("symbol".into(), symbol.to_string()),
                    ("interval".into(), "1m".into()),
                    ("limit".into(), "2".into()),
                ],
                false,
            )
            .await
        {
            Ok(v) => v
                .as_array()
                .and_then(|rows| rows.iter().filter_map(|r| r.as_array()).filter(|a| a.len() > 6).filter_map(|a| a[6].as_i64()).filter(|t| *t < now_ms()).max()),
            Err(_) => None,
        };
        Ok(Rules {
            tradable: info.tradable && last_price > Decimal::ZERO,
            last_price,
            spread_pct,
            step_size: info.step_size,
            min_qty: info.min_qty,
            min_notional: info.min_notional,
            tick_size: info.tick_size,
            max_leverage: Decimal::from(20),
            conversion_rate: Decimal::ONE,
            note: None,
            price_as_of_ms,
            last_candle_close_ms,
        })
    }

    async fn account(&self) -> Result<AccountSnapshot, VenueError> {
        let acct = self.request("GET", "/fapi/v2/account", vec![], true).await?;
        let equity = parse_account_equity(&acct)?;
        let pr = self.request("GET", "/fapi/v2/positionRisk", vec![], true).await?;
        let mut positions = Vec::new();
        let mut exposure = Decimal::ZERO;
        if let Some(arr) = pr.as_array() {
            for p in arr {
                let amt = p.get("positionAmt").and_then(|x| x.as_str()).and_then(|s| parse_decimal(s).ok()).unwrap_or(Decimal::ZERO);
                if amt == Decimal::ZERO {
                    continue;
                }
                let symbol = p.get("symbol").and_then(|x| x.as_str()).unwrap_or("").to_string();
                let entry = p.get("entryPrice").and_then(|x| x.as_str()).and_then(|s| parse_decimal(s).ok()).unwrap_or(Decimal::ZERO);
                let mark = p.get("markPrice").and_then(|x| x.as_str()).and_then(|s| parse_decimal(s).ok()).unwrap_or(entry);
                positions.push(VenuePosition {
                    symbol,
                    side: if amt > Decimal::ZERO { Side::Long } else { Side::Short },
                    qty: amt.abs(),
                    entry_price: entry,
                });
                exposure += amt.abs() * if mark > Decimal::ZERO { mark } else { entry };
            }
        }
        Ok(AccountSnapshot { equity, account_currency: "USDT".into(), positions, exposure_account: exposure })
    }

    async fn place_entry(&self, order: &Order) -> Result<Fill, VenueError> {
        let info = self.symbol_info(&order.symbol).await?;
        self.configure_isolated_leverage(&order.symbol).await?;
        let params = entry_order_params(order, info.tick_size).map_err(VenueError::Rejected)?;
        let resp = self.request("POST", "/fapi/v1/order", params, true).await?;
        // Prefer the placement response; if it has no executed qty, look up by client id.
        let parsed = parse_order_json(&resp, &order.client_id);
        if let Some(p) = &parsed {
            if p.filled_qty > Decimal::ZERO && p.status.has_fill() {
                return Ok(Fill { order_id: p.order_id.clone(), filled_qty: p.filled_qty, avg_price: p.avg_price, status: p.status });
            }
        }
        self.remember_symbol(&order.client_id, &order.symbol);
        match self.find_order(&order.client_id).await? {
            Some(o) => Ok(Fill { order_id: o.order_id.clone(), filled_qty: o.filled_qty, avg_price: o.avg_price, status: o.status }),
            None => Ok(Fill {
                order_id: parsed.as_ref().map(|p| p.order_id.clone()).unwrap_or_else(|| order.client_id.clone()),
                filled_qty: parsed.as_ref().map(|p| p.filled_qty).unwrap_or(Decimal::ZERO),
                avg_price: parsed.as_ref().map(|p| p.avg_price).unwrap_or(Decimal::ZERO),
                status: VenueOrderStatus::New,
            }),
        }
    }

    async fn place_protection(&self, pos: &Position) -> Result<(), VenueError> {
        let info = self.symbol_info(&pos.symbol).await?;
        let exit_side = match pos.side {
            Side::Long => "SELL",
            Side::Short => "BUY",
        };
        let stop_trigger = round_to_step(pos.stop, info.tick_size);
        let stop_cid = format!("{}-s", pos.client_id_base);
        let params = algo_order_params(&pos.symbol, exit_side, "STOP_MARKET", pos.qty, stop_trigger, &stop_cid);
        if let Err(e) = self.request("POST", "/fapi/v1/algoOrder", params, true).await {
            // Idempotent retry: if this exact stop already exists at the exchange, treat as placed.
            let duplicate = e.to_string().to_lowercase().contains("duplicate") || e.to_string().contains("-4116");
            if !duplicate {
                return Err(VenueError::ProtectionFailed(format!("STOP_MARKET algo order failed: {e}")));
            }
            match self.find_algo_order(&stop_cid).await {
                Ok(Some(_)) => {}
                Ok(None) => {
                    return Err(VenueError::ProtectionFailed(format!("STOP_MARKET algo order failed: {e}")));
                }
                Err(lookup_err) => {
                    return Err(VenueError::Other(format!(
                        "STOP_MARKET algo order duplicate ({stop_cid}); lookup failed and will be retried: {lookup_err}"
                    )));
                }
            }
        }
        if let Some(tp) = pos.take_profit {
            let tp_trigger = round_to_step(tp, info.tick_size);
            let tp_cid = format!("{}-t", pos.client_id_base);
            let params = algo_order_params(&pos.symbol, exit_side, "TAKE_PROFIT_MARKET", pos.qty, tp_trigger, &tp_cid);
            if let Err(e) = self.request("POST", "/fapi/v1/algoOrder", params, true).await {
                // The stop is what makes the position safe; log a failed target but stay protected.
                tracing::warn!(symbol = %pos.symbol, error = %e, "take-profit algo order failed (stop is in place)");
            }
        }
        Ok(())
    }

    async fn place_stop(&self, order: &ProtectiveOrder) -> Result<(), VenueError> {
        self.place_conditional(order).await
    }

    async fn place_take_profit(&self, order: &ProtectiveOrder) -> Result<(), VenueError> {
        self.place_conditional(order).await
    }

    async fn find_order(&self, client_id: &str) -> Result<Option<VenueOrder>, VenueError> {
        let symbol = match self.symbols_by_client.lock().unwrap().get(client_id).cloned() {
            Some(s) => s,
            None => return Err(VenueError::Other(format!("no symbol remembered for client id {client_id}"))),
        };
        let res = self
            .request(
                "GET",
                "/fapi/v1/order",
                vec![("symbol".into(), symbol.clone()), ("origClientOrderId".into(), client_id.to_string())],
                true,
            )
            .await;
        match res {
            Ok(json) => Ok(parse_order_json(&json, client_id)),
            Err(VenueError::Rejected(m)) if m.contains("-2013") || m.to_lowercase().contains("does not exist") => {
                // Not a regular order: try the conditional/algo order endpoint. Propagate
                // lookup errors so callers retry instead of treating the order as absent
                // (which could place duplicate stops or close a protected position).
                self.find_algo_order(client_id).await
            }
            Err(e) => Err(e),
        }
    }

    async fn cancel_order(&self, client_id: &str) -> Result<(), VenueError> {
        let symbol = match self.symbols_by_client.lock().unwrap().get(client_id).cloned() {
            Some(s) => s,
            None => return Ok(()),
        };
        if is_algo_client_id(client_id) {
            return self.cancel_algo_order(&symbol, client_id).await;
        }
        let params = vec![
            ("symbol".into(), symbol.clone()),
            ("origClientOrderId".into(), client_id.to_string()),
        ];
        match self.request("DELETE", "/fapi/v1/order", params, true).await {
            Ok(_) => Ok(()),
            Err(VenueError::Rejected(m)) if is_unknown_order(&m) => {
                // Might be a conditional/algo order even without the suffix.
                self.cancel_algo_order(&symbol, client_id).await
            }
            Err(e) => Err(e),
        }
    }

    async fn close_partial(&self, symbol: &str, side: Side, qty: Decimal) -> Result<Option<VenueOrder>, VenueError> {
        let info = self.symbol_info(symbol).await?;
        let qty = crate::risk::floor_to_step(qty, info.step_size);
        if qty <= Decimal::ZERO {
            return Err(VenueError::Rejected("partial close qty rounds to zero".into()));
        }
        let exit_side = match side {
            Side::Long => "SELL",
            Side::Short => "BUY",
        };
        let cid = format!("nxpart{}", (now_ms() % 1_000_000_000_000) as u64);
        let params = vec![
            ("symbol".into(), symbol.to_string()),
            ("side".into(), exit_side.to_string()),
            ("type".into(), "MARKET".into()),
            ("quantity".into(), fmt_dec(qty)),
            ("reduceOnly".into(), "true".into()),
            ("newClientOrderId".into(), cid.clone()),
            ("newOrderRespType".into(), "RESULT".into()),
        ];
        let resp = self.request("POST", "/fapi/v1/order", params, true).await?;
        let status = resp.get("status").and_then(|x| x.as_str()).unwrap_or("");
        if status == "REJECTED" || status == "EXPIRED" || status == "CANCELED" {
            return Err(VenueError::Rejected(format!("partial close status {status}")));
        }
        let mut order = parse_order_json(&resp, &cid).unwrap_or_else(|| VenueOrder {
            client_id: cid.clone(),
            order_id: exchange_order_id(&resp, &cid),
            status: VenueOrderStatus::Filled,
            filled_qty: qty,
            avg_price: Decimal::ZERO,
        });
        if order.avg_price <= Decimal::ZERO {
            order.avg_price = self.rules(symbol).await?.last_price;
        }
        Ok(Some(order))
    }

    async fn user_trades(&self, symbol: &str, since_ms: i64) -> Result<Vec<VenueUserTrade>, VenueError> {
        let v = self
            .request(
                "GET",
                "/fapi/v1/userTrades",
                vec![
                    ("symbol".into(), symbol.to_string()),
                    ("startTime".into(), since_ms.max(0).to_string()),
                    ("limit".into(), "1000".into()),
                ],
                true,
            )
            .await?;
        let mut out = Vec::new();
        for row in v.as_array().cloned().unwrap_or_default() {
            let price = row.get("price").and_then(|x| x.as_str()).and_then(|s| parse_decimal(s).ok()).unwrap_or(Decimal::ZERO);
            let qty = row.get("qty").and_then(|x| x.as_str()).and_then(|s| parse_decimal(s).ok()).unwrap_or(Decimal::ZERO);
            let fee = row.get("commission").and_then(|x| x.as_str()).and_then(|s| parse_decimal(s).ok()).unwrap_or(Decimal::ZERO);
            let rpnl = row.get("realizedPnl").and_then(|x| x.as_str()).and_then(|s| parse_decimal(s).ok()).unwrap_or(Decimal::ZERO);
            let id = row.get("id").and_then(|x| x.as_i64()).map(|n| n.to_string())
                .or_else(|| row.get("id").and_then(|x| x.as_str()).map(str::to_string))
                .unwrap_or_default();
            let order_id = row.get("orderId").and_then(|x| x.as_i64()).map(|n| n.to_string())
                .or_else(|| row.get("orderId").and_then(|x| x.as_str()).map(str::to_string))
                .unwrap_or_default();
            if id.is_empty() || qty <= Decimal::ZERO {
                continue;
            }
            out.push(VenueUserTrade {
                id,
                order_id,
                price,
                qty,
                fee,
                fee_asset: row.get("commissionAsset").and_then(|x| x.as_str()).unwrap_or("USDT").to_string(),
                realized_pnl: rpnl,
                side: row.get("side").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                ts: row.get("time").and_then(|x| x.as_i64()).unwrap_or(0),
            });
        }
        Ok(out)
    }

    async fn income(&self, symbol: &str, since_ms: i64) -> Result<Vec<VenueIncome>, VenueError> {
        let v = self
            .request(
                "GET",
                "/fapi/v1/income",
                vec![
                    ("symbol".into(), symbol.to_string()),
                    ("incomeType".into(), "FUNDING".into()),
                    ("startTime".into(), since_ms.max(0).to_string()),
                    ("limit".into(), "1000".into()),
                ],
                true,
            )
            .await?;
        let mut out = Vec::new();
        for row in v.as_array().cloned().unwrap_or_default() {
            let amount = row.get("income").and_then(|x| x.as_str()).and_then(|s| parse_decimal(s).ok()).unwrap_or(Decimal::ZERO);
            let id = row.get("tranId").and_then(|x| x.as_i64()).map(|n| n.to_string())
                .or_else(|| row.get("tranId").and_then(|x| x.as_str()).map(str::to_string))
                .unwrap_or_default();
            if id.is_empty() || amount == Decimal::ZERO {
                continue;
            }
            out.push(VenueIncome {
                id,
                symbol: row.get("symbol").and_then(|x| x.as_str()).unwrap_or(symbol).to_string(),
                income_type: row.get("incomeType").and_then(|x| x.as_str()).unwrap_or("FUNDING").to_string(),
                income: amount,
                asset: row.get("asset").and_then(|x| x.as_str()).unwrap_or("USDT").to_string(),
                ts: row.get("time").and_then(|x| x.as_i64()).unwrap_or(0),
            });
        }
        Ok(out)
    }

    async fn close(&self, symbol: &str) -> Result<Option<VenueOrder>, VenueError> {
        // Safety: NEVER cancel the protective orders before the position is closed.
        // If the closing order fails, the stop/target stay live on the exchange and the
        // engine retries the close on the next reconciler pass.
        let pr = self
            .request("GET", "/fapi/v2/positionRisk", vec![("symbol".into(), symbol.to_string())], true)
            .await?;
        let arr = pr.as_array().cloned().unwrap_or_default();
        let mut amt = Decimal::ZERO;
        for p in &arr {
            let a = p.get("positionAmt").and_then(|x| x.as_str()).and_then(|s| parse_decimal(s).ok()).unwrap_or(Decimal::ZERO);
            amt += a;
        }
        if amt == Decimal::ZERO {
            // No position left: clean up any dangling orders and report success.
            self.cancel_symbol_orders(symbol).await;
            return Ok(None);
        }
        let side = if amt > Decimal::ZERO { "SELL" } else { "BUY" };
        let cid = format!("nxclose{}", (now_ms() % 1_000_000_000_000) as u64);
        let params = vec![
            ("symbol".into(), symbol.to_string()),
            ("side".into(), side.into()),
            ("type".into(), "MARKET".into()),
            ("quantity".into(), fmt_dec(amt.abs())),
            ("reduceOnly".into(), "true".into()),
            ("newClientOrderId".into(), cid.clone()),
            ("newOrderRespType".into(), "RESULT".into()),
        ];
        let resp = self.request("POST", "/fapi/v1/order", params, true).await?;
        let mut order = parse_order_json(&resp, &cid).unwrap_or_else(|| VenueOrder {
            client_id: cid.clone(),
            order_id: exchange_order_id(&resp, &cid),
            status: VenueOrderStatus::Filled,
            filled_qty: amt.abs(),
            avg_price: Decimal::ZERO,
        });
        if order.avg_price <= Decimal::ZERO {
            order.avg_price = self.rules(symbol).await?.last_price;
        }
        // Position closed: now remove the surviving conditional orders for this symbol.
        self.cancel_symbol_orders(symbol).await;
        Ok(Some(order))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_signature_matches_known_vector() {
        // Computed independently with Python hmac.new(b"secret", b"symbol=BTCUSDT&side=BUY", sha256)
        assert_eq!(
            sign_query("secret", "symbol=BTCUSDT&side=BUY"),
            "83ef3517b61b829b8755e0f6dcff8b6b1c29f47ae72076ecd2aee6237ffbc10f"
        );
    }

    #[test]
    fn algo_stop_uses_new_endpoint_fields_not_old_stop_price() {
        let p = algo_order_params("BTCUSDT", "sell", "STOP_MARKET", Decimal::from_str("0.5").unwrap(), Decimal::from_str("65000.5").unwrap(), "nxabc123-s");
        let map: HashMap<_, _> = p.into_iter().collect();
        assert_eq!(map.get("algoType").map(String::as_str), Some("CONDITIONAL"));
        assert_eq!(map.get("type").map(String::as_str), Some("STOP_MARKET"));
        assert_eq!(map.get("side").map(String::as_str), Some("SELL"));
        assert_eq!(map.get("triggerPrice").map(String::as_str), Some("65000.5"));
        assert_eq!(map.get("quantity").map(String::as_str), Some("0.5"));
        assert_eq!(map.get("reduceOnly").map(String::as_str), Some("true"));
        assert_eq!(map.get("clientAlgoId").map(String::as_str), Some("nxabc123-s"));
        assert!(!map.contains_key("stopPrice"), "old param name is silently ignored by Binance");
        assert!(!map.contains_key("newClientOrderId"));
        // client id is truncated to Binance's 36 char limit
        let long = "x".repeat(50);
        let p = algo_order_params("BTCUSDT", "BUY", "STOP_MARKET", Decimal::ONE, Decimal::from(1), &long);
        let id = p.into_iter().find(|(k, _)| k == "clientAlgoId").unwrap().1;
        assert_eq!(id.len(), 36);
    }

    #[test]
    fn entry_params_for_market_and_limit_orders() {
        let tick = Decimal::from_str("0.01").unwrap();
        let market = Order {
            client_id: "cid-e".into(),
            symbol: "BTCUSDT".into(),
            side: Side::Long,
            qty: Decimal::from_str("1.25").unwrap(),
            entry: Entry::Market,
            reduce_only: false,
        };
        let p: HashMap<_, _> = entry_order_params(&market, tick).unwrap().into_iter().collect();
        assert_eq!(p.get("type").map(String::as_str), Some("MARKET"));
        assert_eq!(p.get("side").map(String::as_str), Some("BUY"));
        assert_eq!(p.get("newClientOrderId").map(String::as_str), Some("cid-e"));
        assert!(!p.contains_key("price"));

        let limit = Order {
            client_id: "cid-e2".into(),
            symbol: "BTCUSDT".into(),
            side: Side::Short,
            qty: Decimal::from_str("0.5").unwrap(),
            entry: Entry::Limit { price: Decimal::from_str("65000.126").unwrap() },
            reduce_only: false,
        };
        let p: HashMap<_, _> = entry_order_params(&limit, tick).unwrap().into_iter().collect();
        assert_eq!(p.get("type").map(String::as_str), Some("LIMIT"));
        assert_eq!(p.get("side").map(String::as_str), Some("SELL"));
        assert_eq!(p.get("price").map(String::as_str), Some("65000.13"));
        assert_eq!(p.get("timeInForce").map(String::as_str), Some("GTC"));
    }

    #[test]
    fn parses_exchange_info_filters() {
        let v: Value = serde_json::from_str(r#"{
          "symbol":"BTCUSDT","status":"TRADING","contractType":"PERPETUAL",
          "filters":[
            {"filterType":"PRICE_FILTER","tickSize":"0.10"},
            {"filterType":"LOT_SIZE","stepSize":"0.001","minQty":"0.001"},
            {"filterType":"MIN_NOTIONAL","notional":"100"}
          ]
        }"#).unwrap();
        let info = parse_exchange_symbol(&v).unwrap();
        assert!(info.tradable);
        assert_eq!(info.step_size, Decimal::from_str("0.001").unwrap());
        assert_eq!(info.min_qty, Decimal::from_str("0.001").unwrap());
        assert_eq!(info.tick_size, Decimal::from_str("0.1").unwrap());
        assert_eq!(info.min_notional, Decimal::from_str("100").unwrap());
        let mut v2 = v.clone();
        v2["status"] = Value::String("BREAK".into());
        assert!(!parse_exchange_symbol(&v2).unwrap().tradable);
    }

    #[test]
    fn account_equity_rejects_missing_or_invalid_wallet_balance() {
        let ok: Value = serde_json::from_str(r#"{"totalWalletBalance":"5000.00000000","totalUnrealizedProfit":"-12.5"}"#).unwrap();
        assert_eq!(parse_account_equity(&ok).unwrap(), Decimal::from_str("4987.5").unwrap());
        // Missing or malformed wallet balance is an error, never equity 0.
        assert!(parse_account_equity(&serde_json::json!({})).is_err());
        assert!(parse_account_equity(&serde_json::json!({"totalWalletBalance": null})).is_err());
        assert!(parse_account_equity(&serde_json::json!({"totalWalletBalance": "not-a-number"})).is_err());
    }

    #[test]
    fn parses_order_and_algo_order_responses() {
        let o: Value = serde_json::from_str(r#"{
          "orderId": 123, "clientOrderId":"nxabc-e", "status":"FILLED",
          "executedQty":"0.5", "avgPrice":"65000.0", "cumQuote":"32500"
        }"#).unwrap();
        let parsed = parse_order_json(&o, "nxabc-e").unwrap();
        assert_eq!(parsed.status, VenueOrderStatus::Filled);
        assert_eq!(parsed.order_id, "123");
        assert_eq!(parsed.filled_qty, Decimal::from_str("0.5").unwrap());
        assert_eq!(parsed.avg_price, Decimal::from_str("65000").unwrap());

        let partial: Value = serde_json::from_str(r#"{
          "orderId": 124, "clientOrderId":"nxabc-e", "status":"PARTIALLY_FILLED",
          "executedQty":"0.25", "avgPrice":"0", "cumQuote":"16250"
        }"#).unwrap();
        let parsed = parse_order_json(&partial, "nxabc-e").unwrap();
        assert_eq!(parsed.status, VenueOrderStatus::PartiallyFilled);
        assert_eq!(parsed.order_id, "124");
        assert_eq!(parsed.avg_price, Decimal::from_str("65000").unwrap());

        let algo: Value = serde_json::from_str(r#"{
          "algoId": 999, "clientAlgoId":"nxabc-s", "algoStatus":"NEW", "algoType":"CONDITIONAL",
          "triggerPrice":"64000", "quantity":"0.5", "side":"SELL", "symbol":"BTCUSDT"
        }"#).unwrap();
        let a = parse_algo_order_json(&algo, "nxabc-s").unwrap();
        assert_eq!(a.status, VenueOrderStatus::New);
        let finished: Value = serde_json::from_str(r#"{"algoStatus":"FINISHED","executedQty":"0.5","avgPrice":"64000"}"#).unwrap();
        let a = parse_algo_order_json(&finished, "nxabc-s").unwrap();
        assert_eq!(a.status, VenueOrderStatus::Filled);
        assert_eq!(a.filled_qty, Decimal::from_str("0.5").unwrap());
    }

    #[test]
    fn triggered_algo_order_points_to_real_order() {
        let fired: Value = serde_json::from_str(r#"{"algoStatus":"FINISHED","actualOrderId":"123"}"#).unwrap();
        assert_eq!(triggered_order_id(&fired), Some("123".to_string()));
        let waiting: Value = serde_json::from_str(r#"{"algoStatus":"NEW","actualOrderId":""}"#).unwrap();
        assert_eq!(triggered_order_id(&waiting), None);
    }

    async fn mock_binance(router: axum::Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        format!("http://{addr}")
    }

    fn mock_venue(base_url: &str) -> BinanceVenue {
        let mut v = BinanceVenue::new(true, "test-key".into(), "test-secret".into(), 1);
        v.base_url = base_url.into();
        v.symbol_info.lock().unwrap().insert(
            "BTCUSDT".into(),
            SymbolInfo {
                symbol: "BTCUSDT".into(),
                tradable: true,
                step_size: Decimal::from_str("0.001").unwrap(),
                min_qty: Decimal::from_str("0.001").unwrap(),
                min_notional: Decimal::from(5),
                tick_size: Decimal::from_str("0.1").unwrap(),
            },
        );
        v
    }

    async fn order_not_found() -> impl axum::response::IntoResponse {
        (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"code": -2013, "msg": "Order does not exist."})),
        )
    }

    async fn algo_server_error() -> impl axum::response::IntoResponse {
        (
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            axum::Json(serde_json::json!({"code": -1000, "msg": "algo lookup unavailable"})),
        )
    }

    async fn algo_duplicate() -> impl axum::response::IntoResponse {
        (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"code": -4116, "msg": "Duplicate order sent."})),
        )
    }

    async fn algo_existing() -> impl axum::response::IntoResponse {
        (
            axum::http::StatusCode::OK,
            axum::Json(serde_json::json!({
                "algoId": 1, "clientAlgoId": "cid-s", "algoStatus": "NEW",
                "algoType": "CONDITIONAL", "triggerPrice": "90", "quantity": "1",
                "side": "SELL", "symbol": "BTCUSDT"
            })),
        )
    }

    #[tokio::test]
    async fn find_order_propagates_algo_lookup_error_instead_of_none() {
        let app = axum::Router::new()
            .route("/fapi/v1/order", axum::routing::get(order_not_found))
            .route("/fapi/v1/algoOrder", axum::routing::get(algo_server_error));
        let v = mock_venue(&mock_binance(app).await);
        v.remember_symbol("cid-s", "BTCUSDT");
        let err = v.find_order("cid-s").await.unwrap_err();
        assert!(matches!(err, VenueError::Network(_)), "{err:?}");
        assert!(err.to_string().contains("algo lookup unavailable"));
    }

    fn stop_order(client_id: &str) -> ProtectiveOrder {
        ProtectiveOrder {
            client_id: client_id.into(),
            symbol: "BTCUSDT".into(),
            side: Side::Long,
            kind: ProtectiveKind::StopMarket,
            qty: Decimal::ONE,
            trigger: Decimal::from(90),
        }
    }

    #[tokio::test]
    async fn duplicate_stop_with_failed_lookup_is_ambiguous_retry_not_absent() {
        let app = axum::Router::new().route(
            "/fapi/v1/algoOrder",
            axum::routing::get(algo_server_error).post(algo_duplicate),
        );
        let v = mock_venue(&mock_binance(app).await);
        let err = v.place_stop(&stop_order("cid-s")).await.unwrap_err();
        assert!(err.is_ambiguous(), "lookup failure must be retried, got {err:?}");
        assert!(err.to_string().contains("lookup failed"));
        assert!(err.to_string().contains("algo lookup unavailable"));
    }

    #[tokio::test]
    async fn duplicate_protection_stop_with_failed_lookup_is_ambiguous_retry() {
        let app = axum::Router::new().route(
            "/fapi/v1/algoOrder",
            axum::routing::get(algo_server_error).post(algo_duplicate),
        );
        let v = mock_venue(&mock_binance(app).await);
        let pos = Position {
            client_id_base: "cid".into(),
            symbol: "BTCUSDT".into(),
            side: Side::Long,
            qty: Decimal::ONE,
            entry_price: Decimal::from(100),
            stop: Decimal::from(90),
            take_profit: None,
        };
        let err = v.place_protection(&pos).await.unwrap_err();
        assert!(err.is_ambiguous(), "lookup failure must be retried, got {err:?}");
        assert!(err.to_string().contains("lookup failed"));
    }

    async fn margin_already_isolated() -> impl axum::response::IntoResponse {
        (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"code": -4046, "msg": "No need to change margin type."})),
        )
    }

    async fn margin_cannot_change() -> impl axum::response::IntoResponse {
        (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"code": -4047, "msg": "Margin type cannot be changed if there exists position."})),
        )
    }

    async fn leverage_three(
        axum::extract::Query(params): axum::extract::Query<HashMap<String, String>>,
    ) -> impl axum::response::IntoResponse {
        assert_eq!(params.get("leverage").map(String::as_str), Some("3"));
        (axum::http::StatusCode::OK, axum::Json(serde_json::json!({"leverage": "3", "maxNotionalValue": "50"})))
    }

    #[tokio::test]
    async fn entry_setup_accepts_already_isolated_and_sets_configured_leverage() {
        let app = axum::Router::new()
            .route("/fapi/v1/marginType", axum::routing::post(margin_already_isolated))
            .route("/fapi/v1/leverage", axum::routing::post(leverage_three));
        let mut v = mock_venue(&mock_binance(app).await);
        v.leverage = 3;
        v.configure_isolated_leverage("BTCUSDT").await.unwrap();
    }

    #[tokio::test]
    async fn entry_setup_refuses_when_isolated_margin_cannot_be_set() {
        let app = axum::Router::new()
            .route("/fapi/v1/marginType", axum::routing::post(margin_cannot_change));
        let mut v = mock_venue(&mock_binance(app).await);
        v.leverage = 3;
        let err = v.configure_isolated_leverage("BTCUSDT").await.unwrap_err();
        assert!(err.to_string().contains("ISOLATED"), "{err}");
        assert!(err.to_string().contains("-4047"), "{err}");
    }

    #[tokio::test]
    async fn duplicate_stop_with_existing_order_is_idempotent_success() {
        let app = axum::Router::new().route(
            "/fapi/v1/algoOrder",
            axum::routing::get(algo_existing).post(algo_duplicate),
        );
        let v = mock_venue(&mock_binance(app).await);
        v.place_stop(&stop_order("cid-s")).await.unwrap();
    }
}
