//! #TSK1645 (`tracks-goals` + `backcast-truth-detector`): Goal layer above
//! tasks with backcast checkpoints and automatic drift detection.
//!
//! Each `Track` holds a north-star goal, success criteria, linked task ids,
//! round counter, consecutive non-advancing streak, and optional budgets.
//! Every milestone records a `TrackCheckpoint` with a verdict:
//! - `closer` -> resets `consecutive_non_advancing` to `0`
//! - `unchanged` / `further` -> increments `consecutive_non_advancing`
//!   - **2 misses:** raises `truth_flag = "warning"` and posts a drift warning
//!     to the track's room (or project public room)
//!   - **3+ misses:** raises `truth_flag = "escalated"`, transitions the track
//!     to `escalated`, and posts an `Urgent` escalation message to the room

use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};
use taskflow_agents::agent_auth::RequireAgent;
use taskflow_agents::models::{
    TaskflowAgentChannel, TaskflowAgentMessage, TaskflowChannelMemberKind,
    TaskflowMessagePriority, taskflow_agent_channel,
};
use umbral::orm::ForeignKey;
use umbral::web::{Json, Path, Query, StatusCode};
use umbral_auth::RequireAuth;

use crate::models::{
    Track, TrackCheckpoint, TrackCheckpointVerdict, TrackStatus, track, track_checkpoint,
};

type ApiError = (StatusCode, Json<Value>);
type ApiResult = Result<(StatusCode, Json<Value>), ApiError>;

const MAX_TITLE_LEN: usize = 200;
const MAX_NORTH_STAR_LEN: usize = 2000;
const MAX_CRITERIA_LEN: usize = 4000;
const MAX_EVIDENCE_LEN: usize = 8000;
const MAX_NEXT_STEP_LEN: usize = 2000;
const DRIFT_WARNING_THRESHOLD: i64 = 2;
const DRIFT_ESCALATE_THRESHOLD: i64 = 3;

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

fn status_str(s: TrackStatus) -> &'static str {
    match s {
        TrackStatus::Active => "active",
        TrackStatus::Paused => "paused",
        TrackStatus::Completed => "completed",
        TrackStatus::Escalated => "escalated",
    }
}

fn parse_status(raw: &str) -> Result<TrackStatus, ApiError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "active" => Ok(TrackStatus::Active),
        "paused" => Ok(TrackStatus::Paused),
        "completed" => Ok(TrackStatus::Completed),
        "escalated" => Ok(TrackStatus::Escalated),
        _ => Err(err(StatusCode::BAD_REQUEST, "invalid_status")),
    }
}

fn verdict_str(v: TrackCheckpointVerdict) -> &'static str {
    match v {
        TrackCheckpointVerdict::Closer => "closer",
        TrackCheckpointVerdict::Unchanged => "unchanged",
        TrackCheckpointVerdict::Further => "further",
    }
}

fn parse_verdict(raw: &str) -> Result<TrackCheckpointVerdict, ApiError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "closer" => Ok(TrackCheckpointVerdict::Closer),
        "unchanged" => Ok(TrackCheckpointVerdict::Unchanged),
        "further" => Ok(TrackCheckpointVerdict::Further),
        _ => Err(err(StatusCode::BAD_REQUEST, "invalid_verdict")),
    }
}

fn truth_flag_for(streak: i64) -> &'static str {
    if streak >= DRIFT_ESCALATE_THRESHOLD {
        "escalated"
    } else if streak >= DRIFT_WARNING_THRESHOLD {
        "warning"
    } else {
        "on_track"
    }
}

fn parse_linked_tasks(raw: Option<&str>) -> Vec<i64> {
    raw.and_then(|s| serde_json::from_str::<Vec<i64>>(s).ok())
        .unwrap_or_default()
}

fn serialize_linked_tasks(ids: Option<&[i64]>) -> Option<String> {
    ids.map(|slice| {
        let mut clean = Vec::with_capacity(slice.len());
        for &id in slice {
            if id > 0 && !clean.contains(&id) {
                clean.push(id);
            }
        }
        serde_json::to_string(&clean).unwrap_or_else(|_| "[]".to_string())
    })
}

