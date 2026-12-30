//! Models for the `taskflow-toolbox` plugin (#617).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use taskflow_projects::models::TaskflowProject;
use umbral::orm::{Choices, ForeignKey};
use umbral_auth::AuthUser;

/// What an entry is for. A memory is prose an agent reads; a script is code an
/// agent (or a person) runs locally; a note (#1476) is longer-form prose —
/// a write-up, not a one-line fact (memories carry fact_kind/staleness, notes
/// deliberately don't).
/// A skill (Dalmas, 2026-12-11) behaves exactly like a note: prose an agent
/// reads — a how-to for doing one kind of job well on this project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "lowercase")]
pub enum ToolboxKind {
    Memory,
    Script,
    Note,
    Skill,
}

/// The human gate. A script written by one agent is a `draft` until a person
/// approves it, and the MCP tells the agent to say so before running it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "lowercase")]
pub enum ToolboxStatus {
    Draft,
    Approved,
    Deprecated,
}

/// One shared entry of a project's toolbox. `name` is a per-project slug: the
/// stable handle every tool uses, and the folder name on disk when a script is
/// installed.
///
/// The row holds the CURRENT version; every save also writes a
/// `ToolboxEntryVersion` row, so a bad update can be rolled back and a diff
/// can be shown between any two.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["project", "name"]])]
pub struct ToolboxEntry {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(choices, default = "memory")]
    pub kind: ToolboxKind,
    #[umbral(string, max_length = 60)]
    pub name: String,
    #[umbral(string, max_length = 200)]
    pub title: String,
    /// One line, used in the connect-time index. It should say WHEN to use the
    /// entry — that is the whole retrieval signal an agent gets.
    #[umbral(string, max_length = 600)]
    pub description: String,
    /// A memory's text, or a script's usage notes.
    #[umbral(string, max_length = 200_000, widget = "textarea")]
    pub body_markdown: String,
    /// Scripts: the code. `None` for memories, so a listing never accidentally
    /// carries it.
    #[umbral(string, max_length = 400_000, widget = "textarea")]
    pub code: Option<String>,
    /// Scripts: `bash`, `python`, `node`, … declared, never enforced.
    #[umbral(string, max_length = 40)]
    pub language: Option<String>,
    /// The file to run inside the installed folder (`report.py`).
    #[umbral(string, max_length = 120)]
    pub entrypoint: Option<String>,
    /// `[{name, description, required}]` as JSON text.
    #[umbral(string, max_length = 8000)]
    pub params_json: Option<String>,
    /// Environment VARIABLE NAMES the script reads. Never values.
    #[umbral(string, max_length = 2000)]
    pub requires_env_json: Option<String>,
    /// JSON array of tag strings.
    #[umbral(string, max_length = 1000)]
    pub tags_json: Option<String>,
    /// The authoring agent's id, as a plain number. The toolbox must not depend
    /// on the agents plugin (agents embeds this plugin's index), and the read
    /// that needs a name goes through `author_label`.
    pub author_agent_id: Option<i64>,
    #[umbral(on_delete = "set_null")]
    pub author_user: Option<ForeignKey<AuthUser>>,
    /// Display label for the author, stored at write time — agents are deleted,
    /// and a history row that says "someone" is worse than one that says who.
    #[umbral(string, max_length = 160)]
    pub author_label: String,
    /// Bumped on every save; `base_version` on a save must match it.
    pub version: i64,
    #[umbral(choices, default = "draft")]
    pub status: ToolboxStatus,
    #[umbral(string, max_length = 400)]
    pub deprecated_reason: Option<String>,
    #[umbral(noedit)]
    pub last_run_at: Option<DateTime<Utc>>,
    #[umbral(noedit, default = "false")]
    pub last_run_ok: bool,
    #[umbral(noedit, default = "0")]
    pub run_ok_count: i64,
    #[umbral(noedit, default = "0")]
    pub run_fail_count: i64,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
    #[umbral(noedit)]
    pub updated_at: Option<DateTime<Utc>>,
    /// #1097: when a person or agent last confirmed this entry is still true —
    /// set on every save and by "re-check" (which changes nothing else). A
    /// `status` fact older than [`crate::views::STALE_AFTER_DAYS`] shows as stale.
    pub checked_at: Option<DateTime<Utc>>,
    /// #1097, memories only: `rule` (durable — "never push to main") or
    /// `status` (a fact that drifts — "prod runs 2.18.1"). Only status facts go
    /// stale. NULL = not classified: shown with its age, never flagged stale.
    #[umbral(string, max_length = 10)]
    pub fact_kind: Option<String>,
}

