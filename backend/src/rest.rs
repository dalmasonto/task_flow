//! REST resource wiring — every project-scoped table restricted to the rows of
//! the caller's active projects.
//!
//! The bug this closes: each resource was a bare `ResourceConfig::new("…")`
//! under `default_permission(IsAuthenticated)` with no row scope, so any
//! logged-in user could list *every* project's data by id. Model-level
//! permission gates *whether* you may call the endpoint, never *which rows* you
//! get back — that is what [`ResourceConfig::scope_async`] is for.
//!
//! One factory, [`project_scope`], produces the per-request decision for all of
//! them so the superuser / anonymous / empty-membership branching lives in
//! exactly one place:
//!
//! - **superuser** → [`ScopeDecision::All`] (the `/admin` + seeded-superuser
//!   bypass), decided *before* any DB lookup;
//! - **anonymous** → [`ScopeDecision::None`];
//! - **authenticated** → `RestrictIn(col, my_active_project_ids)` — and an empty
//!   id list means `col IN ()` → zero rows, so "you joined nothing" fails closed
//!   to "you see nothing", never "you see everything".

use std::future::Future;
use std::pin::Pin;

use taskflow_agents::models::{
    TaskflowAgentChannel, TaskflowAgentChannelMember, TaskflowChannelKind,
    taskflow_agent_channel_member,
};
use umbral_rest::{Action, Identity, ResourceConfig, RestPlugin, ScopeDecision};

/// Every project-scoped table, keyed by its `project` FK. `taskflow_project`
/// itself is scoped separately (by its own `id`) via [`project_resource`].
///
/// These are the tables the app legitimately *writes* from the client (create a
/// task, post a message, invite a teammate, …), so they keep the full CRUD
/// surface — restricted to the caller's active-project rows by [`project_scope`].
/// The server-managed / access-granting tables are NOT here — they are locked
/// read-only via [`READ_ONLY_PROJECT_SCOPED_TABLES`].
const PROJECT_SCOPED_TABLES: &[&str] = &[
    "taskflow_task",
    "taskflow_task_relation",
    "taskflow_task_activity",
    "taskflow_agent",
    "taskflow_agent_channel",
    "taskflow_agent_channel_member",
    "taskflow_agent_message",
    "taskflow_agent_terminal_frame",
];

