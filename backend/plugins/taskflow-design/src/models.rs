//! Models for the `taskflow-design` plugin — the Design Surface storage layer.
//!
//! Three tables, per §5 of the design-surface spec:
//!
//! * `design_file`   — every agent- or operator-authored artifact (tokens,
//!   components, page fragments, assets) as a versioned row keyed by
//!   `(project, path)`. There are deliberately NO loose files on disk: rows
//!   version cleanly, travel with backups, and cannot escape the directory the
//!   validator controls.
//! * `design_comment` — an operator comment anchored to an element on one
//!   rendered route, carrying everything an agent needs to find and edit the
//!   right source (file + line ref, component name, element path, blast radius).
//! * `design_layout`  — the project's canvas arrangement (view + page order +
//!   groups) as one JSON document. One row per project, so the arrangement is
//!   shared rather than per-viewer.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use umbral::orm::{Choices, ForeignKey};

use taskflow_projects::models::TaskflowProject;

/// What kind of artifact a `design_file` row holds. Drives which validation
/// rules apply on write (see `validation.rs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum DesignFileKind {
    Token,
    Component,
    Page,
    Asset,
}

impl DesignFileKind {
    /// The kind implied by a writable path's first segment. `None` for a path
    /// outside the four known directories — which the path validator rejects
    /// before this is ever consulted.
    pub fn for_path(path: &str) -> Option<Self> {
        if let Some(rest) = path.strip_prefix("pages/") {
            let _ = rest;
            Some(Self::Page)
        } else if path.starts_with("components/") {
            Some(Self::Component)
        } else if path.starts_with("styles/") {
            Some(Self::Token)
        } else if path.starts_with("assets/") {
            Some(Self::Asset)
        } else {
            None
        }
    }
}

/// One authored file. `version` is monotonic per `(project, path)`; writes may
/// carry a `base_version` and are rejected with 409 when stale so concurrent
/// agents re-read and retry instead of silently clobbering each other.
///
/// #501: soft-deleted. A trashed page keeps its row with `deleted_at` set, and
/// umbral hides it from every default query — the manifest, the sandbox, the
/// caps and the reads all see it as gone — until it is restored. See
/// `store::trash_file` for the three places the soft path is deliberately NOT
/// taken.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["project", "path"]], soft_delete)]
pub struct DesignFile {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(choices, default = "page")]
    pub kind: DesignFileKind,
    /// Repository-style path relative to the project's design root, e.g.
    /// `components/app-header.js`. Validated by `validation::validate_path`.
    #[umbral(string, max_length = 80)]
    pub path: String,
    /// Full file content. Capped at 128 KiB by the write path (the DB column
    /// allows more so admin can still see oversized rejects in context).
    #[umbral(string, max_length = 262_144, widget = "textarea")]
    pub content: String,
    /// Bumped on every accepted write. Server-managed — never read from a body.
    #[umbral(default = "1")]
    pub version: i64,
    /// Agent display name or `operator`. Server-derived from the caller.
    #[umbral(string, max_length = 120)]
    pub updated_by: String,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
    #[umbral(noedit)]
    pub updated_at: Option<DateTime<Utc>>,
    /// #501: when the file was trashed; null while it is live. Set only by
    /// `store::trash_file`, cleared only by `store::restore_file`.
    #[umbral(noedit)]
    pub deleted_at: Option<DateTime<Utc>>,
}

