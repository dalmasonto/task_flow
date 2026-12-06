//! TaskflowDesignPlugin — the Design Surface backend.
//!
//! An agent-editable UI canvas per project: pages are composed from a shared
//! component registry and one token file, rendered live in an origin-isolated
//! sandbox frame, and every write (agent or operator) passes the same
//! validator. The constraint layer is the product: inconsistency is a rejected
//! write, not a plausible output.
//!
//! A plugin split one file per concern, matching the other taskflow plugins:
//!
//!   src/
//!     lib.rs        — the `Plugin` impl: glues models + routes (this file)
//!     models.rs     — `design_file` + `design_comment` + `design_layout` rows
//!     validation.rs — §6.3 write validator (paths, fragments, components, tokens)
//!     store.rs      — caps, per-project write locks, optimistic versioning
//!     manifest.rs   — derived manifest + usedOn blast-radius computation
//!     composer.rs   — the HTML shell composer + system-owned picker runtime
//!     sandbox.rs    — HMAC read tokens for the sandbox origin
//!     signals.rs    — realtime bridge for the bulk-write paths
//!     views.rs      — chrome-facing + sandbox-facing handlers
//!     urls.rs       — the route table
//!
//! Wire into `backend/src/main.rs`:
//!
//! ```ignore
//! .plugin(taskflow_design::TaskflowDesignPlugin::default())
//! ```

pub mod thumbnails;
pub mod agent_views;
// #5955: a person's Resolve and Reopen.
pub mod comment_lifecycle;
pub mod comment_write;
pub mod compare;
pub mod compare_api;
pub mod composer;
pub mod defaults;
// #525: deliver a render to a channel (or a URL) instead of to the agent.
pub mod delivery;
pub mod dispatch;
pub mod guide;
pub mod layout_doc;
pub mod manifest;
pub mod models;
pub mod primitives;
pub mod remote_fetch;
pub mod rename;
pub mod resources;
pub mod sandbox;
pub mod search;
pub mod screenshots;
pub mod signals;
pub mod store;
pub mod threads;
pub mod tokens;
pub mod urls;
pub mod validation;
pub mod views;

use umbral::plugin::{AppContext, Plugin, PluginError};
use umbral::web::Router;

#[derive(Debug, Default, Clone)]
pub struct TaskflowDesignPlugin;

impl Plugin for TaskflowDesignPlugin {
    fn name(&self) -> &'static str {
        "taskflow_design"
    }

    fn dependencies(&self) -> &'static [&'static str] {
        // Auth for the chrome-facing extractors; projects for the
        // TaskflowProject FK and the membership scope helpers.
        &["auth", "taskflow_projects"]
    }

    fn models(&self) -> Vec<umbral::migrate::ModelMeta> {
        vec![
            umbral::migrate::ModelMeta::for_::<models::DesignFile>(),
            umbral::migrate::ModelMeta::for_::<models::DesignComment>(),
            umbral::migrate::ModelMeta::for_::<models::DesignCommentReply>(),
            umbral::migrate::ModelMeta::for_::<models::DesignLayout>(),
            // #520: append-only history, one row per accepted write.
            umbral::migrate::ModelMeta::for_::<models::DesignFileVersion>(),
            // Server thumbnails: one picture per (route, device, theme).
            umbral::migrate::ModelMeta::for_::<models::DesignThumbnail>(),
        ]
    }

    fn routes(&self) -> Router {
        urls::router()
    }

    fn on_ready(&self, _ctx: &AppContext) -> Result<(), PluginError> {
        // Broadcast the writes that land through `update_values` (existing page
        // edits, re-arrangements); the per-row `post_save` path is already
        // covered by the `Expose` registrations in the backend. See
        // `signals.rs` for why the two paths differ.
        signals::subscribe();
        Ok(())
    }
}
