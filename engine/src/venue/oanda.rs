//! OANDA v20 forex adapter (practice or live).
//! - Market hours: closed on weekends (Fri 21:00 UTC .. Sun 21:00 UTC); `rules()` reports
//!   `tradable = false` outside hours so the risk gate rejects.
//! - Account currency conversion: pairs quoted in another currency convert using the
//!   `${quote}_${accountCurrency}` midpoint (inverted when only the reverse exists).
//! - Protection: stop-loss and take-profit are attached to the filled trade as dependent
//!   orders (`PUT /v3/accounts/{account}/trades/@{clientId}/orders`).
//! - Order lookup by client id uses the `@{clientId}` order specifier.

use super::{
    AccountSnapshot, Fill, Order, Position, ProtectiveKind, ProtectiveOrder, Rules, Venue, VenueError,
    VenueOrder, VenueOrderStatus, VenuePosition,
};
use crate::executor::now_ms;
use crate::signal::{dec_str::parse_decimal, Entry, Side};
use async_trait::async_trait;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

pub const PRACTICE: &str = "https://api-fxpractice.oanda.com";
pub const LIVE: &str = "https://api-fxtrade.oanda.com";

/// Normalize "eur/usd", "EUR-USD" or "EUR_USD" to OANDA's "EUR_USD".
pub fn normalize_instrument(symbol: &str) -> String {
    let s = symbol.trim().to_ascii_uppercase().replace(['/', '-', ' '], "_");
    if s.contains('_') {
        s
    } else if s.len() == 6 && s.chars().all(|c| c.is_ascii_alphabetic()) {
        format!("{}_{}", &s[..3], &s[3..])
    } else {
        s
    }
}

/// Forex market hours in UTC. Closed Saturday, after Friday 21:00 UTC, and before Sunday 21:00 UTC.
pub fn forex_market_open(now_ms: i64) -> bool {
    let secs = now_ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let hour = secs.rem_euclid(86_400) / 3600;
    // 1970-01-01 was a Thursday; with Sunday = 0 the weekday is (days + 4) % 7.
    let weekday = (days + 4).rem_euclid(7);
    if weekday == 6 {
        return false; // Saturday
    }
    if weekday == 5 && hour >= 21 {
        return false; // Friday after close
    }
    if weekday == 0 && hour < 21 {
        return false; // Sunday before open
    }
    true
}

fn fmt_dec(d: Decimal) -> String {
    d.normalize().to_string()
}

fn dependent_base(client_id: &str) -> Option<&str> {
    let (base, tail) = client_id.rsplit_once('-')?;
    let is_dep = tail == "s"
        || tail == "t"
        || tail == "p1"
        || tail == "p2"
        || tail.strip_prefix('s').map(|r| !r.is_empty() && r.chars().all(|c| c.is_ascii_digit())).unwrap_or(false);
    if is_dep { Some(base) } else { None }
}

/// Build the JSON body for `POST /v3/accounts/{account}/orders`.
/// Long units are positive, short units negative.
pub fn entry_order_payload(order: &Order) -> Value {
    let units = match order.side {
        Side::Long => order.qty,
        Side::Short => -order.qty,
    };
    let mut o = serde_json::Map::new();
    o.insert("instrument".into(), json!(normalize_instrument(&order.symbol)));
    o.insert("units".into(), json!(fmt_dec(units)));
    o.insert("positionFill".into(), json!("DEFAULT"));
    o.insert("clientExtensions".into(), json!({ "id": order.client_id }));
    o.insert("tradeClientExtensions".into(), json!({ "id": order.client_id }));
    match &order.entry {
        Entry::Market => {
            o.insert("type".into(), json!("MARKET"));
            o.insert("timeInForce".into(), json!("FOK"));
        }
        Entry::Limit { price } => {
            o.insert("type".into(), json!("LIMIT"));
            o.insert("price".into(), json!(fmt_dec(*price)));
            o.insert("timeInForce".into(), json!("GTC"));
        }
    }
    Value::Object(o)
}

