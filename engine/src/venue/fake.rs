//! Fake venue used by the engine test suite: it can fill, partially fill, time out
//! (with or without a fill on the exchange), reject entries, reject protection orders,
//! fail closes and disconnect. Dangerous bugs show up here before real money does.

use super::*;
use crate::risk::floor_to_step;
use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Clone, Debug)]
pub enum EntryMode {
    Fill,
    /// Fill `fraction` of the requested quantity (rounded down to step).
    Partial(Decimal),
    /// Request times out; if `fills` is true the order actually filled on the exchange.
    Timeout { fills: bool },
    /// Transport error; if `fills` is true the order actually filled on the exchange.
    Network { fills: bool },
    /// Limit order rests unfilled on the book (status NEW, zero executed).
    Resting,
    Reject(String),
}

pub struct FakeInner {
    pub rules: Rules,
    pub equity: Decimal,
    pub account_currency: String,
    pub positions: Vec<VenuePosition>,
    pub orders: HashMap<String, VenueOrder>,
    pub entry_orders: Vec<Order>,
    pub protection_attempts: Vec<Position>,
    pub protections: Vec<Position>,
    pub closed: Vec<String>,
    pub entry_mode: EntryMode,
    pub protection_error: Option<String>,
    pub protection_ambiguous: bool,
    pub stop_error: Option<String>,
    pub stop_ambiguous: bool,
    pub take_profit_error: Option<String>,
    pub protective_orders: Vec<ProtectiveOrder>,
    pub close_error: Option<String>,
    pub protection_calls: usize,
    pub close_calls: usize,
    pub account_error: Option<String>,
    pub rules_error: Option<String>,
    pub cancelled: Vec<String>,
    pub entry_delay_ms: u64,
    pub protection_symbols: HashMap<String, String>,
    pub user_trades: Vec<VenueUserTrade>,
    pub incomes: Vec<VenueIncome>,
}

pub struct FakeVenue {
    inner: Mutex<FakeInner>,
}

impl Default for FakeVenue {
    fn default() -> Self {
        Self::new()
    }
}

impl FakeVenue {
    pub fn new() -> Self {
        let rules = Rules {
            tradable: true,
            last_price: Decimal::from(100),
            spread_pct: Decimal::new(2, 2), // 0.02%
            step_size: Decimal::new(1, 3),   // 0.001
            min_qty: Decimal::new(1, 3),
            min_notional: Decimal::from(5),
            tick_size: Decimal::new(1, 2),
            max_leverage: Decimal::from(20),
            conversion_rate: Decimal::ONE,
            note: None,
            price_as_of_ms: None,
            last_candle_close_ms: None,
        };
        Self {
            inner: Mutex::new(FakeInner {
                rules,
                equity: Decimal::from(1000),
                account_currency: "USDT".into(),
                positions: Vec::new(),
                orders: HashMap::new(),
                entry_orders: Vec::new(),
                protection_attempts: Vec::new(),
                protections: Vec::new(),
                closed: Vec::new(),
                entry_mode: EntryMode::Fill,
                protection_error: None,
                protection_ambiguous: false,
                stop_error: None,
                stop_ambiguous: false,
                take_profit_error: None,
                protective_orders: Vec::new(),
                close_error: None,
                protection_calls: 0,
                close_calls: 0,
                account_error: None,
                rules_error: None,
                cancelled: Vec::new(),
                entry_delay_ms: 0,
                protection_symbols: HashMap::new(),
                user_trades: Vec::new(),
                incomes: Vec::new(),
            }),
        }
    }