fn track_json(t: &Track) -> Value {
    json!({
        "id": t.id,
        "project_id": t.project.id(),
        "title": t.title,
        "north_star": t.north_star,
        "success_criteria": t.success_criteria,
        "status": status_str(t.status),
        "round_count": t.round_count,
        "consecutive_non_advancing": t.consecutive_non_advancing,
        "truth_flag": truth_flag_for(t.consecutive_non_advancing),
        "linked_task_ids": parse_linked_tasks(t.linked_task_ids_json.as_deref()),
        "budget_tokens": t.budget_tokens,
        "budget_minutes": t.budget_minutes,
        "linked_channel_id": t.linked_channel_id,
        "created_by_user_id": t.created_by_user.as_ref().map(|fk| fk.id()),
        "created_by_agent_id": t.created_by_agent_id,
        "created_at": t.created_at,
        "updated_at": t.updated_at,
    })
}

fn checkpoint_json(c: &TrackCheckpoint) -> Value {
    json!({
        "id": c.id,
        "track_id": c.track.id(),
        "project_id": c.project.id(),
        "round": c.round,
        "verdict": verdict_str(c.verdict),
        "evidence_markdown": c.evidence_markdown,
        "next_best_step": c.next_best_step,
        "created_by_user_id": c.created_by_user.as_ref().map(|fk| fk.id()),
        "created_by_agent_id": c.created_by_agent_id,
        "created_at": c.created_at,
    })
}

async fn resolve_track_room(project_id: i64, linked_channel_id: Option<i64>) -> Option<i64> {
    if let Some(cid) = linked_channel_id
        && TaskflowAgentChannel::objects()
            .filter(
                taskflow_agent_channel::ID.eq(cid)
                    & taskflow_agent_channel::PROJECT.eq(project_id),
            )
            .first()
            .await
            .ok()
            .flatten()
            .is_some()
    {
        return Some(cid);
    }
    TaskflowAgentChannel::objects()
        .filter(
            taskflow_agent_channel::PROJECT.eq(project_id)
                & taskflow_agent_channel::IS_PUBLIC.eq(true),
        )
        .first()
        .await
        .ok()
        .flatten()
        .map(|c| c.id)
}

async fn post_truth_message(
    project_id: i64,
    t: &Track,
    priority: TaskflowMessagePriority,
    tag: &str,
    text: &str,
) {
    let Some(channel_id) = resolve_track_room(project_id, t.linked_channel_id).await else {
        return;
    };
    let body = format!("[track:#{}] {tag} **{}** — {text}", t.id, t.title);
    let _ = TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            id: 0,
            project: ForeignKey::new(project_id),
            channel: ForeignKey::new(channel_id),
            task: None,
            sender_kind: TaskflowChannelMemberKind::Agent,
            sender_user: None,
            sender_agent: None,
            target_agent: None,
            targets: None,
            sender_label: "Truth Detector".to_string(),
            body_markdown: body,
            priority,
            is_design: false,
            client_nonce: None,
            edited_at: None,
            reply_to: None,
            questions: None,
            thread_root: None,
            in_channel: true,
            created_at: None,
        })
        .await;
}

async fn load_project_track(project_id: i64, track_id: i64) -> Result<Track, ApiError> {
    Track::objects()
        .filter(track::ID.eq(track_id) & track::PROJECT.eq(project_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "track_not_found"))
}

async fn load_track_checkpoints(track_id: i64) -> Result<Vec<Value>, ApiError> {
    let rows = TrackCheckpoint::objects()
        .filter(track_checkpoint::TRACK.eq(track_id))
        .order_by(track_checkpoint::ROUND.asc())
        .fetch()
        .await
        .map_err(internal)?;
    Ok(rows.iter().map(checkpoint_json).collect())
}

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct ListTracksQuery {
    pub status: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateTrackPayload {
    pub title: String,
    #[serde(default)]
    pub north_star: String,
    #[serde(default)]
    pub success_criteria: String,
    pub linked_task_ids: Option<Vec<i64>>,
    pub budget_tokens: Option<i64>,
    pub budget_minutes: Option<i64>,
    pub linked_channel_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateTrackPayload {
    pub title: Option<String>,
    pub north_star: Option<String>,
    pub success_criteria: Option<String>,
    pub status: Option<String>,
    pub linked_task_ids: Option<Vec<i64>>,
    pub budget_tokens: Option<i64>,
    pub budget_minutes: Option<i64>,
    pub linked_channel_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct CreateCheckpointPayload {
    pub verdict: String,
    #[serde(default)]
    pub evidence_markdown: String,
    #[serde(default)]
    pub next_best_step: String,
}

fn validate_track_fields(
    title: &str,
    north_star: &str,
    success_criteria: &str,
    budget_tokens: Option<i64>,
    budget_minutes: Option<i64>,
) -> Result<(), ApiError> {
    if title.is_empty() || title.len() > MAX_TITLE_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_title"));
    }
    if north_star.len() > MAX_NORTH_STAR_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "north_star_too_long"));
    }
    if success_criteria.len() > MAX_CRITERIA_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "success_criteria_too_long"));
    }
    if budget_tokens.is_some_and(|v| v < 0) || budget_minutes.is_some_and(|v| v < 0) {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_budget"));
    }
    Ok(())
}

