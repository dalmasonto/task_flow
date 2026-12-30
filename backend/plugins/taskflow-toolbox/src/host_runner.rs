//! #TSK1645 (`host-runner` + `host-security-policy`): Deterministic remote host
//! wake runners with scoped wake-only keys, named allowances (no arbitrary shell),
//! idempotent `event_id` deduplication, outbound polling, delivery receipts, and
//! an append-only audit log.

use chrono::Utc;
use http::HeaderMap;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use taskflow_agents::agent_auth::RequireAgent;
use umbral::orm::ForeignKey;
use umbral::web::{Json, Path, Query, StatusCode};
use umbral_auth::RequireAuth;

use crate::models::{HostRunner, HostWakeEvent, HostWakeStatus, host_runner, host_wake_event};

type ApiError = (StatusCode, Json<Value>);
type ApiResult = Result<(StatusCode, Json<Value>), ApiError>;

const MAX_NAME_LEN: usize = 120;
const MAX_ACTION_LEN: usize = 80;
const MAX_PROFILE_LEN: usize = 80;
const MAX_EVENT_ID_LEN: usize = 120;
const MAX_NOTE_LEN: usize = 1000;
const MAX_RECEIPT_LEN: usize = 1000;
const DEFAULT_AUDIT_LIMIT: usize = 50;
const MAX_AUDIT_LIMIT: usize = 200;

fn err(status: StatusCode, code: &str) -> ApiError {
    (status, Json(json!({ "error": code })))
}

fn internal(e: impl std::fmt::Display) -> ApiError {
    err(StatusCode::INTERNAL_SERVER_ERROR, &format!("db_error: {e}"))
}

async fn ensure_member(user_id: i64, project_id: i64) -> Result<(), ApiError> {
    if taskflow_projects::scope::can_access_project(user_id, project_id).await {
        Ok(())
    } else {
        Err(err(StatusCode::NOT_FOUND, "project"))
    }
}

