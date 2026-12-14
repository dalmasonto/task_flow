//! #5918/#5924: room administration, for the chat details panel.
//!
//! | Route | Body | Returns |
//! |---|---|---|
//! | `PATCH /api/taskflow/channels/{c}` | `{title?, topic?}` (`topic: null` clears) | 200 channel |
//! | `DELETE /api/taskflow/channels/{c}/members/{member}` | | 200 `{removed}` |
//! | `DELETE /api/taskflow/channels/{c}` | | 200 `{deleted}`: a DM with agents only (#1502) |
//! | `POST /api/taskflow/channels/{c}/archive` | | 200 channel |
//! | `POST /api/taskflow/channels/{c}/unarchive` | | 200 channel |
//!
//! **Who manages a room:** a project owner/admin (a superuser counts), or the
//! room's creator (the person, or the linked human of the agent that made it)
//! while still an active member and, for a private Group, still on its roster.
//! Anyone may remove THEMSELVES (leave). A caller who can't see the room gets
//! 404, one who can but may not change it 403.
//!
//! **Rooms that can't be changed:** a DM has no settings (400 `direct_room`).
//! The two marked rooms (the public room and the design room) can't be
//! archived (409 `fixed_room`), and the public room's roster is fixed: everyone
//! is in it. #1478: every room may be renamed (names are cosmetic; the marked
//! rooms are found by their markers), and other rooms' rosters, agents included,
//! are managed here, since an agent sees only the rooms it is seated in. Changes to an archived room 409 `archived`, except
//! unarchiving (and leaving).
//!
//! Title: 1-80 characters, whitespace collapsed, unique among the project's
//! non-DM rooms after NFKC and case folding (409 `title_taken`). Topic: at most 280. The
//! last person can't leave a Group (409 `last_human`); removals take a
//! `FOR UPDATE SKIP LOCKED` lock on the room row (409 `busy`), so two leaves
//! at once can't empty it.

use serde::Deserialize;
use serde_json::{Value, json};
use umbral::prelude::IntoResponse;
use umbral::web::{Json, Path, Response, StatusCode};
use umbral_auth::{AuthUser, RequireAuth, auth_user};

use taskflow_projects::models::{TaskflowProjectMember, TaskflowProjectRole, taskflow_project_member};

use crate::models::{
    TaskflowAgent, TaskflowAgentChannel, TaskflowAgentChannelMember, TaskflowChannelKind, taskflow_agent,
    taskflow_agent_channel, taskflow_agent_channel_member,
};

pub const MAX_TITLE: usize = 80;
pub const MAX_TOPIC: usize = 280;
const BUSY: &str = "taskflow:channel_busy";
const LAST_HUMAN: &str = "taskflow:last_human";

type ApiError = (StatusCode, Json<Value>);
type TxError = Box<dyn std::error::Error + Send + Sync>;

fn err(status: StatusCode, code: &str, detail: &str) -> ApiError {
    (status, Json(json!({ "error": code, "detail": detail })))
}

fn internal<E: std::fmt::Display>(e: E) -> ApiError {
    tracing::error!(error = %e, "channel admin failed");
    err(StatusCode::INTERNAL_SERVER_ERROR, "internal", "internal error")
}

fn not_found() -> ApiError {
    err(StatusCode::NOT_FOUND, "not_found", "No such room.")
}

/// One of the project's two marked rooms: never archived.
pub fn is_fixed(c: &TaskflowAgentChannel) -> bool {
    c.is_public || c.is_design
}

/// What the caller is to the room.
struct Caller {
    channel: TaskflowAgentChannel,
    manager: bool,
}

async fn on_roster(channel: i64, user: i64) -> Result<bool, ApiError> {
    Ok(TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::CHANNEL.eq(channel) & taskflow_agent_channel_member::USER.eq(user))
        .first()
        .await
        .map_err(internal)?
        .is_some())
}

