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
        self.reconcile_pending(&mut report).await?;
        if self.is_halted() {
            // While halted, every still-open trade is a close that has not succeeded yet.
            // Retry each symbol until the venue confirms the position is gone.
            self.retry_close_open(&mut report).await?;
        } else {
            let unprotected = self.ledger.by_status(&[TradeStatus::Filled])?;
            for trade in unprotected {
                report.checked += 1;
                // The send path is still protecting this trade; do not place a second stop.
                if self.is_in_flight(&trade.id) {
                    report.still_open += 1;
                    continue;
                }
                match self.protect(&trade.id).await {
                    Ok(after) => match after.status {
                        TradeStatus::Protected => report.protected += 1,
                        TradeStatus::Closed => report.closed += 1,
                        _ => report.still_open += 1,
                    },
                    Err(e) => report.errors.push(format!("protect {}: {e}", trade.id)),
                }
            }
            let protected = self.ledger.by_status(&[TradeStatus::Protected])?;
            for trade in protected {
                report.checked += 1;
                self.recheck_protected(&trade, &mut report).await?;
            }
        }
        Ok(report)
    }

    async fn reconcile_pending(&self, report: &mut ReconcileReport) -> Result<(), EngineError> {
        let pending = self.ledger.by_status(&[TradeStatus::Sending, TradeStatus::Unknown])?;
        for trade in pending {
            report.checked += 1;
            if self.is_in_flight(&trade.id) {
                // Never race our own entry request: the exchange may simply not have seen
                // the order yet. The next pass after the request finishes will look it up.
                report.still_open += 1;
                continue;
            }
            let cid = trade.entry_client_id();
            self.venue.remember_symbol(&cid, &trade.symbol);
            match self.venue.find_order(&cid).await {
                Ok(Some(mut ord)) => {
                    if ord.filled_qty > Decimal::ZERO
                        && (ord.status.has_fill() || ord.status.is_terminal_failure())
                    {
                        // A partly filled resting order must not be left on the book: cancel
                        // the remainder first, then protect exactly what filled.
                        if ord.status == crate::venue::VenueOrderStatus::PartiallyFilled {
                            match self.cancel_and_final_order(&cid, &ord).await {
                                Ok(after) => ord = after,
                                Err(e) => {
                                    report.errors.push(format!("cancel partial {} ({}): {e}", trade.id, cid));
                                    continue;
                                }
                            }
                        }
                        if ord.filled_qty > Decimal::ZERO {
                            self.record_entry_fill(&trade, &ord, report).await?;
                            continue;
                        }
                    }
                    if ord.status.is_terminal_failure() {
                        let now = now_ms();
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
                        continue;
                    }
                    // Resting/unfilled entry order. Cancel it once the signal is stale.
                    let now = now_ms();
                    if now > trade.expires_at {
                        match self.cancel_and_final_order(&cid, &ord).await {
                            Ok(after) => {
                                if after.filled_qty > Decimal::ZERO {
                                    self.record_entry_fill(&trade, &after, report).await?;
                                } else {
                                    let ok = self.ledger.transition(
                                        &trade.id,
                                        &[trade.status],
                                        TradeStatus::Failed,
                                        Some("reconcile: limit entry expired; unfilled order cancelled"),
                                        now,
                                        &[],
                                    )?;
                                    if ok {
                                        report.failed += 1;
                                    }
                                }
                            }
                            Err(e) => {
                                report.errors.push(format!("cancel expired entry {} ({}): {e}", trade.id, cid));
                            }
                        }
                        continue;
                    }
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
                Ok(None) => {
                    // Give a just-sent order `unknown_grace_ms` to become visible at the
                    // exchange before declaring it missing. A lookup when the venue has not
                    // seen it yet must never turn a real fill into a stopless position.
                    let now = now_ms();
                    let ref_ts = trade.order_sent_at.unwrap_or(trade.updated_at);
                    let grace = self.config.unknown_grace_ms as i64;
                    if now.saturating_sub(ref_ts) < grace {
                        report.still_open += 1;
                        continue;
                    }
                    let ok = self.ledger.transition(
                        &trade.id,
                        &[trade.status],
                        TradeStatus::Failed,
                        Some("reconcile: order not found at venue (client id unknown after grace period)"),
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
        Ok(())
    }

    async fn cancel_and_final_order(
        &self,
        cid: &str,
        fallback: &crate::venue::VenueOrder,
    ) -> Result<crate::venue::VenueOrder, crate::venue::VenueError> {
        self.venue.cancel_order(cid).await?;
        match self.venue.find_order(cid).await? {
            Some(mut after) => {
                if after.filled_qty < fallback.filled_qty {
                    after.filled_qty = fallback.filled_qty;
                }
                if after.avg_price <= Decimal::ZERO {
                    after.avg_price = fallback.avg_price;
                }
                Ok(after)
            }
            None => Ok(fallback.clone()),
        }
    }

    async fn record_entry_fill(
        &self,
        trade: &crate::ledger::Trade,
        ord: &crate::venue::VenueOrder,
        report: &mut ReconcileReport,
    ) -> Result<(), EngineError> {
        let now = now_ms();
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
            if self.is_halted() {
                self.close_open_symbol(&trade.symbol, "reconcile: kill active; in-flight entry closed", report).await?;
            } else {
                let after = self.protect(&trade.id).await?;
                match after.status {
                    TradeStatus::Protected => report.protected += 1,
                    TradeStatus::Closed => report.closed += 1,
                    _ => report.still_open += 1,
                }
            }
        }
        Ok(())
    }

    /// Recheck a PROTECTED trade against the exchange: notice stop/target fills, cancel
    /// the sibling order, and restore/close if a protective order has gone missing.
    async fn recheck_protected(
        &self,
        trade: &crate::ledger::Trade,
        report: &mut ReconcileReport,
    ) -> Result<(), EngineError> {
        let stop_cid = trade.stop_client_id();
        let tp_cid = trade.tp_client_id();
        self.venue.remember_symbol(&stop_cid, &trade.symbol);
        self.venue.remember_symbol(&tp_cid, &trade.symbol);
        let stop = match self.venue.find_order(&stop_cid).await {
            Ok(v) => v,
            Err(e) => {
                report.errors.push(format!("protected stop lookup {}: {e}", trade.id));
                return Ok(());
            }
        };
        let tp = if trade.take_profit.is_some() {
            match self.venue.find_order(&tp_cid).await {
                Ok(v) => v,
                Err(e) => {
                    report.errors.push(format!("protected target lookup {}: {e}", trade.id));
                    return Ok(());
                }
            }
        } else {
            None
        };
        let stop_filled = stop.as_ref().map(order_filled).unwrap_or(false);
        let tp_filled = tp.as_ref().map(order_filled).unwrap_or(false);
        if stop_filled || tp_filled {
            let (which, fill_order, sibling_id, sibling) = if stop_filled {
                ("stop-loss", stop.as_ref().unwrap(), tp_cid.clone(), tp.as_ref())
            } else {
                ("take-profit", tp.as_ref().unwrap(), stop_cid.clone(), stop.as_ref())
            };
            if let Some(sib) = sibling {
                if !matches!(
                    sib.status,
                    crate::venue::VenueOrderStatus::Filled
                        | crate::venue::VenueOrderStatus::Canceled
                        | crate::venue::VenueOrderStatus::Rejected
                        | crate::venue::VenueOrderStatus::Expired
                ) {
                    if let Err(e) = self.venue.cancel_order(&sibling_id).await {
                        report.errors.push(format!("cancel sibling {} for {}: {e}", sibling_id, trade.id));
                        return Ok(());
                    }
                }
            }
            let now = now_ms();
            let mut fields: Vec<(&str, Option<String>)> = vec![("closed_at", Some(now.to_string()))];
            if fill_order.avg_price > Decimal::ZERO {
                fields.push(("exit_price", Some(fill_order.avg_price.normalize().to_string())));
            }
            let reason = format!("reconcile: {} filled", which);
            if self.ledger.transition(
                &trade.id,
                &[TradeStatus::Protected],
                TradeStatus::Closed,
                Some(&reason),
                now,
                &fields,
            )? {
                report.closed += 1;
            }
            return Ok(());
        }

        let stop_active = stop
            .as_ref()
            .map(|o| !o.status.is_terminal_failure())
            .unwrap_or(false);
        let tp_active = if trade.take_profit.is_some() {
            tp.as_ref()
                .map(|o| !o.status.is_terminal_failure())
                .unwrap_or(false)
        } else {
            true
        };
        if !stop_active {
            let pos = position_for_trade(trade);
            match self.venue.place_protection(&pos).await {
                Ok(()) => {
                    let now = now_ms();
                    let _ = self.ledger.patch(
                        &trade.id,
                        &[("reason", Some("reconcile: stop was missing; protection re-placed".into()))],
                        now,
                    )?;
                    report.protected += 1;
                }
                Err(pe) => {
                    let now = now_ms();
                    match self.venue.close(&trade.symbol).await {
                        Ok(()) => {
                            let reason = format!(
                                "reconcile: stop missing and re-protect failed ({pe}); position closed"
                            );
                            if self.ledger.transition(
                                &trade.id,
                                &[TradeStatus::Protected],
                                TradeStatus::Closed,
                                Some(&reason),
                                now,
                                &[("closed_at", Some(now.to_string()))],
                            )? {
                                report.closed += 1;
                            }
                        }
                        Err(ce) => {
                            report.errors.push(format!(
                                "close {} after missing stop for {}: {ce}",
                                trade.symbol, trade.id
                            ));
                            let _ = self.ledger.patch(
                                &trade.id,
                                &[(
                                    "reason",
                                    Some(format!(
                                        "STOP MISSING ({pe}); CLOSE FAILED ({ce}) — reconciler retrying"
                                    )),
                                )],
                                now,
                            )?;
                        }
                    }
                }
            }
        } else if !tp_active {
            let pos = position_for_trade(trade);
            match self.venue.place_protection(&pos).await {
                Ok(()) => {
                    let now = now_ms();
                    let _ = self.ledger.patch(
                        &trade.id,
                        &[("reason", Some("reconcile: take-profit was missing; protection re-placed".into()))],
                        now,
                    )?;
                    report.protected += 1;
                }
                Err(e) => report.errors.push(format!("re-protect take-profit {}: {e}", trade.id)),
            }
        }
        Ok(())
    }

    async fn close_open_symbol(
        &self,
        symbol: &str,
        reason: &str,
        report: &mut ReconcileReport,
    ) -> Result<(), EngineError> {
        let open = self.ledger.by_status(&[TradeStatus::Filled, TradeStatus::Protected])?;
        let matching: Vec<crate::ledger::Trade> = open.into_iter().filter(|t| t.symbol == symbol).collect();
        if matching.is_empty() {
            return Ok(());
        }
        match self.venue.close(symbol).await {
            Ok(()) => {
                let now = now_ms();
                for t in matching {
                    let ok = self.ledger.transition(
                        &t.id,
                        &[t.status],
                        TradeStatus::Closed,
                        Some(reason),
                        now,
                        &[("closed_at", Some(now.to_string()))],
                    )?;
                    if ok {
                        report.closed += 1;
                    }
                }
            }
            Err(e) => report.errors.push(format!("close {symbol}: {e}")),
        }
        Ok(())
    }

    async fn retry_close_open(&self, report: &mut ReconcileReport) -> Result<(), EngineError> {
        let open = self.ledger.by_status(&[TradeStatus::Filled, TradeStatus::Protected])?;
        let mut symbols: BTreeSet<String> = BTreeSet::new();
        for t in &open {
            symbols.insert(t.symbol.clone());
        }
        for symbol in symbols {
            self.close_open_symbol(&symbol, "reconcile: halted; close retry succeeded", report)
                .await?;
        }
        Ok(())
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
                    // Resting/unfilled order: cancel just this order, then mark failed.
                    match self.venue.cancel_order(&cid).await {
                        Ok(()) => {
                            let _ = self.ledger.transition(
                                &trade.id,
                                &[trade.status],
                                TradeStatus::Failed,
                                Some(&format!("kill switch ({reason}): unfilled order cancelled")),
                                now,
                                &[],
                            );
                        }
                        Err(e) => report.errors.push(format!("cancel in-flight {}: {e}", trade.id)),
                    }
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
        // A zero/negative equity snapshot (bad parse, empty response, account reset) is
        // not a -100% wipeout. Ignore it without touching day-start/peak or the kill switch.
        if snap.equity <= Decimal::ZERO {
            return Ok(Some(format!(
                "risk watcher: ignoring non-positive equity snapshot ({} {})",
                snap.equity, snap.account_currency
            )));
        }
        let now = now_ms();
        let day = now / 86_400_000;
        let day_key = format!("day_start_equity:{day}");
        let baseline = |key: &str| -> Result<Decimal, EngineError> {
            match self.ledger.meta_get(key)? {
                Some(v) => match parse_decimal(&v) {
                    Ok(d) if d > Decimal::ZERO => Ok(d),
                    _ => {
                        self.ledger.meta_set(key, &snap.equity.normalize().to_string())?;
                        Ok(snap.equity)
                    }
                },
                None => {
                    self.ledger.meta_set(key, &snap.equity.normalize().to_string())?;
                    Ok(snap.equity)
                }
            }
        };
        let start = baseline(&day_key)?;
        let peak = baseline("peak_equity")?;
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

fn order_filled(o: &crate::venue::VenueOrder) -> bool {
    o.status == crate::venue::VenueOrderStatus::Filled
        || (o.filled_qty > Decimal::ZERO && o.status.has_fill())
}

fn position_for_trade(trade: &crate::ledger::Trade) -> crate::venue::Position {
    crate::venue::Position {
        client_id_base: trade.client_id_base.clone(),
        symbol: trade.symbol.clone(),
        side: trade.side,
        qty: trade.filled_qty.unwrap_or(trade.qty),
        entry_price: trade.avg_fill_price.unwrap_or(Decimal::ZERO),
        stop: trade.stop,
        take_profit: trade.take_profit,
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
    use crate::venue::fake::{EntryMode, FakeVenue};
    use crate::venue::{Venue, VenueOrderStatus};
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
    async fn risk_watcher_ignores_zero_equity_snapshot() {
        let v = Arc::new(FakeVenue::new());
        let mut cfg = EngineConfig::default();
        cfg.venue = "binance-perp".into();
        cfg.kill_file = unique_kill("rwzero");
        let mut risk = RiskConfig::default();
        risk.max_daily_loss_pct = dec("3");
        cfg.risk = risk;
        let _ = std::fs::remove_file(&cfg.kill_file);
        let e = Engine::new(Arc::new(Ledger::open_in_memory().unwrap()), v.clone(), cfg);
        assert_eq!(e.risk_watch_once().await.unwrap(), None); // start/peak = 1000
        v.set_equity(dec("0"));
        let r = e.risk_watch_once().await.unwrap();
        assert!(r.unwrap().contains("non-positive equity"));
        assert!(!e.is_halted(), "zero equity snapshot must not trip the kill switch");
        assert!(!std::path::Path::new(&e.config.kill_file).exists());
        assert_eq!(e.ledger.meta_get("peak_equity").unwrap().as_deref(), Some("1000"));
        // A real loss after the ignored snapshot still kills normally.
        v.set_equity(dec("900"));
        let r = e.risk_watch_once().await.unwrap();
        assert!(r.unwrap().contains("daily loss"));
        assert!(e.is_halted());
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
    #[tokio::test]
    async fn kill_close_failure_is_retried_by_reconciler_until_closed() {
        let (e, v) = engine();
        let out = e.submit_signal(sig("k-retry")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        v.set_close_error(Some("exchange close failed".into()));
        let rep = e.kill("test close retry").await.unwrap();
        assert!(rep.errors.iter().any(|x| x.contains("exchange close failed")));
        assert_eq!(e.ledger.get("k-retry").unwrap().unwrap().status, TradeStatus::Protected);
        assert!(!v.positions().is_empty(), "position still open");
        // Stop order must NOT have been cancelled by the failed close.
        let t = e.ledger.get("k-retry").unwrap().unwrap();
        let stop = v.order(&t.stop_client_id()).unwrap();
        assert_eq!(stop.status, VenueOrderStatus::New);
        assert!(!v.cancelled().contains(&t.stop_client_id()));

        v.set_close_error(None);
        let rep2 = e.reconcile_once().await.unwrap();
        assert!(rep2.closed >= 1);
        assert_eq!(e.ledger.get("k-retry").unwrap().unwrap().status, TradeStatus::Closed);
        assert!(v.positions().is_empty());
        // After the successful close the protective orders are cleaned up.
        assert!(v.cancelled().contains(&t.stop_client_id()));
        let _ = std::fs::remove_file(&e.config.kill_file);
    }

    #[tokio::test]
    async fn protected_trade_stop_fill_closes_ledger_and_cancels_target() {
        let (e, v) = engine();
        let mut s = sig("p-stop-fill");
        s.take_profit = Some(dec("106"));
        let out = e.submit_signal(s).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let t = e.ledger.get("p-stop-fill").unwrap().unwrap();
        v.set_order_status(&t.stop_client_id(), VenueOrderStatus::Filled, dec("1"), dec("98"));
        v.remove_positions("BTCUSDT");
        let rep = e.reconcile_once().await.unwrap();
        assert_eq!(rep.closed, 1);
        let after = e.ledger.get("p-stop-fill").unwrap().unwrap();
        assert_eq!(after.status, TradeStatus::Closed);
        assert!(after.reason.unwrap_or_default().contains("stop-loss"));
        assert_eq!(after.exit_price, Some(dec("98")));
        assert!(v.cancelled().contains(&t.tp_client_id()), "sibling take-profit cancelled");
    }

    #[tokio::test]
    async fn protected_trade_target_fill_closes_ledger_and_cancels_stop() {
        let (e, v) = engine();
        let mut s = sig("p-tp-fill");
        s.take_profit = Some(dec("106"));
        let out = e.submit_signal(s).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let t = e.ledger.get("p-tp-fill").unwrap().unwrap();
        v.set_order_status(&t.tp_client_id(), VenueOrderStatus::Filled, dec("1"), dec("106"));
        v.remove_positions("BTCUSDT");
        let rep = e.reconcile_once().await.unwrap();
        assert_eq!(rep.closed, 1);
        let after = e.ledger.get("p-tp-fill").unwrap().unwrap();
        assert_eq!(after.status, TradeStatus::Closed);
        assert!(after.reason.unwrap_or_default().contains("take-profit"));
        assert_eq!(after.exit_price, Some(dec("106")));
        assert!(v.cancelled().contains(&t.stop_client_id()));
    }

    #[tokio::test]
    async fn protected_trade_missing_stop_is_replaced_or_position_closed() {
        let (e, v) = engine();
        let out = e.submit_signal(sig("p-stop-missing")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let t = e.ledger.get("p-stop-missing").unwrap().unwrap();
        // Mark the stop as cancelled (missing protection) while position is still open.
        v.set_order_status(&t.stop_client_id(), VenueOrderStatus::Canceled, Decimal::ZERO, Decimal::ZERO);
        let before = v.protection_calls();
        let rep = e.reconcile_once().await.unwrap();
        assert!(rep.protected >= 1);
        assert_eq!(v.protection_calls(), before + 1);
        assert_eq!(e.ledger.get("p-stop-missing").unwrap().unwrap().status, TradeStatus::Protected);

        // If re-placing protection fails, the position is closed immediately.
        v.set_order_status(&t.stop_client_id(), VenueOrderStatus::Canceled, Decimal::ZERO, Decimal::ZERO);
        v.set_protection_error(Some("stop endpoint down".into()));
        e.reconcile_once().await.unwrap();
        let after = e.ledger.get("p-stop-missing").unwrap().unwrap();
        assert_eq!(after.status, TradeStatus::Closed);
        assert!(v.positions().is_empty());
    }

    #[tokio::test]
    async fn resting_limit_order_expires_and_is_cancelled() {
        let (e, v) = engine();
        v.set_entry_mode(EntryMode::Resting);
        let mut s = sig("lim-expire");
        s.entry = Entry::Limit { price: dec("100") };
        let out = e.submit_signal(s).await.unwrap();
        assert_eq!(out.status, TradeStatus::Unknown);
        let t = e.ledger.get("lim-expire").unwrap().unwrap();
        // not expired yet: order stays resting
        e.reconcile_once().await.unwrap();
        assert_eq!(v.order(&t.entry_client_id()).unwrap().status, VenueOrderStatus::New);
        // expire the signal
        let old = now_ms() - 1000;
        e.ledger.patch("lim-expire", &[("expires_at", Some(old.to_string()))], now_ms()).unwrap();
        e.reconcile_once().await.unwrap();
        assert_eq!(e.ledger.get("lim-expire").unwrap().unwrap().status, TradeStatus::Failed);
        assert_eq!(v.order(&t.entry_client_id()).unwrap().status, VenueOrderStatus::Canceled);
        assert!(v.cancelled().contains(&t.entry_client_id()));
        assert!(v.protections().is_empty());
    }

    #[tokio::test]
    async fn partially_filled_limit_cancels_remainder_and_protects_fill() {
        let (e, v) = engine();
        v.set_entry_mode(EntryMode::Resting);
        let mut s = sig("lim-partial");
        s.entry = Entry::Limit { price: dec("100") };
        let out = e.submit_signal(s).await.unwrap();
        assert_eq!(out.status, TradeStatus::Unknown);
        let t = e.ledger.get("lim-partial").unwrap().unwrap();
        v.set_order_status(&t.entry_client_id(), VenueOrderStatus::PartiallyFilled, dec("0.4"), dec("100"));
        e.reconcile_once().await.unwrap();
        let after = e.ledger.get("lim-partial").unwrap().unwrap();
        assert_eq!(after.status, TradeStatus::Protected);
        assert_eq!(after.filled_qty, Some(dec("0.4")));
        assert_eq!(v.order(&t.entry_client_id()).unwrap().status, VenueOrderStatus::Canceled);
        assert_eq!(v.protections().last().unwrap().qty, dec("0.4"));
    }

}
