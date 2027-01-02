//! The single risk gate. `check(signal, account_state)` returns an approved size or a rejection.
//! Rules run in the fixed order from the plan:
//!   1. not halted / no KILL file
//!   2. not expired, price not moved too far from a limit entry
//!   3. stop on the correct side of the entry (and take-profit, if given)
//!   4. daily loss and drawdown limits
//!   5. open positions, same-direction positions, total exposure
//!   6. symbol tradable, spread acceptable
//!   7. size = (equity * riskPct) / |entry - stop| converted to account currency,
//!      rounded DOWN to venue step, above minimum, capped by max position / leverage

use crate::signal::{Entry, Signal};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug)]
pub struct SymbolState {
    pub tradable: bool,
    pub last_price: Decimal,
    pub spread_pct: Decimal,
    pub step_size: Decimal,
    pub min_qty: Decimal,
    pub min_notional: Decimal,
    pub max_leverage: Decimal,
    /// Quote currency -> account currency conversion (1.0 for USDT-quoted perps).
    pub conversion_rate: Decimal,
    /// Exchange timestamp of the quoted price, if known. Used for the stale-data check.
    pub price_as_of_ms: Option<i64>,
    /// Close time of the latest closed reference candle, if known.
    pub last_candle_close_ms: Option<i64>,
}

#[derive(Clone, Debug)]
pub struct AccountState {
    pub equity: Decimal,
    /// Today's PnL in percent of day-start equity. Negative = loss.
    pub daily_pnl_pct: Decimal,
    /// Current drawdown from equity peak in percent (positive number).
    pub drawdown_pct: Decimal,
    pub open_positions: usize,
    /// Open positions in the same direction as the new signal.
    pub open_same_direction: usize,
    pub total_exposure_usd: Decimal,
    pub halted: bool,
    pub kill_file: bool,
    pub symbol: SymbolState,
    pub now_ms: i64,
}

fn rd(v: &str) -> Decimal {
    Decimal::from_str_exact(v).unwrap()
}
fn r_risk_pct() -> Decimal { rd("1") }
fn r_max_position() -> Decimal { rd("50") }
fn r_max_open() -> usize { 1 }
fn r_max_same() -> usize { 1 }
fn r_max_exposure() -> Decimal { rd("50") }
fn r_daily_loss() -> Decimal { rd("3") }
fn r_drawdown() -> Decimal { rd("6") }
fn r_spread() -> Decimal { rd("0.10") }
fn r_move() -> Decimal { rd("1.0") }
fn r_leverage() -> Decimal { rd("3") }
fn r_total_risk() -> Decimal { rd("1.5") }
fn r_per_day() -> usize { 6 }
fn r_loss_count() -> usize { 3 }
fn r_loss_minutes() -> u64 { 240 }
fn r_cooldown() -> u64 { 60 }
fn r_stale_price_ms() -> u64 { 10_000 }
fn r_stale_candles() -> u32 { 2 }

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RiskConfig {
    #[serde(default = "r_total_risk", alias = "maxTotalRiskPct", with = "crate::signal::dec_str")]
    pub max_total_risk_pct: Decimal,
    #[serde(default = "r_per_day", alias = "maxTradesPerDay")]
    pub max_trades_per_day: usize,
    #[serde(default = "r_loss_count", alias = "lossPauseCount")]
    pub loss_pause_count: usize,
    #[serde(default = "r_loss_minutes", alias = "lossPauseMinutes")]
    pub loss_pause_minutes: u64,
    #[serde(default = "r_cooldown", alias = "cooldownMinutes")]
    pub cooldown_minutes: u64,
    /// Reject when the quoted price snapshot is older than this many milliseconds.
    #[serde(default = "r_stale_price_ms", alias = "stalePriceMs")]
    pub stale_price_ms: u64,
    /// Reject when the latest closed 1m candle is older than this many candles.
    #[serde(default = "r_stale_candles", alias = "maxStaleCandles")]
    pub max_stale_candles: u32,
    #[serde(default = "r_risk_pct", alias = "riskPct", with = "crate::signal::dec_str")]
    pub risk_pct: Decimal,
    #[serde(default = "r_max_position", alias = "maxPositionUsd", with = "crate::signal::dec_str")]
    pub max_position_usd: Decimal,
    #[serde(default = "r_max_open", alias = "maxOpen")]
    pub max_open: usize,
    #[serde(default = "r_max_same", alias = "maxSameDirection")]
    pub max_same_direction: usize,
    #[serde(default = "r_max_exposure", alias = "maxTotalExposureUsd", with = "crate::signal::dec_str")]
    pub max_total_exposure_usd: Decimal,
    #[serde(default = "r_daily_loss", alias = "maxDailyLossPct", with = "crate::signal::dec_str")]
    pub max_daily_loss_pct: Decimal,
    #[serde(default = "r_drawdown", alias = "maxDrawdownPct", with = "crate::signal::dec_str")]
    pub max_drawdown_pct: Decimal,
    #[serde(default = "r_spread", alias = "maxSpreadPct", with = "crate::signal::dec_str")]
    pub max_spread_pct: Decimal,
    #[serde(default = "r_move", alias = "maxPriceMovePct", with = "crate::signal::dec_str")]
    pub max_price_move_pct: Decimal,
    #[serde(default = "r_leverage", alias = "leverage", alias = "maxLeverage", with = "crate::signal::dec_str")]
    pub max_leverage: Decimal,
}