/// Load the room and work out what `user` may do. 404 when they can't see it.
async fn caller(user: i64, channel: i64) -> Result<Caller, ApiError> {
    let channel = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::ID.eq(channel))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(not_found)?;
    let project = channel.project.id();
    let member = TaskflowProjectMember::objects()
        .filter(
            taskflow_project_member::PROJECT.eq(project)
                & taskflow_project_member::USER.eq(user)
                & taskflow_project_member::STATUS.eq("active"),
        )
        .first()
        .await
        .map_err(internal)?;
    let superuser = AuthUser::objects().filter(auth_user::ID.eq(user)).first().await.map_err(internal)?.is_some_and(|u| u.is_superuser);
    if member.is_none() && !superuser {
        return Err(not_found());
    }
    let admin = superuser || member.as_ref().is_some_and(|m| matches!(m.role, TaskflowProjectRole::Owner | TaskflowProjectRole::Admin));
    let rostered = on_roster(channel.id, user).await?;
    // A private room is invisible off its roster, except a Group to an admin
    // (who may manage its roster, #5925). A DM is never an admin's.
    let visible = !channel.kind.is_private() || rostered || (admin && channel.kind == TaskflowChannelKind::Group);
    if !visible {
        return Err(not_found());
    }
    let created_by_agent_human = match channel.created_by_agent.as_ref() {
        Some(a) => TaskflowAgent::objects()
            .filter(taskflow_agent::ID.eq(a.id()))
            .first()
            .await
            .map_err(internal)?
            .and_then(|a| a.linked_by.map(|u| u.id())),
        None => None,
    };
    let creator = channel.created_by_user.as_ref().map(|u| u.id()) == Some(user) || created_by_agent_human == Some(user);
    let manager = admin || (creator && (!channel.kind.is_private() || rostered));
    Ok(Caller { channel, manager })
}

fn require_manager(c: &Caller) -> Result<(), ApiError> {
    if c.channel.kind == TaskflowChannelKind::Direct {
        return Err(err(StatusCode::BAD_REQUEST, "direct_room", "A direct message has no room settings."));
    }
    if !c.manager {
        return Err(err(StatusCode::FORBIDDEN, "not_allowed", "Only the room's creator or a project owner or admin can change this."));
    }
    Ok(())
}

fn collapse(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

async fn reload(id: i64) -> Result<TaskflowAgentChannel, ApiError> {
    TaskflowAgentChannel::objects().filter(taskflow_agent_channel::ID.eq(id)).first().await.map_err(internal)?.ok_or_else(not_found)
}

/// Absent → `None`; `null` → `Some(None)`; a value → `Some(Some(v))`.
fn double_option<'de, D>(d: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::deserialize(d)?))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PatchInput {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub topic: Option<Option<String>>,
}

/// `PATCH /api/taskflow/channels/{channel}`
pub async fn patch(RequireAuth(user): RequireAuth<i64>, Path(channel): Path<i64>, Json(input): Json<PatchInput>) -> Result<Response, ApiError> {
    let c = caller(user, channel).await?;
    require_manager(&c)?;
    if c.channel.archived {
        return Err(err(StatusCode::CONFLICT, "archived", "This room is archived. Unarchive it first."));
    }
    let mut v = serde_json::Map::new();
    if let Some(t) = input.title {
        let t = collapse(&t);
        if t != c.channel.title {
            if t.is_empty() || t.chars().count() > MAX_TITLE || t.chars().any(char::is_control) {
                return Err(err(StatusCode::BAD_REQUEST, "invalid", "A room name is 1-80 characters."));
            }
            // NFKC + lowercase + collapsed whitespace (#1078's normaliser), so
            // `Ｄesign` and `design` are the same name (#5952).
            let want = crate::profile::norm(&t);
            let taken = TaskflowAgentChannel::objects()
                .filter(taskflow_agent_channel::PROJECT.eq(c.channel.project.id()))
                .fetch()
                .await
                .map_err(internal)?
                .into_iter()
                .any(|o| o.id != c.channel.id && o.kind != TaskflowChannelKind::Direct && crate::profile::norm(&o.title) == want);
            if taken {
                return Err(err(StatusCode::CONFLICT, "title_taken", "Another room in this project already has that name."));
            }
            v.insert("title".into(), json!(t));
        }
    }
    if let Some(topic) = input.topic {
        let topic = topic.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        if topic.as_ref().is_some_and(|s| s.chars().count() > MAX_TOPIC) {
            return Err(err(StatusCode::BAD_REQUEST, "invalid", "A topic is at most 280 characters."));
        }
        if topic != c.channel.topic {
            v.insert("topic".into(), json!(topic));
        }
    }
    if v.is_empty() {
        return Ok(Json(c.channel).into_response());
    }
    TaskflowAgentChannel::objects().filter(taskflow_agent_channel::ID.eq(channel)).update_values(v).await.map_err(internal)?;
    let fresh = reload(channel).await?;
    crate::emit::emit_post_save(&fresh).await;
    Ok(Json(fresh).into_response())
}

