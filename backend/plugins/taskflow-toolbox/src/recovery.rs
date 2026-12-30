//! #TSK1645 (`continuity-recovery`): Project Recovery Brief endpoint.
//!
//! `GET /api/taskflow/recovery/{project}?stale_ask_hours=24&agent_stale_minutes=30`
//!
//! Returns a structured Recovery Brief JSON summarizing open continuity risks
//! in a project:
//! 1. `orphaned_in_progress_tasks` — `in_progress` tasks that are unassigned or
//!    assigned to a missing, revoked, offline, or stale agent.
//! 2. `overdue_calendar_events` — missed calendar events (freshly reconciled
//!    via `calendar::reconcile_due_events`).
//! 3. `stale_asks` — unanswered messages carrying structured `questions` older
//!    than `stale_ask_hours`, scoped strictly to channels the caller can read.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Duration, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use taskflow_agents::models::{
    TaskflowAgent, TaskflowAgentChannel, TaskflowAgentChannelMember, TaskflowAgentMessage,
    TaskflowAgentStatus, taskflow_agent, taskflow_agent_channel, taskflow_agent_channel_member,
    taskflow_agent_message,
};
use taskflow_tasks::models::{TaskflowTask, TaskflowTaskStatus, taskflow_task};
use umbral::web::{Json, Path, Query, StatusCode};
use umbral_auth::RequireAuth;

use crate::calendar::reconcile_due_events;
use crate::models::{CalendarEventStatus, CalendarOwnerKind};

type ApiError = (StatusCode, Json<Value>);
type ApiResult = Result<(StatusCode, Json<Value>), ApiError>;

const DEFAULT_STALE_ASK_HOURS: i64 = 24;
const MAX_STALE_ASK_HOURS: i64 = 24 * 30;
const DEFAULT_AGENT_STALE_MINUTES: i64 = 30;
const MAX_AGENT_STALE_MINUTES: i64 = 24 * 60 * 7;
const PREVIEW_MAX_CHARS: usize = 200;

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

fn agent_status_str(status: TaskflowAgentStatus) -> &'static str {
    match status {
        TaskflowAgentStatus::Offline => "offline",
        TaskflowAgentStatus::Connected => "connected",
        TaskflowAgentStatus::Idle => "idle",
        TaskflowAgentStatus::Busy => "busy",
        TaskflowAgentStatus::Blocked => "blocked",
        TaskflowAgentStatus::Revoked => "revoked",
    }
}

fn truncate_preview(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.chars().count() <= PREVIEW_MAX_CHARS {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(PREVIEW_MAX_CHARS).collect();
    out.push('…');
    out
}

fn count_questions(raw: &str) -> usize {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|v| v.get("questions").and_then(Value::as_array).map(|a| a.len()))
        .unwrap_or(0)
}

#[derive(Debug, Deserialize)]
pub struct RecoveryQuery {
    /// Age threshold (hours) for unanswered `questions` messages. Default: 24.
    pub stale_ask_hours: Option<i64>,
    /// Heartbeat staleness threshold (minutes) for non-offline agents holding
    /// `in_progress` tasks. Default: 30.
    pub agent_stale_minutes: Option<i64>,
}

fn orphan_reason(
    task: &TaskflowTask,
    agents_by_id: &HashMap<i64, &TaskflowAgent>,
    stale_before: DateTime<Utc>,
) -> Option<(&'static str, Option<&'static str>, Option<DateTime<Utc>>)> {
    match task.assigned_agent_id {
        Some(agent_id) => match agents_by_id.get(&agent_id) {
            None => Some(("agent_missing", None, None)),
            Some(agent) => match agent.status {
                TaskflowAgentStatus::Revoked => {
                    Some(("agent_revoked", Some("revoked"), agent.last_seen_at))
                }
                TaskflowAgentStatus::Offline => {
                    Some(("agent_offline", Some("offline"), agent.last_seen_at))
                }
                other => {
                    let is_stale = agent.last_seen_at.is_none_or(|t| t < stale_before);
                    if is_stale {
                        Some(("agent_stale", Some(agent_status_str(other)), agent.last_seen_at))
                    } else {
                        None
                    }
                }
            },
        },
        None => {
            if task.assigned_user.is_none() {
                Some(("unassigned", None, None))
            } else {
                None
            }
        }
    }
}