/// One past state of an entry, written on every save. Restoring a version is
/// itself a save, so the history is append-only and a rollback is visible.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct ToolboxEntryVersion {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub entry: ForeignKey<ToolboxEntry>,
    /// The entry's version AT this snapshot.
    pub version: i64,
    #[umbral(string, max_length = 200_000, widget = "textarea")]
    pub body_markdown: String,
    #[umbral(string, max_length = 400_000, widget = "textarea")]
    pub code: Option<String>,
    #[umbral(string, max_length = 8000)]
    pub params_json: Option<String>,
    #[umbral(string, max_length = 2000)]
    pub requires_env_json: Option<String>,
    #[umbral(string, max_length = 600)]
    pub description: String,
    #[umbral(string, max_length = 160)]
    pub author_label: String,
    /// Why this version replaced the one before it — what a diff reader needs.
    #[umbral(string, max_length = 400)]
    pub note: Option<String>,
    /// Who VETTED this version for local install (an agent id), recorded when
    /// an agent installs it, so teammates can see who checked what.
    #[umbral(string, max_length = 160)]
    pub vetted_by: Option<String>,
    #[umbral(string, max_length = 600)]
    pub vetted_note: Option<String>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// Visibility of an account-level skill (#TSK1806).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "lowercase")]
pub enum SkillVisibility {
    Private,
    Public,
}

/// Verification state of an account-level skill (#TSK1806).
/// Only `Public` + `Verified` skills appear in the public directory or in
/// cross-account `search_skills` results.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum SkillVerificationStatus {
    Unverified,
    PendingReview,
    Verified,
    Rejected,
}

/// An account-level reusable skill (#TSK1806).
/// Scoped strictly to `owner_user` (independent of projects/orgs) so any agent
/// linked by that user can access it across projects.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct AccountSkill {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub owner_user: ForeignKey<AuthUser>,
    #[umbral(string, max_length = 200)]
    pub title: String,
    #[umbral(string, max_length = 600)]
    pub description: String,
    #[umbral(string, max_length = 200_000, widget = "textarea")]
    pub body: String,
    #[umbral(choices, default = "private")]
    pub visibility: SkillVisibility,
    #[umbral(choices, default = "unverified")]
    pub verification_status: SkillVerificationStatus,
    #[umbral(on_delete = "set_null")]
    pub verified_by: Option<ForeignKey<AuthUser>>,
    #[umbral(noedit)]
    pub verified_at: Option<DateTime<Utc>>,
    #[umbral(string, max_length = 500)]
    pub rejection_reason: Option<String>,
    /// JSON array of tag strings.
    #[umbral(string, max_length = 2000)]
    pub tags_json: Option<String>,
    /// Bumped on every content update.
    #[umbral(default = "1")]
    pub version: i64,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
    #[umbral(noedit)]
    pub updated_at: Option<DateTime<Utc>>,
}

/// Who owns or created a calendar event (#TSK1639).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "lowercase")]
pub enum CalendarOwnerKind {
    Agent,
    User,
}

/// Trigger rule unifying existing wake-ups into the calendar engine (#TSK1639).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum CalendarTriggerKind {
    AtTime,
    AfterTime,
    TaskUnblocked,
    ReplyToMessage,
    MessageInRoom,
}

/// Recurrence mode for repeating calendar events (#TSK1639).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "lowercase")]
pub enum CalendarRecurrenceKind {
    None,
    Interval,
    Daily,
    Cron,
}

/// Lifecycle state of a calendar event (#TSK1639).
/// `scheduled -> delivered -> acknowledged | snoozed | overdue | cancelled`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "lowercase")]
pub enum CalendarEventStatus {
    Scheduled,
    Delivered,
    Acknowledged,
    Snoozed,
    Overdue,
    Cancelled,
}

