//! #1475: workflow definitions and per-task step tracking.
//!
//! A workflow is a named, ordered checklist (`design → implement → test →
//! review`) a project defines once and tasks are assigned to. The task
//! carries `workflow` + `workflow_step`; assigning/advancing are the only
//! writers, shared by the human handlers here and the agent wrappers in
//! taskflow-agents. Definitions are templates — copying one is creating
//! another with the same steps under a new name.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use umbral::orm::ForeignKey;
use umbral::prelude::IntoResponse;
use umbral::web::{Json, Path, Response, StatusCode};
use umbral_auth::RequireAuth;

use taskflow_projects::models::TaskflowProject;
use taskflow_projects::scope::can_access_project;

use crate::models::{
    TaskflowTask, TaskflowWorkflow, taskflow_task, taskflow_workflow,
};

pub type ApiError = (StatusCode, Json<Value>);
pub type CoreError = (StatusCode, &'static str, String);

fn err(status: StatusCode, code: &str, detail: &str) -> ApiError {
    (status, Json(json!({ "error": code, "detail": detail })))
}

fn internal<E: std::fmt::Display>(e: E) -> ApiError {
    tracing::error!(error = %e, "workflow failed");
    err(StatusCode::INTERNAL_SERVER_ERROR, "internal", "internal error")
}

fn core_err(e: CoreError) -> ApiError {
    err(e.0, e.1, &e.2)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StepDef {
    pub key: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

fn valid_step_key(key: &str) -> bool {
    !key.is_empty()
        && key.chars().count() <= 60
        && key.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

/// Validate + normalize a step list (trimmed titles/details, unique keys).
pub fn validate_steps(raw: &[StepDef]) -> Result<Vec<StepDef>, CoreError> {
    if raw.is_empty() || raw.len() > 50 {
        return Err((StatusCode::BAD_REQUEST, "bad_steps", "A workflow has 1 to 50 steps.".into()));
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(raw.len());
    for step in raw {
        let key = step.key.trim().to_string();
        let title = step.title.trim().to_string();
        if !valid_step_key(&key) {
            return Err((StatusCode::BAD_REQUEST, "bad_steps", format!("Step key `{key}` must be 1-60 chars of letters, digits, - or _.")));
        }
        if title.is_empty() || title.chars().count() > 200 {
            return Err((StatusCode::BAD_REQUEST, "bad_steps", format!("Step `{key}` needs a title of at most 200 characters.")));
        }
        if !seen.insert(key.clone()) {
            return Err((StatusCode::BAD_REQUEST, "bad_steps", format!("Duplicate step key `{key}`.")));
        }
        out.push(StepDef { key, title, detail: step.detail.as_ref().map(|d| d.trim().to_string()).filter(|d| !d.is_empty()) });
    }
    Ok(out)
}

pub fn steps_of(w: &TaskflowWorkflow) -> Vec<StepDef> {
    serde_json::from_str(&w.steps_json).unwrap_or_default()
}

pub fn workflow_json(w: &TaskflowWorkflow) -> Value {
    json!({
        "id": w.id,
        "project": w.project.id(),
        "name": w.name,
        "description": w.description,
        "steps": steps_of(w),
        "created_by": w.created_by.as_ref().map(|u| u.id()),
        "created_at": w.created_at,
    })
}

pub async fn load_workflow(project: i64, id: i64) -> Result<TaskflowWorkflow, CoreError> {
    TaskflowWorkflow::objects()
        .filter(taskflow_workflow::ID.eq(id) & taskflow_workflow::PROJECT.eq(project))
        .first()
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string()))?
        .ok_or((StatusCode::NOT_FOUND, "not_found", "No such workflow in this project.".into()))
}

/// Create a definition. A duplicate name in the project is a 409.
pub async fn create_workflow(
    project: i64,
    name: &str,
    description: Option<String>,
    steps: Vec<StepDef>,
    created_by: Option<i64>,
) -> Result<TaskflowWorkflow, CoreError> {
    let name = name.trim().to_string();
    if name.is_empty() || name.chars().count() > 120 {
        return Err((StatusCode::BAD_REQUEST, "bad_name", "A workflow name of 1 to 120 characters.".into()));
    }
    let steps = validate_steps(&steps)?;
    let existing = TaskflowWorkflow::objects()
        .filter(taskflow_workflow::PROJECT.eq(project) & taskflow_workflow::NAME.eq(name.as_str()))
        .first()
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string()))?;
    if existing.is_some() {
        return Err((StatusCode::CONFLICT, "name_taken", format!("A workflow named `{name}` already exists in this project.")));
    }
    TaskflowWorkflow::objects()
        .create(TaskflowWorkflow {
            id: 0,
            project: ForeignKey::new(project),
            name,
            description: description.map(|d| d.trim().to_string()).filter(|d| !d.is_empty()),
            steps_json: serde_json::to_string(&steps).unwrap_or_else(|_| "[]".into()),
            created_by: created_by.map(ForeignKey::new),
            created_at: None,
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string()))
}

/// Assign a task to a workflow (default: its first step).
pub async fn assign_workflow(
    task: &TaskflowTask,
    workflow_id: i64,
    step_key: Option<&str>,
) -> Result<TaskflowTask, CoreError> {
    let workflow = load_workflow(task.project.id(), workflow_id).await?;
    let steps = steps_of(&workflow);
    let step = match step_key {
        Some(key) => {
            if !steps.iter().any(|s| s.key == key) {
                return Err((StatusCode::BAD_REQUEST, "bad_step", format!("This workflow has no step `{key}`.")));
            }
            key.to_string()
        }
        None => steps.first().map(|s| s.key.clone()).unwrap_or_default(),
    };
    let mut updated = task.clone();
    updated.workflow = Some(ForeignKey::new(workflow.id));
    updated.workflow_step = Some(step);
    updated.updated_at = Some(chrono::Utc::now());
    TaskflowTask::objects()
        .save(updated)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string()))
}