/// Project-scoped tables the client may only ever READ, never create/update/
/// delete through auto-REST. Each is server-managed and access-granting, so a
/// direct client write is both unnecessary and a privilege-escalation vector:
///
/// - **`taskflow_project_member`** — the escalation vector. `scope_async` only
///   governs reads (list/retrieve/update/delete), NOT create, and `status` is a
///   client-writable column. Left writable, any authenticated non-member could
///   `POST {project:P, user:<self>, status:"active", …}` to grant themselves an
///   ACTIVE membership, which the read-scope then honours — opening project P's
///   tasks, messages, `agent_credential.key_hash`, and every `project:P:*`
///   realtime room. Membership must come from the seed and the (SP-B)
///   invite-accept endpoint, never from client REST.
/// - **`taskflow_agent_credential`** — holds `key_hash`; only ever minted
///   server-side.
/// - **`taskflow_agent_session`** — managed by the agent runtime.
/// - **`taskflow_project_invite`** — the invite is the thing project membership
///   is minted from (SP-B's accept endpoint only checks that the invite's
///   `email` matches the caller). Left writable, any authenticated user could
///   `POST {project:<any>, email:<self>, role:"owner", status:"pending",
///   invite_token:"x"}` (create is unscoped → 201) and then accept it (email
///   matches their own account) to become an active OWNER of a project they
///   were never part of — a full takeover that defeats the read-scope. Invites
///   are now minted only by the authorized `POST
///   /api/taskflow/projects/{project}/invites` endpoint (owner/admin-gated,
///   server-generated token); an invitee reads their own invites through the
///   separate `/api/taskflow/projects/invites/mine` endpoint, so read-only here
///   costs the app nothing.
///
/// The frontend only ever `.list()`s these tables (see `v2_fe/src/lib/
/// taskflow-api.ts`), so read-only is a no-op for the app and closes the hole.
const READ_ONLY_PROJECT_SCOPED_TABLES: &[&str] = &[
    // #1137: any member could add an environment or flip `is_default` /
    // `health`, and agents test against the default, so a viewer could point
    // them at a URL they control. No client writes it today; owner/admin
    // handlers come with group 11's settings pages.
    "taskflow_project_api_endpoint",
    "taskflow_project_member",
    "taskflow_agent_credential",
    "taskflow_agent_session",
    "taskflow_project_invite",
    // Task reviews are minted only by the trusted review endpoints
    // (`POST /api/taskflow/tasks/{task}/review` and its agent variant), which
    // derive the reviewer identity server-side and transition the task. A client
    // REST create could forge a reviewer or a decision. Read-only so the frontend
    // can still `.list()` them, scoped by project.
    "taskflow_task_review",
    // #1098: review requests are written ONLY by the request/cancel endpoints
    // and answered by the review endpoints, which derive both parties
    // server-side. A client write could forge a requester or an answer.
    "taskflow_review_request",
    // #1117: evidence is written ONLY by the evidence endpoints, which derive
    // the author and check an attachment is on the same task.
    "taskflow_task_evidence",
    // Prompts are written ONLY by the trusted agent endpoints (the hook reports
    // one, the agent clears it) and answered through
    // `POST /api/taskflow/prompts/{prompt}/answer`, which records who answered.
    // A client REST write could forge a question or an answer — and an answer is
    // keystrokes in someone's live terminal. Read-only so the frontend can still
    // `.list()` them.
    //
    // Being absent from this list entirely (as it was) did NOT hide the table:
    // auto-REST exposes every model, so it was served UNSCOPED — readable across
    // projects by any authenticated user.
    "taskflow_agent_prompt",
    // Task attachments are created ONLY by the trusted upload endpoint
    // (`POST /api/taskflow/tasks/{task}/attachments`), which stores the file and
    // stamps the project server-side. A client REST create could point `file` at
    // an arbitrary storage key it does not own. Read-only + project-scoped so the
    // dashboard can `.list()` them for the workspace.
    "taskflow_task_attachment",
    // Focused-work sessions are system-managed from task status writes by the
    // taskflow-tasks reconciler. A client REST create/update could manually
    // start or close timers out of band, bypassing the automatic lifecycle and
    // racing the backend guard. Read-only keeps the dashboard's session history
    // visible while making the task status the only public write surface.
    "taskflow_task_session",
    // Terminal keys are written ONLY by the trusted send-terminal-key endpoint
    // (allowlisted, member-gated). Read-only + project-scoped keeps them off the
    // unscoped auto-REST default; a client create could fire keys at a pane.
    "taskflow_terminal_input",
    // #1094: decisions. Written ONLY by the taskflow-decisions endpoints, which
    // enforce who may ask, recommend and (humans only) rule. A client REST
    // write could forge a ruling or a recommendation, or flip a status that
    // unblocks work. Every row carries `project` for this scope.
    "taskflow_decision",
    "taskflow_decision_option",
    "taskflow_decision_task",
    "taskflow_decision_comment",
    // #1113: wake-up rules. Written ONLY by the wake-up endpoints, which decide
    // who may aim a notice at an agent's pane. A client write could aim one.
    "taskflow_wake_rule",
    // #1115: usage. Reports are ingested ONLY by the agent endpoint (counts
    // only, server-priced); settings and project prices only by owners and
    // admins through their endpoints. Every row carries `project`.
    "taskflow_usage_report",
    "taskflow_usage_settings",
    "taskflow_usage_alert",
    // #1118: the daily update. Drafts are written ONLY by the sweep, the
    // drafting agent's endpoint and owners/admins; posting is an endpoint that
    // posts as the person. A client write could post or forge a draft.
    "taskflow_daily_update",
    "taskflow_daily_update_settings",
];

