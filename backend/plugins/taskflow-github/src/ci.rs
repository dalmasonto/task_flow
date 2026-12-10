//! #1128: the CI cache — server-verified check status, refreshed by a sweep
//! (and when a branch/PR is set), NEVER on a read path.
//!
//! The cache columns live on `TaskflowTask` (`ci_state`, `ci_url`,
//! `ci_checked_at`, `ci_failing_json`, all privileged). Refresh uses the
//! project's OWNER token (the tracking key — never an actor fallback) and
//! only for repos the project still links. Self-reported evidence rows stay
//! visibly separate: this is the trustworthy counterpart.

use std::collections::HashSet;
use std::sync::Once;

use chrono::{DateTime, Duration, Utc};
use serde_json::json;

use taskflow_projects::models::{TaskflowProject, taskflow_project};
use taskflow_tasks::models::{TaskflowTask, taskflow_task};

use crate::api::GithubApi;
use crate::repos;
use crate::tokens::{GithubTokenSource, TokenOutcome, resolve_owner_token};

#[derive(Debug, Clone)]
pub enum RefreshOutcome {
    Updated(TaskflowTask),
    /// Neither a PR number nor a branch is set.
    NoPr,
    /// The resolved repo is not linked (or the project has none).
    NotLinked,
    /// No owner token (never linked, linker gone, or token expired).
    NeedsConnect,
    Failed(String),
}

/// Refresh one task's cached CI state through `api`. Writes only on success;
/// every other outcome leaves the previous cache untouched.
pub async fn refresh_task_with(
    api: &dyn GithubApi,
    tokens: &dyn GithubTokenSource,
    task: &TaskflowTask,
) -> RefreshOutcome {
    let reference = match (task.github_pr_number, task.github_branch.as_deref()) {
        (Some(n), _) => n.to_string(),
        (None, Some(branch)) if !branch.trim().is_empty() => branch.trim().to_string(),
        _ => return RefreshOutcome::NoPr,
    };
    let project = match TaskflowProject::objects()
        .filter(taskflow_project::ID.eq(task.project.id()))
        .first()
        .await
    {
        Ok(Some(p)) => p,
        Ok(None) => return RefreshOutcome::Failed("project missing".into()),
        Err(e) => return RefreshOutcome::Failed(e.to_string()),
    };
    let Some(repo) = repos::for_task(task.github_repo.as_deref(), &project) else {
        tracing::warn!(task = task.id, "ci refresh: no repo resolved");
        return RefreshOutcome::NotLinked;
    };
    if !repos::is_linked(&project, &repo).await {
        tracing::warn!(task = task.id, repo = %repo, "ci refresh: repo not linked");
        return RefreshOutcome::NotLinked;
    }
    let token = match resolve_owner_token(tokens, project.github_linked_by.as_ref().map(|u| u.id())).await {
        TokenOutcome::Ready(t) => t,
        TokenOutcome::NeedsConnect => {
            tracing::warn!(task = task.id, linked_by = ?project.github_linked_by, "ci refresh: needs connect");
            return RefreshOutcome::NeedsConnect;
        }
    };
    let checks = match api.pr_checks(&token, &repo, &reference).await {
        Ok(c) => c,
        Err(e) => {
            let reason = match e {
                crate::api::GithubError::Unauthorized => "unauthorized".into(),
                crate::api::GithubError::NotFound => "not found".into(),
                crate::api::GithubError::Other(m) => m,
            };
            tracing::warn!(task = task.id, repo = %repo, reference = %reference, error = %reason, "ci refresh failed");
            return RefreshOutcome::Failed(reason);
        }
    };
    let mut values = serde_json::Map::new();
    values.insert("ci_state".into(), json!(checks.state));
    values.insert(
        "ci_url".into(),
        json!(if checks.url.is_empty() { None } else { Some(checks.url.clone()) }),
    );
    values.insert("ci_checked_at".into(), json!(Utc::now()));
    values.insert("ci_failing_json".into(), json!(serde_json::to_string(&checks.failing).unwrap_or_default()));
    if task.github_pr_number.is_some() && !checks.url.is_empty() {
        values.insert("github_pr_url".into(), json!(checks.url));
    }
    if let Err(e) = TaskflowTask::objects()
        .filter(taskflow_task::ID.eq(task.id))
        .update_values(values)
        .await
    {
        return RefreshOutcome::Failed(e.to_string());
    }
    match TaskflowTask::objects().filter(taskflow_task::ID.eq(task.id)).first().await {
        Ok(Some(fresh)) => RefreshOutcome::Updated(fresh),
        Ok(None) => RefreshOutcome::Failed("task vanished".into()),
        Err(e) => RefreshOutcome::Failed(e.to_string()),
    }
}

/// How long a cached verdict stays fresh before the sweep re-checks it.
pub const CI_STALE_AFTER: Duration = Duration::minutes(5);

/// One sweep pass: every task with a PR/branch whose cache is missing or
/// stale. Returns how many were refreshed. Exposed for direct test calls
/// (the leases precedent).
pub async fn sweep_once_with(api: &dyn GithubApi, tokens: &dyn GithubTokenSource, now: DateTime<Utc>) -> usize {
    let stale_before = now - CI_STALE_AFTER;
    let mut seen: HashSet<i64> = HashSet::new();
    let mut candidates: Vec<TaskflowTask> = Vec::new();
    for query in [
        TaskflowTask::objects().filter(taskflow_task::GITHUB_PR_NUMBER.is_not_null()),
        TaskflowTask::objects().filter(taskflow_task::GITHUB_BRANCH.is_not_null()),
    ] {
        if let Ok(rows) = query.fetch().await {
            for row in rows {
                if seen.insert(row.id) {
                    candidates.push(row);
                }
            }
        }
    }
    let mut refreshed = 0;
    for task in &candidates {
        let stale = task.ci_checked_at.is_none_or(|at| at < stale_before);
        if !stale {
            continue;
        }
        if matches!(refresh_task_with(api, tokens, task).await, RefreshOutcome::Updated(_)) {
            refreshed += 1;
        }
    }
    refreshed
}

/// Start the sweep (boot + every minute), following the leases precedent.
pub fn start() {
    static STARTED: Once = Once::new();
    STARTED.call_once(|| {
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        tokio::spawn(async {
            let api = crate::adapters::ReqwestGithubApi::new();
            let tokens = crate::adapters::OauthTokenSource;
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(60));
            loop {
                tick.tick().await;
                sweep_once_with(&api, &tokens, Utc::now()).await;
            }
        });
    });
}