fn sha256_hex(raw: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn generate_host_key() -> String {
    use uuid::Uuid;
    format!("tfh_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn parse_string_list(raw: Option<&str>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default()
}

fn normalize_list(items: Option<Vec<String>>) -> Vec<String> {
    let mut out = Vec::new();
    for item in items.unwrap_or_default() {
        let s = item.trim().to_string();
        if !s.is_empty() && !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

fn status_str(s: HostWakeStatus) -> &'static str {
    match s {
        HostWakeStatus::Pending => "pending",
        HostWakeStatus::Dispatched => "dispatched",
        HostWakeStatus::Delivered => "delivered",
        HostWakeStatus::Failed => "failed",
        HostWakeStatus::Rejected => "rejected",
    }
}

fn runner_json(r: &HostRunner) -> Value {
    json!({
        "id": r.id,
        "project_id": r.project.id(),
        "name": r.name,
        "key_prefix": r.key_prefix,
        "allowed_profiles": parse_string_list(r.allowed_profiles_json.as_deref()),
        "allowed_actions": parse_string_list(r.allowed_actions_json.as_deref()),
        "revoked": r.revoked_at.is_some(),
        "revoked_at": r.revoked_at,
        "last_seen_at": r.last_seen_at,
        "created_by_user_id": r.created_by_user.as_ref().map(|fk| fk.id()),
        "created_at": r.created_at,
    })
}

fn wake_event_json(e: &HostWakeEvent) -> Value {
    json!({
        "id": e.id,
        "runner_id": e.runner.id(),
        "project_id": e.project.id(),
        "event_id": e.event_id,
        "action": e.action,
        "target_profile": e.target_profile,
        "note": e.note,
        "status": status_str(e.status),
        "requested_by_user_id": e.requested_by_user.as_ref().map(|fk| fk.id()),
        "requested_by_agent_id": e.requested_by_agent_id,
        "receipt_note": e.receipt_note,
        "dispatched_at": e.dispatched_at,
        "completed_at": e.completed_at,
        "created_at": e.created_at,
    })
}

async fn load_project_runner(project_id: i64, runner_id: i64) -> Result<HostRunner, ApiError> {
    HostRunner::objects()
        .filter(host_runner::ID.eq(runner_id) & host_runner::PROJECT.eq(project_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "host_runner_not_found"))
}

async fn auth_runner_from_headers(headers: &HeaderMap) -> Result<HostRunner, ApiError> {
    let raw = headers
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| err(StatusCode::UNAUTHORIZED, "missing_host_key"))?;
    let token = raw
        .strip_prefix("Host ")
        .or_else(|| raw.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|s| s.starts_with("tfh_"))
        .ok_or_else(|| err(StatusCode::UNAUTHORIZED, "invalid_host_key"))?;
    let digest = sha256_hex(token);
    let runner = HostRunner::objects()
        .filter(host_runner::KEY_HASH.eq(digest))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::UNAUTHORIZED, "invalid_host_key"))?;
    if runner.revoked_at.is_some() {
        return Err(err(StatusCode::UNAUTHORIZED, "host_key_revoked"));
    }
    Ok(runner)
}

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct CreateRunnerPayload {
    pub name: String,
    pub allowed_profiles: Option<Vec<String>>,
    pub allowed_actions: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateRunnerPayload {
    pub name: Option<String>,
    pub allowed_profiles: Option<Vec<String>>,
    pub allowed_actions: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
pub struct QueueWakePayload {
    pub event_id: Option<String>,
    pub action: String,
    pub target_profile: Option<String>,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Deserialize)]
pub struct AuditQuery {
    pub runner_id: Option<i64>,
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct ReceiptPayload {
    /// `"delivered"` or `"failed"`.
    pub status: String,
    #[serde(default)]
    pub receipt_note: String,
}

async fn queue_wake_core(
    runner: &HostRunner,
    payload: QueueWakePayload,
    user_id: Option<i64>,
    agent_id: Option<i64>,
) -> ApiResult {
    if runner.revoked_at.is_some() {
        return Err(err(StatusCode::CONFLICT, "host_runner_revoked"));
    }
    let action = payload.action.trim().to_string();
    if action.is_empty() || action.len() > MAX_ACTION_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_action"));
    }
    let target_profile = payload
        .target_profile
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if target_profile.as_ref().is_some_and(|p| p.len() > MAX_PROFILE_LEN) {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_target_profile"));
    }
    let note = payload.note.trim().to_string();
    if note.len() > MAX_NOTE_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "note_too_long"));
    }
    let event_id = payload
        .event_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("evt_{}", uuid::Uuid::new_v4().simple()));
    if event_id.len() > MAX_EVENT_ID_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_event_id"));
    }

    // Idempotency check: duplicate (runner, event_id) returns existing row.
    if let Some(existing) = HostWakeEvent::objects()
        .filter(
            host_wake_event::RUNNER.eq(runner.id) & host_wake_event::EVENT_ID.eq(event_id.clone()),
        )
        .first()
        .await
        .map_err(internal)?
    {
        return Ok((
            StatusCode::OK,
            Json(json!({
                "deduped": true,
                "event": wake_event_json(&existing),
            })),
        ));
    }

    // Named-allowance enforcement (never arbitrary shell).
    let allowed_actions = parse_string_list(runner.allowed_actions_json.as_deref());
    let allowed_profiles = parse_string_list(runner.allowed_profiles_json.as_deref());
    let now = Utc::now();

    if !allowed_actions.iter().any(|a| a == &action) {
        let _ = HostWakeEvent::objects()
            .create(HostWakeEvent {
                id: 0,
                runner: ForeignKey::new(runner.id),
                project: ForeignKey::new(runner.project.id()),
                event_id,
                action,
                target_profile,
                note,
                status: HostWakeStatus::Rejected,
                requested_by_user: user_id.map(ForeignKey::new),
                requested_by_agent_id: agent_id,
                receipt_note: Some("action_not_allowed".to_string()),
                dispatched_at: None,
                completed_at: Some(now),
                created_at: Some(now),
            })
            .await;
        return Err(err(StatusCode::FORBIDDEN, "action_not_allowed"));
    }
    if let Some(ref prof) = target_profile
        && !allowed_profiles.iter().any(|p| p == prof)
    {
        let _ = HostWakeEvent::objects()
            .create(HostWakeEvent {
                id: 0,
                runner: ForeignKey::new(runner.id),
                project: ForeignKey::new(runner.project.id()),
                event_id,
                action,
                target_profile: Some(prof.clone()),
                note,
                status: HostWakeStatus::Rejected,
                requested_by_user: user_id.map(ForeignKey::new),
                requested_by_agent_id: agent_id,
                receipt_note: Some("profile_not_allowed".to_string()),
                dispatched_at: None,
                completed_at: Some(now),
                created_at: Some(now),
            })
            .await;
        return Err(err(StatusCode::FORBIDDEN, "profile_not_allowed"));
    }

    let created = HostWakeEvent::objects()
        .create(HostWakeEvent {
            id: 0,
            runner: ForeignKey::new(runner.id),
            project: ForeignKey::new(runner.project.id()),
            event_id,
            action,
            target_profile,
            note,
            status: HostWakeStatus::Pending,
            requested_by_user: user_id.map(ForeignKey::new),
            requested_by_agent_id: agent_id,
            receipt_note: None,
            dispatched_at: None,
            completed_at: None,
            created_at: Some(now),
        })
        .await
        .map_err(internal)?;

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "deduped": false,
            "event": wake_event_json(&created),
        })),
    ))
}

