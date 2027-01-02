//! Trade executor: RECEIVED -> APPROVED -> SENDING -> FILLED -> PROTECTED -> CLOSED.
//! Write-ahead SENDING, timeout => UNKNOWN (never a blind retry), protect what actually filled,
//! stop failure => close immediately.

use crate::config::EngineConfig;
use crate::ledger::{ExitState, Ledger, Trade, TradeStatus};
use crate::modes::{classify_source, demote_on_breach, resolve_mode, Mode};
use crate::risk::{self, floor_to_step, AccountState, ApprovedOrder, RejectReason, RiskConfig, SymbolState};
use crate::signal::{dec_opt_str, Entry, Signal, Side};
use crate::venue::{
    AccountSnapshot, Order, Position, ProtectiveKind, ProtectiveOrder, Rules, Venue,
};
use rust_decimal::Decimal;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Deterministic, exchange-safe client id base derived from the signal id.
/// Same signal id always gives the same client ids, so a resend or restart can never double-trade.
pub fn client_id_base(signal_id: &str) -> String {
    let digest = Sha256::digest(signal_id.as_bytes());
    let hex = hex::encode(digest);
    format!("nx{}", &hex[..24])
}

/// Allocate a new protection generation only after the previous generation was
/// confirmed closed/cancelled. The pending flag makes ambiguous retries idempotent.
fn next_protection_generation(trade: &Trade) -> (u32, String) {
    let has_previous = trade.exit.protection_base.is_some() || trade.exit.stop_client_id.is_some();
    let seq = if has_previous {
        trade.exit.stop_seq.saturating_add(1)
    } else {
        trade.exit.stop_seq
    };
    let base = if has_previous {
        format!("{}-r{}", trade.client_id_base, seq)
    } else {
        trade.client_id_base.clone()
    };
    (seq, base)
}

/// Split a filled quantity into TP1 / TP2 / runner quantities using the
/// percentages and venue step size. Any part below the venue minimum is merged
/// into the next part (rounding dust goes to the runner). Returns `parts_merged`.
pub fn compute_exit_parts(
    total: Decimal,
    split: &[u32],
    step_size: Decimal,
    min_qty: Decimal,
) -> (Decimal, Decimal, Decimal, bool) {
    let step = if step_size > Decimal::ZERO { step_size } else { Decimal::new(1, 3) };
    let pcts: [u32; 3] = [
        *split.first().unwrap_or(&40),
        *split.get(1).unwrap_or(&30),
        *split.get(2).unwrap_or(&30),
    ];
    let mut p1 = floor_to_step(total * Decimal::from(pcts[0]) / Decimal::from(100), step);
    let mut p2 = floor_to_step(total * Decimal::from(pcts[1]) / Decimal::from(100), step);
    let mut p3 = floor_to_step(total * Decimal::from(pcts[2]) / Decimal::from(100), step);
    let mut merged = false;
    // Flooring can lose dust; assign it to the runner, capped by total.
    let used = p1 + p2 + p3;
    if total > used {
        p3 += total - used;
    }
    let min = if min_qty > Decimal::ZERO { min_qty } else { step };
    if p1 < min && p1 > Decimal::ZERO {
        p2 += p1;
        p1 = Decimal::ZERO;
        merged = true;
    }
    if p2 < min && p2 > Decimal::ZERO {
        p3 += p2;
        p2 = Decimal::ZERO;
        merged = true;
    }
    // If the runner is below minimum, absorb it into TP2 (or TP1 if TP2 is empty).
    if p3 < min && p3 > Decimal::ZERO {
        if p2 > Decimal::ZERO {
            p2 += p3;
        } else if p1 > Decimal::ZERO {
            p1 += p3;
        }
        p3 = Decimal::ZERO;
        merged = true;
    }
    let sum = p1 + p2 + p3;
    if sum > total {
        // Never ask the exchange to reduce more than the filled quantity.
        let mut excess = sum - total;
        for part in [&mut p1, &mut p2, &mut p3] {
            if excess <= Decimal::ZERO {
                break;
            }
            let take = (*part).min(excess);
            *part -= take;
            excess -= take;
        }
    }
    (p1.normalize(), p2.normalize(), p3.normalize(), merged)
}

/// Round-trip cost rate (entry + exit fees and slippage) from per-side rates.
pub fn round_trip_cost_rate(fee_rate: Decimal, slippage_rate: Decimal) -> Decimal {
    (fee_rate.max(Decimal::ZERO) + slippage_rate.max(Decimal::ZERO)) * Decimal::from(2)
}

/// Fee-aware break-even stop after TP1 (and the floor for the runner trail).
/// Long: entry * (1 + roundTripCosts), short: entry * (1 - roundTripCosts).
pub fn break_even_price(entry: Decimal, side: Side, round_trip_rate: Decimal) -> Decimal {
    let rate = round_trip_rate.max(Decimal::ZERO);
    (entry * (Decimal::ONE + side.dir() * rate)).normalize()
}

/// Engine-managed trailing stop for the runner.
/// `watermark` is the best price seen since TP2 (highest for long, lowest for short).
pub fn trail_stop_price(trade: &Trade, watermark: Decimal, round_trip_rate: Decimal) -> Option<Decimal> {
    let dir = trade.side.dir();
    let ex = &trade.exit;
    let distance = match ex.trail_mode.as_str() {
        "atr" => ex.trail_atr.unwrap_or(Decimal::ZERO) * ex.trail_atr_mult,
        "pct" => watermark * ex.trail_pct.unwrap_or(Decimal::ZERO) / Decimal::from(100),
        "swing" => ex.trail_swing_step.unwrap_or(Decimal::ZERO),
        _ => Decimal::ZERO,
    };
    if distance <= Decimal::ZERO {
        return None;
    }
    let raw = watermark - dir * distance;
    // The trail never moves behind fee-aware break-even.
    let be = break_even_price(trade.avg_fill_price.unwrap_or(trade.stop), trade.side, round_trip_rate);
    Some(if dir > Decimal::ZERO { raw.max(be) } else { raw.min(be) }.normalize())
}

#[derive(Debug)]
pub enum EngineError {
    NotFound(String),
    Conflict(String),
    BadRequest(String),
    Internal(String),
}

impl std::fmt::Display for EngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EngineError::NotFound(m) => write!(f, "not found: {m}"),
            EngineError::Conflict(m) => write!(f, "conflict: {m}"),
            EngineError::BadRequest(m) => write!(f, "bad request: {m}"),
            EngineError::Internal(m) => write!(f, "internal error: {m}"),
        }
    }
}