async fn apply_checkpoint(
    mut t: Track,
    payload: CreateCheckpointPayload,
    user_id: Option<i64>,
    agent_id: Option<i64>,
) -> ApiResult {
    let verdict = parse_verdict(&payload.verdict)?;
    let evidence = payload.evidence_markdown.trim().to_string();
    let next_step = payload.next_best_step.trim().to_string();
    if evidence.len() > MAX_EVIDENCE_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "evidence_too_long"));
    }
    if next_step.len() > MAX_NEXT_STEP_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "next_best_step_too_long"));
    }

    let now = Utc::now();
    let round = t.round_count + 1;
    t.round_count = round;
    match verdict {
        TrackCheckpointVerdict::Closer => {
            t.consecutive_non_advancing = 0;
        }
        TrackCheckpointVerdict::Unchanged | TrackCheckpointVerdict::Further => {
            t.consecutive_non_advancing += 1;
        }
    }
    let streak = t.consecutive_non_advancing;
    let should_escalate = streak >= DRIFT_ESCALATE_THRESHOLD && t.status != TrackStatus::Escalated;
    if should_escalate {
        t.status = TrackStatus::Escalated;
    }
    t.updated_at = Some(now);

    let saved_track = Track::objects().save(t).await.map_err(internal)?;
    let cp = TrackCheckpoint::objects()
        .create(TrackCheckpoint {
            id: 0,
            track: ForeignKey::new(saved_track.id),
            project: ForeignKey::new(saved_track.project.id()),
            round,
            verdict,
            evidence_markdown: evidence,
            next_best_step: next_step,
            created_by_user: user_id.map(ForeignKey::new),
            created_by_agent_id: agent_id,
            created_at: Some(now),
        })
        .await
        .map_err(internal)?;

    if streak == DRIFT_WARNING_THRESHOLD {
        post_truth_message(
            saved_track.project.id(),
            &saved_track,
            TaskflowMessagePriority::Normal,
            "[drift-warning]",
            &format!(
                "Round {round} recorded `{}` ({streak} consecutive non-advancing rounds). Review evidence and adjust approach.",
                verdict_str(verdict)
            ),
        )
        .await;
    } else if should_escalate {
        post_truth_message(
            saved_track.project.id(),
            &saved_track,
            TaskflowMessagePriority::Urgent,
            "[escalated]",
            &format!(
                "Round {round} recorded `{}` ({streak} consecutive non-advancing rounds). Track escalated for human/supervisor review.",
                verdict_str(verdict)
            ),
        )
        .await;
    }

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "checkpoint": checkpoint_json(&cp),
            "track": track_json(&saved_track),
        })),
    ))
}

async fn create_track_core(
    project_id: i64,
    payload: CreateTrackPayload,
    user_id: Option<i64>,
    agent_id: Option<i64>,
) -> ApiResult {
    let title = payload.title.trim().to_string();
    let north_star = payload.north_star.trim().to_string();
    let success_criteria = payload.success_criteria.trim().to_string();
    validate_track_fields(
        &title,
        &north_star,
        &success_criteria,
        payload.budget_tokens,
        payload.budget_minutes,
    )?;
    let now = Utc::now();
    let created = Track::objects()
        .create(Track {
            id: 0,
            project: ForeignKey::new(project_id),
            title,
            north_star,
            success_criteria,
            status: TrackStatus::Active,
            round_count: 0,
            consecutive_non_advancing: 0,
            linked_task_ids_json: serialize_linked_tasks(payload.linked_task_ids.as_deref()),
            budget_tokens: payload.budget_tokens,
            budget_minutes: payload.budget_minutes,
            linked_channel_id: payload.linked_channel_id,
            created_by_user: user_id.map(ForeignKey::new),
            created_by_agent_id: agent_id,
            created_at: Some(now),
            updated_at: Some(now),
        })
        .await
        .map_err(internal)?;
    Ok((StatusCode::CREATED, Json(track_json(&created))))
}

// ---------------------------------------------------------------------------
// Human handlers
// ---------------------------------------------------------------------------

