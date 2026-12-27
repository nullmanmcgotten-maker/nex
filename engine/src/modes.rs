//! Per-source autonomy modes. The engine owns the mode; a Signal carries no mode field,
//! so a sender cannot promote itself. Promotion rules follow the build plan:
//!   Shadow -> Paper: ~100 resolved signals positive after costs (Telegram) OR backtest pass (strategy)
//!   Paper -> ApproveEach: >= 4 weeks inside the expected range
//!   ApproveEach -> AutoSmall: >= 30 trades, expected slippage, no halts
//!   AutoSmall -> Auto: >= 3 months profitable after costs
//! Any breach (daily loss/drawdown/halt) demotes one step automatically.

use crate::ledger::Ledger;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Mode {
    #[serde(rename = "shadow")]
    Shadow,
    #[serde(rename = "paper")]
    Paper,
    #[serde(rename = "approve_each", alias = "approve-each")]
    ApproveEach,
    #[serde(rename = "auto_small", alias = "auto-small")]
    AutoSmall,
    #[serde(rename = "auto")]
    Auto,
}

impl Mode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Mode::Shadow => "shadow",
            Mode::Paper => "paper",
            Mode::ApproveEach => "approve_each",
            Mode::AutoSmall => "auto_small",
            Mode::Auto => "auto",
        }
    }
    pub fn parse(s: &str) -> Option<Mode> {
        match s.trim().to_ascii_lowercase().replace('-', "_").as_str() {
            "shadow" => Some(Mode::Shadow),
            "paper" => Some(Mode::Paper),
            "approve_each" => Some(Mode::ApproveEach),
            "auto_small" => Some(Mode::AutoSmall),
            "auto" => Some(Mode::Auto),
            _ => None,
        }
    }
    pub fn promote(self) -> Option<Mode> {
        match self {
            Mode::Shadow => Some(Mode::Paper),
            Mode::Paper => Some(Mode::ApproveEach),
            Mode::ApproveEach => Some(Mode::AutoSmall),
            Mode::AutoSmall => Some(Mode::Auto),
            Mode::Auto => None,
        }
    }
    pub fn demote(self) -> Mode {
        match self {
            Mode::Shadow => Mode::Shadow,
            Mode::Paper => Mode::Shadow,
            Mode::ApproveEach => Mode::Paper,
            Mode::AutoSmall => Mode::ApproveEach,
            Mode::Auto => Mode::AutoSmall,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceKind {
    Telegram,
    Strategy,
    NexusTa,
    Manual,
    Other,
}

pub fn classify_source(source: &str) -> SourceKind {
    let s = source.trim();
    if s.starts_with("telegram:") || s == "telegram" {
        SourceKind::Telegram
    } else if s.starts_with("strategy:") {
        SourceKind::Strategy
    } else if s == "nexus-ta" || s.starts_with("nexus-ta:") {
        SourceKind::NexusTa
    } else if s == "manual" || s.starts_with("manual:") {
        SourceKind::Manual
    } else {
        SourceKind::Other
    }
}

#[derive(Clone, Debug, Default)]
pub struct SourceStats {
    pub resolved_signals: u64,
    pub net_pnl_after_costs: f64,
    pub backtest_passed: Option<bool>,
    pub paper_weeks: f64,
    pub paper_in_expected_range: bool,
    pub live_trades: u64,
    pub slippage_within_expected: bool,
    pub halts: u64,
    pub months_profitable: f64,
}

/// What the next mode would be if the source qualifies to move up right now.
pub fn next_mode(current: Mode, kind: SourceKind, stats: &SourceStats) -> Option<Mode> {
    let qualifies = match current {
        Mode::Shadow => match kind {
            SourceKind::Telegram => stats.resolved_signals >= 100 && stats.net_pnl_after_costs > 0.0,
            SourceKind::Strategy | SourceKind::NexusTa => stats.backtest_passed == Some(true),
            SourceKind::Manual | SourceKind::Other => false,
        },
        Mode::Paper => stats.paper_weeks >= 4.0 && stats.paper_in_expected_range,
        Mode::ApproveEach => {
            stats.live_trades >= 30 && stats.slippage_within_expected && stats.halts == 0
        }
        Mode::AutoSmall => stats.months_profitable >= 3.0,
        Mode::Auto => false,
    };
    if qualifies {
        current.promote()
    } else {
        None
    }
}

/// Apply a qualification check and persist the promotion. Returns the new mode if promoted.
pub fn maybe_promote(
    ledger: &Ledger,
    source: &str,
    current: Mode,
    stats: &SourceStats,
    now_ms: i64,
) -> Option<Mode> {
    let kind = classify_source(source);
    let next = next_mode(current, kind, stats)?;
    if ledger.mode_set(source, next, "promotion criteria met", now_ms).is_ok() {
        Some(next)
    } else {
        None
    }
}

/// Auto-demote on a breach. Returns the resulting mode.
pub fn demote_on_breach(ledger: &Ledger, source: &str, current: Mode, reason: &str, now_ms: i64) -> Mode {
    let lower = current.demote();
    if lower != current {
        let _ = ledger.mode_set(source, lower, &format!("auto-demote: {reason}"), now_ms);
    }
    lower
}

fn wildcard_matches(pattern: &str, source: &str) -> bool {
    if pattern == "*" || pattern == source {
        return true;
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        return source.starts_with(prefix);
    }
    // family match: "telegram" matches "telegram:-100"
    source.starts_with(&format!("{pattern}:"))
}

/// Resolve a source's mode: explicit stored mode, then config overrides, then default.
/// Manual tickets default to Auto (they skip source/approval checks but never the risk gate).
pub fn resolve_mode(
    source: &str,
    config_modes: &HashMap<String, Mode>,
    ledger: &Ledger,
) -> Mode {
    if let Ok(Some(m)) = ledger.mode_get(source) {
        return m;
    }
    // Most specific config key wins: exact, then wildcard prefix, then family, then "*".
    if let Some(m) = config_modes.get(source) {
        return *m;
    }
    let mut best: Option<(usize, Mode)> = None;
    for (pat, m) in config_modes {
        if wildcard_matches(pat, source) {
            let score = if pat == "*" { 0 } else if pat.ends_with('*') { pat.len() } else { 1000 + pat.len() };
            if best.map_or(true, |(s, _)| score > s) {
                best = Some((score, *m));
            }
        }
    }
    if let Some((_, m)) = best {
        return m;
    }
    match classify_source(source) {
        SourceKind::Manual => Mode::Auto,
        _ => Mode::Shadow,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ledger::Ledger;

    fn ledger() -> Ledger {
        Ledger::open_in_memory().unwrap()
    }

    #[test]
    fn telegram_starts_shadow_and_needs_100_positive_signals() {
        let mut st = SourceStats { resolved_signals: 99, net_pnl_after_costs: 50.0, ..Default::default() };
        assert_eq!(next_mode(Mode::Shadow, SourceKind::Telegram, &st), None);
        st.resolved_signals = 100;
        st.net_pnl_after_costs = -0.01;
        assert_eq!(next_mode(Mode::Shadow, SourceKind::Telegram, &st), None);
        st.net_pnl_after_costs = 0.01;
        assert_eq!(next_mode(Mode::Shadow, SourceKind::Telegram, &st), Some(Mode::Paper));
    }

    #[test]
    fn strategy_promotion_uses_backtest_pass_mark() {
        let st = SourceStats { resolved_signals: 0, backtest_passed: Some(true), ..Default::default() };
        assert_eq!(next_mode(Mode::Shadow, SourceKind::Strategy, &st), Some(Mode::Paper));
        let st = SourceStats { backtest_passed: Some(false), ..Default::default() };
        assert_eq!(next_mode(Mode::Shadow, SourceKind::Strategy, &st), None);
    }

    #[test]
    fn paper_to_approve_each_needs_four_weeks_in_range() {
        let mut st = SourceStats { paper_weeks: 3.9, paper_in_expected_range: true, ..Default::default() };
        assert_eq!(next_mode(Mode::Paper, SourceKind::Telegram, &st), None);
        st.paper_weeks = 4.0;
        st.paper_in_expected_range = false;
        assert_eq!(next_mode(Mode::Paper, SourceKind::Telegram, &st), None);
        st.paper_in_expected_range = true;
        assert_eq!(next_mode(Mode::Paper, SourceKind::Telegram, &st), Some(Mode::ApproveEach));
    }

    #[test]
    fn approve_each_to_auto_small_needs_30_trades_no_halts() {
        let mut st = SourceStats { live_trades: 30, slippage_within_expected: true, halts: 0, ..Default::default() };
        assert_eq!(next_mode(Mode::ApproveEach, SourceKind::Strategy, &st), Some(Mode::AutoSmall));
        st.halts = 1;
        assert_eq!(next_mode(Mode::ApproveEach, SourceKind::Strategy, &st), None);
        st.halts = 0;
        st.slippage_within_expected = false;
        assert_eq!(next_mode(Mode::ApproveEach, SourceKind::Strategy, &st), None);
        st.slippage_within_expected = true;
        st.live_trades = 29;
        assert_eq!(next_mode(Mode::ApproveEach, SourceKind::Strategy, &st), None);
    }

    #[test]
    fn auto_small_to_auto_needs_three_profitable_months() {
        let mut st = SourceStats { months_profitable: 2.9, ..Default::default() };
        assert_eq!(next_mode(Mode::AutoSmall, SourceKind::Telegram, &st), None);
        st.months_profitable = 3.0;
        assert_eq!(next_mode(Mode::AutoSmall, SourceKind::Telegram, &st), Some(Mode::Auto));
        assert_eq!(next_mode(Mode::Auto, SourceKind::Telegram, &st), None);
    }

    #[test]
    fn resolution_defaults_and_config_overrides() {
        let l = ledger();
        let mut cfg = HashMap::new();
        assert_eq!(resolve_mode("telegram:-100", &cfg, &l), Mode::Shadow);
        assert_eq!(resolve_mode("strategy:ema_cross@v2", &cfg, &l), Mode::Shadow);
        assert_eq!(resolve_mode("manual", &cfg, &l), Mode::Auto);
        cfg.insert("telegram:*".into(), Mode::Paper);
        cfg.insert("*".into(), Mode::Shadow);
        cfg.insert("telegram:-100".into(), Mode::ApproveEach);
        assert_eq!(resolve_mode("telegram:-100", &cfg, &l), Mode::ApproveEach);
        assert_eq!(resolve_mode("telegram:-200", &cfg, &l), Mode::Paper);
        assert_eq!(resolve_mode("strategy:x", &cfg, &l), Mode::Shadow);
        // Stored mode beats config: the engine decides, not the sender or config file.
        l.mode_set("telegram:-100", Mode::Shadow, "test", 1).unwrap();
        assert_eq!(resolve_mode("telegram:-100", &cfg, &l), Mode::Shadow);
    }

    #[test]
    fn breach_demotes_one_step_and_persists() {
        let l = ledger();
        l.mode_set("strategy:x", Mode::Auto, "init", 1).unwrap();
        let m = demote_on_breach(&l, "strategy:x", Mode::Auto, "daily loss", 2);
        assert_eq!(m, Mode::AutoSmall);
        assert_eq!(l.mode_get("strategy:x").unwrap(), Some(Mode::AutoSmall));
        let m = demote_on_breach(&l, "strategy:x", m, "drawdown", 3);
        assert_eq!(m, Mode::ApproveEach);
        assert_eq!(demote_on_breach(&l, "s", Mode::Shadow, "x", 4), Mode::Shadow);
    }

    #[test]
    fn promotion_helper_persists_new_mode() {
        let l = ledger();
        let st = SourceStats { backtest_passed: Some(true), ..Default::default() };
        let got = maybe_promote(&l, "strategy:ema@v1", Mode::Shadow, &st, 10);
        assert_eq!(got, Some(Mode::Paper));
        assert_eq!(l.mode_get("strategy:ema@v1").unwrap(), Some(Mode::Paper));
    }
}