impl Default for RiskConfig {
    fn default() -> Self {
        Self {
            risk_pct: r_risk_pct(),
            max_position_usd: r_max_position(),
            max_open: r_max_open(),
            max_same_direction: r_max_same(),
            max_total_exposure_usd: r_max_exposure(),
            max_daily_loss_pct: r_daily_loss(),
            max_drawdown_pct: r_drawdown(),
            max_spread_pct: r_spread(),
            max_price_move_pct: r_move(),
            max_total_risk_pct: r_total_risk(),
            max_trades_per_day: r_per_day(),
            loss_pause_count: r_loss_count(),
            loss_pause_minutes: r_loss_minutes(),
            cooldown_minutes: r_cooldown(),
            stale_price_ms: r_stale_price_ms(),
            max_stale_candles: r_stale_candles(),
            max_leverage: r_leverage(),
        }
    }
}

impl RiskConfig {
    /// Tightened limits used for sources in `AutoSmall` mode.
    pub fn small(&self, factor: Decimal) -> RiskConfig {
        let mut c = self.clone();
        c.risk_pct = c.risk_pct * factor;
        c.max_position_usd = c.max_position_usd * factor;
        c.max_total_exposure_usd = c.max_total_exposure_usd * factor;
        c
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ApprovedOrder {
    #[serde(with = "crate::signal::dec_str")]
    pub qty: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub notional_usd: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub risk_usd: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub entry_ref: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub stop_distance: Decimal,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RejectReason {
    InvalidSignal(String),
    Halted,
    KillFile,
    Expired,
    PriceMovedTooFar,
    StopOnWrongSide,
    TakeProfitOnWrongSide,
    DailyLossLimit,
    DrawdownLimit,
    MaxOpen,
    MaxSameDirection,
    MaxTotalExposure,
    SymbolNotTradable,
    SpreadTooWide,
    StaleData(String),
    InsufficientEquity,
    SizeBelowMinimum,
    PortfolioLimit(String),
    VenueError(String),
}

impl RejectReason {
    pub fn rule(&self) -> u8 {
        match self {
            RejectReason::InvalidSignal(_) => 0,
            RejectReason::Halted | RejectReason::KillFile => 1,
            RejectReason::Expired | RejectReason::PriceMovedTooFar => 2,
            RejectReason::StopOnWrongSide | RejectReason::TakeProfitOnWrongSide => 3,
            RejectReason::DailyLossLimit | RejectReason::DrawdownLimit => 4,
            RejectReason::MaxOpen | RejectReason::MaxSameDirection | RejectReason::MaxTotalExposure => 5,
            RejectReason::SymbolNotTradable | RejectReason::SpreadTooWide | RejectReason::StaleData(_) => 6,
            RejectReason::InsufficientEquity | RejectReason::SizeBelowMinimum => 7,
            RejectReason::PortfolioLimit(_) => 5,
            RejectReason::VenueError(_) => 6,
        }
    }
    pub fn code(&self) -> &'static str {
        match self {
            RejectReason::InvalidSignal(_) => "invalid_signal",
            RejectReason::Halted => "halted",
            RejectReason::KillFile => "kill_file",
            RejectReason::Expired => "expired",
            RejectReason::PriceMovedTooFar => "price_moved_too_far",
            RejectReason::StopOnWrongSide => "stop_wrong_side",
            RejectReason::TakeProfitOnWrongSide => "take_profit_wrong_side",
            RejectReason::DailyLossLimit => "daily_loss_limit",
            RejectReason::DrawdownLimit => "drawdown_limit",
            RejectReason::MaxOpen => "max_open",
            RejectReason::MaxSameDirection => "max_same_direction",
            RejectReason::MaxTotalExposure => "max_total_exposure",
            RejectReason::SymbolNotTradable => "symbol_not_tradable",
            RejectReason::SpreadTooWide => "spread_too_wide",
            RejectReason::StaleData(_) => "stale_data",
            RejectReason::InsufficientEquity => "insufficient_equity",
            RejectReason::SizeBelowMinimum => "size_below_minimum",
            RejectReason::PortfolioLimit(_) => "portfolio_limit",
            RejectReason::VenueError(_) => "venue_error",
        }
    }
    pub fn message(&self) -> String {
        match self {
            RejectReason::InvalidSignal(m) => format!("invalid signal: {m}"),
            RejectReason::Halted => "bot is halted".into(),
            RejectReason::KillFile => "KILL file exists".into(),
            RejectReason::Expired => "signal has expired".into(),
            RejectReason::PriceMovedTooFar => "price has moved too far from entry".into(),
            RejectReason::StopOnWrongSide => "stop is on the wrong side of entry".into(),
            RejectReason::TakeProfitOnWrongSide => "take profit is on the wrong side of entry".into(),
            RejectReason::DailyLossLimit => "daily loss limit breached".into(),
            RejectReason::DrawdownLimit => "drawdown limit breached".into(),
            RejectReason::MaxOpen => "max open positions reached".into(),
            RejectReason::MaxSameDirection => "max same-direction positions reached".into(),
            RejectReason::MaxTotalExposure => "total exposure cap would be exceeded".into(),
            RejectReason::SymbolNotTradable => "symbol is not tradable".into(),
            RejectReason::SpreadTooWide => "spread is too wide".into(),
            RejectReason::StaleData(m) => format!("stale market data: {m}"),
            RejectReason::InsufficientEquity => "equity must be positive".into(),
            RejectReason::SizeBelowMinimum => "position size is below the venue minimum".into(),
            RejectReason::PortfolioLimit(m) => format!("portfolio limit: {m}"),
            RejectReason::VenueError(m) => format!("venue unavailable: {m}"),
        }
    }
}

impl std::fmt::Display for RejectReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code(), self.message())
    }
}

