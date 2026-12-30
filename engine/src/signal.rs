//! Signal + Entry contract shared by every source. Prices travel as strings on the wire.

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::str::FromStr;

/// Serialize a Decimal as a JSON string and accept either a string or a number on input.
pub mod dec_str {
    use rust_decimal::Decimal;
    use serde::{Deserialize, Deserializer, Serializer};
    use std::str::FromStr;

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum NumOrStr {
        S(String),
        N(f64),
    }

    pub fn parse_decimal(s: &str) -> Result<Decimal, String> {
        let t = s.trim();
        Decimal::from_str(t)
            .or_else(|_| Decimal::from_scientific(t))
            .map_err(|e| format!("invalid decimal '{s}': {e}"))
    }

    pub fn serialize<S: Serializer>(v: &Decimal, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&v.normalize().to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Decimal, D::Error> {
        match NumOrStr::deserialize(d)? {
            NumOrStr::S(s) => parse_decimal(&s).map_err(serde::de::Error::custom),
            NumOrStr::N(f) => Decimal::try_from(f).map_err(serde::de::Error::custom),
        }
    }
}

/// Option<Decimal> serialized as a string (or null), never as a JSON float.
pub mod dec_opt_str {
    use rust_decimal::Decimal;
    use serde::{Deserialize, Deserializer, Serializer};

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum NumOrStr {
        S(String),
        N(f64),
    }

