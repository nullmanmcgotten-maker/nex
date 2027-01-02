//! SQLite ledger: one row per trade, an audit row for every state change.
//! All writes are committed before any network call is made (write-ahead SENDING).

use crate::modes::Mode;
use crate::signal::Signal;
use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Result as SqlResult};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::str::FromStr;
use std::sync::Mutex;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TradeStatus {
    Received,
    Approved,
    Rejected,
    Sending,
    Unknown,
    Filled,
    Protected,
    Tp1Done,
    Tp2Done,
    Closed,
    Failed,
    Shadow,
    Paper,
}

impl TradeStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            TradeStatus::Received => "RECEIVED",
            TradeStatus::Approved => "APPROVED",
            TradeStatus::Rejected => "REJECTED",
            TradeStatus::Sending => "SENDING",
            TradeStatus::Unknown => "UNKNOWN",
            TradeStatus::Filled => "FILLED",
            TradeStatus::Protected => "PROTECTED",
            TradeStatus::Tp1Done => "TP1_DONE",
            TradeStatus::Tp2Done => "TP2_DONE",
            TradeStatus::Closed => "CLOSED",
            TradeStatus::Failed => "FAILED",
            TradeStatus::Shadow => "SHADOW",
            TradeStatus::Paper => "PAPER",
        }
    }
    pub fn parse(s: &str) -> Option<TradeStatus> {
        match s {
            "RECEIVED" => Some(TradeStatus::Received),
            "APPROVED" => Some(TradeStatus::Approved),
            "REJECTED" => Some(TradeStatus::Rejected),
            "SENDING" => Some(TradeStatus::Sending),
            "UNKNOWN" => Some(TradeStatus::Unknown),
            "FILLED" => Some(TradeStatus::Filled),
            "PROTECTED" => Some(TradeStatus::Protected),
            "TP1_DONE" => Some(TradeStatus::Tp1Done),
            "TP2_DONE" => Some(TradeStatus::Tp2Done),
            "CLOSED" => Some(TradeStatus::Closed),
            "FAILED" => Some(TradeStatus::Failed),
            "SHADOW" => Some(TradeStatus::Shadow),
            "PAPER" => Some(TradeStatus::Paper),
            _ => None,
        }
    }
}

fn opt_dec(s: Option<String>) -> Option<Decimal> {
    s.and_then(|v| Decimal::from_str(&v).ok())
}

fn ex_split() -> Vec<u32> { vec![40, 30, 30] }
fn ex_mode() -> String { "atr".into() }
fn ex_mult() -> Decimal { Decimal::new(15, 1) }

/// Persistent state for tiered exits (TP1 40%, TP2 30%, trailing runner 30%).
/// Stored as one JSON column so old ledgers migrate with a single ALTER TABLE.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ExitState {
    #[serde(default)]
    pub trail: bool,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub tp1: Option<Decimal>,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub tp2: Option<Decimal>,
    #[serde(default = "ex_split")]
    pub split: Vec<u32>,
    #[serde(default = "ex_mode")]
    pub trail_mode: String,
    #[serde(default = "ex_mult", with = "crate::signal::dec_str")]
    pub trail_atr_mult: Decimal,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub trail_atr: Option<Decimal>,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub trail_pct: Option<Decimal>,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub trail_swing_step: Option<Decimal>,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub tp1_qty: Option<Decimal>,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub tp2_qty: Option<Decimal>,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub runner_qty: Option<Decimal>,
    #[serde(default)]
    pub parts_merged: bool,
    #[serde(default)]
    pub tp1_filled_at: Option<i64>,
    #[serde(default)]
    pub tp2_filled_at: Option<i64>,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub tp1_exit_price: Option<Decimal>,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub tp2_exit_price: Option<Decimal>,
    /// Base used for the current stop/target client ids. A new base is allocated
    /// after a manual partial close so cancelled Binance algo ids are never reused.
    #[serde(default)]
    pub protection_base: Option<String>,
    /// True while a protection placement is unconfirmed. Retries must reuse the
    /// same ids; only a confirmed partial close starts a new generation.
    #[serde(default)]
    pub protection_pending: bool,
    #[serde(default)]
    pub stop_client_id: Option<String>,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub stop_qty: Option<Decimal>,
    #[serde(default)]
    pub stop_seq: u32,
    #[serde(default)]
    pub orphan_stops: Vec<String>,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub initial_stop: Option<Decimal>,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub high_watermark: Option<Decimal>,
    #[serde(default, with = "crate::signal::dec_opt_str")]
    pub low_watermark: Option<Decimal>,
}

