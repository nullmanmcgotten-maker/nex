//! NEXUS engine binary. Loads config, opens the SQLite ledger, runs startup reconciliation,
//! starts the reconciler and risk watcher on separate timers, optionally streams candles over
//! WebSocket, and serves HTTP on 127.0.0.1 only.

use nexus_engine::config::EngineConfig;
use nexus_engine::executor::Engine;
use nexus_engine::ledger::Ledger;
use nexus_engine::market::{self, CandleStore};
use nexus_engine::venue::binance::BinanceVenue;
use nexus_engine::venue::fake::FakeVenue;
use nexus_engine::venue::oanda::OandaVenue;
use nexus_engine::venue::Venue;
use nexus_engine::api;
use rust_decimal::prelude::ToPrimitive;
use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// 32 random bytes from the operating system CSPRNG (`getrandom` / getrandom(2)).
fn generate_secret_hex() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("secure random generator failed: {e}"))?;
    Ok(hex::encode(bytes))
}

/// Load or create the two independent credentials:
///   keys.engineSecret  — status/kill/modes/apprends and non-manual signals
///   keys.manualSecret  — ONLY manual tickets (`source: "manual"`), so possession of the
///                        general engine secret cannot bypass Approve-each as a manual order.
/// Generated values come from the system CSPRNG and are written with mode 0600.
fn load_or_create_secrets(data_dir: &Path) -> Result<(String, String), String> {
    let env_engine = std::env::var("NEXUS_ENGINE_SECRET").ok().filter(|s| !s.trim().is_empty());
    let env_manual = std::env::var("NEXUS_MANUAL_SECRET").ok().filter(|s| !s.trim().is_empty());
    if let (Some(e), Some(m)) = (env_engine.clone(), env_manual.clone()) {
        return Ok((e, m));
    }
    let _ = std::fs::create_dir_all(data_dir);
    let path = data_dir.join("secrets.json");
    let mut root: serde_json::Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| serde_json::json!({ "version": 1, "keys": {} }));
    let existing_engine = root
        .get("keys")
        .and_then(|k| k.get("engineSecret"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string());
    let existing_manual = root
        .get("keys")
        .and_then(|k| k.get("manualSecret"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string());

    let mut dirty = false;
    let engine = match env_engine.clone() {
        Some(s) => s,
        None => match existing_engine {
            Some(s) => s,
            None => {
                let s = generate_secret_hex()?;
                dirty = true;
                s
            }
        },
    };
    let manual = match env_manual.clone() {
        Some(s) => s,
        None => match existing_manual {
            Some(s) => s,
            None => {
                let s = generate_secret_hex()?;
                dirty = true;
                s
            }
        },
    };
    if dirty {
        if !root.get("keys").map(|k| k.is_object()).unwrap_or(false) {
            root["keys"] = serde_json::json!({});
        }
        if env_engine.is_none() || root.get("keys").and_then(|k| k.get("engineSecret")).is_none() {
            root["keys"]["engineSecret"] = serde_json::Value::String(engine.clone());
        }
        if env_manual.is_none() || root.get("keys").and_then(|k| k.get("manualSecret")).is_none() {
            root["keys"]["manualSecret"] = serde_json::Value::String(manual.clone());
        }
        let text = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
        std::fs::write(&path, text).map_err(|e| format!("write {}: {e}", path.display()))?;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        tracing::info!(path = %path.display(), "generated engine/manual secrets in data/secrets.json (mode 0600)");
    }
    Ok((engine, manual))
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    if let Err(e) = run().await {
        eprintln!("nexus-engine: fatal: {e}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let data_dir = PathBuf::from(std::env::var("NEXUS_DATA").unwrap_or_else(|_| "data".into()));
    let cfg_path = std::env::var("NEXUS_ENGINE_CONFIG").unwrap_or_else(|_| "data/engine/config.json".into());
    let mut cfg = EngineConfig::load(Path::new(&cfg_path))?;
    // Canonical venue names.
    cfg.venue = match cfg.venue.trim().to_ascii_lowercase().as_str() {
        "binance" | "binance-perp" | "binance_perp" => "binance-perp".into(),
        "oanda" | "oanda-fx" => "oanda".into(),
        "fake" => "fake".into(),
        other => return Err(format!("unknown venue '{other}' (expected binance-perp, oanda or fake)")),
    };
    let addr: SocketAddr = cfg.addr.parse().map_err(|e| format!("bad addr '{}': {e}", cfg.addr))?;
    if !addr.ip().is_loopback() {
        return Err(format!("engine must bind to a loopback address, got {}", cfg.addr));
    }
    if cfg.kill_file == "data/engine/KILL" {
        cfg.kill_file = data_dir.join("engine").join("KILL").to_string_lossy().to_string();
    }
    if cfg.db_path == "data/engine/engine.db" {
        cfg.db_path = data_dir.join("engine").join("engine.db").to_string_lossy().to_string();
    }

    let (secret, manual_secret) = load_or_create_secrets(&data_dir)?;
    let ledger = Arc::new(Ledger::open(Path::new(&cfg.db_path)).map_err(|e| format!("open ledger {}: {e}", cfg.db_path))?);

    let leverage = cfg.risk.max_leverage.to_u32().unwrap_or(2).clamp(1, 20);
    let mut binance_venue: Option<Arc<BinanceVenue>> = None;
    let venue: Arc<dyn Venue> = match cfg.venue.as_str() {
        "binance-perp" => {
            let testnet = cfg.mode != "mainnet";
            if std::env::var("NEXUS_BINANCE_KEY").unwrap_or_default().is_empty() {
                tracing::warn!("NEXUS_BINANCE_KEY / NEXUS_BINANCE_SECRET not set: signed calls will be rejected until they are provided");
            }
            let binance = Arc::new(BinanceVenue::from_env(testnet, leverage));
            if let Err(e) = binance.preflight().await {
                tracing::error!("startup check failed: {e}");
                std::process::exit(1);
            }
            binance_venue = Some(binance.clone());
            binance
        }
        "oanda" => {
            let practice = cfg.mode != "live";
            if std::env::var("NEXUS_OANDA_TOKEN").unwrap_or_default().is_empty() {
                tracing::warn!("NEXUS_OANDA_TOKEN / NEXUS_OANDA_ACCOUNT not set: OANDA calls will be rejected until they are provided");
            }
            Arc::new(OandaVenue::from_env(practice))
        }
        "fake" => Arc::new(FakeVenue::new()),
        _ => unreachable!(),
    };

    let engine = Arc::new(Engine::new(ledger, venue, cfg.clone()));
    tracing::info!(
        venue = %cfg.venue,
        mode = %cfg.mode,
        db = %cfg.db_path,
        addr = %cfg.addr,
        "NEXUS engine starting"
    );

    // Startup checks: reconcile any stale SENDING/UNKNOWN/FILLED rows before serving.
    match engine.startup_check().await {
        Ok(rep) => tracing::info!(
            checked = rep.checked,
            filled = rep.filled,
            protected = rep.protected,
            closed = rep.closed,
            failed = rep.failed,
            "startup reconcile complete"
        ),
        Err(e) => tracing::error!(error = %e, "startup reconcile failed"),
    }
    if engine.is_halted() {
        tracing::warn!("engine is HALTED (KILL file or previous kill switch) — new signals will be rejected");
    }

    // Reconciler on its own timer.
    {
        let engine = engine.clone();
        let ms = cfg.reconcile_interval_ms.max(500);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(ms));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                if engine.is_halted()
                    && engine
                        .ledger
                        .by_status(&[
                            nexus_engine::ledger::TradeStatus::Sending,
                            nexus_engine::ledger::TradeStatus::Unknown,
                            nexus_engine::ledger::TradeStatus::Filled,
                            nexus_engine::ledger::TradeStatus::Protected,
                            nexus_engine::ledger::TradeStatus::Tp1Done,
                            nexus_engine::ledger::TradeStatus::Tp2Done,
                        ])
                        .map(|v| v.is_empty())
                        .unwrap_or(true)
                {
                    continue;
                }
                match engine.reconcile_once().await {
                    Ok(rep) if rep.checked > 0 || !rep.errors.is_empty() => {
                        tracing::info!(
                            checked = rep.checked,
                            filled = rep.filled,
                            protected = rep.protected,
                            closed = rep.closed,
                            failed = rep.failed,
                            still_open = rep.still_open,
                            errors = rep.errors.len(),
                            "reconcile pass"
                        );
                    }
                    Ok(_) => {}
                    Err(e) => tracing::error!(error = %e, "reconcile pass failed"),
                }
            }
        });
    }

    // Risk watcher (daily loss / drawdown / KILL file) on its own timer, independent of trading.
    {
        let engine = engine.clone();
        let ms = cfg.risk_interval_ms.max(500);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(ms));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                match engine.risk_watch_once().await {
                    Ok(Some(msg)) => tracing::warn!(message = %msg, "risk watcher action"),
                    Ok(None) => {}
                    Err(e) => tracing::error!(error = %e, "risk watcher failed"),
                }
            }
        });
    }

    // Binance user-data stream (/private): immediate reconcile on fills/stop triggers.
    if cfg.user_stream_enabled {
        if let Some(b) = binance_venue.clone() {
            if std::env::var("NEXUS_BINANCE_KEY").unwrap_or_default().is_empty() {
                tracing::warn!("user data stream skipped: no API key configured");
            } else {
                market::spawn_binance_user_stream(b, engine.clone());
            }
        }
    }

    // Phase 6: Binance kline WebSocket + backfill + in-memory closed-candle window.
    if cfg.venue == "binance-perp" && cfg.ws_enabled && !cfg.symbols.is_empty() {
        let store = Arc::new(CandleStore::new());
        let testnet = cfg.mode != "mainnet";
        let symbols = cfg.symbols.clone();
        let interval = cfg.ws_interval.clone();
        market::spawn_binance_kline_stream(symbols, interval, testnet, store);
    }

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("bind {addr}: {e}"))?;
    tracing::info!(addr = %addr, "engine HTTP listening (loopback only)");
    let app = api::router(engine, secret, manual_secret);
    axum::serve(listener, app).await.map_err(|e| format!("serve: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_secrets_are_csprng_hex_and_distinct() {
        let a = generate_secret_hex().unwrap();
        let b = generate_secret_hex().unwrap();
        assert_eq!(a.len(), 64);
        assert_eq!(b.len(), 64);
        assert_ne!(a, b);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    }
}
