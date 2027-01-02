//! HTTP API. Bound to 127.0.0.1 by main; every endpoint except /health requires the
//! shared secret header `X-Nexus-Secret` (compared in constant time).

use crate::executor::{Engine, EngineError, SubmitOutcome};
use crate::modes::{classify_source, Mode, SourceKind};
use crate::reconcile::KillReport;
use crate::signal::Signal;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Clone)]
pub struct ApiState {
    pub engine: Arc<Engine>,
    /// General engine credential: status, kill, modes, approve, non-manual signals.
    pub secret: String,
    /// Separate credential that only authorizes signals whose source is `manual`.
    pub manual_secret: String,
}

pub fn router(engine: Arc<Engine>, secret: String, manual_secret: String) -> Router {
    let state = ApiState { engine, secret, manual_secret };
    Router::new()
        .route("/health", get(health))
        .route("/signals", post(post_signal))
        .route("/preview", post(preview))
        .route("/approve/{id}", post(approve))
        .route("/status", get(status))
        .route("/kill", post(kill))
        .route("/close", post(close))
        .route("/resume", post(resume))
        .route("/trades/{id}/close", post(close_trade))
        .route("/trades/{id}/stop", post(move_stop))
        .route("/modes", get(get_modes).post(set_mode))
        .with_state(state)
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

fn header_matches(headers: &HeaderMap, name: &str, expected: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    match headers.get(name).and_then(|v| v.to_str().ok()) {
        Some(got) => ct_eq(got.as_bytes(), expected.as_bytes()),
        None => false,
    }
}

fn authorized(state: &ApiState, headers: &HeaderMap) -> bool {
    header_matches(headers, "x-nexus-secret", &state.secret)
}

fn authorized_manual(state: &ApiState, headers: &HeaderMap) -> bool {
    header_matches(headers, "x-nexus-manual-secret", &state.manual_secret)
}

fn unauthorized() -> Response {
    (StatusCode::UNAUTHORIZED, Json(serde_json::json!({ "error": "invalid or missing X-Nexus-Secret" }))).into_response()
}

fn unauthorized_manual() -> Response {
    (StatusCode::UNAUTHORIZED, Json(serde_json::json!({ "error": "invalid or missing X-Nexus-Manual-Secret" }))).into_response()
}

/// Signals claiming `source: manual` require the dedicated manual key. The general
/// engine credential is NOT sufficient, so another service that holds it cannot get
/// automatic execution by labelling its signal manual.
fn signal_authorized(state: &ApiState, headers: &HeaderMap, source: &str) -> bool {
    if classify_source(source) == SourceKind::Manual {
        authorized_manual(state, headers)
    } else {
        authorized(state, headers)
    }
}

fn err_response(e: EngineError) -> Response {
    let code = match &e {
        EngineError::NotFound(_) => StatusCode::NOT_FOUND,
        EngineError::Conflict(_) => StatusCode::CONFLICT,
        EngineError::BadRequest(_) => StatusCode::BAD_REQUEST,
        EngineError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    if code == StatusCode::INTERNAL_SERVER_ERROR {
        tracing::error!(error = %e, "internal engine error");
    }
    (code, Json(serde_json::json!({ "error": e.to_string() }))).into_response()
}

async fn health(State(state): State<ApiState>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "status": "ok",
        "venue": state.engine.config.venue,
        "halted": state.engine.is_halted(),
    }))
}

async fn post_signal(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(signal): Json<Signal>,
) -> Response {
    if !signal_authorized(&state, &headers, &signal.source) {
        if classify_source(&signal.source) == SourceKind::Manual {
            return unauthorized_manual();
        }
        return unauthorized();
    }
    match state.engine.submit_signal(signal).await {
        Ok(outcome) => (StatusCode::OK, Json(outcome)).into_response(),
        Err(e) => err_response(e),
    }
}

async fn preview(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Json(signal): Json<Signal>,
) -> Response {
    if !signal_authorized(&state, &headers, &signal.source) {
        if classify_source(&signal.source) == SourceKind::Manual {
            return unauthorized_manual();
        }
        return unauthorized();
    }
    match state.engine.preview_signal(signal).await {
        Ok(outcome) => (StatusCode::OK, Json(outcome)).into_response(),
        Err(e) => err_response(e),
    }
}

