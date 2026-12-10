//! URL conf for the `taskflow-projects` plugin — the route table.
//! `router()` returns the axum `Router` that
//! `Plugin::routes()` in lib.rs hands back to the framework.
//!
//! Convention: `/<name>/...` for HTML pages, `/api/<name>/...` for JSON.
//! Map each path to a handler in `views.rs` so this file reads as the
//! single index of everything the plugin serves.

use umbral::web::{Router, delete, get, post, put};

use crate::views;

/// Build this plugin's route table. Add one `.route(path, method(handler))`
/// line per endpoint.
pub fn router() -> Router {
    Router::new()
        .route("/api/taskflow/projects/health", get(views::health))
        // Create a project — the ONLY authorized create path. Auto-REST `create`
        // on `taskflow_project` is stripped (see `backend/src/rest.rs`) because it
        // produced an orphan project the SP-A scope then hid from its own creator.
        // This endpoint atomically creates the project AND an active owner
        // membership for the caller.
        .route("/api/taskflow/projects", post(views::create_project))
        // #1134: the caller's own profile.
        .route("/api/taskflow/me/profile", get(crate::account::get_profile).patch(crate::account::patch_profile))
        // #1135: delete the caller's own account (password-gated; solo-owned
        // projects go with it, shared ones block with 409 `shared_projects`).
        .route("/api/taskflow/me/account", delete(crate::account::delete_account))
        // #1135: the profile photo (multipart `file`, ≤ 1 MiB; under axum's 2 MiB default body limit).
        .route("/api/taskflow/me/avatar", post(crate::avatar::upload).delete(crate::avatar::remove))
        // Every active member's photo, for chat and member lists (members only).
        .route("/api/taskflow/projects/{project}/avatars", get(crate::avatar::project_avatars))
        // Delete a project — owner-only (or superuser). Auto-REST delete on
        // `taskflow_project` is stripped because it let any member do this.
        // #1137: owner/admin settings edit (auto-REST is read-only for projects).
        .route(
            "/api/taskflow/projects/{project}",
            delete(views::delete_project).patch(crate::project_edit::patch_project),
        )
        // #1139: API environments; exactly one default.
        .route("/api/taskflow/projects/{project}/environments", umbral::web::post(crate::environments::create))
        .route(
            "/api/taskflow/projects/{project}/environments/{id}",
            umbral::web::patch(crate::environments::patch).delete(crate::environments::delete),
        )
        .route("/api/taskflow/projects/{project}/environments/{id}/default", umbral::web::post(crate::environments::make_default))
        // #1491: remote machines agents can be started on (secret write-only).
        .route(
            "/api/taskflow/projects/{project}/remote-machines",
            get(crate::remote_machines::list_machines).post(crate::remote_machines::create_machine),
        )
        .route(
            "/api/taskflow/projects/{project}/remote-machines/{id}",
            umbral::web::patch(crate::remote_machines::patch_machine).delete(crate::remote_machines::delete_machine),
        )
        .route(
            "/api/taskflow/projects/{project}/remote-machines/{id}/start",
            umbral::web::post(crate::remote_machines::start_machine),
        )
        // #616: the instructions every agent in the project reads via whoami.
        // Owner/admin (or superuser) only; auto-REST cannot write the column.
        .route(
            "/api/taskflow/projects/{project}/agent-instructions",
            put(views::set_project_agent_instructions),
        )
        // Create an invite — the ONLY authorized mint path. Project id from the
        // path; owner/admin-gated; token generated server-side. The
        // `taskflow_project_invite` auto-REST resource is read-only so this is
        // the sole way a row is created.
        .route(
            "/api/taskflow/projects/{project}/invites",
            post(views::create_invite),
        )
        // Invite accept/decline — token in the path, caller from the auth token.
        .route(
            "/api/taskflow/projects/{project}/invites/{invite}/revoke",
            post(views::revoke_invite),
        )
        .route(
            "/api/taskflow/projects/invites/{token}/accept",
            post(views::accept_invite),
        )
        .route(
            "/api/taskflow/projects/invites/{token}/decline",
            post(views::decline_invite),
        )
        // The caller's invite inbox (pending, addressed to their email).
        .route(
            "/api/taskflow/projects/invites/mine",
            get(views::my_invites),
        )
        // Per-user settings: get-or-create on read, identity-keyed update on
        // write. Both derive the user from the auth token — no `user` in the body.
        .route(
            "/api/taskflow/user/settings",
            get(views::get_user_settings).post(views::update_user_settings),
        )
}