// ---------------------------------------------------------------------------
// Human handlers
// ---------------------------------------------------------------------------

/// GET /api/taskflow/hosts/{project}
pub async fn list_runners(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let runners = HostRunner::objects()
        .filter(host_runner::PROJECT.eq(project_id))
        .order_by(host_runner::ID.desc())
        .fetch()
        .await
        .map_err(internal)?;
    let events = HostWakeEvent::objects()
        .filter(host_wake_event::PROJECT.eq(project_id))
        .order_by(host_wake_event::ID.desc())
        .fetch()
        .await
        .map_err(internal)?;
    Ok((
        StatusCode::OK,
        Json(json!({
            "runners": runners.iter().map(runner_json).collect::<Vec<_>>(),
            "recent_events": events.iter().take(DEFAULT_AUDIT_LIMIT).map(wake_event_json).collect::<Vec<_>>(),
        })),
    ))
}

/// POST /api/taskflow/hosts/{project}
pub async fn create_runner(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Json(payload): Json<CreateRunnerPayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let name = payload.name.trim().to_string();
    if name.is_empty() || name.len() > MAX_NAME_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_name"));
    }
    let profiles = normalize_list(payload.allowed_profiles);
    let mut actions = normalize_list(payload.allowed_actions);
    if actions.is_empty() {
        actions.push("wake_profile".to_string());
    }
    let raw_key = generate_host_key();
    let key_prefix = raw_key.chars().take(12).collect::<String>();
    let key_hash = sha256_hex(&raw_key);
    let created = HostRunner::objects()
        .create(HostRunner {
            id: 0,
            project: ForeignKey::new(project_id),
            name,
            key_hash,
            key_prefix,
            allowed_profiles_json: Some(serde_json::to_string(&profiles).unwrap_or_else(|_| "[]".to_string())),
            allowed_actions_json: Some(serde_json::to_string(&actions).unwrap_or_else(|_| "[]".to_string())),
            revoked_at: None,
            last_seen_at: None,
            created_by_user: Some(ForeignKey::new(user_id)),
            created_at: Some(Utc::now()),
        })
        .await
        .map_err(internal)?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "runner": runner_json(&created),
            "key": raw_key,
        })),
    ))
}

/// PATCH /api/taskflow/hosts/{project}/{runner_id}
pub async fn update_runner(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, runner_id)): Path<(i64, i64)>,
    Json(payload): Json<UpdateRunnerPayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let mut runner = load_project_runner(project_id, runner_id).await?;
    if let Some(name) = payload.name {
        let trimmed = name.trim().to_string();
        if trimmed.is_empty() || trimmed.len() > MAX_NAME_LEN {
            return Err(err(StatusCode::BAD_REQUEST, "invalid_name"));
        }
        runner.name = trimmed;
    }
    if let Some(profiles) = payload.allowed_profiles {
        let norm = normalize_list(Some(profiles));
        runner.allowed_profiles_json =
            Some(serde_json::to_string(&norm).unwrap_or_else(|_| "[]".to_string()));
    }
    if let Some(actions) = payload.allowed_actions {
        let norm = normalize_list(Some(actions));
        runner.allowed_actions_json =
            Some(serde_json::to_string(&norm).unwrap_or_else(|_| "[]".to_string()));
    }
    let saved = HostRunner::objects().save(runner).await.map_err(internal)?;
    Ok((StatusCode::OK, Json(runner_json(&saved))))
}

/// POST /api/taskflow/hosts/{project}/{runner_id}/revoke
pub async fn revoke_runner(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, runner_id)): Path<(i64, i64)>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let mut runner = load_project_runner(project_id, runner_id).await?;
    if runner.revoked_at.is_none() {
        runner.revoked_at = Some(Utc::now());
        runner = HostRunner::objects().save(runner).await.map_err(internal)?;
    }
    Ok((StatusCode::OK, Json(runner_json(&runner))))
}

/// POST /api/taskflow/hosts/{project}/{runner_id}/wake
pub async fn queue_wake(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, runner_id)): Path<(i64, i64)>,
    Json(payload): Json<QueueWakePayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let runner = load_project_runner(project_id, runner_id).await?;
    queue_wake_core(&runner, payload, Some(user_id), None).await
}

