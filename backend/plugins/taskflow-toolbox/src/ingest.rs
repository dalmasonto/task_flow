//! #TSK1645 (`bridges-ingest`): Meeting-bundle ingest endpoint.
//!
//! Accepts a structured meeting/session bundle (`title`, `summary`, optional
//! `transcript`, optional `track_id`, and `action_items[]`) and:
//! 1. Creates a `TaskflowTask` for each action item.
//! 2. Links the created task IDs onto `track_id` if provided.
//! 3. Posts the summary into the project's public room so connected agents see
//!    it immediately through the existing SSE flow.

use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};
use taskflow_agents::agent_auth::RequireAgent;
use taskflow_agents::models::{
    TaskflowAgentChannel, TaskflowAgentMessage, TaskflowChannelMemberKind,
    TaskflowMessagePriority, taskflow_agent_channel,
};
use taskflow_tasks::models::{TaskflowTask, TaskflowTaskPriority, TaskflowTaskStatus};
use umbral::orm::ForeignKey;
use umbral::web::{Json, Path, StatusCode};
use umbral_auth::RequireAuth;

use crate::models::{Track, track};

type ApiError = (StatusCode, Json<Value>);
type ApiResult = Result<(StatusCode, Json<Value>), ApiError>;

const MAX_ACTION_ITEMS: usize = 50;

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

fn parse_priority(raw: Option<&str>) -> TaskflowTaskPriority {
    match raw.unwrap_or("medium").trim().to_ascii_lowercase().as_str() {
        "critical" | "urgent" | "high" => TaskflowTaskPriority::High,
        "low" => TaskflowTaskPriority::Low,
        _ => TaskflowTaskPriority::Normal,
    }
}

#[derive(Debug, Deserialize)]
pub struct BundleActionItem {
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub priority: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct MeetingBundlePayload {
    pub title: String,
    #[serde(default)]
    pub summary: String,
    pub track_id: Option<i64>,
    #[serde(default)]
    pub action_items: Vec<BundleActionItem>,
}

async fn ingest_core(
    project_id: i64,
    payload: MeetingBundlePayload,
    user_id: Option<i64>,
    agent_id: Option<i64>,
) -> ApiResult {
    let title = payload.title.trim().to_string();
    if title.is_empty() || title.len() > 200 {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_title"));
    }
    if payload.action_items.len() > MAX_ACTION_ITEMS {
        return Err(err(StatusCode::BAD_REQUEST, "too_many_action_items"));
    }

    let mut created_tasks = Vec::new();
    let mut created_ids = Vec::new();
    for item in payload.action_items {
        let item_title = item.title.trim().to_string();
        if item_title.is_empty() {
            continue;
        }
        let desc = if item.description.trim().is_empty() {
            format!("From meeting bundle: {title}")
        } else {
            item.description.trim().to_string()
        };
        let task = TaskflowTask::objects()
            .create(TaskflowTask {
                id: 0,
                project: ForeignKey::new(project_id),
                title: item_title,
                description_markdown: Some(desc),
                notes_markdown: None,
                status: TaskflowTaskStatus::NotStarted,
                status_column: Some("not_started".to_string()),
                priority: parse_priority(item.priority.as_deref()),
                sort_order: 0,
                created_by: user_id.map(ForeignKey::new),
                created_by_agent_id: agent_id,
                assigned_user: None,
                assigned_agent_id: None,
                assignee_label: None,
                operator_user: None,
                operator_agent_id: None,
                workflow: None,
                workflow_step: None,
                review_gate: None,
                due_at: None,
                estimate_minutes: None,
                github_repo: None,
                github_issue_number: None,
                github_issue_url: None,
                github_pr_number: None,
                github_pr_url: None,
                github_branch: None,
                ci_state: None,
                ci_url: None,
                ci_failing_json: None,
                ci_checked_at: None,
                closed_at: None,
                created_at: None,
                updated_at: None,
            })
            .await
            .map_err(internal)?;
        created_ids.push(task.id);
        created_tasks.push(json!({
            "id": task.id,
            "title": task.title,
            "status": "not_started",
        }));
    }

    // Link created tasks onto the target Track if requested.
    let mut linked_track_id = None;
    if let Some(tid) = payload.track_id
        && let Some(mut t) = Track::objects()
            .filter(track::ID.eq(tid) & track::PROJECT.eq(project_id))
            .first()
            .await
            .map_err(internal)?
    {
        let mut ids: Vec<i64> = t
            .linked_task_ids_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        for id in &created_ids {
            if !ids.contains(id) {
                ids.push(*id);
            }
        }
        t.linked_task_ids_json = Some(serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_string()));
        t.updated_at = Some(Utc::now());
        let saved = Track::objects().save(t).await.map_err(internal)?;
        linked_track_id = Some(saved.id);
    }

    // Post summary into the project's public room (best effort).
    let mut posted_message_id = None;
    if let Some(room) = TaskflowAgentChannel::objects()
        .filter(
            taskflow_agent_channel::PROJECT.eq(project_id)
                & taskflow_agent_channel::IS_PUBLIC.eq(true),
        )
        .first()
        .await
        .ok()
        .flatten()
    {
        let (summary_redacted, _) = taskflow_agents::secrets::redact_secrets(payload.summary.trim());
        let task_refs = if created_ids.is_empty() {
            String::new()
        } else {
            let joined = created_ids
                .iter()
                .map(|id| format!("#TSK{id}"))
                .collect::<Vec<_>>()
                .join(", ");
            format!("\n\nAction items created: {joined}")
        };
        let body = format!("[bundle] **{title}**\n{summary_redacted}{task_refs}");
        if let Ok(msg) = TaskflowAgentMessage::objects()
            .create(TaskflowAgentMessage {
                id: 0,
                project: ForeignKey::new(project_id),
                channel: ForeignKey::new(room.id),
                task: None,
                sender_kind: if user_id.is_some() {
                    TaskflowChannelMemberKind::User
                } else {
                    TaskflowChannelMemberKind::Agent
                },
                sender_user: user_id.map(ForeignKey::new),
                sender_agent: agent_id.map(ForeignKey::new),
                target_agent: None,
                targets: None,
                sender_label: "Ingest".to_string(),
                body_markdown: body,
                priority: TaskflowMessagePriority::Normal,
                is_design: false,
                client_nonce: None,
                edited_at: None,
                reply_to: None,
                questions: None,
                thread_root: None,
                in_channel: true,
                created_at: None,
            })
            .await
        {
            posted_message_id = Some(msg.id);
        }
    }

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "title": title,
            "tasks_created": created_tasks,
            "linked_track_id": linked_track_id,
            "message_id": posted_message_id,
        })),
    ))
}

/// POST /api/taskflow/ingest/{project}/bundle
pub async fn ingest_bundle(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Json(payload): Json<MeetingBundlePayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    ingest_core(project_id, payload, Some(user_id), None).await
}

/// POST /api/taskflow/agents/ingest/bundle
pub async fn agent_ingest_bundle(
    RequireAgent(agent): RequireAgent,
    Json(payload): Json<MeetingBundlePayload>,
) -> ApiResult {
    ingest_core(agent.project_id, payload, None, Some(agent.agent_id)).await
}