/// Tables whose rows belong to a CHANNEL and must follow its visibility rather
/// than the project's. Every one of these carries a `project` FK too, which is
/// exactly why project scope silently leaked DMs between members.
const CHANNEL_SCOPED_TABLES: &[&str] = &[
    "taskflow_agent_channel",
    "taskflow_agent_channel_member",
    "taskflow_agent_message",
    "taskflow_channel_read_cursor",
    // An attachment row carries the storage key, and `/media/<key>` serves the
    // file, so scoping these by `project` handed every DM's files to every
    // project member. `channel` is denormalized onto the row precisely so this
    // scope can filter on it — `RestrictIn` is a plain column predicate and
    // cannot reach through `message__channel`.
    "taskflow_message_attachment",
    // #1099: an answer belongs to its message's conversation. `channel` is
    // denormalized onto the row for this scope, as for attachments.
    "taskflow_message_answer",
    // #1095: a claim belongs to its message's conversation, like answers.
    "taskflow_message_claim",
    // #1096: a channel's pinned current state belongs to that channel.
    "taskflow_channel_state",
];

/// The boxed-future type a `scope_async` closure returns. Naming it keeps the
/// factory's signature readable.
type ScopeFuture = Pin<Box<dyn Future<Output = ScopeDecision> + Send>>;

/// Build the per-request row-scope closure that restricts `column` to the
/// caller's active project ids. `column` is `"id"` for `taskflow_project` and
/// `"project"` for every table that hangs off a project FK.
///
/// Factored out so the superuser / anonymous / membership branching is written
/// once, not copy-pasted across fifteen resources.
pub fn project_scope(column: &'static str) -> impl Fn(Option<Identity>) -> ScopeFuture + Clone {
    move |identity| {
        Box::pin(async move {
            match identity {
                // Superuser bypass — decided before touching the DB. "All
                // projects" is not expressible as a finite id list anyway.
                Some(id) if id.is_superuser => ScopeDecision::All,
                // Authenticated: the rows of the projects they actively belong
                // to. An empty list → `IN ()` → no rows (fail closed).
                Some(id) => ScopeDecision::RestrictIn(
                    column.to_string(),
                    taskflow_projects::scope::active_project_ids_for(&id).await,
                ),
                // Anonymous: nothing.
                None => ScopeDecision::None,
            }
        })
    }
}

/// The channels a caller may SEE: every shared room in their active projects,
/// plus only the direct channels they are actually on the roster of.
///
/// Project scope alone is not enough for chat. `project_scope` restricts rows to
/// the caller's projects, which is right for tasks and agents — those are shared
/// workspace state. A DM is not: two people in the same project were being
/// served each other's private conversations, including message bodies, because
/// every row carried the same `project` FK.
///
/// Fails closed: any lookup error yields an empty list, which becomes `IN ()`.
async fn visible_channel_ids(identity: &Identity) -> Vec<String> {
    let Ok(user_id) = identity.pk::<i64>() else {
        return Vec::new();
    };
    let project_ids = taskflow_projects::scope::active_project_ids_for(identity).await;
    if project_ids.is_empty() {
        return Vec::new();
    }
    let projects: Vec<i64> = project_ids
        .iter()
        .filter_map(|id| id.parse().ok())
        .collect();

    let channels = TaskflowAgentChannel::objects()
        .fetch()
        .await
        .unwrap_or_default();

    // The direct channels this user is rostered into. One query, then an
    // in-memory membership test — the roster is small.
    let my_channel_ids: std::collections::HashSet<i64> = TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::USER.eq(user_id))
        .fetch()
        .await
        .unwrap_or_default()
        .iter()
        .map(|member| member.channel.id())
        .collect();

    // Agents-only conversations (an agent on the roster, no person), which
    // every project member may follow (read-only: posting is roster-gated in
    // `send_message`). Same rule as `taskflow_agents::views::is_agents_only`.
    let mut peopled = std::collections::HashSet::new();
    let mut agented = std::collections::HashSet::new();
    for member in TaskflowAgentChannelMember::objects().fetch().await.unwrap_or_default() {
        if member.user.is_some() {
            peopled.insert(member.channel.id());
        } else if member.agent.is_some() {
            agented.insert(member.channel.id());
        }
    }

    channels
        .into_iter()
        .filter(|channel| projects.contains(&channel.project.id()))
        .filter(|channel| {
            // The Project room follows project membership; private rooms — a DM
            // (Direct) or a user-created Group (#42) — follow their own roster,
            // unless no person is on it (an agents-only conversation).
            !matches!(
                channel.kind,
                TaskflowChannelKind::Direct | TaskflowChannelKind::Group
            ) || my_channel_ids.contains(&channel.id)
                || (agented.contains(&channel.id) && !peopled.contains(&channel.id))
        })
        .map(|channel| channel.id.to_string())
        .collect()
}