/// Move a task to a named step, or (no target) to the next step. Advancing
/// past the last step completes the workflow: both fields clear.
pub async fn advance_workflow(task: &TaskflowTask, to_step: Option<&str>) -> Result<TaskflowTask, CoreError> {
    let Some(wf_id) = task.workflow.as_ref().map(|f| f.id()) else {
        return Err((StatusCode::BAD_REQUEST, "no_workflow", "This task follows no workflow.".into()));
    };
    let workflow = load_workflow(task.project.id(), wf_id).await?;
    let steps = steps_of(&workflow);
    let current = task.workflow_step.as_deref().unwrap_or("");
    let current_idx = steps.iter().position(|s| s.key == current).ok_or((
        StatusCode::CONFLICT,
        "step_missing",
        format!("This task's step `{current}` is not in the workflow anymore."),
    ))?;
    let mut updated = task.clone();
    updated.updated_at = Some(chrono::Utc::now());
    match to_step {
        Some(key) => {
            if !steps.iter().any(|s| s.key == key) {
                return Err((StatusCode::BAD_REQUEST, "bad_step", format!("This workflow has no step `{key}`.")));
            }
            updated.workflow_step = Some(key.to_string());
        }
        None => {
            if current_idx + 1 >= steps.len() {
                updated.workflow = None;
                updated.workflow_step = None;
            } else {
                updated.workflow_step = Some(steps[current_idx + 1].key.clone());
            }
        }
    }
    TaskflowTask::objects()
        .save(updated)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string()))
}

// ---------------------------------------------------------------------------
// Human surface
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowInput {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub steps: Vec<StepDef>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkflowPatch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<Option<String>>,
    #[serde(default)]
    pub steps: Option<Vec<StepDef>>,
}

async fn member(user: i64, project: i64) -> Result<(), ApiError> {
    if can_access_project(user, project).await {
        Ok(())
    } else {
        Err(err(StatusCode::NOT_FOUND, "not_found", "No such project."))
    }
}

async fn member_task(user: i64, task_id: i64) -> Result<TaskflowTask, ApiError> {
    let task = TaskflowTask::objects()
        .filter(taskflow_task::ID.eq(task_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "not_found", "No such task."))?;
    member(user, task.project.id()).await?;
    Ok(task)
}

/// `GET /api/taskflow/projects/{project}/workflows`
pub async fn list_workflows(
    RequireAuth(user): RequireAuth<i64>,
    Path(project_id): Path<i64>,
) -> Result<Response, ApiError> {
    member(user, project_id).await?;
    let rows = TaskflowWorkflow::objects()
        .filter(taskflow_workflow::PROJECT.eq(project_id))
        .order_by(taskflow_workflow::NAME.asc())
        .order_by(taskflow_workflow::ID.asc())
        .fetch()
        .await
        .map_err(internal)?;
    Ok(Json(json!({ "workflows": rows.iter().map(workflow_json).collect::<Vec<_>>() })).into_response())
}