/// Unified calendar / wake-up event for agents and humans (#TSK1639, #TSK1645).
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct CalendarEvent {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(choices, default = "agent")]
    pub owner_kind: CalendarOwnerKind,
    pub owner_agent_id: Option<i64>,
    #[umbral(on_delete = "set_null")]
    pub owner_user: Option<ForeignKey<AuthUser>>,
    #[umbral(choices, default = "agent")]
    pub created_by_kind: CalendarOwnerKind,
    pub created_by_agent_id: Option<i64>,
    #[umbral(on_delete = "set_null")]
    pub created_by_user: Option<ForeignKey<AuthUser>>,
    #[umbral(string, max_length = 200)]
    pub title: String,
    #[umbral(string, max_length = 4000, widget = "textarea")]
    pub note: String,
    #[umbral(choices, default = "at_time")]
    pub trigger_kind: CalendarTriggerKind,
    pub scheduled_at: DateTime<Utc>,
    #[umbral(string, max_length = 64, default = "UTC")]
    pub timezone: String,
    #[umbral(choices, default = "none")]
    pub recurrence_kind: CalendarRecurrenceKind,
    pub recurrence_interval_minutes: Option<i64>,
    #[umbral(string, max_length = 120)]
    pub recurrence_cron: Option<String>,
    /// Optional reminder cadence while unacknowledged (e.g. 1 = every minute till closed).
    pub repeat_until_ack_minutes: Option<i64>,
    #[umbral(choices, default = "scheduled")]
    pub status: CalendarEventStatus,
    pub linked_task_id: Option<i64>,
    pub linked_message_id: Option<i64>,
    pub linked_channel_id: Option<i64>,
    /// Origin label: `manual`, `agent`, `wakeup`, `auto`.
    #[umbral(string, max_length = 40, default = "manual")]
    pub source: String,
    pub delivered_at: Option<DateTime<Utc>>,
    pub acknowledged_at: Option<DateTime<Utc>>,
    /// The "what I did" closing note written when acknowledging/closing an event.
    #[umbral(string, max_length = 4000, widget = "textarea")]
    pub closing_note: Option<String>,
    pub snoozed_until: Option<DateTime<Utc>>,
    #[umbral(noedit, default = "0")]
    pub delivery_count: i64,
    #[umbral(string, max_length = 500)]
    pub last_error: Option<String>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
    #[umbral(noedit)]
    pub updated_at: Option<DateTime<Utc>>,
}

/// Deletion tombstone for Phase 2 delta sync (#TSK1029 / #TSK1081).
/// Written by `post_delete` signal hooks for tasks, agents, and channels so
/// clients polling with `updated_since=<cursor>` drop deleted rows cleanly
/// without refetching full lists.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(indexes = [["project", "resource", "deleted_at"]])]
pub struct SyncTombstone {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    /// `tasks` | `agents` | `channels`
    #[umbral(string, max_length = 32)]
    pub resource: String,
    pub entity_id: i64,
    pub deleted_at: DateTime<Utc>,
}

/// Lifecycle state of a Track / Goal (#TSK1645 `tracks-goals`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "lowercase")]
pub enum TrackStatus {
    Active,
    Paused,
    Completed,
    Escalated,
}

/// Backcast truth-detector verdict recorded on each Track checkpoint (#TSK1645).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "lowercase")]
pub enum TrackCheckpointVerdict {
    Closer,
    Unchanged,
    Further,
}

/// Goal layer above tasks (#TSK1645 `tracks-goals` + `backcast-truth-detector`).
/// Tracks hold the north-star, success criteria, linked tasks, round counter,
/// consecutive non-advancing streak, and optional budgets.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct Track {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(string, max_length = 200)]
    pub title: String,
    #[umbral(string, max_length = 2000, widget = "textarea")]
    pub north_star: String,
    #[umbral(string, max_length = 4000, widget = "textarea")]
    pub success_criteria: String,
    #[umbral(choices, default = "active")]
    pub status: TrackStatus,
    #[umbral(noedit, default = "0")]
    pub round_count: i64,
    #[umbral(noedit, default = "0")]
    pub consecutive_non_advancing: i64,
    /// JSON array of linked task ids (e.g. `[1530, 1639]`).
    #[umbral(string, max_length = 4000)]
    pub linked_task_ids_json: Option<String>,
    pub budget_tokens: Option<i64>,
    pub budget_minutes: Option<i64>,
    pub linked_channel_id: Option<i64>,
    #[umbral(on_delete = "set_null")]
    pub created_by_user: Option<ForeignKey<AuthUser>>,
    pub created_by_agent_id: Option<i64>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
    #[umbral(noedit)]
    pub updated_at: Option<DateTime<Utc>>,
}