    pub fn set_entry_mode(&self, mode: EntryMode) {
        self.inner.lock().unwrap().entry_mode = mode;
    }
    pub fn set_protection_error(&self, err: Option<String>) {
        self.inner.lock().unwrap().protection_error = err;
    }
    pub fn set_protection_ambiguous(&self, ambiguous: bool) {
        self.inner.lock().unwrap().protection_ambiguous = ambiguous;
    }
    pub fn set_close_error(&self, err: Option<String>) {
        self.inner.lock().unwrap().close_error = err;
    }
    pub fn set_stop_error(&self, err: Option<String>) {
        self.inner.lock().unwrap().stop_error = err;
    }
    pub fn set_stop_ambiguous(&self, ambiguous: bool) {
        self.inner.lock().unwrap().stop_ambiguous = ambiguous;
    }
    pub fn set_take_profit_error(&self, err: Option<String>) {
        self.inner.lock().unwrap().take_profit_error = err;
    }
    pub fn protective_orders(&self) -> Vec<ProtectiveOrder> {
        self.inner.lock().unwrap().protective_orders.clone()
    }
    pub fn set_user_trades(&self, rows: Vec<VenueUserTrade>) {
        self.inner.lock().unwrap().user_trades = rows;
    }
    pub fn set_incomes(&self, rows: Vec<VenueIncome>) {
        self.inner.lock().unwrap().incomes = rows;
    }
    pub fn set_entry_delay_ms(&self, ms: u64) {
        self.inner.lock().unwrap().entry_delay_ms = ms;
    }
    pub fn set_order_status(&self, client_id: &str, status: VenueOrderStatus, filled_qty: Decimal, avg_price: Decimal) {
        let mut g = self.inner.lock().unwrap();
        g.orders.insert(
            client_id.to_string(),
            VenueOrder { client_id: client_id.to_string(), order_id: client_id.to_string(), status, filled_qty, avg_price },
        );
    }
    pub fn remove_positions(&self, symbol: &str) {
        self.inner.lock().unwrap().positions.retain(|p| p.symbol != symbol);
    }
    pub fn cancelled(&self) -> Vec<String> {
        self.inner.lock().unwrap().cancelled.clone()
    }
    pub fn set_rules(&self, f: impl FnOnce(&mut Rules)) {
        f(&mut self.inner.lock().unwrap().rules);
    }
    pub fn set_equity(&self, equity: Decimal) {
        self.inner.lock().unwrap().equity = equity;
    }
    pub fn add_position(&self, p: VenuePosition) {
        self.inner.lock().unwrap().positions.push(p);
    }
    pub fn seed_order(&self, order: VenueOrder, position: Option<VenuePosition>) {
        let mut g = self.inner.lock().unwrap();
        g.orders.insert(order.client_id.clone(), order);
        if let Some(p) = position {
            g.positions.push(p);
        }
    }
    pub fn entry_orders(&self) -> Vec<Order> {
        self.inner.lock().unwrap().entry_orders.clone()
    }
    pub fn protections(&self) -> Vec<Position> {
        self.inner.lock().unwrap().protections.clone()
    }
    pub fn protection_attempts(&self) -> Vec<Position> {
        self.inner.lock().unwrap().protection_attempts.clone()
    }
    pub fn closed(&self) -> Vec<String> {
        self.inner.lock().unwrap().closed.clone()
    }
    pub fn protection_calls(&self) -> usize {
        self.inner.lock().unwrap().protection_calls
    }
    pub fn close_calls(&self) -> usize {
        self.inner.lock().unwrap().close_calls
    }
    pub fn positions(&self) -> Vec<VenuePosition> {
        self.inner.lock().unwrap().positions.clone()
    }
    pub fn order(&self, client_id: &str) -> Option<VenueOrder> {
        self.inner.lock().unwrap().orders.get(client_id).cloned()
    }

    fn apply_fill(inner: &mut FakeInner, symbol: &str, side: Side, qty: Decimal, price: Decimal) {
        // Net against opposite-side positions on the same symbol, otherwise add.
        if let Some(idx) = inner.positions.iter().position(|p| p.symbol == symbol && p.side == side.exit_side()) {
            let pos = &mut inner.positions[idx];
            if pos.qty > qty {
                pos.qty -= qty;
            } else {
                inner.positions.remove(idx);
            }
            return;
        }
        if let Some(pos) = inner.positions.iter_mut().find(|p| p.symbol == symbol && p.side == side) {
            let total = pos.qty + qty;
            pos.entry_price = (pos.entry_price * pos.qty + price * qty) / total;
            pos.qty = total;
            return;
        }
        inner.positions.push(VenuePosition { symbol: symbol.to_string(), side, qty, entry_price: price });
    }
}

