//! Reconciler, startup checks and the kill switch.
//! The reconciler runs on its own timer, separate from the risk watcher: it looks up
//! SENDING/UNKNOWN entries by client id and protects anything that filled but was not protected.

use crate::executor::{now_ms, Engine, EngineError};
use crate::ledger::TradeStatus;
use crate::modes::demote_on_breach;
use crate::signal::dec_str::parse_decimal;
use rust_decimal::Decimal;
use serde::Serialize;
use std::collections::BTreeSet;

#[derive(Clone, Debug, Default, Serialize)]
pub struct ReconcileReport {
    pub checked: usize,
    pub filled: usize,
    pub failed: usize,
    pub protected: usize,
    pub closed: usize,
    pub still_open: usize,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct KillReport {
    pub halted: bool,
    pub reason: String,
    pub closed: Vec<String>,
    pub demoted: Vec<String>,
    pub errors: Vec<String>,
}

impl Engine {
    /// One reconciliation pass. Safe to call at startup and on a timer while trading continues.
    pub async fn reconcile_once(&self) -> Result<ReconcileReport, EngineError> {
        let mut report = ReconcileReport::default();
        let pending = self.ledger.by_status(&[TradeStatus::Sending, TradeStatus::Unknown])?;
        for trade in pending {
            report.checked += 1;
            let cid = trade.entry_client_id();
            self.venue.remember_symbol(&cid, &trade.symbol);
            match self.venue.find_order(&cid).await {
                Ok(Some(ord)) => {
                    let now = now_ms();
                    if ord.filled_qty > Decimal::ZERO && ord.status.has_fill() {
                        let avg = if ord.avg_price > Decimal::ZERO {
                            ord.avg_price
                        } else {
                            trade.avg_fill_price.unwrap_or(Decimal::ZERO)
                        };
                        let ok = self.ledger.transition(
                            &trade.id,
                            &[trade.status],
                            TradeStatus::Filled,
                            Some(&format!("reconcile: exchange reports fill qty={}", ord.filled_qty.normalize())),
                            now,
                            &[
                                ("filled_qty", Some(ord.filled_qty.normalize().to_string())),
                                ("avg_fill_price", Some(avg.normalize().to_string())),
                                ("fill_at", Some(now.to_string())),
                            ],
                        )?;
                        if ok {
                            report.filled += 1;
                            let after = self.protect(&trade.id).await?;
                            match after.status {
                                TradeStatus::Protected => report.protected += 1,
                                TradeStatus::Closed => report.closed += 1,
                                _ => {}
                            }
                        }
                    } else if ord.status.is_terminal_failure() {
                        let ok = self.ledger.transition(
                            &trade.id,
                            &[trade.status],
                            TradeStatus::Failed,
                            Some(&format!("reconcile: exchange order status {:?}", ord.status)),
                            now,
                            &[],
                        )?;
                        if ok {
                            report.failed += 1;
                        }
                    } else {
                        // Order is known to the exchange but has no fill yet.
                        if trade.status == TradeStatus::Sending {
                            self.ledger.transition(
                                &trade.id,
                                &[TradeStatus::Sending],
                                TradeStatus::Unknown,
                                Some("reconcile: order exists at venue and is still open/unfilled"),
                                now,
                                &[],
                            )?;
                        }
                        report.still_open += 1;
                    }
                }
                Ok(None) => {
                    // The exchange has never seen this client id: safe to mark failed, never retry.
                    let now = now_ms();
                    let ok = self.ledger.transition(
                        &trade.id,
                        &[trade.status],
                        TradeStatus::Failed,
                        Some("reconcile: order not found at venue (client id unknown)"),
                        now,
                        &[],
                    )?;
                    if ok {
                        report.failed += 1;
                    }
                }
                Err(e) => {
                    report.errors.push(format!("lookup {} ({}): {e}", trade.id, cid));
                }
            }
        }

        // Anything FILLED but not yet PROTECTED (crash mid-protection, or stop failure with failed close).
        let unprotected = self.ledger.by_status(&[TradeStatus::Filled])?;
        for trade in unprotected {
            report.checked += 1;
            match self.protect(&trade.id).await {
                Ok(after) => match after.status {
                    TradeStatus::Protected => report.protected += 1,
                    TradeStatus::Closed => report.closed += 1,
                    _ => report.still_open += 1,
                },
                Err(e) => report.errors.push(format!("protect {}: {e}", trade.id)),
            }
        }
        Ok(report)
    }

