//! Realtime wiring for the TaskFlow workspace API.
//!
//! The browser subscribes over the Umbral realtime helper at `/realtime/client.js`.
//!
//! **Why per-table groups.** `Expose` sends the *action* as the event name
//! ("created"/"updated"/"deleted") with a projected payload; the table name
//! never reaches the wire, and the client's `model(name, …)` treats `name` as a
//! label only. So a single shared `project:{id}` group means every subscriber
//! receives every model's events and cannot tell them apart — ids collide
//! across tables. The group carries the discriminator instead:
//! `project:{id}:{suffix}`.
//!
//! **What may be projected.** A projected column reaches every subscriber of the
//! group, and groups here are per-PROJECT. So a table may carry fields only if
//! every project member is entitled to every row of it. Terminal frames, agent
//! sessions, prompts and task activity qualify — they are shared workspace state
//! and already readable project-wide over REST.
//!
//! The chat tables do NOT. They are channel-scoped (`rest.rs`), so projecting
//! them broadcast every DM to the whole project; they are id-only and refetched
//! over channel-scoped REST. See `tests/realtime_dm_privacy.rs`.
//!
//! The group policy below admits a caller to `project:{id}:*` only when they are
//! an active member of project `{id}` (superuser: any) — see `may_join`. That
//! gate is necessary but NOT sufficient for row privacy: it distinguishes
//! members from non-members and knows nothing about channel rosters.

use serde_json::Value;
use taskflow_agents::models::{
    TaskflowAgent, TaskflowAgentChannel, TaskflowAgentChannelMember, TaskflowAgentCredential,
    TaskflowAgentMessage, TaskflowAgentPrompt, TaskflowAgentSession, TaskflowAgentTerminalFrame,
    TaskflowChannelReadCursor, TaskflowMessageAnswer, TaskflowMessageAttachment, TaskflowMessageClaim, TaskflowMessageDelivery, TaskflowMessagePin, TaskflowMessageReaction, TaskflowWakeRule, TaskflowChannelState, TaskflowTaskReview, TaskflowReviewRequest, TaskflowTaskEvidence, TaskflowTerminalInput,
};
use taskflow_decisions::models::{
    TaskflowDecision, TaskflowDecisionComment, TaskflowDecisionOption, TaskflowDecisionTask,
};
use taskflow_daily::models::TaskflowDailyUpdate;
use taskflow_design::models::{DesignComment, DesignCommentReply, DesignLayout};
use taskflow_projects::models::{
    TaskflowProject, TaskflowProjectApiEndpoint, TaskflowProjectInvite, TaskflowProjectMember,
};
use taskflow_tasks::models::{
    TaskflowProjectStatus, TaskflowTask, TaskflowTaskActivity, TaskflowTaskRelation, TaskflowTaskSession,
};
use umbral_realtime::{Expose, PresenceSpec, RealtimePlugin};

const PROJECTS_GROUP: &str = "taskflow:projects";