/// Dependent stop-loss / take-profit orders for an open trade.
pub fn protection_payload(pos: &Position) -> Value {
    let mut body = serde_json::Map::new();
    body.insert(
        "stopLoss".into(),
        json!({ "price": fmt_dec(pos.stop), "timeInForce": "GTC", "clientExtensions": { "id": format!("{}-s", pos.client_id_base) } }),
    );
    if let Some(tp) = pos.take_profit {
        body.insert(
            "takeProfit".into(),
            json!({ "price": fmt_dec(tp), "timeInForce": "GTC", "clientExtensions": { "id": format!("{}-t", pos.client_id_base) } }),
        );
    }
    Value::Object(body)
}

pub fn map_order_state(state: &str) -> VenueOrderStatus {
    match state.to_ascii_uppercase().as_str() {
        "PENDING" | "TRIGGERED" => VenueOrderStatus::New,
        "PARTIALLY_FILLED" => VenueOrderStatus::PartiallyFilled,
        "FILLED" => VenueOrderStatus::Filled,
        "CANCELLED" | "CANCELED" => VenueOrderStatus::Canceled,
        "REJECTED" => VenueOrderStatus::Rejected,
        "EXPIRED" => VenueOrderStatus::Expired,
        _ => VenueOrderStatus::New,
    }
}

pub struct OandaVenue {
    token: String,
    account_id: String,
    base_url: String,
    client: reqwest::Client,
    account_currency: Mutex<Option<String>>,
    fx_cache: Mutex<HashMap<String, (Decimal, i64)>>,
}

impl OandaVenue {
    pub fn new(practice: bool, token: String, account_id: String) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            token,
            account_id,
            base_url: if practice { PRACTICE.into() } else { LIVE.into() },
            client,
            account_currency: Mutex::new(None),
            fx_cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn from_env(practice: bool) -> Self {
        Self::new(
            practice,
            std::env::var("NEXUS_OANDA_TOKEN").unwrap_or_default(),
            std::env::var("NEXUS_OANDA_ACCOUNT").unwrap_or_default(),
        )
    }