/// Floor `qty` down to a multiple of `step`.
pub fn floor_to_step(qty: Decimal, step: Decimal) -> Decimal {
    if step <= Decimal::ZERO || qty <= Decimal::ZERO {
        return Decimal::ZERO;
    }
    ((qty / step).floor() * step).normalize()
}

/// Round to the nearest multiple of `step` (used for price ticks).
pub fn round_to_step(price: Decimal, step: Decimal) -> Decimal {
    if step <= Decimal::ZERO {
        return price;
    }
    ((price / step).round() * step).normalize()
}

/// Does the 7th rule (sizing) alone, with no rule-order side effects.
/// Returns None if equity is non-positive or inputs are unusable.
fn size_order(signal: &Signal, entry_ref: Decimal, account: &AccountState, cfg: &RiskConfig) -> Option<ApprovedOrder> {
    let sym = &account.symbol;
    if account.equity <= Decimal::ZERO || entry_ref <= Decimal::ZERO || sym.step_size <= Decimal::ZERO {
        return None;
    }
    let stop_distance = (entry_ref - signal.stop).abs();
    if stop_distance <= Decimal::ZERO {
        return None;
    }
    let conv = if sym.conversion_rate > Decimal::ZERO { sym.conversion_rate } else { Decimal::ONE };
    // Risk per unit in account currency = stop distance (quote) * conversion.
    let risk_per_unit_acct = stop_distance * conv;
    let risk_budget = account.equity * cfg.risk_pct / Decimal::from(100);
    let raw_qty = risk_budget / risk_per_unit_acct;

    // Second limit: max position size and leverage cap, both in account currency.
    let price_acct = entry_ref * conv;
    let lev = cfg.max_leverage.min(sym.max_leverage).max(Decimal::ZERO);
    let max_notional = cfg.max_position_usd.min(account.equity * lev);
    let cap_qty = if price_acct > Decimal::ZERO { max_notional / price_acct } else { Decimal::ZERO };

    let qty_risk = floor_to_step(raw_qty, sym.step_size);
    let qty_cap = floor_to_step(cap_qty, sym.step_size);
    let qty = qty_risk.min(qty_cap).normalize();
    let notional = (qty * price_acct).normalize();
    let risk = (qty * risk_per_unit_acct).normalize();
    Some(ApprovedOrder { qty, notional_usd: notional, risk_usd: risk, entry_ref, stop_distance })
}