async fn set_archived(user: i64, channel: i64, archived: bool) -> Result<Response, ApiError> {
    let c = caller(user, channel).await?;
    require_manager(&c)?;
    if is_fixed(&c.channel) {
        return Err(err(StatusCode::CONFLICT, "fixed_room", "The project's shared rooms can't be archived."));
    }
    if c.channel.archived == archived {
        return Ok(Json(c.channel).into_response());
    }
    let mut v = serde_json::Map::new();
    v.insert("archived".into(), json!(archived));
    TaskflowAgentChannel::objects().filter(taskflow_agent_channel::ID.eq(channel)).update_values(v).await.map_err(internal)?;
    let fresh = reload(channel).await?;
    crate::emit::emit_post_save(&fresh).await;
    Ok(Json(fresh).into_response())
}

/// `DELETE /api/taskflow/channels/{channel}` (#1502): delete a DM, with its
/// messages. Only a DM, and only one the caller shares with agents alone: a
/// room is archived instead, and a DM with another person is theirs as well
/// (403 `shared_dm`; each of them can archive it for themselves). `caller`
/// already 404s anyone off the DM's roster.
pub async fn delete_direct(RequireAuth(user): RequireAuth<i64>, Path(channel): Path<i64>) -> Result<Response, ApiError> {
    let c = caller(user, channel).await?;
    if c.channel.kind != TaskflowChannelKind::Direct {
        return Err(err(StatusCode::BAD_REQUEST, "not_direct", "Only a direct message can be deleted. Archive a room instead."));
    }
    let roster = TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::CHANNEL.eq(channel))
        .fetch()
        .await
        .map_err(internal)?;
    if roster.iter().any(|m| m.user.as_ref().is_some_and(|u| u.id() != user)) {
        return Err(err(StatusCode::FORBIDDEN, "shared_dm", "This conversation is also someone else's. Archive it to hide it from your list."));
    }
    // The channel's rows (roster, messages, cursors, marks…) cascade.
    TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::ID.eq(channel))
        .delete()
        .await
        .map_err(internal)?;
    Ok(Json(json!({ "deleted": channel })).into_response())
}

/// `POST /api/taskflow/channels/{channel}/archive`
pub async fn archive(RequireAuth(user): RequireAuth<i64>, Path(channel): Path<i64>) -> Result<Response, ApiError> {
    set_archived(user, channel, true).await
}

/// `POST /api/taskflow/channels/{channel}/unarchive`
pub async fn unarchive(RequireAuth(user): RequireAuth<i64>, Path(channel): Path<i64>) -> Result<Response, ApiError> {
    set_archived(user, channel, false).await
}

/// `DELETE /api/taskflow/channels/{channel}/members/{member}`
pub async fn remove_member(RequireAuth(user): RequireAuth<i64>, Path((channel, member)): Path<(i64, i64)>) -> Result<Response, ApiError> {
    let c = caller(user, channel).await?;
    if c.channel.kind == TaskflowChannelKind::Direct {
        return Err(err(StatusCode::BAD_REQUEST, "direct_room", "A direct message has no room settings."));
    }
    if c.channel.is_public {
        return Err(err(StatusCode::CONFLICT, "fixed_room", "Everyone in the project is in its public room."));
    }
    let row = TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::ID.eq(member) & taskflow_agent_channel_member::CHANNEL.eq(channel))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "not_found", "They aren't in this room."))?;
    let is_self = row.user.as_ref().map(|u| u.id()) == Some(user);
    if !is_self && !c.manager {
        return Err(err(StatusCode::FORBIDDEN, "not_allowed", "Only the room's creator or a project owner or admin can remove people."));
    }
    let is_person = row.user.is_some();
    let res = umbral::transaction(move |tx| {
        Box::pin(async move {
            let locked = TaskflowAgentChannel::objects()
                .filter(taskflow_agent_channel::ID.eq(channel))
                .for_update_skip_locked()
                .on_tx(tx)
                .first()
                .await?;
            if locked.is_none() {
                return Err::<(), TxError>(BUSY.into());
            }
            if is_person {
                let people = TaskflowAgentChannelMember::objects()
                    .filter(taskflow_agent_channel_member::CHANNEL.eq(channel))
                    .on_tx(tx)
                    .fetch()
                    .await?
                    .into_iter()
                    .filter(|r| r.user.is_some())
                    .count();
                if people <= 1 {
                    return Err(LAST_HUMAN.into());
                }
            }
            TaskflowAgentChannelMember::objects().filter(taskflow_agent_channel_member::ID.eq(member)).on_tx(tx).delete().await?;
            Ok(())
        })
    })
    .await;
    if let Err(e) = res {
        let s = e.to_string();
        return Err(if s.contains(LAST_HUMAN) {
            err(StatusCode::CONFLICT, "last_human", "A group needs at least one person in it, so the last one can't leave.")
        } else if s.contains(BUSY) {
            err(StatusCode::CONFLICT, "busy", "The room is being changed right now; try again in a moment.")
        } else {
            internal(e)
        });
    }
    Ok(Json(json!({ "removed": member })).into_response())
}