/// Group suffixes. These strings are a contract with the frontend's
/// `taskflowGroups` builder in `v2_fe/src/lib/taskflow-api.ts` — they are short
/// labels, not table names, and the two lists must stay identical.
const MESSAGES: &str = "messages";
const MESSAGE_ATTACHMENTS: &str = "message_attachments";
/// #1099. Id-only, like every chat table: the group is per-PROJECT but answers
/// follow their CHANNEL, so a projected value would leak DM answers.
const MESSAGE_ANSWERS: &str = "message_answers";
/// #5949. Id-only like answers: pins and reactions follow their CHANNEL.
const MESSAGE_PINS: &str = "message_pins";
const MESSAGE_REACTIONS: &str = "message_reactions";
/// #5988 item 7: delivery receipts. Id-only; the client refetches through the
/// gated `/channels/{c}/deliveries` read.
const MESSAGE_DELIVERIES: &str = "message_deliveries";
/// #1095. Id-only for the same reason as answers: claims follow their channel.
const MESSAGE_CLAIMS: &str = "message_claims";
/// #1096. Id-only: a DM's state is the DM's, and the group is per-project.
const CHANNEL_STATES: &str = "channel_states";
const CHANNELS: &str = "channels";
const CHANNEL_MEMBERS: &str = "channel_members";
const READ_CURSORS: &str = "read_cursors";
const TASKS: &str = "tasks";
const TASK_RELATIONS: &str = "task_relations";
const TASK_ACTIVITY: &str = "task_activity";
const TASK_SESSIONS: &str = "task_sessions";
const TASK_REVIEWS: &str = "task_reviews";
const REVIEW_REQUESTS: &str = "review_requests";
const TASK_EVIDENCE: &str = "task_evidence";
const DAILY_UPDATES: &str = "daily_updates";
// #1094: decisions. Projected in full — decisions are project-wide shared state
// (REST serves every row to every member), so there is no member who may see an
// id but not the row. The v3 board updates its "Blocked on decision" line from
// `decision_tasks` events (decision + task ids) without a refetch.
const DECISIONS: &str = "decisions";
const DECISION_OPTIONS: &str = "decision_options";
const DECISION_TASKS: &str = "decision_tasks";
const DECISION_COMMENTS: &str = "decision_comments";
/// #1113: wake-up rules. Projected: a rule is project-wide state that REST
/// serves to every member, and it carries channel IDS only, never content.
const WAKE_RULES: &str = "wake_rules";
const AGENTS: &str = "agents";
const AGENT_SESSIONS: &str = "agent_sessions";
const AGENT_CREDENTIALS: &str = "agent_credentials";
const TERMINAL_FRAMES: &str = "terminal_frames";
const TERMINAL_INPUTS: &str = "terminal_inputs";
const PROMPTS: &str = "prompts";
const PROJECT_MEMBERS: &str = "project_members";
const PROJECT_INVITES: &str = "project_invites";
const API_ENDPOINTS: &str = "api_endpoints";
/// #5907 1b: a project's board columns. Id-only; the board refetches the list.
const PROJECT_STATUSES: &str = "project_statuses";
const DESIGN_FILES: &str = "design_files";
const DESIGN_COMMENTS: &str = "design_comments";
const DESIGN_LAYOUT: &str = "design_layout";
const PRESENCE: &str = "presence";
/// #5988: "X is writing", published server-side by `taskflow_agents::typing`
/// (never a model). Shared rooms only; see that module.
const TYPING: &str = taskflow_agents::typing::SUFFIX;

// The chat tables carry NO projected fields — see the `expose` calls below for
// why. Their former `*_FIELDS` whitelists are deliberately gone rather than
// trimmed: any whitelist here is delivered to the whole project room, so there
// is no subset of a DM's columns that is safe to name.

/// Agent sessions are projected inline for the same reason as terminal frames,
/// but the trigger is subtler: appending a frame BUMPS the session's
/// `last_seen_at`, so a streaming agent emits a session event for every frame it
/// sends. Left id-only, each of those cost the frontend a REST refetch of the
/// same row — a request per frame, which reads as "the UI is polling" even
/// though nothing is on a timer. Every column here is already readable over REST
/// by any project member; projecting them adds no exposure, only saves the trip.
/// Deliberately the COMPLETE row, not a subset: the frontend replaces its stored
/// session with whatever the event carries, so any column omitted here would be
/// silently blanked on the first live update (`connected_by` drives an "Unlinked"
/// label, and would have started lying the moment an agent streamed).
const AGENT_SESSION_FIELDS: &[&str] = &[
    "id",
    "project",
    "agent",
    "connected_by",
    "created_at",
    "session_identifier",
    "host",
    "pid",
    "cwd",
    "transport",
    "status",
    "connected_at",
    "last_seen_at",
    "disconnected_at",
];
/// Everything about a pending question. The complete row for the same reason as
/// sessions: the frontend replaces its stored copy with the event payload.
/// The whole agent row, as REST serves it to every project member (#1576).
/// Heartbeats save this row (status, last_seen_at) every few seconds per
/// agent; id-only, each one cost every open tab a REST refetch, which read as
/// the UI polling. Complete for the same reason as sessions: the frontend
/// replaces its copy with the payload, so a missing column would be blanked.
/// Nothing here is secret: credentials live in `TaskflowAgentCredential`.
const AGENT_FIELDS: &[&str] = &[
    "id", "project", "display_name", "identifier", "fingerprint", "project_root",
    "taskflow_file_path", "runtime", "version", "status", "linked_by", "linked_user_label",
    "provider", "model", "start_command", "last_seen_at", "instructions_markdown",
    "instructions_updated_at", "created_at",
];

