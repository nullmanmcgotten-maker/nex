//! HTTP API. Bound to 127.0.0.1 by main; every endpoint except /health requires the
//! shared secret header `X-Nexus-Secret` (compared in constant time).

use crate::executor::{Engine, EngineError, SubmitOutcome};
use crate::modes::Mode;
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
    pub secret: String,
}

pub fn router(engine: Arc<Engine>, secret: String) -> Router {
    let state = ApiState { engine, secret };
    Router::new()
        .route("/health", get(health))
        .route("/signals", post(post_signal))
        .route("/approve/{id}", post(approve))
        .route("/status", get(status))
        .route("/kill", post(kill))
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

fn authorized(state: &ApiState, headers: &HeaderMap) -> bool {
    if state.secret.is_empty() {
        return false;
    }
    match headers.get("x-nexus-secret").and_then(|v| v.to_str().ok()) {
        Some(got) => ct_eq(got.as_bytes(), state.secret.as_bytes()),
        None => false,
    }
}

fn unauthorized() -> Response {
    (StatusCode::UNAUTHORIZED, Json(serde_json::json!({ "error": "invalid or missing X-Nexus-Secret" }))).into_response()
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
    if !authorized(&state, &headers) {
        return unauthorized();
    }
    match state.engine.submit_signal(signal).await {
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
        Ok(st) => (StatusCode::OK, Json(st)).into_response(),
        Err(e) => err_response(e),
    }
}

#[derive(Deserialize)]
struct KillBody {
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
