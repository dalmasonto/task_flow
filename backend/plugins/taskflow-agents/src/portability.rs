//! #1534: versioned project export/import for moving projects between servers
//! (e.g. `api.taskflow.supercodehive.com` <-> self-hosted instance).
//!
//! Exports project metadata, agent metadata (NEVER credentials/API keys),
//! tasks, task relations, task activity/comments, channels, and messages.
//! Importing creates a new project owned by the authenticated caller and
//! remaps all internal IDs (agents, tasks, channels, messages/replies/threads).

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use umbral::orm::ForeignKey;
use umbral::web::{IntoResponse, Json, Path, Response, StatusCode};
use umbral_auth::{AuthUser, RequireAuth};

use taskflow_projects::models::{
    TaskflowMembershipStatus, TaskflowProject, TaskflowProjectMember, TaskflowProjectRole,
    TaskflowProjectStatus, taskflow_project, taskflow_project_member,
};
use taskflow_tasks::models::{
    TaskflowActorKind, TaskflowTask, TaskflowTaskActivity, TaskflowTaskPriority,
    TaskflowTaskRelation, TaskflowTaskRelationKind, TaskflowTaskStatus, taskflow_task,
    taskflow_task_activity, taskflow_task_relation,
};

use crate::answers::internal;
use crate::models::{
    TaskflowAgent, TaskflowAgentChannel, TaskflowAgentMessage, TaskflowAgentStatus,
    TaskflowChannelKind, TaskflowChannelMemberKind, TaskflowMessagePriority, taskflow_agent,
    taskflow_agent_channel, taskflow_agent_message,
};

type ApiErr = (StatusCode, Json<serde_json::Value>);

fn api_err(status: StatusCode, code: &str, message: impl Into<String>) -> ApiErr {
    (status, Json(json!({ "error": code, "message": message.into() })))
}

