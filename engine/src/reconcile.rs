//! Reconciler, startup checks and the kill switch.
//! The reconciler runs on its own timer, separate from the risk watcher: it looks up
//! SENDING/UNKNOWN entries by client id and protects anything that filled but was not protected.

use crate::executor::{break_even_price, now_ms, trail_stop_price, Engine, EngineError};
use crate::ledger::TradeStatus;
use crate::modes::demote_on_breach;
use crate::signal::dec_str::parse_decimal;
use rust_decimal::Decimal;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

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

#[derive(Clone, Debug, Serialize)]
pub struct CloseReport {
    pub ok: bool,
    pub symbol: Option<String>,
    pub reason: String,
    pub closed: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ResumeReport {
    pub halted: bool,
    pub reason: String,
    pub kill_file_removed: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct TradeActionReport {
    pub ok: bool,
    pub id: String,
    pub action: String,
    #[serde(with = "crate::signal::dec_opt_str")]
    pub closed_qty: Option<Decimal>,
    #[serde(with = "crate::signal::dec_opt_str")]
    pub remaining_qty: Option<Decimal>,
    pub trade: Option<crate::ledger::Trade>,
    pub error: Option<String>,
}

impl Engine {
    /// One reconciliation pass. Safe to call at startup and on a timer while trading continues.
    pub async fn reconcile_once(&self) -> Result<ReconcileReport, EngineError> {
        let _serial = self.reconcile_lock.lock().await;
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
            let _ = self.sync_execution_accounting().await;
            let open = self.ledger.by_status(&[
                TradeStatus::Protected,
                TradeStatus::Tp1Done,
                TradeStatus::Tp2Done,
            ])?;
            for trade in open {
                report.checked += 1;
                if self.maybe_time_stop(&trade, &mut report).await? {
                    continue;
                }
                if trade.is_tiered() {
                    self.recheck_tiered(&trade, &mut report).await?;
                } else if trade.status == TradeStatus::Protected {
                    self.recheck_protected(&trade, &mut report).await?;
                }
            }
        }
        Ok(report)
    }

    /// Time stop: if the trade has not reached `time_stop_r` after N candles
    /// (of the engine timeframe), close it at market.
    async fn maybe_time_stop(
        &self,
        trade: &crate::ledger::Trade,
        report: &mut ReconcileReport,
    ) -> Result<bool, EngineError> {
        let candles = self.config.time_stop_candles;
        if candles == 0 || !trade.is_open() {
            return Ok(false);
        }
        let opened = trade.fill_at.unwrap_or(trade.created_at);
        let hold_ms = timeframe_ms(&self.config.timeframe) * i64::from(candles);
        let now = now_ms();
        if now.saturating_sub(opened) < hold_ms {
            return Ok(false);
        }
        let rules = match self.venue.rules(&trade.symbol).await {
            Ok(r) => r,
            Err(_) => return Ok(false),
        };
        let entry = trade.avg_fill_price.unwrap_or(rules.last_price);
        let risk = (entry - trade.stop).abs();
        if risk <= Decimal::ZERO {
            return Ok(false);
        }
        let r_mult = (rules.last_price - entry) * trade.side.dir() / risk;
        if r_mult >= self.config.time_stop_r {
            return Ok(false);
        }
        let before = self
            .ledger
            .get(&trade.id)?
            .map(|t| t.status == TradeStatus::Closed)
            .unwrap_or(true);
        self.close_open_symbol(
            &trade.symbol,
            &format!(
                "time stop: {r_mult:.2}R after {} candles (target {}R)",
                candles, self.config.time_stop_r
            ),
            report,
        )
        .await?;
        let after = self
            .ledger
            .get(&trade.id)?
            .map(|t| t.status == TradeStatus::Closed)
            .unwrap_or(false);
        let _ = before;
        Ok(after)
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
            if avg > Decimal::ZERO && ord.filled_qty > Decimal::ZERO {
                let _ = self.ledger.record_fill(
                    &trade.id,
                    &exit_order_id(ord),
                    "entry",
                    avg,
                    ord.filled_qty,
                    Decimal::ZERO,
                    Decimal::ZERO,
                    now,
                );
            }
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
            let fallback_price = if fill_order.avg_price <= Decimal::ZERO {
                self.venue
                    .rules(&trade.symbol)
                    .await
                    .ok()
                    .map(|r| r.last_price)
                    .filter(|p| *p > Decimal::ZERO)
            } else {
                None
            };
            let reason = format!("reconcile: {} filled", which);
            if self.transition_close(
                trade,
                remaining_qty(trade),
                Some(fill_order),
                fallback_price,
                &reason,
                now,
                &[TradeStatus::Protected],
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
                Err(pe) if pe.is_ambiguous() => {
                    report.errors.push(format!(
                        "re-protect stop {} unconfirmed ({pe}); will retry",
                        trade.id
                    ));
                }
                Err(pe) => {
                    let now = now_ms();
                    match self.venue.close(&trade.symbol).await {
                        Ok(close_order) => {
                            let reason = format!(
                                "reconcile: stop missing and re-protect failed ({pe}); position closed"
                            );
                            if self.transition_close(
                                trade,
                                remaining_qty(trade),
                                close_order.as_ref(),
                                None,
                                &reason,
                                now,
                                &[TradeStatus::Protected],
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

    /// Reconcile a tiered-exit trade through Protected -> TP1_Done -> TP2_Done -> Closed.
    /// All transitions are idempotent and every step is recoverable from the ledger after restart.
    async fn recheck_tiered(
        &self,
        trade: &crate::ledger::Trade,
        report: &mut ReconcileReport,
    ) -> Result<(), EngineError> {
        let stop_cid = trade.stop_client_id();
        let tp1_cid = trade.tp1_client_id();
        let tp2_cid = trade.tp2_client_id();
        for cid in [&stop_cid, &tp1_cid, &tp2_cid] {
            self.venue.remember_symbol(cid, &trade.symbol);
        }
        // Best-effort cleanup of old stops left behind by a failed cancel.
        for orphan in trade.exit.orphan_stops.clone() {
            self.venue.remember_symbol(&orphan, &trade.symbol);
            if self.venue.cancel_order(&orphan).await.is_ok() {
                let mut ex = trade.exit.clone();
                ex.orphan_stops.retain(|c| c != &orphan);
                let _ = self.ledger.patch(
                    &trade.id,
                    &[("exit_state", Some(serde_json::to_string(&ex).unwrap_or_else(|_| "{}".into())))],
                    now_ms(),
                );
            }
        }
        let stop = match self.venue.find_order(&stop_cid).await {
            Ok(v) => v,
            Err(e) => {
                report.errors.push(format!("tiered stop lookup {}: {e}", trade.id));
                return Ok(());
            }
        };
        if let Some(s) = &stop {
            if order_filled(s) {
                return self.finish_tiered_close(trade, s, "tiered stop-loss/trailing stop filled", report).await;
            }
        }
        match trade.status {
            TradeStatus::Protected => self.tiered_protected(trade, report).await,
            TradeStatus::Tp1Done => self.tiered_after_tp1(trade, report).await,
            TradeStatus::Tp2Done => self.tiered_runner(trade, report).await,
            _ => Ok(()),
        }
    }

    async fn tiered_protected(
        &self,
        trade: &crate::ledger::Trade,
        report: &mut ReconcileReport,
    ) -> Result<(), EngineError> {
        let exit = trade.exit.clone();
        let total = trade.filled_qty.unwrap_or(trade.qty);
        let tp1_qty = exit.tp1_qty.unwrap_or(Decimal::ZERO);
        let tp2_qty = exit.tp2_qty.unwrap_or(Decimal::ZERO);
        let entry = trade.avg_fill_price.unwrap_or(Decimal::ZERO);

        let tp1 = if tp1_qty > Decimal::ZERO {
            match self.venue.find_order(&trade.tp1_client_id()).await {
                Ok(v) => v,
                Err(e) => {
                    report.errors.push(format!("tiered TP1 lookup {}: {e}", trade.id));
                    return Ok(());
                }
            }
        } else {
            None
        };
        let tp2 = if tp2_qty > Decimal::ZERO {
            match self.venue.find_order(&trade.tp2_client_id()).await {
                Ok(v) => v,
                Err(e) => {
                    report.errors.push(format!("tiered TP2 lookup {}: {e}", trade.id));
                    return Ok(());
                }
            }
        } else {
            None
        };

        // TP1 filled: book the partial, move to TP1_Done and move the stop to break-even.
        if tp1.as_ref().map(order_filled).unwrap_or(false) && tp1_qty > Decimal::ZERO {
            let fill = tp1.as_ref().unwrap();
            let px = if fill.avg_price > Decimal::ZERO { fill.avg_price } else { exit.tp1.unwrap_or(entry) };
            let now = now_ms();
            let mut ex = exit.clone();
            ex.tp1_filled_at = Some(now);
            ex.tp1_exit_price = Some(px);
            let pnl = pnl_add(trade, tp1_qty, px);
            let reason = format!(
                "reconcile: TP1 filled qty={} at {}; stop moving to break-even",
                tp1_qty.normalize(), px.normalize()
            );
            let ok = self.ledger.transition(
                &trade.id,
                &[TradeStatus::Protected],
                TradeStatus::Tp1Done,
                Some(&reason),
                now,
                &[
                    ("exit_state", Some(serde_json::to_string(&ex).unwrap_or_else(|_| "{}".into()))),
                    ("realized_pnl", Some(pnl.normalize().to_string())),
                ],
            )?;
            if ok {
                if px > Decimal::ZERO && tp1_qty > Decimal::ZERO {
                    let _ = self.ledger.record_fill(
                        &trade.id,
                        &exit_order_id(fill),
                        "exit",
                        px,
                        tp1_qty,
                        Decimal::ZERO,
                        Decimal::ZERO,
                        now,
                    );
                }
                let after = self.ledger.get(&trade.id)?.unwrap();
                let remaining = (total - tp1_qty).normalize();
                self.ensure_tiered_stop(
                    &after,
                    break_even_price(entry, trade.side, self.round_trip_cost_rate()),
                    remaining,
                    "reconcile: break-even stop after TP1",
                    report,
                ).await?;
            }
            return Ok(());
        }
        // If TP1 was skipped because it was below the minimum, a TP2 fill advances directly.
        if tp1_qty <= Decimal::ZERO && tp2.as_ref().map(order_filled).unwrap_or(false) && tp2_qty > Decimal::ZERO {
            let fill = tp2.as_ref().unwrap();
            let px = if fill.avg_price > Decimal::ZERO { fill.avg_price } else { exit.tp2.unwrap_or(entry) };
            let now = now_ms();
            let mut ex = exit.clone();
            ex.tp2_filled_at = Some(now);
            ex.tp2_exit_price = Some(px);
            let pnl = pnl_add(trade, tp2_qty, px);
            let reason = format!("reconcile: TP2 filled qty={} at {} (TP1 merged)", tp2_qty.normalize(), px.normalize());
            let ok = self.ledger.transition(
                &trade.id,
                &[TradeStatus::Protected],
                TradeStatus::Tp2Done,
                Some(&reason),
                now,
                &[
                    ("exit_state", Some(serde_json::to_string(&ex).unwrap_or_else(|_| "{}".into()))),
                    ("realized_pnl", Some(pnl.normalize().to_string())),
                ],
            )?;
            if ok {
                if px > Decimal::ZERO && tp2_qty > Decimal::ZERO {
                    let _ = self.ledger.record_fill(
                        &trade.id,
                        &exit_order_id(fill),
                        "exit",
                        px,
                        tp2_qty,
                        Decimal::ZERO,
                        Decimal::ZERO,
                        now,
                    );
                }
                let after = self.ledger.get(&trade.id)?.unwrap();
                self.start_runner_trail(&after, px, report).await?;
            }
            return Ok(());
        }

        // Missing/terminal TP orders that did not fill are re-placed (stop is already in place).
        if tp1_qty > Decimal::ZERO {
            let needs = tp1.as_ref().map(|o| !order_filled(o) && o.status.is_terminal_failure()).unwrap_or(true);
            if needs {
                self.place_tiered_tp(trade, true, report).await;
            }
        }
        if tp2_qty > Decimal::ZERO {
            let needs = tp2.as_ref().map(|o| !order_filled(o) && o.status.is_terminal_failure()).unwrap_or(true);
            if needs {
                self.place_tiered_tp(trade, false, report).await;
            }
        }

        // Stop must remain active for the whole filled quantity; repair if missing.
        self.ensure_tiered_stop(trade, trade.stop, total, "reconcile: stop was missing; re-placed", report).await
    }

    async fn tiered_after_tp1(
        &self,
        trade: &crate::ledger::Trade,
        report: &mut ReconcileReport,
    ) -> Result<(), EngineError> {
        let exit = trade.exit.clone();
        let total = trade.filled_qty.unwrap_or(trade.qty);
        let tp1_qty = exit.tp1_qty.unwrap_or(Decimal::ZERO);
        let tp2_qty = exit.tp2_qty.unwrap_or(Decimal::ZERO);
        let runner_qty = exit.runner_qty.unwrap_or(Decimal::ZERO);
        let entry = trade.avg_fill_price.unwrap_or(Decimal::ZERO);
        let remaining = (total - tp1_qty).normalize();

        let tp2 = if tp2_qty > Decimal::ZERO {
            match self.venue.find_order(&trade.tp2_client_id()).await {
                Ok(v) => v,
                Err(e) => {
                    report.errors.push(format!("tiered TP2 lookup {}: {e}", trade.id));
                    return Ok(());
                }
            }
        } else {
            None
        };

        if tp2.as_ref().map(order_filled).unwrap_or(false) && tp2_qty > Decimal::ZERO {
            let fill = tp2.as_ref().unwrap();
            let px = if fill.avg_price > Decimal::ZERO { fill.avg_price } else { exit.tp2.unwrap_or(entry) };
            let now = now_ms();
            let mut ex = exit.clone();
            ex.tp2_filled_at = Some(now);
            ex.tp2_exit_price = Some(px);
            let pnl = pnl_add(trade, tp2_qty, px);
            let reason = format!(
                "reconcile: TP2 filled qty={} at {}; starting trailing stop on runner qty={}",
                tp2_qty.normalize(), px.normalize(), runner_qty.normalize()
            );
            let ok = self.ledger.transition(
                &trade.id,
                &[TradeStatus::Tp1Done],
                TradeStatus::Tp2Done,
                Some(&reason),
                now,
                &[
                    ("exit_state", Some(serde_json::to_string(&ex).unwrap_or_else(|_| "{}".into()))),
                    ("realized_pnl", Some(pnl.normalize().to_string())),
                ],
            )?;
            if ok {
                if px > Decimal::ZERO && tp2_qty > Decimal::ZERO {
                    let _ = self.ledger.record_fill(
                        &trade.id,
                        &exit_order_id(fill),
                        "exit",
                        px,
                        tp2_qty,
                        Decimal::ZERO,
                        Decimal::ZERO,
                        now,
                    );
                }
                let after = self.ledger.get(&trade.id)?.unwrap();
                self.start_runner_trail(&after, px, report).await?;
            }
            return Ok(());
        }

        // TP2 missing and not filled: re-place it.
        if tp2_qty > Decimal::ZERO {
            let needs = tp2.as_ref().map(|o| !order_filled(o) && o.status.is_terminal_failure()).unwrap_or(true);
            if needs {
                self.place_tiered_tp(trade, false, report).await;
            }
        }
        // Start the runner trail immediately when there is no TP2 order (merged away).
        if tp2_qty <= Decimal::ZERO && runner_qty > Decimal::ZERO {
            return self.start_runner_trail(trade, entry, report).await;
        }
        // Keep the stop at break-even for the remaining quantity (also repairs a missing stop).
        self.ensure_tiered_stop(
            trade,
            break_even_price(entry, trade.side, self.round_trip_cost_rate()),
            remaining,
            "reconcile: restoring break-even stop after TP1",
            report,
        ).await
    }

    async fn tiered_runner(
        &self,
        trade: &crate::ledger::Trade,
        report: &mut ReconcileReport,
    ) -> Result<(), EngineError> {
        let exit = trade.exit.clone();
        let runner_qty = exit.runner_qty.unwrap_or(Decimal::ZERO);
        if runner_qty <= Decimal::ZERO {
            let now = now_ms();
            let _ = self.ledger.transition(
                &trade.id,
                &[TradeStatus::Tp2Done],
                TradeStatus::Closed,
                Some("reconcile: no runner quantity left; closing ledger"),
                now,
                &[("closed_at", Some(now.to_string()))],
            );
            return Ok(());
        }
        // Mark-to-market using the latest venue price updates the watermark.
        let price = match self.venue.rules(&trade.symbol).await {
            Ok(r) if r.last_price > Decimal::ZERO => Some(r.last_price),
            _ => None,
        };
        let mut ex = exit.clone();
        if let Some(p) = price {
            match trade.side {
                crate::signal::Side::Long => {
                    if ex.high_watermark.map(|h| p > h).unwrap_or(true) {
                        ex.high_watermark = Some(p);
                    }
                }
                crate::signal::Side::Short => {
                    if ex.low_watermark.map(|l| p < l).unwrap_or(true) {
                        ex.low_watermark = Some(p);
                    }
                }
            }
        }
        let watermark = match trade.side {
            crate::signal::Side::Long => ex.high_watermark,
            crate::signal::Side::Short => ex.low_watermark,
        };
        let desired = watermark.and_then(|w| trail_stop_price(trade, w, self.round_trip_cost_rate())).unwrap_or(trade.stop);
        if serde_json::to_string(&ex).ok() != serde_json::to_string(&trade.exit).ok() {
            let _ = self.ledger.patch(
                &trade.id,
                &[("exit_state", Some(serde_json::to_string(&ex).unwrap_or_else(|_| "{}".into())))],
                now_ms(),
            )?;
        }
        let latest = self.ledger.get(&trade.id)?.unwrap_or_else(|| trade.clone());
        self.ensure_tiered_stop(
            &latest,
            desired,
            runner_qty,
            "reconcile: trailing stop updated",
            report,
        ).await
    }

    /// Ensure a stop at `desired` for `qty` is live. Places and confirms a new stop
    /// before cancelling the old one. If the current stop is already active and at the
    /// desired price/quantity, nothing is sent. Never widens the stop.
    async fn ensure_tiered_stop(
        &self,
        trade: &crate::ledger::Trade,
        desired: Decimal,
        qty: Decimal,
        reason: &str,
        report: &mut ReconcileReport,
    ) -> Result<(), EngineError> {
        if qty <= Decimal::ZERO {
            return Ok(());
        }
        let dir = trade.side.dir();
        let target = if (desired - trade.stop) * dir > Decimal::ZERO { desired } else { trade.stop };
        let cid = trade.stop_client_id();
        self.venue.remember_symbol(&cid, &trade.symbol);
        let current = match self.venue.find_order(&cid).await {
            Ok(v) => v,
            Err(e) => {
                report.errors.push(format!("tiered stop check {}: {e}", trade.id));
                return Ok(());
            }
        };
        let active = current
            .as_ref()
            .map(|o| !order_filled(o) && !o.status.is_terminal_failure())
            .unwrap_or(false);
        if active {
            let qty_ok = trade.exit.stop_qty.map(|q| q == qty.normalize()).unwrap_or(false);
            // Already at the exact target price and quantity: no order needed.
            if target == trade.stop && qty_ok {
                return Ok(());
            }
            if let Err(e) = self.move_stop(trade, target, qty, reason).await {
                report.errors.push(format!("move stop {}: {e}", trade.id));
            } else {
                report.protected += 1;
            }
            return Ok(());
        }
        // Current stop is missing/canceled: place a fresh one at the safe target price.
        let mut ex = trade.exit.clone();
        let next_seq = ex.stop_seq + 1;
        let new_cid = format!("{}-s{}", trade.client_id_base, next_seq);
        let order = crate::venue::ProtectiveOrder {
            client_id: new_cid.clone(),
            symbol: trade.symbol.clone(),
            side: trade.side,
            kind: crate::venue::ProtectiveKind::StopMarket,
            qty: qty.normalize(),
            trigger: target,
        };
        self.venue.remember_symbol(&new_cid, &trade.symbol);
        match self.venue.place_stop(&order).await {
            Ok(()) => {
                let now = now_ms();
                ex.stop_seq = next_seq;
                ex.stop_client_id = Some(new_cid.clone());
                ex.stop_qty = Some(qty.normalize());
                let _ = self.ledger.patch(
                    &trade.id,
                    &[
                        ("stop", Some(target.normalize().to_string())),
                        ("exit_state", Some(serde_json::to_string(&ex).unwrap_or_else(|_| "{}".into()))),
                        ("reason", Some(format!("{reason} (re-placed stop)"))),
                    ],
                    now,
                )?;
                report.protected += 1;
            }
            Err(pe) if pe.is_ambiguous() => {
                // The stop may exist (duplicate lookup/network failure): retry next pass.
                report.errors.push(format!(
                    "re-place stop {} unconfirmed ({pe}); will retry",
                    trade.id
                ));
            }
            Err(pe) => {
                // No live stop and placement was definitively refused: close the position.
                let now = now_ms();
                match self.venue.close(&trade.symbol).await {
                    Ok(close_order) => {
                        let why = format!("reconcile: stop missing and re-protect failed ({pe}); position closed");
                        if self.transition_close(
                            trade,
                            remaining_qty(trade),
                            close_order.as_ref(),
                            None,
                            &why,
                            now,
                            &[trade.status],
                        )? {
                            report.closed += 1;
                        }
                    }
                    Err(ce) => {
                        report.errors.push(format!("close {} after missing stop for {}: {ce}", trade.symbol, trade.id));
                        let _ = self.ledger.patch(
                            &trade.id,
                            &[("reason", Some(format!("STOP MISSING ({pe}); CLOSE FAILED ({ce}) — reconciler retrying")))],
                            now,
                        )?;
                    }
                }
            }
        }
        Ok(())
    }

    async fn place_tiered_tp(
        &self,
        trade: &crate::ledger::Trade,
        first: bool,
        report: &mut ReconcileReport,
    ) {
        let cid = if first { trade.tp1_client_id() } else { trade.tp2_client_id() };
        let qty = if first { trade.exit.tp1_qty.unwrap_or(Decimal::ZERO) } else { trade.exit.tp2_qty.unwrap_or(Decimal::ZERO) };
        let trigger = if first { trade.exit.tp1.unwrap_or(Decimal::ZERO) } else { trade.exit.tp2.unwrap_or(Decimal::ZERO) };
        if qty <= Decimal::ZERO || trigger <= Decimal::ZERO {
            return;
        }
        self.venue.remember_symbol(&cid, &trade.symbol);
        let order = crate::venue::ProtectiveOrder {
            client_id: cid,
            symbol: trade.symbol.clone(),
            side: trade.side,
            kind: crate::venue::ProtectiveKind::TakeProfitMarket,
            qty: qty.normalize(),
            trigger,
        };
        if let Err(e) = self.venue.place_take_profit(&order).await {
            report.errors.push(format!("re-place {} for {}: {e}", if first { "TP1" } else { "TP2" }, trade.id));
        } else {
            report.protected += 1;
        }
    }

    async fn start_runner_trail(
        &self,
        trade: &crate::ledger::Trade,
        tp2_price: Decimal,
        report: &mut ReconcileReport,
    ) -> Result<(), EngineError> {
        let runner_qty = trade.exit.runner_qty.unwrap_or(Decimal::ZERO);
        if runner_qty <= Decimal::ZERO {
            return Ok(());
        }
        let mut ex = trade.exit.clone();
        match trade.side {
            crate::signal::Side::Long => {
                ex.high_watermark = Some(ex.high_watermark.map(|h| h.max(tp2_price)).unwrap_or(tp2_price));
            }
            crate::signal::Side::Short => {
                ex.low_watermark = Some(ex.low_watermark.map(|l| l.min(tp2_price)).unwrap_or(tp2_price));
            }
        }
        let watermark = match trade.side {
            crate::signal::Side::Long => ex.high_watermark,
            crate::signal::Side::Short => ex.low_watermark,
        };
        let desired = watermark
            .and_then(|w| {
                let mut probe = trade.clone();
                probe.exit = ex.clone();
                trail_stop_price(&probe, w, self.round_trip_cost_rate())
            })
            .unwrap_or(trade.stop);
        let _ = self.ledger.patch(
            &trade.id,
            &[("exit_state", Some(serde_json::to_string(&ex).unwrap_or_else(|_| "{}".into())))],
            now_ms(),
        )?;
        let latest = self.ledger.get(&trade.id)?.unwrap_or_else(|| trade.clone());
        self.ensure_tiered_stop(
            &latest,
            desired,
            runner_qty,
            "reconcile: runner trailing stop started",
            report,
        ).await
    }

    async fn finish_tiered_close(
        &self,
        trade: &crate::ledger::Trade,
        stop_fill: &crate::venue::VenueOrder,
        reason: &str,
        report: &mut ReconcileReport,
    ) -> Result<(), EngineError> {
        // Cancel any still-live sibling orders (ignore failures: close is what matters).
        let cancel_ids = match trade.status {
            TradeStatus::Protected => vec![trade.tp1_client_id(), trade.tp2_client_id(), trade.tp_client_id()],
            TradeStatus::Tp1Done => vec![trade.tp2_client_id()],
            _ => Vec::new(),
        };
        for cid in cancel_ids {
            self.venue.remember_symbol(&cid, &trade.symbol);
            if let Ok(Some(o)) = self.venue.find_order(&cid).await {
                if !o.status.is_terminal_failure() && !order_filled(&o) {
                    let _ = self.venue.cancel_order(&cid).await;
                }
            }
        }
        let total = trade.filled_qty.unwrap_or(trade.qty);
        let exit_qty = match trade.status {
            TradeStatus::Protected => total,
            TradeStatus::Tp1Done => (total - trade.exit.tp1_qty.unwrap_or(Decimal::ZERO)).normalize(),
            TradeStatus::Tp2Done => trade.exit.runner_qty.unwrap_or(Decimal::ZERO),
            _ => Decimal::ZERO,
        };
        let px = if stop_fill.avg_price > Decimal::ZERO { stop_fill.avg_price } else { trade.stop };
        let now = now_ms();
        let pnl = if exit_qty > Decimal::ZERO { pnl_add(trade, exit_qty, px) } else { trade.realized_pnl.unwrap_or(Decimal::ZERO) };
        let full_reason = format!("{reason} qty={} at {}", exit_qty.normalize(), px.normalize());
        if self.ledger.transition(
            &trade.id,
            &[trade.status],
            TradeStatus::Closed,
            Some(&full_reason),
            now,
            &[
                ("closed_at", Some(now.to_string())),
                ("exit_price", Some(px.normalize().to_string())),
                ("realized_pnl", Some(pnl.normalize().to_string())),
            ],
        )? {
            if px > Decimal::ZERO && exit_qty > Decimal::ZERO {
                let _ = self.ledger.record_fill(
                    &trade.id,
                    &exit_order_id(stop_fill),
                    "exit",
                    px,
                    exit_qty,
                    Decimal::ZERO,
                    Decimal::ZERO,
                    now,
                );
            }
            report.closed += 1;
        }
        Ok(())
    }

    pub(crate) fn transition_close(
        &self,
        trade: &crate::ledger::Trade,
        exit_qty: Decimal,
        close_order: Option<&crate::venue::VenueOrder>,
        fallback_price: Option<Decimal>,
        reason: &str,
        now: i64,
        expected: &[TradeStatus],
    ) -> Result<bool, EngineError> {
        let px = close_order
            .map(|o| o.avg_price)
            .filter(|p| *p > Decimal::ZERO)
            .or(fallback_price)
            .or(trade.exit_price)
            .unwrap_or(Decimal::ZERO);
        let pnl = close_pnl(trade, exit_qty, px);
        let mut fields: Vec<(&str, Option<String>)> = vec![("closed_at", Some(now.to_string()))];
        if px > Decimal::ZERO {
            fields.push(("exit_price", Some(px.normalize().to_string())));
        }
        if let Some(pnl) = pnl {
            fields.push(("realized_pnl", Some(pnl.normalize().to_string())));
        }
        let ok = self.ledger.transition(
            &trade.id,
            expected,
            TradeStatus::Closed,
            Some(reason),
            now,
            &fields,
        )?;
        if ok {
            if let Some(order) = close_order {
                if px > Decimal::ZERO && exit_qty > Decimal::ZERO {
                    let _ = self.ledger.record_fill(
                        &trade.id,
                        &exit_order_id(order),
                        "exit",
                        px,
                        exit_qty,
                        Decimal::ZERO,
                        Decimal::ZERO,
                        now,
                    );
                }
            }
        }
        Ok(ok)
    }

    pub(crate) async fn close_open_symbol(
        &self,
        symbol: &str,
        reason: &str,
        report: &mut ReconcileReport,
    ) -> Result<(), EngineError> {
        let open = self.ledger.by_status(&[TradeStatus::Filled, TradeStatus::Protected, TradeStatus::Tp1Done, TradeStatus::Tp2Done])?;
        let matching: Vec<crate::ledger::Trade> = open.into_iter().filter(|t| t.symbol == symbol).collect();
        if matching.is_empty() {
            return Ok(());
        }
        let fallback_price = self
            .venue
            .rules(symbol)
            .await
            .ok()
            .map(|r| r.last_price)
            .filter(|p| *p > Decimal::ZERO);
        match self.venue.close(symbol).await {
            Ok(close_order) => {
                let now = now_ms();
                for t in matching {
                    let exit_qty = remaining_qty(&t);
                    if self.transition_close(
                        &t,
                        exit_qty,
                        close_order.as_ref(),
                        fallback_price,
                        reason,
                        now,
                        &[t.status],
                    )? {
                        report.closed += 1;
                    }
                }
            }
            Err(e) => report.errors.push(format!("close {symbol}: {e}")),
        }
        Ok(())
    }

    async fn retry_close_open(&self, report: &mut ReconcileReport) -> Result<(), EngineError> {
        let open = self.ledger.by_status(&[TradeStatus::Filled, TradeStatus::Protected, TradeStatus::Tp1Done, TradeStatus::Tp2Done])?;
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

    /// Operator manual partial/full close of one open trade by id.
    /// 100% uses the existing close path; a partial close reduces the exchange
    /// position, cancels the old protection and re-protects the remaining size.
    pub async fn close_trade(&self, id: &str, percent: f64, reason: &str) -> Result<TradeActionReport, EngineError> {
        let _guard = self.trade_lock.lock().await;
        if !(percent > 0.0 && percent <= 100.0) {
            return Err(EngineError::BadRequest("percent must be > 0 and <= 100".into()));
        }
        let trade = self
            .ledger
            .get(id)?
            .ok_or_else(|| EngineError::NotFound(format!("unknown trade {id}")))?;
        if !trade.is_open() {
            return Err(EngineError::Conflict(format!("trade {id} is not open (status {})", trade.status.as_str())));
        }
        let remaining = remaining_qty(&trade);
        if remaining <= Decimal::ZERO {
            return Err(EngineError::Conflict("trade has no remaining quantity".into()));
        }
        let rules = self.venue.rules(&trade.symbol).await.ok();
        let step = rules.as_ref().map(|r| r.step_size).unwrap_or(Decimal::new(1, 3));
        let pct_dec = Decimal::from_f64_retain(percent).unwrap_or(Decimal::from(100));
        let mut qty = crate::risk::floor_to_step(remaining * pct_dec / Decimal::from(100), step);
        if percent >= 99.999 {
            qty = remaining;
        }
        if qty <= Decimal::ZERO {
            return Err(EngineError::BadRequest(format!(
                "close quantity rounds to zero (remaining {remaining}, step {step})"
            )));
        }
        if qty >= remaining {
            let mut tmp = ReconcileReport::default();
            self.close_open_symbol(&trade.symbol, &format!("manual close ({reason})"), &mut tmp)
                .await?;
            if let Some(e) = tmp.errors.first() {
                return Ok(TradeActionReport {
                    ok: false,
                    id: id.to_string(),
                    action: "close".into(),
                    closed_qty: Some(qty),
                    remaining_qty: Some(remaining),
                    trade: self.ledger.get(id)?,
                    error: Some(e.clone()),
                });
            }
            let after = self.ledger.get(id)?;
            return Ok(TradeActionReport {
                ok: true,
                id: id.to_string(),
                action: "close".into(),
                closed_qty: Some(qty),
                remaining_qty: Some(Decimal::ZERO),
                trade: after,
                error: None,
            });
        }
        let fallback_px = rules.as_ref().map(|r| r.last_price).filter(|p| *p > Decimal::ZERO);
        // Close the exchange position first; protection is only cancelled once the
        // reduction is confirmed so the remainder is never left naked.
        let close_order = self
            .venue
            .close_partial(&trade.symbol, trade.side, qty)
            .await
            .map_err(|e| EngineError::Conflict(format!("partial close rejected: {e}")))?;
        let px = close_order
            .as_ref()
            .map(|o| o.avg_price)
            .filter(|p| *p > Decimal::ZERO)
            .or(fallback_px)
            .unwrap_or(Decimal::ZERO);
        let cancel_ids = vec![
            trade.stop_client_id(),
            trade.tp1_client_id(),
            trade.tp2_client_id(),
            trade.tp_client_id(),
        ];
        for cid in cancel_ids {
            self.venue.remember_symbol(&cid, &trade.symbol);
            let _ = self.venue.cancel_order(&cid).await;
        }
        let remaining_after = (remaining - qty).normalize();
        let realized = close_pnl(&trade, qty, px).unwrap_or_else(|| trade.realized_pnl.unwrap_or(Decimal::ZERO));
        let mut exit = trade.exit.clone();
        // Keep the previous generation until protect() has persisted a fresh one.
        // This makes ambiguous retries idempotent and prevents cancelled algo ids
        // from being submitted again after a confirmed partial close.
        exit.protection_pending = false;
        exit.stop_qty = None;
        exit.orphan_stops.clear();
        exit.tp1_qty = None;
        exit.tp2_qty = None;
        exit.runner_qty = None;
        exit.tp1_filled_at = None;
        exit.tp2_filled_at = None;
        exit.tp1_exit_price = None;
        exit.tp2_exit_price = None;
        exit.high_watermark = None;
        exit.low_watermark = None;
        let now = now_ms();
        let exit_json = serde_json::to_string(&exit).unwrap_or_else(|_| "{}".into());
        let ok = self.ledger.transition(
            id,
            &[trade.status],
            TradeStatus::Filled,
            Some(&format!("manual partial close {percent}% qty={} at {}", qty.normalize(), px.normalize())),
            now,
            &[
                ("filled_qty", Some(remaining_after.to_string())),
                ("realized_pnl", Some(realized.normalize().to_string())),
                ("exit_state", Some(exit_json)),
            ],
        )?;
        if !ok {
            return Err(EngineError::Conflict("trade changed while closing".into()));
        }
        if px > Decimal::ZERO {
            let fill_id = close_order
                .as_ref()
                .map(exit_order_id)
                .unwrap_or_else(|| format!("manual-close-{now}"));
            let _ = self.ledger.record_fill(
                id,
                &fill_id,
                "partial_close",
                px,
                qty,
                Decimal::ZERO,
                Decimal::ZERO,
                now,
            );
        }
        // Re-establish stop and targets for the remaining size.
        let after = match self.protect(id).await {
            Ok(t) => t,
            Err(e) => {
                return Ok(TradeActionReport {
                    ok: false,
                    id: id.to_string(),
                    action: "close".into(),
                    closed_qty: Some(qty),
                    remaining_qty: Some(remaining_after),
                    trade: self.ledger.get(id)?,
                    error: Some(format!("closed {qty} but re-protect failed: {e}")),
                });
            }
        };
        Ok(TradeActionReport {
            ok: after.status == TradeStatus::Protected || after.is_open(),
            id: id.to_string(),
            action: "close".into(),
            closed_qty: Some(qty),
            remaining_qty: Some(remaining_after),
            trade: Some(after),
            error: None,
        })
    }

    /// Manually move the protective stop toward profit (never widen risk).
    pub async fn manual_move_stop(&self, id: &str, new_stop: Decimal, reason: &str) -> Result<TradeActionReport, EngineError> {
        let _guard = self.trade_lock.lock().await;
        if new_stop <= Decimal::ZERO {
            return Err(EngineError::BadRequest("stop price must be > 0".into()));
        }
        let trade = self
            .ledger
            .get(id)?
            .ok_or_else(|| EngineError::NotFound(format!("unknown trade {id}")))?;
        if !trade.is_open() {
            return Err(EngineError::Conflict(format!("trade {id} is not open (status {})", trade.status.as_str())));
        }
        let dir = trade.side.dir();
        if (new_stop - trade.stop) * dir <= Decimal::ZERO {
            return Err(EngineError::BadRequest(format!(
                "stop only moves toward profit (current {}, requested {})",
                trade.stop, new_stop
            )));
        }
        let qty = remaining_qty(&trade);
        self.move_stop(&trade, new_stop, qty, &format!("manual stop move ({reason})"))
            .await?;
        let after = self.ledger.get(id)?;
        Ok(TradeActionReport {
            ok: true,
            id: id.to_string(),
            action: "stop".into(),
            closed_qty: None,
            remaining_qty: Some(qty),
            trade: after,
            error: None,
        })
    }

    /// Resolve an order id for ledger rows written before order ids were captured.
    /// Positive mappings are cached in meta; a short negative cache prevents an
    /// unrelated exchange fill from causing order lookups on every reconciler pass.
    async fn resolve_execution_order(
        &self,
        symbol: &str,
        order_id: &str,
        trades: &[crate::ledger::Trade],
        owners: &mut BTreeMap<String, String>,
        ambiguous: &mut BTreeSet<String>,
    ) -> Result<Option<String>, EngineError> {
        if order_id.is_empty() || ambiguous.contains(order_id) {
            return Ok(None);
        }
        if let Some(trade_id) = owners.get(order_id) {
            return Ok(Some(trade_id.clone()));
        }
        let key = format!("fill_order:{order_id}");
        if let Some(trade_id) = self.ledger.meta_get(&key)? {
            if !trade_id.is_empty() {
                add_order_owner(owners, ambiguous, order_id, &trade_id);
                return Ok(Some(trade_id));
            }
        }
        let miss_key = format!("fill_order_miss:{order_id}");
        let recently_missed = self
            .ledger
            .meta_get(&miss_key)?
            .and_then(|v| v.parse::<i64>().ok())
            .map(|ts| now_ms().saturating_sub(ts) < 60_000)
            .unwrap_or(false);
        if recently_missed {
            return Ok(None);
        }

        let mut lookup_failed = false;
        for t in trades.iter().filter(|t| t.symbol == symbol) {
            let mut client_ids = vec![
                t.entry_client_id(),
                t.stop_client_id(),
                t.tp_client_id(),
                t.tp1_client_id(),
                t.tp2_client_id(),
            ];
            client_ids.extend(t.exit.orphan_stops.iter().cloned());
            client_ids.sort();
            client_ids.dedup();
            for cid in client_ids {
                self.venue.remember_symbol(&cid, &t.symbol);
                match self.venue.find_order(&cid).await {
                    Ok(Some(order)) => {
                        if order.filled_qty <= Decimal::ZERO
                            && !matches!(
                                order.status,
                                crate::venue::VenueOrderStatus::Filled
                                    | crate::venue::VenueOrderStatus::PartiallyFilled
                            )
                        {
                            continue;
                        }
                        let actual_id = exit_order_id(&order);
                        add_order_owner(owners, ambiguous, &actual_id, &t.id);
                        add_order_owner(owners, ambiguous, &order.client_id, &t.id);
                        self.ledger.meta_set(&format!("fill_order:{actual_id}"), &t.id)?;
                        self.ledger.meta_set(&format!("fill_order:{}", order.client_id), &t.id)?;
                        if actual_id == order_id || order.client_id == order_id {
                            self.ledger.meta_set(&key, &t.id)?;
                            return Ok(Some(t.id.clone()));
                        }
                    }
                    Ok(None) => {}
                    Err(_) => lookup_failed = true,
                }
            }
        }
        if !lookup_failed {
            self.ledger.meta_set(&miss_key, &now_ms().to_string())?;
        }
        Ok(None)
    }

    /// Record execution fees and funding from Binance `userTrades` and `income`.
    /// UserTrade rows are matched by exchange order id, never by the first trade
    /// on a symbol. Funding has no order id, so it is assigned only to a filled
    /// trade whose open interval contains the income timestamp.
    /// Idempotent: fills are unique by (trade_id, order_id, kind, ts).
    pub async fn sync_execution_accounting(&self) -> Result<usize, EngineError> {
        let now = now_ms();
        let last = self
            .ledger
            .meta_get("fills_synced_at")?
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(now - 3_600_000);
        let since = (last - 60_000).max(0);
        let mut inserted = 0usize;
        let trades = self.ledger.list()?;
        let accounting: Vec<crate::ledger::Trade> = trades
            .iter()
            .filter(|t| {
                let filled_status = t.is_open() || t.status == TradeStatus::Closed;
                let has_fill = t.filled_qty.map(|q| q > Decimal::ZERO).unwrap_or_else(|| {
                    t.avg_fill_price.is_some() && t.qty > Decimal::ZERO
                });
                filled_status && has_fill
            })
            .cloned()
            .collect();
        let relevant: Vec<crate::ledger::Trade> = accounting
            .iter()
            .filter(|t| {
                t.is_open()
                    || t.closed_at.map(|c| c >= since).unwrap_or(false)
                    || t.fill_at.map(|f| f >= since).unwrap_or(false)
                    || t.updated_at >= since
            })
            .cloned()
            .collect();
        let mut symbols: BTreeMap<String, i64> = BTreeMap::new();
        for t in &relevant {
            let start = t.fill_at.unwrap_or(t.created_at).min(t.created_at);
            let entry = symbols.entry(t.symbol.clone()).or_insert(start);
            if start < *entry {
                *entry = start;
            }
        }

        // Entry, protective, partial and full-close paths persist the venue order
        // id in fills. Build ownership from those records instead of polling every
        // order on every reconciler pass. Unknown ids are deliberately not matched
        // by symbol/time, which prevents cross-trade fee attribution.
        let mut owners: BTreeMap<String, String> = BTreeMap::new();
        let mut ambiguous: BTreeSet<String> = BTreeSet::new();
        for t in &accounting {
            for f in self.ledger.fills_for(&t.id)? {
                add_order_owner(&mut owners, &mut ambiguous, &f.order_id, &t.id);
            }
        }

        for (symbol, start) in symbols {
            let since_trade = start.max(since).saturating_sub(60_000);
            if let Ok(fills) = self.venue.user_trades(&symbol, since_trade).await {
                for f in fills {
                    let existing = owners.get(&f.order_id).cloned();
                    let trade_id = match existing {
                        Some(id) => Some(id),
                        None => self
                            .resolve_execution_order(
                                &symbol,
                                &f.order_id,
                                &accounting,
                                &mut owners,
                                &mut ambiguous,
                            )
                            .await?,
                    };
                    let Some(trade_id) = trade_id else {
                        // An unknown order id must not fall back to a time/symbol
                        // match: that is how fees land on a different trade.
                        continue;
                    };
                    let Some(t) = accounting
                        .iter()
                        .find(|t| t.id == trade_id && t.symbol == symbol)
                    else {
                        continue;
                    };
                    let is_exit = (t.side == crate::signal::Side::Long
                        && f.side.eq_ignore_ascii_case("SELL"))
                        || (t.side == crate::signal::Side::Short
                            && f.side.eq_ignore_ascii_case("BUY"));
                    let kind = if is_exit || f.realized_pnl != Decimal::ZERO {
                        "exit"
                    } else {
                        "entry"
                    };
                    let before = self.ledger.fills_for(&t.id)?.len();
                    self.ledger.record_fill(
                        &t.id,
                        &format!("bt-{}", f.id),
                        kind,
                        f.price,
                        f.qty,
                        f.fee,
                        Decimal::ZERO,
                        f.ts,
                    )?;
                    if self.ledger.fills_for(&t.id)?.len() > before {
                        inserted += 1;
                    }
                }
            }
            if let Ok(incomes) = self.venue.income(&symbol, since_trade).await {
                for inc in incomes {
                    if inc.income_type != "FUNDING" {
                        continue;
                    }
                    let candidate = accounting
                        .iter()
                        .filter(|t| {
                            if t.symbol != symbol {
                                return false;
                            }
                            let start = t.fill_at.unwrap_or(t.created_at);
                            inc.ts >= start.saturating_sub(60_000)
                                && t.closed_at
                                    .map(|c| inc.ts <= c.saturating_add(60_000))
                                    .unwrap_or(true)
                        })
                        .max_by_key(|t| t.fill_at.unwrap_or(t.created_at));
                    if let Some(t) = candidate {
                        let before = self.ledger.fills_for(&t.id)?.len();
                        self.ledger.record_fill(
                            &t.id,
                            &format!("inc-{}", inc.id),
                            "funding",
                            Decimal::ZERO,
                            Decimal::ZERO,
                            Decimal::ZERO,
                            inc.income,
                            inc.ts,
                        )?;
                        if self.ledger.fills_for(&t.id)?.len() > before {
                            inserted += 1;
                        }
                    }
                }
            }
        }
        self.ledger.meta_set("fills_synced_at", &now.to_string())?;
        Ok(inserted)
    }

    /// Operator manual close of open position(s), optionally for one symbol.
    /// Does not halt the engine. Each open trade is transitioned to CLOSED only
    /// after the venue confirms the close; failures are returned for retry.
    pub async fn close_positions(&self, symbol: Option<&str>, reason: &str) -> Result<CloseReport, EngineError> {
        let wanted = symbol.map(|s| s.trim().to_uppercase()).filter(|s| !s.is_empty());
        let open = self.ledger.by_status(&[
            TradeStatus::Filled,
            TradeStatus::Protected,
            TradeStatus::Tp1Done,
            TradeStatus::Tp2Done,
        ])?;
        let mut symbols: BTreeSet<String> = BTreeSet::new();
        for t in &open {
            if wanted.as_deref().map(|w| w == t.symbol).unwrap_or(true) {
                symbols.insert(t.symbol.clone());
            }
        }
        let mut report = CloseReport {
            ok: true,
            symbol: wanted.clone(),
            reason: reason.to_string(),
            closed: Vec::new(),
            errors: Vec::new(),
        };
        if symbols.is_empty() {
            report.ok = false;
            report.errors.push(match &wanted {
                Some(s) => format!("no open position for {s}"),
                None => "no open positions".into(),
            });
            return Ok(report);
        }
        for sym in &symbols {
            let before = report.closed.len();
            let mut tmp = ReconcileReport::default();
            self.close_open_symbol(sym, &format!("manual close ({reason})"), &mut tmp).await?;
            report.errors.extend(tmp.errors);
            if tmp.closed > 0 {
                let open_after = self.ledger.by_status(&[
                    TradeStatus::Filled,
                    TradeStatus::Protected,
                    TradeStatus::Tp1Done,
                    TradeStatus::Tp2Done,
                ])?;
                for t in open.iter().filter(|t| &t.symbol == sym) {
                    if !open_after.iter().any(|x| x.id == t.id) {
                        report.closed.push(t.id.clone());
                    }
                }
                let _ = before;
            }
        }
        report.ok = report.errors.is_empty() && !report.closed.is_empty();
        Ok(report)
    }

    /// Owner-only resume after a kill/halt. Refuses while any position is still open.
    pub async fn resume(&self, reason: &str) -> Result<ResumeReport, EngineError> {
        let open = self.ledger.by_status(&[
            TradeStatus::Filled,
            TradeStatus::Protected,
            TradeStatus::Tp1Done,
            TradeStatus::Tp2Done,
        ])?;
        if !open.is_empty() {
            let list: Vec<String> = open.iter().map(|t| format!("{}:{}", t.symbol, t.id)).collect();
            return Err(EngineError::Conflict(format!(
                "cannot resume while positions are open ({}); close them first",
                list.join(", ")
            )));
        }
        let mut removed = false;
        if std::path::Path::new(&self.config.kill_file).exists() {
            std::fs::remove_file(&self.config.kill_file)
                .map_err(|e| EngineError::Internal(format!("could not remove KILL file: {e}")))?;
            removed = true;
        }
        self.ledger.meta_set("halted", "0")?;
        self.halted.store(false, std::sync::atomic::Ordering::SeqCst);
        let _ = reason;
        Ok(ResumeReport { halted: false, reason: reason.into(), kill_file_removed: removed })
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
                        Ok(close_order) => {
                            let mut filled_trade = trade.clone();
                            filled_trade.filled_qty = Some(ord.filled_qty);
                            if ord.avg_price > Decimal::ZERO {
                                filled_trade.avg_fill_price = Some(ord.avg_price);
                            }
                            let close_reason = format!(
                                "kill switch ({reason}): in-flight entry found filled; closed"
                            );
                            if self.transition_close(
                                &filled_trade,
                                ord.filled_qty,
                                close_order.as_ref(),
                                None,
                                &close_reason,
                                now,
                                &[trade.status],
                            )? {
                                self.ledger.patch(
                                    &trade.id,
                                    &[("filled_qty", Some(ord.filled_qty.normalize().to_string()))],
                                    now,
                                )?;
                                report.closed.push(trade.id.clone());
                            }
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
        let open = self.ledger.by_status(&[TradeStatus::Filled, TradeStatus::Protected, TradeStatus::Tp1Done, TradeStatus::Tp2Done])?;
        let mut symbols: BTreeSet<String> = BTreeSet::new();
        for t in &open {
            symbols.insert(t.symbol.clone());
        }
        for symbol in &symbols {
            match self.venue.close(symbol).await {
                Ok(close_order) => {
                    for t in open.iter().filter(|t| &t.symbol == symbol) {
                        let close_reason = format!("kill switch ({reason}): position closed");
                        if self.transition_close(
                            t,
                            remaining_qty(t),
                            close_order.as_ref(),
                            None,
                            &close_reason,
                            now,
                            &[t.status],
                        )? {
                            report.closed.push(t.id.clone());
                        }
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

fn remaining_qty(trade: &crate::ledger::Trade) -> Decimal {
    let total = trade.filled_qty.unwrap_or(trade.qty);
    match trade.status {
        TradeStatus::Filled | TradeStatus::Protected => total,
        TradeStatus::Tp1Done => (total - trade.exit.tp1_qty.unwrap_or(Decimal::ZERO)).max(Decimal::ZERO),
        TradeStatus::Tp2Done => trade.exit.runner_qty.unwrap_or(Decimal::ZERO),
        _ => Decimal::ZERO,
    }
}

fn timeframe_ms(tf: &str) -> i64 {
    match tf.trim() {
        "1m" => 60_000,
        "3m" => 180_000,
        "5m" => 300_000,
        "15m" => 900_000,
        "30m" => 1_800_000,
        "1h" => 3_600_000,
        "2h" => 7_200_000,
        "4h" => 14_400_000,
        "1d" => 86_400_000,
        _ => 300_000,
    }
}

fn pnl_add(trade: &crate::ledger::Trade, qty: Decimal, exit_price: Decimal) -> Decimal {
    let entry = trade.avg_fill_price.or(trade.entry_price).unwrap_or(Decimal::ZERO);
    let dir = trade.side.dir();
    trade.realized_pnl.unwrap_or(Decimal::ZERO) + (exit_price - entry) * dir * qty
}

fn exit_order_id(order: &crate::venue::VenueOrder) -> String {
    if order.order_id.is_empty() {
        order.client_id.clone()
    } else {
        order.order_id.clone()
    }
}

fn add_order_owner(
    owners: &mut BTreeMap<String, String>,
    ambiguous: &mut BTreeSet<String>,
    order_id: &str,
    trade_id: &str,
) {
    if order_id.is_empty() || ambiguous.contains(order_id) {
        return;
    }
    if let Some(existing) = owners.get(order_id) {
        if existing != trade_id {
            owners.remove(order_id);
            ambiguous.insert(order_id.to_string());
        }
    } else {
        owners.insert(order_id.to_string(), trade_id.to_string());
    }
}

/// PnL is only calculated when both entry and exit prices are known. Existing
/// cumulative PnL is preserved when a venue cannot supply a close price.
fn close_pnl(trade: &crate::ledger::Trade, qty: Decimal, exit_price: Decimal) -> Option<Decimal> {
    let entry = trade.avg_fill_price.or(trade.entry_price)?;
    if entry <= Decimal::ZERO || qty <= Decimal::ZERO || exit_price <= Decimal::ZERO {
        return trade.realized_pnl;
    }
    Some(pnl_add(trade, qty, exit_price))
}

fn order_filled(o: &crate::venue::VenueOrder) -> bool {
    o.status == crate::venue::VenueOrderStatus::Filled
        || (o.filled_qty > Decimal::ZERO && o.status.has_fill())
}

fn position_for_trade(trade: &crate::ledger::Trade) -> crate::venue::Position {
    crate::venue::Position {
        client_id_base: trade.protection_base(),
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

    #[tokio::test]
    async fn ambiguous_reprotect_failure_retries_without_closing_position() {
        let (e, v) = engine();
        let out = e.submit_signal(sig("amb-protect")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let stop_cid = e.ledger.get("amb-protect").unwrap().unwrap().stop_client_id();
        v.set_order_status(&stop_cid, crate::venue::VenueOrderStatus::Canceled, Decimal::ZERO, Decimal::ZERO);
        v.set_protection_error(Some("algo lookup timeout".into()));
        v.set_protection_ambiguous(true);
        let rep = e.reconcile_once().await.unwrap();
        assert_eq!(v.close_calls(), 0, "ambiguous lookup error must not close the position");
        assert_eq!(v.closed(), Vec::<String>::new());
        assert!(rep.errors.iter().any(|x| x.contains("unconfirmed")), "{:?}", rep.errors);
        assert_eq!(e.ledger.get("amb-protect").unwrap().unwrap().status, TradeStatus::Protected);
    }

    #[tokio::test]
    async fn ambiguous_tiered_stop_replace_retries_without_closing_position() {
        let (e, v) = engine();
        let out = e.submit_signal(tiered_sig("amb-tier", "2", "1.5")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let stop_cid = e.ledger.get("amb-tier").unwrap().unwrap().stop_client_id();
        v.set_order_status(&stop_cid, crate::venue::VenueOrderStatus::Canceled, Decimal::ZERO, Decimal::ZERO);
        v.set_stop_error(Some("algo duplicate lookup failed".into()));
        v.set_stop_ambiguous(true);
        let rep = e.reconcile_once().await.unwrap();
        assert_eq!(v.close_calls(), 0, "ambiguous lookup error must not close the position");
        assert_eq!(v.closed(), Vec::<String>::new());
        assert!(rep.errors.iter().any(|x| x.contains("unconfirmed")), "{:?}", rep.errors);
        assert_eq!(e.ledger.get("amb-tier").unwrap().unwrap().status, TradeStatus::Protected);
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
                order_id: e.ledger.get("c1").unwrap().unwrap().entry_client_id(),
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
        assert_eq!(after.realized_pnl, Some(dec("-1")));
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
        assert_eq!(after.realized_pnl, Some(dec("3")));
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


    fn tiered_sig(id: &str, trail_atr: &str, trail_mult: &str) -> Signal {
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
            trail: true,
            tp1: Some(dec("102")),
            tp2: Some(dec("104")),
            split: vec![40, 30, 30],
            trail_mode: "atr".into(),
            trail_atr_mult: dec(trail_mult),
            trail_atr: Some(dec(trail_atr)),
            trail_pct: None,
            trail_swing_step: None,
        }
    }

    fn r_multiple(t: &crate::ledger::Trade) -> Decimal {
        let entry = t.avg_fill_price.unwrap();
        let r = (entry - t.exit.initial_stop.unwrap()).abs() * t.filled_qty.unwrap();
        t.realized_pnl.unwrap_or(Decimal::ZERO) / r
    }

    async fn fill_and_reconcile(e: &Engine, v: &FakeVenue, cid: &str, qty: Decimal, px: Decimal) -> crate::ledger::Trade {
        v.set_order_status(cid, VenueOrderStatus::Filled, qty, px);
        v.remove_positions("BTCUSDT");
        e.reconcile_once().await.unwrap();
        e.ledger.list().unwrap().last().unwrap().clone()
    }

    #[tokio::test]
    async fn tiered_split_orders_are_placed_with_reduce_only_stops_before_targets() {
        let (e, v) = engine();
        let out = e.submit_signal(tiered_sig("t-split", "2", "1.5")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let t = e.ledger.get("t-split").unwrap().unwrap();
        assert_eq!(t.exit.tp1_qty, Some(dec("0.2")));
        assert_eq!(t.exit.tp2_qty, Some(dec("0.15")));
        assert_eq!(t.exit.runner_qty, Some(dec("0.15")));
        // Stop exists before any TP order was sent.
        let ids: Vec<String> = v.protective_orders().iter().map(|o| o.client_id.clone()).collect();
        assert_eq!(ids, vec![t.stop_client_id(), t.tp1_client_id(), t.tp2_client_id()]);
        assert_eq!(v.order(&t.stop_client_id()).unwrap().status, VenueOrderStatus::New);
        assert_eq!(v.order(&t.tp1_client_id()).unwrap().status, VenueOrderStatus::New);
        assert_eq!(v.order(&t.tp2_client_id()).unwrap().status, VenueOrderStatus::New);
        assert!(!t.exit.parts_merged);
    }

    #[tokio::test]
    async fn outcome_1_stop_before_tp1_is_minus_one_r() {
        let (e, v) = engine();
        e.submit_signal(tiered_sig("o1", "2", "1.5")).await.unwrap();
        let t = e.ledger.get("o1").unwrap().unwrap();
        let after = fill_and_reconcile(&e, &v, &t.stop_client_id(), dec("1"), dec("98")).await;
        assert_eq!(after.status, TradeStatus::Closed);
        assert_eq!(r_multiple(&after), dec("-1"));
        assert!(v.cancelled().contains(&t.tp1_client_id()));
        assert!(v.cancelled().contains(&t.tp2_client_id()));
    }

    #[tokio::test]
    async fn outcome_2_tp1_then_fee_aware_breakeven_is_profitable() {
        let (e, v) = engine();
        e.submit_signal(tiered_sig("o2", "2", "1.5")).await.unwrap();
        let t = e.ledger.get("o2").unwrap().unwrap();
        let after_tp1 = fill_and_reconcile(&e, &v, &t.tp1_client_id(), dec("0.2"), dec("102")).await;
        assert_eq!(after_tp1.status, TradeStatus::Tp1Done);
        // 0.05% fee + 0.05% slippage per side => 0.2% round trip => BE = 100.2
        assert_eq!(after_tp1.stop, dec("100.2"));
        let new_stop_cid = after_tp1.stop_client_id();
        assert_eq!(new_stop_cid, format!("{}-s1", t.client_id_base));
        let new_stop = v.order(&new_stop_cid).unwrap();
        assert_eq!(new_stop.status, VenueOrderStatus::New);
        assert!(v.cancelled().contains(&t.stop_client_id()), "old stop cancelled after new stop confirmed");
        // New stop order carries the remaining quantity and fee-aware break-even trigger.
        let po = v.protective_orders().into_iter().find(|o| o.client_id == new_stop_cid).unwrap();
        assert_eq!(po.kind, crate::venue::ProtectiveKind::StopMarket);
        assert_eq!(po.qty, dec("0.3"));
        assert_eq!(po.trigger, dec("100.2"));
        let after = fill_and_reconcile(&e, &v, &new_stop_cid, dec("0.3"), dec("100.2")).await;
        assert_eq!(after.status, TradeStatus::Closed);
        assert_eq!(r_multiple(&after), dec("0.46"));
    }

    #[tokio::test]
    async fn outcome_3_tp1_tp2_runner_at_breakeven_is_plus_1r() {
        let (e, v) = engine();
        // distance = 2 * 2 = 4 => trail 104 - 4 = 100, but fee-aware break-even is 100.2
        e.submit_signal(tiered_sig("o3", "2", "2")).await.unwrap();
        let t = e.ledger.get("o3").unwrap().unwrap();
        let a1 = fill_and_reconcile(&e, &v, &t.tp1_client_id(), dec("0.2"), dec("102")).await;
        assert_eq!(a1.status, TradeStatus::Tp1Done);
        let a2 = fill_and_reconcile(&e, &v, &a1.tp2_client_id(), dec("0.15"), dec("104")).await;
        assert_eq!(a2.status, TradeStatus::Tp2Done);
        assert_eq!(a2.stop, dec("100.2"));
        let stop_cid = a2.stop_client_id();
        assert!(stop_cid.starts_with(&format!("{}-s", t.client_id_base)));
        let po = v.protective_orders().into_iter().find(|o| o.client_id == stop_cid).unwrap();
        assert_eq!(po.qty, dec("0.15"));
        let after = fill_and_reconcile(&e, &v, &stop_cid, dec("0.15"), dec("100.2")).await;
        assert_eq!(after.status, TradeStatus::Closed);
        assert_eq!(r_multiple(&after), dec("1.03"));
    }

    #[tokio::test]
    async fn outcome_4_and_5_runner_at_5r_and_10r() {
        for (id, px, expected) in [("o4", "110", "2.5"), ("o5", "120", "4.0")] {
            let (e, v) = engine();
            e.submit_signal(tiered_sig(id, "2", "2")).await.unwrap();
            let t = e.ledger.get(id).unwrap().unwrap();
            let a1 = fill_and_reconcile(&e, &v, &t.tp1_client_id(), dec("0.2"), dec("102")).await;
            let a2 = fill_and_reconcile(&e, &v, &a1.tp2_client_id(), dec("0.15"), dec("104")).await;
            let stop_cid = a2.stop_client_id();
            let after = fill_and_reconcile(&e, &v, &stop_cid, dec("0.3"), dec(px)).await;
            assert_eq!(after.status, TradeStatus::Closed, "{id}");
            assert_eq!(r_multiple(&after), dec(expected), "{id}");
        }
    }

    #[tokio::test]
    async fn tiered_restart_between_tp1_and_tp2_recovers_without_duplicates() {
        let (e, v) = engine();
        e.submit_signal(tiered_sig("t-restart", "2", "1.5")).await.unwrap();
        let t = e.ledger.get("t-restart").unwrap().unwrap();
        let a1 = fill_and_reconcile(&e, &v, &t.tp1_client_id(), dec("0.2"), dec("102")).await;
        assert_eq!(a1.status, TradeStatus::Tp1Done);
        let stop_cid = a1.stop_client_id();
        let calls_before = v.protective_orders().len();

        // New process: same ledger and venue, fresh Engine.
        let e2 = Engine::new(e.ledger.clone(), v.clone(), e.config.clone());
        let rep = e2.startup_check().await.unwrap();
        assert!(rep.errors.is_empty(), "{:?}", rep.errors);
        let after_restart = e2.ledger.get("t-restart").unwrap().unwrap();
        assert_eq!(after_restart.status, TradeStatus::Tp1Done);
        assert_eq!(after_restart.stop_client_id(), stop_cid);
        assert_eq!(after_restart.stop, dec("100.2"));
        // No new protection orders after restart: the existing BE stop is sufficient.
        assert_eq!(v.protective_orders().len(), calls_before, "no duplicate stops/TPs after restart");

        // TP2 fills after restart -> TP2Done and trail starts; then runner stop fills.
        let a2 = fill_and_reconcile(&e2, &v, &after_restart.tp2_client_id(), dec("0.3"), dec("104")).await;
        assert_eq!(a2.status, TradeStatus::Tp2Done);
        assert_eq!(a2.stop, dec("101"));
        let trail_cid = a2.stop_client_id();
        let after = fill_and_reconcile(&e2, &v, &trail_cid, dec("0.3"), dec("101")).await;
        assert_eq!(after.status, TradeStatus::Closed);
        // TP1 +0.8R, TP2 +0.6R, runner at trail 101 +0.15R => +1.55R * 2 = 3.1 / 2 = 1.15R
        assert_eq!(r_multiple(&after), dec("1.15"));
    }

    #[tokio::test]
    async fn trailing_stop_only_moves_in_profit_direction_and_persists_watermark() {
        let (e, v) = engine();
        e.submit_signal(tiered_sig("t-trail", "2", "1.5")).await.unwrap();
        let t = e.ledger.get("t-trail").unwrap().unwrap();
        let a1 = fill_and_reconcile(&e, &v, &t.tp1_client_id(), dec("0.2"), dec("102")).await;
        let a2 = fill_and_reconcile(&e, &v, &a1.tp2_client_id(), dec("0.15"), dec("104")).await;
        assert_eq!(a2.status, TradeStatus::Tp2Done);
        assert_eq!(a2.stop, dec("101")); // 104 - 3
        v.set_rules(|r| r.last_price = dec("108"));
        e.reconcile_once().await.unwrap();
        let moved = e.ledger.get("t-trail").unwrap().unwrap();
        assert_eq!(moved.stop, dec("105")); // 108 - 3
        assert_eq!(moved.exit.high_watermark, Some(dec("108")));
        let cid_105 = moved.stop_client_id();
        // Price retraces: stop must NOT move down.
        v.set_rules(|r| r.last_price = dec("106"));
        e.reconcile_once().await.unwrap();
        let held = e.ledger.get("t-trail").unwrap().unwrap();
        assert_eq!(held.stop, dec("105"));
        assert_eq!(held.stop_client_id(), cid_105);
        // Price advances again: stop follows to 107.
        v.set_rules(|r| r.last_price = dec("110"));
        e.reconcile_once().await.unwrap();
        let up = e.ledger.get("t-trail").unwrap().unwrap();
        assert_eq!(up.stop, dec("107"));
        assert_ne!(up.stop_client_id(), cid_105);
    }

    #[tokio::test]
    async fn tiered_short_trade_moves_stop_down_and_trails_down() {
        let (e, v) = engine();
        let mut s = tiered_sig("t-short", "2", "1.5");
        s.side = Side::Short;
        s.stop = dec("102");
        s.tp1 = Some(dec("98"));
        s.tp2 = Some(dec("96"));
        e.submit_signal(s).await.unwrap();
        let t = e.ledger.get("t-short").unwrap().unwrap();
        let a1 = fill_and_reconcile(&e, &v, &t.tp1_client_id(), dec("0.4"), dec("98")).await;
        assert_eq!(a1.status, TradeStatus::Tp1Done);
        assert_eq!(a1.stop, dec("99.8")); // fee-aware BE for a short at entry 100
        let a2 = fill_and_reconcile(&e, &v, &a1.tp2_client_id(), dec("0.3"), dec("96")).await;
        assert_eq!(a2.status, TradeStatus::Tp2Done);
        assert_eq!(a2.stop, dec("99")); // 96 + 3
        v.set_rules(|r| r.last_price = dec("92"));
        e.reconcile_once().await.unwrap();
        let moved = e.ledger.get("t-short").unwrap().unwrap();
        assert_eq!(moved.stop, dec("95")); // 92 + 3
        assert_eq!(moved.exit.low_watermark, Some(dec("92")));
    }

    #[tokio::test]
    async fn close_positions_closes_open_position_without_halting() {
        let (e, v) = engine();
        let out = e.submit_signal(sig("manual-close-1")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        assert_eq!(e.ledger.get("manual-close-1").unwrap().unwrap().status, TradeStatus::Protected);
        // Unknown symbol fails cleanly and does not close anything.
        let missing = e.close_positions(Some("ETHUSDT"), "owner close").await.unwrap();
        assert!(!missing.ok);
        assert!(missing.errors.iter().any(|x| x.contains("no open position")));
        assert!(v.closed().is_empty());
        // Closing the open symbol succeeds, closes the ledger trade, and does not halt.
        v.set_rules(|r| r.last_price = dec("110"));
        let rep = e.close_positions(Some("btcusdt"), "owner /close").await.unwrap();
        assert!(rep.ok, "{:?}", rep.errors);
        assert_eq!(rep.closed, vec!["manual-close-1".to_string()]);
        assert!(rep.errors.is_empty());
        let closed = e.ledger.get("manual-close-1").unwrap().unwrap();
        assert_eq!(closed.status, TradeStatus::Closed);
        assert_eq!(closed.exit_price, Some(dec("110")));
        assert_eq!(closed.realized_pnl, Some(dec("5")));
        assert_eq!(v.closed(), vec!["BTCUSDT".to_string()]);
        assert!(!e.is_halted());
        // No open positions left: a second close is a clean no-op report.
        let again = e.close_positions(None, "again").await.unwrap();
        assert!(!again.ok);
        assert!(again.errors.iter().any(|x| x.contains("no open positions")));
    }

    #[tokio::test]
    async fn resume_refuses_open_positions_then_clears_halt_and_kill_file() {
        let (e, v) = engine();
        let out = e.submit_signal(sig("manual-resume-1")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        // Simulate a persisted kill/halt while a position is still open.
        std::fs::write(&e.config.kill_file, "KILL: test\n").unwrap();
        e.ledger.meta_set("halted", "1").unwrap();
        e.halted.store(true, Ordering::SeqCst);
        let err = e.resume("owner /resume").await.unwrap_err();
        match err {
            EngineError::Conflict(msg) => assert!(msg.contains("cannot resume while positions are open"), "{msg}"),
            other => panic!("expected conflict, got {other:?}"),
        }
        assert!(e.is_halted());
        assert!(std::path::Path::new(&e.config.kill_file).exists());
        assert_eq!(e.ledger.get("manual-resume-1").unwrap().unwrap().status, TradeStatus::Protected);
        // Close the position, then resume succeeds.
        let closed = e.close_positions(None, "owner /close").await.unwrap();
        assert!(closed.ok, "{:?}", closed.errors);
        let rep = e.resume("owner /resume").await.unwrap();
        assert!(!rep.halted);
        assert!(rep.kill_file_removed);
        assert!(!e.is_halted());
        assert!(!std::path::Path::new(&e.config.kill_file).exists());
        assert_eq!(e.ledger.meta_get("halted").unwrap().as_deref(), Some("0"));
        assert_eq!(v.positions().len(), 0);
    }

    #[test]
    fn exit_parts_round_to_step_and_merge_below_minimum() {
        use crate::executor::{compute_exit_parts, trail_stop_price};
        let (a, b, c, merged) = compute_exit_parts(dec("1"), &[40, 30, 30], dec("0.001"), dec("0.001"));
        assert_eq!((a, b, c, merged), (dec("0.4"), dec("0.3"), dec("0.3"), false));
        // TP2 0.001 is below min 0.002 => merged into runner.
        let (a, b, c, merged) = compute_exit_parts(dec("0.005"), &[40, 30, 30], dec("0.001"), dec("0.002"));
        assert_eq!(a, dec("0.002"));
        assert_eq!(b, dec("0"));
        assert_eq!(c, dec("0.003"));
        assert!(merged);
        // Flooring dust goes to the runner, never over-reduces the position.
        let (a, b, c, _) = compute_exit_parts(dec("0.01"), &[33, 33, 34], dec("0.001"), dec("0.001"));
        assert_eq!(a + b + c, dec("0.01"));
        // pct trail mode computes from the watermark.
        let mut tr = crate::ledger::Trade {
            id: "x".into(), source: "manual".into(), venue: "binance-perp".into(),
            symbol: "BTCUSDT".into(), side: Side::Long, entry_type: "market".into(),
            entry_price: None, stop: dec("98"), take_profit: None, qty: dec("1"),
            status: TradeStatus::Protected, mode: Mode::Auto, reason: None,
            client_id_base: "b".into(), filled_qty: Some(dec("1")), avg_fill_price: Some(dec("100")),
            exit_price: None, realized_pnl: None, created_at: 1, updated_at: 1, candle_close_at: None,
            signal_at: 1, order_sent_at: None, fill_at: None, closed_at: None, expires_at: 2,
            exit: crate::ledger::ExitState::default(),
        };
        tr.exit.trail_mode = "pct".into();
        tr.exit.trail_pct = Some(dec("2"));
        assert_eq!(trail_stop_price(&tr, dec("110"), dec("0.002")), Some(dec("107.8")));
        tr.exit.trail_mode = "swing".into();
        tr.exit.trail_swing_step = Some(dec("1.5"));
        assert_eq!(trail_stop_price(&tr, dec("110"), dec("0.002")), Some(dec("108.5")));
    }


    #[tokio::test]
    async fn partial_close_reduces_position_and_reprotects_remainder() {
        let (e, v) = engine();
        let mut signal = sig("pc-1");
        signal.take_profit = Some(dec("106"));
        let out = e.submit_signal(signal).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let before = e.ledger.get("pc-1").unwrap().unwrap();
        let qty = before.filled_qty.unwrap();
        assert_eq!(qty, dec("0.5"));
        v.set_rules(|r| r.last_price = dec("110"));
        let rep = e.close_trade("pc-1", 50.0, "take some off").await.unwrap();
        assert!(rep.ok, "{:?}", rep.error);
        assert_eq!(rep.closed_qty, Some(dec("0.25")));
        assert_eq!(rep.remaining_qty, Some(dec("0.25")));
        let after = e.ledger.get("pc-1").unwrap().unwrap();
        assert_eq!(after.status, TradeStatus::Protected);
        assert_eq!(after.filled_qty, Some(dec("0.25")));
        assert_eq!(after.realized_pnl, Some(dec("2.5")));
        assert_ne!(after.stop_client_id(), before.stop_client_id());
        assert_ne!(after.tp_client_id(), before.tp_client_id());
        assert_eq!(v.positions().len(), 1);
        assert_eq!(v.positions()[0].qty, dec("0.25"));
        // The old protection was cancelled and a new stop for the remainder exists.
        let stop_cid = after.stop_client_id();
        assert!(v.order(&stop_cid).is_some());
        assert_eq!(v.protections().last().unwrap().qty, dec("0.25"));
        // The partial close is recorded as a fill.
        let fills = e.ledger.fills_for("pc-1").unwrap();
        assert!(fills.iter().any(|f| f.kind == "partial_close" && f.qty == dec("0.25")));
        // Closing the rest uses the full-close path and preserves cumulative PnL.
        v.set_rules(|r| r.last_price = dec("120"));
        let rep2 = e.close_trade("pc-1", 100.0, "done").await.unwrap();
        assert!(rep2.ok, "{:?}", rep2.error);
        assert_eq!(rep2.remaining_qty, Some(Decimal::ZERO));
        let final_trade = e.ledger.get("pc-1").unwrap().unwrap();
        assert_eq!(final_trade.status, TradeStatus::Closed);
        assert_eq!(final_trade.exit_price, Some(dec("120")));
        assert_eq!(final_trade.realized_pnl, Some(dec("7.5")));
        assert!(v.positions().is_empty());
        // Invalid percentages and unknown ids are rejected.
        assert!(e.close_trade("pc-1", 50.0, "x").await.is_err());
        assert!(e.close_trade("nope", 50.0, "x").await.is_err());
    }

    #[tokio::test]
    async fn partial_close_after_tp1_uses_fresh_ids_and_preserves_cumulative_pnl() {
        let (e, v) = engine();
        e.submit_signal(tiered_sig("pc-tier", "2", "1.5")).await.unwrap();
        let original = e.ledger.get("pc-tier").unwrap().unwrap();
        let after_tp1 = fill_and_reconcile(
            &e,
            &v,
            &original.tp1_client_id(),
            dec("0.2"),
            dec("102"),
        )
        .await;
        assert_eq!(after_tp1.status, TradeStatus::Tp1Done);
        assert_eq!(after_tp1.realized_pnl, Some(dec("0.4")));
        v.add_position(crate::venue::VenuePosition {
            symbol: "BTCUSDT".into(),
            side: Side::Long,
            qty: dec("0.3"),
            entry_price: dec("100"),
        });
        v.set_rules(|r| r.last_price = dec("110"));
        let partial = e.close_trade("pc-tier", 50.0, "reduce after TP1").await.unwrap();
        assert!(partial.ok, "{:?}", partial.error);
        assert_eq!(partial.closed_qty, Some(dec("0.15")));
        assert_eq!(partial.remaining_qty, Some(dec("0.15")));
        let after_partial = e.ledger.get("pc-tier").unwrap().unwrap();
        assert_eq!(after_partial.realized_pnl, Some(dec("1.9")));
        assert_ne!(after_partial.stop_client_id(), after_tp1.stop_client_id());
        assert_ne!(after_partial.tp1_client_id(), after_tp1.tp1_client_id());
        assert_ne!(after_partial.tp2_client_id(), after_tp1.tp2_client_id());

        v.set_rules(|r| r.last_price = dec("120"));
        let final_close = e.close_trade("pc-tier", 100.0, "finish").await.unwrap();
        assert!(final_close.ok, "{:?}", final_close.error);
        let closed = e.ledger.get("pc-tier").unwrap().unwrap();
        assert_eq!(closed.status, TradeStatus::Closed);
        assert_eq!(closed.exit_price, Some(dec("120")));
        assert_eq!(closed.realized_pnl, Some(dec("4.9")));
    }

    #[tokio::test]
    async fn manual_stop_only_moves_toward_profit_and_replaces_live_stop() {
        let (e, v) = engine();
        let out = e.submit_signal(sig("ms-1")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        // Widening the stop (98 -> 97 for a long) is refused.
        let widened = e.manual_move_stop("ms-1", dec("97"), "widen").await.unwrap_err();
        assert!(matches!(widened, EngineError::BadRequest(_)));
        assert_eq!(e.ledger.get("ms-1").unwrap().unwrap().stop, dec("98"));
        // Moving it up (toward profit) places the new stop and cancels the old one.
        let t0 = e.ledger.get("ms-1").unwrap().unwrap();
        let old_cid = t0.stop_client_id();
        let rep = e.manual_move_stop("ms-1", dec("99"), "lock in").await.unwrap();
        assert!(rep.ok);
        let t1 = e.ledger.get("ms-1").unwrap().unwrap();
        assert_eq!(t1.stop, dec("99"));
        let new_cid = t1.stop_client_id();
        assert_ne!(new_cid, old_cid);
        assert!(v.cancelled().contains(&old_cid));
        assert!(v.order(&new_cid).is_some());
        // Moving to a lower price after a move is also refused.
        assert!(e.manual_move_stop("ms-1", dec("98.5"), "lower").await.is_err());
    }

    #[tokio::test]
    async fn time_stop_closes_trade_that_has_not_reached_target_r() {
        let v = Arc::new(FakeVenue::new());
        let mut cfg = EngineConfig::default();
        cfg.venue = "binance-perp".into();
        cfg.kill_file = unique_kill("timestop");
        cfg.timeframe = "5m".into();
        cfg.time_stop_candles = 1;
        cfg.time_stop_r = dec("0.5");
        let _ = std::fs::remove_file(&cfg.kill_file);
        let e = Engine::new(Arc::new(Ledger::open_in_memory().unwrap()), v.clone(), cfg);
        let out = e.submit_signal(sig("ts-1")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let old = now_ms() - 10 * 60_000;
        e.ledger.patch("ts-1", &[("fill_at", Some(old.to_string()))], now_ms()).unwrap();
        // At +0.5R the trade is allowed to keep running.
        v.set_rules(|r| r.last_price = dec("101"));
        e.reconcile_once().await.unwrap();
        assert_eq!(e.ledger.get("ts-1").unwrap().unwrap().status, TradeStatus::Protected);
        // Below +0.5R it is closed at market with a time-stop reason.
        v.set_rules(|r| r.last_price = dec("100.25"));
        let rep = e.reconcile_once().await.unwrap();
        assert!(rep.closed >= 1, "{:?}", rep);
        let after = e.ledger.get("ts-1").unwrap().unwrap();
        assert_eq!(after.status, TradeStatus::Closed);
        assert!(after.reason.unwrap_or_default().contains("time stop"));
        assert_eq!(after.exit_price, Some(dec("100.25")));
        assert_eq!(after.realized_pnl, Some(dec("0.125")));
        assert!(v.positions().is_empty());
    }

    #[tokio::test]
    async fn opposite_signal_closes_existing_trade_before_new_entry() {
        let v2 = Arc::new(FakeVenue::new());
        let mut cfg = EngineConfig::default();
        cfg.venue = "binance-perp".into();
        cfg.kill_file = unique_kill("opp");
        cfg.opposite_signal_exit = true;
        cfg.risk.cooldown_minutes = 0;
        let _ = std::fs::remove_file(&cfg.kill_file);
        let e = Engine::new(Arc::new(Ledger::open_in_memory().unwrap()), v2.clone(), cfg);
        let out = e.submit_signal(sig("opp-long")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        v2.set_rules(|r| r.last_price = dec("101"));
        let mut short = sig("opp-short");
        short.side = Side::Short;
        short.stop = dec("102");
        let out2 = e.submit_signal(short).await.unwrap();
        assert_eq!(out2.status, TradeStatus::Protected, "reason: {:?}", out2.reason);
        let long = e.ledger.get("opp-long").unwrap().unwrap();
        assert_eq!(long.status, TradeStatus::Closed);
        assert!(long.reason.unwrap_or_default().contains("opposite signal exit"));
        assert_eq!(long.exit_price, Some(dec("101")));
        assert_eq!(long.realized_pnl, Some(dec("0.5")));
        assert_eq!(e.ledger.get("opp-short").unwrap().unwrap().status, TradeStatus::Protected);
        // Only the new short position remains open at the venue.
        assert_eq!(v2.positions().len(), 1);
        assert_eq!(v2.positions()[0].side, Side::Short);
    }

    #[tokio::test]
    async fn execution_accounting_sync_is_idempotent_and_records_fees_and_funding() {
        let (e, v) = engine();
        let out = e.submit_signal(sig("acct-1")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let t = now_ms();
        let entry_order_id = e.ledger.get("acct-1").unwrap().unwrap().entry_client_id();
        v.set_user_trades(vec![crate::venue::VenueUserTrade {
            id: "ut-1".into(), order_id: entry_order_id, price: dec("100"),
            qty: dec("0.5"), fee: dec("0.025"), fee_asset: "USDT".into(),
            realized_pnl: dec("5"), side: "SELL".into(), ts: t,
        }]);
        v.set_incomes(vec![crate::venue::VenueIncome {
            id: "in-1".into(), symbol: "BTCUSDT".into(), income_type: "FUNDING".into(),
            income: dec("-0.01"), asset: "USDT".into(), ts: t,
        }]);
        assert_eq!(e.sync_execution_accounting().await.unwrap(), 2);
        assert_eq!(e.sync_execution_accounting().await.unwrap(), 0, "second sync must not duplicate");
        let fills = e.ledger.fills_for("acct-1").unwrap();
        assert_eq!(fills.iter().filter(|f| f.kind == "entry").count(), 1);
        assert_eq!(fills.iter().filter(|f| f.kind == "exit").count(), 1);
        assert_eq!(fills.iter().filter(|f| f.kind == "funding").count(), 1);
        assert_eq!(fills.iter().find(|f| f.kind == "exit").unwrap().fee, dec("0.025"));
        assert_eq!(fills.iter().find(|f| f.kind == "funding").unwrap().funding, dec("-0.01"));
    }

    #[tokio::test]
    async fn execution_accounting_requires_filled_trade_and_matching_order_id() {
        let (e, v) = engine();
        for (id, status) in [
            ("acct-rejected", TradeStatus::Rejected),
            ("acct-shadow", TradeStatus::Shadow),
        ] {
            let mut signal = sig(id);
            signal.created_at = now_ms() - 20_000;
            let base = crate::executor::client_id_base(id);
            e.ledger
                .insert_received(&signal, Mode::Auto, &base, signal.created_at)
                .unwrap();
            e.ledger
                .transition(id, &[TradeStatus::Received], status, Some("test non-filled"), now_ms(), &[])
                .unwrap();
        }
        e.submit_signal(sig("acct-good")).await.unwrap();
        let good_entry = e.ledger.get("acct-good").unwrap().unwrap().entry_client_id();
        let ts = now_ms();
        v.set_user_trades(vec![crate::venue::VenueUserTrade {
            id: "ut-unknown".into(),
            order_id: "unknown-order".into(),
            price: dec("100"),
            qty: dec("0.5"),
            fee: dec("0.025"),
            fee_asset: "USDT".into(),
            realized_pnl: dec("5"),
            side: "SELL".into(),
            ts,
        }]);
        assert_eq!(e.sync_execution_accounting().await.unwrap(), 0);
        assert!(e.ledger.fills_for("acct-rejected").unwrap().is_empty());
        assert!(e.ledger.fills_for("acct-shadow").unwrap().is_empty());

        v.set_user_trades(vec![crate::venue::VenueUserTrade {
            id: "ut-good".into(),
            order_id: good_entry,
            price: dec("100"),
            qty: dec("0.5"),
            fee: dec("0.025"),
            fee_asset: "USDT".into(),
            realized_pnl: dec("5"),
            side: "SELL".into(),
            ts,
        }]);
        assert_eq!(e.sync_execution_accounting().await.unwrap(), 1);
        assert!(e
            .ledger
            .fills_for("acct-good")
            .unwrap()
            .iter()
            .any(|f| f.order_id == "bt-ut-good"));
        assert!(e.ledger.fills_for("acct-rejected").unwrap().is_empty());
        assert!(e.ledger.fills_for("acct-shadow").unwrap().is_empty());
    }

    #[tokio::test]
    async fn execution_accounting_resolves_legacy_numeric_order_once() {
        let (e, v) = engine();
        e.submit_signal(sig("acct-legacy")).await.unwrap();
        let client_id = e.ledger.get("acct-legacy").unwrap().unwrap().entry_client_id();
        v.seed_order(
            crate::venue::VenueOrder {
                client_id,
                order_id: "exchange-123".into(),
                status: VenueOrderStatus::Filled,
                filled_qty: dec("0.5"),
                avg_price: dec("100"),
            },
            None,
        );
        v.set_user_trades(vec![crate::venue::VenueUserTrade {
            id: "ut-legacy".into(),
            order_id: "exchange-123".into(),
            price: dec("100"),
            qty: dec("0.5"),
            fee: dec("0.025"),
            fee_asset: "USDT".into(),
            realized_pnl: dec("5"),
            side: "SELL".into(),
            ts: now_ms(),
        }]);
        assert_eq!(e.sync_execution_accounting().await.unwrap(), 1);
        assert_eq!(e.sync_execution_accounting().await.unwrap(), 0);
        assert!(e
            .ledger
            .fills_for("acct-legacy")
            .unwrap()
            .iter()
            .any(|f| f.order_id == "bt-ut-legacy"));
    }
}
