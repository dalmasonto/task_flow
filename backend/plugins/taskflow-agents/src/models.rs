//! Models for the `taskflow-agents` plugin.
//!
//! The chat model is group-first: users and agents join channels, so direct
//! messages, project rooms, and task rooms all use the same interface.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use taskflow_projects::models::TaskflowProject;
use taskflow_tasks::models::{TaskflowTask, TaskflowTaskAttachment};
use umbral::orm::{Choices, FileField, ForeignKey};
use umbral_auth::AuthUser;

/// #29: one directed target of a chat message — an agent (pane delivery) or a
/// user (mention). Serialized as a JSON array in `TaskflowAgentMessage.targets`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MessageTarget {
    /// "agent" or "user".
    pub kind: String,
    pub id: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowAgentStatus {
    Offline,
    Connected,
    Idle,
    Busy,
    Blocked,
    Revoked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowCredentialStatus {
    Active,
    Revoked,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowAgentSessionStatus {
    Connected,
    Disconnected,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowChannelKind {
    Project,
    Task,
    Direct,
    Incident,
    /// #42: a user-created room with an explicit member list (agents-only,
    /// PMs-only, …). Membership-scoped like Direct — only its roster sees it.
    Group,
}

impl TaskflowChannelKind {
    /// Private to its explicit roster: a DM, or a #42 Group. Every gate that
    /// lets a non-roster project member (or agent) in must skip these. Before
    /// this, the write and agent paths only exempted `Direct`, so anyone in the
    /// project could join, post to and (as an agent) read a private Group.
    pub fn is_private(self) -> bool {
        matches!(self, Self::Direct | Self::Group)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowChannelMemberKind {
    User,
    Agent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowMessagePriority {
    Normal,
    Important,
    Urgent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowTerminalStream {
    Stdout,
    Stderr,
    Stdin,
    System,
    /// A complete screen capture that REPLACES the view rather than appending to
    /// it. Needed for full-screen TUI agents: a program on tmux's alternate
    /// screen buffer has no scrollback (`history_size` stays flat), so there is
    /// no stream of new output to append — the only observable state is the
    /// current screen, redrawn in place. Readers render the latest snapshot and
    /// ignore earlier ones.
    Snapshot,
}

/// A reviewer's verdict on a task. `approved` moves the task to `done`;
/// `changes_requested` moves it back to `in_progress` (see the review endpoints
/// in `views.rs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowReviewDecision {
    Approved,
    ChangesRequested,
}

#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct TaskflowAgent {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(string, max_length = 120)]
    pub display_name: String,
    /// Stable agent identifier read from `.taskflow.json` or a future auth flow.
    #[umbral(string, max_length = 160, unique)]
    pub identifier: String,
    #[umbral(string, max_length = 180)]
    pub fingerprint: Option<String>,
    #[umbral(string, max_length = 500)]
    pub project_root: Option<String>,
    #[umbral(string, max_length = 500)]
    pub taskflow_file_path: Option<String>,
    #[umbral(string, max_length = 120)]
    pub runtime: Option<String>,
    #[umbral(string, max_length = 80)]
    pub version: Option<String>,
    #[umbral(choices, default = "offline")]
    pub status: TaskflowAgentStatus,
    /// The human who linked this agent. #1127: ACCESS-GRANTING (they may
    /// drive its terminal and answer its prompts), so `privileged`: auto-REST
    /// create/update strips it and only the link handler writes it.
    #[umbral(on_delete = "set_null", privileged)]
    pub linked_by: Option<ForeignKey<AuthUser>>,
    #[umbral(privileged, string, max_length = 160)]
    pub linked_user_label: Option<String>,
    /// #1078: who makes the model behind this agent (`anthropic`, `openai`,
    /// `google`, `other`), set by its owner/admin or linked human through
    /// `PATCH /api/taskflow/agents/{agent}`. Null when nobody said.
    #[umbral(privileged, string, max_length = 40)]
    pub provider: Option<String>,
    /// #1078: the model's name, free text (e.g. `claude-opus-5-5`).
    #[umbral(privileged, string, max_length = 80)]
    pub model: Option<String>,
    /// #1088: the shell line that starts this agent (e.g.
    /// `claude --dangerously-skip-permissions`), composed in the dashboard's
    /// Run dialog from its provider + remembered flags and saved here so
    /// `taskflow start` runs the same command on any machine. `privileged`:
    /// auto-REST strips it; only `PATCH /agents/{id}` (owner/admin/linked
    /// human) writes it. One line: the PATCH handler rejects line breaks.
    #[umbral(privileged, string, max_length = 2000, widget = "textarea")]
    pub start_command: Option<String>,
    pub last_seen_at: Option<DateTime<Utc>>,
    /// #615: the agent's role instructions (markdown), read by the agent through
    /// `whoami`. `privileged`: auto-REST create/update strips it. The only
    /// writers are `PUT /api/taskflow/agents/{agent}/instructions`
    /// (manager-gated) and `link_agent` when it creates the agent. There is no
    /// `max_length` and no size cap (Postgres TEXT).
    #[umbral(privileged, widget = "textarea")]
    pub instructions_markdown: Option<String>,
    /// #615: when `instructions_markdown` last changed. The MCP compares it on
    /// reconnect to tell the agent to re-read. Server-stamped.
    #[umbral(privileged)]
    pub instructions_updated_at: Option<DateTime<Utc>>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct TaskflowAgentCredential {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(on_delete = "set_null")]
    pub issued_by: Option<ForeignKey<AuthUser>>,
    #[umbral(string, max_length = 120)]
    pub name: String,
    /// A non-secret prefix shown in the UI so a user can identify the key.
    #[umbral(string, max_length = 40, unique)]
    pub key_prefix: String,
    /// Store a hash or KMS reference only; never the raw key.
    #[umbral(string, max_length = 260)]
    pub key_hash: String,
    #[umbral(choices, default = "active")]
    pub status: TaskflowCredentialStatus,
    /// #605: the capabilities this KEY carries beyond ordinary agent access,
    /// as a canonical JSON array of scope names (e.g. `["agents:manage"]`).
    /// `None` = an ordinary agent key, which is what every key minted before
    /// this column existed is, and what an agent-authed mint always produces.
    ///
    /// Per-CREDENTIAL, not per-agent: the same agent identity can hold a plain
    /// key and a scoped one, and revoking/downgrading is minting a new key.
    /// Only a human owner/admin may attach a scope (`link_agent`); the column
    /// is `privileged`, so auto-REST can never write it, and no other writer
    /// exists. `max_length` is generous for the single scope plus room for the
    /// next ones; the allowlist in `views::normalize_scopes` is the real cap.
    #[umbral(privileged, string, max_length = 200)]
    pub scopes: Option<String>,
    /// #700: the DEFAULT-ON capabilities this key is NOT allowed to use, as a
    /// canonical JSON array (e.g. `["design:write"]`). `None` = nothing denied,
    /// which is every key minted before the column existed. Same rules as
    /// `scopes`: per-credential, written only by `link_agent` for an
    /// owner/admin, `privileged` so auto-REST cannot write it. The effective set
    /// is `DEFAULT_CAPABILITIES − denied ∪ scopes` (see `scopes::effective_capabilities`).
    #[umbral(privileged, string, max_length = 200)]
    pub denied_scopes: Option<String>,
    pub expires_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct TaskflowAgentSession {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub agent: ForeignKey<TaskflowAgent>,
    #[umbral(on_delete = "set_null")]
    pub connected_by: Option<ForeignKey<AuthUser>>,
    #[umbral(string, max_length = 180, unique)]
    pub session_identifier: String,
    #[umbral(string, max_length = 120)]
    pub host: Option<String>,
    pub pid: Option<i64>,
    #[umbral(string, max_length = 500)]
    pub cwd: Option<String>,
    #[umbral(string, max_length = 80)]
    pub transport: Option<String>,
    #[umbral(choices, default = "connected")]
    pub status: TaskflowAgentSessionStatus,
    pub connected_at: DateTime<Utc>,
    pub last_seen_at: Option<DateTime<Utc>>,
    pub disconnected_at: Option<DateTime<Utc>>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct TaskflowAgentChannel {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(string, max_length = 180)]
    pub title: String,
    #[umbral(string, max_length = 500)]
    pub topic: Option<String>,
    #[umbral(choices, default = "project")]
    pub kind: TaskflowChannelKind,
    #[umbral(on_delete = "set_null")]
    pub task: Option<ForeignKey<TaskflowTask>>,
    #[umbral(on_delete = "set_null")]
    pub created_by_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub created_by_agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(default = "false")]
    pub archived: bool,
    /// Marks THE public room of this project — the shared room everyone in the
    /// project talks in. Exactly one channel per project carries it, and it keeps
    /// `kind = Project` so the existing project-wide visibility gates treat it as
    /// a shared room. The title ("Project room") is cosmetic.
    ///
    /// It exists because a project may hold any number of OTHER rooms — users
    /// create #42 Groups freely, and that is harmless by design — which makes
    /// every looser selector ambiguous: a lookup by `kind`, by `title`, or by
    /// index/order can land on a user's room. This flag makes the two special
    /// rooms findable by what they ARE, never by where they sort.
    ///
    /// `noedit`: the dynamic write path refuses to SET a `noedit` column, so a
    /// marker cannot be cleared or forged through auto-REST/admin even if the
    /// channel table ever leaves the read-only list that protects it today.
    /// `created_at` is the in-repo precedent for the same guard.
    #[umbral(default = "false", noedit)]
    pub is_public: bool,
    /// Marks THE design room of this project — the one channel the design
    /// conversation lives in. Same one-per-project rule, same reasoning, and the
    /// same `kind = Project` as `is_public`: the two markers are siblings and
    /// both are ensured together (see `views::ensure_project_rooms`).
    ///
    /// With this, placement decides what a design message is: a message is the
    /// design conversation's when it was posted HERE, and
    /// `TaskflowAgentMessage.is_design` is derived from that (see its doc).
    ///
    /// `noedit` for the same reason as `is_public`: the ORM, not a route list,
    /// is what keeps the markers honest.
    #[umbral(default = "false", noedit)]
    pub is_design: bool,
    /// #1478: the room's logo, a storage key (`<uuid>-avatar.webp`). Written only
    /// by `POST /api/taskflow/channels/{c}/avatar`, which re-encodes the upload
    /// (the profile-photo pipeline); `media_access` lets the room's readers fetch it.
    /// `noedit`: never set through auto-REST.
    #[umbral(string, max_length = 255, noedit)]
    pub avatar: Option<String>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["channel", "user"]])]
pub struct TaskflowAgentChannelMember {
    pub id: i64,
    /// Denormalized from `channel.project` so realtime can route membership
    /// events to a per-project group. `TaskflowAgentMessage` denormalizes
    /// `project` for the same reason.
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub channel: ForeignKey<TaskflowAgentChannel>,
    #[umbral(choices, default = "user")]
    pub member_kind: TaskflowChannelMemberKind,
    #[umbral(on_delete = "set_null")]
    pub user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub display_name: String,
    #[umbral(string, max_length = 80)]
    pub role: String,
    #[umbral(noedit, auto_now_add)]
    pub joined_at: Option<DateTime<Utc>>,
}

/// #701: the two reads the app makes of this table are both
/// `filter(x).orderBy("-created_at", "-id")` — a channel's thread and a
/// project's recent messages. Without these, Postgres walks the id index
/// backwards and discards every row of every OTHER channel, so a page load
/// costs `total_messages` instead of `page_size`; the chat is the
/// fastest-growing table, which is what "it gets slower as time goes by"
/// looks like. Ascending, so a backward scan serves the DESC order.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(indexes = [["channel", "created_at", "id"], ["project", "created_at", "id"]])]
pub struct TaskflowAgentMessage {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub channel: ForeignKey<TaskflowAgentChannel>,
    #[umbral(on_delete = "set_null")]
    pub task: Option<ForeignKey<TaskflowTask>>,
    #[umbral(choices, default = "user")]
    pub sender_kind: TaskflowChannelMemberKind,
    #[umbral(on_delete = "set_null")]
    pub sender_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub sender_agent: Option<ForeignKey<TaskflowAgent>>,
    /// #29: a directed group message names the one agent whose pane should get
    /// it. `None` broadcasts to every agent on the channel (the default). Only
    /// gates PANE delivery via the MCP — the message is still visible in the
    /// channel to everyone.
    #[umbral(on_delete = "set_null")]
    pub target_agent: Option<ForeignKey<TaskflowAgent>>,
    /// #29: the full set of directed targets — agents (pane delivery) and users
    /// (mention/attribution). A JSON array of `{kind,id}` objects. Empty/None
    /// broadcasts to every agent, exactly like `target_agent = None`. This
    /// supersedes the single `target_agent`, which is kept populated (the first
    /// agent target) for back-compat with rows/readers that predate this field.
    #[umbral(string, max_length = 4000)]
    pub targets: Option<String>,
    #[umbral(string, max_length = 160)]
    pub sender_label: String,
    // A message body can be very long (a pasted document, a full report) — cap it
    // generously at ~10 MiB rather than the old 20k chars. SQLite TEXT is
    // unbounded; this is the app-level ceiling, matched by MAX_BODY_CHARS.
    #[umbral(string, max_length = 10_485_760, widget = "textarea")]
    pub body_markdown: String,
    #[umbral(choices, default = "normal")]
    pub priority: TaskflowMessagePriority,
    /// Marks a message as belonging to the design conversation. **Derived, not
    /// declared**: both send paths set it from the DESTINATION channel's
    /// `is_design` marker — true exactly when the message was posted into the
    /// project's design room — and override whatever the client sent. The
    /// `is_design` request parameter is still ACCEPTED on both paths (so no
    /// client breaks) but no longer decides placement.
    ///
    /// The column is kept and kept populated for back-compat with rows and
    /// readers that predate the design room (the repo's precedent is
    /// `target_agent`, above): the design page's own filters, its badge, the
    /// retry path and the optimistic store all still read it.
    #[umbral(default = "false")]
    pub is_design: bool,
    /// Client-generated correlation id. The sender renders its bubble
    /// optimistically keyed by this value, then reconciles whichever arrives
    /// first — the SSE echo or the POST response. Also the idempotency key:
    /// re-posting the same nonce to the same channel returns the stored row.
    #[umbral(string, max_length = 64)]
    pub client_nonce: Option<String>,
    /// When the body was last edited through the trusted edit endpoint. Null
    /// for a never-edited message. Set server-side only — the UI renders it as
    /// an "(edited)" marker, and the MCP redelivers an edited message to agent
    /// panes so an agent can proceed from the revised content.
    #[umbral(noedit)]
    pub edited_at: Option<DateTime<Utc>>,
    /// #317: the message this one answers — a message id in the SAME channel
    /// (checked on both send paths), or null for a message that starts a line
    /// of its own. A bare id rather than a self-referencing foreign key: the
    /// reply must outlive nothing in particular, and a reader that finds the
    /// parent gone simply shows no quote.
    #[umbral(noedit)]
    pub reply_to: Option<i64>,
    /// #644: a structured question set attached to this message — a JSON
    /// object of `{title?, questions: [...], submit_label?, cancel_label?}`
    /// where each question is a radio, select, text or date input. Stored as a
    /// JSON STRING, exactly like `targets`, so nothing new is needed to carry
    /// it; `questions::validate` owns the schema and both send paths run it, so
    /// a set the UI could not render never reaches a row.
    ///
    /// The answers are NOT stored here: they ride back as an ordinary reply
    /// message, which is the whole point — no new transport, and the agent
    /// reads prose.
    #[umbral(noedit, string, max_length = 20_000)]
    pub questions: Option<String>,
    /// Chat threads: the root message this one is a thread reply under, or
    /// null for an ordinary message. Always a ROOT (a message whose own
    /// `thread_root` is null) in the SAME channel; both send paths check that,
    /// so threads are one level deep. A bare id like `reply_to`.
    #[umbral(noedit, index)]
    pub thread_root: Option<i64>,
    /// Chat threads: whether this message shows in the channel feed. True for
    /// every ordinary message and for a thread reply sent with `also_send`;
    /// false for a thread-only reply, which lives in its thread panel and
    /// reaches only its thread's participants. **Derived at create, never
    /// accepted**, so the feed can page exactly on `?in_channel=true`.
    #[umbral(noedit, default = "true")]
    pub in_channel: bool,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// A file attached to a chat message. One row per uploaded file; the file
/// itself lives in the ambient storage backend (a `FileField` holds only the
/// storage key). `project` is denormalized from `message.channel.project` for
/// realtime routing and read scoping, exactly like `TaskflowAgentMessage`.
///
/// Created only through the trusted send endpoint (`POST
/// /api/taskflow/agents/messages`), never client REST — see
/// `backend::rest::READ_ONLY_PROJECT_SCOPED_TABLES`.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(indexes = [["channel", "created_at", "id"], ["project", "created_at", "id"]])]
pub struct TaskflowMessageAttachment {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub message: ForeignKey<TaskflowAgentMessage>,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    /// Denormalized from `message.channel`, and the column the REST scope
    /// filters on.
    ///
    /// Attachments must follow their CHANNEL, not their project: this row
    /// carries the storage key and `/media/<key>` serves the file, so scoping it
    /// by `project` made every DM's files readable by every project member.
    /// `ScopeDecision::RestrictIn` compiles to a plain column predicate and
    /// cannot traverse `message__channel`, so the channel has to live here.
    ///
    /// Nullable only because SQLite cannot add a NOT NULL column to a populated
    /// table; the backfill migration fills every existing row. A NULL is denied
    /// by the scope rather than allowed — `RestrictIn` never matches it — so the
    /// failure mode is an invisible attachment, not a leaked one.
    #[umbral(on_delete = "cascade")]
    pub channel: Option<ForeignKey<TaskflowAgentChannel>>,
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

/// Tracks how far a single member (a user OR an agent) has read in a channel —
/// the "read receipt" / unread-cursor primitive. One row per (channel, member):
/// the `unique_together` pairs enforce it at the DB layer, and the read
/// endpoints upsert forward-only (a cursor never moves backwards).
///
/// `project` is denormalized from `channel.project` for realtime routing and
/// read scoping, exactly like `TaskflowAgentMessage` / `TaskflowAgentChannelMember`.
/// Exactly one of `member_user` / `member_agent` is set, matching `member_kind`.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["channel", "member_user"], ["channel", "member_agent"]])]
pub struct TaskflowChannelReadCursor {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub channel: ForeignKey<TaskflowAgentChannel>,
    #[umbral(choices, default = "user")]
    pub member_kind: TaskflowChannelMemberKind,
    #[umbral(on_delete = "set_null")]
    pub member_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub member_agent: Option<ForeignKey<TaskflowAgent>>,
    /// The furthest message this member has read. Only ever advanced forward.
    #[umbral(on_delete = "set_null")]
    pub last_read_message: Option<ForeignKey<TaskflowAgentMessage>>,
    /// When the cursor last advanced. Set explicitly on every write (not
    /// `auto_now`) so the value is the read time, independent of row creation.
    pub last_read_at: DateTime<Utc>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
// #46: the append path runs `WHERE session = ? ORDER BY sequence DESC LIMIT 1`
// on every frame — a per-append scan that degrades as a transcript lengthens.
// A (session, sequence) index turns it into an index seek.
#[umbral(indexes = [["session", "sequence"]])]
pub struct TaskflowAgentTerminalFrame {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub agent: ForeignKey<TaskflowAgent>,
    #[umbral(on_delete = "set_null")]
    pub session: Option<ForeignKey<TaskflowAgentSession>>,
    #[umbral(on_delete = "set_null")]
    pub task: Option<ForeignKey<TaskflowTask>>,
    #[umbral(choices, default = "stdout")]
    pub stream: TaskflowTerminalStream,
    #[umbral(default = "0")]
    pub sequence: i64,
    #[umbral(string, max_length = 20000, widget = "textarea")]
    pub content: String,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}


/// How a pending prompt was resolved. `pending` is the only state a human can
/// act on; the rest are terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowPromptStatus {
    Pending,
    Answered,
    /// The prompt left the agent's screen before anyone answered it — the agent
    /// was answered locally, timed out, or cancelled.
    Cancelled,
}

/// A question an agent's terminal is BLOCKED on — a Claude Code permission
/// prompt ("Do you want to proceed? 1. Yes 2. No").
///
/// Detected by parsing the mirrored screen rather than reported by the agent
/// itself: the agent is stopped waiting for a keypress at that moment and cannot
/// tell anyone. Storing it as a row is what lets a human answer from the
/// dashboard, and what makes "the agent is stuck waiting" visible instead of
/// something you discover by looking at its terminal.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct TaskflowAgentPrompt {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub agent: ForeignKey<TaskflowAgent>,
    #[umbral(on_delete = "cascade")]
    pub session: ForeignKey<TaskflowAgentSession>,
    /// Who the question is for (#6): the user of the agent's current DM — the
    /// person who most recently messaged it directly — derived server-side when
    /// the prompt is reported. `None` when the agent has no DM history; the
    /// dashboard then shows the prompt to every project member (the old default).
    #[umbral(on_delete = "set_null")]
    pub target_user: Option<ForeignKey<AuthUser>>,
    /// The question as it appears on screen.
    #[umbral(string, max_length = 2000)]
    pub question: String,
    /// The questions and their options, as JSON. A child table would be more
    /// normal, but these are written once, read whole, and never queried.
    ///
    /// Two shapes, both readable: a bare option list (one question, how rows
    /// were written before multi-question support) or a list of
    /// `{ question, kind, options }`. `AskUserQuestion` accepts several
    /// questions per call, and four options each carry a label plus a
    /// description — 8000 chars overflowed on three questions, and a truncated
    /// prompt is an unanswerable one.
    #[umbral(string, max_length = 40000, widget = "textarea")]
    pub options_json: String,
    /// `single` (press one number) or `multi` (toggle several, then confirm).
    /// A multi prompt must NOT be answered by sending one digit.
    #[umbral(string, max_length = 16, default = "single")]
    pub kind: String,
    /// Identity of the QUESTION, so a redraw (cursor moved) updates this row
    /// instead of creating another.
    #[umbral(string, max_length = 300)]
    pub fingerprint: String,
    #[umbral(choices, default = "pending")]
    pub status: TaskflowPromptStatus,
    /// The option number a human chose (the first one, for display). Null until
    /// answered.
    pub answer: Option<i64>,
    /// The chosen numbers as JSON: flat (`[1,3]`) for a single question, nested
    /// (`[[2],[1,3]]`) for a set — one list per question, in the order asked.
    /// The agent needs the whole thing to reproduce the keystrokes.
    #[umbral(string, max_length = 2000)]
    pub answer_json: Option<String>,
    /// Free-text "Other" answers as JSON: one entry per question, `null` where
    /// the question has no Other pick. e.g. `["my own take"]` or `[null,"x"]`.
    /// A validation bound, not a column type — no migration.
    #[umbral(string, max_length = 40000)]
    pub answer_text_json: Option<String>,
    #[umbral(on_delete = "set_null")]
    pub answered_by: Option<ForeignKey<AuthUser>>,
    pub answered_at: Option<DateTime<Utc>>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// A review of a task by a human OR an agent reviewer. Lives in this plugin (not
/// `taskflow-tasks`) so it can FK BOTH `TaskflowTask` and `TaskflowAgent` — the
/// tasks plugin does not depend on this one, so the reverse would be a cycle.
///
/// Exactly one of `reviewer_user` / `reviewer_agent` is set, matching
/// `reviewer_kind`. `project` is denormalized from the task for realtime routing
/// and read scoping, exactly like the chat tables. Created only through the
/// trusted review endpoints (`POST /api/taskflow/tasks/{task}/review` and its
/// agent variant), never client REST — see
/// `backend::rest::READ_ONLY_PROJECT_SCOPED_TABLES`.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct TaskflowTaskReview {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub task: ForeignKey<TaskflowTask>,
    #[umbral(choices, default = "user")]
    pub reviewer_kind: TaskflowChannelMemberKind,
    #[umbral(on_delete = "set_null")]
    pub reviewer_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub reviewer_agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub reviewer_label: String,
    #[umbral(choices, default = "approved")]
    pub decision: TaskflowReviewDecision,
    #[umbral(string, max_length = 12000, widget = "textarea")]
    pub body_markdown: Option<String>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// A single key a human sent to an agent's terminal from the dashboard. The
/// agent's MCP mirror listens on the project's `terminal_inputs` realtime group
/// and types the key into its tmux pane (see mcp/src/events.ts `onTerminalKey`).
/// Write-once and never queried — a short-lived signal, like a keystroke itself.
/// `agent` is projected on the realtime event so each agent's mirror can tell
/// whether a broadcast key is meant for it.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct TaskflowTerminalInput {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub agent: ForeignKey<TaskflowAgent>,
    /// One tmux key NAME — a digit or a named navigation key. Validated against
    /// an allowlist at the endpoint; never a literal string or a control combo.
    /// Empty when the row carries `text` instead.
    #[umbral(string, max_length = 16)]
    pub keys: String,
    /// #180: a line of text to type into the pane and submit — a `/command` or
    /// a prompt, exactly as the human wrote it. Printable characters only
    /// (validated at the endpoint), so it cannot smuggle a control key. Null
    /// for a key row. Kept apart from `keys` so an MCP that predates it sees an
    /// empty key, which its allowlist refuses, rather than text it would
    /// misread as a key name.
    #[umbral(string, max_length = 1000)]
    pub text: Option<String>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #43: a short-lived, single-use ticket for the realtime SSE handshake.
///
/// `EventSource` can't send an `Authorization` header, and #41's workaround put
/// the long-lived bearer token in the SSE URL. Instead the client mints one of
/// these (authenticated by the normal token), then connects with the ticket —
/// so only a seconds-long one-shot ever appears in a URL/log. Only the HASH of
/// the ticket is stored, never the plaintext.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct TaskflowRealtimeTicket {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub user: ForeignKey<AuthUser>,
    /// `umbral_auth::digest_token(plaintext)` — the SHA-256/base64 digest, never
    /// the ticket itself. Looked up on connect.
    #[umbral(string, max_length = 128)]
    pub token_hash: String,
    /// After this instant the ticket is dead even if unused.
    pub expires_at: DateTime<Utc>,
    /// Set the first time the ticket is redeemed — single-use, so a replay fails.
    pub used_at: Option<DateTime<Utc>>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #1099: one answer to one question of a message's question set (#644).
///
/// **Append-only, and never written to the message row.** Changing a message
/// row makes every agent's MCP re-type it into its pane as an EDIT (#107), so
/// answers live here instead and the question message stays untouched. The
/// newest row per `(message, key)` is the current answer; older rows are the
/// history ("change answer" appends, it never overwrites).
///
/// Written ONLY by `POST …/messages/{message}/answers` (`answers.rs`), which
/// derives the answerer from the caller. Auto-REST serves it read-only and
/// CHANNEL-scoped (`backend::rest::CHANNEL_SCOPED_TABLES`), exactly like the
/// message it answers — so `channel` is denormalized here for that scope.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(indexes = [["message", "key", "id"], ["channel", "message", "id"]])]
pub struct TaskflowMessageAnswer {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub channel: ForeignKey<TaskflowAgentChannel>,
    #[umbral(on_delete = "cascade")]
    pub message: ForeignKey<TaskflowAgentMessage>,
    /// The question's `key` in the message's set.
    #[umbral(string, max_length = 40)]
    pub key: String,
    /// The answer as JSON: a bool (yes_no), a string (radio/select/text/date),
    /// or an array of strings (multi). Validated against the question first.
    #[umbral(string, max_length = 8000)]
    pub value_json: String,
    #[umbral(choices, default = "user")]
    pub answered_by_kind: TaskflowChannelMemberKind,
    #[umbral(on_delete = "set_null")]
    pub answered_by_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub answered_by_agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub answered_by_label: String,
    /// The auto-reply this submission posted (one per submit, shared by every
    /// answer in it). Bare id, like `reply_to`.
    pub reply_message_id: Option<i64>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #1095: "I'm answering this" — a claim on a message aimed at several agents,
/// so two agents stop answering the same thing seconds apart (#886 §2.3).
///
/// Never written to the message row (an update re-types it into every agent
/// pane as an edit). Whether a claim is ACTIVE is derived on read: not
/// released, not expired, and the claimer has not yet replied to the message
/// (`reply_to = message`, created after `claimed_at`). Replying clears it with
/// no write at all. Written ONLY by the claim endpoints (`claims.rs`); auto-REST
/// serves it read-only and CHANNEL-scoped, so `channel` is denormalized here.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(indexes = [["message", "id"], ["channel", "message", "id"]])]
pub struct TaskflowMessageClaim {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub channel: ForeignKey<TaskflowAgentChannel>,
    #[umbral(on_delete = "cascade")]
    pub message: ForeignKey<TaskflowAgentMessage>,
    #[umbral(choices, default = "agent")]
    pub claimer_kind: TaskflowChannelMemberKind,
    #[umbral(on_delete = "set_null")]
    pub claimer_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub claimer_agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub claimer_label: String,
    pub claimed_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub released_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowWakeTrigger {
    /// `fire_at` passes.
    AfterTime,
    /// `target_task` stops being blocked (status not `blocked`, no open decision).
    TaskUnblocked,
    /// A message arrives with `reply_to = target_message`.
    ReplyToMessage,
    /// A message is posted in `watch_channel` (optionally only one mentioning the agent).
    MessageInRoom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowWakeDeliver {
    /// A targeted notice in the agent's private "Wake-ups" DM (reaches its pane).
    Pane,
    /// A targeted message in `deliver_channel`.
    Room,
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowWakeStatus {
    Armed,
    /// Fired and delivered.
    Fired,
    /// Fired while the agent had no live session; delivered on its next one.
    Missed,
    Paused,
    Cancelled,
}

/// #1113: a wake-up rule — "wake this agent when X" (#886 §3.2).
///
/// Delivery is ALWAYS a chat message (never a raw terminal input), so it rides
/// the MCP's pane queue and prompt gate: a wake-up can never answer a
/// permission prompt by typing into the pane. Written ONLY by `wakeups.rs`;
/// auto-REST serves it read-only and project-scoped.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(indexes = [["project", "status", "id"], ["agent", "status", "id"], ["trigger_kind", "status"]])]
pub struct TaskflowWakeRule {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    /// The agent this rule wakes.
    #[umbral(on_delete = "cascade")]
    pub agent: ForeignKey<TaskflowAgent>,
    #[umbral(on_delete = "set_null")]
    pub created_by_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub created_by_agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub created_by_label: String,
    #[umbral(choices, default = "after_time")]
    pub trigger_kind: TaskflowWakeTrigger,
    pub target_task: Option<i64>,
    pub target_message: Option<i64>,
    #[umbral(on_delete = "cascade")]
    pub watch_channel: Option<ForeignKey<TaskflowAgentChannel>>,
    #[umbral(default = "false")]
    pub mentions_only: bool,
    pub fire_at: Option<DateTime<Utc>>,
    /// What the agent reads when the rule fires.
    #[umbral(string, max_length = 1000)]
    pub note: String,
    #[umbral(choices, default = "pane")]
    pub deliver: TaskflowWakeDeliver,
    #[umbral(on_delete = "set_null")]
    pub deliver_channel: Option<ForeignKey<TaskflowAgentChannel>>,
    /// The agent's private "Wake-ups" DM, once one has been made for it.
    #[umbral(on_delete = "set_null")]
    pub pane_channel: Option<ForeignKey<TaskflowAgentChannel>>,
    #[umbral(choices, default = "armed")]
    pub status: TaskflowWakeStatus,
    pub fired_at: Option<DateTime<Utc>>,
    pub delivered_at: Option<DateTime<Utc>>,
    /// What fired it ("message:123", "task:45", "time").
    #[umbral(string, max_length = 120)]
    pub source_ref: Option<String>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
    #[umbral(noedit)]
    pub updated_at: Option<DateTime<Utc>>,
}

/// #1096: a channel's pinned "current state" (#886 §3.3) — what the room is
/// working on right now, so the next agent reads that first instead of hunting
/// for the newest HANDOFF post. Append-only: the newest row is current, the
/// rest is history. Written ONLY by `channel_state.rs`; auto-REST serves it
/// read-only and CHANNEL-scoped (a DM's state is the DM's).
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(indexes = [["channel", "id"]])]
pub struct TaskflowChannelState {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub channel: ForeignKey<TaskflowAgentChannel>,
    #[umbral(string, max_length = 8000, widget = "textarea")]
    pub body_markdown: String,
    #[umbral(choices, default = "user")]
    pub author_kind: TaskflowChannelMemberKind,
    #[umbral(on_delete = "set_null")]
    pub author_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub author_agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub author_label: String,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #1498: a task's structured handoff — the newest row is current, the rest
/// is history (the channel-state pattern, per task). Free markdown: state,
/// branch/PRs, what was verified, next step, open questions.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(indexes = [["task", "id"]])]
pub struct TaskflowTaskHandoff {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub task: ForeignKey<TaskflowTask>,
    #[umbral(string, max_length = 8000, widget = "textarea")]
    pub body_markdown: String,
    #[umbral(choices, default = "user")]
    pub author_kind: TaskflowChannelMemberKind,
    #[umbral(on_delete = "set_null")]
    pub author_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub author_agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub author_label: String,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #1098: where a review request stands. `open` until the named reviewer's
/// `report_review` answers it, or the requester cancels it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowReviewRequestStatus {
    Open,
    Answered,
    Cancelled,
}

/// #1098 (#886 §3.9): "please review this task" — who asks, who is named, and
/// what to look at. Answered by the named reviewer's review on the task
/// (`apply_review` links the resulting `TaskflowTaskReview`). Written ONLY by
/// `review_requests.rs`; auto-REST serves it read-only and project-scoped.
///
/// `reviewer_key` ("user:1" / "agent:5") exists for the partial unique index:
/// at most one OPEN request per (task, reviewer). The nullable FK pair could not
/// carry it, because SQL treats NULLs as distinct in a unique index.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(indexes = [["task", "status"], ["project", "status"]])]
pub struct TaskflowReviewRequest {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub task: ForeignKey<TaskflowTask>,
    #[umbral(choices, default = "user")]
    pub requester_kind: TaskflowChannelMemberKind,
    #[umbral(on_delete = "set_null")]
    pub requester_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub requester_agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub requester_label: String,
    #[umbral(choices, default = "agent")]
    pub reviewer_kind: TaskflowChannelMemberKind,
    #[umbral(on_delete = "set_null")]
    pub reviewer_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub reviewer_agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub reviewer_label: String,
    #[umbral(string, max_length = 40)]
    pub reviewer_key: String,
    /// A diff or PR link (http/https only).
    #[umbral(string, max_length = 500)]
    pub link: Option<String>,
    /// What to look at.
    #[umbral(string, max_length = 4000, widget = "textarea")]
    pub focus_markdown: Option<String>,
    #[umbral(choices, default = "open")]
    pub status: TaskflowReviewRequestStatus,
    /// The review that answered it.
    #[umbral(on_delete = "set_null")]
    pub review: Option<ForeignKey<TaskflowTaskReview>>,
    pub closed_at: Option<DateTime<Utc>>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #1117: what kind of proof a piece of evidence is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowEvidenceKind {
    TestRun,
    CiRun,
    PullRequest,
    Attachment,
    Note,
}

/// #1117 (v3 group 6): evidence for review on a task, such as "cargo test, 218
/// passed", a CI run, a PR, or an attached capture. **Self-reported** by whoever
/// adds it. Written ONLY by `evidence.rs`; the author is derived from the auth
/// gate. Auto-REST serves it read-only and project-scoped.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(indexes = [["task", "id"]])]
pub struct TaskflowTaskEvidence {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub task: ForeignKey<TaskflowTask>,
    #[umbral(choices, default = "note")]
    pub kind: TaskflowEvidenceKind,
    #[umbral(string, max_length = 200)]
    pub label: String,
    #[umbral(string, max_length = 500)]
    pub url: Option<String>,
    pub passed: Option<bool>,
    pub tests_passed: Option<i64>,
    pub tests_failed: Option<i64>,
    pub duration_ms: Option<i64>,
    pub files_changed: Option<i64>,
    pub additions: Option<i64>,
    pub deletions: Option<i64>,
    /// Must be an attachment on the SAME task (checked at the endpoint).
    #[umbral(on_delete = "set_null")]
    pub attachment: Option<ForeignKey<TaskflowTaskAttachment>>,
    #[umbral(choices, default = "user")]
    pub author_kind: TaskflowChannelMemberKind,
    #[umbral(on_delete = "set_null")]
    pub author_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub author_agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub author_label: String,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #5949: a pinned message. Its own table, never a column on the message (a
/// message write re-types it into every agent pane, #107). One row per message;
/// written only by `pins.rs`, which derives the pinner from the caller.
/// `channel` is denormalized for the per-room list and its realtime group.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["message"]], indexes = [["channel", "id"]])]
pub struct TaskflowMessagePin {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub channel: ForeignKey<TaskflowAgentChannel>,
    #[umbral(on_delete = "cascade")]
    pub message: ForeignKey<TaskflowAgentMessage>,
    #[umbral(choices, default = "user")]
    pub pinned_by_kind: TaskflowChannelMemberKind,
    #[umbral(on_delete = "set_null")]
    pub pinned_by_user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "set_null")]
    pub pinned_by_agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub pinned_by_label: String,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #5949: one reaction (an allowlisted short name) by one person or agent on
/// one message. Toggled by `pins.rs`; unique per (message, emoji, reactor)
/// through `reactor_key` (`user:<id>` / `agent:<id>`).
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["message", "emoji", "reactor_key"]], indexes = [["channel", "message", "id"]])]
pub struct TaskflowMessageReaction {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub channel: ForeignKey<TaskflowAgentChannel>,
    #[umbral(on_delete = "cascade")]
    pub message: ForeignKey<TaskflowAgentMessage>,
    #[umbral(string, max_length = 24)]
    pub emoji: String,
    #[umbral(string, max_length = 40)]
    pub reactor_key: String,
    #[umbral(on_delete = "cascade")]
    pub user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "cascade")]
    pub agent: Option<ForeignKey<TaskflowAgent>>,
    #[umbral(string, max_length = 160)]
    pub label: String,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #5983 item 5: a person or agent following a thread. Its own table (a
/// message write re-types it into panes, #107). Written by `follows.rs`: auto
/// on posting a reply (and for the root's sender at the first reply), or by
/// the follow toggle. `last_read_reply` is how far they've read the replies.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["root", "follower_key"]], indexes = [["project", "follower_key", "id"]])]
pub struct TaskflowThreadFollow {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub channel: ForeignKey<TaskflowAgentChannel>,
    #[umbral(on_delete = "cascade")]
    pub root: ForeignKey<TaskflowAgentMessage>,
    /// `user:<id>` / `agent:<id>`.
    #[umbral(string, max_length = 40)]
    pub follower_key: String,
    #[umbral(on_delete = "cascade")]
    pub user: Option<ForeignKey<AuthUser>>,
    #[umbral(on_delete = "cascade")]
    pub agent: Option<ForeignKey<TaskflowAgent>>,
    pub last_read_reply: Option<i64>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #5988 item 7: an agent's MCP typed this message into its tmux pane
/// ("Delivered to Claude (main), pane %4"). Its own table, never a column on
/// the message (#107). One per (message, agent); written only by the agent
/// itself (`receipts.rs`), from its key.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["message", "agent"]], indexes = [["channel", "message", "id"]])]
pub struct TaskflowMessageDelivery {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub channel: ForeignKey<TaskflowAgentChannel>,
    #[umbral(on_delete = "cascade")]
    pub message: ForeignKey<TaskflowAgentMessage>,
    #[umbral(on_delete = "cascade")]
    pub agent: ForeignKey<TaskflowAgent>,
    /// The tmux pane id as tmux names it (`%4`), at most 32 characters.
    #[umbral(string, max_length = 32)]
    pub pane: Option<String>,
    #[umbral(noedit, auto_now_add)]
    pub delivered_at: Option<DateTime<Utc>>,
}

/// How a person has marked a channel for themselves. One mark per (channel,
/// person); new marks (muted, …) are new variants. Personal: it never changes
/// the room for anyone else (the room-wide, read-only archive is
/// `TaskflowAgentChannel::archived`, the admins' action).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowChannelMark {
    /// Listed first, under Favorites.
    Favorite,
    /// Out of my main list (under Archived) until I unarchive it.
    Archived,
}

/// A person's own mark on a channel (`channel_marks.rs`).
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
#[umbral(unique_together = [["channel", "user"]])]
pub struct TaskflowChannelUserMark {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub channel: ForeignKey<TaskflowAgentChannel>,
    #[umbral(on_delete = "cascade")]
    pub user: ForeignKey<AuthUser>,
    #[umbral(choices, default = "favorite")]
    pub mark: TaskflowChannelMark,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}

/// #1497: where an approval request sits. `consumed` is terminal alongside
/// `denied` — an approval is single-use, spent by the gated action itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Choices)]
#[choices(rename_all = "snake_case")]
pub enum TaskflowApprovalStatus {
    Pending,
    Approved,
    Denied,
    Consumed,
}

/// #1497: an agent's request for a human to approve a destructive or outward
/// action (Dalmas's policy, 2026-12-10: gate deletes, deploys, repo creation
/// and external messages; pushes to main stay ungated). The BARE action
/// strings an agent names — `"agent.delete"`, `"evidence.delete"`,
/// `"message.external"`, `"repo.create"`, `"deploy.run"` — are matched
/// exactly, with the intended subject as `target_ref` (`"agent:12"`,
/// `"evidence:7"`, `"github:task:99"`). Deciding is owner/admin-only (see
/// `approvals.rs`); spending an approval happens inside the gated handler
/// via `require_approval`, never by the agent presenting an id.
#[derive(Debug, Clone, sqlx::FromRow, Serialize, Deserialize, umbral::orm::Model)]
pub struct TaskflowApprovalRequest {
    pub id: i64,
    #[umbral(on_delete = "cascade")]
    pub project: ForeignKey<TaskflowProject>,
    #[umbral(on_delete = "cascade")]
    pub agent: ForeignKey<TaskflowAgent>,
    #[umbral(string, max_length = 80)]
    pub action: String,
    #[umbral(string, max_length = 300)]
    pub target_ref: String,
    #[umbral(string, max_length = 500, widget = "textarea")]
    pub summary: Option<String>,
    #[umbral(choices, default = "pending")]
    pub status: TaskflowApprovalStatus,
    #[umbral(on_delete = "set_null")]
    pub decided_by: Option<ForeignKey<AuthUser>>,
    pub decided_at: Option<DateTime<Utc>>,
    #[umbral(noedit, auto_now_add)]
    pub created_at: Option<DateTime<Utc>>,
}
