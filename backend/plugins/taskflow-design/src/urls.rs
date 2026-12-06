//! URL conf for the `taskflow-design` plugin — the route table.
//!
//! Chrome-facing JSON lives under `/api/design/{project}/...`; the sandbox
//! origin serves `/s/{token}/...`. Map each path to a handler in `views.rs` so
//! this file reads as the single index of everything the plugin serves.

use umbral::web::{Router, delete, get, patch, post, put};

use crate::{agent_views, views};

/// Build this plugin's route table.
pub fn router() -> Router {
    Router::new()
        // --- chrome-facing (authed, membership-gated) ------------------------
        .route(
            "/api/design/{project}/manifest",
            get(views::get_manifest),
        )
        .route(
            "/api/design/{project}/versions",
            get(views::list_versions),
        )
        .route(
            "/api/design/{project}/version",
            get(views::read_version),
        )
        .route(
            "/api/design/{project}/version/restore",
            post(views::restore_version),
        )
        .route(
            "/api/design/{project}/sandbox-token",
            get(views::mint_sandbox_token),
        )
        .route(
            "/api/design/{project}/agents",
            get(views::list_project_agents),
        )
        .route(
            "/api/design/{project}/screenshots",
            post(views::create_screenshot),
        )
        // #523: the operator's compare — the same grid the agent tool renders,
        // for the Design Surface's Compare drawer. See `views::compare_variants`.
        .route(
            "/api/design/{project}/compare",
            post(views::compare_variants),
        )
        // #702: the same comparison as PER-CELL images at device size, for the
        // operator's drawer. The composed grid above stays the agent path.
        .route(
            "/api/design/{project}/compare/cells",
            post(views::compare_cells),
        )
        // Server thumbnails for the canvas (design page performance).
        .route("/api/design/{project}/thumbnails", post(crate::thumbnails::thumbnails))
        .route("/api/design/{project}/files", get(views::list_files))
        // The export's image proxy: fetch one of a page's external images
        // server-side, under `remote_fetch`'s policy, for the capture to
        // inline. See `views::fetch_asset`.
        .route("/api/design/{project}/fetch-asset", get(views::fetch_asset))
        // #501: the page trash — trash by route, list, restore by path.
        .route("/api/design/{project}/page", delete(views::trash_page))
        .route("/api/design/{project}/trash", get(views::list_trash))
        .route("/api/design/{project}/trash/restore", post(views::restore_trashed))
        .route("/api/design/{project}/file", get(views::get_file).put(views::put_file))
        .route(
            "/api/design/{project}/tokens.css",
            get(views::export_tokens_css),
        )
        .route(
            "/api/design/{project}/tokens/defaults",
            get(views::token_defaults),
        )
        .route(
            "/api/design/{project}/page.html",
            get(views::export_page_html),
        )
        .route(
            "/api/design/{project}/comments",
            get(views::list_comments).post(views::create_comment),
        )
        .route(
            "/api/design/{project}/comments/{id}",
            patch(views::update_comment),
        )
        // #1123: pin threads, replies and the thread read (people).
        .route("/api/design/{project}/comments/{id}/replies", post(crate::threads::add_reply))
        // #5955: a person confirms a fix (Done), or reopens it.
        .route("/api/design/{project}/comments/{id}/resolve", post(crate::comment_lifecycle::resolve))
        .route("/api/design/{project}/comments/{id}/reopen", post(crate::comment_lifecycle::reopen))
        .route("/api/design/{project}/comments/{id}/thread", get(crate::threads::get_thread))
        .route(
            "/api/design/{project}/layout",
            get(views::get_layout).put(views::put_layout),
        )
        .route("/api/design/{project}/events", get(views::design_events))
        .route(
            "/api/design/{project}/dispatch",
            post(crate::dispatch::dispatch_comments),
        )
        .route(
            "/api/design/{project}/prompt",
            post(crate::dispatch::send_prompt),
        )
        // --- agent-facing (MCP tools; credential-gated) ----------------------
        // Reads: context bundles tokens + registry; pages/components read by
        // route/name. Writes: same validator, required `reason` on the
        // registry-level writes.
        .route(
            "/api/taskflow/agents/design/context",
            get(agent_views::context),
        )
        .route(
            "/api/taskflow/agents/design/guide",
            get(agent_views::guide),
        )
        .route(
            "/api/taskflow/agents/design/page",
            get(agent_views::read_page)
                .put(agent_views::write_page)
                // #501: trash, not a hard delete — see `agent_views::trash_page`.
                .delete(agent_views::trash_page),
        )
        // The registry resource keeps all three verbs on one path: read it,
        // replace it, retire it. DELETE refuses while a page still references
        // the component and names the routes — see `agent_views::delete_component`.
        .route(
            "/api/taskflow/agents/design/component",
            get(agent_views::read_component)
                .put(agent_views::write_component)
                .delete(agent_views::delete_component),
        )
        // The one write whose path is an ARGUMENT rather than a constant:
        // `assets/<name>` or `styles/resources.json`. The handler allowlists
        // the path; the shared validator's rules then apply unchanged.
        .route(
            "/api/taskflow/agents/design/asset",
            put(agent_views::write_asset),
        )
        .route(
            "/api/taskflow/agents/design/tokens",
            put(agent_views::write_tokens),
        )
        // The arrangement. GET is the panel's view of it; PUT is the four
        // agent operations, and the ONLY way an agent changes it — an agent can
        // see how the pages are grouped and ordered, and may now arrange them
        // through `agent_views::write_layout`'s op-tagged body rather than by
        // sending a document.
        .route(
            "/api/taskflow/agents/design/layout",
            get(agent_views::read_layout).put(agent_views::write_layout),
        )
        .route(
            "/api/taskflow/agents/design/screenshot",
            get(agent_views::screenshot),
        )
        // #664: the content search. Read-only, but it reads EVERY file, so it
        // is its own tool rather than a flag on a reader.
        .route(
            "/api/taskflow/agents/design/search",
            get(crate::search::search),
        )
        // #520: history. Reads are plain; a restore is a WRITE and runs
        // through the same lock, validator and versioning as any other.
        .route(
            "/api/taskflow/agents/design/versions",
            get(agent_views::list_versions),
        )
        .route(
            "/api/taskflow/agents/design/version",
            get(agent_views::read_version),
        )
        .route(
            "/api/taskflow/agents/design/restore-version",
            post(agent_views::restore_version),
        )
        // #682: a route rename touches the page, other pages' links and the
        // arrangement, so it is ONE operation and never a sequence of calls.
        .route(
            "/api/taskflow/agents/design/rename-route",
            post(agent_views::rename_route),
        )
        .route(
            "/api/taskflow/agents/design/compare",
            post(agent_views::compare),
        )
        .route(
            "/api/taskflow/agents/design/comments",
            get(agent_views::list_comments_as_targets),
        )
        .route(
            "/api/taskflow/agents/design/comments/{id}/resolve",
            post(agent_views::resolve_comment),
        )
        // #1123: pin threads, replies and the thread read (agent side).
        .route("/api/taskflow/agents/design/comments/{id}/replies", post(crate::threads::agent_add_reply))
        .route("/api/taskflow/agents/design/comments/{id}/thread", get(crate::threads::agent_get_thread))
        // --- sandbox-facing (token-granted, distinct origin) -----------------
        // The app's SlashRedirect::Append turns /s/{tok} into /s/{tok}/, so
        // both shapes must resolve to the project root route.
        .route("/s/{token}", get(views::serve_page_root))
        .route("/s/{token}/", get(views::serve_page_root))
        .route("/s/{token}/{route}", get(views::serve_page))
        // #1061: an app's home (`/admin/`) and its pages (`/admin/users`).
        // `preview` and `f` are reserved app names, so the static routes below
        // never meet a real app.
        .route("/s/{token}/{app}/", get(views::serve_app_root))
        .route("/s/{token}/{app}/{page}", get(views::serve_app_page))
        .route("/s/{token}/preview/{name}", get(views::serve_component_preview))
        .route("/s/{token}/f/{*path}", get(views::serve_file))
}