    async fn request(
        &self,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
    ) -> Result<Value, VenueError> {
        if self.token.is_empty() || self.account_id.is_empty() {
            return Err(VenueError::Rejected(
                "NEXUS_OANDA_TOKEN / NEXUS_OANDA_ACCOUNT are not set in the environment".into(),
            ));
        }
        let mut url = format!("{}{}", self.base_url, path.replace("{acct}", &self.account_id));
        if !query.is_empty() {
            let qs = serde_urlencoded::to_string(query).map_err(|e| VenueError::Other(e.to_string()))?;
            url.push('?');
            url.push_str(&qs);
        }
        let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| VenueError::Other(e.to_string()))?;
        let mut req = self
            .client
            .request(m, &url)
            .header("Authorization", format!("Bearer {}", self.token))
            .header("Content-Type", "application/json");
        if let Some(b) = body {
            req = req.json(&b);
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
        let json: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if !status.is_success() {
            let msg = json
                .get("errorMessage")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| text.chars().take(200).collect());
            let code = json.get("errorCode").and_then(|x| x.as_str()).unwrap_or("");
            let detail = format!("HTTP {} {} {}", status.as_u16(), code, msg);
            if status.is_server_error() {
                return Err(VenueError::Network(detail));
            }
            return Err(VenueError::Rejected(detail));
        }
        if let Some(err) = json.get("errorMessage").and_then(|x| x.as_str()) {
            return Err(VenueError::Rejected(format!("{err}")));
        }
        Ok(json)
    }

    async fn get_account_currency(&self) -> Result<String, VenueError> {
        if let Some(c) = self.account_currency.lock().unwrap().clone() {
            return Ok(c);
        }
        let summary = self.request("GET", "/v3/accounts/{acct}/summary", &[], None).await?;
        let ccy = summary
            .get("account")
            .and_then(|a| a.get("currency"))
            .and_then(|x| x.as_str())
            .unwrap_or("USD")
            .to_string();
        *self.account_currency.lock().unwrap() = Some(ccy.clone());
        Ok(ccy)
    }

    async fn pricing_mid(&self, instrument: &str) -> Result<Decimal, VenueError> {
        let q = [("instruments", instrument)];
        let res = self.request("GET", "/v3/accounts/{acct}/pricing", &q, None).await?;
        let p = res.get("prices").and_then(|x| x.as_array()).and_then(|a| a.first())
            .ok_or_else(|| VenueError::Rejected(format!("no pricing for {instrument}")))?;
        let bid = p
            .get("bids")
            .and_then(|b| b.as_array())
            .and_then(|a| a.first())
            .and_then(|x| x.get("price"))
            .and_then(|x| x.as_str())
            .and_then(|s| parse_decimal(s).ok())
            .unwrap_or(Decimal::ZERO);
        let ask = p
            .get("asks")
            .and_then(|b| b.as_array())
            .and_then(|a| a.first())
            .and_then(|x| x.get("price"))
            .and_then(|x| x.as_str())
            .and_then(|s| parse_decimal(s).ok())
            .unwrap_or(Decimal::ZERO);
        if bid > Decimal::ZERO && ask > Decimal::ZERO {
            Ok((bid + ask) / Decimal::from(2))
        } else {
            Err(VenueError::Rejected(format!("incomplete pricing for {instrument}")))
        }
    }

    /// Convert one unit of `quote` currency into the account currency.
    async fn conversion_rate(&self, quote: &str, acct_ccy: &str) -> Result<Decimal, VenueError> {
        if quote.eq_ignore_ascii_case(acct_ccy) {
            return Ok(Decimal::ONE);
        }
        let key = format!("{quote}_{acct_ccy}");
        {
            let cache = self.fx_cache.lock().unwrap();
            if let Some((rate, ts)) = cache.get(&key) {
                if now_ms() - ts < 60_000 {
                    return Ok(*rate);
                }
            }
        }
        let rate = match self.pricing_mid(&format!("{quote}_{acct_ccy}")).await {
            Ok(mid) if mid > Decimal::ZERO => mid,
            _ => {
                let inv = self.pricing_mid(&format!("{acct_ccy}_{quote}")).await?;
                if inv <= Decimal::ZERO {
                    return Err(VenueError::Rejected(format!("no conversion rate for {quote} -> {acct_ccy}")));
                }
                Decimal::ONE / inv
            }
        };
        self.fx_cache.lock().unwrap().insert(key, (rate, now_ms()));
        Ok(rate)
    }

    /// Dependent stop/target orders live inside the trade; look them up via the trade's
    /// client id (`@{base}`) and map them to the venue-neutral order shape.
    async fn find_dependent_order(&self, client_id: &str) -> Result<Option<VenueOrder>, VenueError> {
        let base = client_id.trim_end_matches("-s").trim_end_matches("-t");
        let is_stop = client_id.ends_with("-s");
        let path = format!("/v3/accounts/{{acct}}/trades/%40{base}");
        match self.request("GET", &path, &[], None).await {
            Ok(res) => {
                let Some(trade) = res.get("trade").filter(|v| !v.is_null()) else { return Ok(None) };
                let key = if is_stop { "stopLossOrder" } else { "takeProfitOrder" };
                let child = trade.get(key).filter(|v| !v.is_null());
                if let Some(o) = child {
                    let state = o.get("state").and_then(|x| x.as_str()).unwrap_or("PENDING");
                    let status = map_order_state(state);
                    let units = o
                        .get("units")
                        .and_then(|x| x.as_str())
                        .and_then(|s| parse_decimal(s).ok())
                        .map(|d| d.abs())
                        .unwrap_or(Decimal::ZERO);
                    let avg_price = o
                        .get("price")
                        .and_then(|x| x.as_str())
                        .and_then(|s| parse_decimal(s).ok())
                        .unwrap_or(Decimal::ZERO);
                    let filled_qty = if matches!(status, VenueOrderStatus::Filled | VenueOrderStatus::PartiallyFilled) {
                        units
                    } else {
                        Decimal::ZERO
                    };
                    return Ok(Some(VenueOrder { client_id: client_id.to_string(), order_id: client_id.to_string(), status, filled_qty, avg_price }));
                }
                // Trade is already closed and the dependent order was removed after filling.
                let trade_state = trade.get("state").and_then(|x| x.as_str()).unwrap_or("OPEN");
                if trade_state.eq_ignore_ascii_case("CLOSED") {
                    let units = trade
                        .get("initialUnits")
                        .and_then(|x| x.as_str())
                        .and_then(|s| parse_decimal(s).ok())
                        .map(|d| d.abs())
                        .unwrap_or(Decimal::ZERO);
                    let avg_price = trade
                        .get("averageClosePrice")
                        .and_then(|x| x.as_str())
                        .and_then(|s| parse_decimal(s).ok())
                        .unwrap_or(Decimal::ZERO);
                    return Ok(Some(VenueOrder {
                        client_id: client_id.to_string(),
                        order_id: client_id.to_string(),
                        status: VenueOrderStatus::Filled,
                        filled_qty: units,
                        avg_price,
                    }));
                }
                Ok(None)
            }
            Err(VenueError::Rejected(m)) if oanda_not_found(&m) => Ok(None),
            Err(e) => Err(e),
        }
    }
}

