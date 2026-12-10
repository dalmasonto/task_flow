//! #1498: a task's structured handoff — the channel-state pattern, per task.
//!
//! One short markdown note saying where the task stands (state, branch/PRs,
//! what was verified, next step, open questions). Setting it appends a row;
//! the newest is current and rides `get_task`, so the next agent reads it
//! first instead of hunting for the newest HANDOFF post. Anyone who can
//! see the task may read it; writing is gated like other task work
//! (members for people, `tasks:write` for agents).

use serde::Deserialize;
use serde_json::{Value, json};
use umbral::orm::ForeignKey;
use umbral::prelude::IntoResponse;
use umbral::web::{Json, Path, Query, Response, StatusCode};
use umbral_auth::RequireAuth;

use taskflow_tasks::models::TaskflowTask;
use taskflow_projects::scope::can_access_project;

use crate::agent_auth::RequireAgent;
use crate::answers::{ApiError, Reply, bad, err, internal, user_label};
use crate::models::{
    TaskflowChannelMemberKind, TaskflowTaskHandoff, taskflow_task_handoff,
};
use crate::views::load_task_in_project;

pub const MAX_CHARS: usize = 8000;
const MAX_HISTORY: usize = 50;

pub fn handoff_json(h: &TaskflowTaskHandoff) -> Value {
    json!({
        "id": h.id,
        "task": h.task.id(),
        "body_markdown": h.body_markdown,
        "author_kind": h.author_kind,
        "author_user": h.author_user.as_ref().map(|u| u.id()),
        "author_agent": h.author_agent.as_ref().map(|a| a.id()),
        "author_label": h.author_label,
        "created_at": h.created_at,
    })
}

/// The newest handoff row for a task (also what `get_task` embeds).
pub async fn latest_handoff(task_id: i64) -> Result<Option<TaskflowTaskHandoff>, ApiError> {
    TaskflowTaskHandoff::objects()
        .filter(taskflow_task_handoff::TASK.eq(task_id))
        .order_by(taskflow_task_handoff::ID.desc())
        .first()
        .await
        .map_err(internal)
}

#[derive(Debug, Default, Deserialize)]
pub struct ReadQuery {
    #[serde(default)]
    pub history: bool,
}

async fn read(task: &TaskflowTask, q: &ReadQuery) -> Reply {
    let rows = TaskflowTaskHandoff::objects()
        .filter(taskflow_task_handoff::TASK.eq(task.id))
        .order_by(taskflow_task_handoff::ID.desc())
        .limit(if q.history { MAX_HISTORY as u64 + 1 } else { 1 })
        .fetch()
        .await
        .map_err(internal)?;
    let mut out = json!({ "task": task.id, "current": rows.first().map(handoff_json) });
    if q.history {
        out["history"] = Value::Array(rows.iter().skip(1).take(MAX_HISTORY).map(handoff_json).collect());
    }
    Ok(Json(out).into_response())
}

#[derive(Debug, Deserialize)]
pub struct SetInput {
    pub body_markdown: String,
}

async fn set(
    task: &TaskflowTask,
    kind: TaskflowChannelMemberKind,
    user: Option<i64>,
    agent: Option<i64>,
    label: String,
    input: SetInput,
) -> Reply {
    let body = input.body_markdown.trim().to_string();
    if body.chars().count() > MAX_CHARS {
        return Err(bad("body_markdown", &format!("at most {MAX_CHARS} characters")));
    }
    let row = TaskflowTaskHandoff::objects()
        .create(TaskflowTaskHandoff {
            id: 0,
            project: task.project.clone(),
            task: ForeignKey::new(task.id),
            body_markdown: body,
            author_kind: kind,
            author_user: user.map(ForeignKey::new),
            author_agent: agent.map(ForeignKey::new),
            author_label: label,
            created_at: None,
        })
        .await
        .map_err(internal)?;
    Ok((StatusCode::CREATED, Json(json!({ "current": handoff_json(&row) }))).into_response())
}

async fn member_task(user: i64, task_id: i64) -> Result<TaskflowTask, ApiError> {
    let task = crate::views::load_task(task_id).await.map_err(|s| err(s, "not_found"))?;
    if !can_access_project(user, task.project.id()).await {
        return Err(err(StatusCode::NOT_FOUND, "not_found"));
    }
    Ok(task)
}

/// `GET /api/taskflow/tasks/{task}/handoff[?history=true]`
pub async fn get_as_user(
    RequireAuth(user): RequireAuth<i64>,
    Path(task_id): Path<i64>,
    Query(q): Query<ReadQuery>,
) -> Reply {
    let task = member_task(user, task_id).await?;
    read(&task, &q).await
}

/// `POST /api/taskflow/tasks/{task}/handoff`
pub async fn set_as_user(
    RequireAuth(user): RequireAuth<i64>,
    Path(task_id): Path<i64>,
    Json(input): Json<SetInput>,
) -> Reply {
    let task = member_task(user, task_id).await?;
    let label = user_label(user).await;
    set(&task, TaskflowChannelMemberKind::User, Some(user), None, label, input).await
}

/// `GET /api/taskflow/agents/tasks/{task}/handoff[?history=true]`
pub async fn get_as_agent(
    RequireAgent(agent): RequireAgent,
    Path(task_id): Path<i64>,
    Query(q): Query<ReadQuery>,
) -> Reply {
    let task = load_task_in_project(task_id, agent.project_id).await.map_err(|s| err(s, "not_found"))?;
    read(&task, &q).await
}

/// `POST /api/taskflow/agents/tasks/{task}/handoff` (tasks:write)
pub async fn set_as_agent(
    RequireAgent(agent): RequireAgent,
    Path(task_id): Path<i64>,
    Json(input): Json<SetInput>,
) -> Reply {
    agent
        .require(crate::scopes::TASKS_WRITE)
        .map_err(crate::scopes::CapabilityError::into_status_json)?;
    let task = load_task_in_project(task_id, agent.project_id).await.map_err(|s| err(s, "not_found"))?;
    set(&task, TaskflowChannelMemberKind::Agent, None, Some(agent.agent_id), agent.display_name.clone(), input).await
}
