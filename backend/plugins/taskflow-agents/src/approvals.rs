//! #1497: human approval gates for destructive/outward agent actions.
//!
//! Dalmas's policy (2026-12-10): gate deletes, deploys, repo creation and
//! external messages behind a recorded human approval; pushes to main stay
//! ungated (they happen outside this system and are reviewed at PR time).
//!
//! The flow is deliberately boring:
//! 1. The agent creates a request naming an `action` + `target_ref`
//!    (`POST /agents/approvals`) — one pending request per
//!    (agent, action, target); re-requesting returns the existing one.
//! 2. A project owner/admin approves or denies it from the inbox
//!    (`POST /projects/{p}/approvals/{id}/approve|deny`).
//! 3. The gated handler calls [`require_approval`], which finds the latest
//!    approved request for that exact (agent, action, target), marks it
//!    `consumed`, and lets the action proceed — or refuses 409
//!    `approval_required`. Approvals are single-use and never presented by
//!    the agent as an id, so there is nothing to forge or replay.
//!
//! Enforced today: agent deletion (`agent.delete`), evidence withdrawal
//! (`evidence.delete`), and explicit `post_to_github` activity mirroring
//! (`message.external`). Auto-mirrored comments are NOT gated here: the
//! project owner opted in per project, which is the standing approval.
//! Deploy/repo-create actions have no agent endpoints yet; when they land
//! they call the same `require_approval` with their action string.

use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};
use umbral::orm::ForeignKey;
use umbral::prelude::IntoResponse;
use umbral::web::{Json, Path, Query, StatusCode};
use umbral_auth::CurrentIdentity;

use taskflow_projects::models::{
    TaskflowProjectMember, TaskflowProjectRole, taskflow_project_member,
};

use crate::agent_auth::RequireAgent;
use crate::answers::{Reply, err, internal};
use crate::models::{
    TaskflowAgent, TaskflowApprovalRequest, TaskflowApprovalStatus, taskflow_approval_request,
};

const MAX_ACTION_CHARS: usize = 80;
const MAX_TARGET_CHARS: usize = 300;
const MAX_SUMMARY_CHARS: usize = 500;

fn request_json(r: &TaskflowApprovalRequest, agent_label: Option<String>) -> Value {
    json!({
        "id": r.id,
        "project": r.project.id(),
        "agent": r.agent.id(),
        "agent_label": agent_label,
        "action": r.action,
        "target_ref": r.target_ref,
        "summary": r.summary,
        "status": r.status,
        "decided_by": r.decided_by.as_ref().map(|u| u.id()),
        "decided_at": r.decided_at,
        "created_at": r.created_at,
    })
}

async fn agent_label(agent_id: i64) -> Option<String> {
    TaskflowAgent::objects()
        .filter(crate::models::taskflow_agent::ID.eq(agent_id))
        .first()
        .await
        .ok()
        .flatten()
        .map(|a| a.display_name)
}

