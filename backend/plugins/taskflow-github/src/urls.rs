//! URL conf for the taskflow-github plugin — the route table.
//! `router(deps)` returns the axum `Router` (with injected `GithubDeps` state)
//! that `Plugin::routes()` hands to the framework and tests drive directly.
//!
//! Convention: `/api/taskflow/github/...` for JSON, matching the other plugins.

use umbral::web::{Router, get, post};

use crate::{GithubDeps, views};

pub fn router(deps: GithubDeps) -> Router {
    Router::new()
        // Publish a task as a GitHub issue (owner / tracking key).
        .route(
            "/api/taskflow/github/projects/{project}/tasks/{task}/publish",
            post(views::publish_issue),
        )
        // Comment on the task's issue, attributed to the acting user (opt-in).
        .route(
            "/api/taskflow/github/projects/{project}/tasks/{task}/comment",
            post(views::comment_on_issue),
        )
        // #1128: attach/clear the branch+PR a task's CI is checked against.
        .route(
            "/api/taskflow/github/projects/{project}/tasks/{task}/pull-request",
            post(views::link_pull_request),
        )
        // Per-project opt-in: may the agent post to GitHub as this user here?
        .route(
            "/api/taskflow/github/projects/{project}/pref",
            get(views::get_pref).post(views::set_pref),
        )
        // #606: the project's linked repos — list, add, remove, set default.
        .route(
            "/api/taskflow/github/projects/{project}/repos",
            get(views::list_repos).post(views::add_repo),
        )
        .route(
            "/api/taskflow/github/projects/{project}/repos/remove",
            post(views::remove_repo),
        )
        .route(
            "/api/taskflow/github/projects/{project}/repos/default",
            post(views::set_default_repo),
        )
        // One call the UI reads to render every enabled/disabled state.
        .route(
            "/api/taskflow/github/projects/{project}/status",
            get(views::get_status),
        )
        // Owner/admin: link this project to a GitHub repo (caller = tracking key).
        .route(
            "/api/taskflow/github/projects/{project}/link",
            post(views::link_project),
        )
        // User-level "am I connected?" for the account/settings page.
        .route("/api/taskflow/github/me", get(views::get_me).delete(views::delete_me))
        // Owner/admin: toggle per-project auto-mirror of comments to the issue.
        .route(
            "/api/taskflow/github/projects/{project}/auto-mirror",
            post(views::set_auto_mirror),
        )
        // #1128: owner/admin toggle — block approvals while CI is failing.
        .route(
            "/api/taskflow/github/projects/{project}/block-failing-ci",
            post(views::set_block_failing_ci),
        )
        .with_state(deps)
}