/// GET /api/taskflow/tracks/{project}
pub async fn list_tracks(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Query(query): Query<ListTracksQuery>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let status_filter = query
        .status
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(parse_status)
        .transpose()?;
    let rows = Track::objects()
        .filter(track::PROJECT.eq(project_id))
        .order_by(track::ID.desc())
        .fetch()
        .await
        .map_err(internal)?;
    let out: Vec<Value> = rows
        .iter()
        .filter(|t| status_filter.is_none_or(|s| t.status == s))
        .map(track_json)
        .collect();
    Ok((StatusCode::OK, Json(json!({ "tracks": out }))))
}

/// POST /api/taskflow/tracks/{project}
pub async fn create_track(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Json(payload): Json<CreateTrackPayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    create_track_core(project_id, payload, Some(user_id), None).await
}

/// GET /api/taskflow/tracks/{project}/{track_id}
pub async fn get_track(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, track_id)): Path<(i64, i64)>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let t = load_project_track(project_id, track_id).await?;
    let checkpoints = load_track_checkpoints(track_id).await?;
    let mut out = track_json(&t);
    if let Some(obj) = out.as_object_mut() {
        obj.insert("checkpoints".to_string(), json!(checkpoints));
    }
    Ok((StatusCode::OK, Json(out)))
}

/// PATCH /api/taskflow/tracks/{project}/{track_id}
pub async fn update_track(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, track_id)): Path<(i64, i64)>,
    Json(payload): Json<UpdateTrackPayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let mut t = load_project_track(project_id, track_id).await?;
    if let Some(title) = payload.title {
        t.title = title.trim().to_string();
    }
    if let Some(ns) = payload.north_star {
        t.north_star = ns.trim().to_string();
    }
    if let Some(sc) = payload.success_criteria {
        t.success_criteria = sc.trim().to_string();
    }
    if let Some(st) = payload.status {
        t.status = parse_status(&st)?;
    }
    if let Some(ids) = payload.linked_task_ids {
        t.linked_task_ids_json = serialize_linked_tasks(Some(&ids));
    }
    if let Some(bt) = payload.budget_tokens {
        t.budget_tokens = Some(bt);
    }
    if let Some(bm) = payload.budget_minutes {
        t.budget_minutes = Some(bm);
    }
    if let Some(cid) = payload.linked_channel_id {
        t.linked_channel_id = Some(cid);
    }
    validate_track_fields(
        &t.title,
        &t.north_star,
        &t.success_criteria,
        t.budget_tokens,
        t.budget_minutes,
    )?;
    t.updated_at = Some(Utc::now());
    let saved = Track::objects().save(t).await.map_err(internal)?;
    Ok((StatusCode::OK, Json(track_json(&saved))))
}

/// DELETE /api/taskflow/tracks/{project}/{track_id}
pub async fn delete_track(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, track_id)): Path<(i64, i64)>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let _ = load_project_track(project_id, track_id).await?;
    Track::objects()
        .filter(track::ID.eq(track_id) & track::PROJECT.eq(project_id))
        .delete()
        .await
        .map_err(internal)?;
    Ok((StatusCode::OK, Json(json!({ "deleted": track_id }))))
}

/// POST /api/taskflow/tracks/{project}/{track_id}/checkpoints
pub async fn create_checkpoint(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, track_id)): Path<(i64, i64)>,
    Json(payload): Json<CreateCheckpointPayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let t = load_project_track(project_id, track_id).await?;
    apply_checkpoint(t, payload, Some(user_id), None).await
}

// ---------------------------------------------------------------------------
// Agent handlers
// ---------------------------------------------------------------------------

/// GET /api/taskflow/agents/tracks
pub async fn agent_list_tracks(
    RequireAgent(agent): RequireAgent,
    Query(query): Query<ListTracksQuery>,
) -> ApiResult {
    let status_filter = query
        .status
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(parse_status)
        .transpose()?;
    let rows = Track::objects()
        .filter(track::PROJECT.eq(agent.project_id))
        .order_by(track::ID.desc())
        .fetch()
        .await
        .map_err(internal)?;
    let out: Vec<Value> = rows
        .iter()
        .filter(|t| status_filter.is_none_or(|s| t.status == s))
        .map(track_json)
        .collect();
    Ok((StatusCode::OK, Json(json!({ "tracks": out }))))
}

/// POST /api/taskflow/agents/tracks
pub async fn agent_create_track(
    RequireAgent(agent): RequireAgent,
    Json(payload): Json<CreateTrackPayload>,
) -> ApiResult {
    create_track_core(agent.project_id, payload, None, Some(agent.agent_id)).await
}

