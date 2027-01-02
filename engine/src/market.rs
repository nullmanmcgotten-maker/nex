//! Phase 6 speed: Binance candle WebSocket stream, in-memory recent closed candles,
//! final only when the exchange marks the candle closed (`k.x == true`), reconnect backfill.
//! Re-runs on a fixed window of recent closed candles; the same window can be fed to the
//! strategy/backtest so both see identical inputs.

use futures_util::StreamExt;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Candle {
    pub open_time: i64,
    pub close_time: i64,
    pub open: Decimal,
    pub high: Decimal,
    pub low: Decimal,
    pub close: Decimal,
    pub volume: Decimal,
}

#[derive(Clone, Debug)]
pub struct KlineEvent {
    pub symbol: String,
    pub interval: String,
    pub closed: bool,
    pub candle: Candle,
}

fn dec_val(v: &Value) -> Option<Decimal> {
    match v {
        Value::String(s) => Decimal::from_str(s).ok(),
        Value::Number(n) => n.to_string().parse::<Decimal>().ok(),
        _ => None,
    }
}

/// Parse a Binance kline event (raw or combined-stream wrapper). `closed` is true ONLY when
/// the exchange sets `k.x = true`; a forming candle is never treated as final.
pub fn parse_kline_message(text: &str) -> Option<KlineEvent> {
    let root: Value = serde_json::from_str(text).ok()?;
    let v = root.get("data").unwrap_or(&root);
    if let Some(e) = v.get("e").and_then(|x| x.as_str()) {
        if e != "kline" {
            return None;
        }
    }
    let k = v.get("k")?;
    let symbol = v
        .get("s")
        .and_then(|x| x.as_str())
        .or_else(|| k.get("s").and_then(|x| x.as_str()))?
        .to_string();
    let interval = k.get("i").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let candle = Candle {
        open_time: k.get("t")?.as_i64()?,
        close_time: k.get("T")?.as_i64()?,
        open: dec_val(k.get("o")?)?,
        high: dec_val(k.get("h")?)?,
        low: dec_val(k.get("l")?)?,
        close: dec_val(k.get("c")?)?,
        volume: dec_val(k.get("v")?)?,
    };
    let closed = k.get("x").and_then(|x| x.as_bool()).unwrap_or(false);
    Some(KlineEvent { symbol, interval, closed, candle })
}

/// Parse a REST /fapi/v1/klines array. Only candles whose closeTime is already in the past
/// are returned (the last REST row is usually the still-forming candle).
pub fn parse_klines_rest(value: &Value, now_ms: i64) -> Vec<Candle> {
    let Some(arr) = value.as_array() else { return Vec::new() };
    let mut out = Vec::new();
    for row in arr {
        let Some(a) = row.as_array() else { continue };
        if a.len() < 7 {
            continue;
        }
        let open_time = a[0].as_i64().unwrap_or(0);
        let close_time = a[6].as_i64().unwrap_or(0);
        if close_time <= 0 || close_time >= now_ms {
            continue; // still forming / not final
        }
        let (Some(open), Some(high), Some(low), Some(close), Some(volume)) = (
            dec_val(&a[1]),
            dec_val(&a[2]),
            dec_val(&a[3]),
            dec_val(&a[4]),
            dec_val(&a[5]),
        ) else {
            continue;
        };
        out.push(Candle { open_time, close_time, open, high, low, close, volume });
    }
    out
}

/// In-memory recent closed candles per symbol (kept in order, deduped by open_time).
#[derive(Default)]
pub struct CandleStore {
    inner: RwLock<HashMap<String, VecDeque<Candle>>>,
    max_len: usize,
}

impl CandleStore {
    pub fn new() -> Self {
        Self { inner: RwLock::new(HashMap::new()), max_len: 500 }
    }

    /// Apply an event. Returns the closed candle when the event marked it final, else None.
    pub async fn apply(&self, ev: &KlineEvent) -> Option<Candle> {
        if !ev.closed {
            return None;
        }
        self.insert(&ev.symbol, &ev.candle).await;
        Some(ev.candle.clone())
    }

    async fn insert(&self, symbol: &str, candle: &Candle) {
        let mut map = self.inner.write().await;
        let q = map.entry(symbol.to_string()).or_default();
        if let Some(last) = q.back_mut() {
            if last.open_time == candle.open_time {
                *last = candle.clone();
                return;
            }
        }
        // out-of-order duplicate in the middle: replace
        if let Some(existing) = q.iter_mut().find(|c| c.open_time == candle.open_time) {
            *existing = candle.clone();
            return;
        }
        q.push_back(candle.clone());
        while q.len() > self.max_len {
            q.pop_front();
        }
    }

