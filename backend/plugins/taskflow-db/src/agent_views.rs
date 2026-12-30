//! Agent routes (#885, #1558), under `/api/taskflow/agents/db/...`, behind the MCP's
//! `db_*` tools. Agents may write one model/samples/delete or a batch array in
//! a single atomic version bump; responses return ONLY what changed (never the
//! full schema doc) to avoid bloating agent context. A field a person changed
//! is locked, and a write that would change or drop it is refused (naming the
//! field) unless the agent sends `override: true`.

use std::collections::{BTreeMap, BTreeSet};

use serde::Deserialize;
use serde_json::{Value, json};
use umbral::web::{IntoResponse, Json, Query, Response, StatusCode};

use taskflow_agents::agent_auth::{AgentIdentity, RequireAgent};

use crate::schema_doc::{Author, Model, apply_agent_model, delete_model_as_agent, referrers};
use crate::store::{self, Current, SaveError};
use crate::views::{current_json, save_error};

fn same_project(agent: &AgentIdentity, project: i64) -> Result<(), Response> {
    if agent.project_id == project {
        Ok(())
    } else {
        Err(StatusCode::FORBIDDEN.into_response())
    }
}

fn author(agent: &AgentIdentity) -> (String, Author) {
    (format!("agent:{}", agent.agent_id), Author::agent(agent.agent_id, &agent.display_name))
}

fn meta_json(c: &Current) -> Value {
    json!({
        "version": c.version,
        "updated_by": c.updated_by,
        "updated_by_label": c.updated_by_label,
        "updated_at": c.updated_at,
        "total_models": c.doc.models.len(),
    })
}

#[derive(Debug, Deserialize)]
pub struct SchemaQuery {
    pub project: i64,
    /// One model only, with what points at it.
    pub model: Option<String>,
}

