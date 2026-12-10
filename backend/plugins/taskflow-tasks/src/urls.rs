//! URL conf for the `taskflow-tasks` plugin — the route table.
//! `router()` returns the axum `Router` that
//! `Plugin::routes()` in lib.rs hands back to the framework.
//!
//! Convention: `/<name>/...` for HTML pages, `/api/<name>/...` for JSON.
//! Map each path to a handler in `views.rs` so this file reads as the
//! single index of everything the plugin serves.

use umbral::web::{Router, get, post};

use crate::views;

/// Build this plugin's route table. Add one `.route(path, method(handler))`
/// line per endpoint.
pub fn router() -> Router {
    Router::new()
        .route("/api/taskflow/tasks/health", get(views::health))
        // #1138: a person's comment or timer event; the actor is the caller.
        .route("/api/taskflow/tasks/{task}/activity", post(crate::activity_write::create))
        // #1129: the checked relation create (cycle-guarded blocks edges).
        .route("/api/taskflow/tasks/{task}/relations", post(crate::relations::create_for_task))
        // #1475: workflow definitions + per-task assignment/advance.
        .route(
            "/api/taskflow/projects/{project}/workflows",
            get(crate::workflows::list_workflows).post(crate::workflows::create_workflow_handler),
        )
        .route(
            "/api/taskflow/projects/{project}/workflows/{id}",
            get(crate::workflows::get_workflow)
                .patch(crate::workflows::patch_workflow)
                .delete(crate::workflows::delete_workflow),
        )
        .route("/api/taskflow/tasks/{task}/workflow", post(crate::workflows::assign_handler))
        .route("/api/taskflow/tasks/{task}/workflow/advance", post(crate::workflows::advance_handler))
        // #56: distinct action names, so the activity page's tool filter has a
        // stable option list that does not depend on the filter's own result.
        .route(
            "/api/taskflow/projects/{project}/activity/actions",
            get(views::activity_actions),
        )
        // #706: every project's task/review totals in one request, for the
        // sidebar badges. Replaces a 2xN fan-out of count queries.
        .route("/api/taskflow/projects/counts", get(views::project_counts))
        // #5907 1b: the board's columns (GET members, PUT owner/admin).
        .route(
            "/api/taskflow/projects/{project}/statuses",
            get(crate::statuses::list).put(crate::statuses::replace),
        )
        // #60: the dashboard's one-call aggregation over a project's
        // sessions, tasks, and activity.
        .route(
            "/api/taskflow/projects/{project}/stats",
            get(views::project_stats),
        )
}