const PROMPT_FIELDS: &[&str] = &[
    "id", "project", "agent", "session", "target_user", "question", "options_json", "kind",
    "fingerprint", "status", "answer", "answer_json", "answer_text_json", "answered_by",
    "answered_at", "created_at",
];

/// A terminal key: the target `agent` (so a mirror can tell if a broadcast key is
/// for it) and the `keys` name to press — or, #180, the `text` line to type and
/// submit. Projected inline — a key is a transient signal, not something to
/// refetch, and it carries no secret.
const TERMINAL_INPUT_FIELDS: &[&str] = &["id", "project", "agent", "keys", "text", "created_at"];

/// The whole activity row. Complete, not a subset, for the same reason as
/// sessions: the frontend replaces its stored copy with the event payload, so an
/// omitted column would be blanked on the first live update. `metadata_json` is
/// included because the detail sheet renders it.
const DESIGN_REPLY_FIELDS: &[&str] = &["id", "project", "comment", "author_kind", "created_at"];
const DECISION_FIELDS: &[&str] = &[
    "id", "project", "key", "question", "context_markdown", "status",
    "asked_by_user", "asked_by_agent", "asked_by_label", "ruler_user", "channel",
    "ruled_option_id", "ruling_note", "ruled_by_user", "ruled_by_label", "ruled_at",
    "superseded_by_id", "created_at", "updated_at",
];
const DECISION_OPTION_FIELDS: &[&str] = &[
    "id", "project", "decision", "label", "detail", "sort_order",
    "recommended_by_user", "recommended_by_agent", "recommended_by_label", "created_at",
];
const WAKE_RULE_FIELDS: &[&str] = &[
    "id", "project", "agent", "created_by_user", "created_by_agent", "created_by_label",
    "trigger_kind", "target_task", "target_message", "watch_channel", "mentions_only", "fire_at",
    "note", "deliver", "deliver_channel", "pane_channel", "status", "fired_at", "delivered_at",
    "source_ref", "created_at", "updated_at",
];
const DECISION_TASK_FIELDS: &[&str] = &["id", "project", "decision", "task", "created_at"];
const DECISION_COMMENT_FIELDS: &[&str] = &[
    "id", "project", "decision", "author_user", "author_agent", "author_label",
    "body_markdown", "created_at",
];

const TASK_ACTIVITY_FIELDS: &[&str] = &[
    "id",
    "project",
    "task",
    "actor_kind",
    "actor_user",
    "actor_agent",
    "actor_label",
    "action",
    "body_markdown",
    "metadata_json",
    "created_at",
];

/// Terminal frames stream live: a producing agent posts one frame per line, and
/// refetching each over REST would be a round-trip per line. So the frame's
/// fields are projected inline (like the chat tables) and the frontend renders
/// straight from the event. Every column named here is visible to every member
/// of the room — terminal output is already shared workspace state.
const TERMINAL_FRAME_FIELDS: &[&str] = &[
    "id",
    "project",
    "agent",
    "session",
    "task",
    "stream",
    "sequence",
    "content",
    "created_at",
];