    pub fn serialize<S: Serializer>(v: &Option<Decimal>, s: S) -> Result<S::Ok, S::Error> {
        match v {
            Some(d) => s.serialize_some(&d.normalize().to_string()),
            None => s.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Decimal>, D::Error> {
        let v = Option::<NumOrStr>::deserialize(d)?;
        match v {
            None => Ok(None),
            Some(NumOrStr::S(s)) => super::dec_str::parse_decimal(&s)
                .map(Some)
                .map_err(serde::de::Error::custom),
            Some(NumOrStr::N(f)) => Decimal::try_from(f)
                .map(Some)
                .map_err(serde::de::Error::custom),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "UPPERCASE")]
pub enum Side {
    Long,
    Short,
}

impl Side {
    pub fn as_str(&self) -> &'static str {
        match self {
            Side::Long => "LONG",
            Side::Short => "SHORT",
        }
    }
    /// +1 for long, -1 for short.
    pub fn dir(&self) -> Decimal {
        match self {
            Side::Long => Decimal::ONE,
            Side::Short => -Decimal::ONE,
        }
    }
    pub fn exit_side(&self) -> Side {
        match self {
            Side::Long => Side::Short,
            Side::Short => Side::Long,
        }
    }
    pub fn opposite_for_close(&self) -> &'static str {
        match self {
            Side::Long => "SHORT",
            Side::Short => "LONG",
        }
    }
    pub fn parse(s: &str) -> Option<Side> {
        match s.to_ascii_uppercase().as_str() {
            "LONG" | "BUY" => Some(Side::Long),
            "SHORT" | "SELL" => Some(Side::Short),
            _ => None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Entry {
    Market,
    Limit {
        #[serde(with = "dec_str")]
        price: Decimal,
    },
}

impl Entry {
    pub fn limit_price(&self) -> Option<Decimal> {
        match self {
            Entry::Market => None,
            Entry::Limit { price } => Some(*price),
        }
    }
    pub fn type_str(&self) -> &'static str {
        match self {
            Entry::Market => "market",
            Entry::Limit { .. } => "limit",
        }
    }
}

fn default_split() -> Vec<u32> {
    vec![40, 30, 30]
}
fn default_trail_mode() -> String {
    "atr".into()
}
fn default_atr_mult() -> Decimal {
    Decimal::new(15, 1) // 1.5
}

/// Optional trailing-exit configuration for the runner (Phase 4).
/// All prices are strings on the wire for exact decimal parsing.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Signal {
    pub id: String,
    pub source: String,
    pub venue: String,
    pub symbol: String,
    pub side: Side,
    pub entry: Entry,
    #[serde(with = "dec_str")]
    pub stop: Decimal,
    #[serde(default, with = "dec_opt_str")]
    pub take_profit: Option<Decimal>,
    pub created_at: i64,
    pub expires_at: i64,
    /// Optional timestamp (ms) of the candle close that produced the signal, for latency logs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candle_close_at: Option<i64>,
    /// Tiered exits: TP1, TP2 and a trailing runner. When false, `take_profit` is used.
    #[serde(default)]
    pub trail: bool,
    #[serde(default, with = "dec_opt_str")]
    pub tp1: Option<Decimal>,
    #[serde(default, with = "dec_opt_str")]
    pub tp2: Option<Decimal>,
    /// Percentages for [TP1, TP2, runner]. Must total 100 when trail is enabled.
    #[serde(default = "default_split")]
    pub split: Vec<u32>,
    /// "atr" | "pct" | "swing"
    #[serde(default = "default_trail_mode")]
    pub trail_mode: String,
    #[serde(default = "default_atr_mult", with = "dec_str")]
    pub trail_atr_mult: Decimal,
    /// Absolute ATR value used by the engine-managed trail.
    #[serde(default, with = "dec_opt_str")]
    pub trail_atr: Option<Decimal>,
    /// Percentage distance for `trail_mode = "pct"`.
    #[serde(default, with = "dec_opt_str")]
    pub trail_pct: Option<Decimal>,
    /// Absolute price distance for `trail_mode = "swing"`.
    #[serde(default, with = "dec_opt_str")]
    pub trail_swing_step: Option<Decimal>,
}

impl Signal {
    pub fn validate(&self) -> Result<(), String> {
        if self.id.trim().is_empty() || self.id.len() > 200 {
            return Err("id must be 1..200 characters".into());
        }
        if self.source.trim().is_empty() {
            return Err("source is required".into());
        }
        if self.venue.trim().is_empty() {
            return Err("venue is required".into());
        }
        if self.symbol.trim().is_empty() {
            return Err("symbol is required".into());
        }
        if self.stop <= Decimal::ZERO {
            return Err("stop must be greater than zero".into());
        }
        if let Entry::Limit { price } = &self.entry {
            if *price <= Decimal::ZERO {
                return Err("limit price must be greater than zero".into());
            }
        }
        if let Some(tp) = self.take_profit {
            if tp <= Decimal::ZERO {
                return Err("take_profit must be greater than zero".into());
            }
        }
        if self.trail {
            let d = self.side.dir();
            let entry_ref = match &self.entry {
                Entry::Market => None,
                Entry::Limit { price } => Some(*price),
            };
            for (name, value) in [("tp1", self.tp1), ("tp2", self.tp2)] {
                let p = value.ok_or_else(|| format!("{name} is required when trail is enabled"))?;
                if p <= Decimal::ZERO {
                    return Err(format!("{name} must be greater than zero"));
                }
                if let Some(e) = entry_ref {
                    if (p - e) * d <= Decimal::ZERO {
                        return Err(format!("{name} is on the wrong side of entry"));
                    }
                }
            }
            let tp1 = self.tp1.unwrap();
            let tp2 = self.tp2.unwrap();
            if (tp2 - tp1) * d <= Decimal::ZERO {
                return Err("tp1 and tp2 are in the wrong order".into());
            }
            if self.split.len() != 3 {
                return Err("split must contain three percentages for TP1, TP2 and runner".into());
            }
            if self.split.iter().any(|x| *x == 0) || self.split.iter().sum::<u32>() != 100 {
                return Err("split percentages must be positive and total 100".into());
            }
            match self.trail_mode.as_str() {
                "atr" => {
                    if self.trail_atr_mult <= Decimal::ZERO {
                        return Err("trail_atr_mult must be greater than zero".into());
                    }
                    if self.trail_atr.unwrap_or(Decimal::ZERO) <= Decimal::ZERO {
                        return Err("trail_atr is required for atr trail mode".into());
                    }
                }
                "pct" => {
                    if !(self.trail_pct.unwrap_or(Decimal::ZERO) > Decimal::ZERO
                        && self.trail_pct.unwrap() < Decimal::from(100))
                    {
                        return Err("trail_pct must be between 0 and 100".into());
                    }
                }
                "swing" => {
                    if self.trail_swing_step.unwrap_or(Decimal::ZERO) <= Decimal::ZERO {
                        return Err("trail_swing_step must be greater than zero".into());
                    }
                }
                other => return Err(format!("unknown trail_mode '{other}'")),
            }
        }
        if self.expires_at <= 0 || self.created_at <= 0 {
            return Err("created_at and expires_at must be epoch milliseconds".into());
        }
        Ok(())
    }
}

/// Parse a decimal string (used by tests/config helpers).
pub fn dec(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap_or_else(|e| panic!("bad decimal {s}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signal_json_uses_string_prices_and_round_trips() {
        let raw = r#"{
            "id":"telegram:-1001:42",
            "source":"telegram:-1001",
            "venue":"binance-perp",
            "symbol":"BTCUSDT",
            "side":"LONG",
            "entry":{"type":"market"},
            "stop":"65000.5",
            "take_profit":"70000",
            "created_at":1766793600000,
            "expires_at":1766794200000
        }"#;
        let s: Signal = serde_json::from_str(raw).unwrap();
        assert_eq!(s.stop, dec("65000.5"));
        assert_eq!(s.take_profit, Some(dec("70000")));
        assert_eq!(s.candle_close_at, None);
        assert!(s.validate().is_ok());
        let out = serde_json::to_string(&s).unwrap();
        assert!(out.contains("\"stop\":\"65000.5\""), "{out}");
        assert!(out.contains("\"take_profit\":\"70000\""), "{out}");
        assert!(!out.contains("65000.5,"), "price must not be a JSON number: {out}");
        let back: Signal = serde_json::from_str(&out).unwrap();
        assert_eq!(back, s);
    }

    #[test]
    fn limit_entry_serializes_price_as_string() {
        let e = Entry::Limit { price: dec("100.25") };
        let out = serde_json::to_string(&e).unwrap();
        assert_eq!(out, r#"{"type":"limit","price":"100.25"}"#);
        let back: Entry = serde_json::from_str(&out).unwrap();
        assert_eq!(back, e);
        assert_eq!(Entry::Market.limit_price(), None);
    }

    #[test]
    fn validation_rejects_bad_stop_and_prices() {
        let mut s: Signal = serde_json::from_str(r#"{
            "id":"x","source":"manual","venue":"binance-perp","symbol":"BTCUSDT","side":"LONG",
            "entry":{"type":"limit","price":"100"},"stop":"100","take_profit":null,
            "created_at":1,"expires_at":2
        }"#).unwrap();
        assert!(s.validate().is_ok());
        s.stop = dec("0");
        assert!(s.validate().is_err());
        s.stop = dec("99");
        s.take_profit = Some(dec("-1"));
        assert!(s.validate().is_err());
        s.take_profit = None;
        s.symbol = " ".into();
        assert!(s.validate().is_err());
    }
}
