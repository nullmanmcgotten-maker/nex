//! NEXUS trading engine library: contracts, risk gate, ledger, executor, reconciler,
//! venue adapters and a WebSocket candle stream.

pub mod api;
pub mod config;
pub mod executor;
pub mod ledger;
pub mod limits;
pub mod market;
pub mod modes;
pub mod reconcile;
pub mod risk;
pub mod signal;
pub mod venue;