    pub async fn append_backfill(&self, symbol: &str, candles: &[Candle]) {
        let mut map = self.inner.write().await;
        let q = map.entry(symbol.to_string()).or_default();
        for c in candles {
            if let Some(existing) = q.iter_mut().find(|x| x.open_time == c.open_time) {
                *existing = c.clone();
            } else {
                q.push_back(c.clone());
            }
        }
        while q.len() > self.max_len {
            q.pop_front();
        }
        let mut v: Vec<Candle> = q.iter().cloned().collect();
        v.sort_by_key(|c| c.open_time);
        *q = v.into();
    }

    pub async fn snapshot(&self, symbol: &str) -> Vec<Candle> {
        self.inner.read().await.get(symbol).map(|q| q.iter().cloned().collect()).unwrap_or_default()
    }

    /// Fixed window of the most recent `n` closed candles (what the strategy re-run sees).
    pub async fn window(&self, symbol: &str, n: usize) -> Vec<Candle> {
        let all = self.snapshot(symbol).await;
        if all.len() <= n {
            all
        } else {
            all[all.len() - n..].to_vec()
        }
    }

    pub async fn len(&self, symbol: &str) -> usize {
        self.inner.read().await.get(symbol).map(|q| q.len()).unwrap_or(0)
    }

    pub async fn is_empty(&self, symbol: &str) -> bool {
        self.len(symbol).await == 0
    }
}

fn ws_url(testnet: bool, streams: &str) -> String {
    if testnet {
        format!("wss://stream.binancefuture.com/stream?streams={streams}")
    } else {
        format!("wss://fstream.binance.com/market/stream?streams={streams}")
    }
}

fn rest_base(testnet: bool) -> &'static str {
    if testnet {
        "https://testnet.binancefuture.com"
    } else {
        "https://fapi.binance.com"
    }
}

async fn backfill(symbols: &[String], interval: &str, testnet: bool, store: &CandleStore) {
    let client = reqwest::Client::builder().timeout(Duration::from_secs(15)).build().ok();
    let Some(client) = client else { return };
    for sym in symbols {
        let url = format!(
            "{}/fapi/v1/klines?symbol={}&interval={}&limit=200",
            rest_base(testnet),
            sym.to_uppercase(),
            interval
        );
        match client.get(&url).send().await {
            Ok(res) if res.status().is_success() => {
                if let Ok(v) = res.json::<Value>().await {
                    let candles = parse_klines_rest(&v, crate::executor::now_ms());
                    if !candles.is_empty() {
                        store.append_backfill(&sym.to_uppercase(), &candles).await;
                        tracing::info!(symbol = %sym, count = candles.len(), "candle backfill complete");
                    }
                }
            }
            Ok(res) => tracing::warn!(symbol = %sym, status = %res.status(), "kline backfill HTTP error"),
            Err(e) => tracing::warn!(symbol = %sym, error = %e, "kline backfill failed"),
        }
    }
}