/// `GET /api/taskflow/agents/db/schema?project=&model=`
pub async fn schema(RequireAgent(agent): RequireAgent, Query(q): Query<SchemaQuery>) -> Response {
    if let Err(r) = same_project(&agent, q.project) {
        return r;
    }
    let current = match store::load(q.project).await {
        Ok(c) => c,
        Err(e) => return save_error(e),
    };
    let note = "Fields with locked_by_user: true were changed by a person; do not change or remove them without asking. \
                Write one or many models with db_write_model and the version you read as base_version.";
    match q.model {
        Some(name) => match current.doc.models.iter().find(|m| m.name == name) {
            Some(m) => Json(json!({
                "version": current.version,
                "model": m,
                "referenced_by": referrers(&current.doc, &name)
                    .into_iter()
                    .map(|(model, field)| json!({ "model": model, "field": field }))
                    .collect::<Vec<_>>(),
                "note": note,
            }))
            .into_response(),
            None => save_error(SaveError::NotFound(format!("no model `{name}`; read the schema without `model` to list them"))),
        },
        None => {
            let mut body = current_json(&current);
            body["note"] = json!(note);
            Json(body).into_response()
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct WriteModelInput {
    pub project: i64,
    pub base_version: i64,
    /// Single model write (backward-compatible).
    #[serde(default)]
    pub model: Option<Model>,
    /// Batch model writes applied atomically in one version bump (#1558).
    #[serde(default)]
    pub models: Vec<Model>,
    #[serde(default, rename = "override")]
    pub override_locks: bool,
}

/// `PUT /api/taskflow/agents/db/model` — create or replace one or more models.
pub async fn write_model(RequireAgent(agent): RequireAgent, Json(input): Json<WriteModelInput>) -> Response {
    if let Err(r) = same_project(&agent, input.project) {
        return r;
    }
    let mut batch = Vec::with_capacity(usize::from(input.model.is_some()) + input.models.len());
    if let Some(m) = input.model {
        batch.push(m);
    }
    batch.extend(input.models);
    if batch.is_empty() {
        return save_error(SaveError::Invalid(vec!["provide `model` or a non-empty `models` array".into()]));
    }

    let (key, who) = author(&agent);
    let force = input.override_locks;
    let written_names: Vec<String> = batch.iter().map(|m| m.name.clone()).collect();
    let mut added: Vec<String> = Vec::new();
    let mut updated: Vec<String> = Vec::new();

    let res = store::save(input.project, Some(input.base_version), &key, &agent.display_name, |prev| {
        let mut next = prev.clone();
        let mut local_added = Vec::new();
        let mut local_updated = Vec::new();
        for model in batch {
            let name = model.name.clone();
            let existed = next.models.iter().any(|m| m.name == name);
            next = apply_agent_model(&next, model, &who, force).map_err(SaveError::Locked)?;
            if existed {
                if !local_updated.contains(&name) && !local_added.contains(&name) {
                    local_updated.push(name);
                }
            } else if !local_added.contains(&name) {
                local_added.push(name);
            }
        }
        let summary = if local_added.len() + local_updated.len() == 1 {
            let (verb, name) = if let Some(n) = local_added.first() {
                ("added", n.as_str())
            } else {
                ("updated", local_updated[0].as_str())
            };
            format!("{verb} {name}")
        } else {
            format!("wrote {} model(s) ({} added, {} updated)", local_added.len() + local_updated.len(), local_added.len(), local_updated.len())
        };
        let forced = if force { " (overrode a person's lock)" } else { "" };
        added = local_added;
        updated = local_updated;
        Ok((next, format!("{} {summary}{forced}", agent.display_name)))
    })
    .await;
    match res {
        Ok(c) => {
            if force {
                let target_list = written_names.iter().map(|n| format!("`{n}`")).collect::<Vec<_>>().join(", ");
                crate::room::post_agent_note(
                    input.project,
                    agent.agent_id,
                    &agent.display_name,
                    format!("I overrode your lock on {target_list} (schema v{}). Check the change in the Database page; Versions can restore the old one.", c.version),
                )
                .await;
            }
            let written_set: BTreeSet<&str> = written_names.iter().map(|s| s.as_str()).collect();
            let changed_models: Vec<&Model> = c.doc.models.iter().filter(|m| written_set.contains(m.name.as_str())).collect();
            let mut body = meta_json(&c);
            body["added"] = json!(added);
            body["updated"] = json!(updated);
            body["models"] = json!(changed_models);
            Json(body).into_response()
        }
        Err(e) => save_error(e),
    }
}

#[derive(Debug, Deserialize)]
pub struct DeleteModelQuery {
    pub project: i64,
    #[serde(default)]
    pub name: Option<String>,
    /// Comma-separated list of model names for batch delete (#1558).
    #[serde(default)]
    pub names: Option<String>,
    pub base_version: i64,
    #[serde(default, rename = "override")]
    pub override_locks: bool,
}

/// `DELETE /api/taskflow/agents/db/model?project=&name=&names=&base_version=`
pub async fn delete_model(RequireAgent(agent): RequireAgent, Query(q): Query<DeleteModelQuery>) -> Response {
    if let Err(r) = same_project(&agent, q.project) {
        return r;
    }
    let mut targets: Vec<String> = Vec::new();
    if let Some(n) = q.name {
        let trimmed = n.trim();
        if !trimmed.is_empty() {
            targets.push(trimmed.to_string());
        }
    }
    if let Some(ns) = q.names {
        for part in ns.split(',') {
            let trimmed = part.trim();
            if !trimmed.is_empty() && !targets.iter().any(|t| t == trimmed) {
                targets.push(trimmed.to_string());
            }
        }
    }
    if targets.is_empty() {
        return save_error(SaveError::Invalid(vec!["provide `name` or `names` (comma-separated)".into()]));
    }

    let (key, _) = author(&agent);
    let target_set: BTreeSet<String> = targets.iter().cloned().collect();
    let res = store::save(q.project, Some(q.base_version), &key, &agent.display_name, |prev| {
        for name in &targets {
            let refs = referrers(prev, name);
            if let Some((model, field)) = refs.iter().find(|(m, _)| !target_set.contains(*m)) {
                return Err(SaveError::Invalid(vec![format!(
                    "`{model}.{field}` still points at `{name}`; change or remove that field first"
                )]));
            }
        }
        let mut next = prev.clone();
        for name in &targets {
            match delete_model_as_agent(&next, name, q.override_locks) {
                None => return Err(SaveError::NotFound(format!("no model `{name}`"))),
                Some(Err(conflict)) => return Err(SaveError::Locked(conflict)),
                Some(Ok(updated)) => next = updated,
            }
        }
        let note = if targets.len() == 1 {
            format!("{} removed {}", agent.display_name, targets[0])
        } else {
            format!("{} removed {} model(s)", agent.display_name, targets.len())
        };
        Ok((next, note))
    })
    .await;
    match res {
        Ok(c) => {
            let mut body = meta_json(&c);
            body["deleted"] = json!(targets);
            Json(body).into_response()
        }
        Err(e) => save_error(e),
    }
}

#[derive(Debug, Deserialize)]
pub struct SampleUpdate {
    pub model: String,
    pub rows: Vec<BTreeMap<String, Value>>,
}

#[derive(Debug, Deserialize)]
pub struct SamplesInput {
    pub project: i64,
    pub base_version: i64,
    /// Single model sample update (backward-compatible).
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub rows: Option<Vec<BTreeMap<String, Value>>>,
    /// Batch sample updates applied atomically in one version bump (#1558).
    #[serde(default)]
    pub updates: Vec<SampleUpdate>,
}

/// `PUT /api/taskflow/agents/db/samples` — replace one or more models' sample rows.
/// Rows are checked against the model's fields by the document validation.
pub async fn write_samples(RequireAgent(agent): RequireAgent, Json(input): Json<SamplesInput>) -> Response {
    if let Err(r) = same_project(&agent, input.project) {
        return r;
    }
    let mut batch: Vec<SampleUpdate> = Vec::with_capacity(usize::from(input.model.is_some()) + input.updates.len());
    if let Some(model) = input.model {
        batch.push(SampleUpdate { model, rows: input.rows.unwrap_or_default() });
    }
    batch.extend(input.updates);
    if batch.is_empty() {
        return save_error(SaveError::Invalid(vec!["provide `model`+`rows` or a non-empty `updates` array".into()]));
    }

    let (key, _) = author(&agent);
    let mut updated_summary: Vec<Value> = Vec::new();
    let res = store::save(input.project, Some(input.base_version), &key, &agent.display_name, |prev| {
        let mut next = prev.clone();
        let mut local_summary = Vec::new();
        let mut total_rows = 0usize;
        for item in batch {
            let model = next
                .models
                .iter_mut()
                .find(|m| m.name == item.model)
                .ok_or_else(|| SaveError::NotFound(format!("no model `{}`", item.model)))?;
            let n = item.rows.len();
            total_rows += n;
            model.samples = item.rows;
            local_summary.push(json!({ "model": item.model, "row_count": n }));
        }
        let note = if local_summary.len() == 1 {
            format!("{} wrote {total_rows} sample row(s) for {}", agent.display_name, local_summary[0]["model"].as_str().unwrap_or(""))
        } else {
            format!("{} wrote {total_rows} sample row(s) across {} model(s)", agent.display_name, local_summary.len())
        };
        updated_summary = local_summary;
        Ok((next, note))
    })
    .await;
    match res {
        Ok(c) => {
            let mut body = meta_json(&c);
            body["samples_updated"] = json!(updated_summary);
            Json(body).into_response()
        }
        Err(e) => save_error(e),
    }
}
