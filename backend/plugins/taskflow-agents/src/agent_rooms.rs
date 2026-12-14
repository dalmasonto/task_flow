//! #1478: agents start rooms on their own.
//!
//! An agent may open a room for a piece of work ("feature X") and bring in
//! other agents and people, without a human creating it first. What makes this
//! safe to allow:
//!
//! - The room is an ordinary PROJECT room (not a private Direct/Group, not one
//!   of the two marked rooms). Every person on the project sees ordinary rooms,
//!   so no agent-to-agent conversation is ever hidden from the humans: they can
//!   read it, and post or join to step in.
//! - Agents follow the #1478 rule: they see a room they are on the roster of,
//!   or the messages addressed to them. So a room two agents open does not leak
//!   into every other agent's feed.
//! - Members resolve against the caller's own project, from the server's records.
//!
//! Rows are written through the plain (non-transaction) manager on purpose: its
//! `post_save` is what pushes the new room and roster to open browsers in
//! realtime. A transaction write fires no signal.
//!
//! `POST /api/taskflow/agents/agent/channels`
//!   `{ title, topic?, members?: [{ kind: "agent"|"user", id }] }`
//!   201 with the room (+ `members`). The same agent asking again for a room
//!   with the same title gets that room back (200), with any new members added,
//!   so a retried call never mints a duplicate.
//!
//! `POST /api/taskflow/agents/agent/channels/{channel}/members`
//!   `{ kind: "agent"|"user", id }` — a member of the room adds someone.
//!
//! #721/#804: `POST /api/taskflow/agents/agent/channels/direct`
//!   `{ recipient: { kind: "agent"|"user", id } }` — find-or-create the ONE
//!   Direct channel for the (caller, recipient) pair and return it (201 when
//!   minted, 200 when the pair already has one). Gated by the same
//!   `chat:send` capability as posting; the recipient resolves inside the
//!   caller's project only, so a DM can never cross projects. No schema
//!   change — `Direct` channels and rosters already exist.

use std::collections::HashSet;

use serde::Deserialize;
use serde_json::{Value, json};
use umbral::orm::ForeignKey;
use umbral::prelude::IntoResponse;
use umbral::web::{Json, Path, Response, StatusCode};

use taskflow_projects::models::{TaskflowProjectMember, taskflow_project_member};

use crate::agent_auth::{AgentIdentity, RequireAgent};
use crate::models::{
    TaskflowAgent, TaskflowAgentChannel, TaskflowAgentChannelMember, TaskflowChannelKind, TaskflowChannelMemberKind,
    taskflow_agent, taskflow_agent_channel, taskflow_agent_channel_member,
};
use crate::views::{AgentAccess, agent_access};

type ApiError = (StatusCode, Json<Value>);

const TITLE_MAX: usize = crate::channel_admin::MAX_TITLE;
const TOPIC_MAX: usize = crate::channel_admin::MAX_TOPIC;
const MEMBERS_MAX: usize = 50;