/// GET /api/taskflow/agents/tracks/{track_id}
pub async fn agent_get_track(
    RequireAgent(agent): RequireAgent,
    Path(track_id): Path<i64>,
) -> ApiResult {
    let t = load_project_track(agent.project_id, track_id).await?;
    let checkpoints = load_track_checkpoints(track_id).await?;
    let mut out = track_json(&t);
    if let Some(obj) = out.as_object_mut() {
        obj.insert("checkpoints".to_string(), json!(checkpoints));
    }
    Ok((StatusCode::OK, Json(out)))
}

/// POST /api/taskflow/agents/tracks/{track_id}/checkpoints
pub async fn agent_create_checkpoint(
    RequireAgent(agent): RequireAgent,
    Path(track_id): Path<i64>,
    Json(payload): Json<CreateCheckpointPayload>,
) -> ApiResult {
    let t = load_project_track(agent.project_id, track_id).await?;
    apply_checkpoint(t, payload, None, Some(agent.agent_id)).await
}

async fn analytics_core(project_id: i64) -> ApiResult {
    use taskflow_tasks::models::{TaskflowTask, TaskflowTaskStatus, taskflow_task};

    let tracks = Track::objects()
        .filter(track::PROJECT.eq(project_id))
        .fetch()
        .await
        .map_err(internal)?;
    let checkpoints = TrackCheckpoint::objects()
        .filter(track_checkpoint::PROJECT.eq(project_id))
        .fetch()
        .await
        .map_err(internal)?;
    let tasks = TaskflowTask::objects()
        .filter(taskflow_task::PROJECT.eq(project_id))
        .fetch()
        .await
        .map_err(internal)?;
    let task_done: std::collections::HashSet<i64> = tasks
        .iter()
        .filter(|t| t.status == TaskflowTaskStatus::Done)
        .map(|t| t.id)
        .collect();

    let mut active = 0i64;
    let mut paused = 0i64;
    let mut completed = 0i64;
    let mut escalated = 0i64;
    let mut linked_total = 0i64;
    let mut linked_done = 0i64;
    let mut by_track = Vec::with_capacity(tracks.len());

    for t in &tracks {
        match t.status {
            TrackStatus::Active => active += 1,
            TrackStatus::Paused => paused += 1,
            TrackStatus::Completed => completed += 1,
            TrackStatus::Escalated => escalated += 1,
        }
        let ids = parse_linked_tasks(t.linked_task_ids_json.as_deref());
        let done_here = ids.iter().filter(|id| task_done.contains(id)).count() as i64;
        linked_total += ids.len() as i64;
        linked_done += done_here;
        by_track.push(json!({
            "id": t.id,
            "title": t.title,
            "status": status_str(t.status),
            "truth_flag": truth_flag_for(t.consecutive_non_advancing),
            "round_count": t.round_count,
            "linked_tasks_total": ids.len(),
            "linked_tasks_done": done_here,
        }));
    }

    let mut closer = 0i64;
    let mut unchanged = 0i64;
    let mut further = 0i64;
    for cp in &checkpoints {
        match cp.verdict {
            TrackCheckpointVerdict::Closer => closer += 1,
            TrackCheckpointVerdict::Unchanged => unchanged += 1,
            TrackCheckpointVerdict::Further => further += 1,
        }
    }

    let completion_rate = if linked_total > 0 {
        (linked_done as f64 / linked_total as f64 * 1000.0).round() / 1000.0
    } else {
        0.0
    };

    Ok((
        StatusCode::OK,
        Json(json!({
            "project_id": project_id,
            "tracks": {
                "total": tracks.len(),
                "active": active,
                "paused": paused,
                "completed": completed,
                "escalated": escalated,
            },
            "checkpoints": {
                "total": checkpoints.len(),
                "closer": closer,
                "unchanged": unchanged,
                "further": further,
            },
            "shipping": {
                "linked_tasks_total": linked_total,
                "linked_tasks_done": linked_done,
                "completion_rate": completion_rate,
            },
            "by_track": by_track,
        })),
    ))
}

/// GET /api/taskflow/tracks/{project}/analytics
pub async fn track_analytics(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    analytics_core(project_id).await
}

/// GET /api/taskflow/agents/tracks/analytics
pub async fn agent_track_analytics(RequireAgent(agent): RequireAgent) -> ApiResult {
    analytics_core(agent.project_id).await
}