/// #520: one row per ACCEPTED WRITE — the history `design_file` cannot keep.
///
/// `design_file.version` is an optimistic-concurrency guard, not history: the
/// row is overwritten in place and the old content is gone. This table is
/// append-only, and it is the reason a screen can be shown "as it was": a page
/// renders through the project's tokens, components and resources, so a saved
/// version has to be read back as part of the WHOLE project state at its
/// revision, not as a file on its own.
///
/// `project_revision` is a per-project counter incremented by every accepted
/// write, trash or restore — NOT the manifest's `revision`, which is
/// `max(file.version)` and does not move when a low-version file changes.
/// Point-in-time reads take, per path, the newest row with
/// `project_revision <= R`; a `deleted` row (a trash) means the path did not
/// exist at R.
///
/// `bytes` is content's length, stored rather than computed so the pruning
/// pass can weigh rows without loading their content.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct DesignFileVersion {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(choices, default = "page")]
    pub kind: DesignFileKind,
    #[umbral(string, max_length = 80)]
    pub path: String,
    #[umbral(string, max_length = 262_144, widget = "textarea")]
    pub content: String,
    /// The FILE version this row records (`design_file.version` after the
    /// write). Not unique on its own: it restarts per path, and a restore
    /// re-records an existing one.
    pub version: i64,
    /// #520: the project-wide revision of the write that produced this row.
    pub project_revision: i64,
    /// Content length, for pruning without loading content.
    pub bytes: i64,
    /// A tombstone: this row records a TRASH, not a save.
    #[umbral(default = "false")]
    pub deleted: bool,
    #[umbral(string, max_length = 120)]
    pub updated_by: String,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// How far a comment's change should reach. `component` edits the shared
/// component file; `instance` expresses the change as attributes on the one
/// usage (the reversible default).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum CommentScope {
    Component,
    Instance,
}

/// Lifecycle: open → sent (dispatched to an agent) → addressed | dismissed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum CommentStatus {
    Open,
    Sent,
    Addressed,
    Dismissed,
    /// #5955: a person confirmed the fix ("Done" = resolved + dismissed).
    Resolved,
}

