//! #1129: the ONE checked way to create a task relation.
//!
//! Relations also exist as an auto-REST table (`taskflow_task_relation`),
//! which writes rows with no cycle check — a `blocks` cycle created there is
//! only found when something walks the graph. These endpoints are the checked
//! path (the v3 task page and agents): a `blocks` edge that would close a
//! cycle is a 400 before anything is written, a duplicate triple is a 409,
//! and both ends must be tasks of the project the path task belongs to.
//!
//! Direction convention (the frontend's `relationToCreate`): in a `blocks`
//! row, `source_task` BLOCKS `target_task`. "Blocked by X" on task T is
//! stored as X-blocks-T.

use std::collections::{HashMap, HashSet, VecDeque};

use serde::Deserialize;
use serde_json::{Value, json};
use umbral::orm::ForeignKey;
use umbral::prelude::IntoResponse;
use umbral::web::{Json, Path, Response, StatusCode};
use umbral_auth::RequireAuth;

use taskflow_projects::scope::can_access_project;

use crate::models::{
    TaskflowTask, TaskflowTaskRelation, TaskflowTaskRelationKind, taskflow_task,
    taskflow_task_relation,
};

type ApiError = (StatusCode, Json<Value>);

fn err(status: StatusCode, code: &str, detail: &str) -> ApiError {
    (status, Json(json!({ "error": code, "detail": detail })))
}

fn internal<E: std::fmt::Display>(e: E) -> ApiError {
    tracing::error!(error = %e, "task relation failed");
    err(StatusCode::INTERNAL_SERVER_ERROR, "internal", "internal error")
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RelationInput {
    pub source_task: i64,
    pub target_task: i64,
    pub kind: String,
    #[serde(default)]
    pub detail_markdown: Option<String>,
}

/// What the checked create refuses, in the `{error, detail}` shape both
/// handlers render.
pub struct RelationRefusal {
    pub status: StatusCode,
    pub code: &'static str,
    pub detail: String,
}

impl RelationRefusal {
    pub fn into_api_error(self) -> ApiError {
        err(self.status, self.code, &self.detail)
    }
}

fn refusal(status: StatusCode, code: &'static str, detail: String) -> RelationRefusal {
    RelationRefusal { status, code, detail }
}

/// Whether `from` reaches `goal` following blocks edges (source → target).
/// The graph is one project's relations, fetched once by the caller.
fn blocks_reaches(edges: &HashMap<i64, Vec<i64>>, from: i64, goal: i64) -> bool {
    let mut seen: HashSet<i64> = HashSet::new();
    let mut queue: VecDeque<i64> = VecDeque::new();
    queue.push_back(from);
    seen.insert(from);
    while let Some(current) = queue.pop_front() {
        if current == goal {
            return true;
        }
        for next in edges.get(&current).into_iter().flatten() {
            if seen.insert(*next) {
                queue.push_back(*next);
            }
        }
    }
    false
}

/// Create a relation after the checks: both tasks in `project`, no self-link,
/// no duplicate triple, and — for `blocks` — no cycle. Nothing is written on
/// any refusal.
pub async fn create_relation_checked(
    project: i64,
    source_task: i64,
    target_task: i64,
    kind: TaskflowTaskRelationKind,
    detail: Option<String>,
) -> Result<TaskflowTaskRelation, RelationRefusal> {
    let bad = |code, detail: String| refusal(StatusCode::BAD_REQUEST, code, detail);
    if source_task == target_task {
        return Err(bad("self_relation", "A task cannot be linked to itself.".to_string()));
    }
    let detail = detail.map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
    if detail.as_ref().is_some_and(|d| d.chars().count() > 2000) {
        return Err(bad("invalid", "Link detail is at most 2000 characters.".to_string()));
    }
    for (label, id) in [("source", source_task), ("target", target_task)] {
        let found = TaskflowTask::objects()
            .filter(taskflow_task::ID.eq(id) & taskflow_task::PROJECT.eq(project))
            .first()
            .await
            .map_err(|e| refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal", format!("{e}")))?;
        if found.is_none() {
            return Err(refusal(
                StatusCode::NOT_FOUND,
                "not_found",
                format!("The {label} task (#{id}) isn't in this project."),
            ));
        }
    }
    let duplicate = TaskflowTaskRelation::objects()
        .filter(
            taskflow_task_relation::PROJECT.eq(project)
                & taskflow_task_relation::SOURCE_TASK.eq(source_task)
                & taskflow_task_relation::TARGET_TASK.eq(target_task)
                & taskflow_task_relation::KIND.eq(kind),
        )
        .first()
        .await
        .map_err(|e| refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal", format!("{e}")))?;
    if duplicate.is_some() {
        return Err(refusal(
            StatusCode::CONFLICT,
            "duplicate_relation",
            format!("That link already exists (#{source_task} → #{target_task})."),
        ));
    }
    if kind == TaskflowTaskRelationKind::Blocks {
        let edges_rows = TaskflowTaskRelation::objects()
            .filter(
                taskflow_task_relation::PROJECT.eq(project)
                    & taskflow_task_relation::KIND.eq(TaskflowTaskRelationKind::Blocks),
            )
            .fetch()
            .await
            .map_err(|e| refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal", format!("{e}")))?;
        let mut edges: HashMap<i64, Vec<i64>> = HashMap::new();
        for row in &edges_rows {
            edges.entry(row.source_task.id()).or_default().push(row.target_task.id());
        }
        // Adding source→target closes a cycle iff target already reaches source.
        if blocks_reaches(&edges, target_task, source_task) {
            return Err(bad(
                "cycle",
                format!("#{source_task} blocking #{target_task} would create a cycle — those tasks already depend on each other."),
            ));
        }
    }
    TaskflowTaskRelation::objects()
        .create(TaskflowTaskRelation {
            id: 0,
            project: ForeignKey::new(project),
            source_task: ForeignKey::new(source_task),
            target_task: ForeignKey::new(target_task),
            kind,
            detail_markdown: detail,
            created_at: None,
        })
        .await
        .map_err(|e| refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal", format!("{e}")))
}

fn parse_kind(raw: &str) -> Result<TaskflowTaskRelationKind, ApiError> {
    serde_json::from_value::<TaskflowTaskRelationKind>(json!(raw.trim().to_ascii_lowercase()))
        .map_err(|_| err(StatusCode::BAD_REQUEST, "bad_kind", "A link's kind is blocks, related_to, duplicates or parent_child."))
}

/// `POST /api/taskflow/tasks/{task}/relations` (human-authed) — the checked
/// create the v3 task page uses. The caller must reach the path task's project
/// (else 404, like the activity writer), and the link must involve that task.
pub async fn create_for_task(
    RequireAuth(user): RequireAuth<i64>,
    Path(task): Path<i64>,
    Json(input): Json<RelationInput>,
) -> Result<Response, ApiError> {
    let not_found = || err(StatusCode::NOT_FOUND, "not_found", "No such task.");
    let task_row = TaskflowTask::objects()
        .filter(taskflow_task::ID.eq(task))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(not_found)?;
    let project = task_row.project.id();
    if !can_access_project(user, project).await {
        return Err(not_found());
    }
    if input.source_task != task && input.target_task != task {
        return Err(err(StatusCode::BAD_REQUEST, "bad_relation", "The link must involve this task."));
    }
    let kind = parse_kind(&input.kind)?;
    let row = create_relation_checked(project, input.source_task, input.target_task, kind, input.detail_markdown)
        .await
        .map_err(RelationRefusal::into_api_error)?;
    Ok((StatusCode::CREATED, Json(row)).into_response())
}