async fn approve(State(state): State<ApiState>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    if !authorized(&state, &headers) {
        return unauthorized();
    }
    match state.engine.approve(&id).await {
        Ok(outcome) => (StatusCode::OK, Json(outcome)).into_response(),
        Err(e) => err_response(e),
    }
}

async fn status(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    if !authorized(&state, &headers) {
        return unauthorized();
    }
    match state.engine.status() {
        Ok(st) => {
            let mut body = serde_json::to_value(&st).unwrap_or_else(|_| serde_json::json!({}));
            if let Ok(acct) = state.engine.venue.account().await {
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("equity".into(), serde_json::json!(acct.equity.normalize().to_string()));
                    obj.insert("account_currency".into(), serde_json::json!(acct.account_currency));
                }
            }
            (StatusCode::OK, Json(body)).into_response()
        }
        Err(e) => err_response(e),
    }
}

#[derive(Deserialize)]
struct KillBody {
    reason: Option<String>,
}

#[derive(Deserialize)]
struct CloseBody {
    symbol: Option<String>,
    reason: Option<String>,
}

#[derive(Deserialize)]
struct ResumeBody {
    reason: Option<String>,
}

async fn kill(State(state): State<ApiState>, headers: HeaderMap, body: Option<Json<KillBody>>) -> Response {
    if !authorized(&state, &headers) {
        return unauthorized();
    }
    let reason = body
        .and_then(|b| b.0.reason)
        .filter(|r| !r.trim().is_empty())
        .unwrap_or_else(|| "kill switch pressed".into());
    match state.engine.kill(&reason).await {
        Ok(report) => (StatusCode::OK, Json(report)).into_response(),
        Err(e) => err_response(e),
    }
}

async fn close(State(state): State<ApiState>, headers: HeaderMap, body: Option<Json<CloseBody>>) -> Response {
    if !authorized(&state, &headers) {
        return unauthorized();
    }
    let b = body.map(|b| b.0).unwrap_or(CloseBody { symbol: None, reason: None });
    let reason = b.reason.filter(|r| !r.trim().is_empty()).unwrap_or_else(|| "manual close".into());
    match state.engine.close_positions(b.symbol.as_deref(), &reason).await {
        Ok(report) => (StatusCode::OK, Json(report)).into_response(),
        Err(e) => err_response(e),
    }
}

async fn resume(State(state): State<ApiState>, headers: HeaderMap, body: Option<Json<ResumeBody>>) -> Response {
    if !authorized(&state, &headers) {
        return unauthorized();
    }
    let reason = body
        .and_then(|b| b.0.reason)
        .filter(|r| !r.trim().is_empty())
        .unwrap_or_else(|| "owner resumed".into());
    match state.engine.resume(&reason).await {
        Ok(report) => (StatusCode::OK, Json(report)).into_response(),
        Err(e) => err_response(e),
    }
}

#[derive(Deserialize)]
struct TradeCloseBody {
    #[serde(default)]
    percent: Option<f64>,
    reason: Option<String>,
}

#[derive(Deserialize)]
struct TradeStopBody {
    price: String,
    reason: Option<String>,
}

async fn close_trade(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<TradeCloseBody>,
) -> Response {
    if !authorized(&state, &headers) {
        return unauthorized();
    }
    let percent = body.percent.unwrap_or(100.0);
    let reason = body.reason.filter(|r| !r.trim().is_empty()).unwrap_or_else(|| "manual close".into());
    match state.engine.close_trade(&id, percent, &reason).await {
        Ok(report) => (StatusCode::OK, Json(report)).into_response(),
        Err(e) => err_response(e),
    }
}

async fn move_stop(
    State(state): State<ApiState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<TradeStopBody>,
) -> Response {
    if !authorized(&state, &headers) {
        return unauthorized();
    }
    let price = match body.price.trim().parse::<rust_decimal::Decimal>() {
        Ok(p) => p,
        Err(_) => {
            return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "price must be a decimal string" }))).into_response();
        }
    };
    let reason = body.reason.filter(|r| !r.trim().is_empty()).unwrap_or_else(|| "manual stop".into());
    match state.engine.manual_move_stop(&id, price, &reason).await {
        Ok(report) => (StatusCode::OK, Json(report)).into_response(),
        Err(e) => err_response(e),
    }
}