#[async_trait]
impl Venue for FakeVenue {
    fn name(&self) -> &'static str {
        "fake"
    }

    async fn rules(&self, _symbol: &str) -> Result<Rules, VenueError> {
        let g = self.inner.lock().unwrap();
        if let Some(e) = &g.rules_error {
            return Err(VenueError::Rejected(e.clone()));
        }
        Ok(g.rules.clone())
    }

    async fn account(&self) -> Result<AccountSnapshot, VenueError> {
        let g = self.inner.lock().unwrap();
        if let Some(e) = &g.account_error {
            return Err(VenueError::Rejected(e.clone()));
        }
        let exposure: Decimal = g
            .positions
            .iter()
            .map(|p| p.qty * p.entry_price * g.rules.conversion_rate)
            .sum();
        Ok(AccountSnapshot {
            equity: g.equity,
            account_currency: g.account_currency.clone(),
            positions: g.positions.clone(),
            exposure_account: exposure,
        })
    }

    async fn place_entry(&self, order: &Order) -> Result<Fill, VenueError> {
        let delay = self.inner.lock().unwrap().entry_delay_ms;
        if delay > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        let mut g = self.inner.lock().unwrap();
        g.entry_orders.push(order.clone());
        let mode = g.entry_mode.clone();
        let price = g.rules.last_price;
        let step = g.rules.step_size;
        match mode {
            EntryMode::Fill => {
                g.orders.insert(
                    order.client_id.clone(),
                    VenueOrder {
                        client_id: order.client_id.clone(),
                        order_id: order.client_id.clone(),
                        status: VenueOrderStatus::Filled,
                        filled_qty: order.qty,
                        avg_price: price,
                    },
                );
                Self::apply_fill(&mut g, &order.symbol, order.side, order.qty, price);
                Ok(Fill { order_id: order.client_id.clone(), filled_qty: order.qty, avg_price: price, status: VenueOrderStatus::Filled })
            }
            EntryMode::Partial(frac) => {
                let filled = floor_to_step(order.qty * frac, step);
                let st = if filled > Decimal::ZERO { VenueOrderStatus::Filled } else { VenueOrderStatus::New };
                g.orders.insert(
                    order.client_id.clone(),
                    VenueOrder {
                        client_id: order.client_id.clone(),
                        order_id: order.client_id.clone(),
                        status: st,
                        filled_qty: filled,
                        avg_price: if filled > Decimal::ZERO { price } else { Decimal::ZERO },
                    },
                );
                if filled > Decimal::ZERO {
                    Self::apply_fill(&mut g, &order.symbol, order.side, filled, price);
                }
                Ok(Fill { order_id: order.client_id.clone(), filled_qty: filled, avg_price: price, status: st })
            }
            EntryMode::Timeout { fills } => {
                if fills {
                    g.orders.insert(
                        order.client_id.clone(),
                        VenueOrder {
                            client_id: order.client_id.clone(),
                            order_id: order.client_id.clone(),
                            status: VenueOrderStatus::Filled,
                            filled_qty: order.qty,
                            avg_price: price,
                        },
                    );
                    Self::apply_fill(&mut g, &order.symbol, order.side, order.qty, price);
                }
                Err(VenueError::Timeout("fake entry timeout".into()))
            }
            EntryMode::Network { fills } => {
                if fills {
                    g.orders.insert(
                        order.client_id.clone(),
                        VenueOrder {
                            client_id: order.client_id.clone(),
                            order_id: order.client_id.clone(),
                            status: VenueOrderStatus::Filled,
                            filled_qty: order.qty,
                            avg_price: price,
                        },
                    );
                    Self::apply_fill(&mut g, &order.symbol, order.side, order.qty, price);
                }
                Err(VenueError::Network("fake network reset".into()))
            }
            EntryMode::Resting => {
                g.orders.insert(
                    order.client_id.clone(),
                    VenueOrder {
                        client_id: order.client_id.clone(),
                        order_id: order.client_id.clone(),
                        status: VenueOrderStatus::New,
                        filled_qty: Decimal::ZERO,
                        avg_price: Decimal::ZERO,
                    },
                );
                Ok(Fill { order_id: order.client_id.clone(), filled_qty: Decimal::ZERO, avg_price: Decimal::ZERO, status: VenueOrderStatus::New })
            }
            EntryMode::Reject(msg) => {
                g.orders.insert(
                    order.client_id.clone(),
                    VenueOrder {
                        client_id: order.client_id.clone(),
                        order_id: order.client_id.clone(),
                        status: VenueOrderStatus::Rejected,
                        filled_qty: Decimal::ZERO,
                        avg_price: Decimal::ZERO,
                    },
                );
                Err(VenueError::Rejected(msg))
            }
        }
    }

    async fn place_protection(&self, pos: &Position) -> Result<(), VenueError> {
        let mut g = self.inner.lock().unwrap();
        g.protection_calls += 1;
        g.protection_attempts.push(pos.clone());
        if let Some(e) = &g.protection_error {
            if g.protection_ambiguous {
                return Err(VenueError::Network(e.clone()));
            }
            return Err(VenueError::ProtectionFailed(e.clone()));
        }
        g.protections.push(pos.clone());
        g.protection_symbols.insert(format!("{}-s", pos.client_id_base), pos.symbol.clone());
        g.protection_symbols.insert(format!("{}-t", pos.client_id_base), pos.symbol.clone());
        g.orders.insert(
            format!("{}-s", pos.client_id_base),
            VenueOrder {
                client_id: format!("{}-s", pos.client_id_base),
                order_id: format!("{}-s", pos.client_id_base),
                status: VenueOrderStatus::New,
                filled_qty: Decimal::ZERO,
                avg_price: Decimal::ZERO,
            },
        );
        if pos.take_profit.is_some() {
            g.orders.insert(
                format!("{}-t", pos.client_id_base),
                VenueOrder {
                    client_id: format!("{}-t", pos.client_id_base),
                    order_id: format!("{}-t", pos.client_id_base),
                    status: VenueOrderStatus::New,
                    filled_qty: Decimal::ZERO,
                    avg_price: Decimal::ZERO,
                },
            );
        }
        Ok(())
    }

    async fn place_stop(&self, order: &ProtectiveOrder) -> Result<(), VenueError> {
        let mut g = self.inner.lock().unwrap();
        if let Some(e) = &g.stop_error {
            if g.stop_ambiguous {
                return Err(VenueError::Network(e.clone()));
            }
            return Err(VenueError::ProtectionFailed(e.clone()));
        }
        g.protective_orders.push(order.clone());
        g.protection_symbols.insert(order.client_id.clone(), order.symbol.clone());
        g.orders.insert(
            order.client_id.clone(),
            VenueOrder {
                client_id: order.client_id.clone(),
                order_id: order.client_id.clone(),
                status: VenueOrderStatus::New,
                filled_qty: Decimal::ZERO,
                avg_price: Decimal::ZERO,
            },
        );
        Ok(())
    }

    async fn place_take_profit(&self, order: &ProtectiveOrder) -> Result<(), VenueError> {
        let mut g = self.inner.lock().unwrap();
        if let Some(e) = &g.take_profit_error {
            return Err(VenueError::ProtectionFailed(e.clone()));
        }
        g.protective_orders.push(order.clone());
        g.protection_symbols.insert(order.client_id.clone(), order.symbol.clone());
        g.orders.insert(
            order.client_id.clone(),
            VenueOrder {
                client_id: order.client_id.clone(),
                order_id: order.client_id.clone(),
                status: VenueOrderStatus::New,
                filled_qty: Decimal::ZERO,
                avg_price: Decimal::ZERO,
            },
        );
        Ok(())
    }

    async fn find_order(&self, client_id: &str) -> Result<Option<VenueOrder>, VenueError> {
        Ok(self.inner.lock().unwrap().orders.get(client_id).cloned())
    }

    async fn cancel_order(&self, client_id: &str) -> Result<(), VenueError> {
        let mut g = self.inner.lock().unwrap();
        if let Some(o) = g.orders.get_mut(client_id) {
            if !matches!(o.status, VenueOrderStatus::Filled | VenueOrderStatus::Canceled | VenueOrderStatus::Rejected | VenueOrderStatus::Expired) {
                o.status = VenueOrderStatus::Canceled;
                g.cancelled.push(client_id.to_string());
            }
        }
        Ok(())
    }

    async fn close_partial(&self, symbol: &str, side: Side, qty: Decimal) -> Result<Option<VenueOrder>, VenueError> {
        let mut g = self.inner.lock().unwrap();
        if let Some(e) = &g.close_error {
            return Err(VenueError::Rejected(e.clone()));
        }
        let Some(idx) = g.positions.iter().position(|p| p.symbol == symbol && p.side == side) else {
            return Err(VenueError::Rejected(format!("no open position on {symbol}")));
        };
        let pos_qty = g.positions[idx].qty;
        if qty <= Decimal::ZERO || qty > pos_qty {
            return Err(VenueError::Rejected(format!("partial close qty {qty} exceeds position {pos_qty}")));
        }
        if qty == pos_qty {
            g.positions.remove(idx);
        } else {
            g.positions[idx].qty -= qty;
        }
        g.closed.push(format!("{symbol}:{qty}"));
        let cid = format!("fake-part-{symbol}-{}", g.closed.len());
        let order = VenueOrder {
            client_id: cid.clone(),
            order_id: cid.clone(),
            status: VenueOrderStatus::Filled,
            filled_qty: qty,
            avg_price: g.rules.last_price,
        };
        g.orders.insert(cid, order.clone());
        Ok(Some(order))
    }