/// Row scope for the chat tables: restrict `column` to [`visible_channel_ids`].
///
/// `column` is `"id"` for the channel table itself and `"channel"` for anything
/// hanging off one (messages, roster rows, read cursors).
pub fn channel_scope(column: &'static str) -> impl Fn(Option<Identity>) -> ScopeFuture + Clone {
    move |identity| {
        Box::pin(async move {
            match identity {
                Some(id) if id.is_superuser => ScopeDecision::All,
                Some(id) => {
                    ScopeDecision::RestrictIn(column.to_string(), visible_channel_ids(&id).await)
                }
                None => ScopeDecision::None,
            }
        })
    }
}

/// The `taskflow_project` resource, scoped by its own primary key to the
/// caller's active projects.
///
/// `create` is deliberately STRIPPED (`.views([List, Retrieve, Update, Delete])`):
/// an auto-REST create inserts a `taskflow_project` row but NO
/// `TaskflowProjectMember` row, and the SP-A scope above hides any project the
/// caller isn't an active member of — so an auto-REST-created project was an
/// orphan invisible to its own creator. Projects are now created only through the
/// authorized `POST /api/taskflow/projects` endpoint, which atomically creates
/// the project and an active owner membership.
///
/// `update` is stripped too (#1137): the scope admits every active member, so
/// a viewer could rename or archive the project, repoint
/// `default_api_base_url`, or set `github_linked_by` to the owner and
/// `github_repo` to any repo (the next publish then spent the owner's GitHub
/// token there). Settings go through the owner/admin
/// `PATCH /api/taskflow/projects/{project}` (an allowlist); `github_*` only
/// through the GitHub routes.
///
/// `delete` is stripped too: the scope admits every ACTIVE member, so any
/// developer or viewer could DELETE the whole project (and, by cascade, all of
/// its tasks, chat and agents). Deletion goes through the owner-gated
/// `DELETE /api/taskflow/projects/{project}` instead.
pub fn project_resource() -> ResourceConfig {
    ResourceConfig::new("taskflow_project")
        .scope_async(project_scope("id"))
        .views([Action::List, Action::Retrieve])
}

/// Per-user settings — READ-ONLY over REST, owner-scoped.
///
/// `owned_by("user")` restricts list/retrieve to the caller's own row (another
/// user's settings 404, never leak), and `.views([List, Retrieve])` strips the
/// write actions entirely. Writes are deliberately NOT exposed through auto-REST:
/// `owner_field` only guards the *create* path, so a client could otherwise
/// `PATCH /taskflow_user_settings/{id}` with a body-supplied `user` and reassign
/// its own row to another account (a write-side IDOR that `owned_by` alone does
/// not close — the scope governs *which* row, not the *new* `user` value).
///
/// Reads use the plugin's get-or-create `GET /api/taskflow/user/settings`; writes
/// use `POST /api/taskflow/user/settings`, both keyed purely on the authenticated
/// identity — there is no `user` field for a client to lie in.
pub fn user_settings_resource() -> ResourceConfig {
    ResourceConfig::new("taskflow_user_settings")
        .owned_by("user")
        .views([Action::List, Action::Retrieve])
}