/// Build the configured realtime plugin.
pub fn plugin() -> RealtimePlugin {
    RealtimePlugin::new()
        // Identity for the SSE/WS handshake, in order of preference:
        // 1. #43: a one-time ticket (from `?ticket=`, promoted to the
        //    `X-Realtime-Ticket` header by `realtime_auth`). Validated + consumed
        //    against the DB, so a forged header value just fails to resolve.
        // 2. The bearer token / session cookie via `umbral_auth::resolve_identity`
        //    (the #41 `?access_token=` path also lands here as an Authorization
        //    header). Session cookies still work for /admin.
        .identity_resolver(|headers| async move {
            if let Some(ticket) = headers
                .get("x-realtime-ticket")
                .and_then(|value| value.to_str().ok())
            {
                if let Some(user_id) =
                    taskflow_agents::views::consume_realtime_ticket(ticket).await
                {
                    return Some(user_id.to_string());
                }
            }
            umbral_auth::resolve_identity(&headers)
                .await
                .map(|identity| identity.user_id)
        })
        // Membership-gated: a caller may join `project:{id}:*` only if they are
        // an active member of project `{id}` (or a superuser). The projects-list
        // group stays open to any authenticated user — it carries id-only
        // events and the details behind them are refetched over REST, which is
        // itself membership-scoped. See `may_join`.
        .group_policy_fn(|user, group| may_join(user, group))
        // Presence gets its own group. Matching every `project:` prefix would
        // now spin up one presence set per table.
        .with_presence(PresenceSpec::matching(|group| {
            group.starts_with("project:") && group.ends_with(":presence")
        }))
        // Project list changes. Id-only; clients refetch via REST.
        .expose::<TaskflowProject>(Expose::to_group(PROJECTS_GROUP))
        // Chat: id-only, and it must stay that way.
        //
        // These four tables are CHANNEL-scoped (`rest.rs::CHANNEL_SCOPED_TABLES`)
        // but they route to a PROJECT group, because `group_for` can only see the
        // row's `project` FK. So every subscriber in the project receives every
        // chat event — a DM between two members included. Projecting fields here
        // handed the whole project each DM's `body_markdown`, roster row, title
        // and attachment storage key, which is precisely what `channel_scope`
        // exists to prevent over REST.
        //
        // Id-only makes REST the single arbiter of who reads what: the client
        // learns "row N changed" and refetches, and `visible_channel_ids` decides
        // whether it gets anything. A caller off the roster gets a denial, which
        // the frontend treats as expected rather than as a sync error.
        //
        // Do NOT add `.fields(...)` back without making the group per-channel
        // first. See `tests/realtime_dm_privacy.rs`.
        .expose::<TaskflowAgentMessage>(Expose::to_group_with(|ev| {
            group_for(MESSAGES, &ev.instance)
        }))
        .expose::<TaskflowAgentChannel>(Expose::to_group_with(|ev| {
            group_for(CHANNELS, &ev.instance)
        }))
        .expose::<TaskflowAgentChannelMember>(Expose::to_group_with(|ev| {
            group_for(CHANNEL_MEMBERS, &ev.instance)
        }))
        .expose::<TaskflowMessageAttachment>(Expose::to_group_with(|ev| {
            group_for(MESSAGE_ATTACHMENTS, &ev.instance)
        }))
        .expose::<TaskflowMessagePin>(Expose::to_group_with(|ev| group_for(MESSAGE_PINS, &ev.instance)))
        .expose::<TaskflowMessageReaction>(Expose::to_group_with(|ev| group_for(MESSAGE_REACTIONS, &ev.instance)))
        .expose::<TaskflowMessageDelivery>(Expose::to_group_with(|ev| group_for(MESSAGE_DELIVERIES, &ev.instance)))
        .expose::<TaskflowMessageAnswer>(Expose::to_group_with(|ev| {
            group_for(MESSAGE_ANSWERS, &ev.instance)
        }))
        .expose::<TaskflowMessageClaim>(Expose::to_group_with(|ev| {
            group_for(MESSAGE_CLAIMS, &ev.instance)
        }))
        .expose::<TaskflowChannelState>(Expose::to_group_with(|ev| {
            group_for(CHANNEL_STATES, &ev.instance)
        }))
        // Everything else: id-only, client refetches the one row that changed.
        .expose::<TaskflowProjectMember>(Expose::to_group_with(|ev| {
            group_for(PROJECT_MEMBERS, &ev.instance)
        }))
        .expose::<TaskflowProjectInvite>(Expose::to_group_with(|ev| {
            group_for(PROJECT_INVITES, &ev.instance)
        }))
        .expose::<TaskflowProjectApiEndpoint>(Expose::to_group_with(|ev| {
            group_for(API_ENDPOINTS, &ev.instance)
        }))
        .expose::<TaskflowProjectStatus>(Expose::to_group_with(|ev| {
            group_for(PROJECT_STATUSES, &ev.instance)
        }))
        .expose::<TaskflowTask>(Expose::to_group_with(|ev| group_for(TASKS, &ev.instance)))
        .expose::<TaskflowTaskRelation>(Expose::to_group_with(|ev| {
            group_for(TASK_RELATIONS, &ev.instance)
        }))
        // Activity is projected inline: the feed is append-only and high volume
        // (a row per tool call), so an id-only ping would cost the activity page
        // one REST round-trip PER EVENT just to prepend a line it could already
        // have been handed.
        .expose::<TaskflowTaskActivity>(
            Expose::to_group_with(|ev| group_for(TASK_ACTIVITY, &ev.instance))
                .fields(TASK_ACTIVITY_FIELDS),
        )
        .expose::<TaskflowTaskSession>(Expose::to_group_with(|ev| {
            group_for(TASK_SESSIONS, &ev.instance)
        }))
        // Task reviews: id-only ping so subscribers refetch the reviewed task
        // and its new review row over authenticated REST.
        .expose::<TaskflowTaskReview>(Expose::to_group_with(|ev| {
            group_for(TASK_REVIEWS, &ev.instance)
        }))
        // #1098: review requests — id-only, refetch over REST.
        .expose::<TaskflowReviewRequest>(Expose::to_group_with(|ev| {
            group_for(REVIEW_REQUESTS, &ev.instance)
        }))
        // #1117: task evidence — id-only, refetch over the evidence endpoint.
        .expose::<TaskflowTaskEvidence>(Expose::to_group_with(|ev| {
            group_for(TASK_EVIDENCE, &ev.instance)
        }))
        // #1118: daily updates — id-only; refetch over the daily endpoints.
        .expose::<TaskflowDailyUpdate>(Expose::to_group_with(|ev| {
            group_for(DAILY_UPDATES, &ev.instance)
        }))
        // #1094: decisions — projected (see DECISION_FIELDS).
        .expose::<TaskflowDecision>(
            Expose::to_group_with(|ev| group_for(DECISIONS, &ev.instance)).fields(DECISION_FIELDS),
        )
        .expose::<TaskflowDecisionOption>(
            Expose::to_group_with(|ev| group_for(DECISION_OPTIONS, &ev.instance))
                .fields(DECISION_OPTION_FIELDS),
        )
        .expose::<TaskflowDecisionTask>(
            Expose::to_group_with(|ev| group_for(DECISION_TASKS, &ev.instance))
                .fields(DECISION_TASK_FIELDS),
        )
        .expose::<TaskflowWakeRule>(
            Expose::to_group_with(|ev| group_for(WAKE_RULES, &ev.instance)).fields(WAKE_RULE_FIELDS),
        )
        .expose::<TaskflowDecisionComment>(
            Expose::to_group_with(|ev| group_for(DECISION_COMMENTS, &ev.instance))
                .fields(DECISION_COMMENT_FIELDS),
        )
        .expose::<TaskflowAgent>(Expose::to_group_with(|ev| group_for(AGENTS, &ev.instance)).fields(AGENT_FIELDS))
        .expose::<TaskflowAgentCredential>(Expose::to_group_with(|ev| {
            group_for(AGENT_CREDENTIALS, &ev.instance)
        }))
        // Sessions: projected inline — a frame append bumps `last_seen_at`, so
        // these fire once per streamed frame and must not each cost a refetch.
        .expose::<TaskflowAgentSession>(
            Expose::to_group_with(|ev| group_for(AGENT_SESSIONS, &ev.instance))
                .fields(AGENT_SESSION_FIELDS),
        )
        // Prompts: projected inline in BOTH directions — the browser renders the
        // options from the event, and the agent reads the answer off it to know
        // which keys to press. An id-only ping would make answering a question
        // cost a refetch on the critical path.
        .expose::<TaskflowAgentPrompt>(
            Expose::to_group_with(|ev| group_for(PROMPTS, &ev.instance)).fields(PROMPT_FIELDS),
        )
        // Terminal frames: fields projected so a subscribed terminal panel
        // renders each line straight from the event (no per-frame REST refetch).
        .expose::<TaskflowAgentTerminalFrame>(
            Expose::to_group_with(|ev| group_for(TERMINAL_FRAMES, &ev.instance))
                .fields(TERMINAL_FRAME_FIELDS),
        )
        // Terminal keys from the dashboard: broadcast to the project group with
        // the target agent + key projected, so each mirror types only its own.
        .expose::<TaskflowTerminalInput>(
            Expose::to_group_with(|ev| group_for(TERMINAL_INPUTS, &ev.instance))
                .fields(TERMINAL_INPUT_FIELDS),
        )
        // Read cursors: id-only ping so the other side learns a read happened and
        // refetches the cursor rows to recompute unread counts.
        .expose::<TaskflowChannelReadCursor>(Expose::to_group_with(|ev| {
            group_for(READ_CURSORS, &ev.instance)
        }))
        // Design Surface: file writes (agent or operator), comment updates and
        // arrangement changes ping their project groups; `GET
        // /api/design/{project}/events` serves exactly these three groups to
        // members. Comments are projected inline: pins and status badges render
        // straight from the event, and a comment row is already readable by
        // every project member over REST. The layout is id-only, and
        // deliberately so: it is a SHARED project-level document (not a
        // per-viewer one), and the client adopts it by refetching, which keeps
        // the per-user viewport half of its state untouched.
        //
        // FILES ARE EMITTED ELSEWHERE, and that is what #665 changed. Every
        // design-file event carries `{id, version, path, affected_routes}` so a
        // canvas remounts only the boards whose render changed — and one
        // payload shape must serve BOTH save signals: the per-row
        // `post_save` (queryset `create` — the first write of a page) and
        // `bulk_post_save` (`update_values` — every edit of an existing page),
        // which `Expose` never saw. So both subscriptions and the payload
        // builder live in `taskflow_design::signals` (subscribed from the
        // design plugin's `on_ready`, which every boot that writes design files
        // has), and there is deliberately NO registration for `DesignFile`
        // here: one here as well would broadcast every create twice — proven,
        // not theorized, by the `[DIAG]`-style double delivery this
        // registration produced before it was removed.
        //
        // DELETED IS UNREACHABLE for the same reason it used to be excluded
        // here, and the reason is worth keeping written down: a group is
        // derived from a COLUMN (`project`), and the ORM's delete payload
        // cannot supply it. `QuerySet::delete` emits its per-row `post_delete`
        // with the primary key alone — `{ "instance": { "id": N } }`, by
        // design, because the row is gone and a pre-image SELECT per delete was
        // not worth it (`umbral-core/src/orm/queryset/mod.rs`, the `gaps3 #29`
        // note). A soft delete (`store::trash_file`) is even further out of
        // reach: it is an UPDATE firing ONLY `bulk_post_delete`, which carries
        // ids and no instance at all. Deletes are therefore served by the
        // WRITER — `views::trash_page_by_route` and
        // `agent_views::delete_component` send their own event from
        // `taskflow_design::signals`, where the project id is in hand — and
        // nothing subscribes any delete signal, so a misrouted event (to
        // `taskflow:projects`, whose frontend handler filters the whole sidebar
        // by id) is never sent.
        //
        // The two sibling registrations below have the same latent shape and are
        // deliberately left as they are: nothing deletes a comment or a layout
        // row today, so their `Deleted` action is unreachable. Whoever adds one
        // must exclude the action or emit from the writer, as the file writers
        // do.
        .expose::<DesignComment>(
            Expose::to_group_with(|ev| group_for(DESIGN_COMMENTS, &ev.instance)),
        )
        // #1123: pin-thread replies ride the design-comment group, projected to
        // ids so the thread refetches over GET .../comments/{id}/thread.
        .expose::<DesignCommentReply>(
            Expose::to_group_with(|ev| group_for(DESIGN_COMMENTS, &ev.instance)).fields(DESIGN_REPLY_FIELDS),
        )
        .expose::<DesignLayout>(Expose::to_group_with(|ev| group_for(DESIGN_LAYOUT, &ev.instance)))
}