impl Default for ExitState {
    fn default() -> Self {
        Self {
            trail: false,
            tp1: None,
            tp2: None,
            split: ex_split(),
            trail_mode: ex_mode(),
            trail_atr_mult: ex_mult(),
            trail_atr: None,
            trail_pct: None,
            trail_swing_step: None,
            tp1_qty: None,
            tp2_qty: None,
            runner_qty: None,
            parts_merged: false,
            tp1_filled_at: None,
            tp2_filled_at: None,
            tp1_exit_price: None,
            tp2_exit_price: None,
            protection_base: None,
            protection_pending: false,
            stop_client_id: None,
            stop_qty: None,
            stop_seq: 0,
            orphan_stops: Vec::new(),
            initial_stop: None,
            high_watermark: None,
            low_watermark: None,
        }
    }
}

impl ExitState {
    pub fn from_signal(s: &Signal) -> Self {
        let mut e = ExitState::default();
        e.trail = s.trail;
        e.tp1 = s.tp1;
        e.tp2 = s.tp2;
        e.split = s.split.clone();
        e.trail_mode = s.trail_mode.clone();
        e.trail_atr_mult = s.trail_atr_mult;
        e.trail_atr = s.trail_atr;
        e.trail_pct = s.trail_pct;
        e.trail_swing_step = s.trail_swing_step;
        e.initial_stop = Some(s.stop);
        e
    }
}

fn encode_exit(e: &ExitState) -> String {
    serde_json::to_string(e).unwrap_or_else(|_| "{}".into())
}