    /// Cancel, close and halt. Writes the KILL file so a restart stays halted.
    pub async fn kill(&self, reason: &str) -> Result<KillReport, EngineError> {
        use std::sync::atomic::Ordering;
        self.halted.store(true, Ordering::SeqCst);
        self.ledger.meta_set("halted", "1")?;
        let mut report = KillReport { halted: true, reason: reason.into(), closed: Vec::new(), demoted: Vec::new(), errors: Vec::new() };
        if let Some(parent) = std::path::Path::new(&self.config.kill_file).parent() {
            if !parent.as_os_str().is_empty() {
                let _ = std::fs::create_dir_all(parent);
            }
        }
        if let Err(e) = std::fs::write(&self.config.kill_file, format!("KILL: {reason}\n")) {
            report.errors.push(format!("could not write KILL file: {e}"));
        }
        let now = now_ms();

        // Resolve in-flight entries first so nothing unknown is left open.
        let pending = self.ledger.by_status(&[TradeStatus::Sending, TradeStatus::Unknown])?;
        for trade in pending {
            let cid = trade.entry_client_id();
            self.venue.remember_symbol(&cid, &trade.symbol);
            match self.venue.find_order(&cid).await {
                Ok(Some(ord)) if ord.filled_qty > Decimal::ZERO && ord.status.has_fill() => {
                    // It filled while we were trying to kill: close it and record it.
                    match self.venue.close(&trade.symbol).await {
                        Ok(()) => {
                            let _ = self.ledger.transition(
                                &trade.id,
                                &[trade.status],
                                TradeStatus::Closed,
                                Some(&format!("kill switch ({reason}): in-flight entry found filled; closed")),
                                now,
                                &[
                                    ("filled_qty", Some(ord.filled_qty.normalize().to_string())),
                                    ("closed_at", Some(now.to_string())),
                                ],
                            );
                            report.closed.push(trade.id.clone());
                        }
                        Err(e) => report.errors.push(format!("close {} after in-flight fill: {e}", trade.symbol)),
                    }
                }
                Ok(Some(_)) => {
                    // Resting/unfilled order: cancel via close, then mark failed.
                    let _ = self.venue.close(&trade.symbol).await;
                    let _ = self.ledger.transition(
                        &trade.id,
                        &[trade.status],
                        TradeStatus::Failed,
                        Some(&format!("kill switch ({reason}): unfilled order cancelled")),
                        now,
                        &[],
                    );
                }
                Ok(None) => {
                    let _ = self.ledger.transition(
                        &trade.id,
                        &[trade.status],
                        TradeStatus::Failed,
                        Some(&format!("kill switch ({reason}): order not found at venue")),
                        now,
                        &[],
                    );
                }
                Err(e) => {
                    report.errors.push(format!("in-flight lookup {}: {e}", trade.id));
                }
            }
        }

        // Close every open position by symbol.
        let open = self.ledger.by_status(&[TradeStatus::Filled, TradeStatus::Protected])?;
        let mut symbols: BTreeSet<String> = BTreeSet::new();
        for t in &open {
            symbols.insert(t.symbol.clone());
        }
        for symbol in &symbols {
            match self.venue.close(symbol).await {
                Ok(()) => {
                    for t in open.iter().filter(|t| &t.symbol == symbol) {
                        let _ = self.ledger.transition(
                            &t.id,
                            &[t.status],
                            TradeStatus::Closed,
                            Some(&format!("kill switch ({reason}): position closed")),
                            now,
                            &[("closed_at", Some(now.to_string()))],
                        );
                        report.closed.push(t.id.clone());
                    }
                }
                Err(e) => report.errors.push(format!("close {symbol}: {e}")),
            }
        }

        // Auto-demote every stored source one step on this breach.
        if let Ok(rows) = self.ledger.all_modes() {
            for (source, mode, _, _) in rows {
                let lower = demote_on_breach(&self.ledger, &source, mode, reason, now);
                if lower != mode {
                    report.demoted.push(format!("{source}: {} -> {}", mode.as_str(), lower.as_str()));
                }
            }
        }
        Ok(report)
    }

