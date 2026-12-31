//! #TSK1645 autonomous slices:
//! - `mini-loop-workflows` + `supervisor-role`: reusable mini-loop template & role hierarchy
//! - `self-improvement-loops`: schedule recurring spaced-review calendar events
//! - `model-routing-nimble`: fast deterministic triage primitive (`urgent | normal | defer`)
//! - `phone-voice-lock`: one-tap `lock-all` emergency stop for a project's host runners

use chrono::{Duration, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use taskflow_agents::agent_auth::RequireAgent;
use umbral::orm::ForeignKey;
use umbral::web::{Json, Path, StatusCode};
use umbral_auth::RequireAuth;

use crate::models::{
    CalendarEvent, CalendarEventStatus, CalendarOwnerKind, CalendarRecurrenceKind,
    CalendarTriggerKind, HostRunner, host_runner,
};

type ApiError = (StatusCode, Json<Value>);
type ApiResult = Result<(StatusCode, Json<Value>), ApiError>;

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

// ---------------------------------------------------------------------------
// 1. Mini-loop workflow template + supervisor role hierarchy
// ---------------------------------------------------------------------------

fn mini_loop_template_json() -> Value {
    json!({
        "key": "mini-loop",
        "name": "Mini-loop: Plan -> Execute -> Review -> Backcast -> Supervise -> Maintain",
        "roles": [
            { "role": "worker", "reports_to": "orchestrator", "responsibility": "Execute bounded task slices with tests." },
            { "role": "orchestrator", "reports_to": "supervisor", "responsibility": "Assign lanes, integrate diffs, log backcast checkpoints." },
            { "role": "supervisor", "reports_to": "human", "responsibility": "Watch convergence, resolve drift warnings (2 misses), escalate at 3 misses." },
            { "role": "human", "reports_to": null, "responsibility": "Approve outward actions, budgets, and escalated tracks." }
        ],
        "steps": [
            { "key": "plan", "title": "Plan & criteria", "owner_role": "orchestrator", "detail": "Define north-star, success criteria, and bounded lane assignments." },
            { "key": "execute", "title": "Execute slice", "owner_role": "worker", "detail": "Implement minimal change with focused automated tests." },
            { "key": "review", "title": "Review & verify", "owner_role": "supervisor", "detail": "Check contracts, tests, security boundaries, and regressions." },
            { "key": "backcast", "title": "Backcast checkpoint", "owner_role": "orchestrator", "detail": "Log closer / unchanged / further with concrete evidence via log_track_checkpoint." },
            { "key": "supervise", "title": "Convergence check", "owner_role": "supervisor", "detail": "2 consecutive misses warn; 3 misses escalate to human." },
            { "key": "maintain", "title": "Retro & spaced review", "owner_role": "worker", "detail": "Record lessons in Toolbox memory or schedule a review-loop event." }
        ]
    })
}

/// GET /api/taskflow/workflows/templates/mini-loop
pub async fn mini_loop_template(RequireAuth(_user_id): RequireAuth<i64>) -> ApiResult {
    Ok((StatusCode::OK, Json(mini_loop_template_json())))
}

/// GET /api/taskflow/agents/workflows/templates/mini-loop
pub async fn agent_mini_loop_template(RequireAgent(_agent): RequireAgent) -> ApiResult {
    Ok((StatusCode::OK, Json(mini_loop_template_json())))
}

// ---------------------------------------------------------------------------
// 2. Self-improvement / spaced-review calendar loop
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct ReviewLoopPayload {
    pub title: String,
    #[serde(default)]
    pub note: String,
    /// Recurrence interval in minutes (default: 1440 = daily).
    pub interval_minutes: Option<i64>,
    pub target_agent_id: Option<i64>,
    pub linked_task_id: Option<i64>,
}

async fn create_review_loop_core(
    project_id: i64,
    payload: ReviewLoopPayload,
    user_id: Option<i64>,
    agent_id: Option<i64>,
) -> ApiResult {
    let title = payload.title.trim().to_string();
    if title.is_empty() || title.len() > 200 {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_title"));
    }
    let interval = payload.interval_minutes.unwrap_or(1440).clamp(15, 60 * 24 * 30);
    let now = Utc::now();
    let scheduled_at = now + Duration::minutes(interval);
    let owner_agent_id = payload.target_agent_id.or(agent_id);
    let owner_kind = if owner_agent_id.is_some() {
        CalendarOwnerKind::Agent
    } else {
        CalendarOwnerKind::User
    };
    let created = CalendarEvent::objects()
        .create(CalendarEvent {
            id: 0,
            project: ForeignKey::new(project_id),
            owner_kind,
            owner_agent_id,
            owner_user: if owner_kind == CalendarOwnerKind::User {
                user_id.map(ForeignKey::new)
            } else {
                None
            },
            created_by_kind: if user_id.is_some() {
                CalendarOwnerKind::User
            } else {
                CalendarOwnerKind::Agent
            },
            created_by_agent_id: agent_id,
            created_by_user: user_id.map(ForeignKey::new),
            title,
            note: payload.note.trim().to_string(),
            trigger_kind: CalendarTriggerKind::AtTime,
            scheduled_at,
            timezone: "UTC".to_string(),
            recurrence_kind: CalendarRecurrenceKind::Interval,
            recurrence_interval_minutes: Some(interval),
            recurrence_cron: None,
            repeat_until_ack_minutes: None,
            status: CalendarEventStatus::Scheduled,
            linked_task_id: payload.linked_task_id,
            linked_message_id: None,
            linked_channel_id: None,
            source: "review_loop".to_string(),
            delivered_at: None,
            acknowledged_at: None,
            closing_note: None,
            snoozed_until: None,
            delivery_count: 0,
            last_error: None,
            created_at: Some(now),
            updated_at: Some(now),
        })
        .await
        .map_err(internal)?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "id": created.id,
            "title": created.title,
            "interval_minutes": interval,
            "scheduled_at": created.scheduled_at,
            "source": created.source,
        })),
    ))
}