fn err(status: StatusCode, code: &str, detail: &str) -> ApiError {
    (status, Json(json!({ "error": code, "detail": detail })))
}
fn internal<E: std::fmt::Display>(e: E) -> ApiError {
    tracing::error!(error = %e, "agent rooms failed");
    err(StatusCode::INTERNAL_SERVER_ERROR, "internal", "internal error")
}
fn may_write(a: &AgentIdentity) -> Result<(), ApiError> {
    a.require(crate::scopes::CHAT_SEND).map_err(|e| e.into_status_json())
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MemberInput {
    pub kind: String,
    pub id: i64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateRoomInput {
    pub title: String,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub members: Vec<MemberInput>,
}

/// #721: the one recipient an agent wants to DM.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenDirectInput {
    pub recipient: MemberInput,
}

/// A roster entry resolved from the server's own records.
struct Seat {
    kind: TaskflowChannelMemberKind,
    user: Option<i64>,
    agent: Option<i64>,
    display_name: String,
    role: &'static str,
}

/// Resolve `{kind, id}` inside `project`: an agent of the project, or a person
/// with an active membership. Anything else is a 400 naming the entry.
async fn resolve(project: i64, m: &MemberInput) -> Result<Seat, ApiError> {
    match m.kind.as_str() {
        "agent" => {
            let agent = TaskflowAgent::objects()
                .filter(taskflow_agent::ID.eq(m.id) & taskflow_agent::PROJECT.eq(project))
                .first()
                .await
                .map_err(internal)?
                .ok_or_else(|| err(StatusCode::BAD_REQUEST, "unknown_member", &format!("No agent {} in this project.", m.id)))?;
            Ok(Seat {
                kind: TaskflowChannelMemberKind::Agent,
                user: None,
                agent: Some(agent.id),
                display_name: agent.display_name,
                role: "agent",
            })
        }
        "user" => {
            let member = TaskflowProjectMember::objects()
                .filter(
                    taskflow_project_member::PROJECT.eq(project)
                        & taskflow_project_member::USER.eq(m.id)
                        & taskflow_project_member::STATUS.eq("active"),
                )
                .first()
                .await
                .map_err(internal)?
                .ok_or_else(|| err(StatusCode::BAD_REQUEST, "unknown_member", &format!("No person {} on this project.", m.id)))?;
            Ok(Seat {
                kind: TaskflowChannelMemberKind::User,
                user: Some(m.id),
                agent: None,
                display_name: member.display_name,
                role: "member",
            })
        }
        _ => Err(err(StatusCode::BAD_REQUEST, "bad_member", "A member's kind is \"agent\" or \"user\".")),
    }
}

/// Seat `s` in `channel` unless it is there already. Returns whether it was added.
async fn seat(channel: &TaskflowAgentChannel, s: &Seat) -> Result<bool, ApiError> {
    let on = match s.kind {
        TaskflowChannelMemberKind::Agent => taskflow_agent_channel_member::AGENT.eq(s.agent.unwrap_or(-1)),
        TaskflowChannelMemberKind::User => taskflow_agent_channel_member::USER.eq(s.user.unwrap_or(-1)),
    };
    let exists = TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::CHANNEL.eq(channel.id) & on)
        .first()
        .await
        .map_err(internal)?
        .is_some();
    if exists {
        return Ok(false);
    }
    TaskflowAgentChannelMember::objects()
        .create(TaskflowAgentChannelMember {
            id: 0,
            project: ForeignKey::new(channel.project.id()),
            channel: ForeignKey::new(channel.id),
            member_kind: s.kind,
            user: s.user.map(ForeignKey::new),
            agent: s.agent.map(ForeignKey::new),
            display_name: s.display_name.clone(),
            role: s.role.to_string(),
            joined_at: None,
        })
        .await
        .map_err(internal)?;
    Ok(true)
}

async fn room_json(channel: &TaskflowAgentChannel) -> Result<Value, ApiError> {
    let members = TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::CHANNEL.eq(channel.id))
        .fetch()
        .await
        .map_err(internal)?;
    let mut value = serde_json::to_value(channel).map_err(internal)?;
    if let Value::Object(map) = &mut value {
        map.insert("members".to_string(), json!(members));
    }
    Ok(value)
}