/// Spawn the Binance kline stream task. On every (re)connect it backfills missing candles
/// before consuming live events. Candle finality is decided only by `k.x`.
pub fn spawn_binance_kline_stream(
    symbols: Vec<String>,
    interval: String,
    testnet: bool,
    store: Arc<CandleStore>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        if symbols.is_empty() {
            return;
        }
        let streams = symbols
            .iter()
            .map(|s| format!("{}@kline_{}", s.to_lowercase(), interval))
            .collect::<Vec<_>>()
            .join("/");
        let url = ws_url(testnet, &streams);
        loop {
            // Backfill missed candles and reconcile before trusting live events again.
            backfill(&symbols, &interval, testnet, &store).await;
            match tokio_tungstenite::connect_async(url.as_str()).await {
                Ok((ws, _)) => {
                    tracing::info!(streams = %streams, "Binance kline WebSocket connected");
                    use futures_util::SinkExt;
                    let (mut sink, mut read) = ws.split();
                    // keep the connection alive; ping replies handled by tungstenite
                    let mut ping = tokio::time::interval(Duration::from_secs(150));
                    ping.tick().await;
                    loop {
                        tokio::select! {
                            msg = tokio::time::timeout(Duration::from_secs(120), read.next()) => {
                                let msg = match msg {
                                    Ok(m) => m,
                                    Err(_) => {
                                        tracing::warn!(streams = %streams, "kline WebSocket silent for 120s; reconnecting");
                                        break;
                                    }
                                };
                                match msg {
                                    Some(Ok(msg)) => {
                                        let text = match msg {
                                            tokio_tungstenite::tungstenite::Message::Text(t) => t.as_str().to_string(),
                                            tokio_tungstenite::tungstenite::Message::Close(_) => break,
                                            _ => continue,
                                        };
                                        if let Some(ev) = parse_kline_message(&text) {
                                            if let Some(c) = store.apply(&ev).await {
                                                let closed_at_ms = c.close_time;
                                                let latency = crate::executor::now_ms() - closed_at_ms;
                                                tracing::info!(symbol = %ev.symbol, close = %c.close, close_time = closed_at_ms, latency_ms = latency, "candle closed");
                                            }
                                        }
                                    }
                                    Some(Err(e)) => {
                                        tracing::warn!(error = %e, "kline stream error");
                                        break;
                                    }
                                    None => break,
                                }
                            }
                            _ = ping.tick() => {
                                let _ = sink.send(tokio_tungstenite::tungstenite::Message::Ping(Vec::new().into())).await;
                            }
                        }
                    }
                }
                Err(e) => {
                    tracing::warn!(error = %e, "kline WebSocket connect failed; will backfill and retry");
                }
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    })
}

/// Fixed-window consistency helper: returns true when the last `n` closed candles are
/// contiguous with the given interval (no gaps), so a strategy sees the same window as backtest.
pub fn window_contiguous(candles: &[Candle], interval_ms: i64) -> bool {
    if candles.len() < 2 {
        return true;
    }
    candles.windows(2).all(|w| w[1].open_time - w[0].open_time == interval_ms)
}

