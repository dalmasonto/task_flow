//! #1491: remote machines a project can start agents on.
//!
//! A machine is a server the user set up (VPS, home box) running the small
//! `taskflow-machine` agent (`backend/src/bin/taskflow-machine.rs`), which
//! exposes `POST /start` behind a static auth header. Registering one here
//! is manager work (it grants remote command execution), so create/edit/
//! delete/start all require owner/admin; listing is any active member. The
//! secret is write-only: reads mask it to `has_secret`, and it only ever
//! leaves this server as the configured header on a start call.
//!
//! SECURITY: `base_url` is manager-supplied by design (the machine is
//! theirs), validated to http(s) with no whitespace/control characters.
//! Start errors never echo the secret or credentials embedded in the URL.

use serde::Deserialize;
use serde_json::{Value, json};
use umbral::orm::ForeignKey;
use umbral::prelude::IntoResponse;
use umbral::web::{Json, Path, Response, StatusCode};
use umbral_auth::RequireAuth;

use crate::environments::require_manager;
use crate::models::{TaskflowProject, TaskflowRemoteMachine, taskflow_project, taskflow_remote_machine};
use crate::project_edit::{err, check_url_max};
use crate::scope::can_access_project;

type ApiError = (StatusCode, Json<Value>);

fn internal<E: std::fmt::Display>(e: E) -> ApiError {
    tracing::error!(error = %e, "remote machine failed");
    err(StatusCode::INTERNAL_SERVER_ERROR, "internal", None, "internal error")
}

fn machine_json(m: &TaskflowRemoteMachine) -> Value {
    json!({
        "id": m.id,
        "project": m.project.id(),
        "name": m.name,
        "base_url": m.base_url,
        "auth_header": m.auth_header,
        "has_secret": m.auth_secret.as_deref().is_some_and(|s| !s.trim().is_empty()),
        "created_by": m.created_by.as_ref().map(|u| u.id()),
        "created_at": m.created_at,
    })
}

async fn load_machine(project_id: i64, id: i64) -> Result<TaskflowRemoteMachine, ApiError> {
    TaskflowRemoteMachine::objects()
        .filter(taskflow_remote_machine::ID.eq(id) & taskflow_remote_machine::PROJECT.eq(project_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "not_found", None, "No such machine."))
}

async fn require_member(user: i64, project_id: i64) -> Result<(), ApiError> {
    if can_access_project(user, project_id).await {
        Ok(())
    } else {
        Err(err(StatusCode::NOT_FOUND, "not_found", None, "No such project."))
    }
}

fn clean_name(raw: &str) -> Result<String, ApiError> {
    let name = raw.trim().to_string();
    if name.is_empty() || name.chars().count() > 120 {
        return Err(err(StatusCode::BAD_REQUEST, "invalid", Some("name"), "A name of 1 to 120 characters."));
    }
    Ok(name)
}

fn clean_header(raw: Option<String>) -> Result<String, ApiError> {
    let header = raw.map(|h| h.trim().to_string()).filter(|h| !h.is_empty());
    match header {
        None => Ok("X-Taskflow-Machine-Token".to_string()),
        Some(h) => {
            let ok = h.chars().count() <= 60
                && h.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
            if !ok {
                return Err(err(StatusCode::BAD_REQUEST, "invalid", Some("auth_header"), "A plain HTTP header name, at most 60 characters."));
            }
            Ok(h)
        }
    }
}

fn clean_secret(raw: Option<String>, max: usize) -> Result<Option<String>, ApiError> {
    let secret = raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if secret.as_ref().is_some_and(|s| s.chars().count() > max) {
        return Err(err(StatusCode::BAD_REQUEST, "invalid", Some("secret"), &format!("At most {max} characters.")));
    }
    Ok(secret)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MachineInput {
    pub name: String,
    pub base_url: String,
    #[serde(default)]
    pub auth_header: Option<String>,
    #[serde(default)]
    pub auth_secret: Option<String>,
}

/// `GET /api/taskflow/projects/{project}/remote-machines` — any active member.
pub async fn list_machines(
    RequireAuth(user): RequireAuth<i64>,
    Path(project_id): Path<i64>,
) -> Result<Response, ApiError> {
    require_member(user, project_id).await?;
    let rows = TaskflowRemoteMachine::objects()
        .filter(taskflow_remote_machine::PROJECT.eq(project_id))
        .order_by(taskflow_remote_machine::NAME.asc())
        .order_by(taskflow_remote_machine::ID.asc())
        .fetch()
        .await
        .map_err(internal)?;
    Ok(Json(json!({ "machines": rows.iter().map(machine_json).collect::<Vec<_>>() })).into_response())
}

/// `POST /api/taskflow/projects/{project}/remote-machines` — owner/admin.
pub async fn create_machine(
    RequireAuth(user): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Json(input): Json<MachineInput>,
) -> Result<Response, ApiError> {
    require_manager(user, project_id).await?;
    let name = clean_name(&input.name)?;
    let base_url = check_url_max("base_url", Some(input.base_url.clone()), 400)?
        .ok_or_else(|| err(StatusCode::BAD_REQUEST, "invalid", Some("base_url"), "A machine address is required."))?;
    let auth_header = clean_header(input.auth_header.clone())?;
    let auth_secret = clean_secret(input.auth_secret.clone(), 4000)?;
    // The project row must exist (the FK would refuse anyway; this keeps the
    // 404 shape consistent with the other project-scoped writers).
    TaskflowProject::objects()
        .filter(taskflow_project::ID.eq(project_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "not_found", None, "No such project."))?;
    let row = TaskflowRemoteMachine::objects()
        .create(TaskflowRemoteMachine {
            id: 0,
            project: ForeignKey::new(project_id),
            name,
            base_url,
            auth_header,
            auth_secret,
            created_by: Some(ForeignKey::new(user)),
            created_at: None,
        })
        .await
        .map_err(internal)?;
    Ok((StatusCode::CREATED, Json(machine_json(&row))).into_response())
}

fn present<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MachinePatch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub auth_header: Option<String>,
    /// Absent = keep the stored secret; `""` = keep too (the masked field
    /// round-trips blank); explicit null clears it.
    #[serde(default, deserialize_with = "present")]
    pub auth_secret: Option<Option<String>>,
}