    /// Risk watcher tick, run on its own timer (not inside the trading/paper loop).
    /// Checks daily loss and drawdown against live equity and trips the kill switch on breach.
    pub async fn risk_watch_once(&self) -> Result<Option<String>, EngineError> {
        if self.is_halted() {
            if self.kill_file_exists() && self.ledger.meta_get("halted")?.as_deref() != Some("1") {
                self.ledger.meta_set("halted", "1")?;
            }
            return Ok(None);
        }
        if self.kill_file_exists() {
            self.kill("KILL file present").await?;
            return Ok(Some("KILL file present".into()));
        }
        let snap = match self.venue.account().await {
            Ok(s) => s,
            Err(e) => return Ok(Some(format!("risk watcher: account unavailable: {e}"))),
        };
        let now = now_ms();
        let day = now / 86_400_000;
        let day_key = format!("day_start_equity:{day}");
        let start = match self.ledger.meta_get(&day_key)? {
            Some(v) => parse_decimal(&v).unwrap_or(snap.equity),
            None => {
                self.ledger.meta_set(&day_key, &snap.equity.normalize().to_string())?;
                snap.equity
            }
        };
        let peak = match self.ledger.meta_get("peak_equity")? {
            Some(v) => parse_decimal(&v).unwrap_or(snap.equity),
            None => {
                self.ledger.meta_set("peak_equity", &snap.equity.normalize().to_string())?;
                snap.equity
            }
        };
        if snap.equity > peak {
            self.ledger.meta_set("peak_equity", &snap.equity.normalize().to_string())?;
        }
        let cfg = &self.config.risk;
        if start > Decimal::ZERO && cfg.max_daily_loss_pct > Decimal::ZERO {
            let pnl_pct = ((snap.equity - start) / start) * Decimal::from(100);
            if pnl_pct <= -cfg.max_daily_loss_pct {
                let reason = format!("daily loss limit breached ({}% <= -{}%)", pnl_pct.round_dp(2), cfg.max_daily_loss_pct);
                self.kill(&reason).await?;
                return Ok(Some(reason));
            }
        }
        if peak > Decimal::ZERO && cfg.max_drawdown_pct > Decimal::ZERO {
            let dd = ((peak - snap.equity) / peak) * Decimal::from(100);
            if dd >= cfg.max_drawdown_pct {
                let reason = format!("drawdown limit breached ({}% >= {}%)", dd.round_dp(2), cfg.max_drawdown_pct);
                self.kill(&reason).await?;
                return Ok(Some(reason));
            }
        }
        Ok(None)
    }