/// `POST /api/taskflow/projects/{project}/workflows`
pub async fn create_workflow_handler(
    RequireAuth(user): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Json(input): Json<WorkflowInput>,
) -> Result<Response, ApiError> {
    member(user, project_id).await?;
    TaskflowProject::objects()
        .filter(taskflow_projects::models::taskflow_project::ID.eq(project_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "not_found", "No such project."))?;
    let row = create_workflow(project_id, &input.name, input.description, input.steps, Some(user))
        .await
        .map_err(core_err)?;
    Ok((StatusCode::CREATED, Json(workflow_json(&row))).into_response())
}

/// `GET /api/taskflow/projects/{project}/workflows/{id}`
pub async fn get_workflow(
    RequireAuth(user): RequireAuth<i64>,
    Path((project_id, id)): Path<(i64, i64)>,
) -> Result<Response, ApiError> {
    member(user, project_id).await?;
    let row = load_workflow(project_id, id).await.map_err(core_err)?;
    Ok(Json(workflow_json(&row)).into_response())
}

/// `PATCH /api/taskflow/projects/{project}/workflows/{id}`
pub async fn patch_workflow(
    RequireAuth(user): RequireAuth<i64>,
    Path((project_id, id)): Path<(i64, i64)>,
    Json(input): Json<WorkflowPatch>,
) -> Result<Response, ApiError> {
    member(user, project_id).await?;
    let mut row = load_workflow(project_id, id).await.map_err(core_err)?;
    if let Some(name) = input.name {
        let name = name.trim().to_string();
        if name.is_empty() || name.chars().count() > 120 {
            return Err(err(StatusCode::BAD_REQUEST, "bad_name", "A workflow name of 1 to 120 characters."));
        }
        row.name = name;
    }
    if let Some(description) = &input.description {
        row.description = description.as_ref().map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
    }
    if let Some(steps) = &input.steps {
        let steps = validate_steps(steps).map_err(core_err)?;
        // Refuse a reshape that strands a task on a step that no longer exists.
        let keys: std::collections::HashSet<&str> = steps.iter().map(|s| s.key.as_str()).collect();
        let stranded = TaskflowTask::objects()
            .filter(taskflow_task::WORKFLOW.eq(row.id))
            .fetch()
            .await
            .map_err(internal)?
            .into_iter()
            .any(|t| t.workflow_step.as_deref().is_some_and(|s| !keys.contains(s)));
        if stranded {
            return Err(err(
                StatusCode::CONFLICT,
                "step_in_use",
                "Tasks are sitting on steps this edit would remove. Move them first.",
            ));
        }
        row.steps_json = serde_json::to_string(&steps).unwrap_or_else(|_| "[]".into());
    }
    let saved = TaskflowWorkflow::objects().save(row).await.map_err(internal)?;
    Ok(Json(workflow_json(&saved)).into_response())
}

/// `DELETE /api/taskflow/projects/{project}/workflows/{id}` — tasks unlink
/// themselves (`workflow` is set-null on delete).
pub async fn delete_workflow(
    RequireAuth(user): RequireAuth<i64>,
    Path((project_id, id)): Path<(i64, i64)>,
) -> Result<StatusCode, ApiError> {
    member(user, project_id).await?;
    load_workflow(project_id, id).await.map_err(core_err)?;
    TaskflowWorkflow::objects()
        .filter(taskflow_workflow::ID.eq(id))
        .delete()
        .await
        .map_err(internal)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AssignInput {
    pub workflow_id: i64,
    #[serde(default)]
    pub step_key: Option<String>,
}

/// `POST /api/taskflow/tasks/{task}/workflow`
pub async fn assign_handler(
    RequireAuth(user): RequireAuth<i64>,
    Path(task_id): Path<i64>,
    Json(input): Json<AssignInput>,
) -> Result<Response, ApiError> {
    let task = member_task(user, task_id).await?;
    let saved = assign_workflow(&task, input.workflow_id, input.step_key.as_deref())
        .await
        .map_err(core_err)?;
    Ok(Json(saved).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdvanceInput {
    #[serde(default)]
    pub to_step: Option<String>,
}

/// `POST /api/taskflow/tasks/{task}/workflow/advance`
pub async fn advance_handler(
    RequireAuth(user): RequireAuth<i64>,
    Path(task_id): Path<i64>,
    Json(input): Json<AdvanceInput>,
) -> Result<Response, ApiError> {
    let task = member_task(user, task_id).await?;
    let saved = advance_workflow(&task, input.to_step.as_deref()).await.map_err(core_err)?;
    Ok(Json(saved).into_response())
}