/// Spawn the Binance user-data (`/private`) stream. Order and account events
/// trigger an immediate reconcile pass; the 5-second reconciler timer stays as backup.
/// Every message is checked for freshness so a silently dead socket is reconnected.
pub fn spawn_binance_user_stream(
    venue: Arc<crate::venue::binance::BinanceVenue>,
    engine: Arc<crate::executor::Engine>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        use futures_util::SinkExt;
        loop {
            let key = match venue.create_listen_key().await {
                Ok(k) => k,
                Err(e) => {
                    tracing::warn!(error = %e, "user data stream: listenKey failed; retrying");
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    continue;
                }
            };
            let host = if venue.is_mainnet() {
                "wss://fstream.binance.com"
            } else {
                "wss://stream.binancefuture.com"
            };
            let url = format!("{host}/private/ws/{key}");
            match tokio_tungstenite::connect_async(url.as_str()).await {
                Ok((ws, _)) => {
                    tracing::info!("Binance user data stream connected (/private)");
                    let (mut sink, mut read) = ws.split();
                    let mut keepalive = tokio::time::interval(Duration::from_secs(30 * 60));
                    keepalive.tick().await;
                    let mut last_msg = tokio::time::Instant::now();
                    loop {
                        tokio::select! {
                            msg = tokio::time::timeout(Duration::from_secs(120), read.next()) => {
                                let msg = match msg {
                                    Ok(m) => m,
                                    Err(_) => {
                                        tracing::warn!(silent_ms = last_msg.elapsed().as_millis() as u64, "user data stream silent for 120s; reconnecting");
                                        break;
                                    }
                                };
                                match msg {
                                    Some(Ok(tokio_tungstenite::tungstenite::Message::Text(t))) => {
                                        last_msg = tokio::time::Instant::now();
                                        let root: Value = match serde_json::from_str(t.as_str()) {
                                            Ok(v) => v,
                                            Err(_) => continue,
                                        };
                                        let event = root.get("e").and_then(|x| x.as_str()).unwrap_or("");
                                        match event {
                                            "listenKeyExpired" => {
                                                tracing::warn!("user data stream listenKey expired; reconnecting");
                                                break;
                                            }
                                            "ORDER_TRADE_UPDATE" | "ACCOUNT_UPDATE" => {
                                                tracing::info!(event, "user data event; reconciling");
                                                match engine.reconcile_once().await {
                                                    Ok(rep) => tracing::info!(
                                                        checked = rep.checked,
                                                        closed = rep.closed,
                                                        protected = rep.protected,
                                                        "user data reconcile"
                                                    ),
                                                    Err(e) => tracing::error!(error = %e, "user data reconcile failed"),
                                                }
                                            }
                                            _ => {}
                                        }
                                    }
                                    Some(Ok(tokio_tungstenite::tungstenite::Message::Ping(p))) => {
                                        last_msg = tokio::time::Instant::now();
                                        let _ = sink.send(tokio_tungstenite::tungstenite::Message::Pong(p)).await;
                                    }
                                    Some(Ok(_)) => { last_msg = tokio::time::Instant::now(); }
                                    Some(Err(e)) => { tracing::warn!(error = %e, "user data stream error"); break; }
                                    None => break,
                                }
                            }
                            _ = keepalive.tick() => {
                                if let Err(e) = venue.keepalive_listen_key(&key).await {
                                    tracing::warn!(error = %e, "user data stream keepalive failed");
                                }
                            }
                        }
                    }
                }
                Err(e) => tracing::warn!(error = %e, "user data stream connect failed; retrying"),
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kline_json(x: bool) -> String {
        format!(
            r#"{{"e":"kline","E":1766793600000,"s":"BTCUSDT","k":{{"t":1766793300000,"T":1766793599999,"s":"BTCUSDT","i":"5m","o":"65000.00","h":"65100.00","l":"64900.00","c":"65050.50","v":"123.45","x":{x}}}}}"#
        )
    }

    #[tokio::test]
    async fn forming_candle_is_not_final_until_x_true() {
        let forming = parse_kline_message(&kline_json(false)).unwrap();
        assert!(!forming.closed);
        let closed = parse_kline_message(&kline_json(true)).unwrap();
        assert!(closed.closed);
        assert_eq!(closed.symbol, "BTCUSDT");
        assert_eq!(closed.candle.close, Decimal::from_str("65050.50").unwrap());

        let store = CandleStore::new();
        assert!(store.apply(&forming).await.is_none());
        assert_eq!(store.len("BTCUSDT").await, 0);
        let got = store.apply(&closed).await.unwrap();
        assert_eq!(got.open_time, 1766793300000);
        assert_eq!(store.len("BTCUSDT").await, 1);
        // duplicate final event for the same open_time replaces, never appends twice
        assert!(store.apply(&closed).await.is_some());
        assert_eq!(store.len("BTCUSDT").await, 1);
    }

    #[test]
    fn combined_stream_wrapper_and_symbol_less_events() {
        let combined = format!(r#"{{"stream":"btcusdt@kline_5m","data":{}}}"#, kline_json(true));
        let ev = parse_kline_message(&combined).unwrap();
        assert_eq!(ev.symbol, "BTCUSDT");
        assert!(ev.closed);
        // non-kline event is ignored
        assert!(parse_kline_message(r#"{"e":"aggTrade","s":"BTCUSDT"}"#).is_none());
    }

    #[test]
    fn rest_backfill_skips_forming_candle() {
        let v: Value = serde_json::from_str(
            r#"[
              [1766793000000,"100","110","90","105","10",1766793299999],
              [1766793300000,"105","112","100","108","11",1766793599999],
              [1766793600000,"108","115","104","110","12",1766793899999]
            ]"#,
        )
        .unwrap();
        // now is inside the third candle: only first two are final
        let c = parse_klines_rest(&v, 1766793700000);
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].close, Decimal::from(105));
        assert_eq!(c[1].close_time, 1766793599999);
    }

    #[tokio::test]
    async fn fixed_window_returns_last_n_closed_candles_in_order() {
        let store = CandleStore::new();
        let mut candles = Vec::new();
        for i in 0..10i64 {
            candles.push(Candle {
                open_time: 1_000 + i * 300_000,
                close_time: 1_000 + i * 300_000 + 299_999,
                open: Decimal::from(i),
                high: Decimal::from(i + 1),
                low: Decimal::from(i),
                close: Decimal::from(i),
                volume: Decimal::from(1),
            });
        }
        store.append_backfill("BTCUSDT", &candles).await;
        // backfill a duplicate older candle: still 10 unique, sorted
        store.append_backfill("BTCUSDT", &candles[0..2]).await;
        let w = store.window("BTCUSDT", 3).await;
        assert_eq!(w.len(), 3);
        assert_eq!(w[0].open_time, 1_000 + 7 * 300_000);
        assert_eq!(w[2].open_time, 1_000 + 9 * 300_000);
        assert!(window_contiguous(&w, 300_000));
        let mut gap = w.clone();
        gap[2].open_time += 1;
        assert!(!window_contiguous(&gap, 300_000));
    }
}
