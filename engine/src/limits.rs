//! Portfolio limits read from the ledger: total open risk, trades per day,
//! pause after consecutive losses and per-coin cooldown. Zero turns a limit off.
use crate::ledger::{Trade, TradeStatus};
use crate::risk::RiskConfig;
use rust_decimal::Decimal;

/// What the limits need to know about an earlier trade.
#[derive(Clone, Debug, Default)]
pub struct Past {
    pub symbol: String,
    pub sent_at: Option<i64>,
    pub closed_at: Option<i64>,
    pub pnl: Decimal,
    /// Money lost if the stop is hit; zero once the trade is no longer live.
    pub open_risk: Decimal,
}

impl From<&Trade> for Past {
    fn from(t: &Trade) -> Self {
        let live = t.is_open() || matches!(t.status, TradeStatus::Sending | TradeStatus::Unknown);
        let open_risk = match t.avg_fill_price.or(t.entry_price) {
            Some(entry) if live => (entry - t.stop).abs() * t.filled_qty.unwrap_or(t.qty),
            _ => Decimal::ZERO,
        };
        Past {
            symbol: t.symbol.clone(),
            sent_at: t.order_sent_at,
            closed_at: t.closed_at,
            // Some close paths record no PnL: use the exit price, and if that is
            // unknown too (emergency or kill close), count it as a loss.
            pnl: t.realized_pnl.unwrap_or_else(|| match (t.exit_price, t.avg_fill_price) {
                (Some(exit), Some(entry)) => (exit - entry) * t.side.dir() * t.filled_qty.unwrap_or(t.qty),
                _ => Decimal::NEGATIVE_ONE,
            }),
            open_risk,
        }
    }
}

pub fn check(past: &[Past], symbol: &str, new_risk: Decimal, equity: Decimal, now: i64, cfg: &RiskConfig) -> Result<(), &'static str> {
    let sent: Vec<&Past> = past.iter().filter(|p| p.sent_at.is_some()).collect();
    if cfg.max_total_risk_pct > Decimal::ZERO {
        let open = past.iter().fold(new_risk, |a, p| a + p.open_risk);
        if open > equity * cfg.max_total_risk_pct / Decimal::from(100) {
            return Err("max_total_risk");
        }
    }
    let day_start = now - now.rem_euclid(86_400_000);
    if cfg.max_trades_per_day > 0 && sent.iter().filter(|p| p.sent_at >= Some(day_start)).count() >= cfg.max_trades_per_day {
        return Err("max_trades_per_day");
    }
    if cfg.cooldown_minutes > 0 {
        // Cooldown applies after a trade on the coin has closed; a still-open
        // trade on the same coin is handled by the open/same-direction limits.
        let from = now - cfg.cooldown_minutes as i64 * 60_000;
        if sent.iter().any(|p| p.closed_at.is_some() && p.symbol == symbol && p.sent_at.max(p.closed_at) > Some(from)) {
            return Err("symbol_cooldown");
        }
    }
    if cfg.loss_pause_count > 0 {
        let mut closed: Vec<&&Past> = sent.iter().filter(|p| p.closed_at.is_some()).collect();
        closed.sort_by_key(|p| std::cmp::Reverse(p.closed_at));
        let streak = closed.iter().take_while(|p| p.pnl < Decimal::ZERO).count();
        let last = closed.first().and_then(|p| p.closed_at).unwrap_or(0);
        if streak >= cfg.loss_pause_count && now - last < cfg.loss_pause_minutes as i64 * 60_000 {
            return Err("loss_streak_pause");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn loss(symbol: &str, at: i64) -> Past {
        Past { symbol: symbol.into(), sent_at: Some(at), closed_at: Some(at), pnl: Decimal::from(-1), ..Past::default() }
    }

    #[test]
    fn blocks_cooldown_and_loss_streak() {
        let cfg = RiskConfig::default();
        let now = 100 * 86_400_000 + 3 * 3_600_000;
        let past = vec![loss("BTCUSDT", now - 60_000)];
        assert_eq!(check(&past, "BTCUSDT", Decimal::ONE, Decimal::from(1000), now, &cfg), Err("symbol_cooldown"));
        let past = vec![loss("A", now - 7_200_000), loss("B", now - 7_100_000), loss("C", now - 7_000_000)];
        assert_eq!(check(&past, "D", Decimal::ONE, Decimal::from(1000), now, &cfg), Err("loss_streak_pause"));
        assert_eq!(check(&[], "D", Decimal::from(20), Decimal::from(1000), now, &cfg), Err("max_total_risk"));
    }
}