// ---- #1478: the room's logo -------------------------------------------------
//
// `POST /api/taskflow/channels/{c}/avatar` (multipart, one part `file`, ≤ 1 MiB)
// and `DELETE` the same path; both answer 200 with the room. Same managers as
// the name and topic (a DM has none: 400). The upload goes through the profile
// photo's pipeline (`taskflow_projects::avatar::normalize`): sniffed, size-capped,
// re-encoded as WebP under a server-minted key; the old file is deleted.
// Media access: whoever may see the room may load its logo.

async fn delete_blob(key: &str) {
    if let Some(storage) = umbral::storage::storage_opt() {
        if let Err(e) = storage.delete(key).await {
            tracing::warn!(error = %e, "old room logo not deleted; it is orphaned");
        }
    }
}

async fn set_avatar(channel: i64, key: Option<&str>) -> Result<TaskflowAgentChannel, ApiError> {
    let mut v = serde_json::Map::new();
    v.insert("avatar".into(), key.map_or(Value::Null, |k| json!(k)));
    TaskflowAgentChannel::objects().filter(taskflow_agent_channel::ID.eq(channel)).update_values(v).await.map_err(internal)?;
    let fresh = reload(channel).await?;
    crate::emit::emit_post_save(&fresh).await;
    Ok(fresh)
}

/// `POST /api/taskflow/channels/{channel}/avatar`
pub async fn upload_avatar(
    RequireAuth(user): RequireAuth<i64>,
    Path(channel): Path<i64>,
    headers: umbral::web::HeaderMap,
    body: axum::body::Bytes,
) -> Result<Response, ApiError> {
    use taskflow_projects::avatar::{MAX_BYTES, STORED_NAME, normalize};
    use umbral::web::multipart::{MultipartError, is_multipart, parse_multipart_capped};
    let c = caller(user, channel).await?;
    require_manager(&c)?;
    if c.channel.archived {
        return Err(err(StatusCode::CONFLICT, "archived", "This room is archived. Unarchive it first."));
    }
    let content_type = headers.get(umbral::web::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    if !is_multipart(&content_type) {
        return Err(err(StatusCode::UNSUPPORTED_MEDIA_TYPE, "not_multipart", "Send the image as multipart/form-data, in a part named `file`."));
    }
    let too_large = || err(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "The image is over 1 MB.");
    let form = parse_multipart_capped(&content_type, body, MAX_BYTES + 16 * 1024).await.map_err(|e| match e {
        MultipartError::TooLarge { .. } => too_large(),
        _ => err(StatusCode::BAD_REQUEST, "invalid", "The upload could not be read."),
    })?;
    let Some(part) = form.files.into_iter().find(|p| p.field_name == "file") else {
        return Err(err(StatusCode::BAD_REQUEST, "no_file", "Attach the image in a part named `file`."));
    };
    if part.bytes.is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, "no_file", "The file is empty."));
    }
    if part.bytes.len() > MAX_BYTES {
        return Err(too_large());
    }
    let webp = tokio::task::spawn_blocking(move || normalize(&part.bytes)).await.map_err(internal)?.map_err(|_| {
        err(StatusCode::BAD_REQUEST, "invalid_image", "Upload a PNG, JPEG, WebP or GIF image, at most 4096 px on a side.")
    })?;
    let Some(storage) = umbral::storage::storage_opt() else {
        return Err(err(StatusCode::SERVICE_UNAVAILABLE, "storage_unavailable", "File storage isn't set up on this server."));
    };
    let old = c.channel.avatar.clone().filter(|k| !k.is_empty());
    let stored = storage.store(STORED_NAME, "image/webp", &webp).await.map_err(internal)?;
    let fresh = match set_avatar(channel, Some(&stored.key)).await {
        Ok(f) => f,
        Err(e) => {
            delete_blob(&stored.key).await;
            return Err(e);
        }
    };
    if let Some(old) = old.filter(|o| *o != stored.key) {
        delete_blob(&old).await;
    }
    Ok(Json(fresh).into_response())
}

/// `DELETE /api/taskflow/channels/{channel}/avatar`
pub async fn remove_avatar(RequireAuth(user): RequireAuth<i64>, Path(channel): Path<i64>) -> Result<Response, ApiError> {
    let c = caller(user, channel).await?;
    require_manager(&c)?;
    let Some(old) = c.channel.avatar.clone().filter(|k| !k.is_empty()) else {
        return Ok(Json(c.channel).into_response());
    };
    let fresh = set_avatar(channel, None).await?;
    delete_blob(&old).await;
    Ok(Json(fresh).into_response())
}