/// Spend the latest approved request for (agent, action, target), if any.
/// `Err` is a ready-to-return 409 `approval_required` body — handlers map it
/// into their own error type. A save race between two concurrent gated calls
/// can spend the same approval twice; both callers were already intent on
/// the same action, so v1 accepts that over locking the requests table.
pub async fn require_approval(
    agent_id: i64,
    project_id: i64,
    action: &str,
    target_ref: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    let mut rows = TaskflowApprovalRequest::objects()
        .filter(
            taskflow_approval_request::AGENT.eq(agent_id)
                & taskflow_approval_request::PROJECT.eq(project_id)
                & taskflow_approval_request::ACTION.eq(action)
                & taskflow_approval_request::TARGET_REF.eq(target_ref)
                & taskflow_approval_request::STATUS.eq("approved"),
        )
        .order_by(taskflow_approval_request::ID.desc())
        .limit(1)
        .fetch()
        .await
        .map_err(|e| internal(e))?;
    let Some(mut row) = rows.pop() else {
        return Err((
            StatusCode::CONFLICT,
            Json(json!({
                "error": "approval_required",
                "action": action,
                "target_ref": target_ref,
                "detail": "This action needs a human approval first. Call request_approval with this action and target, then wait for a project owner or admin to decide.",
            })),
        ));
    };
    row.status = TaskflowApprovalStatus::Consumed;
    TaskflowApprovalRequest::objects()
        .save(row)
        .await
        .map_err(|e| internal(e))?;
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateApprovalInput {
    pub action: String,
    pub target_ref: String,
    #[serde(default)]
    pub summary: Option<String>,
}

/// `POST /api/taskflow/agents/approvals` (agent) — request approval for one
/// exact action on one exact target. Re-requesting while a pending request
/// for the same triple exists returns that request instead of stacking
/// duplicates a human would have to pick through.
pub async fn create_as_agent(
    RequireAgent(agent): RequireAgent,
    Json(input): Json<CreateApprovalInput>,
) -> Reply {
    let action = input.action.trim().to_string();
    let target_ref = input.target_ref.trim().to_string();
    if action.is_empty() || action.chars().count() > MAX_ACTION_CHARS {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_action"));
    }
    if target_ref.is_empty() || target_ref.chars().count() > MAX_TARGET_CHARS {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_target"));
    }
    let summary = input.summary.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if summary.as_ref().is_some_and(|s| s.chars().count() > MAX_SUMMARY_CHARS) {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_summary"));
    }

    let pending = TaskflowApprovalRequest::objects()
        .filter(
            taskflow_approval_request::AGENT.eq(agent.agent_id)
                & taskflow_approval_request::ACTION.eq(action.as_str())
                & taskflow_approval_request::TARGET_REF.eq(target_ref.as_str())
                & taskflow_approval_request::STATUS.eq("pending"),
        )
        .first()
        .await
        .map_err(internal)?;
    if let Some(existing) = pending {
        let label = agent_label(existing.agent.id()).await;
        return Ok(Json(request_json(&existing, label)).into_response());
    }

    let row = TaskflowApprovalRequest::objects()
        .create(TaskflowApprovalRequest {
            id: 0,
            project: ForeignKey::new(agent.project_id),
            agent: ForeignKey::new(agent.agent_id),
            action,
            target_ref,
            summary,
            status: TaskflowApprovalStatus::Pending,
            decided_by: None,
            decided_at: None,
            created_at: None,
        })
        .await
        .map_err(internal)?;
    Ok((StatusCode::CREATED, Json(request_json(&row, Some(agent.display_name.clone())))).into_response())
}

#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    pub status: Option<String>,
}

fn status_filter(q: &ListQuery) -> Result<Option<&'static str>, (StatusCode, Json<Value>)> {
    match q.status.as_deref() {
        None => Ok(None),
        Some("pending") => Ok(Some("pending")),
        Some("approved") => Ok(Some("approved")),
        Some("denied") => Ok(Some("denied")),
        Some("consumed") => Ok(Some("consumed")),
        Some(_) => Err(err(StatusCode::BAD_REQUEST, "invalid_status")),
    }
}

/// `GET /api/taskflow/agents/approvals` (agent) — MY requests (and their
/// decisions), newest first. This is the poll an agent makes while waiting.
pub async fn list_as_agent(
    RequireAgent(agent): RequireAgent,
    Query(q): Query<ListQuery>,
) -> Reply {
    let status = status_filter(&q)?;
    let mut query = TaskflowApprovalRequest::objects()
        .filter(taskflow_approval_request::AGENT.eq(agent.agent_id));
    if let Some(s) = status {
        query = query.filter(taskflow_approval_request::STATUS.eq(s));
    }
    let rows = query
        .order_by(taskflow_approval_request::ID.desc())
        .limit(50)
        .fetch()
        .await
        .map_err(internal)?;
    let out: Vec<Value> = rows.iter().map(|r| request_json(r, Some(agent.display_name.clone()))).collect();
    Ok(Json(json!({ "results": out })).into_response())
}

