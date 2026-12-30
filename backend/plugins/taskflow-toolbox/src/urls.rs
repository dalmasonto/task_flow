//! URL conf for the `taskflow-toolbox` plugin (#617).
//!
//! Human routes serve the Toolbox page; the `agents/toolbox/...` routes are
//! what the MCP tools call. Both go through the same save core, so the secret
//! scan and the redaction are the same two layers wherever an entry enters.

use umbral::web::{Router, get, post};

use crate::{skills, views};

pub fn router() -> Router {
    Router::new()
        // #TSK1806: Account-level & Public Verified Skills.
        .route(
            "/api/taskflow/skills",
            get(skills::list_my_skills).post(skills::create_skill),
        )
        .route("/api/taskflow/skills/public", get(skills::list_public_skills))
        .route(
            "/api/taskflow/skills/moderation/queue",
            get(skills::moderation_queue),
        )
        .route(
            "/api/taskflow/skills/{skill_id}",
            get(skills::get_skill)
                .patch(skills::update_skill)
                .delete(skills::delete_skill),
        )
        .route(
            "/api/taskflow/skills/{skill_id}/submit",
            post(skills::submit_for_verification),
        )
        .route(
            "/api/taskflow/skills/{skill_id}/verify",
            post(skills::verify_skill),
        )
        // Agent surface for #TSK1806 MCP tools: list_skills, search_skills, read_skill.
        .route("/api/taskflow/agents/skills", get(skills::agent_list_skills))
        .route(
            "/api/taskflow/agents/skills/search",
            get(skills::agent_search_skills),
        )
        .route(
            "/api/taskflow/agents/skills/{skill_id}",
            get(skills::agent_read_skill),
        )
        // Human surface: list, one entry (full), versions, restore, status,
        // delete.
        .route("/api/taskflow/toolbox/{project}", get(views::list_entries))
        .route(
            "/api/taskflow/toolbox/{project}/entry/{name}",
            get(views::get_entry).post(views::save_entry).delete(views::delete_entry),
        )
        .route(
            "/api/taskflow/toolbox/{project}/entry/{name}/versions",
            get(views::list_versions),
        )
        .route(
            "/api/taskflow/toolbox/{project}/entry/{name}/versions/{version}",
            get(views::get_version).delete(views::delete_version),
        )
        .route(
            "/api/taskflow/toolbox/{project}/entry/{name}/versions/restore",
            post(views::restore_version),
        )
        .route(
            "/api/taskflow/toolbox/{project}/entry/{name}/status",
            post(views::set_status),
        )
        // #1097: "still true" — moves checked_at only.
        .route(
            "/api/taskflow/toolbox/{project}/entry/{name}/recheck",
            post(views::recheck),
        )
        // Agent surface: the MCP tools. `{name}` is a path segment, so an
        // entry name is the lookup key everywhere.
        .route("/api/taskflow/agents/toolbox", get(views::agent_list))
        .route(
            "/api/taskflow/agents/toolbox/{name}",
            get(views::agent_get).post(views::agent_save),
        )
        .route(
            "/api/taskflow/agents/toolbox/{name}/run",
            post(views::agent_report_run),
        )
        .route(
            "/api/taskflow/agents/toolbox/{name}/deprecate",
            post(views::agent_deprecate),
        )
        .route(
            "/api/taskflow/agents/toolbox/{name}/versions",
            get(views::agent_list_versions),
        )
        .route(
            "/api/taskflow/agents/toolbox/{name}/vet",
            post(views::agent_vet),
        )
        .route(
            "/api/taskflow/agents/toolbox/{name}/recheck",
            post(views::agent_recheck),
        )
        .route(
            "/api/taskflow/agents/toolbox/{name}/versions/{version}",
            get(views::agent_get_version),
        )
}