fn oanda_not_found(msg: &str) -> bool {
    let low = msg.to_lowercase();
    msg.contains("404")
        || msg.contains("ORDER_DOES_NOT_EXIST")
        || low.contains("not found")
        || low.contains("does not exist")
        || low.contains("closed trade")
}

#[async_trait]
impl Venue for OandaVenue {
    fn name(&self) -> &'static str {
        "oanda"
    }

    async fn rules(&self, symbol: &str) -> Result<Rules, VenueError> {
        let inst = normalize_instrument(symbol);
        let open = forex_market_open(now_ms());
        let q = [("instruments", inst.as_str())];
        let res = self.request("GET", "/v3/accounts/{acct}/pricing", &q, None).await?;
        let p = res
            .get("prices")
            .and_then(|x| x.as_array())
            .and_then(|a| a.first())
            .ok_or_else(|| VenueError::Rejected(format!("{inst} is not available at OANDA")))?;
        let bid = p
            .get("bids")
            .and_then(|b| b.as_array())
            .and_then(|a| a.first())
            .and_then(|x| x.get("price"))
            .and_then(|x| x.as_str())
            .and_then(|s| parse_decimal(s).ok())
            .unwrap_or(Decimal::ZERO);
        let ask = p
            .get("asks")
            .and_then(|b| b.as_array())
            .and_then(|a| a.first())
            .and_then(|x| x.get("price"))
            .and_then(|x| x.as_str())
            .and_then(|s| parse_decimal(s).ok())
            .unwrap_or(Decimal::ZERO);
        let mid = if bid > Decimal::ZERO && ask > Decimal::ZERO { (bid + ask) / Decimal::from(2) } else { Decimal::ZERO };
        let spread_pct = if mid > Decimal::ZERO && ask >= bid {
            ((ask - bid) / mid) * Decimal::from(100)
        } else {
            Decimal::ZERO
        };
        let acct_ccy = self.get_account_currency().await?;
        let parts: Vec<&str> = inst.split('_').collect();
        let quote = parts.get(1).copied().unwrap_or("");
        let conversion_rate = if quote.is_empty() {
            Decimal::ONE
        } else {
            self.conversion_rate(quote, &acct_ccy).await?
        };
        let tick = if mid >= Decimal::from(10) {
            Decimal::new(1, 2)
        } else if mid >= Decimal::ONE {
            Decimal::new(1, 4)
        } else {
            Decimal::new(1, 5)
        };
        Ok(Rules {
            tradable: open && mid > Decimal::ZERO,
            last_price: mid,
            spread_pct,
            step_size: Decimal::ONE, // OANDA units are whole units
            min_qty: Decimal::ONE,
            min_notional: Decimal::ONE,
            tick_size: tick,
            max_leverage: Decimal::from(30),
            conversion_rate,
            note: if open { None } else { Some("forex market closed (weekend)".into()) },
            price_as_of_ms: None,
            last_candle_close_ms: None,
        })
    }

    async fn account(&self) -> Result<AccountSnapshot, VenueError> {
        let acct_ccy = self.get_account_currency().await?;
        let summary = self.request("GET", "/v3/accounts/{acct}/summary", &[], None).await?;
        let a = summary.get("account").cloned().unwrap_or(Value::Null);
        let num = |k: &str| -> Decimal {
            a.get(k).and_then(|x| x.as_str()).and_then(|s| parse_decimal(s).ok()).unwrap_or(Decimal::ZERO)
        };
        let equity = {
            let nav = num("NAV");
            if nav > Decimal::ZERO { nav } else { num("balance") }
        };
        let pos_res = self.request("GET", "/v3/accounts/{acct}/openPositions", &[], None).await?;
        let mut positions = Vec::new();
        let mut exposure = Decimal::ZERO;
        if let Some(arr) = pos_res.get("positions").and_then(|x| x.as_array()) {
            for p in arr {
                let instrument = p.get("instrument").and_then(|x| x.as_str()).unwrap_or("").to_string();
                let long_units = p
                    .get("long")
                    .and_then(|l| l.get("units"))
                    .and_then(|x| x.as_str())
                    .and_then(|s| parse_decimal(s).ok())
                    .unwrap_or(Decimal::ZERO);
                let short_units = p
                    .get("short")
                    .and_then(|l| l.get("units"))
                    .and_then(|x| x.as_str())
                    .and_then(|s| parse_decimal(s).ok())
                    .unwrap_or(Decimal::ZERO);
                let long_price = p
                    .get("long")
                    .and_then(|l| l.get("averagePrice"))
                    .and_then(|x| x.as_str())
                    .and_then(|s| parse_decimal(s).ok())
                    .unwrap_or(Decimal::ZERO);
                let short_price = p
                    .get("short")
                    .and_then(|l| l.get("averagePrice"))
                    .and_then(|x| x.as_str())
                    .and_then(|s| parse_decimal(s).ok())
                    .unwrap_or(Decimal::ZERO);
                let quote = instrument.split('_').nth(1).unwrap_or("");
                let rate = self.conversion_rate(quote, &acct_ccy).await.unwrap_or(Decimal::ONE);
                if long_units != Decimal::ZERO {
                    positions.push(VenuePosition { symbol: instrument.clone(), side: Side::Long, qty: long_units.abs(), entry_price: long_price });
                    exposure += long_units.abs() * long_price * rate;
                }
                if short_units != Decimal::ZERO {
                    positions.push(VenuePosition { symbol: instrument.clone(), side: Side::Short, qty: short_units.abs(), entry_price: short_price });
                    exposure += short_units.abs() * short_price * rate;
                }
            }
        }
        Ok(AccountSnapshot { equity, account_currency: acct_ccy, positions, exposure_account: exposure })
    }

    async fn place_entry(&self, order: &Order) -> Result<Fill, VenueError> {
        let payload = json!({ "order": entry_order_payload(order) });
        let res = self
            .request("POST", "/v3/accounts/{acct}/orders", &[], Some(payload))
            .await?;
        if let Some(rej) = res.get("orderRejectTransaction").filter(|v| !v.is_null()) {
            let reason = rej.get("rejectReason").and_then(|x| x.as_str()).unwrap_or("order rejected");
            return Err(VenueError::Rejected(reason.to_string()));
        }
        if let Some(cancel) = res.get("orderCancelTransaction").filter(|v| !v.is_null()) {
            if res.get("orderFillTransaction").map(|v| v.is_null()).unwrap_or(true) {
                let reason = cancel.get("reason").and_then(|x| x.as_str()).unwrap_or("order cancelled");
                return Err(VenueError::Rejected(reason.to_string()));
            }
        }
        if let Some(fill) = res.get("orderFillTransaction").filter(|v| !v.is_null()) {
            let units = fill
                .get("units")
                .and_then(|x| x.as_str())
                .and_then(|s| parse_decimal(s).ok())
                .unwrap_or(Decimal::ZERO)
                .abs();
            let price = fill
                .get("price")
                .and_then(|x| x.as_str())
                .and_then(|s| parse_decimal(s).ok())
                .unwrap_or(Decimal::ZERO);
            if units > Decimal::ZERO {
                return Ok(Fill { order_id: order.client_id.clone(), filled_qty: units, avg_price: price, status: VenueOrderStatus::Filled });
            }
        }
        // LIMIT order resting on the book.
        if res.get("orderCreateTransaction").filter(|v| !v.is_null()).is_some() {
            return Ok(Fill { order_id: order.client_id.clone(), filled_qty: Decimal::ZERO, avg_price: Decimal::ZERO, status: VenueOrderStatus::New });
        }
        Ok(Fill { order_id: order.client_id.clone(), filled_qty: Decimal::ZERO, avg_price: Decimal::ZERO, status: VenueOrderStatus::New })
    }

    async fn place_protection(&self, pos: &Position) -> Result<(), VenueError> {
        let inst = normalize_instrument(&pos.symbol);
        let spec = format!("@{}-", pos.client_id_base);
        // The trade client id is the base id; the trailing '-' is stripped below. Build path safely.
        let _ = spec;
        let path = format!("/v3/accounts/{{acct}}/trades/%40{}/orders", pos.client_id_base);
        let body = protection_payload(pos);
        let res = self.request("PUT", &path, &[], Some(body)).await.map_err(|e| VenueError::ProtectionFailed(format!("{inst}: {e}")))?;
        // OANDA may return 200 with an errorMessage inside for invalid dependent orders.
        if res.get("errorMessage").and_then(|x| x.as_str()).is_some() {
            return Err(VenueError::ProtectionFailed(inst));
        }
        Ok(())
    }

    async fn place_stop(&self, order: &ProtectiveOrder) -> Result<(), VenueError> {
        let inst = normalize_instrument(&order.symbol);
        let base = order.client_id.rsplit_once('-').map(|(b, _)| b).unwrap_or(&order.client_id);
        let path = format!("/v3/accounts/{{acct}}/trades/%40{base}/orders");
        let body = json!({
            "stopLoss": {
                "price": fmt_dec(order.trigger),
                "timeInForce": "GTC",
                "clientExtensions": { "id": order.client_id }
            }
        });
        let _ = inst;
        let res = self.request("PUT", &path, &[], Some(body)).await
            .map_err(|e| VenueError::ProtectionFailed(format!("stop update: {e}")))?;
        if let Some(msg) = res.get("errorMessage").and_then(|x| x.as_str()) {
            return Err(VenueError::ProtectionFailed(msg.to_string()));
        }
        Ok(())
    }

    async fn place_take_profit(&self, order: &ProtectiveOrder) -> Result<(), VenueError> {
        let inst = normalize_instrument(&order.symbol);
        let base = order.client_id.rsplit_once('-').map(|(b, _)| b).unwrap_or(&order.client_id);
        let path = format!("/v3/accounts/{{acct}}/trades/%40{base}/orders");
        let body = match order.kind {
            ProtectiveKind::TakeProfitMarket => json!({
                "takeProfit": {
                    "price": fmt_dec(order.trigger),
                    "timeInForce": "GTC",
                    "clientExtensions": { "id": order.client_id }
                }
            }),
            ProtectiveKind::StopMarket => json!({
                "stopLoss": {
                    "price": fmt_dec(order.trigger),
                    "timeInForce": "GTC",
                    "clientExtensions": { "id": order.client_id }
                }
            }),
        };
        let _ = inst;
        let res = self.request("PUT", &path, &[], Some(body)).await
            .map_err(|e| VenueError::ProtectionFailed(format!("take-profit update: {e}")))?;
        if let Some(msg) = res.get("errorMessage").and_then(|x| x.as_str()) {
            return Err(VenueError::ProtectionFailed(msg.to_string()));
        }
        Ok(())
    }

    async fn find_order(&self, client_id: &str) -> Result<Option<VenueOrder>, VenueError> {
        if dependent_base(client_id).is_some() {
            return self.find_dependent_order(client_id).await;
        }
        let path = format!("/v3/accounts/{{acct}}/orders/%40{client_id}");
        match self.request("GET", &path, &[], None).await {
            Ok(res) => {
                let Some(o) = res.get("order") else { return Ok(None) };
                if o.is_null() {
                    return Ok(None);
                }
                let state = o.get("state").and_then(|x| x.as_str()).unwrap_or("PENDING");
                let status = map_order_state(state);
                let units = o
                    .get("units")
                    .and_then(|x| x.as_str())
                    .and_then(|s| parse_decimal(s).ok())
                    .unwrap_or(Decimal::ZERO)
                    .abs();
                let filled_field = o
                    .get("filledQty")
                    .or_else(|| o.get("executedQty"))
                    .and_then(|x| x.as_str())
                    .and_then(|s| parse_decimal(s).ok())
                    .map(|d| d.abs());
                let filled_qty = if let Some(f) = filled_field {
                    f
                } else if matches!(status, VenueOrderStatus::Filled | VenueOrderStatus::PartiallyFilled) {
                    units
                } else {
                    Decimal::ZERO
                };
                let avg_price = o
                    .get("avgFillPrice")
                    .or_else(|| o.get("averagePrice"))
                    .or_else(|| o.get("price"))
                    .and_then(|x| x.as_str())
                    .and_then(|s| parse_decimal(s).ok())
                    .unwrap_or(Decimal::ZERO);
                Ok(Some(VenueOrder { client_id: client_id.to_string(), order_id: client_id.to_string(), status, filled_qty, avg_price }))
            }
            Err(VenueError::Rejected(m)) if oanda_not_found(&m) => Ok(None),
            Err(e) => Err(e),
        }
    }

    async fn cancel_order(&self, client_id: &str) -> Result<(), VenueError> {
        if let Some(base) = dependent_base(client_id) {
            let path = format!("/v3/accounts/{{acct}}/trades/%40{base}/orders");
            let body = if client_id.ends_with("-s") || client_id.rsplit_once('-').map(|(_, t)| t.starts_with('s')).unwrap_or(false) {
                json!({ "stopLoss": null })
            } else {
                json!({ "takeProfit": null })
            };
            match self.request("PUT", &path, &[], Some(body)).await {
                Ok(_) => Ok(()),
                Err(VenueError::Rejected(m)) if oanda_not_found(&m) => Ok(()),
                Err(e) => Err(e),
            }
        } else {
            let path = format!("/v3/accounts/{{acct}}/orders/%40{client_id}/cancel");
            match self.request("PUT", &path, &[], None).await {
                Ok(_) => Ok(()),
                Err(VenueError::Rejected(m)) if oanda_not_found(&m) => Ok(()),
                Err(e) => Err(e),
            }
        }
    }

    async fn close(&self, symbol: &str) -> Result<Option<VenueOrder>, VenueError> {
        let inst = normalize_instrument(symbol);
        // Close any open long/short position on this instrument.
        let pos_path = format!("/v3/accounts/{{acct}}/positions/{inst}");
        match self.request("GET", &pos_path, &[], None).await {
            Ok(res) => {
                if let Some(p) = res.get("position").filter(|v| !v.is_null()) {
                    let long_units = p
                        .get("long")
                        .and_then(|l| l.get("units"))
                        .and_then(|x| x.as_str())
                        .and_then(|s| parse_decimal(s).ok())
                        .unwrap_or(Decimal::ZERO);
                    let short_units = p
                        .get("short")
                        .and_then(|l| l.get("units"))
                        .and_then(|x| x.as_str())
                        .and_then(|s| parse_decimal(s).ok())
                        .unwrap_or(Decimal::ZERO);
                    let mut body = serde_json::Map::new();
                    if long_units != Decimal::ZERO {
                        body.insert("longUnits".into(), json!("ALL"));
                    }
                    if short_units != Decimal::ZERO {
                        body.insert("shortUnits".into(), json!("ALL"));
                    }
                    if !body.is_empty() {
                        let close_path = format!("/v3/accounts/{{acct}}/positions/{inst}/close");
                        self.request("PUT", &close_path, &[], Some(Value::Object(body))).await?;
                    }
                }
            }
            Err(VenueError::Rejected(m)) if m.contains("404") || m.to_lowercase().contains("not found") => {}
            Err(e) => return Err(e),
        }
        // Cancel pending orders for this instrument.
        if let Ok(res) = self.request("GET", "/v3/accounts/{acct}/pendingOrders", &[], None).await {
            if let Some(arr) = res.get("orders").and_then(|x| x.as_array()) {
                for o in arr {
                    let o_inst = o.get("instrument").and_then(|x| x.as_str()).unwrap_or("");
                    let id = o.get("id").and_then(|x| x.as_str()).unwrap_or("");
                    if o_inst == inst && !id.is_empty() {
                        let path = format!("/v3/accounts/{{acct}}/orders/{id}/cancel");
                        let _ = self.request("PUT", &path, &[], None).await;
                    }
                }
            }
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instrument_normalization_accepts_slash_dash_and_plain() {
        assert_eq!(normalize_instrument("eur/usd"), "EUR_USD");
        assert_eq!(normalize_instrument("EUR-USD"), "EUR_USD");
        assert_eq!(normalize_instrument("EUR_USD"), "EUR_USD");
        assert_eq!(normalize_instrument("usdjpy"), "USD_JPY");
    }

    #[test]
    fn market_hours_weekend_and_rollover() {
        // day 0 = Thursday 1970-01-01
        let t = |days: i64, hour: i64| (days * 86_400 + hour * 3_600) * 1000;
        assert!(forex_market_open(t(0, 12))); // Thursday
        assert!(forex_market_open(t(1, 20))); // Friday before 21:00
        assert!(!forex_market_open(t(1, 21))); // Friday 21:00 close
        assert!(!forex_market_open(t(2, 12))); // Saturday
        assert!(!forex_market_open(t(3, 12))); // Sunday before open
        assert!(!forex_market_open(t(3, 20))); // Sunday 20:59 still closed
        assert!(forex_market_open(t(3, 21))); // Sunday 21:00 open
        assert!(forex_market_open(t(4, 2))); // Monday
    }

    #[test]
    fn entry_payload_signed_units_and_client_ids() {
        let long = Order {
            client_id: "nxabc-e".into(),
            symbol: "EUR/USD".into(),
            side: Side::Long,
            qty: Decimal::from(1500),
            entry: Entry::Market,
            reduce_only: false,
        };
        let p = entry_order_payload(&long);
        assert_eq!(p["instrument"], "EUR_USD");
        assert_eq!(p["units"], "1500");
        assert_eq!(p["type"], "MARKET");
        assert_eq!(p["clientExtensions"]["id"], "nxabc-e");
        assert_eq!(p["tradeClientExtensions"]["id"], "nxabc-e");

        let short_limit = Order {
            client_id: "nxdef-e".into(),
            symbol: "usd_jpy".into(),
            side: Side::Short,
            qty: Decimal::from(2000),
            entry: Entry::Limit { price: Decimal::from_str_exact("150.25").unwrap() },
            reduce_only: false,
        };
        let p = entry_order_payload(&short_limit);
        assert_eq!(p["units"], "-2000");
        assert_eq!(p["type"], "LIMIT");
        assert_eq!(p["price"], "150.25");
        assert_eq!(p["timeInForce"], "GTC");
    }

    #[test]
    fn protection_payload_has_stop_and_optional_target() {
        let pos = Position {
            client_id_base: "nxabc".into(),
            symbol: "EUR_USD".into(),
            side: Side::Long,
            qty: Decimal::from(1000),
            entry_price: Decimal::from_str_exact("1.1").unwrap(),
            stop: Decimal::from_str_exact("1.0950").unwrap(),
            take_profit: Some(Decimal::from_str_exact("1.1120").unwrap()),
        };
        let p = protection_payload(&pos);
        assert_eq!(p["stopLoss"]["price"], "1.095");
        assert_eq!(p["stopLoss"]["clientExtensions"]["id"], "nxabc-s");
        assert_eq!(p["takeProfit"]["price"], "1.112");
        let mut no_tp = pos.clone();
        no_tp.take_profit = None;
        let p = protection_payload(&no_tp);
        assert!(p.get("takeProfit").is_none());
    }

    #[test]
    fn order_state_mapping() {
        assert_eq!(map_order_state("PENDING"), VenueOrderStatus::New);
        assert_eq!(map_order_state("FILLED"), VenueOrderStatus::Filled);
        assert_eq!(map_order_state("CANCELLED"), VenueOrderStatus::Canceled);
        assert_eq!(map_order_state("REJECTED"), VenueOrderStatus::Rejected);
    }
}