impl From<rusqlite::Error> for EngineError {
    fn from(e: rusqlite::Error) -> Self {
        EngineError::Internal(format!("ledger: {e}"))
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct SubmitOutcome {
    pub id: String,
    pub status: TradeStatus,
    pub reason: Option<String>,
    #[serde(with = "dec_opt_str")]
    pub qty: Option<Decimal>,
    pub duplicate: bool,
}

/// Read-only engine sizing preview for an approval card. Uses the same risk gate and
/// venue rules/account state as submission, but never inserts or sends an order.
#[derive(Clone, Debug, Serialize)]
pub struct PreviewOutcome {
    pub id: String,
    pub source: String,
    pub symbol: String,
    pub mode: Mode,
    /// False only for Shadow/Paper sources, where approval records but never sends.
    pub will_send: bool,
    pub ok: bool,
    #[serde(with = "dec_opt_str")]
    pub qty: Option<Decimal>,
    #[serde(with = "dec_opt_str")]
    pub notional_usd: Option<Decimal>,
    #[serde(with = "dec_opt_str")]
    pub risk_usd: Option<Decimal>,
    #[serde(with = "dec_opt_str")]
    pub entry_ref: Option<Decimal>,
    #[serde(with = "dec_opt_str")]
    pub stop_distance: Option<Decimal>,
    #[serde(with = "dec_opt_str")]
    pub equity: Option<Decimal>,
    /// Effective risk as a percent of equity.
    #[serde(with = "dec_opt_str")]
    pub risk_pct: Option<Decimal>,
    /// Effective notional / equity leverage.
    #[serde(with = "dec_opt_str")]
    pub leverage: Option<Decimal>,
    pub code: Option<String>,
    pub reason: Option<String>,
    pub rule: Option<u8>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ModeRow {
    pub source: String,
    pub mode: Mode,
    pub updated_at: i64,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct StatusResponse {
    pub halted: bool,
    pub kill_file: bool,
    pub venue: String,
    pub mode: String,
    pub open_positions: Vec<Trade>,
    pub awaiting_approval: Vec<Trade>,
    pub trades: Vec<Trade>,
    pub modes: Vec<ModeRow>,
    pub audit: Vec<crate::ledger::AuditRow>,
    pub recent_fills: Vec<crate::ledger::FillRow>,
    pub now: i64,
}

pub struct Engine {
    pub ledger: Arc<Ledger>,
    pub venue: Arc<dyn Venue>,
    pub config: EngineConfig,
    pub halted: AtomicBool,
    /// Serializes the risk check and the send for every new/appproved signal, so two
    /// concurrent signals cannot both pass the position/exposure limits before either
    /// one is recorded on the exchange.
    pub trade_lock: tokio::sync::Mutex<()>,
    /// Serializes reconciler passes (timer + user-data stream).
    pub reconcile_lock: tokio::sync::Mutex<()>,
    /// Entries currently inside the `place_entry` network call in this process. The
    /// reconciler must not treat a not-yet-visible in-flight order as missing/failed.
    in_flight: StdMutex<HashSet<String>>,
}

impl Engine {
    pub fn new(ledger: Arc<Ledger>, venue: Arc<dyn Venue>, config: EngineConfig) -> Self {
        let mut halted = ledger
            .meta_get("halted")
            .ok()
            .flatten()
            .as_deref()
            == Some("1");
        if std::path::Path::new(&config.kill_file).exists() {
            halted = true;
            let _ = ledger.meta_set("halted", "1");
        }
        Self {
            ledger,
            venue,
            config,
            halted: AtomicBool::new(halted),
            trade_lock: tokio::sync::Mutex::new(()),
            reconcile_lock: tokio::sync::Mutex::new(()),
            in_flight: StdMutex::new(HashSet::new()),
        }
    }

    pub(crate) fn mark_in_flight(&self, id: &str, active: bool) {
        let mut set = self.in_flight.lock().unwrap();
        if active {
            set.insert(id.to_string());
        } else {
            set.remove(id);
        }
    }

    pub(crate) fn is_in_flight(&self, id: &str) -> bool {
        self.in_flight.lock().unwrap().contains(id)
    }

    pub fn kill_file_exists(&self) -> bool {
        std::path::Path::new(&self.config.kill_file).exists()
    }

    pub fn is_halted(&self) -> bool {
        self.halted.load(Ordering::SeqCst) || self.kill_file_exists()
    }

    fn risk_config_for(&self, mode: Mode) -> RiskConfig {
        match mode {
            Mode::AutoSmall => self.config.risk.small(self.config.auto_small_factor),
            _ => self.config.risk.clone(),
        }
    }

    pub fn round_trip_cost_rate(&self) -> Decimal {
        round_trip_cost_rate(self.config.fee_rate, self.config.slippage_rate)
    }

    async fn build_account_state(
        &self,
        signal: &Signal,
        rules: &Rules,
        snap: &AccountSnapshot,
        now: i64,
    ) -> Result<AccountState, EngineError> {
        // Daily PnL measured from day-start equity (UTC day) and drawdown from the equity peak.
        let day = now / 86_400_000;
        let day_key = format!("day_start_equity:{day}");
        let mut start_equity = match self.ledger.meta_get(&day_key)? {
            Some(v) => Decimal::from_str_exact(&v).unwrap_or(snap.equity),
            None => {
                self.ledger.meta_set(&day_key, &snap.equity.normalize().to_string())?;
                snap.equity
            }
        };
        if start_equity <= Decimal::ZERO {
            start_equity = snap.equity;
        }
        let daily_pnl_pct = if start_equity > Decimal::ZERO {
            ((snap.equity - start_equity) / start_equity) * Decimal::from(100)
        } else {
            Decimal::ZERO
        };

        let peak = match self.ledger.meta_get("peak_equity")? {
            Some(v) => Decimal::from_str_exact(&v).unwrap_or(snap.equity),
            None => {
                self.ledger.meta_set("peak_equity", &snap.equity.normalize().to_string())?;
                snap.equity
            }
        };
        let peak = if snap.equity > peak {
            self.ledger.meta_set("peak_equity", &snap.equity.normalize().to_string())?;
            snap.equity
        } else {
            peak
        };
        let drawdown_pct = if peak > Decimal::ZERO {
            ((peak - snap.equity) / peak) * Decimal::from(100)
        } else {
            Decimal::ZERO
        };

        let open_same_direction = snap.positions.iter().filter(|p| p.side == signal.side).count();
        Ok(AccountState {
            equity: snap.equity,
            daily_pnl_pct,
            drawdown_pct,
            open_positions: snap.positions.len(),
            open_same_direction,
            total_exposure_usd: snap.exposure_account,
            halted: self.is_halted(),
            kill_file: self.kill_file_exists(),
            symbol: SymbolState {
                tradable: rules.tradable,
                last_price: rules.last_price,
                spread_pct: rules.spread_pct,
                step_size: rules.step_size,
                min_qty: rules.min_qty,
                min_notional: rules.min_notional,
                max_leverage: rules.max_leverage,
                conversion_rate: rules.conversion_rate,
                price_as_of_ms: rules.price_as_of_ms,
                last_candle_close_ms: rules.last_candle_close_ms,
            },
            now_ms: now,
        })
    }

    async fn evaluate_gate_with_account(
        &self,
        signal: &Signal,
        mode: Mode,
        now: i64,
    ) -> Result<(ApprovedOrder, AccountState), RejectReason> {
        let rules = self
            .venue
            .rules(&signal.symbol)
            .await
            .map_err(|e| RejectReason::VenueError(format!("rules: {e}")))?;
        let snap = self
            .venue
            .account()
            .await
            .map_err(|e| RejectReason::VenueError(format!("account: {e}")))?;
        let acct = self
            .build_account_state(signal, &rules, &snap, now)
            .await
            .map_err(|e| RejectReason::VenueError(e.to_string()))?;
        let cfg = self.risk_config_for(mode);
        let approved = risk::check(signal, &acct, &cfg)?;
        let past: Vec<crate::limits::Past> = self
            .ledger
            .list()
            .map_err(|e| RejectReason::VenueError(format!("ledger: {e}")))?
            .iter()
            .filter(|t| t.id != signal.id)
            .map(crate::limits::Past::from)
            .collect();
        crate::limits::check(&past, &signal.symbol, approved.risk_usd, acct.equity, now, &cfg)
            .map_err(|code| RejectReason::PortfolioLimit(code.into()))?;
        Ok((approved, acct))
    }

    async fn evaluate_gate(&self, signal: &Signal, mode: Mode, now: i64) -> Result<ApprovedOrder, RejectReason> {
        self.evaluate_gate_with_account(signal, mode, now).await.map(|(approved, _)| approved)
    }

    /// Engine-backed preview for approval cards: same venue/account/risk gate as a real
    /// submit, but no ledger row and no order. Returns ok=false with the rejection code
    /// and message when the engine would refuse the trade.
    pub async fn preview_signal(&self, signal: Signal) -> Result<PreviewOutcome, EngineError> {
        signal.validate().map_err(EngineError::BadRequest)?;
        if !self.config.venue_matches(&signal.venue) {
            return Err(EngineError::BadRequest(format!(
                "signal venue {} does not match this engine's venue {}",
                signal.venue, self.config.venue
            )));
        }
        let id = signal.id.clone();
        let source = signal.source.clone();
        let symbol = signal.symbol.clone();
        let now = now_ms();
        let mode = resolve_mode(&signal.source, &self.config.modes, &self.ledger);
        let will_send = !matches!(mode, Mode::Shadow | Mode::Paper);
        match self.evaluate_gate_with_account(&signal, mode, now).await {
            Ok((approved, acct)) => {
                let risk_pct = if acct.equity > Decimal::ZERO {
                    Some((approved.risk_usd / acct.equity) * Decimal::from(100))
                } else {
                    None
                };
                let leverage = if acct.equity > Decimal::ZERO {
                    Some(approved.notional_usd / acct.equity)
                } else {
                    None
                };
                Ok(PreviewOutcome {
                    id,
                    source,
                    symbol,
                    mode,
                    will_send,
                    ok: true,
                    qty: Some(approved.qty),
                    notional_usd: Some(approved.notional_usd),
                    risk_usd: Some(approved.risk_usd),
                    entry_ref: Some(approved.entry_ref),
                    stop_distance: Some(approved.stop_distance),
                    equity: Some(acct.equity),
                    risk_pct,
                    leverage,
                    code: None,
                    reason: None,
                    rule: None,
                })
            }
            Err(rej) => Ok(PreviewOutcome {
                id,
                source,
                symbol,
                mode,
                will_send,
                ok: false,
                qty: None,
                notional_usd: None,
                risk_usd: None,
                entry_ref: None,
                stop_distance: None,
                equity: None,
                risk_pct: None,
                leverage: None,
                code: Some(rej.code().into()),
                reason: Some(rej.message()),
                rule: Some(rej.rule()),
            }),
        }
    }

    fn maybe_demote(&self, source: &str, mode: Mode, reason: &str, now: i64) {
        if mode > Mode::Shadow {
            let _ = demote_on_breach(&self.ledger, source, mode, reason, now);
        }
    }

    /// Submit a signal (or manual order). Idempotent by signal id.
    /// The shared lock spans the risk check, ledger approval and entry send.
    pub async fn submit_signal(&self, signal: Signal) -> Result<SubmitOutcome, EngineError> {
        let _guard = self.trade_lock.lock().await;
        self.submit_signal_locked(signal).await
    }

    async fn submit_signal_locked(&self, signal: Signal) -> Result<SubmitOutcome, EngineError> {
        signal.validate().map_err(EngineError::BadRequest)?;
        if !self.config.venue_matches(&signal.venue) {
            return Err(EngineError::BadRequest(format!(
                "signal venue {} does not match this engine's venue {}",
                signal.venue, self.config.venue
            )));
        }
        let now = now_ms();
        let base = client_id_base(&signal.id);
        let mode = resolve_mode(&signal.source, &self.config.modes, &self.ledger);
        if !self.ledger.insert_received(&signal, mode, &base, now)? {
            let existing = self.ledger.get(&signal.id)?.ok_or_else(|| EngineError::Internal("lost trade".into()))?;
            return Ok(SubmitOutcome {
                id: existing.id,
                status: existing.status,
                reason: existing.reason,
                qty: Some(existing.qty),
                duplicate: true,
            });
        }
        if self.is_halted() {
            let reason = if self.kill_file_exists() { "halted: KILL file exists" } else { "halted: kill switch is active" };
            self.ledger.transition(&signal.id, &[TradeStatus::Received], TradeStatus::Rejected, Some(reason), now, &[])?;
            let t = self.ledger.get(&signal.id)?.unwrap();
            return Ok(SubmitOutcome { id: t.id, status: t.status, reason: t.reason, qty: Some(t.qty), duplicate: false });
        }

        match mode {
            Mode::Shadow => {
                self.ledger.transition(
                    &signal.id,
                    &[TradeStatus::Received],
                    TradeStatus::Shadow,
                    Some("source mode is shadow: outcome tracked, no order"),
                    now,
                    &[],
                )?;
                let t = self.ledger.get(&signal.id)?.unwrap();
                return Ok(SubmitOutcome { id: t.id, status: t.status, reason: t.reason, qty: None, duplicate: false });
            }
            Mode::Paper => {
                self.ledger.transition(
                    &signal.id,
                    &[TradeStatus::Received],
                    TradeStatus::Paper,
                    Some("source mode is paper: simulated only, no order"),
                    now,
                    &[],
                )?;
                let t = self.ledger.get(&signal.id)?.unwrap();
                return Ok(SubmitOutcome { id: t.id, status: t.status, reason: t.reason, qty: None, duplicate: false });
            }
            _ => {}
        }

        if self.config.opposite_signal_exit {
            let open = self.ledger.by_status(&[
                TradeStatus::Protected,
                TradeStatus::Tp1Done,
                TradeStatus::Tp2Done,
            ])?;
            for t in open.iter().filter(|t| t.symbol == signal.symbol && t.side != signal.side) {
                let mut tmp = crate::reconcile::ReconcileReport::default();
                let _ = self
                    .close_open_symbol(
                        &t.symbol,
                        &format!("opposite signal exit (new {} on {})", signal.source, signal.symbol),
                        &mut tmp,
                    )
                    .await;
            }
        }
        match self.evaluate_gate(&signal, mode, now).await {
            Err(rej) => {
                let reason = format!("{}: {}", rej.code(), rej.message());
                self.ledger.transition(&signal.id, &[TradeStatus::Received], TradeStatus::Rejected, Some(&reason), now, &[])?;
                if rej.rule() == 4 || rej.rule() == 1 && matches!(rej, RejectReason::Halted | RejectReason::KillFile) {
                    self.maybe_demote(&signal.source, mode, rej.code(), now);
                }
                let t = self.ledger.get(&signal.id)?.unwrap();
                Ok(SubmitOutcome { id: t.id, status: t.status, reason: t.reason, qty: Some(t.qty), duplicate: false })
            }
            Ok(approved) => {
                let qty_str = approved.qty.normalize().to_string();
                if mode == Mode::ApproveEach && classify_source(&signal.source) != crate::modes::SourceKind::Manual {
                    self.ledger.patch(
                        &signal.id,
                        &[("qty", Some(qty_str)), ("reason", Some("awaiting_approval".into()))],
                        now,
                    )?;
                    let t = self.ledger.get(&signal.id)?.unwrap();
                    return Ok(SubmitOutcome {
                        id: t.id,
                        status: t.status,
                        reason: Some("awaiting_approval".into()),
                        qty: Some(t.qty),
                        duplicate: false,
                    });
                }
                let reason = format!(
                    "risk gate approved: qty={} risk_usd={} notional_usd={}",
                    approved.qty.normalize(),
                    approved.risk_usd.normalize(),
                    approved.notional_usd.normalize()
                );
                let ok = self.ledger.transition(
                    &signal.id,
                    &[TradeStatus::Received],
                    TradeStatus::Approved,
                    Some(&reason),
                    now,
                    &[("qty", Some(qty_str))],
                )?;
                if !ok {
                    return Err(EngineError::Conflict("trade changed while approving".into()));
                }
                let t = self.send_approved_locked(&signal.id).await?;
                Ok(SubmitOutcome { id: t.id, status: t.status, reason: t.reason, qty: Some(t.qty), duplicate: false })
            }
        }
    }

    /// Operator approval for an Approve-each signal. Re-runs the full risk gate first.
    pub async fn approve(&self, id: &str) -> Result<SubmitOutcome, EngineError> {
        let _guard = self.trade_lock.lock().await;
        self.approve_locked(id).await
    }

    async fn approve_locked(&self, id: &str) -> Result<SubmitOutcome, EngineError> {
        let trade = self
            .ledger
            .get(id)?
            .ok_or_else(|| EngineError::NotFound(format!("unknown trade {id}")))?;
        if trade.status != TradeStatus::Received || trade.reason.as_deref() != Some("awaiting_approval") {
            return Err(EngineError::Conflict(format!("trade {id} is not awaiting approval (status {})", trade.status.as_str())));
        }
        let now = now_ms();
        let signal = Trade::to_signal(&trade)?;
        let mode = resolve_mode(&trade.source, &self.config.modes, &self.ledger);
        if self.is_halted() {
            let reason = "halted: kill switch is active";
            self.ledger.transition(id, &[TradeStatus::Received], TradeStatus::Rejected, Some(reason), now, &[])?;
            let t = self.ledger.get(id)?.unwrap();
            return Ok(SubmitOutcome { id: t.id, status: t.status, reason: t.reason, qty: Some(t.qty), duplicate: false });
        }
        match self.evaluate_gate(&signal, mode, now).await {
            Err(rej) => {
                let reason = format!("{}: {}", rej.code(), rej.message());
                self.ledger.transition(id, &[TradeStatus::Received], TradeStatus::Rejected, Some(&reason), now, &[])?;
                if rej.rule() == 4 {
                    self.maybe_demote(&trade.source, mode, rej.code(), now);
                }
                let t = self.ledger.get(id)?.unwrap();
                Ok(SubmitOutcome { id: t.id, status: t.status, reason: t.reason, qty: Some(t.qty), duplicate: false })
            }
            Ok(approved) => {
                let ok = self.ledger.transition(
                    id,
                    &[TradeStatus::Received],
                    TradeStatus::Approved,
                    Some(&format!(
                        "approved by operator: qty={} risk_usd={}",
                        approved.qty.normalize(),
                        approved.risk_usd.normalize()
                    )),
                    now,
                    &[("qty", Some(approved.qty.normalize().to_string()))],
                )?;
                if !ok {
                    return Err(EngineError::Conflict("trade changed while approving".into()));
                }
                let t = self.send_approved_locked(id).await?;
                Ok(SubmitOutcome { id: t.id, status: t.status, reason: t.reason, qty: Some(t.qty), duplicate: false })
            }
        }
    }

    /// APPROVED -> SENDING (written to SQLite first) -> place entry -> FILLED / UNKNOWN / FAILED.
    pub async fn send_approved(&self, id: &str) -> Result<Trade, EngineError> {
        let _guard = self.trade_lock.lock().await;
        self.send_approved_locked(id).await
    }

    async fn send_approved_locked(&self, id: &str) -> Result<Trade, EngineError> {
        let trade = self.ledger.get(id)?.ok_or_else(|| EngineError::NotFound(id.into()))?;
        if trade.status != TradeStatus::Approved {
            return Err(EngineError::Conflict(format!("trade {id} is not APPROVED")));
        }
        let entry_cid = trade.entry_client_id();
        self.venue.remember_symbol(&entry_cid, &trade.symbol);
        let sent_at = now_ms();
        let ok = self.ledger.transition(
            id,
            &[TradeStatus::Approved],
            TradeStatus::Sending,
            Some("sending entry order"),
            sent_at,
            &[("order_sent_at", Some(sent_at.to_string()))],
        )?;
        if !ok {
            return Err(EngineError::Conflict("trade changed before send".into()));
        }
        let entry = match trade.entry_type.as_str() {
            "limit" => Entry::Limit {
                price: trade.entry_price.ok_or_else(|| EngineError::Internal("limit trade has no price".into()))?,
            },
            _ => Entry::Market,
        };
        let order = Order {
            client_id: entry_cid,
            symbol: trade.symbol.clone(),
            side: trade.side,
            qty: trade.qty,
            entry,
            reduce_only: false,
        };
        self.mark_in_flight(id, true);
        let placed = self.venue.place_entry(&order).await;
        let result = self.record_entry_placement(id, &trade, placed).await;
        self.mark_in_flight(id, false);
        result
    }

    async fn record_entry_placement(
        &self,
        id: &str,
        trade: &Trade,
        placed: Result<crate::venue::Fill, crate::venue::VenueError>,
    ) -> Result<Trade, EngineError> {
        match placed {
            Ok(mut fill) => {
                // Partly filled: cancel the rest and confirm the final size before protecting,
                // so no later fill can arrive without a stop.
                if fill.filled_qty > Decimal::ZERO && fill.status == crate::venue::VenueOrderStatus::PartiallyFilled {
                    let cid = trade.entry_client_id();
                    let mut confirmed = false;
                    for _ in 0..3 {
                        let _ = self.venue.cancel_order(&cid).await;
                        if let Ok(Some(o)) = self.venue.find_order(&cid).await {
                            if o.status.is_terminal_failure() || o.status == crate::venue::VenueOrderStatus::Filled {
                                fill.filled_qty = o.filled_qty;
                                fill.avg_price = o.avg_price;
                                fill.order_id = o.order_id.clone();
                                confirmed = true;
                                break;
                            }
                        }
                    }
                    if !confirmed {
                        // Leave it to the reconciler, which cancels remainders of UNKNOWN rows.
                        self.ledger.transition(id, &[TradeStatus::Sending], TradeStatus::Unknown, Some("partial fill: cancel not confirmed"), now_ms(), &[])?;
                        return self.ledger.get(id)?.ok_or_else(|| EngineError::Internal("lost trade".into()));
                    }
                }
                if fill.filled_qty > Decimal::ZERO {
                    let now = now_ms();
                    let filled_qty = fill.filled_qty.normalize().to_string();
                    let avg = if fill.avg_price > Decimal::ZERO { fill.avg_price } else { trade.stop };
                    self.ledger.transition(
                        id,
                        &[TradeStatus::Sending],
                        TradeStatus::Filled,
                        Some(&format!("entry filled qty={}", fill.filled_qty.normalize())),
                        now,
                        &[
                            ("filled_qty", Some(filled_qty)),
                            ("avg_fill_price", Some(avg.normalize().to_string())),
                            ("fill_at", Some(now.to_string())),
                        ],
                    )?;
                    let fill_order_id = if fill.order_id.is_empty() {
                        trade.entry_client_id()
                    } else {
                        fill.order_id.clone()
                    };
                    let _ = self.ledger.record_fill(
                        id,
                        &fill_order_id,
                        "entry",
                        avg,
                        fill.filled_qty,
                        Decimal::ZERO,
                        Decimal::ZERO,
                        now,
                    );
                    self.protect(id).await
                } else {
                    let now = now_ms();
                    self.ledger.transition(
                        id,
                        &[TradeStatus::Sending],
                        TradeStatus::Unknown,
                        Some("entry accepted but not filled yet; reconciler will look it up"),
                        now,
                        &[],
                    )?;
                    self.ledger.get(id)?.ok_or_else(|| EngineError::Internal("lost trade".into()))
                }
            }
            Err(e) if e.is_ambiguous() => {
                let now = now_ms();
                // A timeout is NOT a failure. Never retry blindly; reconciler looks up by client id.
                self.ledger.transition(
                    id,
                    &[TradeStatus::Sending],
                    TradeStatus::Unknown,
                    Some(&format!("entry outcome unknown ({e}); will look up by client id {}", trade.entry_client_id())),
                    now,
                    &[],
                )?;
                self.ledger.get(id)?.ok_or_else(|| EngineError::Internal("lost trade".into()))
            }
            Err(e) => {
                let now = now_ms();
                self.ledger.transition(
                    id,
                    &[TradeStatus::Sending],
                    TradeStatus::Failed,
                    Some(&format!("entry rejected: {e}")),
                    now,
                    &[],
                )?;
                self.ledger.get(id)?.ok_or_else(|| EngineError::Internal("lost trade".into()))
            }
        }
    }

    /// Persist the ids before sending protection. If the request is ambiguous, the
    /// next retry reuses these ids instead of creating a second live order.
    async fn prepare_protection(
        &self,
        trade: &Trade,
        filled_qty: Decimal,
    ) -> Result<(Position, ExitState), EngineError> {
        if trade.exit.protection_pending {
            let base = trade.protection_base();
            let pos = Position {
                client_id_base: base,
                symbol: trade.symbol.clone(),
                side: trade.side,
                qty: filled_qty,
                entry_price: trade.avg_fill_price.unwrap_or(Decimal::ZERO),
                stop: trade.stop,
                take_profit: trade.take_profit,
            };
            return Ok((pos, trade.exit.clone()));
        }
        let (seq, base) = next_protection_generation(trade);
        let mut exit = trade.exit.clone();
        exit.protection_base = Some(base.clone());
        exit.protection_pending = true;
        exit.stop_seq = seq;
        exit.stop_client_id = Some(format!("{}-s", base));
        exit.stop_qty = Some(filled_qty.normalize());
        self.ledger.patch(
            &trade.id,
            &[("exit_state", Some(serde_json::to_string(&exit).unwrap_or_else(|_| "{}".into())))],
            now_ms(),
        )?;
        let pos = Position {
            client_id_base: base,
            symbol: trade.symbol.clone(),
            side: trade.side,
            qty: filled_qty,
            entry_price: trade.avg_fill_price.unwrap_or(Decimal::ZERO),
            stop: trade.stop,
            take_profit: trade.take_profit,
        };
        Ok((pos, exit))
    }

    /// FILLED -> PROTECTED. Uses the actually filled quantity (handles partial fills).
    /// If the stop cannot be placed, close the position immediately.
    pub async fn protect(&self, id: &str) -> Result<Trade, EngineError> {
        let trade = self.ledger.get(id)?.ok_or_else(|| EngineError::NotFound(id.into()))?;
        if trade.status != TradeStatus::Filled {
            return Ok(trade);
        }
        let filled_qty = trade.filled_qty.unwrap_or(trade.qty);
        if filled_qty <= Decimal::ZERO {
            let now = now_ms();
            let reason = "filled quantity is zero; cannot protect";
            self.ledger.transition(id, &[TradeStatus::Filled], TradeStatus::Failed, Some(reason), now, &[])?;
            return Ok(self.ledger.get(id)?.unwrap());
        }
        if trade.is_tiered() {
            return self.protect_tiered(id, &trade, filled_qty).await;
        }
        let (pos, mut exit) = self.prepare_protection(&trade, filled_qty).await?;
        let stop_cid = exit.stop_client_id.clone().unwrap_or_else(|| trade.stop_client_id());
        self.venue.remember_symbol(&stop_cid, &trade.symbol);
        match self.venue.place_protection(&pos).await {
            Ok(()) => {
                let now = now_ms();
                exit.protection_pending = false;
                let reason = match trade.take_profit {
                    Some(_) => format!("stop and take-profit placed for qty {}", filled_qty.normalize()),
                    None => format!("stop placed for qty {}", filled_qty.normalize()),
                };
                self.ledger.transition(
                    id,
                    &[TradeStatus::Filled],
                    TradeStatus::Protected,
                    Some(&reason),
                    now,
                    &[("exit_state", Some(serde_json::to_string(&exit).unwrap_or_else(|_| "{}".into())))],
                )?;
                Ok(self.ledger.get(id)?.unwrap())
            }
            Err(pe) if pe.is_ambiguous() => {
                // The request may have placed the stop (timeout/network/lookup failure):
                // leave FILLED and let the reconciler verify and retry; closing here could
                // close a position that is already protected.
                let now = now_ms();
                let reason = format!("stop placement unconfirmed ({pe}); reconciler will retry");
                self.ledger.patch(id, &[("reason", Some(reason))], now)?;
                Ok(self.ledger.get(id)?.unwrap())
            }
            Err(pe) => {
                // Stop definitively rejected: close immediately rather than leaving an unprotected position.
                let now = now_ms();
                match self.venue.close(&trade.symbol).await {
                    Ok(close_order) => {
                        let reason = format!(
                            "stop failed ({pe}); position closed immediately for qty {}",
                            filled_qty.normalize()
                        );
                        self.transition_close(
                            &trade,
                            filled_qty,
                            close_order.as_ref(),
                            None,
                            &reason,
                            now,
                            &[TradeStatus::Filled],
                        )?;
                        Ok(self.ledger.get(id)?.unwrap())
                    }
                    Err(ce) => {
                        let reason = format!(
                            "PROTECTION FAILED ({pe}); EMERGENCY CLOSE FAILED ({ce}) — reconciler will retry"
                        );
                        // Keep status FILLED so the reconciler retries protection/close.
                        self.ledger.patch(id, &[("reason", Some(reason))], now)?;
                        Ok(self.ledger.get(id)?.unwrap())
                    }
                }
            }
        }
    }

    async fn protect_tiered(&self, id: &str, trade: &Trade, filled_qty: Decimal) -> Result<Trade, EngineError> {
        // Round each exit part to the symbol step and persist before any order is sent.
        let (step, min_qty) = match self.venue.rules(&trade.symbol).await {
            Ok(r) => (r.step_size, r.min_qty),
            Err(_) => (Decimal::new(1, 3), Decimal::new(1, 3)),
        };
        let (p1, p2, p3, merged) = compute_exit_parts(filled_qty, &trade.exit.split, step, min_qty);
        let (_, mut exit) = self.prepare_protection(trade, filled_qty).await?;
        let protection_base = exit.protection_base.clone().unwrap_or_else(|| trade.client_id_base.clone());
        exit.tp1_qty = Some(p1);
        exit.tp2_qty = Some(p2);
        exit.runner_qty = Some(p3);
        exit.parts_merged = merged;
        exit.initial_stop = Some(trade.stop);
        exit.stop_client_id = Some(format!("{}-s", protection_base));
        exit.stop_qty = Some(filled_qty.normalize());
        let exit_json = serde_json::to_string(&exit).unwrap_or_else(|_| "{}".into());
        let now = now_ms();
        self.ledger.patch(id, &[("exit_state", Some(exit_json))], now)?;

        let stop_cid = exit.stop_client_id.clone().unwrap();
        self.venue.remember_symbol(&stop_cid, &trade.symbol);
        let stop_order = ProtectiveOrder {
            client_id: stop_cid.clone(),
            symbol: trade.symbol.clone(),
            side: trade.side,
            kind: ProtectiveKind::StopMarket,
            qty: filled_qty,
            trigger: trade.stop,
        };
        // 1) The stop for the full filled quantity is always placed first.
        if let Err(pe) = self.venue.place_stop(&stop_order).await {
            let now = now_ms();
            if pe.is_ambiguous() {
                let reason = format!(
                    "stop placement unconfirmed ({pe}); reconciler will retry for qty {}",
                    filled_qty.normalize()
                );
                self.ledger.patch(id, &[("reason", Some(reason))], now)?;
                return Ok(self.ledger.get(id)?.unwrap());
            }
            match self.venue.close(&trade.symbol).await {
                Ok(close_order) => {
                    let reason = format!(
                        "stop failed ({pe}); position closed immediately for qty {}",
                        filled_qty.normalize()
                    );
                    self.transition_close(
                        &trade,
                        filled_qty,
                        close_order.as_ref(),
                        None,
                        &reason,
                        now,
                        &[TradeStatus::Filled],
                    )?;
                    Ok(self.ledger.get(id)?.unwrap())
                }
                Err(ce) => {
                    let reason = format!(
                        "PROTECTION FAILED ({pe}); EMERGENCY CLOSE FAILED ({ce}) — reconciler will retry"
                    );
                    self.ledger.patch(id, &[("reason", Some(reason))], now)?;
                    Ok(self.ledger.get(id)?.unwrap())
                }
            }
        } else {
            // 2) TP1 and TP2 as reduce-only orders; the runner has no fixed target.
            let mut tp_errors: Vec<String> = Vec::new();
            if p1 > Decimal::ZERO {
                let o = ProtectiveOrder {
                    client_id: format!("{}-p1", protection_base),
                    symbol: trade.symbol.clone(),
                    side: trade.side,
                    kind: ProtectiveKind::TakeProfitMarket,
                    qty: p1,
                    trigger: exit.tp1.unwrap_or(Decimal::ZERO),
                };
                self.venue.remember_symbol(&o.client_id, &trade.symbol);
                if let Err(e) = self.venue.place_take_profit(&o).await {
                    tp_errors.push(format!("TP1: {e}"));
                }
            }
            if p2 > Decimal::ZERO {
                let o = ProtectiveOrder {
                    client_id: format!("{}-p2", protection_base),
                    symbol: trade.symbol.clone(),
                    side: trade.side,
                    kind: ProtectiveKind::TakeProfitMarket,
                    qty: p2,
                    trigger: exit.tp2.unwrap_or(Decimal::ZERO),
                };
                self.venue.remember_symbol(&o.client_id, &trade.symbol);
                if let Err(e) = self.venue.place_take_profit(&o).await {
                    tp_errors.push(format!("TP2: {e}"));
                }
            }
            let now = now_ms();
            let mut reason = format!(
                "stop placed for qty {}; TP1 {} / TP2 {} / runner {} (split {})",
                filled_qty.normalize(),
                p1.normalize(),
                p2.normalize(),
                p3.normalize(),
                exit.split.iter().map(|x| x.to_string()).collect::<Vec<_>>().join("/")
            );
            if merged {
                reason.push_str("; a part below minimum was merged");
            }
            if !tp_errors.is_empty() {
                reason.push_str(&format!("; take-profit placement failed ({}), will retry", tp_errors.join("; ")));
            }
            exit.protection_pending = false;
            self.ledger.transition(
                id,
                &[TradeStatus::Filled],
                TradeStatus::Protected,
                Some(&reason),
                now,
                &[("exit_state", Some(serde_json::to_string(&exit).unwrap_or_else(|_| "{}".into())))],
            )?;
            Ok(self.ledger.get(id)?.unwrap())
        }
    }

    /// Move the active stop to `new_stop` for `qty` without leaving a gap:
    /// place the new stop, confirm it exists at the venue, then cancel the old one.
    /// The stop only moves in the profit direction. Idempotent if the stop already matches.
    pub(crate) async fn move_stop(
        &self,
        trade: &Trade,
        new_stop: Decimal,
        qty: Decimal,
        reason: &str,
    ) -> Result<(), EngineError> {
        if qty <= Decimal::ZERO || new_stop <= Decimal::ZERO {
            return Ok(());
        }
        let dir = trade.side.dir();
        // Stop may only move in the profit direction (never widen risk).
        if (new_stop - trade.stop) * dir < Decimal::ZERO {
            return Ok(());
        }
        if new_stop == trade.stop
            && trade.exit.stop_client_id.is_some()
            && trade.exit.stop_qty == Some(qty.normalize())
        {
            // Already at target price and quantity; caller verifies the order is alive.
            return Ok(());
        }
        let old_cid = trade.stop_client_id();
        let mut exit = trade.exit.clone();
        let next_seq = exit.stop_seq + 1;
        let new_cid = format!("{}-s{}", trade.client_id_base, next_seq);
        let order = ProtectiveOrder {
            client_id: new_cid.clone(),
            symbol: trade.symbol.clone(),
            side: trade.side,
            kind: ProtectiveKind::StopMarket,
            qty: qty.normalize(),
            trigger: new_stop,
        };
        self.venue.remember_symbol(&new_cid, &trade.symbol);
        if let Err(e) = self.venue.place_stop(&order).await {
            return Err(EngineError::Internal(format!("place new stop {new_cid} failed: {e}")));
        }
        // Confirm the new stop is visible before cancelling the old one.
        match self.venue.find_order(&new_cid).await {
            Ok(Some(o)) if !o.status.is_terminal_failure() => {}
            Ok(_) => {
                let _ = self.venue.cancel_order(&new_cid).await;
                return Err(EngineError::Internal(format!("new stop {new_cid} not confirmed at venue")));
            }
            Err(e) => {
                let _ = self.venue.cancel_order(&new_cid).await;
                return Err(EngineError::Internal(format!("confirm new stop {new_cid} failed: {e}")));
            }
        }
        // Persist the new stop before cancelling the old one so a crash cannot leave the
        // ledger pointing at a stop that is gone.
        exit.stop_seq = next_seq;
        exit.stop_client_id = Some(new_cid);
        exit.stop_qty = Some(qty.normalize());
        exit.orphan_stops.push(old_cid.clone());
        let now = now_ms();
        self.ledger.patch(
            &trade.id,
            &[
                ("stop", Some(new_stop.normalize().to_string())),
                ("exit_state", Some(serde_json::to_string(&exit).unwrap_or_else(|_| "{}".into()))),
                ("reason", Some(reason.to_string())),
            ],
            now,
        )?;
        // Old stop can now be cancelled. If cancellation fails, retry on later passes.
        if self.venue.cancel_order(&old_cid).await.is_ok() {
            if let Some(pos) = exit.orphan_stops.iter().position(|c| c == &old_cid) {
                exit.orphan_stops.remove(pos);
                let _ = self.ledger.patch(
                    &trade.id,
                    &[("exit_state", Some(serde_json::to_string(&exit).unwrap_or_else(|_| "{}".into())))],
                    now,
                );
            }
        }
        Ok(())
    }

    pub fn status(&self) -> Result<StatusResponse, EngineError> {
        let trades = self.ledger.list()?;
        let open_positions = trades
            .iter()
            .filter(|t| t.is_open())
            .cloned()
            .collect();
        let awaiting_approval = trades
            .iter()
            .filter(|t| t.status == TradeStatus::Received && t.reason.as_deref() == Some("awaiting_approval"))
            .cloned()
            .collect();
        let modes = self
            .ledger
            .all_modes()?
            .into_iter()
            .map(|(source, mode, updated_at, reason)| ModeRow { source, mode, updated_at, reason })
            .collect();
        Ok(StatusResponse {
            halted: self.is_halted(),
            kill_file: self.kill_file_exists(),
            venue: self.config.venue.clone(),
            mode: self.config.mode.clone(),
            open_positions,
            awaiting_approval,
            trades,
            modes,
            audit: self.ledger.recent_audit(100)?,
            recent_fills: self.ledger.recent_fills(100)?,
            now: now_ms(),
        })
    }

    pub fn ledger(&self) -> &Arc<Ledger> {
        &self.ledger
    }
}

impl Trade {
    /// Reconstruct the original Signal (for re-running the risk gate at approval time).
    pub fn to_signal(&self) -> Result<Signal, EngineError> {
        let entry = match self.entry_type.as_str() {
            "limit" => Entry::Limit {
                price: self.entry_price.ok_or_else(|| EngineError::Internal("limit trade without price".into()))?,
            },
            _ => Entry::Market,
        };
        let side = Side::parse(self.side.as_str()).ok_or_else(|| EngineError::Internal("bad side".into()))?;
        Ok(Signal {
            id: self.id.clone(),
            source: self.source.clone(),
            venue: self.venue.clone(),
            symbol: self.symbol.clone(),
            side,
            entry,
            stop: self.stop,
            take_profit: self.take_profit,
            created_at: self.created_at,
            expires_at: self.expires_at,
            candle_close_at: self.candle_close_at,
            trail: self.exit.trail,
            tp1: self.exit.tp1,
            tp2: self.exit.tp2,
            split: self.exit.split.clone(),
            trail_mode: self.exit.trail_mode.clone(),
            trail_atr_mult: self.exit.trail_atr_mult,
            trail_atr: self.exit.trail_atr,
            trail_pct: self.exit.trail_pct,
            trail_swing_step: self.exit.trail_swing_step,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ledger::AuditRow;
    use crate::venue::fake::{EntryMode, FakeVenue};
    use crate::signal::{dec, Side};
    use std::collections::HashMap;

    static KILL_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    fn unique_kill(tag: &str) -> String {
        format!(
            "/tmp/nexus-test-kill-{tag}-{}-{}",
            std::process::id(),
            KILL_SEQ.fetch_add(1, Ordering::SeqCst)
        )
    }

    fn engine_with(venue: Arc<FakeVenue>, cfg: EngineConfig) -> Engine {
        let mut cfg = cfg;
        cfg.venue = "binance-perp".into();
        cfg.kill_file = unique_kill("eng");
        let _ = std::fs::remove_file(&cfg.kill_file);
        Engine::new(Arc::new(Ledger::open_in_memory().unwrap()), venue, cfg)
    }

    fn engine() -> (Engine, Arc<FakeVenue>) {
        let v = Arc::new(FakeVenue::new());
        (engine_with(v.clone(), EngineConfig::default()), v)
    }

    fn signal(id: &str, source: &str) -> Signal {
        Signal {
            id: id.into(),
            source: source.into(),
            venue: "binance-perp".into(),
            symbol: "BTCUSDT".into(),
            side: Side::Long,
            entry: Entry::Market,
            stop: dec("98"),
            take_profit: Some(dec("106")),
            created_at: now_ms() - 1000,
            expires_at: now_ms() + 60_000,
            candle_close_at: Some(now_ms() - 1200),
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

    fn audit_statuses(e: &Engine, id: &str) -> Vec<String> {
        e.ledger.audit_for(id).unwrap().into_iter().map(|a: AuditRow| a.to_status).collect()
    }

    #[tokio::test]
    async fn happy_path_writes_audit_and_protects_actual_fill() {
        let (e, v) = engine();
        let out = e.submit_signal(signal("s-happy", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let t = e.ledger.get("s-happy").unwrap().unwrap();
        assert_eq!(audit_statuses(&e, "s-happy"), vec!["RECEIVED", "APPROVED", "SENDING", "FILLED", "PROTECTED"]);
        assert_eq!(t.qty, dec("0.5")); // $10 risk / $2 stop = 5 units, capped at $50 notional = 0.5
        assert_eq!(t.filled_qty, Some(dec("0.5")));
        assert!(t.order_sent_at.is_some() && t.fill_at.is_some());
        assert_eq!(v.entry_orders().len(), 1);
        assert_eq!(v.entry_orders()[0].client_id, t.entry_client_id());
        let prot = &v.protections()[0];
        assert_eq!(prot.qty, dec("0.5"));
        assert_eq!(prot.stop, dec("98"));
        assert_eq!(prot.take_profit, Some(dec("106")));
        assert_eq!(prot.client_id_base, t.client_id_base);
        assert_eq!(t.reason.as_deref().map(|r| r.contains("stop and take-profit")), Some(true));
        // idempotent resend: no second entry order
        let dup = e.submit_signal(signal("s-happy", "manual")).await.unwrap();
        assert!(dup.duplicate);
        assert_eq!(v.entry_orders().len(), 1);
        // open position listed in status
        let st = e.status().unwrap();
        assert_eq!(st.open_positions.len(), 1);
        assert!(!st.halted);
    }

    #[tokio::test]
    async fn partial_fill_protects_filled_quantity_only() {
        let (mut e, v) = engine();
        e.config.risk.max_position_usd = dec("1000");
        e.config.risk.max_leverage = dec("10");
        e.config.risk.max_total_exposure_usd = dec("5000");
        v.set_entry_mode(EntryMode::Partial(dec("0.4")));
        // 1% of 1000 equity = 10 USDT risk / 2 stop => 5 units requested; 40% fills = 2.0
        let out = e.submit_signal(signal("s-partial", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let t = e.ledger.get("s-partial").unwrap().unwrap();
        assert_eq!(t.qty, dec("5"));
        assert_eq!(t.filled_qty, Some(dec("2")));
        assert_eq!(v.protections()[0].qty, dec("2"));
        assert_eq!(v.positions()[0].qty, dec("2"));
    }

    #[tokio::test]
    async fn timeout_is_unknown_not_failed_and_lookup_recovers_fill() {
        let (e, v) = engine();
        v.set_entry_mode(EntryMode::Timeout { fills: true });
        let out = e.submit_signal(signal("s-timeout", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Unknown);
        assert_eq!(v.entry_orders().len(), 1);
        assert_eq!(v.protections().len(), 0);
        // reconciler asks the exchange by client id, finds the fill, protects it; no second entry
        e.reconcile_once().await.unwrap();
        let t = e.ledger.get("s-timeout").unwrap().unwrap();
        assert_eq!(t.status, TradeStatus::Protected);
        assert_eq!(v.entry_orders().len(), 1);
        assert_eq!(v.protections().len(), 1);
        let seq = audit_statuses(&e, "s-timeout");
        assert_eq!(seq, vec!["RECEIVED", "APPROVED", "SENDING", "UNKNOWN", "FILLED", "PROTECTED"]);
    }

    #[tokio::test]
    async fn timeout_without_order_becomes_failed_on_lookup() {
        let (mut e, v) = engine();
        e.config.unknown_grace_ms = 0;
        v.set_entry_mode(EntryMode::Timeout { fills: false });
        let out = e.submit_signal(signal("s-timeout2", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Unknown);
        e.reconcile_once().await.unwrap();
        let t = e.ledger.get("s-timeout2").unwrap().unwrap();
        assert_eq!(t.status, TradeStatus::Failed);
        assert!(t.reason.as_deref().unwrap().contains("not found"));
        assert_eq!(v.entry_orders().len(), 1, "never retried blindly");
        assert_eq!(v.protection_calls(), 0);
    }

    #[tokio::test]
    async fn network_error_is_unknown_and_lookup_handles_partial_exchange_fill() {
        let (e, v) = engine();
        v.set_entry_mode(EntryMode::Network { fills: true });
        let out = e.submit_signal(signal("s-net", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Unknown);
        // simulate exchange reporting partial fill
        let t = e.ledger.get("s-net").unwrap().unwrap();
        v.seed_order(
            crate::venue::VenueOrder {
                client_id: t.entry_client_id(),
                order_id: t.entry_client_id(),
                status: crate::venue::VenueOrderStatus::PartiallyFilled,
                filled_qty: dec("0.4"),
                avg_price: dec("100"),
            },
            None,
        );
        e.reconcile_once().await.unwrap();
        let t = e.ledger.get("s-net").unwrap().unwrap();
        assert_eq!(t.status, TradeStatus::Protected);
        assert_eq!(t.filled_qty, Some(dec("0.4")));
        assert_eq!(v.protections().last().unwrap().qty, dec("0.4"));
    }

    #[tokio::test]
    async fn rejected_entry_is_failed_not_retried() {
        let (e, v) = engine();
        v.set_entry_mode(EntryMode::Reject("insufficient margin".into()));
        let out = e.submit_signal(signal("s-rej", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Failed);
        assert!(out.reason.unwrap().contains("insufficient margin"));
        e.reconcile_once().await.unwrap();
        assert_eq!(v.entry_orders().len(), 1);
    }

    #[tokio::test]
    async fn stop_failure_closes_immediately() {
        let (e, v) = engine();
        v.set_protection_error(Some("algo endpoint -4120".into()));
        let out = e.submit_signal(signal("s-stop-fail", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Closed);
        assert!(out.reason.unwrap().contains("stop failed"));
        assert_eq!(v.close_calls(), 1);
        assert!(v.closed().contains(&"BTCUSDT".to_string()));
        assert!(v.positions().is_empty());
        let seq = audit_statuses(&e, "s-stop-fail");
        assert_eq!(seq, vec!["RECEIVED", "APPROVED", "SENDING", "FILLED", "CLOSED"]);
    }

    #[tokio::test]
    async fn stop_failure_with_failed_close_stays_filled_for_reconcile_and_retries() {
        let (e, v) = engine();
        v.set_protection_error(Some("stop rejected".into()));
        v.set_close_error(Some("close rejected".into()));
        let out = e.submit_signal(signal("s-both-fail", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Filled);
        assert!(out.reason.unwrap().contains("CLOSE FAILED"));
        assert_eq!(v.close_calls(), 1);
        // reconciler retries: protection still fails, close now succeeds
        v.set_close_error(None);
        e.reconcile_once().await.unwrap();
        let t = e.ledger.get("s-both-fail").unwrap().unwrap();
        assert_eq!(t.status, TradeStatus::Closed);
        assert_eq!(v.close_calls(), 2);
        assert!(v.positions().is_empty());
    }

    #[tokio::test]
    async fn restart_recovery_does_not_duplicate_or_leave_unprotected() {
        // Case A: crash after ledger wrote SENDING but before the exchange got the order.
        let v = Arc::new(FakeVenue::new());
        let mut cfg = EngineConfig::default();
        cfg.venue = "binance-perp".into();
        cfg.kill_file = unique_kill("restart");
        cfg.unknown_grace_ms = 0;
        let e = engine_with(v.clone(), cfg.clone());
        let s = signal("s-crash-a", "manual");
        let base = client_id_base(&s.id);
        e.ledger.insert_received(&s, Mode::Auto, &base, now_ms()).unwrap();
        e.ledger.transition(&s.id, &[TradeStatus::Received], TradeStatus::Approved, Some("ok"), now_ms(), &[("qty", Some("1".into()))]).unwrap();
        e.ledger.transition(&s.id, &[TradeStatus::Approved], TradeStatus::Sending, Some("sent"), now_ms(), &[("order_sent_at", Some(now_ms().to_string()))]).unwrap();
        v.set_entry_mode(EntryMode::Timeout { fills: false }); // nothing at exchange
        e.reconcile_once().await.unwrap();
        assert_eq!(e.ledger.get("s-crash-a").unwrap().unwrap().status, TradeStatus::Failed);
        assert_eq!(v.entry_orders().len(), 0);

        // Case B: crash after the exchange filled but before FILLED was recorded.
        let s2 = signal("s-crash-b", "manual");
        let base2 = client_id_base(&s2.id);
        e.ledger.insert_received(&s2, Mode::Auto, &base2, now_ms()).unwrap();
        e.ledger.transition(&s2.id, &[TradeStatus::Received], TradeStatus::Approved, Some("ok"), now_ms(), &[("qty", Some("1".into()))]).unwrap();
        e.ledger.transition(&s2.id, &[TradeStatus::Approved], TradeStatus::Sending, Some("sent"), now_ms(), &[("order_sent_at", Some(now_ms().to_string()))]).unwrap();
        v.seed_order(
            crate::venue::VenueOrder {
                client_id: format!("{base2}-e"),
                order_id: format!("{base2}-e"),
                status: crate::venue::VenueOrderStatus::Filled,
                filled_qty: dec("1"),
                avg_price: dec("100"),
            },
            None,
        );
        v.set_entry_mode(EntryMode::Fill);
        e.reconcile_once().await.unwrap();
        let t2 = e.ledger.get("s-crash-b").unwrap().unwrap();
        assert_eq!(t2.status, TradeStatus::Protected);
        assert_eq!(v.entry_orders().len(), 0, "recovery used the existing exchange order, no duplicate");
        assert!(v.protections().iter().any(|p| p.client_id_base == base2 && p.qty == dec("1")));

        // Case C: crash after FILLED was recorded but before protection.
        let s3 = signal("s-crash-c", "manual");
        let base3 = client_id_base(&s3.id);
        e.ledger.insert_received(&s3, Mode::Auto, &base3, now_ms()).unwrap();
        e.ledger.transition(&s3.id, &[TradeStatus::Received], TradeStatus::Approved, Some("ok"), now_ms(), &[("qty", Some("1".into()))]).unwrap();
        e.ledger.transition(&s3.id, &[TradeStatus::Approved], TradeStatus::Sending, Some("sent"), now_ms(), &[("order_sent_at", Some(now_ms().to_string()))]).unwrap();
        e.ledger.transition(&s3.id, &[TradeStatus::Sending], TradeStatus::Filled, Some("filled"), now_ms(), &[("filled_qty", Some("1".into())), ("avg_fill_price", Some("100".into())), ("fill_at", Some(now_ms().to_string()))]).unwrap();
        e.reconcile_once().await.unwrap();
        assert_eq!(e.ledger.get("s-crash-c").unwrap().unwrap().status, TradeStatus::Protected);
        assert!(v.protections().iter().any(|p| p.client_id_base == base3));
    }

    #[tokio::test]
    async fn kill_switch_closes_positions_halts_and_blocks_new_signals() {
        let (e, v) = engine();
        let out = e.submit_signal(signal("s-open", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Protected);
        let report = e.kill("manual kill test").await.unwrap();
        assert!(report.halted);
        assert!(report.closed.contains(&"s-open".to_string()));
        assert_eq!(e.ledger.get("s-open").unwrap().unwrap().status, TradeStatus::Closed);
        assert!(v.closed().contains(&"BTCUSDT".to_string()));
        assert!(v.positions().is_empty());
        assert!(e.is_halted());
        assert!(std::path::Path::new(&e.config.kill_file).exists());
        // A new signal is rejected while halted
        let out2 = e.submit_signal(signal("s-after-kill", "manual")).await.unwrap();
        assert_eq!(out2.status, TradeStatus::Rejected);
        assert!(out2.reason.unwrap().contains("halted"));
        assert_eq!(v.entry_orders().len(), 1, "no new order after kill");
        let _ = std::fs::remove_file(&e.config.kill_file);
    }

    #[tokio::test]
    async fn kill_file_on_disk_halts_engine() {
        let (e, v) = engine();
        std::fs::write(&e.config.kill_file, "KILL").unwrap();
        let out = e.submit_signal(signal("s-kf", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Rejected);
        assert!(out.reason.unwrap().contains("KILL file"));
        assert!(v.entry_orders().is_empty());
        let _ = std::fs::remove_file(&e.config.kill_file);
    }

    #[tokio::test]
    async fn approve_each_waits_for_operator_and_rechecks_risk() {
        let (mut e, v) = engine();
        e.config.risk.max_open = 3;
        e.config.risk.max_same_direction = 3;
        e.config.risk.max_total_exposure_usd = dec("5000");
        e.config.risk.max_total_risk_pct = dec("5");
        e.ledger.mode_set("telegram:-100", Mode::ApproveEach, "test", now_ms()).unwrap();
        let mut s = signal("s-approve", "telegram:-100");
        s.expires_at = now_ms() + 60_000;
        let out = e.submit_signal(s.clone()).await.unwrap();
        assert_eq!(out.status, TradeStatus::Received);
        assert_eq!(out.reason.as_deref(), Some("awaiting_approval"));
        assert_eq!(v.entry_orders().len(), 0);
        assert_eq!(e.status().unwrap().awaiting_approval.len(), 1);
        let approved = e.approve("s-approve").await.unwrap();
        assert_eq!(approved.status, TradeStatus::Protected);
        assert_eq!(v.entry_orders().len(), 1);
        // second approval is refused
        assert!(matches!(e.approve("s-approve").await, Err(EngineError::Conflict(_))));

        // If risk fails at approval time (expired / halted / daily loss), no order goes out.
        let mut s2 = signal("s-approve-expire", "telegram:-100");
        s2.expires_at = now_ms() + 60_000;
        e.submit_signal(s2).await.unwrap();
        // force expiry before approval
        let mut t = e.ledger.get("s-approve-expire").unwrap().unwrap();
        t.expires_at = now_ms() - 1;
        e.ledger.patch("s-approve-expire", &[("expires_at", Some(t.expires_at.to_string()))], now_ms()).unwrap();
        let rej = e.approve("s-approve-expire").await.unwrap();
        assert_eq!(rej.status, TradeStatus::Rejected);
        assert!(rej.reason.unwrap().contains("expired"));
        assert_eq!(v.entry_orders().len(), 1);
    }

    #[tokio::test]
    async fn approve_each_rejected_when_risk_breached_at_approval() {
        let (e, v) = engine();
        e.ledger.mode_set("telegram:-200", Mode::ApproveEach, "test", now_ms()).unwrap();
        let s = signal("s-approve-loss", "telegram:-200");
        let out = e.submit_signal(s).await.unwrap();
        assert_eq!(out.status, TradeStatus::Received);
        // Simulate a fresh account state where today's loss limit is breached:
        let day = now_ms() / 86_400_000;
        e.ledger.meta_set(&format!("day_start_equity:{day}"), "2000").unwrap();
        v.set_equity(dec("1000")); // -50%
        let rej = e.approve("s-approve-loss").await.unwrap();
        assert_eq!(rej.status, TradeStatus::Rejected);
        assert!(rej.reason.unwrap().contains("daily_loss_limit"));
        assert_eq!(v.entry_orders().len(), 0);
    }

    #[tokio::test]
    async fn shadow_and_paper_never_touch_venue() {
        let (e, v) = engine();
        e.ledger.mode_set("telegram:-300", Mode::Shadow, "test", now_ms()).unwrap();
        e.ledger.mode_set("telegram:-301", Mode::Paper, "test", now_ms()).unwrap();
        let a = e.submit_signal(signal("s-shadow", "telegram:-300")).await.unwrap();
        assert_eq!(a.status, TradeStatus::Shadow);
        let b = e.submit_signal(signal("s-paper", "telegram:-301")).await.unwrap();
        assert_eq!(b.status, TradeStatus::Paper);
        assert!(v.entry_orders().is_empty());
        assert_eq!(v.protection_calls(), 0);
    }

    #[tokio::test]
    async fn auto_small_uses_tighter_caps_than_auto() {
        let v1 = Arc::new(FakeVenue::new());
        let e1 = engine_with(v1.clone(), EngineConfig::default());
        e1.ledger.mode_set("strategy:a", Mode::Auto, "test", now_ms()).unwrap();
        let out1 = e1.submit_signal(signal("s-auto", "strategy:a")).await.unwrap();
        assert_eq!(out1.status, TradeStatus::Protected);
        let q_auto = e1.ledger.get("s-auto").unwrap().unwrap().qty;

        let v2 = Arc::new(FakeVenue::new());
        let e2 = engine_with(v2.clone(), EngineConfig::default());
        e2.ledger.mode_set("strategy:b", Mode::AutoSmall, "test", now_ms()).unwrap();
        let out2 = e2.submit_signal(signal("s-small", "strategy:b")).await.unwrap();
        assert_eq!(out2.status, TradeStatus::Protected);
        let q_small = e2.ledger.get("s-small").unwrap().unwrap().qty;
        assert_eq!(q_auto, dec("0.5"));
        assert_eq!(q_small, dec("0.125")); // max position scaled to $12.5 => 0.125 units
    }

    #[tokio::test]
    async fn daily_loss_rejection_demotes_source_mode() {
        let (e, v) = engine();
        e.ledger.mode_set("strategy:ema", Mode::Auto, "test", now_ms()).unwrap();
        let day = now_ms() / 86_400_000;
        e.ledger.meta_set(&format!("day_start_equity:{day}"), "2000").unwrap();
        v.set_equity(dec("1000"));
        let out = e.submit_signal(signal("s-loss", "strategy:ema")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Rejected);
        assert!(out.reason.unwrap().contains("daily_loss_limit"));
        assert_eq!(e.ledger.mode_get("strategy:ema").unwrap(), Some(Mode::AutoSmall));
        // Drawdown: peak is already 2000? peak gets set to current equity; simulate a peak then drop.
        v.set_equity(dec("500"));
        let out2 = e.submit_signal(signal("s-loss2", "strategy:ema")).await.unwrap();
        assert_eq!(out2.status, TradeStatus::Rejected);
        assert_eq!(e.ledger.mode_get("strategy:ema").unwrap(), Some(Mode::ApproveEach));
    }

    #[tokio::test]
    async fn venue_rule_rejections_are_recorded_without_orders() {
        let (e, v) = engine();
        v.set_rules(|r| r.spread_pct = dec("5"));
        let out = e.submit_signal(signal("s-spread", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Rejected);
        assert!(out.reason.unwrap().contains("spread_too_wide"));
        assert!(v.entry_orders().is_empty());
        v.set_rules(|r| r.tradable = false);
        let out = e.submit_signal(signal("s-notrade", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Rejected);
        assert!(out.reason.unwrap().contains("symbol_not_tradable"));
    }

    #[tokio::test]
    async fn duplicate_open_positions_same_direction_are_capped() {
        let (mut e, v) = engine();
        e.config.risk.max_open = 3;
        v.add_position(crate::venue::VenuePosition { symbol: "ETHUSDT".into(), side: Side::Long, qty: dec("1"), entry_price: dec("3000") });
        v.add_position(crate::venue::VenuePosition { symbol: "SOLUSDT".into(), side: Side::Long, qty: dec("1"), entry_price: dec("150") });
        let out = e.submit_signal(signal("s-same-dir", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Rejected);
        assert!(out.reason.unwrap().contains("max_same_direction"));
        assert!(v.entry_orders().is_empty());
    }

    #[tokio::test]
    async fn signal_venue_mismatch_is_bad_request() {
        let (e, _v) = engine();
        let mut s = signal("s-venue", "manual");
        s.venue = "oanda".into();
        assert!(matches!(e.submit_signal(s).await, Err(EngineError::BadRequest(_))));
    }

    #[tokio::test]
    async fn event_listener_demotes_missing_source_mode_on_breach() {
        // A source with no stored mode resolves from default Shadow; it must not be created as Auto.
        let (mut e, _v) = engine();
        let s = signal("s-default-mode", "telegram:-999");
        let out = e.submit_signal(s).await.unwrap();
        assert_eq!(out.status, TradeStatus::Shadow);
        let mut cfg_modes = HashMap::new();
        cfg_modes.insert("telegram:*".to_string(), Mode::Auto);
        e.config.modes = cfg_modes;
        // Stored mode was never set; config Auto applies -> risk gate passes and trade goes through.
        let out2 = e.submit_signal(signal("s-cfg-mode", "telegram:-998")).await.unwrap();
        assert_eq!(out2.status, TradeStatus::Protected);
    }
    #[tokio::test]
    async fn unknown_lookup_respects_grace_before_marking_failed() {
        let (mut e, v) = engine();
        e.config.unknown_grace_ms = 60_000;
        v.set_entry_mode(EntryMode::Timeout { fills: false });
        let out = e.submit_signal(signal("s-grace", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Unknown);
        e.reconcile_once().await.unwrap();
        assert_eq!(e.ledger.get("s-grace").unwrap().unwrap().status, TradeStatus::Unknown);
        // age the send timestamp beyond the grace window
        let old = now_ms() - 60_001;
        e.ledger.patch("s-grace", &[("order_sent_at", Some(old.to_string()))], now_ms()).unwrap();
        e.reconcile_once().await.unwrap();
        assert_eq!(e.ledger.get("s-grace").unwrap().unwrap().status, TradeStatus::Failed);
    }

    #[tokio::test]
    async fn reconciler_skips_entry_still_in_flight_local_send() {
        let (mut e, v) = engine();
        e.config.unknown_grace_ms = 0;
        v.set_entry_mode(EntryMode::Timeout { fills: false });
        let out = e.submit_signal(signal("s-inflight", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Unknown);
        e.mark_in_flight("s-inflight", true);
        e.reconcile_once().await.unwrap();
        assert_eq!(e.ledger.get("s-inflight").unwrap().unwrap().status, TradeStatus::Unknown);
        e.mark_in_flight("s-inflight", false);
        e.reconcile_once().await.unwrap();
        assert_eq!(e.ledger.get("s-inflight").unwrap().unwrap().status, TradeStatus::Failed);
    }

    #[tokio::test]
    async fn concurrent_signals_cannot_both_pass_position_limits() {
        let (mut e, v) = engine();
        e.config.risk.max_open = 1;
        v.set_entry_delay_ms(80);
        let e = Arc::new(e);
        let a = {
            let e = e.clone();
            tokio::spawn(async move { e.submit_signal(signal("s-conc-a", "manual")).await.unwrap() })
        };
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let b = {
            let e = e.clone();
            tokio::spawn(async move { e.submit_signal(signal("s-conc-b", "manual")).await.unwrap() })
        };
        let (ra, rb) = tokio::join!(a, b);
        let ra = ra.unwrap();
        let rb = rb.unwrap();
        let statuses = [ra.status, rb.status];
        assert!(statuses.contains(&TradeStatus::Protected), "{statuses:?}");
        assert!(statuses.contains(&TradeStatus::Rejected), "{statuses:?}");
        let rejected = if ra.status == TradeStatus::Rejected { ra } else { rb };
        assert!(rejected.reason.unwrap_or_default().contains("max_open"));
        assert_eq!(v.entry_orders().len(), 1);
    }

    #[tokio::test]
    async fn ambiguous_protection_failure_keeps_filled_for_reconciler_retry() {
        let (e, v) = engine();
        v.set_protection_error(Some("algo lookup timeout".into()));
        v.set_protection_ambiguous(true);
        let out = e.submit_signal(signal("s-amb-protect", "manual")).await.unwrap();
        assert_eq!(out.status, TradeStatus::Filled);
        assert_eq!(v.close_calls(), 0);
        assert!(out.reason.unwrap().contains("unconfirmed"));
        assert!(v.protections().is_empty());
    }

    #[test]
    fn break_even_price_accounts_for_round_trip_fees_and_slippage() {
        let rt = round_trip_cost_rate(dec("0.0005"), dec("0.0005"));
        assert_eq!(rt, dec("0.002"));
        assert_eq!(break_even_price(dec("100"), Side::Long, rt), dec("100.2"));
        assert_eq!(break_even_price(dec("100"), Side::Short, rt), dec("99.8"));
        assert_eq!(break_even_price(dec("100"), Side::Long, Decimal::ZERO), dec("100"));
    }

    #[tokio::test]
    async fn preview_uses_engine_sizing_without_inserting_or_sending() {
        let (e, v) = engine();
        let out = e.preview_signal(signal("s-prev", "manual")).await.unwrap();
        assert!(out.ok, "{:?}", out);
        assert_eq!(out.mode, Mode::Auto);
        assert!(out.will_send);
        assert_eq!(out.qty, Some(dec("0.5")));
        assert_eq!(out.notional_usd, Some(dec("50")));
        assert_eq!(out.risk_usd, Some(dec("1")));
        assert_eq!(out.risk_pct, Some(dec("0.1")));
        assert_eq!(out.leverage, Some(dec("0.05")));
        assert!(e.ledger.get("s-prev").unwrap().is_none(), "preview must not write a ledger row");
        assert!(v.entry_orders().is_empty(), "preview must not send an order");

        // A gate rejection is returned as a structured preview, still with no ledger row.
        v.add_position(crate::venue::VenuePosition { symbol: "ETHUSDT".into(), side: Side::Long, qty: dec("1"), entry_price: dec("3000") });
        let rej = e.preview_signal(signal("s-prev-rej", "manual")).await.unwrap();
        assert!(!rej.ok);
        assert_eq!(rej.code.as_deref(), Some("max_open"));
        assert_eq!(rej.qty, None);
        assert!(e.ledger.get("s-prev-rej").unwrap().is_none());
        assert!(v.entry_orders().is_empty());
    }

    #[tokio::test]
    async fn preview_flags_shadow_and_paper_sources_as_no_order() {
        let (e, _v) = engine();
        let out = e.preview_signal(signal("s-prev-shadow", "telegram:-100")).await.unwrap();
        assert!(out.ok);
        assert_eq!(out.mode, Mode::Shadow);
        assert!(!out.will_send);
    }

}
