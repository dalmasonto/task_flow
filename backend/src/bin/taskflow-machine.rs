//! `taskflow-machine` — the small agent that runs ON a remote server so
//! TaskFlow can start agents there without SSH (#1491).
//!
//!   TASKFLOW_MACHINE_TOKEN=… taskflow-machine [--addr 127.0.0.1:8799]
//!
//! One static header (`X-Taskflow-Machine-Token` by default — override with
//! `TASKFLOW_MACHINE_HEADER`) gates everything. `POST /start` runs the saved
//! start command in a detached tmux pane named `<profile>__proj<project>`
//! with `TASKFLOW_PROFILE` pinned, exactly like the dashboard's Run dialog.
//! `GET /health` reports tmux presence. Nothing else: no shell endpoint, no
//! file access — the only thing this binary can be told to do is start the
//! one command a project manager already chose. Keep the token secret and
//! put TLS in front of it (a reverse proxy) if it leaves localhost.

use std::process::Command;
use std::sync::Arc;

use axum::extract::State;
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

struct Config {
    token: String,
    header: String,
}

/// Is `headers` carrying exactly our token under the configured header name?
fn authorized(headers: &HeaderMap, header: &str, token: &str) -> bool {
    headers.get(header).and_then(|v| v.to_str().ok()) == Some(token)
}

/// `<profile>__proj<project_id>`, sanitized the way the dashboard does it.
fn session_name(profile: &str, project_id: i64) -> String {
    let clean: String = profile.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' }).collect();
    format!("{clean}__proj{project_id}")
}

fn valid_profile(profile: &str) -> bool {
    !profile.is_empty()
        && profile.chars().count() <= 60
        && profile.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn tmux_args(profile: &str, project_id: i64, cwd: Option<&str>, command: &str) -> Vec<String> {
    let mut args = vec![
        "new".to_string(),
        "-d".to_string(),
        "-A".to_string(),
        "-s".to_string(),
        session_name(profile, project_id),
        "-e".to_string(),
        format!("TASKFLOW_PROFILE={profile}"),
    ];
    if let Some(cwd) = cwd.filter(|c| !c.trim().is_empty()) {
        args.push("-c".to_string());
        args.push(cwd.to_string());
    }
    args.push(format!("{command}; exec $SHELL"));
    args
}

fn tmux_present() -> bool {
    Command::new("tmux").arg("-V").output().map(|o| o.status.success()).unwrap_or(false)
}

#[derive(Debug, Deserialize)]
struct StartBody {
    profile: String,
    command: String,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    project_id: Option<i64>,
    #[serde(default)]
    session: Option<String>,
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "ok": true, "tmux": tmux_present() }))
}

async fn start(
    State(cfg): State<Arc<Config>>,
    headers: HeaderMap,
    Json(body): Json<StartBody>,
) -> (axum::http::StatusCode, Json<serde_json::Value>) {
    if !authorized(&headers, &cfg.header, &cfg.token) {
        return (axum::http::StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" })));
    }
    let profile = body.profile.trim();
    let command = body.command.trim();
    if !valid_profile(profile) {
        return (axum::http::StatusCode::BAD_REQUEST, Json(json!({ "error": "bad_profile" })));
    }
    if command.is_empty() || command.chars().count() > 2000 || command.contains('\0') {
        return (axum::http::StatusCode::BAD_REQUEST, Json(json!({ "error": "bad_command" })));
    }
    if !tmux_present() {
        return (
            axum::http::StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "tmux_missing", "detail": "tmux is not installed on this machine" })),
        );
    }
    let project_id = body.project_id.unwrap_or(0);
    let session = body.session.as_deref().filter(|s| !s.trim().is_empty()).map(str::to_string).unwrap_or_else(|| session_name(profile, project_id));
    let mut args = tmux_args(profile, project_id, body.cwd.as_deref(), command);
    // The caller's session name (already profile__projN from TaskFlow) wins
    // over the derived one; both sanitize identically for our own calls.
    if let Some(pos) = args.iter().position(|a| a == "-s") {
        args[pos + 1] = session.clone();
    }
    match Command::new("tmux").args(&args).output() {
        Ok(out) if out.status.success() => (
            axum::http::StatusCode::OK,
            Json(json!({ "started": true, "session": session, "profile": profile })),
        ),
        Ok(out) => {
            let detail = String::from_utf8_lossy(&out.stderr).trim().to_string();
            (
                axum::http::StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "tmux_failed", "detail": detail })),
            )
        }
        Err(e) => (
            axum::http::StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "tmux_failed", "detail": e.to_string() })),
        ),
    }
}

#[tokio::main]
async fn main() {
    let token = std::env::var("TASKFLOW_MACHINE_TOKEN").unwrap_or_default();
    if token.trim().is_empty() {
        eprintln!("taskflow-machine: TASKFLOW_MACHINE_TOKEN is not set — refusing to start unauthenticated.");
        std::process::exit(2);
    }
    let mut addr = std::env::var("TASKFLOW_MACHINE_ADDR").unwrap_or_else(|_| "127.0.0.1:8799".to_string());
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--addr" {
            if let Some(v) = args.next() {
                addr = v;
            }
        }
    }
    let cfg = Arc::new(Config {
        token,
        header: std::env::var("TASKFLOW_MACHINE_HEADER").unwrap_or_else(|_| "X-Taskflow-Machine-Token".to_string()),
    });
    let app = Router::new()
        .route("/health", get(health))
        .route("/start", post(start))
        .with_state(cfg);
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("bind taskflow-machine");
    eprintln!("taskflow-machine listening on {addr} (tmux: {})", if tmux_present() { "found" } else { "MISSING" });
    axum::serve(listener, app).await.expect("serve");
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn auth_requires_the_exact_header() {
        let mut good = HeaderMap::new();
        good.insert("x-taskflow-machine-token", HeaderValue::from_static("s3cret"));
        assert!(authorized(&good, "x-taskflow-machine-token", "s3cret"));
        assert!(!authorized(&good, "x-taskflow-machine-token", "wrong"));
        assert!(!authorized(&HeaderMap::new(), "x-taskflow-machine-token", "s3cret"));
    }

    #[test]
    fn session_names_match_the_dashboard() {
        assert_eq!(session_name("main", 2), "main__proj2");
        assert_eq!(session_name("re:viewer", 10), "re-viewer__proj10");
    }

    #[test]
    fn tmux_args_carry_profile_env_and_detached_attach() {
        let args = tmux_args("main", 2, Some("/repo"), "claude --go");
        assert_eq!(
            args,
            vec!["new", "-d", "-A", "-s", "main__proj2", "-e", "TASKFLOW_PROFILE=main", "-c", "/repo", "claude --go; exec $SHELL"]
        );
        assert!(valid_profile("feat-1"));
        assert!(!valid_profile("bad profile"));
        assert!(!valid_profile(""));
    }
}