/// Every project-scoped resource (all tables carrying a `project` FK), each
/// restricted to the caller's active projects.
///
/// The server-managed / access-granting tables in
/// [`READ_ONLY_PROJECT_SCOPED_TABLES`] additionally have their write actions
/// (create/update/delete) stripped via `.views([List, Retrieve])`, so a caller
/// cannot `POST` a row into them at all — closing the self-service membership
/// escalation that `scope_async` alone leaves open (it governs reads, not
/// creates).
/// Register every resource auto-REST serves on `rest` — and make them the ONLY
/// tables it serves (security, deny by default).
///
/// Without `include_only`, auto-REST serves EVERY registered model, and a table
/// no resource here configures is served UNSCOPED with full CRUD to any
/// signed-in user. That exposed `auth_token` (a member could mint a token for
/// any user: account takeover), `oauth_social_account`, realtime tickets, every
/// project's design files, the toolbox and #885's schema tables. A new plugin's
/// tables now stay behind their own gated endpoints unless added here on
/// purpose.
pub fn with_exposed_resources(mut rest: RestPlugin) -> RestPlugin {
    // #1140: no `extra` resources any more. The binary used to pass the
    // template's demo `Post` here, unscoped and full CRUD, so any logged-in
    // user could write any row. Everything served is in this one list.
    let all = exposed_resources();
    rest = rest.include_only(all.iter().map(|r| r.table().to_string()).collect::<Vec<_>>());
    for resource in all {
        rest = rest.resource(resource);
    }
    rest
}

/// Every resource auto-REST serves, and nothing else.
pub fn exposed_resources() -> Vec<ResourceConfig> {
    let mut all = vec![project_resource(), user_settings_resource()];
    all.extend(project_scoped_resources());
    all
}