pub async fn create_room(RequireAgent(me): RequireAgent, Json(input): Json<CreateRoomInput>) -> Result<Response, ApiError> {
    may_write(&me)?;
    let title = input.title.trim().to_string();
    if title.is_empty() || title.chars().count() > TITLE_MAX {
        return Err(err(StatusCode::BAD_REQUEST, "bad_title", "A room needs a title of 1 to 80 characters."));
    }
    let topic = input.topic.map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
    if topic.as_ref().is_some_and(|t| t.chars().count() > TOPIC_MAX) {
        return Err(err(StatusCode::BAD_REQUEST, "bad_topic", "A topic is at most 280 characters."));
    }
    if input.members.len() > MEMBERS_MAX {
        return Err(err(StatusCode::BAD_REQUEST, "too_many_members", "At most 50 members at once."));
    }
    // Resolve everyone first, so a bad entry is a clean 400 with nothing written.
    let mut seats = Vec::with_capacity(input.members.len() + 1);
    seats.push(Seat {
        kind: TaskflowChannelMemberKind::Agent,
        user: None,
        agent: Some(me.agent_id),
        display_name: me.display_name.clone(),
        role: "agent",
    });
    for m in &input.members {
        seats.push(resolve(me.project_id, m).await?);
    }

    // Idempotent per (creator, title): a retry returns the same room. Titles
    // are unique per project (the people's rule, #5952's normaliser), so a name
    // another room already has is a 409, not a second room with that name.
    let wanted = crate::profile::norm(&title);
    let rooms = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::PROJECT.eq(me.project_id))
        .fetch()
        .await
        .map_err(internal)?;
    let same_name = rooms
        .into_iter()
        .find(|c| c.kind != TaskflowChannelKind::Direct && crate::profile::norm(&c.title) == wanted);
    let (room, status) = match same_name {
        Some(room) if room.created_by_agent.as_ref().map(|a| a.id()) == Some(me.agent_id) && !room.archived => {
            (room, StatusCode::OK)
        }
        Some(_) => {
            return Err(err(StatusCode::CONFLICT, "title_taken", "Another room in this project already has that name."));
        }
        None => {
            let room = TaskflowAgentChannel::objects()
                .create(TaskflowAgentChannel {
                    id: 0,
                    project: ForeignKey::new(me.project_id),
                    title,
                    topic,
                    kind: TaskflowChannelKind::Project,
                    task: None,
                    created_by_user: None,
                    created_by_agent: Some(ForeignKey::new(me.agent_id)),
                    archived: false,
                    is_public: false,
                    is_design: false,
                    avatar: None,
                    created_at: None,
                })
                .await
                .map_err(internal)?;
            (room, StatusCode::CREATED)
        }
    };
    for s in &seats {
        seat(&room, s).await?;
    }
    Ok((status, Json(room_json(&room).await?)).into_response())
}

pub async fn add_member(
    RequireAgent(me): RequireAgent,
    Path(channel): Path<i64>,
    Json(input): Json<MemberInput>,
) -> Result<Response, ApiError> {
    may_write(&me)?;
    let room = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::ID.eq(channel))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "not_found", "No such room."))?;
    // Only a full member brings people in; someone merely addressed there has
    // not joined. Private rooms (DMs, groups) are managed by their people.
    let access = agent_access(&room, me.agent_id, me.project_id).await.map_err(|s| err(s, "internal", "internal error"))?;
    if access != AgentAccess::Full || room.kind.is_private() {
        return Err(err(StatusCode::FORBIDDEN, "not_a_member", "Only a member of this room can add people to it."));
    }
    if room.archived {
        return Err(err(StatusCode::CONFLICT, "archived", "The room is archived."));
    }
    let s = resolve(me.project_id, &input).await?;
    let added = seat(&room, &s).await?;
    let status = if added { StatusCode::CREATED } else { StatusCode::OK };
    Ok((status, Json(room_json(&room).await?)).into_response())
}

/// A roster entry as `(is_agent, id)`.
pub type RosterKey = (bool, i64);

static DIRECT_MINT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Held across "look for the DM, else create it" by EVERY path that mints a
/// Direct channel, so two concurrent requests for the same people cannot both
/// miss the lookup and both create. One backend process serves a deployment,
/// so a process lock is enough.
pub async fn direct_mint_guard() -> tokio::sync::MutexGuard<'static, ()> {
    DIRECT_MINT.lock().await
}