/// `project:{id}:{suffix}` for a row carrying a `project` FK, else the
/// project-level group.
pub fn group_for(suffix: &str, instance: &Value) -> String {
    instance
        .get("project")
        .and_then(value_to_group_id)
        .map(|id| format!("project:{id}:{suffix}"))
        .unwrap_or_else(|| PROJECTS_GROUP.to_string())
}

/// The full join policy: a well-formed group name (see [`can_join_group`]) AND,
/// for a project room, an active membership in that project.
///
/// `user` is the caller's pk string (or `None` for anonymous). Split from
/// [`can_join_group`] so the pure name-shape checks stay synchronous and
/// trivially unit-testable, while the membership check — which needs a DB
/// round-trip — is isolated here.
///
/// ## Why a blocking DB call
///
/// `GroupPolicy::can_join` is **synchronous** in `umbral-realtime`, so the
/// membership query cannot be `.await`ed directly. The server runs on the
/// multi-threaded Tokio runtime (`#[tokio::main]`), where
/// [`tokio::task::block_in_place`] + a runtime handle is the sanctioned way to
/// drive a future to completion from a sync context: it hands the worker's other
/// tasks to a sibling thread first, so it does not stall the executor. It would
/// **panic** on a current-thread runtime, which is why the membership tests run
/// under `#[tokio::test(flavor = "multi_thread")]`.
///
/// The clean long-term fix is an async `GroupPolicy` upstream in
/// `umbral-realtime`; until then this closes the leak (a non-member receiving
/// projected `body_markdown` over SSE) without a per-join thread stall in
/// production.
pub fn may_join(user: Option<&str>, group: &str) -> bool {
    // Reject malformed / unknown group names up front — no DB work for them.
    if !can_join_group(group) {
        return false;
    }
    // Anonymous callers get nothing (the projects-list group included: SSE
    // needs an identity to be useful, and REST is the scoped source of truth).
    let Some(uid) = user else {
        return false;
    };
    // The projects-list group is not project-specific; any authenticated user
    // may listen to id-only project events.
    if group == PROJECTS_GROUP {
        return true;
    }
    // `project:{id}:{suffix}` — `can_join_group` already validated the shape,
    // so the split and the non-empty id are guaranteed here.
    let Some((id, _suffix)) = group
        .strip_prefix("project:")
        .and_then(|rest| rest.split_once(':'))
    else {
        return false;
    };
    let (Ok(user_id), Ok(project_id)) = (uid.parse::<i64>(), id.parse::<i64>()) else {
        return false; // non-integer pk or project id: fail closed
    };
    membership_gate(user_id, project_id)
}