/// The ordered risk gate. `account.symbol` describes the venue symbol rules and current price.
pub fn check(signal: &Signal, account: &AccountState, cfg: &RiskConfig) -> Result<ApprovedOrder, RejectReason> {
    if let Err(e) = signal.validate() {
        return Err(RejectReason::InvalidSignal(e));
    }

    // 1. halted / KILL file
    if account.halted {
        return Err(RejectReason::Halted);
    }
    if account.kill_file {
        return Err(RejectReason::KillFile);
    }

    // 2. expiry and price drift (for limit entries). Market entries reference the current price.
    if account.now_ms > signal.expires_at {
        return Err(RejectReason::Expired);
    }
    let last = account.symbol.last_price;
    if last <= Decimal::ZERO {
        return Err(RejectReason::InvalidSignal("no current price".into()));
    }
    let entry_ref = match &signal.entry {
        Entry::Limit { price } => {
            let drift_pct = ((last - *price).abs() / *price) * Decimal::from(100);
            if drift_pct > cfg.max_price_move_pct {
                return Err(RejectReason::PriceMovedTooFar);
            }
            *price
        }
        Entry::Market => last,
    };

    // 3. stop / take-profit on the correct side
    let d = signal.side.dir();
    if (entry_ref - signal.stop) * d <= Decimal::ZERO {
        return Err(RejectReason::StopOnWrongSide);
    }
    if let Some(tp) = signal.take_profit {
        if (tp - entry_ref) * d <= Decimal::ZERO {
            return Err(RejectReason::TakeProfitOnWrongSide);
        }
    }
    if signal.trail {
        for tp in [signal.tp1, signal.tp2].into_iter().flatten() {
            if (tp - entry_ref) * d <= Decimal::ZERO {
                return Err(RejectReason::TakeProfitOnWrongSide);
            }
        }
        if let (Some(tp1), Some(tp2)) = (signal.tp1, signal.tp2) {
            if (tp2 - tp1) * d <= Decimal::ZERO {
                return Err(RejectReason::TakeProfitOnWrongSide);
            }
        }
    }

    // 4. daily loss and drawdown limits
    if cfg.max_daily_loss_pct > Decimal::ZERO && account.daily_pnl_pct <= -cfg.max_daily_loss_pct {
        return Err(RejectReason::DailyLossLimit);
    }
    if cfg.max_drawdown_pct > Decimal::ZERO && account.drawdown_pct >= cfg.max_drawdown_pct {
        return Err(RejectReason::DrawdownLimit);
    }

    // 5. open positions, same-direction positions, total exposure
    if account.open_positions >= cfg.max_open {
        return Err(RejectReason::MaxOpen);
    }
    if account.open_same_direction >= cfg.max_same_direction {
        return Err(RejectReason::MaxSameDirection);
    }
    if account.equity <= Decimal::ZERO {
        return Err(RejectReason::InsufficientEquity);
    }
    let sized = size_order(signal, entry_ref, account, cfg).ok_or(RejectReason::InsufficientEquity)?;
    if account.total_exposure_usd + sized.notional_usd > cfg.max_total_exposure_usd {
        return Err(RejectReason::MaxTotalExposure);
    }

    // 6. symbol tradable and spread acceptable
    if !account.symbol.tradable {
        return Err(RejectReason::SymbolNotTradable);
    }
    if account.symbol.spread_pct > cfg.max_spread_pct {
        return Err(RejectReason::SpreadTooWide);
    }
    if cfg.stale_price_ms > 0 {
        if let Some(as_of) = account.symbol.price_as_of_ms {
            if account.now_ms.saturating_sub(as_of) > cfg.stale_price_ms as i64 {
                return Err(RejectReason::StaleData(format!(
                    "price is {} ms old (limit {} ms)",
                    account.now_ms.saturating_sub(as_of),
                    cfg.stale_price_ms
                )));
            }
        }
    }
    if cfg.max_stale_candles > 0 {
        if let Some(last_close) = account.symbol.last_candle_close_ms {
            let limit = cfg.max_stale_candles as i64 * 60_000;
            if account.now_ms.saturating_sub(last_close) > limit {
                return Err(RejectReason::StaleData(format!(
                    "last closed 1m candle ended {} ms ago (limit {} ms)",
                    account.now_ms.saturating_sub(last_close),
                    limit
                )));
            }
        }
    }

    // 7. size above venue minimum
    let sym = &account.symbol;
    if sized.qty <= Decimal::ZERO
        || sized.qty < sym.min_qty
        || (sym.min_notional > Decimal::ZERO && sized.notional_usd < sym.min_notional)
    {
        return Err(RejectReason::SizeBelowMinimum);
    }
    Ok(sized)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signal::Side;
    use crate::signal::{Entry, Signal};

    fn d(v: &str) -> Decimal { Decimal::from_str_exact(v).unwrap() }

    fn symbol() -> SymbolState {
        SymbolState {
            tradable: true,
            last_price: d("100"),
            spread_pct: d("0.02"),
            step_size: d("0.001"),
            min_qty: d("0.001"),
            min_notional: d("5"),
            max_leverage: d("20"),
            conversion_rate: Decimal::ONE,
            price_as_of_ms: None,
            last_candle_close_ms: None,
        }
    }

    fn account() -> AccountState {
        AccountState {
            equity: d("1000"),
            daily_pnl_pct: d("0"),
            drawdown_pct: d("0"),
            open_positions: 0,
            open_same_direction: 0,
            total_exposure_usd: d("0"),
            halted: false,
            kill_file: false,
            symbol: symbol(),
            now_ms: 1_000_000,
        }
    }

    fn signal(side: Side, entry: Entry, stop: &str, tp: Option<&str>) -> Signal {
        Signal {
            id: "t1".into(),
            source: "manual".into(),
            venue: "binance-perp".into(),
            symbol: "TESTUSDT".into(),
            side,
            entry,
            stop: d(stop),
            take_profit: tp.map(d),
            created_at: 999_000,
            expires_at: 2_000_000,
            candle_close_at: None,
            trail: false,
            tp1: None,
            tp2: None,
            split: vec![40, 30, 30],
            trail_mode: "atr".into(),
            trail_atr_mult: Decimal::new(15, 1),
            trail_atr: None,
            trail_pct: None,
            trail_swing_step: None,
        }
    }

    fn long_signal() -> Signal {
        signal(Side::Long, Entry::Market, "98", Some("104"))
    }

    #[test]
    fn plan_example_sizes_correctly() {
        // 1,000 USDT equity, 0.5% risk, entry 100, stop 98 => 5 USDT risk, 2.5 units.
        // max_position_usd is raised so the risk formula is what binds.
        let mut cfg = RiskConfig::default();
        cfg.risk_pct = d("0.5");
        cfg.max_position_usd = d("1000");
        cfg.max_leverage = d("10");
        cfg.max_total_exposure_usd = d("2000");
        let s = long_signal();
        let a = account();
        let res = check(&s, &a, &cfg).unwrap();
        assert_eq!(res.qty, d("2.5"));
        assert_eq!(res.risk_usd, d("5.0"));
        assert_eq!(res.notional_usd, d("250.0"));
        assert_eq!(res.stop_distance, d("2"));
    }

    #[test]
    fn operator_testnet_defaults_are_one_percent_50_usd_3x_and_one_open() {
        let cfg = RiskConfig::default();
        assert_eq!(cfg.risk_pct, d("1"));
        assert_eq!(cfg.max_position_usd, d("50"));
        assert_eq!(cfg.max_leverage, d("3"));
        assert_eq!(cfg.max_open, 1);
        assert_eq!(cfg.max_same_direction, 1);
        assert_eq!(cfg.max_total_exposure_usd, d("50"));
        assert_eq!(cfg.max_daily_loss_pct, d("3"));
    }

    #[test]
    fn default_max_position_caps_result() {
        let cfg = RiskConfig::default(); // $50 notional cap => 0.5 unit at $100
        let res = check(&long_signal(), &account(), &cfg).unwrap();
        assert_eq!(res.qty, d("0.5"));
        assert_eq!(res.notional_usd, d("50"));
        assert_eq!(res.risk_usd, d("1"));
    }

    #[test]
    fn quantity_rounds_down_to_step() {
        let mut a = account();
        a.symbol.step_size = d("0.1");
        let mut cfg = RiskConfig::default();
        cfg.risk_pct = d("0.3"); // 3 USDT / 2 = 1.5 -> floor to 1.5 at 0.1 step
        cfg.max_position_usd = d("1000");
        cfg.max_leverage = d("10");
        cfg.max_total_exposure_usd = d("10000");
        let res = check(&long_signal(), &a, &cfg).unwrap();
        assert_eq!(res.qty, d("1.5"));
        a.symbol.step_size = d("0.25"); // 1.5 is exactly 6 steps
        let res = check(&long_signal(), &a, &cfg).unwrap();
        assert_eq!(res.qty, d("1.5"));
        cfg.risk_pct = d("0.4"); // 4/2 = 2.0, floor at 0.25 = 2.0
        let res = check(&long_signal(), &a, &cfg).unwrap();
        assert_eq!(res.qty, d("2"));
        cfg.risk_pct = d("0.42"); // 4.2/2 = 2.1 -> floor 2.0
        let res = check(&long_signal(), &a, &cfg).unwrap();
        assert_eq!(res.qty, d("2"));
    }

    #[test]
    fn below_min_qty_is_rejected() {
        let mut a = account();
        a.symbol.min_qty = d("6"); // risk size is 5 units with 1% risk and a $2 stop
        let mut cfg = RiskConfig::default();
        cfg.max_position_usd = d("1000");
        cfg.max_leverage = d("10");
        cfg.max_total_exposure_usd = d("10000");
        assert_eq!(check(&long_signal(), &a, &cfg), Err(RejectReason::SizeBelowMinimum));
    }

    #[test]
    fn below_min_notional_is_rejected() {
        let mut a = account();
        a.equity = d("10"); // risk budget 0.10 => 0.05 units => notional 5; cap allows 5
        a.symbol.min_notional = d("6");
        let cfg = RiskConfig::default();
        assert_eq!(check(&long_signal(), &a, &cfg), Err(RejectReason::SizeBelowMinimum));
    }

    #[test]
    fn leverage_cap_limits_notional() {
        let mut cfg = RiskConfig::default();
        cfg.max_position_usd = d("10000");
        cfg.max_leverage = d("1"); // equity 1000 => max notional 1000 => 10 units
        cfg.risk_pct = d("10"); // risk 100 => 50 units raw
        cfg.max_total_exposure_usd = d("10000");
        let res = check(&long_signal(), &account(), &cfg).unwrap();
        assert_eq!(res.qty, d("10"));
        assert_eq!(res.notional_usd, d("1000"));
    }

    #[test]
    fn zero_equity_is_rejected() {
        let mut a = account();
        a.equity = Decimal::ZERO;
        assert_eq!(check(&long_signal(), &a, &RiskConfig::default()), Err(RejectReason::InsufficientEquity));
    }

    #[test]
    fn rule1_halted_and_kill_file() {
        let cfg = RiskConfig::default();
        let mut a = account();
        a.halted = true;
        assert_eq!(check(&long_signal(), &a, &cfg), Err(RejectReason::Halted));
        a.halted = false;
        a.kill_file = true;
        assert_eq!(check(&long_signal(), &a, &cfg), Err(RejectReason::KillFile));
    }

    #[test]
    fn rule2_expired_and_price_drift() {
        let cfg = RiskConfig::default();
        let mut a = account();
        let mut s = long_signal();
        a.now_ms = s.expires_at + 1;
        assert_eq!(check(&s, &a, &cfg), Err(RejectReason::Expired));
        a.now_ms = s.expires_at; // exactly at expiry still valid
        assert!(check(&s, &a, &cfg).is_ok());
        s.entry = Entry::Limit { price: d("100") };
        a.symbol.last_price = d("101.5"); // 1.5% > 1.0% allowed
        assert_eq!(check(&s, &a, &cfg), Err(RejectReason::PriceMovedTooFar));
        a.symbol.last_price = d("100.9");
        assert!(check(&s, &a, &cfg).is_ok());
    }

    #[test]
    fn rule3_stop_and_tp_sides() {
        let cfg = RiskConfig::default();
        let a = account();
        let wrong_stop = signal(Side::Long, Entry::Market, "101", Some("104"));
        assert_eq!(check(&wrong_stop, &a, &cfg), Err(RejectReason::StopOnWrongSide));
        let equal_stop = signal(Side::Long, Entry::Market, "100", Some("104"));
        assert_eq!(check(&equal_stop, &a, &cfg), Err(RejectReason::StopOnWrongSide));
        let wrong_tp = signal(Side::Long, Entry::Market, "98", Some("99"));
        assert_eq!(check(&wrong_tp, &a, &cfg), Err(RejectReason::TakeProfitOnWrongSide));
        let short_ok = signal(Side::Short, Entry::Market, "102", Some("96"));
        assert!(check(&short_ok, &a, &cfg).is_ok());
        let short_bad = signal(Side::Short, Entry::Market, "98", Some("96"));
        assert_eq!(check(&short_bad, &a, &cfg), Err(RejectReason::StopOnWrongSide));
        let short_bad_tp = signal(Side::Short, Entry::Market, "102", Some("104"));
        assert_eq!(check(&short_bad_tp, &a, &cfg), Err(RejectReason::TakeProfitOnWrongSide));
    }

    #[test]
    fn rule4_daily_loss_and_drawdown() {
        let cfg = RiskConfig::default();
        let mut a = account();
        a.daily_pnl_pct = d("-3"); // max 3 => breach at -3
        assert_eq!(check(&long_signal(), &a, &cfg), Err(RejectReason::DailyLossLimit));
        a.daily_pnl_pct = d("-2.99");
        a.drawdown_pct = d("6");
        assert_eq!(check(&long_signal(), &a, &cfg), Err(RejectReason::DrawdownLimit));
        a.drawdown_pct = d("5.99");
        assert!(check(&long_signal(), &a, &cfg).is_ok());
    }

    #[test]
    fn rule5_position_and_exposure_caps() {
        let cfg = RiskConfig::default();
        let mut a = account();
        a.open_positions = cfg.max_open;
        assert_eq!(check(&long_signal(), &a, &cfg), Err(RejectReason::MaxOpen));
        a.open_positions = 0;
        a.open_same_direction = cfg.max_same_direction;
        assert_eq!(check(&long_signal(), &a, &cfg), Err(RejectReason::MaxSameDirection));
        a.open_same_direction = 0;
        a.total_exposure_usd = d("1"); // + 50 notional > 50 cap
        assert_eq!(check(&long_signal(), &a, &cfg), Err(RejectReason::MaxTotalExposure));
        a.total_exposure_usd = d("0"); // exactly 50 => allowed
        assert!(check(&long_signal(), &a, &cfg).is_ok());
    }

    #[test]
    fn rule6_symbol_and_spread() {
        let cfg = RiskConfig::default();
        let mut a = account();
        a.symbol.tradable = false;
        assert_eq!(check(&long_signal(), &a, &cfg), Err(RejectReason::SymbolNotTradable));
        a.symbol.tradable = true;
        a.symbol.spread_pct = d("0.11");
        assert_eq!(check(&long_signal(), &a, &cfg), Err(RejectReason::SpreadTooWide));
        a.symbol.spread_pct = d("0.10");
        assert!(check(&long_signal(), &a, &cfg).is_ok());
    }

    #[test]
    fn rule_order_is_respected() {
        // Everything broken at once: rule 1 must win, then 2, 3, 4, 5, 6.
        let cfg = RiskConfig::default();
        let mut a = account();
        let mut s = long_signal();
        a.halted = true;
        a.now_ms = s.expires_at + 1;
        s.stop = d("101");
        a.daily_pnl_pct = d("-10");
        a.open_positions = 99;
        a.symbol.tradable = false;
        assert_eq!(check(&s, &a, &cfg), Err(RejectReason::Halted));
        a.halted = false;
        assert_eq!(check(&s, &a, &cfg), Err(RejectReason::Expired));
        a.now_ms = s.expires_at - 1;
        assert_eq!(check(&s, &a, &cfg), Err(RejectReason::StopOnWrongSide));
        s.stop = d("98");
        assert_eq!(check(&s, &a, &cfg), Err(RejectReason::DailyLossLimit));
        a.daily_pnl_pct = d("0");
        assert_eq!(check(&s, &a, &cfg), Err(RejectReason::MaxOpen));
        a.open_positions = 0;
        assert_eq!(check(&s, &a, &cfg), Err(RejectReason::SymbolNotTradable));
        a.symbol.tradable = true;
        assert!(check(&s, &a, &cfg).is_ok());
    }

    #[test]
    fn forex_conversion_is_applied_to_risk_and_notional() {
        // Account in USD, pair USD/JPY: quote JPY must convert to USD at 0.0065.
        let mut a = account();
        a.symbol.last_price = d("150");
        a.symbol.conversion_rate = d("0.0065");
        a.symbol.step_size = d("1");
        a.symbol.min_qty = d("1");
        a.symbol.min_notional = d("1");
        let s = signal(Side::Long, Entry::Market, "149", None);
        let mut cfg = RiskConfig::default();
        cfg.risk_pct = d("0.5");
        cfg.max_position_usd = d("10000");
        cfg.max_leverage = d("10");
        cfg.max_total_exposure_usd = d("10000");
        // risk budget $5; stop distance 1 JPY = 0.0065 USD per unit => 769.23 units => floor 769.
        let res = check(&s, &a, &cfg).unwrap();
        assert_eq!(res.qty, d("769"));
        // notional = 769 * 150 * 0.0065 = 749.775 USD
        assert_eq!(res.notional_usd, d("749.775"));
        assert_eq!(res.risk_usd, d("4.9985"));
    }

    #[test]
    fn small_mode_scales_risk_and_position_caps() {
        let cfg = RiskConfig::default().small(d("0.25"));
        assert_eq!(cfg.risk_pct, d("0.25"));
        assert_eq!(cfg.max_position_usd, d("12.5"));
        assert_eq!(cfg.max_total_exposure_usd, d("12.5"));
    }

    #[test]
    fn step_helpers() {
        assert_eq!(floor_to_step(d("2.567"), d("0.01")), d("2.56"));
        assert_eq!(round_to_step(d("100.126"), d("0.01")), d("100.13"));
        assert_eq!(floor_to_step(d("5"), d("1")), d("5"));
    }

    #[test]
    fn rule6_stale_price_and_candle_are_rejected() {
        let cfg = RiskConfig::default();
        let mut a = account(); // now_ms = 1_000_000
        a.symbol.price_as_of_ms = Some(a.now_ms - 10_001);
        assert!(matches!(check(&long_signal(), &a, &cfg), Err(RejectReason::StaleData(_))));
        a.symbol.price_as_of_ms = Some(a.now_ms - 10_000);
        assert!(check(&long_signal(), &a, &cfg).is_ok());
        a.symbol.price_as_of_ms = None;
        // Last closed 1m candle ended 121s ago -> stale (limit 2 * 60s).
        a.symbol.last_candle_close_ms = Some(a.now_ms - 120_001);
        assert!(matches!(check(&long_signal(), &a, &cfg), Err(RejectReason::StaleData(_))));
        a.symbol.last_candle_close_ms = Some(a.now_ms - 120_000);
        assert!(check(&long_signal(), &a, &cfg).is_ok());
        // Limits of 0 disable the checks.
        let mut off = cfg.clone();
        off.stale_price_ms = 0;
        off.max_stale_candles = 0;
        a.symbol.price_as_of_ms = Some(0);
        a.symbol.last_candle_close_ms = Some(0);
        assert!(check(&long_signal(), &a, &off).is_ok());
    }
}