/// GET /api/taskflow/recovery/{project}
pub async fn recovery_brief(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Query(query): Query<RecoveryQuery>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let now = Utc::now();

    let stale_ask_hours = query
        .stale_ask_hours
        .unwrap_or(DEFAULT_STALE_ASK_HOURS)
        .clamp(1, MAX_STALE_ASK_HOURS);
    let agent_stale_minutes = query
        .agent_stale_minutes
        .unwrap_or(DEFAULT_AGENT_STALE_MINUTES)
        .clamp(1, MAX_AGENT_STALE_MINUTES);
    let agent_stale_before = now - Duration::minutes(agent_stale_minutes);
    let ask_stale_before = now - Duration::hours(stale_ask_hours);

    // 1. Orphaned `in_progress` tasks.
    let tasks = TaskflowTask::objects()
        .filter(
            taskflow_task::PROJECT.eq(project_id)
                & taskflow_task::STATUS.eq(TaskflowTaskStatus::InProgress),
        )
        .fetch()
        .await
        .map_err(internal)?;
    let agents = TaskflowAgent::objects()
        .filter(taskflow_agent::PROJECT.eq(project_id))
        .fetch()
        .await
        .map_err(internal)?;
    let agents_by_id: HashMap<i64, &TaskflowAgent> = agents.iter().map(|a| (a.id, a)).collect();

    let mut orphaned_tasks: Vec<Value> = tasks
        .into_iter()
        .filter_map(|t| {
            let (reason, agent_status, agent_last_seen_at) =
                orphan_reason(&t, &agents_by_id, agent_stale_before)?;
            Some(json!({
                "id": t.id,
                "title": t.title,
                "priority": t.priority,
                "assigned_agent_id": t.assigned_agent_id,
                "assignee_label": t.assignee_label,
                "agent_status": agent_status,
                "agent_last_seen_at": agent_last_seen_at,
                "reason": reason,
                "updated_at": t.updated_at,
            }))
        })
        .collect();
    orphaned_tasks.sort_by_key(|v| v["id"].as_i64().unwrap_or(0));

    // 2. Overdue calendar events (freshly reconciled).
    let events = reconcile_due_events(project_id, now).await?;
    let overdue_events: Vec<Value> = events
        .into_iter()
        .filter(|e| e.status == CalendarEventStatus::Overdue)
        .map(|e| {
            let target = e.snoozed_until.unwrap_or(e.scheduled_at);
            let overdue_seconds = (now - target).num_seconds().max(0);
            let owner_kind = match e.owner_kind {
                CalendarOwnerKind::Agent => "agent",
                CalendarOwnerKind::User => "user",
            };
            json!({
                "id": e.id,
                "title": e.title,
                "note": e.note,
                "owner_kind": owner_kind,
                "owner_agent_id": e.owner_agent_id,
                "owner_user_id": e.owner_user.as_ref().map(|u| u.id()),
                "scheduled_at": e.scheduled_at,
                "status": "overdue",
                "linked_task_id": e.linked_task_id,
                "overdue_seconds": overdue_seconds,
            })
        })
        .collect();

    // 3. Stale unanswered asks (structured `questions` messages visible to caller).
    let channels = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::PROJECT.eq(project_id))
        .fetch()
        .await
        .map_err(internal)?;
    let memberships = TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::PROJECT.eq(project_id))
        .fetch()
        .await
        .map_err(internal)?;

    let my_channels: HashSet<i64> = memberships
        .iter()
        .filter(|m| m.user.as_ref().is_some_and(|u| u.id() == user_id))
        .map(|m| m.channel.id())
        .collect();
    let channels_with_users: HashSet<i64> = memberships
        .iter()
        .filter(|m| m.user.is_some())
        .map(|m| m.channel.id())
        .collect();
    let visible_channels: HashSet<i64> = channels
        .into_iter()
        .filter(|c| !c.kind.is_private() || my_channels.contains(&c.id) || !channels_with_users.contains(&c.id))
        .map(|c| c.id)
        .collect();

    // Push channel, `questions IS NOT NULL`, `created_at <= ask_stale_before`,
    // and `reply_to` / `thread_root` lookups into SQL so we never scan the
    // full message table into memory.
    let question_messages = if visible_channels.is_empty() {
        Vec::new()
    } else {
        let visible_ids: Vec<i64> = visible_channels.iter().copied().collect();
        TaskflowAgentMessage::objects()
            .filter(
                taskflow_agent_message::PROJECT.eq(project_id)
                    & taskflow_agent_message::CHANNEL.in_(&visible_ids)
                    & taskflow_agent_message::QUESTIONS.is_not_null()
                    & taskflow_agent_message::CREATED_AT.lte(ask_stale_before),
            )
            .order_by(taskflow_agent_message::ID.asc())
            .fetch()
            .await
            .map_err(internal)?
    };

    let mut answered_ids: HashSet<i64> = HashSet::new();
    if !question_messages.is_empty() {
        let q_ids: Vec<i64> = question_messages.iter().map(|m| m.id).collect();
        let replies = TaskflowAgentMessage::objects()
            .filter(
                taskflow_agent_message::PROJECT.eq(project_id)
                    & (taskflow_agent_message::REPLY_TO.in_(&q_ids)
                        | taskflow_agent_message::THREAD_ROOT.in_(&q_ids)),
            )
            .fetch()
            .await
            .map_err(internal)?;
        for msg in &replies {
            if let Some(parent) = msg.reply_to {
                answered_ids.insert(parent);
            }
            if let Some(root) = msg.thread_root {
                answered_ids.insert(root);
            }
        }
    }

    let stale_asks: Vec<Value> = question_messages
        .into_iter()
        .filter(|m| {
            let Some(ref q) = m.questions else {
                return false;
            };
            if q.trim().is_empty() {
                return false;
            }
            !answered_ids.contains(&m.id)
        })
        .map(|m| {
            let age_hours = m
                .created_at
                .map(|ts| ((now - ts).num_minutes() as f64 / 60.0 * 10.0).round() / 10.0)
                .unwrap_or(0.0);
            let question_count = m.questions.as_deref().map(count_questions).unwrap_or(0);
            json!({
                "message_id": m.id,
                "channel_id": m.channel.id(),
                "task_id": m.task.as_ref().map(|t| t.id()),
                "sender_kind": m.sender_kind,
                "sender_label": m.sender_label,
                "created_at": m.created_at,
                "age_hours": age_hours,
                "preview": truncate_preview(&m.body_markdown),
                "question_count": question_count,
            })
        })
        .collect();

    let total_open_items = orphaned_tasks.len() + overdue_events.len() + stale_asks.len();

    Ok((
        StatusCode::OK,
        Json(json!({
            "project_id": project_id,
            "generated_at": now,
            "thresholds": {
                "stale_ask_hours": stale_ask_hours,
                "agent_stale_minutes": agent_stale_minutes,
            },
            "summary": {
                "orphaned_tasks": orphaned_tasks.len(),
                "overdue_events": overdue_events.len(),
                "stale_asks": stale_asks.len(),
                "total_open_items": total_open_items,
            },
            "orphaned_in_progress_tasks": orphaned_tasks,
            "overdue_calendar_events": overdue_events,
            "stale_asks": stale_asks,
        })),
    ))
}