/// Run the async membership check from `can_join`'s synchronous context. Safe
/// only on the multi-threaded runtime — see [`may_join`].
fn membership_gate(user_id: i64, project_id: i64) -> bool {
    tokio::task::block_in_place(|| {
        tokio::runtime::Handle::current()
            .block_on(async move {
                taskflow_projects::scope::can_access_project(user_id, project_id).await
            })
    })
}

/// Which groups are well-formed and known — a pure name-shape check with no
/// membership component. Extracted so it is testable without a running server;
/// [`may_join`] layers the membership gate on top.
pub fn can_join_group(group: &str) -> bool {
    if group == PROJECTS_GROUP {
        return true;
    }
    let Some(rest) = group.strip_prefix("project:") else {
        return false;
    };
    let Some((id, suffix)) = rest.split_once(':') else {
        return false;
    };
    !id.is_empty() && ALL_SUFFIXES.contains(&suffix)
}

const ALL_SUFFIXES: &[&str] = &[
    MESSAGES,
    MESSAGE_ATTACHMENTS,
    MESSAGE_ANSWERS,
    MESSAGE_PINS,
    MESSAGE_REACTIONS,
    MESSAGE_DELIVERIES,
    MESSAGE_CLAIMS,
    CHANNEL_STATES,
    CHANNELS,
    CHANNEL_MEMBERS,
    READ_CURSORS,
    TASKS,
    TASK_RELATIONS,
    TASK_ACTIVITY,
    TASK_SESSIONS,
    TASK_REVIEWS,
    REVIEW_REQUESTS,
    TASK_EVIDENCE,
    DAILY_UPDATES,
    DECISIONS,
    DECISION_OPTIONS,
    DECISION_TASKS,
    DECISION_COMMENTS,
    WAKE_RULES,
    AGENTS,
    AGENT_SESSIONS,
    AGENT_CREDENTIALS,
    TERMINAL_FRAMES,
    TERMINAL_INPUTS,
    PROMPTS,
    PROJECT_MEMBERS,
    PROJECT_INVITES,
    API_ENDPOINTS,
    PROJECT_STATUSES,
    DESIGN_FILES,
    DESIGN_COMMENTS,
    DESIGN_LAYOUT,
    PRESENCE,
    TYPING,
];

fn value_to_group_id(value: &Value) -> Option<String> {
    match value {
        Value::Number(n) => n.as_i64().map(|id| id.to_string()),
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Object(obj) => obj.get("id").and_then(value_to_group_id),
        _ => None,
    }
}

#[cfg(test)]
mod agent_projection_tests {
    use super::*;
    use umbral::orm::Model;

    /// #1576: the frontend REPLACES its agent row with the event payload, so the
    /// projection must be the whole row. A column added to the model and not
    /// here would be blanked in every open tab on the next heartbeat.
    #[test]
    fn agent_fields_are_every_agent_column() {
        let mut model: Vec<&str> = TaskflowAgent::FIELDS.iter().map(|f| f.name).collect();
        let mut projected: Vec<&str> = AGENT_FIELDS.to_vec();
        model.sort_unstable();
        projected.sort_unstable();
        assert_eq!(projected, model);
    }
}
