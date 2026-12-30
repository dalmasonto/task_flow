//! #TSK1029 / #TSK1081: Phase 2 backend delta sync (`updated_since` + tombstones).
//!
//! Provides a single project-scoped sync endpoint:
//! `GET /api/taskflow/sync/{project}?updated_since=<RFC3339>&resources=tasks,agents,channels`
//!
//! Signal hooks subscribe to `post_delete` on `taskflow_task`,
//! `taskflow_agent`, and `taskflow_agent_channel` to record `SyncTombstone`
//! rows automatically whenever an entity is deleted from anywhere in the app.

use std::collections::HashSet;
use std::sync::Once;

use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use taskflow_agents::models::{
    TaskflowAgent, TaskflowAgentChannel, TaskflowAgentChannelMember, taskflow_agent,
    taskflow_agent_channel, taskflow_agent_channel_member,
};
use taskflow_tasks::models::{TaskflowTask, taskflow_task};
use umbral::orm::ForeignKey;
use umbral::web::{Json, Path, Query, StatusCode};
use umbral_auth::RequireAuth;

use crate::models::{SyncTombstone, sync_tombstone};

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

/// Record a deletion tombstone row for delta sync clients.
pub async fn record_tombstone(project_id: i64, resource: &str, entity_id: i64) {
    let _ = SyncTombstone::objects()
        .create(SyncTombstone {
            id: 0,
            project: ForeignKey::new(project_id),
            resource: resource.to_string(),
            entity_id,
            deleted_at: Utc::now(),
        })
        .await;
}

fn extract_ids(payload: &Value) -> Option<(i64, i64)> {
    let instance = payload.get("instance")?;
    let entity_id = instance.get("id")?.as_i64()?;
    let project_id = instance
        .get("project")
        .and_then(|v| v.as_i64().or_else(|| v.get("id").and_then(Value::as_i64)))?;
    Some((project_id, entity_id))
}

/// Install `post_delete` tombstone signal hooks once per process.
pub fn install_tombstone_hooks() {
    static INSTALLED: Once = Once::new();
    INSTALLED.call_once(|| {
        for (signal, resource) in [
            ("post_delete:taskflow_task", "tasks"),
            ("post_delete:taskflow_agent", "agents"),
            ("post_delete:taskflow_agent_channel", "channels"),
        ] {
            umbral::signals::subscribe_async(signal, move |payload| {
                let ids = extract_ids(payload);
                async move {
                    if let Some((project_id, entity_id)) = ids {
                        record_tombstone(project_id, resource, entity_id).await;
                    }
                }
            });
        }
    });
}

#[derive(Debug, Deserialize)]
pub struct SyncQuery {
    pub updated_since: Option<String>,
    /// Comma-separated subset of `tasks,agents,channels`.
    pub resources: Option<String>,
}

fn parse_resources(raw: Option<&str>) -> HashSet<String> {
    let mut out = HashSet::new();
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(list) => {
            for item in list.split(',') {
                let name = item.trim().to_ascii_lowercase();
                if matches!(name.as_str(), "tasks" | "agents" | "channels") {
                    out.insert(name);
                }
            }
        }
        None => {
            out.insert("tasks".to_string());
            out.insert("agents".to_string());
            out.insert("channels".to_string());
        }
    }
    out
}

fn parse_cursor(raw: Option<&str>) -> Result<Option<DateTime<Utc>>, ApiError> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    DateTime::parse_from_rfc3339(s)
        .map(|dt| Some(dt.with_timezone(&Utc)))
        .map_err(|_| err(StatusCode::BAD_REQUEST, "invalid_updated_since"))
}

fn changed_since(
    ts: Option<DateTime<Utc>>,
    fallback: Option<DateTime<Utc>>,
    since: Option<DateTime<Utc>>,
) -> bool {
    let Some(cursor) = since else {
        return true;
    };
    match ts.or(fallback) {
        Some(t) => t > cursor,
        None => true,
    }
}

async fn deleted_ids_since(
    project_id: i64,
    resource: &str,
    since: Option<DateTime<Utc>>,
) -> Result<Vec<i64>, ApiError> {
    let Some(cursor) = since else {
        return Ok(Vec::new());
    };
    let rows = SyncTombstone::objects()
        .filter(
            sync_tombstone::PROJECT.eq(project_id)
                & sync_tombstone::RESOURCE.eq(resource),
        )
        .fetch()
        .await
        .map_err(internal)?;
    let mut ids: Vec<i64> = rows
        .into_iter()
        .filter(|r| r.deleted_at > cursor)
        .map(|r| r.entity_id)
        .collect();
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

/// GET /api/taskflow/sync/{project}?updated_since=<RFC3339>&resources=tasks,agents,channels
pub async fn delta_sync(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Query(query): Query<SyncQuery>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let since = parse_cursor(query.updated_since.as_deref())?;
    let resources = parse_resources(query.resources.as_deref());
    let server_cursor = Utc::now();

    let mut payload = serde_json::Map::new();
    payload.insert("project_id".to_string(), json!(project_id));
    payload.insert("cursor".to_string(), json!(server_cursor));
    payload.insert("incremental".to_string(), json!(since.is_some()));

    if resources.contains("tasks") {
        let rows = TaskflowTask::objects()
            .filter(taskflow_task::PROJECT.eq(project_id))
            .fetch()
            .await
            .map_err(internal)?;
        let upserted: Vec<Value> = rows
            .into_iter()
            .filter(|t| changed_since(t.updated_at, t.created_at, since))
            .map(|t| serde_json::to_value(t).unwrap_or(Value::Null))
            .collect();
        let deleted = deleted_ids_since(project_id, "tasks", since).await?;
        payload.insert(
            "tasks".to_string(),
            json!({ "upserted": upserted, "deleted": deleted }),
        );
    }

    if resources.contains("agents") {
        let rows = TaskflowAgent::objects()
            .filter(taskflow_agent::PROJECT.eq(project_id))
            .fetch()
            .await
            .map_err(internal)?;
        let upserted: Vec<Value> = rows
            .into_iter()
            .filter(|a| changed_since(a.last_seen_at, a.created_at, since))
            .map(|a| serde_json::to_value(a).unwrap_or(Value::Null))
            .collect();
        let deleted = deleted_ids_since(project_id, "agents", since).await?;
        payload.insert(
            "agents".to_string(),
            json!({ "upserted": upserted, "deleted": deleted }),
        );
    }

    if resources.contains("channels") {
        let rows = TaskflowAgentChannel::objects()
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

        let upserted: Vec<Value> = rows
            .into_iter()
            .filter(|c| {
                if !c.kind.is_private() {
                    return true;
                }
                my_channels.contains(&c.id) || !channels_with_users.contains(&c.id)
            })
            .filter(|c| changed_since(c.created_at, None, since))
            .map(|c| serde_json::to_value(c).unwrap_or(Value::Null))
            .collect();
        let deleted = deleted_ids_since(project_id, "channels", since).await?;
        payload.insert(
            "channels".to_string(),
            json!({ "upserted": upserted, "deleted": deleted }),
        );
    }

    Ok((StatusCode::OK, Json(Value::Object(payload))))
}