/// An operator annotation anchored to an element on one rendered route.
///
/// The anchor fields (`element_path`, `rect`, `snippet`, `src_ref`) are captured
/// at comment time from the sandbox frame; they let the pin re-anchor after
/// reloads and give the dispatch payload a resolvable target even when the
/// element lives inside a component's template string (where `src_ref` is null
/// and `component` + `element_path` take over).
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct DesignComment {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    /// The route this was captured on, e.g. `/settings`. Named `page_path`
    /// after the spec's field.
    #[umbral(string, max_length = 200)]
    pub page_path: String,
    /// Nearest `[data-component]` host, when the selection resolved to one.
    #[umbral(string, max_length = 120)]
    pub component_name: Option<String>,
    /// CSS-ish path from the component root, e.g.
    /// `app-header > div:nth-child(2) > img`.
    #[umbral(string, max_length = 500)]
    pub element_path: String,
    /// `pages/settings.html:12` when the element came from a page fragment;
    /// null for elements generated inside a component template.
    #[umbral(string, max_length = 200)]
    pub src_ref: Option<String>,
    /// Device preset id at capture time, e.g. `iphone-16-pro`.
    #[umbral(string, max_length = 60)]
    pub viewport: String,
    /// JSON `{x,y,w,h}` at capture time, for re-anchoring the pin.
    #[umbral(string, max_length = 200, widget = "textarea")]
    pub rect: String,
    /// outerHTML truncated to 600 chars by the picker before it left the frame.
    #[umbral(string, max_length = 700, widget = "textarea")]
    pub snippet: String,
    /// The operator's actual instruction. Escaped again at chrome render time.
    #[umbral(string, max_length = 4000, widget = "textarea")]
    pub body: String,
    #[umbral(choices, default = "instance")]
    pub scope: CommentScope,
    #[umbral(choices, default = "open")]
    pub status: CommentStatus,
    /// Groups replies into threads. Null until a threaded reply exists.
    #[umbral(string, max_length = 64)]
    pub thread_id: Option<String>,
    /// Display name of whoever wrote it (`operator`, or an agent name).
    #[umbral(string, max_length = 120)]
    pub author: String,
    /// The agent's note recorded when marking the comment addressed.
    #[umbral(string, max_length = 2000, widget = "textarea")]
    pub resolution_note: Option<String>,
    /// Set when the anchored element no longer resolves after an edit; the pin
    /// stays visible with its text and offers re-anchoring.
    #[umbral(default = "false")]
    pub orphaned: bool,
    /// #1123: the agent this comment was dispatched to (set by dispatch), so the
    /// pin thread can say "sent to X" and a person's reply can reach that agent.
    #[umbral(on_delete = "set_null")]
    pub sent_to_agent: Option<ForeignKey<taskflow_agents::models::TaskflowAgent>>,
    /// #5955: who resolved it and when (a person; cleared on reopen).
    #[umbral(string, max_length = 160)]
    pub resolved_by_label: Option<String>,
    pub resolved_at: Option<DateTime<Utc>>,
    /// #5955: the task made from (or linked to) this comment, same project.
    #[umbral(on_delete = "set_null")]
    pub task: Option<ForeignKey<taskflow_tasks::models::TaskflowTask>>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #1123: a reply in a design comment's pin thread. Append-only. Written ONLY
/// by `threads.rs`; the author comes from the auth gate. NOT on auto-REST (like
/// every design table since #1090): read it through
/// `GET .../comments/{id}/thread`. Do not add it to `include_only`.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(indexes = [["comment", "id"]])]
pub struct DesignCommentReply {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub comment: ForeignKey<DesignComment>,
    /// "user" or "agent".
    #[umbral(string, max_length = 10)]
    pub author_kind: String,
    #[umbral(on_delete = "set_null")]
    pub author_user: Option<ForeignKey<umbral_auth::AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub author_agent: Option<ForeignKey<taskflow_agents::models::TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub author_label: String,
    #[umbral(string, max_length = 4000, widget = "textarea")]
    pub body: String,
    /// "fixed in v4": a real version of the comment's own page. NULL when not
    /// given, and always NULL on a comment that has no page.
    pub page_version: Option<i64>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// Which arrangement the canvas uses. Stored as a column, so the choice is
/// shared per project rather than per viewer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Choices)]
#[choices(rename_all = "snake_case")]
pub enum DesignView {
    #[default]
    Rows,
    Bands,
    Groups,
    /// #508: the user-flow canvas — pages as nodes, `edges` drawn as arrows,
    /// `positions` pinning each node.
    Flow,
}

/// The project's canvas arrangement — one row per project (unique together on
/// `project`), so "how this project's pages are laid out" is shared rather than
/// per-viewer. The document itself lives in `layout_json`; see `layout_doc`.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["project"]])]
pub struct DesignLayout {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(choices, default = "rows")]
    pub view: DesignView,
    /// The serialised `layout_doc::LayoutDoc`. Capped well above any real
    /// document (24 groups × 40-char names); the column allows more so an
    /// oversized reject is still inspectable in the admin.
    #[umbral(string, max_length = 65_536, widget = "textarea")]
    pub layout_json: String,
    /// Bumped by every write to this row. An agent may hand a read version back
    /// as `base_version` to be told when someone else moved the arrangement
    /// under it; the operator sends none and always wins. See `spec §4 D1`.
    #[umbral(default = "1")]
    pub version: i64,
    #[umbral(string, max_length = 120)]
    pub updated_by: String,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
    #[umbral(noedit)]
    pub updated_at: Option<DateTime<Utc>>,
}

/// A server-rendered picture of one route (design page performance,
/// 2026-12-06): the canvas shows it for every board without a live iframe, so
/// a phone never builds snapshots itself. One row per (project, route, device,
/// theme); `stamp` is the route's visual version (`thumbnails::route_stamps`)
/// the picture was rendered at, so a row is only ever shown while its stamp is
/// current. `file` is the storage key; `media_access` lets the project's
/// members read it.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["project", "route", "device", "theme"]])]
pub struct DesignThumbnail {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(string, max_length = 512)]
    pub route: String,
    #[umbral(string, max_length = 64)]
    pub device: String,
    #[umbral(string, max_length = 64)]
    pub theme: String,
    #[umbral(string, max_length = 1024)]
    pub stamp: String,
    #[umbral(string, max_length = 255)]
    pub file: String,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}