async fn user_trades(&self, _symbol: &str, since_ms: i64) -> Result<Vec<VenueUserTrade>, VenueError> {
        let g = self.inner.lock().unwrap();
        Ok(g.user_trades.iter().filter(|f| f.ts >= since_ms).cloned().collect())
    }
    async fn income(&self, _symbol: &str, since_ms: i64) -> Result<Vec<VenueIncome>, VenueError> {
        let g = self.inner.lock().unwrap();
        Ok(g.incomes.iter().filter(|i| i.ts >= since_ms).cloned().collect())
    }
    async fn close(&self, symbol: &str) -> Result<Option<VenueOrder>, VenueError> {
        let mut g = self.inner.lock().unwrap();
        g.close_calls += 1;
        if let Some(e) = &g.close_error {
            // Failed close leaves the position AND its protective orders untouched.
            return Err(VenueError::Rejected(e.clone()));
        }
        let qty: Decimal = g.positions.iter().filter(|p| p.symbol == symbol).map(|p| p.qty).sum();
        let cid = format!("fake-close-{symbol}-{}", g.close_calls);
        g.closed.push(symbol.to_string());
        g.positions.retain(|p| p.symbol != symbol);
        let result = if qty > Decimal::ZERO {
            let order = VenueOrder {
                client_id: cid.clone(),
                order_id: cid.clone(),
                status: VenueOrderStatus::Filled,
                filled_qty: qty,
                avg_price: g.rules.last_price,
            };
            g.orders.insert(cid, order.clone());
            Some(order)
        } else {
            None
        };
        // A successful close cancels the now-orphaned protection orders.
        let ids: Vec<String> = g
            .protection_symbols
            .iter()
            .filter(|(_, sym)| sym.as_str() == symbol)
            .map(|(cid, _)| cid.clone())
            .collect();
        for cid in ids {
            if let Some(o) = g.orders.get_mut(&cid) {
                if !matches!(o.status, VenueOrderStatus::Filled | VenueOrderStatus::Canceled | VenueOrderStatus::Rejected | VenueOrderStatus::Expired) {
                    o.status = VenueOrderStatus::Canceled;
                    g.cancelled.push(cid);
                }
            }
        }
        Ok(result)
    }
}