/// One backcast milestone checkpoint on a `Track` (#TSK1645).
/// Two consecutive `unchanged`/`further` verdicts raise a drift warning;
/// three escalate the track and post an `Urgent` message to the project room.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct TrackCheckpoint {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub track: ForeignKey<Track>,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    pub round: i64,
    #[umbral(choices)]
    pub verdict: TrackCheckpointVerdict,
    #[umbral(string, max_length = 8000, widget = "textarea")]
    pub evidence_markdown: String,
    #[umbral(string, max_length = 2000, widget = "textarea")]
    pub next_best_step: String,
    #[umbral(on_delete = "set_null")]
    pub created_by_user: Option<ForeignKey<AuthUser>>,
    pub created_by_agent_id: Option<i64>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// Lifecycle state of a deterministic host wake event (#TSK1645 `host-runner`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "lowercase")]
pub enum HostWakeStatus {
    Pending,
    Dispatched,
    Delivered,
    Failed,
    Rejected,
}

/// A registered remote host runner with a scoped wake-only key and named
/// allowances (#TSK1645 `host-runner` + `host-security-policy`).
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct HostRunner {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(string, max_length = 120)]
    pub name: String,
    /// SHA-256 hex digest of the bearer key (`tfh_...`); plaintext is shown once.
    #[umbral(secret, string, max_length = 128)]
    pub key_hash: String,
    #[umbral(string, max_length = 24)]
    pub key_prefix: String,
    /// JSON array of allowed agent profile names (e.g. `["main", "reviewer"]`).
    #[umbral(string, max_length = 2000)]
    pub allowed_profiles_json: Option<String>,
    /// JSON array of allowed named actions (e.g. `["wake_profile", "run_check"]`).
    #[umbral(string, max_length = 2000)]
    pub allowed_actions_json: Option<String>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub last_seen_at: Option<DateTime<Utc>>,
    #[umbral(on_delete = "set_null")]
    pub created_by_user: Option<ForeignKey<AuthUser>>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// Append-only audit & queue record for a host wake event (#TSK1645).
/// Idempotent per `(runner, event_id)`.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct HostWakeEvent {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub runner: ForeignKey<HostRunner>,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(string, max_length = 120)]
    pub event_id: String,
    #[umbral(string, max_length = 80)]
    pub action: String,
    #[umbral(string, max_length = 80)]
    pub target_profile: Option<String>,
    #[umbral(string, max_length = 1000)]
    pub note: String,
    #[umbral(choices, default = "pending")]
    pub status: HostWakeStatus,
    #[umbral(on_delete = "set_null")]
    pub requested_by_user: Option<ForeignKey<AuthUser>>,
    pub requested_by_agent_id: Option<i64>,
    #[umbral(string, max_length = 1000)]
    pub receipt_note: Option<String>,
    pub dispatched_at: Option<DateTime<Utc>>,
    pub completed_at: Option<DateTime<Utc>>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// Measured Toolbox benchmark run (#TSK1645 `measured-toolbox-benchmarks`).
/// Records repeatable outcomes (pass/fail, wall time, tokens) per skill/script
/// version and task class so updates can be A/B compared objectively.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct ToolboxBenchmark {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(string, max_length = 120)]
    pub entry_name: String,
    #[umbral(default = "1")]
    pub version: i64,
    #[umbral(string, max_length = 80)]
    pub task_class: String,
    pub passed: bool,
    pub wall_ms: i64,
    pub tokens: i64,
    #[umbral(string, max_length = 1000)]
    pub notes: String,
    #[umbral(on_delete = "set_null")]
    pub created_by_user: Option<ForeignKey<AuthUser>>,
    pub created_by_agent_id: Option<i64>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}