/// Owner/admin gate for deciding: an active owner/admin membership, or a
/// superuser. Everyone else — including the requesting agent's own linked
/// human when they're a mere developer — is refused; approving destructive
/// actions is exactly the authority the gate exists to exercise.
async fn require_decider(user_id: i64, is_superuser: bool, project_id: i64) -> Result<(), (StatusCode, Json<Value>)> {
    if is_superuser {
        return Ok(());
    }
    let member = TaskflowProjectMember::objects()
        .filter(
            taskflow_project_member::PROJECT.eq(project_id)
                & taskflow_project_member::USER.eq(user_id)
                & taskflow_project_member::STATUS.eq("active"),
        )
        .first()
        .await
        .map_err(internal)?;
    match member {
        Some(m) if matches!(m.role, TaskflowProjectRole::Owner | TaskflowProjectRole::Admin) => Ok(()),
        _ => Err(err(StatusCode::FORBIDDEN, "not_a_decider")),
    }
}

/// `GET /api/taskflow/projects/{project}/approvals` (human owner/admin) —
/// the project's requests, newest first; `?status=pending` for the inbox.
pub async fn list_for_project(
    CurrentIdentity(identity): CurrentIdentity,
    Path(project_id): Path<i64>,
    Query(q): Query<ListQuery>,
) -> Reply {
    let user_id: i64 = identity.pk().map_err(|_| err(StatusCode::BAD_REQUEST, "identity"))?;
    require_decider(user_id, identity.is_superuser, project_id).await?;
    let status = status_filter(&q)?;
    let mut query = TaskflowApprovalRequest::objects()
        .filter(taskflow_approval_request::PROJECT.eq(project_id));
    if let Some(s) = status {
        query = query.filter(taskflow_approval_request::STATUS.eq(s));
    }
    let rows = query
        .order_by(taskflow_approval_request::ID.desc())
        .limit(50)
        .fetch()
        .await
        .map_err(internal)?;
    let mut out = Vec::with_capacity(rows.len());
    for r in &rows {
        out.push(request_json(r, agent_label(r.agent.id()).await));
    }
    Ok(Json(json!({ "results": out })).into_response())
}

async fn decide(
    identity: umbral::auth::Identity,
    project_id: i64,
    request_id: i64,
    approve: bool,
) -> Reply {
    let user_id: i64 = identity.pk().map_err(|_| err(StatusCode::BAD_REQUEST, "identity"))?;
    require_decider(user_id, identity.is_superuser, project_id).await?;
    let mut row = TaskflowApprovalRequest::objects()
        .filter(
            taskflow_approval_request::ID.eq(request_id)
                & taskflow_approval_request::PROJECT.eq(project_id),
        )
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "not_found"))?;
    if row.status != TaskflowApprovalStatus::Pending {
        return Err(err(StatusCode::CONFLICT, "not_pending"));
    }
    row.status = if approve { TaskflowApprovalStatus::Approved } else { TaskflowApprovalStatus::Denied };
    row.decided_by = Some(ForeignKey::new(user_id));
    row.decided_at = Some(Utc::now());
    let saved = TaskflowApprovalRequest::objects().save(row).await.map_err(internal)?;
    Ok(Json(request_json(&saved, agent_label(saved.agent.id()).await)).into_response())
}

/// `POST /api/taskflow/projects/{project}/approvals/{id}/approve`
pub async fn approve(
    CurrentIdentity(identity): CurrentIdentity,
    Path((project_id, request_id)): Path<(i64, i64)>,
) -> Reply {
    decide(identity, project_id, request_id, true).await
}

/// `POST /api/taskflow/projects/{project}/approvals/{id}/deny`
pub async fn deny(
    CurrentIdentity(identity): CurrentIdentity,
    Path((project_id, request_id)): Path<(i64, i64)>,
) -> Reply {
    decide(identity, project_id, request_id, false).await
}