fn decode_exit(raw: Option<String>) -> ExitState {
    raw.and_then(|s| serde_json::from_str::<ExitState>(&s).ok()).unwrap_or_default()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FillRow {
    pub id: i64,
    pub trade_id: String,
    pub order_id: String,
    pub kind: String,
    #[serde(with = "crate::signal::dec_str")]
    pub price: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub qty: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub fee: Decimal,
    #[serde(with = "crate::signal::dec_str")]
    pub funding: Decimal,
    pub ts: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Trade {
    pub id: String,
    pub source: String,
    pub venue: String,
    pub symbol: String,
    pub side: crate::signal::Side,
    pub entry_type: String,
    #[serde(with = "crate::signal::dec_opt_str")]
    pub entry_price: Option<Decimal>,
    #[serde(with = "crate::signal::dec_str")]
    pub stop: Decimal,
    #[serde(with = "crate::signal::dec_opt_str")]
    pub take_profit: Option<Decimal>,
    #[serde(with = "crate::signal::dec_str")]
    pub qty: Decimal,
    pub status: TradeStatus,
    pub mode: Mode,
    pub reason: Option<String>,
    pub client_id_base: String,
    #[serde(with = "crate::signal::dec_opt_str")]
    pub filled_qty: Option<Decimal>,
    #[serde(with = "crate::signal::dec_opt_str")]
    pub avg_fill_price: Option<Decimal>,
    #[serde(with = "crate::signal::dec_opt_str")]
    pub exit_price: Option<Decimal>,
    #[serde(with = "crate::signal::dec_opt_str")]
    pub realized_pnl: Option<Decimal>,
    pub created_at: i64,
    pub updated_at: i64,
    pub candle_close_at: Option<i64>,
    pub signal_at: i64,
    pub order_sent_at: Option<i64>,
    pub fill_at: Option<i64>,
    pub closed_at: Option<i64>,
    pub expires_at: i64,
    #[serde(default)]
    pub exit: ExitState,
}

impl Trade {
    pub fn entry_client_id(&self) -> String {
        format!("{}-e", self.client_id_base)
    }
    pub fn protection_base(&self) -> String {
        self.exit.protection_base.clone().unwrap_or_else(|| self.client_id_base.clone())
    }
    pub fn stop_client_id(&self) -> String {
        self.exit
            .stop_client_id
            .clone()
            .unwrap_or_else(|| format!("{}-s", self.protection_base()))
    }
    pub fn tp_client_id(&self) -> String {
        format!("{}-t", self.protection_base())
    }
    pub fn tp1_client_id(&self) -> String {
        format!("{}-p1", self.protection_base())
    }
    pub fn tp2_client_id(&self) -> String {
        format!("{}-p2", self.protection_base())
    }
    pub fn is_tiered(&self) -> bool {
        self.exit.trail
    }
    pub fn is_open(&self) -> bool {
        matches!(
            self.status,
            TradeStatus::Filled
                | TradeStatus::Protected
                | TradeStatus::Tp1Done
                | TradeStatus::Tp2Done
        )
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuditRow {
    pub id: i64,
    pub trade_id: String,
    pub ts: i64,
    pub from_status: Option<String>,
    pub to_status: String,
    pub reason: Option<String>,
}

const TRADE_COLS: &str = "id, source, venue, symbol, side, entry_type, entry_price, stop, take_profit, qty, status, mode, reason, client_id_base, filled_qty, avg_fill_price, exit_price, realized_pnl, created_at, updated_at, candle_close_at, signal_at, order_sent_at, fill_at, closed_at, expires_at, exit_state";

fn row_to_trade(row: &rusqlite::Row<'_>) -> SqlResult<Trade> {
    let side_s: String = row.get(4)?;
    let status_s: String = row.get(10)?;
    let mode_s: String = row.get(11)?;
    let side = crate::signal::Side::parse(&side_s)
        .ok_or_else(|| rusqlite::Error::InvalidColumnType(4, "side".into(), rusqlite::types::Type::Text))?;
    let status = TradeStatus::parse(&status_s)
        .ok_or_else(|| rusqlite::Error::InvalidColumnType(10, "status".into(), rusqlite::types::Type::Text))?;
    let mode = Mode::parse(&mode_s)
        .ok_or_else(|| rusqlite::Error::InvalidColumnType(11, "mode".into(), rusqlite::types::Type::Text))?;
    let stop_s: String = row.get(7)?;
    let qty_s: String = row.get(9)?;
    Ok(Trade {
        id: row.get(0)?,
        source: row.get(1)?,
        venue: row.get(2)?,
        symbol: row.get(3)?,
        side,
        entry_type: row.get(5)?,
        entry_price: opt_dec(row.get(6)?),
        stop: Decimal::from_str(&stop_s).unwrap_or_default(),
        take_profit: opt_dec(row.get(8)?),
        qty: Decimal::from_str(&qty_s).unwrap_or_default(),
        status,
        mode,
        reason: row.get(12)?,
        client_id_base: row.get(13)?,
        filled_qty: opt_dec(row.get(14)?),
        avg_fill_price: opt_dec(row.get(15)?),
        exit_price: opt_dec(row.get(16)?),
        realized_pnl: opt_dec(row.get(17)?),
        created_at: row.get(18)?,
        updated_at: row.get(19)?,
        candle_close_at: row.get(20)?,
        signal_at: row.get(21)?,
        order_sent_at: row.get(22)?,
        fill_at: row.get(23)?,
        closed_at: row.get(24)?,
        expires_at: row.get(25)?,
        exit: decode_exit(row.get(26)?),
    })
}

fn ds(d: Decimal) -> String {
    d.normalize().to_string()
}

fn allowed_field(col: &str) -> bool {
    matches!(
        col,
        "qty" | "filled_qty" | "avg_fill_price" | "exit_price" | "realized_pnl" | "stop"
            | "order_sent_at" | "fill_at" | "closed_at" | "reason" | "client_id_base" | "mode"
            | "expires_at" | "exit_state"
    )
}

pub struct Ledger {
    conn: Mutex<Connection>,
}

impl Ledger {
    pub fn open(path: &Path) -> SqlResult<Self> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                let _ = std::fs::create_dir_all(parent);
            }
        }
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> SqlResult<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> SqlResult<Self> {
        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            CREATE TABLE IF NOT EXISTS trades (
              id TEXT PRIMARY KEY,
              source TEXT NOT NULL,
              venue TEXT NOT NULL,
              symbol TEXT NOT NULL,
              side TEXT NOT NULL,
              entry_type TEXT NOT NULL,
              entry_price TEXT,
              stop TEXT NOT NULL,
              take_profit TEXT,
              qty TEXT NOT NULL DEFAULT '0',
              status TEXT NOT NULL,
              mode TEXT NOT NULL,
              reason TEXT,
              client_id_base TEXT NOT NULL,
              filled_qty TEXT,
              avg_fill_price TEXT,
              exit_price TEXT,
              realized_pnl TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              candle_close_at INTEGER,
              signal_at INTEGER NOT NULL,
              order_sent_at INTEGER,
              fill_at INTEGER,
              closed_at INTEGER,
              expires_at INTEGER NOT NULL,
              exit_state TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_trades_status ON trades(status);
            CREATE INDEX IF NOT EXISTS idx_trades_source ON trades(source);
            CREATE TABLE IF NOT EXISTS audit (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              trade_id TEXT NOT NULL,
              ts INTEGER NOT NULL,
              from_status TEXT,
              to_status TEXT NOT NULL,
              reason TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_audit_trade ON audit(trade_id);
            CREATE TABLE IF NOT EXISTS meta (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS source_modes (
              source TEXT PRIMARY KEY,
              mode TEXT NOT NULL,
              updated_at INTEGER NOT NULL,
              reason TEXT
            );
            CREATE TABLE IF NOT EXISTS fills (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              trade_id TEXT NOT NULL,
              order_id TEXT NOT NULL,
              kind TEXT NOT NULL,
              price TEXT NOT NULL,
              qty TEXT NOT NULL,
              fee TEXT NOT NULL DEFAULT '0',
              funding TEXT NOT NULL DEFAULT '0',
              ts INTEGER NOT NULL,
              UNIQUE(trade_id, order_id, kind, ts)
            );
            CREATE INDEX IF NOT EXISTS idx_fills_trade ON fills(trade_id);
            "#,
        )?;
        // Migrate older ledgers that predate Phase 4 tiered exits.
        let has_exit_col: bool = {
            let mut stmt = conn.prepare("PRAGMA table_info(trades)")?;
            let mut rows = stmt.query([])?;
            let mut found = false;
            while let Some(r) = rows.next()? {
                let name: String = r.get(1)?;
                if name == "exit_state" {
                    found = true;
                    break;
                }
            }
            found
        };
        if !has_exit_col {
            conn.execute("ALTER TABLE trades ADD COLUMN exit_state TEXT", [])?;
        }
        Ok(Self { conn: Mutex::new(conn) })
    }

    /// Insert a RECEIVED trade. Returns false when the signal id already exists (dedupe).
    pub fn insert_received(
        &self,
        s: &Signal,
        mode: Mode,
        client_base: &str,
        now: i64,
    ) -> SqlResult<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let (etype, eprice) = match &s.entry {
            crate::signal::Entry::Market => ("market", None),
            crate::signal::Entry::Limit { price } => ("limit", Some(ds(*price))),
        };
        let exit_json = encode_exit(&ExitState::from_signal(s));
        let n = tx.execute(
            "INSERT OR IGNORE INTO trades (id, source, venue, symbol, side, entry_type, entry_price, stop, take_profit, qty, status, mode, reason, client_id_base, created_at, updated_at, candle_close_at, signal_at, expires_at, exit_state)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '0', 'RECEIVED', ?10, 'signal received', ?11, ?12, ?13, ?14, ?13, ?15, ?16)",
            params![
                s.id,
                s.source,
                s.venue,
                s.symbol,
                s.side.as_str(),
                etype,
                eprice,
                ds(s.stop),
                s.take_profit.map(ds),
                mode.as_str(),
                client_base,
                s.created_at,
                now,
                s.candle_close_at,
                s.expires_at,
                exit_json
            ],
        )?;
        if n == 1 {
            tx.execute(
                "INSERT INTO audit (trade_id, ts, from_status, to_status, reason) VALUES (?1, ?2, NULL, 'RECEIVED', 'signal received')",
                params![s.id, now],
            )?;
            tx.commit()?;
            Ok(true)
        } else {
            tx.commit()?;
            Ok(false)
        }
    }

    pub fn get(&self, id: &str) -> SqlResult<Option<Trade>> {
        let conn = self.conn.lock().unwrap();
        let sql = format!("SELECT {TRADE_COLS} FROM trades WHERE id = ?1");
        conn.query_row(&sql, params![id], row_to_trade).optional()
    }

    pub fn list(&self) -> SqlResult<Vec<Trade>> {
        let conn = self.conn.lock().unwrap();
        let sql = format!("SELECT {TRADE_COLS} FROM trades ORDER BY created_at ASC, id ASC");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], row_to_trade)?;
        rows.collect()
    }

    pub fn by_status(&self, statuses: &[TradeStatus]) -> SqlResult<Vec<Trade>> {
        if statuses.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().unwrap();
        let placeholders = statuses.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let sql = format!(
            "SELECT {TRADE_COLS} FROM trades WHERE status IN ({placeholders}) ORDER BY created_at ASC, id ASC"
        );
        let vals: Vec<Value> = statuses.iter().map(|s| Value::Text(s.as_str().to_string())).collect();
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(vals), row_to_trade)?;
        rows.collect()
    }

    /// Atomic status transition with audit row. Returns false if the current status is not in `expected`.
    pub fn transition(
        &self,
        id: &str,
        expected: &[TradeStatus],
        to: TradeStatus,
        reason: Option<&str>,
        now: i64,
        fields: &[(&str, Option<String>)],
    ) -> SqlResult<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let cur: Option<String> = tx
            .query_row("SELECT status FROM trades WHERE id = ?1", params![id], |r| r.get(0))
            .optional()?;
        let Some(cur) = cur else { return Ok(false) };
        if !expected.is_empty() && !expected.iter().any(|s| s.as_str() == cur) {
            return Ok(false);
        }
        let mut sets: Vec<String> = vec![
            "status = ?".into(),
            "updated_at = ?".into(),
            "reason = COALESCE(?, reason)".into(),
        ];
        let mut vals: Vec<Value> = vec![
            Value::Text(to.as_str().to_string()),
            Value::Integer(now),
            reason.map(|r| Value::Text(r.to_string())).unwrap_or(Value::Null),
        ];
        for (col, val) in fields {
            if !allowed_field(col) {
                return Err(rusqlite::Error::InvalidParameterName(format!("disallowed column {col}")));
            }
            sets.push(format!("{col} = ?"));
            vals.push(val.clone().map(Value::Text).unwrap_or(Value::Null));
        }
        vals.push(Value::Text(id.to_string()));
        vals.push(Value::Text(cur.clone()));
        let sql = format!(
            "UPDATE trades SET {} WHERE id = ? AND status = ?",
            sets.join(", ")
        );
        let n = tx.execute(&sql, params_from_iter(vals))?;
        if n != 1 {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO audit (trade_id, ts, from_status, to_status, reason) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, now, cur, to.as_str(), reason],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// Patch non-status fields (used for storing the approved quantity while awaiting approval).
    pub fn patch(&self, id: &str, fields: &[(&str, Option<String>)], now: i64) -> SqlResult<()> {
        if fields.is_empty() {
            return Ok(());
        }
        let mut sets: Vec<String> = vec!["updated_at = ?".into()];
        let mut vals: Vec<Value> = vec![Value::Integer(now)];
        for (col, val) in fields {
            if !allowed_field(col) {
                return Err(rusqlite::Error::InvalidParameterName(format!("disallowed column {col}")));
            }
            sets.push(format!("{col} = ?"));
            vals.push(val.clone().map(Value::Text).unwrap_or(Value::Null));
        }
        vals.push(Value::Text(id.to_string()));
        let conn = self.conn.lock().unwrap();
        conn.execute(
            &format!("UPDATE trades SET {} WHERE id = ?", sets.join(", ")),
            params_from_iter(vals),
        )?;
        Ok(())
    }

    pub fn audit_for(&self, trade_id: &str) -> SqlResult<Vec<AuditRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, trade_id, ts, from_status, to_status, reason FROM audit WHERE trade_id = ?1 ORDER BY id ASC",
        )?;
        let rows = stmt.query_map(params![trade_id], |r| {
            Ok(AuditRow {
                id: r.get(0)?,
                trade_id: r.get(1)?,
                ts: r.get(2)?,
                from_status: r.get(3)?,
                to_status: r.get(4)?,
                reason: r.get(5)?,
            })
        })?;
        rows.collect()
    }

    pub fn recent_audit(&self, limit: usize) -> SqlResult<Vec<AuditRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, trade_id, ts, from_status, to_status, reason FROM audit ORDER BY id DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| {
            Ok(AuditRow {
                id: r.get(0)?,
                trade_id: r.get(1)?,
                ts: r.get(2)?,
                from_status: r.get(3)?,
                to_status: r.get(4)?,
                reason: r.get(5)?,
            })
        })?;
        rows.collect()
    }

    /// Record an execution/fee/funding row. Duplicate (trade_id, order_id, kind, ts)
    /// rows are ignored so repeated userTrades/income syncs are idempotent.
    pub fn record_fill(
        &self,
        trade_id: &str,
        order_id: &str,
        kind: &str,
        price: Decimal,
        qty: Decimal,
        fee: Decimal,
        funding: Decimal,
        ts: i64,
    ) -> SqlResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO fills (trade_id, order_id, kind, price, qty, fee, funding, ts) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![trade_id, order_id, kind, ds(price), ds(qty), ds(fee), ds(funding), ts],
        )?;
        Ok(())
    }

    pub fn fills_for(&self, trade_id: &str) -> SqlResult<Vec<FillRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, trade_id, order_id, kind, price, qty, fee, funding, ts FROM fills WHERE trade_id = ?1 ORDER BY ts ASC, id ASC",
        )?;
        let rows = stmt.query_map(params![trade_id], |r| {
            Ok(FillRow {
                id: r.get(0)?,
                trade_id: r.get(1)?,
                order_id: r.get(2)?,
                kind: r.get(3)?,
                price: Decimal::from_str(&r.get::<_, String>(4)?).unwrap_or_default(),
                qty: Decimal::from_str(&r.get::<_, String>(5)?).unwrap_or_default(),
                fee: Decimal::from_str(&r.get::<_, String>(6)?).unwrap_or_default(),
                funding: Decimal::from_str(&r.get::<_, String>(7)?).unwrap_or_default(),
                ts: r.get(8)?,
            })
        })?;
        rows.collect()
    }

    pub fn recent_fills(&self, limit: usize) -> SqlResult<Vec<FillRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, trade_id, order_id, kind, price, qty, fee, funding, ts FROM fills ORDER BY ts DESC, id DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| {
            Ok(FillRow {
                id: r.get(0)?,
                trade_id: r.get(1)?,
                order_id: r.get(2)?,
                kind: r.get(3)?,
                price: Decimal::from_str(&r.get::<_, String>(4)?).unwrap_or_default(),
                qty: Decimal::from_str(&r.get::<_, String>(5)?).unwrap_or_default(),
                fee: Decimal::from_str(&r.get::<_, String>(6)?).unwrap_or_default(),
                funding: Decimal::from_str(&r.get::<_, String>(7)?).unwrap_or_default(),
                ts: r.get(8)?,
            })
        })?;
        rows.collect()
    }

    pub fn meta_get(&self, key: &str) -> SqlResult<Option<String>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| r.get(0)).optional()
    }

    pub fn meta_set(&self, key: &str, value: &str) -> SqlResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn mode_get(&self, source: &str) -> SqlResult<Option<Mode>> {
        let conn = self.conn.lock().unwrap();
        let s: Option<String> = conn
            .query_row("SELECT mode FROM source_modes WHERE source = ?1", params![source], |r| r.get(0))
            .optional()?;
        Ok(s.and_then(|v| Mode::parse(&v)))
    }

    pub fn mode_set(&self, source: &str, mode: Mode, reason: &str, now: i64) -> SqlResult<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO source_modes (source, mode, updated_at, reason) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(source) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at, reason = excluded.reason",
            params![source, mode.as_str(), now, reason],
        )?;
        Ok(())
    }

    pub fn all_modes(&self) -> SqlResult<Vec<(String, Mode, i64, Option<String>)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT source, mode, updated_at, reason FROM source_modes ORDER BY source")?;
        let rows = stmt.query_map([], |r| {
            let source: String = r.get(0)?;
            let mode: String = r.get(1)?;
            let updated_at: i64 = r.get(2)?;
            let reason: Option<String> = r.get(3)?;
            Ok((source, Mode::parse(&mode).unwrap_or(Mode::Shadow), updated_at, reason))
        })?;
        rows.collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signal::{dec, Entry, Side, Signal};

    fn sig(id: &str) -> Signal {
        Signal {
            id: id.into(),
            source: "manual".into(),
            venue: "binance-perp".into(),
            symbol: "BTCUSDT".into(),
            side: Side::Long,
            entry: Entry::Market,
            stop: dec("98"),
            take_profit: Some(dec("105")),
            created_at: 1000,
            expires_at: 2000,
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

    #[test]
    fn write_ahead_dedupe_and_audit() {
        let l = Ledger::open_in_memory().unwrap();
        assert!(l.insert_received(&sig("s1"), Mode::Auto, "base1", 1500).unwrap());
        // resend of the same signal id is ignored
        assert!(!l.insert_received(&sig("s1"), Mode::Auto, "base1", 1501).unwrap());
        let t = l.get("s1").unwrap().unwrap();
        assert_eq!(t.status, TradeStatus::Received);
        assert_eq!(t.stop, dec("98"));
        assert_eq!(t.entry_client_id(), "base1-e");

        assert!(l
            .transition("s1", &[TradeStatus::Received], TradeStatus::Approved, Some("ok"), 1600, &[("qty", Some("1.5".into()))])
            .unwrap());
        assert!(l
            .transition("s1", &[TradeStatus::Approved], TradeStatus::Sending, Some("sent"), 1601, &[("order_sent_at", Some("1601".into()))])
            .unwrap());
        // wrong expected status does nothing
        assert!(!l
            .transition("s1", &[TradeStatus::Approved], TradeStatus::Filled, Some("bad"), 1602, &[])
            .unwrap());
        let t = l.get("s1").unwrap().unwrap();
        assert_eq!(t.status, TradeStatus::Sending);
        assert_eq!(t.qty, dec("1.5"));
        assert_eq!(t.order_sent_at, Some(1601));

        let audit = l.audit_for("s1").unwrap();
        let statuses: Vec<_> = audit.iter().map(|a| a.to_status.as_str()).collect();
        assert_eq!(statuses, vec!["RECEIVED", "APPROVED", "SENDING"]);
        assert_eq!(audit[1].from_status.as_deref(), Some("RECEIVED"));
    }

    #[test]
    fn disallowed_columns_are_refused() {
        let l = Ledger::open_in_memory().unwrap();
        l.insert_received(&sig("s2"), Mode::Auto, "base", 1).unwrap();
        let res = l.patch("s2", &[("status; DROP TABLE trades", Some("X".into()))], 2);
        assert!(res.is_err());
        assert!(l.get("s2").unwrap().is_some());
    }

    #[test]
    fn meta_and_modes_persist() {
        let l = Ledger::open_in_memory().unwrap();
        l.meta_set("halted", "1").unwrap();
        assert_eq!(l.meta_get("halted").unwrap().as_deref(), Some("1"));
        l.mode_set("telegram:-1", Mode::Shadow, "init", 10).unwrap();
        assert_eq!(l.mode_get("telegram:-1").unwrap(), Some(Mode::Shadow));
        l.mode_set("telegram:-1", Mode::Paper, "promoted", 20).unwrap();
        assert_eq!(l.mode_get("telegram:-1").unwrap(), Some(Mode::Paper));
        assert_eq!(l.all_modes().unwrap().len(), 1);
    }
}