/// The project's non-archived Direct channel whose roster is EXACTLY `want`,
/// oldest first: the one DM those participants share. Every path that would
/// create a Direct channel asks this first, under [`direct_mint_guard`].
pub async fn find_direct(project: i64, want: &HashSet<RosterKey>) -> Result<Option<TaskflowAgentChannel>, String> {
    let mut candidates: Vec<TaskflowAgentChannel> = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::PROJECT.eq(project))
        .filter(taskflow_agent_channel::KIND.eq(TaskflowChannelKind::Direct))
        .fetch()
        .await
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|c| !c.archived)
        .collect();
    if candidates.is_empty() {
        return Ok(None);
    }
    candidates.sort_by_key(|c| c.id);
    let ids: Vec<i64> = candidates.iter().map(|c| c.id).collect();
    let mut rosters: std::collections::HashMap<i64, HashSet<RosterKey>> = std::collections::HashMap::new();
    for m in TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::CHANNEL.in_(&ids))
        .fetch()
        .await
        .map_err(|e| e.to_string())?
    {
        let is_agent = m.member_kind == TaskflowChannelMemberKind::Agent;
        let id = if is_agent { m.agent.as_ref().map(|fk| fk.id()) } else { m.user.as_ref().map(|fk| fk.id()) };
        rosters.entry(m.channel.id()).or_default().insert((is_agent, id.unwrap_or(-1)));
    }
    Ok(candidates.into_iter().find(|c| rosters.get(&c.id) == Some(want)))
}

/// #721: find-or-create the ONE Direct channel for (caller, recipient).
///
/// The recipient resolves first (400 `unknown_member`, nothing written, when
/// they are not in this project — a DM never crosses projects). An existing
/// non-archived Direct channel whose roster is EXACTLY the pair is returned
/// (200) — including one a person opened first — so repeated `send_dm` calls
/// and either direction of the pair share one thread. Otherwise the channel
/// is minted (201), titled with the recipient's display name like a person's
/// DM, with caller and recipient seated. Posting then flows through the
/// ordinary send path (roster → Full access; an agent recipient gets pane
/// delivery, a person sees it unread in the dashboard).
pub async fn open_direct(
    RequireAgent(me): RequireAgent,
    Json(input): Json<OpenDirectInput>,
) -> Result<Response, ApiError> {
    may_write(&me)?;
    if input.recipient.kind == "agent" && input.recipient.id == me.agent_id {
        return Err(err(StatusCode::BAD_REQUEST, "bad_recipient", "You cannot DM yourself."));
    }
    let recipient = resolve(me.project_id, &input.recipient).await?;
    let recipient_key = (
        recipient.kind == TaskflowChannelMemberKind::Agent,
        recipient.agent.or(recipient.user).unwrap_or(-1),
    );
    let pair: HashSet<RosterKey> = [(true, me.agent_id), recipient_key].into_iter().collect();

    let _minting = direct_mint_guard().await;
    if let Some(existing) = find_direct(me.project_id, &pair).await.map_err(internal)? {
        return Ok((StatusCode::OK, Json(room_json(&existing).await?)).into_response());
    }

    // A person's DM is titled for the other side. Two agents have no "other
    // side" a person reading the list could infer, so name both.
    let title = if recipient.kind == TaskflowChannelMemberKind::Agent {
        format!("{} <> {}", me.display_name, recipient.display_name)
    } else {
        recipient.display_name.clone()
    };
    let room = TaskflowAgentChannel::objects()
        .create(TaskflowAgentChannel {
            id: 0,
            project: ForeignKey::new(me.project_id),
            title,
            topic: None,
            kind: TaskflowChannelKind::Direct,
            task: None,
            created_by_user: None,
            created_by_agent: Some(ForeignKey::new(me.agent_id)),
            archived: false,
            is_public: false,
            is_design: false,
            avatar: None,
            created_at: None,
        })
        .await
        .map_err(internal)?;
    seat(
        &room,
        &Seat {
            kind: TaskflowChannelMemberKind::Agent,
            user: None,
            agent: Some(me.agent_id),
            display_name: me.display_name.clone(),
            role: "agent",
        },
    )
    .await?;
    seat(&room, &recipient).await?;
    Ok((StatusCode::CREATED, Json(room_json(&room).await?)).into_response())
}