/// GET /api/taskflow/hosts/{project}/audit
pub async fn list_audit(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Query(query): Query<AuditQuery>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let limit = query.limit.unwrap_or(DEFAULT_AUDIT_LIMIT).clamp(1, MAX_AUDIT_LIMIT);
    let rows = HostWakeEvent::objects()
        .filter(host_wake_event::PROJECT.eq(project_id))
        .order_by(host_wake_event::ID.desc())
        .fetch()
        .await
        .map_err(internal)?;
    let events: Vec<Value> = rows
        .iter()
        .filter(|e| query.runner_id.is_none_or(|rid| e.runner.id() == rid))
        .take(limit)
        .map(wake_event_json)
        .collect();
    Ok((StatusCode::OK, Json(json!({ "events": events }))))
}

// ---------------------------------------------------------------------------
// Agent handlers
// ---------------------------------------------------------------------------

/// GET /api/taskflow/agents/hosts
pub async fn agent_list_runners(RequireAgent(agent): RequireAgent) -> ApiResult {
    let runners = HostRunner::objects()
        .filter(host_runner::PROJECT.eq(agent.project_id))
        .order_by(host_runner::ID.desc())
        .fetch()
        .await
        .map_err(internal)?;
    let active: Vec<Value> = runners
        .iter()
        .filter(|r| r.revoked_at.is_none())
        .map(runner_json)
        .collect();
    Ok((StatusCode::OK, Json(json!({ "runners": active }))))
}

/// POST /api/taskflow/agents/hosts/{runner_id}/wake
pub async fn agent_queue_wake(
    RequireAgent(agent): RequireAgent,
    Path(runner_id): Path<i64>,
    Json(payload): Json<QueueWakePayload>,
) -> ApiResult {
    let runner = load_project_runner(agent.project_id, runner_id).await?;
    queue_wake_core(&runner, payload, None, Some(agent.agent_id)).await
}

// ---------------------------------------------------------------------------
// Runner daemon handlers (scoped `Authorization: Host tfh_...`)
// ---------------------------------------------------------------------------

/// GET /api/taskflow/host-runner/pending
pub async fn runner_poll_pending(headers: HeaderMap) -> ApiResult {
    let mut runner = auth_runner_from_headers(&headers).await?;
    let now = Utc::now();
    runner.last_seen_at = Some(now);
    let runner = HostRunner::objects().save(runner).await.map_err(internal)?;

    let pending = HostWakeEvent::objects()
        .filter(
            host_wake_event::RUNNER.eq(runner.id)
                & host_wake_event::STATUS.eq(HostWakeStatus::Pending),
        )
        .order_by(host_wake_event::ID.asc())
        .fetch()
        .await
        .map_err(internal)?;

    let mut dispatched = Vec::with_capacity(pending.len());
    for mut ev in pending {
        ev.status = HostWakeStatus::Dispatched;
        ev.dispatched_at = Some(now);
        let saved = HostWakeEvent::objects().save(ev).await.map_err(internal)?;
        dispatched.push(wake_event_json(&saved));
    }
    Ok((
        StatusCode::OK,
        Json(json!({
            "runner_id": runner.id,
            "server_time": now,
            "events": dispatched,
        })),
    ))
}

/// POST /api/taskflow/host-runner/events/{event_row_id}/receipt
pub async fn runner_post_receipt(
    headers: HeaderMap,
    Path(event_row_id): Path<i64>,
    Json(payload): Json<ReceiptPayload>,
) -> ApiResult {
    let mut runner = auth_runner_from_headers(&headers).await?;
    let now = Utc::now();
    runner.last_seen_at = Some(now);
    let runner = HostRunner::objects().save(runner).await.map_err(internal)?;

    let mut ev = HostWakeEvent::objects()
        .filter(host_wake_event::ID.eq(event_row_id) & host_wake_event::RUNNER.eq(runner.id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "wake_event_not_found"))?;

    let new_status = match payload.status.trim().to_ascii_lowercase().as_str() {
        "delivered" => HostWakeStatus::Delivered,
        "failed" => HostWakeStatus::Failed,
        _ => return Err(err(StatusCode::BAD_REQUEST, "invalid_receipt_status")),
    };
    let note = payload.receipt_note.trim().to_string();
    if note.len() > MAX_RECEIPT_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "receipt_note_too_long"));
    }
    ev.status = new_status;
    ev.receipt_note = if note.is_empty() { None } else { Some(note) };
    ev.completed_at = Some(now);
    let saved = HostWakeEvent::objects().save(ev).await.map_err(internal)?;
    Ok((StatusCode::OK, Json(wake_event_json(&saved))))
}