pub const FORMAT_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectBundle {
    pub format_version: u32,
    #[serde(default)]
    pub exported_at: Option<DateTime<Utc>>,
    pub project: ExportedProject,
    #[serde(default)]
    pub agents: Vec<ExportedAgent>,
    #[serde(default)]
    pub tasks: Vec<ExportedTask>,
    #[serde(default)]
    pub task_relations: Vec<ExportedTaskRelation>,
    #[serde(default)]
    pub task_activity: Vec<ExportedTaskActivity>,
    #[serde(default)]
    pub channels: Vec<ExportedChannel>,
    #[serde(default)]
    pub messages: Vec<ExportedMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportedProject {
    pub name: String,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub description_markdown: String,
    #[serde(default)]
    pub repository_url: Option<String>,
    #[serde(default)]
    pub default_api_base_url: Option<String>,
    #[serde(default)]
    pub github_repo: Option<String>,
    #[serde(default)]
    pub github_default_branch: Option<String>,
    #[serde(default)]
    pub block_on_failing_ci: bool,
    #[serde(default)]
    pub agent_instructions_markdown: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportedAgent {
    pub id: i64,
    pub display_name: String,
    pub identifier: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub start_command: Option<String>,
    #[serde(default)]
    pub instructions_markdown: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportedTask {
    pub id: i64,
    pub title: String,
    #[serde(default)]
    pub description_markdown: Option<String>,
    #[serde(default)]
    pub notes_markdown: Option<String>,
    #[serde(default)]
    pub status: Option<TaskflowTaskStatus>,
    #[serde(default)]
    pub priority: Option<TaskflowTaskPriority>,
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default)]
    pub assigned_agent_id: Option<i64>,
    #[serde(default)]
    pub operator_agent_id: Option<i64>,
    #[serde(default)]
    pub created_by_agent_id: Option<i64>,
    #[serde(default)]
    pub assignee_label: Option<String>,
    #[serde(default)]
    pub review_gate: Option<String>,
    #[serde(default)]
    pub estimate_minutes: Option<i64>,
    #[serde(default)]
    pub due_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub closed_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub github_repo: Option<String>,
    #[serde(default)]
    pub github_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportedTaskRelation {
    pub source_task: i64,
    pub target_task: i64,
    pub kind: TaskflowTaskRelationKind,
    #[serde(default)]
    pub detail_markdown: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportedTaskActivity {
    #[serde(default)]
    pub task_id: Option<i64>,
    pub actor_kind: TaskflowActorKind,
    #[serde(default)]
    pub actor_agent_id: Option<i64>,
    pub actor_label: String,
    pub action: String,
    #[serde(default)]
    pub body_markdown: Option<String>,
    #[serde(default)]
    pub metadata_json: Option<String>,
    #[serde(default)]
    pub created_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportedChannel {
    pub id: i64,
    pub title: String,
    #[serde(default)]
    pub topic: Option<String>,
    pub kind: TaskflowChannelKind,
    #[serde(default)]
    pub task_id: Option<i64>,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub is_public: bool,
    #[serde(default)]
    pub is_design: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportedMessage {
    pub id: i64,
    pub channel_id: i64,
    #[serde(default)]
    pub task_id: Option<i64>,
    pub sender_kind: TaskflowChannelMemberKind,
    #[serde(default)]
    pub sender_agent_id: Option<i64>,
    pub sender_label: String,
    pub body_markdown: String,
    #[serde(default)]
    pub priority: Option<TaskflowMessagePriority>,
    #[serde(default)]
    pub is_design: bool,
    #[serde(default)]
    pub reply_to: Option<i64>,
    #[serde(default)]
    pub thread_root: Option<i64>,
    #[serde(default = "default_true")]
    pub in_channel: bool,
    #[serde(default)]
    pub created_at: Option<DateTime<Utc>>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
pub struct ImportProjectRequest {
    #[serde(flatten)]
    pub bundle: ProjectBundle,
    #[serde(default)]
    pub name_override: Option<String>,
    #[serde(default)]
    pub slug_override: Option<String>,
}

fn slugify(raw: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for c in raw.chars() {
        let lower = c.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "imported-project".to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

async fn unique_project_slug(base: &str) -> Result<String, ApiErr> {
    let candidate = slugify(base);
    if TaskflowProject::objects()
        .filter(taskflow_project::SLUG.eq(&candidate))
        .first()
        .await
        .map_err(internal)?
        .is_none()
    {
        return Ok(candidate);
    }
    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
    Ok(format!("{candidate}-{suffix}"))
}

async fn unique_agent_identifier(base: &str, project_id: i64) -> Result<String, ApiErr> {
    let trimmed: String = base.chars().take(140).collect();
    if !trimmed.is_empty()
        && TaskflowAgent::objects()
            .filter(taskflow_agent::IDENTIFIER.eq(&trimmed))
            .first()
            .await
            .map_err(internal)?
            .is_none()
    {
        return Ok(trimmed);
    }
    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
    Ok(format!("imp-p{project_id}-{suffix}"))
}

async fn require_active_member(user_id: i64, project_id: i64) -> Result<TaskflowProject, ApiErr> {
    let project = TaskflowProject::objects()
        .filter(taskflow_project::ID.eq(project_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| api_err(StatusCode::NOT_FOUND, "not_found", "Project not found."))?;
    let is_owner = project.owner.as_ref().is_some_and(|o| o.id() == user_id);
    if !is_owner {
        let member = TaskflowProjectMember::objects()
            .filter(
                taskflow_project_member::PROJECT.eq(project_id)
                    & taskflow_project_member::USER.eq(user_id)
                    & taskflow_project_member::STATUS.eq("active"),
            )
            .first()
            .await
            .map_err(internal)?;
        if member.is_none() {
            return Err(api_err(StatusCode::FORBIDDEN, "forbidden", "Not a member of this project."));
        }
    }
    Ok(project)
}

/// `GET /api/taskflow/projects/{project}/export` — export a portable JSON bundle
/// of a project (never includes agent credentials or API keys).
pub async fn export_project(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
) -> Result<Response, ApiErr> {
    let project = require_active_member(user_id, project_id).await?;

    let agents = TaskflowAgent::objects()
        .filter(taskflow_agent::PROJECT.eq(project_id))
        .order_by(taskflow_agent::ID.asc())
        .fetch()
        .await
        .map_err(internal)?;

    let tasks = TaskflowTask::objects()
        .filter(taskflow_task::PROJECT.eq(project_id))
        .order_by(taskflow_task::ID.asc())
        .fetch()
        .await
        .map_err(internal)?;

    let task_relations = TaskflowTaskRelation::objects()
        .filter(taskflow_task_relation::PROJECT.eq(project_id))
        .order_by(taskflow_task_relation::ID.asc())
        .fetch()
        .await
        .map_err(internal)?;

    let task_activity = TaskflowTaskActivity::objects()
        .filter(taskflow_task_activity::PROJECT.eq(project_id))
        .order_by(taskflow_task_activity::ID.asc())
        .fetch()
        .await
        .map_err(internal)?;

    let channels = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::PROJECT.eq(project_id))
        .order_by(taskflow_agent_channel::ID.asc())
        .fetch()
        .await
        .map_err(internal)?;

    let messages = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::PROJECT.eq(project_id))
        .order_by(taskflow_agent_message::ID.asc())
        .fetch()
        .await
        .map_err(internal)?;

    let bundle = ProjectBundle {
        format_version: FORMAT_VERSION,
        exported_at: Some(Utc::now()),
        project: ExportedProject {
            name: project.name,
            slug: Some(project.slug),
            description_markdown: project.description_markdown,
            repository_url: project.repository_url,
            default_api_base_url: project.default_api_base_url,
            github_repo: project.github_repo,
            github_default_branch: project.github_default_branch,
            block_on_failing_ci: project.block_on_failing_ci,
            agent_instructions_markdown: project.agent_instructions_markdown,
        },
        agents: agents
            .into_iter()
            .map(|a| ExportedAgent {
                id: a.id,
                display_name: a.display_name,
                identifier: a.identifier,
                provider: a.provider,
                model: a.model,
                start_command: a.start_command,
                instructions_markdown: a.instructions_markdown,
            })
            .collect(),
        tasks: tasks
            .into_iter()
            .map(|t| ExportedTask {
                id: t.id,
                title: t.title,
                description_markdown: t.description_markdown,
                notes_markdown: t.notes_markdown,
                status: Some(t.status),
                priority: Some(t.priority),
                sort_order: t.sort_order,
                assigned_agent_id: t.assigned_agent_id,
                operator_agent_id: t.operator_agent_id,
                created_by_agent_id: t.created_by_agent_id,
                assignee_label: t.assignee_label,
                review_gate: t.review_gate,
                estimate_minutes: t.estimate_minutes,
                due_at: t.due_at,
                closed_at: t.closed_at,
                github_repo: t.github_repo,
                github_branch: t.github_branch,
            })
            .collect(),
        task_relations: task_relations
            .into_iter()
            .map(|r| ExportedTaskRelation {
                source_task: r.source_task.id(),
                target_task: r.target_task.id(),
                kind: r.kind,
                detail_markdown: r.detail_markdown,
            })
            .collect(),
        task_activity: task_activity
            .into_iter()
            .map(|a| ExportedTaskActivity {
                task_id: a.task.map(|t| t.id()),
                actor_kind: a.actor_kind,
                actor_agent_id: a.actor_agent_id,
                actor_label: a.actor_label,
                action: a.action,
                body_markdown: a.body_markdown,
                metadata_json: a.metadata_json,
                created_at: a.created_at,
            })
            .collect(),
        channels: channels
            .into_iter()
            .map(|c| ExportedChannel {
                id: c.id,
                title: c.title,
                topic: c.topic,
                kind: c.kind,
                task_id: c.task.map(|t| t.id()),
                archived: c.archived,
                is_public: c.is_public,
                is_design: c.is_design,
            })
            .collect(),
        messages: messages
            .into_iter()
            .map(|m| ExportedMessage {
                id: m.id,
                channel_id: m.channel.id(),
                task_id: m.task.map(|t| t.id()),
                sender_kind: m.sender_kind,
                sender_agent_id: m.sender_agent.map(|a| a.id()),
                sender_label: m.sender_label,
                body_markdown: m.body_markdown,
                priority: Some(m.priority),
                is_design: m.is_design,
                reply_to: m.reply_to,
                thread_root: m.thread_root,
                in_channel: m.in_channel,
                created_at: m.created_at,
            })
            .collect(),
    };

    Ok(Json(bundle).into_response())
}

/// `POST /api/taskflow/projects/import` — import a versioned project bundle into
/// a new project owned by the caller, remapping all internal IDs.
pub async fn import_project(
    RequireAuth(user_id): RequireAuth<i64>,
    Json(req): Json<ImportProjectRequest>,
) -> Result<Response, ApiErr> {
    let bundle = req.bundle;
    if bundle.format_version != FORMAT_VERSION {
        return Err(api_err(
            StatusCode::BAD_REQUEST,
            "unsupported_format_version",
            format!(
                "Unsupported export format_version {}; expected {FORMAT_VERSION}.",
                bundle.format_version
            ),
        ));
    }
    let name = req
        .name_override
        .unwrap_or_else(|| bundle.project.name.clone())
        .trim()
        .to_string();
    if name.is_empty() {
        return Err(api_err(StatusCode::BAD_REQUEST, "invalid_project", "Project name is required."));
    }
    let raw_slug = req
        .slug_override
        .or_else(|| bundle.project.slug.clone())
        .unwrap_or_else(|| name.clone());
    let slug = unique_project_slug(&raw_slug).await?;
    let now = Utc::now();

    let project = TaskflowProject::objects()
        .create(TaskflowProject {
            id: 0,
            name: name.chars().take(160).collect(),
            slug: slug.clone(),
            description_markdown: bundle.project.description_markdown,
            repository_url: bundle.project.repository_url,
            default_api_base_url: bundle.project.default_api_base_url,
            status: TaskflowProjectStatus::Active,
            owner: Some(ForeignKey::new(user_id)),
            github_repo: bundle.project.github_repo,
            github_linked_by: None,
            github_default_branch: bundle.project.github_default_branch,
            github_auto_mirror: false,
            block_on_failing_ci: bundle.project.block_on_failing_ci,
            agent_instructions_markdown: bundle.project.agent_instructions_markdown,
            agent_instructions_updated_at: Some(now),
            created_at: None,
            updated_at: Some(now),
        })
        .await
        .map_err(internal)?;

    let user = AuthUser::objects()
        .filter(umbral_auth::auth_user::ID.eq(user_id))
        .first()
        .await
        .map_err(internal)?;
    let owner_label = user
        .as_ref()
        .map(|u| u.username.clone())
        .unwrap_or_else(|| format!("user-{user_id}"));
    let owner_email = user.and_then(|u| {
        if u.email.trim().is_empty() {
            None
        } else {
            Some(u.email)
        }
    });

    TaskflowProjectMember::objects()
        .create(TaskflowProjectMember {
            id: 0,
            project: ForeignKey::new(project.id),
            member_key: format!("user:{user_id}"),
            user: Some(ForeignKey::new(user_id)),
            display_name: owner_label.clone(),
            email: owner_email,
            role: TaskflowProjectRole::Owner,
            status: TaskflowMembershipStatus::Active,
            invited_by: Some(ForeignKey::new(user_id)),
            created_at: None,
            joined_at: Some(now),
        })
        .await
        .map_err(internal)?;

    // Import agents (never credentials/keys).
    let mut agent_id_map: HashMap<i64, i64> = HashMap::new();
    for a in &bundle.agents {
        let identifier = unique_agent_identifier(&a.identifier, project.id).await?;
        let created = TaskflowAgent::objects()
            .create(TaskflowAgent {
                id: 0,
                project: ForeignKey::new(project.id),
                display_name: a.display_name.clone(),
                identifier,
                fingerprint: None,
                project_root: None,
                taskflow_file_path: None,
                runtime: None,
                version: None,
                status: TaskflowAgentStatus::Offline,
                linked_by: Some(ForeignKey::new(user_id)),
                linked_user_label: Some(owner_label.clone()),
                provider: a.provider.clone(),
                model: a.model.clone(),
                start_command: a.start_command.clone(),
                last_seen_at: None,
                instructions_markdown: a.instructions_markdown.clone(),
                instructions_updated_at: a.instructions_markdown.as_ref().map(|_| now),
                created_at: None,
            })
            .await
            .map_err(internal)?;
        agent_id_map.insert(a.id, created.id);
    }

    // Import tasks.
    let mut task_id_map: HashMap<i64, i64> = HashMap::new();
    for t in &bundle.tasks {
        let created = TaskflowTask::objects()
            .create(TaskflowTask {
                id: 0,
                project: ForeignKey::new(project.id),
                title: t.title.clone(),
                description_markdown: t.description_markdown.clone(),
                notes_markdown: t.notes_markdown.clone(),
                status: t.status.unwrap_or(TaskflowTaskStatus::NotStarted),
                priority: t.priority.unwrap_or(TaskflowTaskPriority::Normal),
                sort_order: t.sort_order,
                created_by: Some(ForeignKey::new(user_id)),
                assigned_user: None,
                assigned_agent_id: t.assigned_agent_id.and_then(|id| agent_id_map.get(&id).copied()),
                review_gate: t.review_gate.clone(),
                estimate_minutes: t.estimate_minutes,
                operator_user: None,
                operator_agent_id: t.operator_agent_id.and_then(|id| agent_id_map.get(&id).copied()),
                created_by_agent_id: t.created_by_agent_id.and_then(|id| agent_id_map.get(&id).copied()),
                assignee_label: t.assignee_label.clone(),
                due_at: t.due_at,
                closed_at: t.closed_at,
                github_issue_number: None,
                github_issue_url: None,
                github_repo: t.github_repo.clone(),
                github_branch: t.github_branch.clone(),
                github_pr_number: None,
                github_pr_url: None,
                ci_state: None,
                ci_url: None,
                ci_checked_at: None,
                ci_failing_json: None,
                workflow: None,
                workflow_step: None,
                status_column: None,
                created_at: None,
                updated_at: None,
            })
            .await
            .map_err(internal)?;
        task_id_map.insert(t.id, created.id);
    }

    // Import task relations (skipping dangling references).
    let mut relations_imported = 0usize;
    for r in &bundle.task_relations {
        let (Some(&src), Some(&dst)) = (task_id_map.get(&r.source_task), task_id_map.get(&r.target_task)) else {
            continue;
        };
        if src == dst {
            continue;
        }
        let created = TaskflowTaskRelation::objects()
            .create(TaskflowTaskRelation {
                id: 0,
                project: ForeignKey::new(project.id),
                source_task: ForeignKey::new(src),
                target_task: ForeignKey::new(dst),
                kind: r.kind,
                detail_markdown: r.detail_markdown.clone(),
                created_at: None,
            })
            .await;
        if created.is_ok() {
            relations_imported += 1;
        }
    }

    // Import task activity / comments.
    let mut activity_imported = 0usize;
    for a in &bundle.task_activity {
        let remapped_task = a.task_id.and_then(|id| task_id_map.get(&id).copied());
        let created = TaskflowTaskActivity::objects()
            .create(TaskflowTaskActivity {
                id: 0,
                project: ForeignKey::new(project.id),
                task: remapped_task.map(ForeignKey::new),
                actor_kind: a.actor_kind,
                actor_user: None,
                actor_agent_id: a.actor_agent_id.and_then(|id| agent_id_map.get(&id).copied()),
                actor_label: a.actor_label.clone(),
                action: a.action.clone(),
                body_markdown: a.body_markdown.clone(),
                metadata_json: a.metadata_json.clone(),
                created_at: a.created_at,
            })
            .await;
        if created.is_ok() {
            activity_imported += 1;
        }
    }

    // Import channels (reusing auto-created public/design rooms if present).
    let existing_channels = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::PROJECT.eq(project.id))
        .fetch()
        .await
        .map_err(internal)?;
    let existing_public = existing_channels.iter().find(|c| c.is_public).map(|c| c.id);
    let existing_design = existing_channels.iter().find(|c| c.is_design).map(|c| c.id);

    let mut channel_id_map: HashMap<i64, i64> = HashMap::new();
    for c in &bundle.channels {
        if c.is_public {
            if let Some(id) = existing_public {
                channel_id_map.insert(c.id, id);
                continue;
            }
        }
        if c.is_design {
            if let Some(id) = existing_design {
                channel_id_map.insert(c.id, id);
                continue;
            }
        }
        let created = TaskflowAgentChannel::objects()
            .create(TaskflowAgentChannel {
                id: 0,
                project: ForeignKey::new(project.id),
                title: c.title.clone(),
                topic: c.topic.clone(),
                kind: c.kind,
                task: c.task_id.and_then(|id| task_id_map.get(&id).copied()).map(ForeignKey::new),
                created_by_user: Some(ForeignKey::new(user_id)),
                created_by_agent: None,
                archived: c.archived,
                is_public: c.is_public,
                is_design: c.is_design,
                avatar: None,
                created_at: None,
            })
            .await
            .map_err(internal)?;
        channel_id_map.insert(c.id, created.id);
    }

    // Import messages in order, remapping reply_to & thread_root.
    let mut message_id_map: HashMap<i64, i64> = HashMap::new();
    let mut messages_sorted = bundle.messages.clone();
    messages_sorted.sort_by_key(|m| m.id);
    for m in &messages_sorted {
        let Some(&new_channel_id) = channel_id_map.get(&m.channel_id) else {
            continue;
        };
        let created = TaskflowAgentMessage::objects()
            .create(TaskflowAgentMessage {
                id: 0,
                project: ForeignKey::new(project.id),
                channel: ForeignKey::new(new_channel_id),
                task: m.task_id.and_then(|id| task_id_map.get(&id).copied()).map(ForeignKey::new),
                sender_kind: m.sender_kind,
                sender_user: None,
                sender_agent: m
                    .sender_agent_id
                    .and_then(|id| agent_id_map.get(&id).copied())
                    .map(ForeignKey::new),
                target_agent: None,
                targets: None,
                sender_label: m.sender_label.clone(),
                body_markdown: m.body_markdown.clone(),
                priority: m.priority.unwrap_or(TaskflowMessagePriority::Normal),
                is_design: m.is_design,
                client_nonce: None,
                edited_at: None,
                reply_to: m.reply_to.and_then(|id| message_id_map.get(&id).copied()),
                questions: None,
                thread_root: m.thread_root.and_then(|id| message_id_map.get(&id).copied()),
                in_channel: m.in_channel,
                created_at: m.created_at,
            })
            .await
            .map_err(internal)?;
        message_id_map.insert(m.id, created.id);
    }

    let agent_map_json: HashMap<String, i64> =
        agent_id_map.iter().map(|(k, v)| (k.to_string(), *v)).collect();
    let task_map_json: HashMap<String, i64> =
        task_id_map.iter().map(|(k, v)| (k.to_string(), *v)).collect();
    let channel_map_json: HashMap<String, i64> =
        channel_id_map.iter().map(|(k, v)| (k.to_string(), *v)).collect();

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "project": {
                "id": project.id,
                "name": project.name,
                "slug": project.slug,
            },
            "counts": {
                "agents": agent_id_map.len(),
                "tasks": task_id_map.len(),
                "task_relations": relations_imported,
                "task_activity": activity_imported,
                "channels": channel_id_map.len(),
                "messages": message_id_map.len(),
            },
            "id_maps": {
                "agents": agent_map_json,
                "tasks": task_map_json,
                "channels": channel_map_json,
            },
            "warnings": [
                "Agent credentials are never exported; link new keys for imported agents on this server."
            ],
        })),
    )
        .into_response())
}
