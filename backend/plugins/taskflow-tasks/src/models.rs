//! Models for the `taskflow-tasks` plugin.
//!
//! These mirror the v1 concepts: tasks have Markdown descriptions/notes,
//! sessions track focused work, and activity is the single history stream.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use taskflow_projects::models::TaskflowProject;
use umbral::orm::{Choices, FileField, ForeignKey};
use umbral_auth::AuthUser;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowTaskStatus {
    NotStarted,
    InProgress,
    Paused,
    Blocked,
    PartialDone,
    Done,
    Archived,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowTaskPriority {
    Low,
    Normal,
    High,
    Critical,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowTaskRelationKind {
    Blocks,
    RelatedTo,
    Duplicates,
    ParentChild,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowActorKind {
    User,
    Agent,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowSessionState {
    Running,
    Paused,
    Stopped,
    Failed,
}

/// #701: the board loads one column at a time — `filter({project, status__in})`
/// ordered newest-first — so the index leads with the filter pair and ends in
/// the sort key.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
///
/// #5907 1b: and a column board pages on `{project, status_column}` the same way.
#[umbral(indexes = [["project", "status", "id"], ["project", "status_column", "id"]])]
pub struct TaskflowTask {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(string, max_length = 220)]
    pub title: String,
    /// Optional (#1124 follow-up): a task may have no description, and both
    /// create and update accept `""`. NULL (an omitted field) is served as
    /// `""` by REST (`backend/src/rest.rs`), so the wire type stays a string.
    #[umbral(string, max_length = 12000, widget = "textarea")]
    pub description_markdown: Option<String>,
    #[umbral(string, max_length = 12000, widget = "textarea")]
    pub notes_markdown: Option<String>,
    #[umbral(choices, default = "not_started")]
    pub status: TaskflowTaskStatus,
    #[umbral(choices, default = "normal")]
    pub priority: TaskflowTaskPriority,
    #[umbral(default = "0")]
    pub sort_order: i64,
    #[umbral(on_delete = "set_null")]
    pub created_by: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub assigned_user: Option<ForeignKey<AuthUser>>,
    /// Agent id from the taskflow-agents plugin. Kept as an integer to avoid a
    /// dependency cycle while still letting the UI show agent ownership.
    pub assigned_agent_id: Option<i64>,
    /// What a human must approve before this task can ship. Free text/markdown.
    #[umbral(string, max_length = 4000, widget = "textarea")]
    pub review_gate: Option<String>,
    /// Estimate in minutes. The dialog takes free text and parses a leading int.
    pub estimate_minutes: Option<i64>,
    /// Operator if a human (the executor, distinct from the owner).
    #[umbral(on_delete = "set_null")]
    pub operator_user: Option<ForeignKey<AuthUser>>,
    /// Operator if an agent. Bare i64 for the same cycle reason as
    /// `assigned_agent_id` — taskflow-tasks cannot depend on taskflow-agents.
    pub operator_agent_id: Option<i64>,
    /// Creator if an agent (human creators use `created_by`). Bare i64, same
    /// cycle reason. Set only by the agent create-handler, never a client.
    pub created_by_agent_id: Option<i64>,
    #[umbral(string, max_length = 120)]
    pub assignee_label: Option<String>,
    pub due_at: Option<DateTime<Utc>>,
    /// When the task most recently entered a terminal status (done/archived),
    /// or null when it is not currently closed. System-maintained by the status
    /// reconciler (`session_timer.rs`) so "closed in a period" is exact rather
    /// than riding on `updated_at`. Cleared if the task is reopened.
    pub closed_at: Option<DateTime<Utc>>,
    /// GitHub issue number once this task is published. `None` = not published.
    pub github_issue_number: Option<i64>,
    /// Convenience: full issue URL, so the UI links out without rebuilding it.
    #[umbral(string, max_length = 400)]
    pub github_issue_url: Option<String>,
    /// #606: the project repo THIS task belongs to (`owner/name`). `None` means
    /// the project's default repo — which is what every task written before
    /// this field existed says, and why this is a plain nullable string rather
    /// than a foreign key: the resolution is "the task's, else the project's",
    /// and both live where each is authored.
    #[umbral(string, max_length = 200)]
    pub github_repo: Option<String>,
    /// #1128: the branch this task's work lives on. Set by an agent
    /// (create/update task) or a person (the github plugin's link endpoint),
    /// validated against the project's linked repos. `privileged`:
    /// auto-REST strips it, so it cannot be forged cross-project.
    #[umbral(privileged, string, max_length = 120)]
    pub github_branch: Option<String>,
    /// #1128: the pull request for this task's work, when there is one.
    #[umbral(privileged)]
    pub github_pr_number: Option<i64>,
    /// #1128: the PR's URL as last seen from GitHub (server-written).
    #[umbral(privileged, string, max_length = 400)]
    pub github_pr_url: Option<String>,
    /// #1128: cached CI verdict for the branch/PR — `passing` | `failing` |
    /// `pending`, refreshed by the github plugin's sweep (never on a read).
    /// Server-verified, unlike self-reported evidence rows.
    #[umbral(privileged, string, max_length = 20)]
    pub ci_state: Option<String>,
    #[umbral(privileged, string, max_length = 400)]
    pub ci_url: Option<String>,
    #[umbral(privileged)]
    pub ci_checked_at: Option<DateTime<Utc>>,
    /// #1128: JSON array of failing check names (display only).
    #[umbral(privileged, widget = "textarea")]
    pub ci_failing_json: Option<String>,
    /// #1475: the workflow definition this task is being worked through, and
    /// the step it currently sits on (`TaskflowWorkflow` step key). Both
    /// null when the task follows no workflow.
    #[umbral(on_delete = "set_null")]
    pub workflow: Option<ForeignKey<TaskflowWorkflow>>,
    #[umbral(string, max_length = 60)]
    pub workflow_step: Option<String>,
    /// #5907 1b: the board column (a `TaskflowProjectStatus.key`, or a kind
    /// name while the project uses the default columns). `status` stays the
    /// truth: `crate::statuses` keeps this pointing at a column of the task's
    /// status kind, falling back to the first one, on every write path. To
    /// move a task to a column, write both `status` and `status_column`.
    #[umbral(string, max_length = 40)]
    pub status_column: Option<String>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
    #[umbral(noedit)]
    pub updated_at: Option<DateTime<Utc>>,
}

/// #5907 1b: one board column of a project. Each maps onto one built-in
/// status `kind`, so everything keyed on status (agents, reviews, timers,
/// stats) is unchanged. No rows means the default columns
/// (`crate::statuses::defaults`). `version` is the list's version, the same
/// on every row, bumped by each replace.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["project", "key"]])]
pub struct TaskflowProjectStatus {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(string, max_length = 40)]
    pub key: String,
    #[umbral(string, max_length = 40)]
    pub label: String,
    #[umbral(choices)]
    pub kind: TaskflowTaskStatus,
    #[umbral(default = "0")]
    pub position: i64,
    #[umbral(string, max_length = 7)]
    pub color: Option<String>,
    #[umbral(default = "false")]
    pub hidden: bool,
    #[umbral(default = "1")]
    pub version: i64,
}

/// #1475: a named, ordered checklist a task is worked through ("build the
/// feature": design → implement → test → review). Steps are JSON
/// (`[{key, title, detail?}]`, validated on write); definitions are
/// project-scoped templates any task can be assigned to, and deleting one
/// unlinks its tasks (`workflow` is set-null there).
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["project", "name"]])]
pub struct TaskflowWorkflow {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(string, max_length = 120)]
    pub name: String,
    #[umbral(string, max_length = 2000, widget = "textarea")]
    pub description: Option<String>,
    #[umbral(string, max_length = 20000, widget = "textarea")]
    pub steps_json: String,
    #[umbral(on_delete = "set_null")]
    pub created_by: Option<ForeignKey<AuthUser>>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["source_task", "target_task", "kind"]])]