/// `PATCH /api/taskflow/projects/{project}/remote-machines/{id}` — owner/admin.
pub async fn patch_machine(
    RequireAuth(user): RequireAuth<i64>,
    Path((project_id, id)): Path<(i64, i64)>,
    Json(input): Json<MachinePatch>,
) -> Result<Response, ApiError> {
    require_manager(user, project_id).await?;
    let mut machine = load_machine(project_id, id).await?;
    let mut values = serde_json::Map::new();
    if let Some(name) = input.name {
        let name = clean_name(&name)?;
        values.insert("name".into(), json!(name));
    }
    if let Some(base_url) = input.base_url {
        let base_url = check_url_max("base_url", Some(base_url), 400)?
            .ok_or_else(|| err(StatusCode::BAD_REQUEST, "invalid", Some("base_url"), "A machine address is required."))?;
        values.insert("base_url".into(), json!(base_url));
    }
    if let Some(header) = input.auth_header {
        values.insert("auth_header".into(), json!(clean_header(Some(header))?));
    }
    if let Some(secret) = &input.auth_secret {
        match secret {
            None => {
                values.insert("auth_secret".into(), Value::Null);
                machine.auth_secret = None;
            }
            Some(raw) if !raw.trim().is_empty() => {
                let cleaned = clean_secret(Some(raw.clone()), 4000)?;
                values.insert("auth_secret".into(), json!(cleaned));
            }
            Some(_) => {} // blank = keep (masked round-trip)
        }
    }
    if !values.is_empty() {
        TaskflowRemoteMachine::objects()
            .filter(taskflow_remote_machine::ID.eq(id))
            .update_values(values)
            .await
            .map_err(internal)?;
        machine = load_machine(project_id, id).await?;
    }
    Ok(Json(machine_json(&machine)).into_response())
}

/// `DELETE /api/taskflow/projects/{project}/remote-machines/{id}` — owner/admin.
pub async fn delete_machine(
    RequireAuth(user): RequireAuth<i64>,
    Path((project_id, id)): Path<(i64, i64)>,
) -> Result<StatusCode, ApiError> {
    require_manager(user, project_id).await?;
    let _ = load_machine(project_id, id).await?;
    TaskflowRemoteMachine::objects()
        .filter(taskflow_remote_machine::ID.eq(id))
        .delete()
        .await
        .map_err(internal)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartInput {
    pub profile: String,
    pub command: String,
    #[serde(default)]
    pub cwd: Option<String>,
}

/// `POST /api/taskflow/projects/{project}/remote-machines/{id}/start`
/// `{profile, command, cwd?}` — owner/admin. Proxies to the machine agent's
/// `POST /start`; the stored secret rides only as the configured header.
pub async fn start_machine(
    RequireAuth(user): RequireAuth<i64>,
    Path((project_id, id)): Path<(i64, i64)>,
    Json(input): Json<StartInput>,
) -> Result<Response, ApiError> {
    require_manager(user, project_id).await?;
    let machine = load_machine(project_id, id).await?;
    let profile = input.profile.trim().to_string();
    let profile_ok = !profile.is_empty()
        && profile.chars().count() <= 60
        && profile.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
    if !profile_ok {
        return Err(err(StatusCode::BAD_REQUEST, "invalid", Some("profile"), "Lowercase letters, digits, - or _ (at most 60)."));
    }
    let command = input.command.trim().to_string();
    if command.is_empty() || command.chars().count() > 2000 || command.contains('\0') {
        return Err(err(StatusCode::BAD_REQUEST, "invalid", Some("command"), "One command line, at most 2000 characters."));
    }
    let cwd = input.cwd.as_deref().map(str::trim).filter(|c| !c.is_empty());
    if cwd.is_some_and(|c| c.chars().count() > 500 || c.contains('\0')) {
        return Err(err(StatusCode::BAD_REQUEST, "invalid", Some("cwd"), "At most 500 characters."));
    }
    let base = machine.base_url.trim_end_matches('/');
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(internal)?;
    let mut request = client
        .post(format!("{base}/start"))
        .header("Accept", "application/json")
        .json(&json!({
            "profile": profile,
            "command": command,
            "cwd": cwd,
            "session": format!("{profile}__proj{project_id}"),
        }));
    if let Some(secret) = machine.auth_secret.as_deref().filter(|s| !s.trim().is_empty()) {
        request = request.header(machine.auth_header.as_str(), secret);
    }
    let resp = request.send().await;
    match resp {
        Err(_) => Err(err(
            StatusCode::BAD_GATEWAY,
            "machine_unreachable",
            None,
            "The machine didn't answer. Check its address and that taskflow-machine is running there.",
        )),
        Ok(resp) => {
            let status = resp.status();
            if status.is_success() {
                let body = resp.json::<Value>().await.unwrap_or_else(|_| json!({ "ok": true }));
                Ok((status, Json(body)).into_response())
            } else {
                let text = resp.text().await.unwrap_or_default();
                let snippet: String = text.chars().take(300).collect();
                Err(err(
                    StatusCode::BAD_GATEWAY,
                    "machine_error",
                    None,
                    &format!("The machine refused to start ({status}): {snippet}"),
                ))
            }
        }
    }
}