pub fn project_scoped_resources() -> Vec<ResourceConfig> {
    let writable = PROJECT_SCOPED_TABLES
        .iter()
        // The chat tables are scoped by CHANNEL VISIBILITY, not by project: a DM
        // must reach its two participants and nobody else, even though everyone
        // in the project shares its `project` FK.
        .filter(|table| !CHANNEL_SCOPED_TABLES.contains(*table))
        .map(|table| {
            let config = ResourceConfig::new(*table).scope_async(project_scope("project"));
            // Agents are written ONLY through their gated handlers: link (mint),
            // `DELETE /api/taskflow/agents/{agent}`, instructions and scopes.
            // The project scope admits every active member, so auto-REST writes
            // let any member revoke, rename or re-status anyone's agent, or POST
            // stray agent rows (#1127 review). Read-only: the app only lists.
            if *table == "taskflow_agent" {
                config.views([Action::List, Action::Retrieve])
            } else if *table == "taskflow_task_activity" || *table == "taskflow_agent_terminal_frame" {
                // #1138: activity is the audit trail. Left writable, any member
                // could write rows as anyone (an agent, the system, another
                // person) and edit or delete real ones. People write through
                // `POST /api/taskflow/tasks/{task}/activity` (actor = caller,
                // action allowlist); everything else is server-recorded.
                // Terminal frames come only from the agent's own handlers; a
                // member could otherwise forge or erase an agent's output.
                config.views([Action::List, Action::Retrieve])
            } else if *table == "taskflow_task" {
                // A task's description is optional (stored NULL when omitted),
                // but clients have always read it as a string: serve NULL as "".
                config.transform("description_markdown", |v| match v {
                    serde_json::Value::Null => serde_json::Value::String(String::new()),
                    other => other.clone(),
                })
            } else {
                config
            }
        });

    let chat = CHANNEL_SCOPED_TABLES.iter().map(|table| {
        let column = if *table == "taskflow_agent_channel" {
            "id"
        } else {
            "channel"
        };
        let config = ResourceConfig::new(*table).scope_async(channel_scope(column));
        match *table {
            // Channels are created, renamed, and archived ONLY through the
            // trusted POST /api/taskflow/channels endpoints — never through
            // auto-REST. An auto-REST create makes a channel with no roster —
            // invisible to its own creator, and impossible to join, because
            // add_channel_member needs a roster row that was never written.
            // Update/Delete are just as dangerous even though channel_scope
            // already limits a caller to channels they can see: every active
            // project member can see the shared project room, so PATCHing
            // `kind` to "direct" would hide it from every human (Direct
            // visibility requires a roster row that ensure_project_rooms never
            // writes for humans), and DELETE cascades every message in it
            // (`taskflow_agent_message.channel` is `on_delete = "cascade"`).
            // Nothing in the frontend or MCP layer ever calls either verb on
            // this table — auto-REST exposes reads only.
            "taskflow_agent_channel" => config.views([Action::List, Action::Retrieve]),
            // Roster rows are ACCESS-GRANTING: `visible_channel_ids` reads this
            // table to decide who may see a DM. Left writable, any project member
            // could POST themselves a row and the read scope would honour it —
            // the same escalation `taskflow_project_member` is read-only to
            // prevent. Rows come from channel creation or the trusted
            // POST /api/taskflow/channels/{channel}/members.
            "taskflow_agent_channel_member" => config.views([Action::List, Action::Retrieve]),
            // Messages are written ONLY by POST /api/taskflow/agents/messages,
            // which derives the sender from the caller's identity and checks they
            // are on the channel's roster. Left writable, auto-REST create takes
            // `sender_label`/`sender_user` verbatim from the body AND never
            // consults channel visibility — so any project member could forge a
            // message as someone else and inject it into a DM they cannot even
            // list, with the SSE fan-out delivering it to the real participants.
            // Read-only: the frontend lists messages constantly.
            "taskflow_agent_message" => config.views([Action::List, Action::Retrieve]),
            // Attachments are minted only by the trusted send endpoint, which
            // stores the file and denormalizes `channel` from the message; a
            // client REST create would insert a row pointing at a file it never
            // uploaded. Read-only so the frontend can still `.list()` them.
            "taskflow_message_attachment" => config.views([Action::List, Action::Retrieve]),
            // Read cursors are written ONLY through the trusted read endpoints
            // (`POST /api/taskflow/channels/{channel}/read` and its agent
            // variant), which derive the member identity server-side and advance
            // forward only. A client create/update could forge another member's
            // cursor or move one backwards.
            "taskflow_channel_read_cursor" => config.views([Action::List, Action::Retrieve]),
            // #1099: answers are written ONLY by the trusted answer endpoints,
            // which derive the answerer, enforce who may answer, and post the
            // auto-reply. A client write could forge someone's answer.
            "taskflow_message_answer" => config.views([Action::List, Action::Retrieve]),
            // #1095: claims are written ONLY by the claim endpoints, which derive
            // the claimer and enforce one open claim per message.
            "taskflow_message_claim" => config.views([Action::List, Action::Retrieve]),
            // #1096: written ONLY by the channel-state endpoints.
            "taskflow_channel_state" => config.views([Action::List, Action::Retrieve]),
            _ => config,
        }
    });

    let read_only = READ_ONLY_PROJECT_SCOPED_TABLES
        .iter()
        // A table listed in both places would be registered twice, and
        // `RestPlugin::resource` is LAST-WRITE-WINS on the scope — so the
        // project scope here would silently replace the channel scope above.
        // That is not hypothetical: `taskflow_channel_read_cursor` sat in both
        // lists and was project-scoped in practice, leaking which member had
        // read which DM. Filtering here makes the channel list authoritative.
        .filter(|table| !CHANNEL_SCOPED_TABLES.contains(*table))
        .map(|table| {
            let config = ResourceConfig::new(*table)
                .scope_async(project_scope("project"))
                .views([Action::List, Action::Retrieve]);
            // Secrets no client needs are dropped from the READ too (group 9
            // review): every project member can list these tables.
            // - `key_hash`: the sha256 of an agent's key. Not usable as a key,
            //   but nothing client-side needs it.
            // - `invite_token`: the stored token of every pending invite. An
            //   invitee reads their own through `invites/mine` (a handler, not
            //   REST); other members never need it.
            match *table {
                "taskflow_agent_credential" => config.hide("key_hash"),
                "taskflow_project_invite" => config.hide("invite_token"),
                _ => config,
            }
        });

    writable.chain(chat).chain(read_only).collect()
}