/// POST /api/taskflow/review-loop/{project}
pub async fn schedule_review_loop(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Json(payload): Json<ReviewLoopPayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    create_review_loop_core(project_id, payload, Some(user_id), None).await
}

/// POST /api/taskflow/agents/review-loop
pub async fn agent_schedule_review_loop(
    RequireAgent(agent): RequireAgent,
    Json(payload): Json<ReviewLoopPayload>,
) -> ApiResult {
    create_review_loop_core(agent.project_id, payload, None, Some(agent.agent_id)).await
}

// ---------------------------------------------------------------------------
// 3. Deterministic nimble triage primitive
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct TriageItem {
    pub id: Value,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: String,
}

#[derive(Debug, Deserialize)]
pub struct TriagePayload {
    pub items: Vec<TriageItem>,
}

const URGENT_TERMS: &[&str] = &[
    "urgent", "critical", "outage", "down", "broken", "security", "leak", "secret",
    "escalat", "blocked", "blocker", "crash", "500", "failed", "failing", "overdue",
];
const DEFER_TERMS: &[&str] = &[
    "nice to have", "later", "someday", "typo", "nit", "wishlist", "low priority",
];

fn score_item(title: &str, body: &str) -> (i64, &'static str, &'static str) {
    let text = format!("{} {}", title, body).to_ascii_lowercase();
    let mut score = 0i64;
    for term in URGENT_TERMS {
        if text.contains(term) {
            score += 3;
        }
    }
    for term in DEFER_TERMS {
        if text.contains(term) {
            score -= 2;
        }
    }
    if score >= 3 {
        (score, "urgent", "big_model_or_human")
    } else if score <= -2 {
        (score, "defer", "batch_later")
    } else {
        (score, "normal", "small_model")
    }
}

fn triage_core(payload: TriagePayload) -> ApiResult {
    let mut urgent = Vec::new();
    let mut normal = Vec::new();
    let mut defer = Vec::new();
    for item in payload.items {
        let (score, bucket, route) = score_item(&item.title, &item.body);
        let entry = json!({
            "id": item.id,
            "title": item.title,
            "score": score,
            "bucket": bucket,
            "suggested_route": route,
        });
        match bucket {
            "urgent" => urgent.push(entry),
            "defer" => defer.push(entry),
            _ => normal.push(entry),
        }
    }
    Ok((
        StatusCode::OK,
        Json(json!({
            "counts": {
                "urgent": urgent.len(),
                "normal": normal.len(),
                "defer": defer.len(),
            },
            "urgent": urgent,
            "normal": normal,
            "defer": defer,
        })),
    ))
}

/// POST /api/taskflow/triage/{project}
pub async fn triage_items(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Json(payload): Json<TriagePayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    triage_core(payload)
}

/// POST /api/taskflow/agents/triage
pub async fn agent_triage_items(
    RequireAgent(_agent): RequireAgent,
    Json(payload): Json<TriagePayload>,
) -> ApiResult {
    triage_core(payload)
}

// ---------------------------------------------------------------------------
// 4. Phone-lock emergency stop: revoke ALL host runners in a project
// ---------------------------------------------------------------------------

/// POST /api/taskflow/hosts/{project}/lock-all
pub async fn lock_all_runners(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let rows = HostRunner::objects()
        .filter(host_runner::PROJECT.eq(project_id))
        .fetch()
        .await
        .map_err(internal)?;
    let now = Utc::now();
    let mut locked = 0usize;
    for mut r in rows {
        if r.revoked_at.is_none() {
            r.revoked_at = Some(now);
            let _ = HostRunner::objects().save(r).await.map_err(internal)?;
            locked += 1;
        }
    }
    Ok((
        StatusCode::OK,
        Json(json!({
            "project_id": project_id,
            "locked_count": locked,
            "locked_at": now,
        })),
    ))
}