pub struct TaskflowTaskRelation {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub source_task: ForeignKey<TaskflowTask>,
    #[umbral(on_delete = "cascade")]
    pub target_task: ForeignKey<TaskflowTask>,
    #[umbral(choices, default = "related_to")]
    pub kind: TaskflowTaskRelationKind,
    #[umbral(string, max_length = 2000, widget = "textarea")]
    pub detail_markdown: Option<String>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #701/#712: the activity feed reads by task and by project, newest first — the
/// same shape as the chat, on the biggest table in the database. #712 added the
/// (project, action, created_at, id) key: the toolbar filters the feed to one
/// `action`, and without an index for that filter a single filtered page walked
/// EVERY row of the project (8 083 rows, 42ms measured on prod) instead of the
/// 25 it renders. With it: 0.45ms — and flat as the table grows.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(indexes = [["task", "created_at", "id"], ["project", "created_at", "id"], ["project", "action", "created_at", "id"]])]
pub struct TaskflowTaskActivity {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub task: Option<ForeignKey<TaskflowTask>>,
    #[umbral(choices, default = "system")]
    pub actor_kind: TaskflowActorKind,
    #[umbral(on_delete = "set_null")]
    pub actor_user: Option<ForeignKey<AuthUser>>,
    pub actor_agent_id: Option<i64>,
    #[umbral(string, max_length = 160)]
    pub actor_label: String,
    #[umbral(string, max_length = 120)]
    pub action: String,
    #[umbral(string, max_length = 12000, widget = "textarea")]
    pub body_markdown: Option<String>,
    /// A tool's input, as JSON. NOT length-capped by design: capping the whole
    /// payload discards the fields that identify a call in order to make room
    /// for a body nobody needed in full. The producer bounds the single
    /// bulk-carrying field per tool instead (mcp/hooks/metadata.mjs), so this
    /// stays complete and parseable at whatever length it naturally is.
    ///
    /// The bound here exists only so a runaway or hostile client cannot write an
    /// unbounded blob; it is far above anything the producer can emit.
    #[umbral(string, max_length = 1000000, widget = "textarea")]
    pub metadata_json: Option<String>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct TaskflowTaskSession {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub task: ForeignKey<TaskflowTask>,
    #[umbral(choices, default = "running")]
    pub state: TaskflowSessionState,
    #[umbral(choices, default = "user")]
    pub actor_kind: TaskflowActorKind,
    #[umbral(on_delete = "set_null")]
    pub actor_user: Option<ForeignKey<AuthUser>>,
    pub actor_agent_id: Option<i64>,
    #[umbral(string, max_length = 160)]
    pub actor_label: String,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub duration_seconds: Option<i64>,
    #[umbral(string, max_length = 8000, widget = "textarea")]
    pub summary_markdown: Option<String>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// A file (usually an image) attached to a task, so a human can give the agent
/// visual/context material the way chat attachments do. The bytes live in the
/// ambient storage backend; this row holds only the key (via `FileField`) plus
/// display metadata. `/media/<key>` serves the file, and the agent can pull it
/// with `download_attachment` exactly like a message attachment.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct TaskflowTaskAttachment {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub task: ForeignKey<TaskflowTask>,
    /// The stored file — serializes as the bare storage key; `.url()` resolves
    /// to `/media/<key>`.
    pub file: FileField,
    /// Original filename the client sent.
    #[umbral(string, max_length = 260)]
    pub name: String,
    /// MIME type identified at save time. The frontend derives image-vs-file
    /// from this (`image/` prefix → inline image).
    #[umbral(string, max_length = 160)]
    pub content_type: String,
    pub size_bytes: i64,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}
