//! Server-side proxy for ProofSay STT (`https://api.stt.supercodehive.com`).
//!
//! Keeps `PROOFSAY_API_KEY` strictly on the server (per ProofSay docs: never
//! embed keys in browser bundles). Only authenticated TaskFlow users may call
//! `/api/taskflow/stt/dictate`. When `PROOFSAY_API_KEY` is unset, returns
//! `503 { "error": "proofsay_not_configured" }` so the browser cleanly falls
//! back to offline Whisper or Web SpeechRecognition.

use axum::body::Bytes;
use http::HeaderMap;
use serde_json::{Value, json};
use umbral::web::{Json, StatusCode};
use umbral_auth::RequireAuth;

const DEFAULT_API_URL: &str = "https://api.stt.supercodehive.com";
const MAX_AUDIO_BYTES: usize = 25 * 1024 * 1024;

fn proofsay_key() -> Option<String> {
    std::env::var("PROOFSAY_API_KEY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn proofsay_url() -> String {
    std::env::var("PROOFSAY_API_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_API_URL.to_string())
}

/// GET /api/taskflow/stt/status — tells the UI whether server-side ProofSay STT is configured.
pub async fn status(RequireAuth(_user_id): RequireAuth<i64>) -> (StatusCode, Json<Value>) {
    let configured = proofsay_key().is_some();
    (
        StatusCode::OK,
        Json(json!({
            "provider": "proofsay",
            "configured": configured,
            "api_url": if configured { Some(proofsay_url()) } else { None },
        })),
    )
}

/// POST /api/taskflow/stt/dictate — proxies multipart audio to ProofSay `/api/v1/dictate`.
pub async fn dictate(
    RequireAuth(_user_id): RequireAuth<i64>,
    headers: HeaderMap,
    body: Bytes,
) -> (StatusCode, Json<Value>) {
    let Some(api_key) = proofsay_key() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "error": "proofsay_not_configured",
                "detail": "Set PROOFSAY_API_KEY on the backend to enable ProofSay dictation."
            })),
        );
    };
    if body.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "empty_audio" })),
        );
    }
    if body.len() > MAX_AUDIO_BYTES {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({ "error": "audio_too_large" })),
        );
    }
    let content_type = headers
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("multipart/form-data");

    let target = format!("{}/api/v1/dictate", proofsay_url());
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "http_client_error", "detail": e.to_string() })),
            );
        }
    };

    let resp = match client
        .post(&target)
        .header("Authorization", format!("Bearer {api_key}"))
        .header("Content-Type", content_type)
        .body(body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "proofsay_unreachable", "detail": e.to_string() })),
            );
        }
    };

    let code = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let text = resp.text().await.unwrap_or_default();
    let parsed: Value = serde_json::from_str(&text)
        .unwrap_or_else(|_| json!({ "error": "invalid_upstream_response", "detail": text }));
    (code, Json(parsed))
}