#[derive(Serialize)]
struct ModeView {
    source: String,
    mode: Mode,
    updated_at: i64,
    reason: Option<String>,
}

async fn get_modes(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    if !authorized(&state, &headers) {
        return unauthorized();
    }
    match state.engine.ledger.all_modes() {
        Ok(rows) => {
            let modes: Vec<ModeView> = rows
                .into_iter()
                .map(|(source, mode, updated_at, reason)| ModeView { source, mode, updated_at, reason })
                .collect();
            (StatusCode::OK, Json(serde_json::json!({ "modes": modes }))).into_response()
        }
        Err(e) => err_response(EngineError::Internal(e.to_string())),
    }
}

#[derive(Deserialize)]
struct SetModeBody {
    source: String,
    mode: Mode,
    reason: Option<String>,
}

async fn set_mode(State(state): State<ApiState>, headers: HeaderMap, Json(body): Json<SetModeBody>) -> Response {
    if !authorized(&state, &headers) {
        return unauthorized();
    }
    let reason = body.reason.unwrap_or_else(|| "set by operator".into());
    match state.engine.ledger.mode_set(&body.source, body.mode, &reason, crate::executor::now_ms()) {
        Ok(()) => (StatusCode::OK, Json(serde_json::json!({ "source": body.source, "mode": body.mode }))).into_response(),
        Err(e) => err_response(EngineError::Internal(e.to_string())),
    }
}

#[derive(Deserialize)]
pub struct KillRequest {
    pub reason: Option<String>,
}

pub fn outcome_json(o: &SubmitOutcome) -> serde_json::Value {
    serde_json::to_value(o).unwrap_or_else(|_| serde_json::json!({ "error": "serialize" }))
}

pub fn kill_report_ok(r: &KillReport) -> bool {
    r.errors.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::EngineConfig;
    use crate::executor::Engine;
    use crate::ledger::Ledger;
    use crate::venue::fake::FakeVenue;
    use axum::http::HeaderValue;

    fn state() -> ApiState {
        let mut cfg = EngineConfig::default();
        cfg.venue = "fake".into();
        cfg.kill_file = format!("/tmp/nexus-test-kill-api-{}", std::process::id());
        let _ = std::fs::remove_file(&cfg.kill_file);
        let engine = Arc::new(Engine::new(
            Arc::new(Ledger::open_in_memory().unwrap()),
            Arc::new(FakeVenue::new()),
            cfg,
        ));
        ApiState { engine, secret: "engine-secret".into(), manual_secret: "manual-secret".into() }
    }

    fn headers(name: &'static str, value: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(name, HeaderValue::from_str(value).unwrap());
        h
    }

    #[test]
    fn manual_source_requires_manual_key_not_general_engine_secret() {
        let st = state();
        let engine_only = headers("x-nexus-secret", "engine-secret");
        assert!(!signal_authorized(&st, &engine_only, "manual"));
        assert!(!signal_authorized(&st, &engine_only, "manual:extra"));
        assert!(!signal_authorized(&st, &headers("x-nexus-secret", "wrong"), "manual"));
        assert!(!signal_authorized(&st, &HeaderMap::new(), "manual"));
        // The manual key alone authorizes manual signals...
        let manual_only = headers("x-nexus-manual-secret", "manual-secret");
        assert!(signal_authorized(&st, &manual_only, "manual"));
        // ...but does not authorize non-manual sources or privileged endpoints.
        assert!(!signal_authorized(&st, &manual_only, "telegram:-100"));
        assert!(!authorized(&st, &manual_only));
        // And the manual key must not work in the engine-secret header.
        assert!(!signal_authorized(&st, &headers("x-nexus-secret", "manual-secret"), "manual"));
        // Non-manual signals accept only the engine key.
        assert!(signal_authorized(&st, &engine_only, "strategy:x"));
        assert!(!signal_authorized(&st, &manual_only, "strategy:x"));
    }

    #[test]
    fn empty_configured_secrets_never_authorize() {
        let mut st = state();
        st.secret.clear();
        st.manual_secret.clear();
        assert!(!signal_authorized(&st, &headers("x-nexus-secret", ""), "strategy:x"));
        assert!(!signal_authorized(&st, &headers("x-nexus-manual-secret", ""), "manual"));
    }
}
