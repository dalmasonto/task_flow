//! #TSK1645 (`measured-toolbox-benchmarks`): repeatable benchmark harness for
//! Toolbox skills/scripts with version leaderboard aggregations.

use std::collections::BTreeMap;

use chrono::Utc;
use serde::Deserialize;
use serde_json::{Value, json};
use taskflow_agents::agent_auth::RequireAgent;
use umbral::orm::ForeignKey;
use umbral::web::{Json, Path, Query, StatusCode};
use umbral_auth::RequireAuth;

use crate::models::{ToolboxBenchmark, toolbox_benchmark};

type ApiError = (StatusCode, Json<Value>);
type ApiResult = Result<(StatusCode, Json<Value>), ApiError>;

const MAX_NAME_LEN: usize = 120;
const MAX_CLASS_LEN: usize = 80;
const MAX_NOTES_LEN: usize = 1000;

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

fn run_json(b: &ToolboxBenchmark) -> Value {
    json!({
        "id": b.id,
        "project_id": b.project.id(),
        "entry_name": b.entry_name,
        "version": b.version,
        "task_class": b.task_class,
        "passed": b.passed,
        "wall_ms": b.wall_ms,
        "tokens": b.tokens,
        "notes": b.notes,
        "created_by_user_id": b.created_by_user.as_ref().map(|fk| fk.id()),
        "created_by_agent_id": b.created_by_agent_id,
        "created_at": b.created_at,
    })
}

#[derive(Debug, Default)]
struct LeaderAgg {
    runs: i64,
    passed: i64,
    wall_ms_sum: i64,
    tokens_sum: i64,
}

fn build_benchmarks_response(rows: &[ToolboxBenchmark], entry_filter: Option<&str>) -> Value {
    let filtered: Vec<&ToolboxBenchmark> = rows
        .iter()
        .filter(|b| entry_filter.is_none_or(|n| b.entry_name == n))
        .collect();

    let mut groups: BTreeMap<(String, i64, String), LeaderAgg> = BTreeMap::new();
    for b in &filtered {
        let agg = groups
            .entry((b.entry_name.clone(), b.version, b.task_class.clone()))
            .or_default();
        agg.runs += 1;
        if b.passed {
            agg.passed += 1;
        }
        agg.wall_ms_sum += b.wall_ms;
        agg.tokens_sum += b.tokens;
    }

    let mut leaderboard: Vec<Value> = groups
        .into_iter()
        .map(|((entry_name, version, task_class), agg)| {
            let pass_rate = if agg.runs > 0 {
                (agg.passed as f64 / agg.runs as f64 * 1000.0).round() / 1000.0
            } else {
                0.0
            };
            json!({
                "entry_name": entry_name,
                "version": version,
                "task_class": task_class,
                "runs": agg.runs,
                "passed": agg.passed,
                "pass_rate": pass_rate,
                "avg_wall_ms": if agg.runs > 0 { agg.wall_ms_sum / agg.runs } else { 0 },
                "avg_tokens": if agg.runs > 0 { agg.tokens_sum / agg.runs } else { 0 },
            })
        })
        .collect();
    leaderboard.sort_by(|a, b| {
        let pa = a["pass_rate"].as_f64().unwrap_or(0.0);
        let pb = b["pass_rate"].as_f64().unwrap_or(0.0);
        pb.partial_cmp(&pa)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                a["avg_wall_ms"]
                    .as_i64()
                    .unwrap_or(0)
                    .cmp(&b["avg_wall_ms"].as_i64().unwrap_or(0))
            })
    });

    json!({
        "runs": filtered.iter().take(100).map(|b| run_json(b)).collect::<Vec<_>>(),
        "leaderboard": leaderboard,
    })
}

#[derive(Debug, Deserialize)]
pub struct ListBenchmarksQuery {
    pub entry_name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RecordBenchmarkPayload {
    pub entry_name: String,
    pub version: Option<i64>,
    #[serde(default = "default_class")]
    pub task_class: String,
    pub passed: bool,
    #[serde(default)]
    pub wall_ms: i64,
    #[serde(default)]
    pub tokens: i64,
    #[serde(default)]
    pub notes: String,
}

fn default_class() -> String {
    "general".to_string()
}

async fn record_core(
    project_id: i64,
    payload: RecordBenchmarkPayload,
    user_id: Option<i64>,
    agent_id: Option<i64>,
) -> ApiResult {
    let entry_name = payload.entry_name.trim().to_string();
    let task_class = payload.task_class.trim().to_string();
    let notes = payload.notes.trim().to_string();
    let version = payload.version.unwrap_or(1);
    if entry_name.is_empty() || entry_name.len() > MAX_NAME_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_entry_name"));
    }
    if task_class.is_empty() || task_class.len() > MAX_CLASS_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_task_class"));
    }
    if notes.len() > MAX_NOTES_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "notes_too_long"));
    }
    if version <= 0 || payload.wall_ms < 0 || payload.tokens < 0 {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_metric"));
    }
    let created = ToolboxBenchmark::objects()
        .create(ToolboxBenchmark {
            id: 0,
            project: ForeignKey::new(project_id),
            entry_name,
            version,
            task_class,
            passed: payload.passed,
            wall_ms: payload.wall_ms,
            tokens: payload.tokens,
            notes,
            created_by_user: user_id.map(ForeignKey::new),
            created_by_agent_id: agent_id,
            created_at: Some(Utc::now()),
        })
        .await
        .map_err(internal)?;
    Ok((StatusCode::CREATED, Json(run_json(&created))))
}

/// GET /api/taskflow/benchmarks/{project}
pub async fn list_benchmarks(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Query(query): Query<ListBenchmarksQuery>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let rows = ToolboxBenchmark::objects()
        .filter(toolbox_benchmark::PROJECT.eq(project_id))
        .order_by(toolbox_benchmark::ID.desc())
        .fetch()
        .await
        .map_err(internal)?;
    let filter = query.entry_name.as_deref().map(str::trim).filter(|s| !s.is_empty());
    Ok((StatusCode::OK, Json(build_benchmarks_response(&rows, filter))))
}

/// POST /api/taskflow/benchmarks/{project}
pub async fn record_benchmark(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Json(payload): Json<RecordBenchmarkPayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    record_core(project_id, payload, Some(user_id), None).await
}

/// GET /api/taskflow/agents/benchmarks
pub async fn agent_list_benchmarks(
    RequireAgent(agent): RequireAgent,
    Query(query): Query<ListBenchmarksQuery>,
) -> ApiResult {
    let rows = ToolboxBenchmark::objects()
        .filter(toolbox_benchmark::PROJECT.eq(agent.project_id))
        .order_by(toolbox_benchmark::ID.desc())
        .fetch()
        .await
        .map_err(internal)?;
    let filter = query.entry_name.as_deref().map(str::trim).filter(|s| !s.is_empty());
    Ok((StatusCode::OK, Json(build_benchmarks_response(&rows, filter))))
}

/// POST /api/taskflow/agents/benchmarks
pub async fn agent_record_benchmark(
    RequireAgent(agent): RequireAgent,
    Json(payload): Json<RecordBenchmarkPayload>,
) -> ApiResult {
    record_core(agent.project_id, payload, None, Some(agent.agent_id)).await
}