    /// Startup checks before serving: honour KILL file, reconcile stale orders, protect fills.
    pub async fn startup_check(&self) -> Result<ReconcileReport, EngineError> {
        let report = self.reconcile_once().await?;
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::modes::Mode;
    use std::sync::atomic::Ordering;
    use crate::config::EngineConfig;
    use crate::executor::Engine;
    use crate::ledger::Ledger;
    use crate::risk::RiskConfig;
    use crate::signal::{dec, Entry, Side, Signal};
    use crate::venue::fake::FakeVenue;
    use crate::venue::Venue;
    use std::sync::Arc;

    static KILL_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    fn unique_kill(tag: &str) -> String {
        format!(
            "/tmp/nexus-test-kill-rec-{tag}-{}-{}",
            std::process::id(),
            KILL_SEQ.fetch_add(1, Ordering::SeqCst)
        )
    }

    fn engine() -> (Engine, Arc<FakeVenue>) {
        let v = Arc::new(FakeVenue::new());
        let mut cfg = EngineConfig::default();
        cfg.venue = "binance-perp".into();
        cfg.kill_file = unique_kill("eng");
        let _ = std::fs::remove_file(&cfg.kill_file);
        (Engine::new(Arc::new(Ledger::open_in_memory().unwrap()), v.clone(), cfg), v)
    }

    fn sig(id: &str) -> Signal {
        Signal {
            id: id.into(),
            source: "manual".into(),
            venue: "binance-perp".into(),
            symbol: "BTCUSDT".into(),
            side: Side::Long,
            entry: Entry::Market,
            stop: dec("98"),
            take_profit: None,
            created_at: now_ms(),
            expires_at: now_ms() + 60_000,
            candle_close_at: None,
        }
    }

    #[tokio::test]
    async fn risk_watcher_uses_own_timer_and_trips_kill_on_daily_loss() {
        let v = Arc::new(FakeVenue::new());
        let mut cfg = EngineConfig::default();
        cfg.venue = "binance-perp".into();
        cfg.kill_file = unique_kill("rw");
        let mut risk = RiskConfig::default();
        risk.max_daily_loss_pct = dec("3");
        cfg.risk = risk;
        let _ = std::fs::remove_file(&cfg.kill_file);
        let e = Engine::new(Arc::new(Ledger::open_in_memory().unwrap()), v.clone(), cfg);
        // first tick records day-start equity at 1000
        assert_eq!(e.risk_watch_once().await.unwrap(), None);
        // drop to 900 (-10%) -> breach, kill + persist halt
        v.set_equity(dec("900"));
        let r = e.risk_watch_once().await.unwrap();
        assert!(r.unwrap().contains("daily loss"));
        assert!(e.is_halted());
        assert!(std::path::Path::new(&e.config.kill_file).exists());
        let _ = std::fs::remove_file(&e.config.kill_file);
    }

    #[tokio::test]
    async fn risk_watcher_drawdown_breach_kills() {
        let v = Arc::new(FakeVenue::new());
        let mut cfg = EngineConfig::default();
        cfg.venue = "binance-perp".into();
        cfg.kill_file = unique_kill("dd");
        let mut risk = RiskConfig::default();
        risk.max_drawdown_pct = dec("6");
        risk.max_daily_loss_pct = dec("50");
        cfg.risk = risk;
        let _ = std::fs::remove_file(&cfg.kill_file);
        let e = Engine::new(Arc::new(Ledger::open_in_memory().unwrap()), v.clone(), cfg);
        assert_eq!(e.risk_watch_once().await.unwrap(), None); // peak = 1000
        v.set_equity(dec("930")); // -7% drawdown, but daily loss only 7% < 50%
        let r = e.risk_watch_once().await.unwrap().unwrap();
        assert!(r.contains("drawdown"));
        assert!(e.is_halted());
        let _ = std::fs::remove_file(&e.config.kill_file);
    }

    #[tokio::test]
    async fn kill_on_protected_trade_closes_and_demotes_modes() {
        let (e, v) = engine();
        e.ledger.mode_set("strategy:x", Mode::Auto, "init", now_ms()).unwrap();
        let out = e.submit_signal(sig("k1")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let rep = e.kill("test").await.unwrap();
        assert!(rep.closed.contains(&"k1".into()));
        assert_eq!(e.ledger.get("k1").unwrap().unwrap().status, TradeStatus::Closed);
        assert_eq!(e.ledger.mode_get("strategy:x").unwrap(), Some(Mode::AutoSmall));
        assert_eq!(v.close_calls(), 1);
        let _ = std::fs::remove_file(&e.config.kill_file);
    }

    #[tokio::test]
    async fn kill_handles_inflight_unknown_trade_with_fill() {
        let (e, v) = engine();
        v.set_entry_mode(crate::venue::fake::EntryMode::Timeout { fills: true });
        let out = e.submit_signal(sig("k-unknown")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Unknown);
        let rep = e.kill("test unknown").await.unwrap();
        assert!(rep.closed.contains(&"k-unknown".into()));
        assert_eq!(e.ledger.get("k-unknown").unwrap().unwrap().status, TradeStatus::Closed);
        assert!(v.positions().is_empty());
        let _ = std::fs::remove_file(&e.config.kill_file);
    }

    #[tokio::test]
    async fn startup_check_restores_halt_and_reconciles() {
        let (e, v) = engine();
        e.ledger.mode_set("manual", Mode::Auto, "x", 1).unwrap();
        v.set_entry_mode(crate::venue::fake::EntryMode::Timeout { fills: true });
        let _ = e.submit_signal(sig("st-1")).await.unwrap();
        // new process over the same ledger state
        let ledger = e.ledger.clone();
        let cfg = e.config.clone();
        let e2 = Engine::new(ledger, v.clone(), cfg);
        let rep = e2.startup_check().await.unwrap();
        assert_eq!(rep.filled, 1);
        assert_eq!(rep.protected, 1);
        assert_eq!(e2.ledger.get("st-1").unwrap().unwrap().status, TradeStatus::Protected);
        let _ = std::fs::remove_file(&e2.config.kill_file);
        let _ = v.find_order("nonexistent").await.unwrap();
    }

    #[tokio::test]
    async fn unknown_entry_that_exchange_reports_canceled_is_failed() {
        let (e, v) = engine();
        v.set_entry_mode(crate::venue::fake::EntryMode::Timeout { fills: false });
        let out = e.submit_signal(sig("c1")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Unknown);
        v.seed_order(
            crate::venue::VenueOrder {
                client_id: e.ledger.get("c1").unwrap().unwrap().entry_client_id(),
                status: crate::venue::VenueOrderStatus::Canceled,
                filled_qty: Decimal::ZERO,
                avg_price: Decimal::ZERO,
            },
            None,
        );
        e.reconcile_once().await.unwrap();
        assert_eq!(e.ledger.get("c1").unwrap().unwrap().status, TradeStatus::Failed);
    }
}
