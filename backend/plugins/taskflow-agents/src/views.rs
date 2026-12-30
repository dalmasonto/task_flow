//! HTTP handlers for the `taskflow-agents` plugin.

use std::collections::HashSet;

use axum::body::Bytes;
use serde::Deserialize;
use serde_json::json;
use taskflow_projects::instructions::{instructions_block, normalize_markdown};
use taskflow_projects::models::{
    TaskflowProject, TaskflowProjectMember, TaskflowProjectRole, taskflow_project,
    taskflow_project_member,
};
use taskflow_tasks::models::{
    TaskflowActorKind, TaskflowTask, TaskflowTaskActivity, TaskflowTaskAttachment,
    TaskflowTaskPriority, TaskflowTaskRelation, TaskflowTaskRelationKind, TaskflowTaskStatus,
    TaskflowWorkflow, taskflow_task, taskflow_task_activity, taskflow_task_attachment,
    taskflow_task_relation, taskflow_workflow,
};
use umbral::orm::{FileField, ForeignKey};
use umbral::storage::storage_opt;
use umbral::web::multipart::{FilePart, is_multipart, parse_multipart};
use umbral::web::{HeaderMap, IntoResponse, Json, Path, Query, Response, StatusCode, header};
use umbral_auth::{AuthUser, CurrentIdentity, RequireAuth, auth_user};

use crate::agent_auth::{AgentIdentity, RequireAgent};
use crate::scopes::CapabilityError;
use crate::models::{
    MessageTarget,
    TaskflowAgent, TaskflowAgentChannel, TaskflowAgentChannelMember, TaskflowAgentCredential,
    TaskflowAgentMessage, TaskflowAgentPrompt, TaskflowAgentSession, TaskflowAgentSessionStatus,
    TaskflowAgentStatus, TaskflowAgentTerminalFrame, TaskflowChannelKind, TaskflowChannelMemberKind,
    TaskflowChannelReadCursor, TaskflowCredentialStatus, TaskflowMessageAttachment,
    TaskflowMessagePriority, TaskflowPromptStatus, TaskflowRealtimeTicket, TaskflowReviewDecision,
    TaskflowTaskReview, TaskflowTerminalInput, TaskflowTerminalStream, taskflow_agent,
    taskflow_agent_channel, taskflow_agent_channel_member,
    taskflow_agent_message, taskflow_agent_prompt, taskflow_agent_session,
    taskflow_agent_terminal_frame, taskflow_channel_read_cursor, taskflow_message_attachment,
    taskflow_realtime_ticket,
};

/// The stored value of `TaskflowMembershipStatus::Active` — the status column is
/// a string at the DB layer, so we compare against this literal (same convention
/// as `taskflow_projects::scope`).
const ACTIVE_MEMBERSHIP: &str = "active";

/// The model caps `body_markdown` at ~10 MiB. Rejecting at the edge turns what
/// would otherwise be truncation or a DB-level error into an honest 400. Raised
/// from 20k so a user can paste a very long document into a message.
const MAX_BODY_CHARS: usize = 10 * 1024 * 1024;

/// Per-file upload cap, matching the media backend's default. Checked up front,
/// before the message is created, so an oversized file rejects the whole
/// request (413) cleanly — the message is never saved half-formed rather than
/// created and then left without the attachment that failed to store.
/// The attachment cap, shared with  (#525): a delivered render and
/// an uploaded file meet the same limit.
pub const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;

pub async fn health() -> &'static str {
    "taskflow-agents:ok"
}

/// The client says what it wants to say — never who it is. Sender identity,
/// project scope, and membership are all resolved server-side.
///
/// The fields a client is NOT allowed to assert (`sender_kind`, `sender_user`,
/// `sender_label`, `project`) are simply absent from this struct, so serde
/// drops them. That is the whole point of the endpoint: there is no field to
/// lie in.
#[derive(Debug, Deserialize)]
pub struct SendMessageInput {
    pub channel: i64,
    pub body_markdown: String,
    #[serde(default)]
    pub priority: Option<TaskflowMessagePriority>,
    #[serde(default)]
    pub client_nonce: Option<String>,
    /// #29: direct this message to one agent's pane (null broadcasts).
    #[serde(default)]
    pub target_agent: Option<i64>,
    /// #29: full directed-target set. Supersedes `target_agent`; when present it
    /// is authoritative and `target_agent` is derived from it.
    #[serde(default)]
    pub targets: Option<Vec<MessageTarget>>,
    /// Accepted for back-compat and then IGNORED: the design flag is derived
    /// server-side from the destination channel's kind (true only in the
    /// project's `Design` room). Kept in the body so a client that still sends
    /// it is neither rejected nor able to place a message by declaring it.
    #[serde(default)]
    pub is_design: bool,
    /// #317: the id of the message this one replies to (same channel).
    #[serde(default)]
    pub reply_to: Option<i64>,
    /// #644: a structured question set (see `questions::validate`). JSON posts
    /// send an OBJECT; multipart carries the same JSON as a string field. The
    /// answers come back as an ordinary reply — nothing else is stored.
    #[serde(default)]
    pub questions: Option<serde_json::Value>,
    /// Chat threads: post as a reply in this root's thread (same channel).
    #[serde(default)]
    pub thread_root: Option<i64>,
    /// Chat threads: a thread reply that ALSO shows in the channel feed.
    #[serde(default)]
    pub also_send: bool,
    /// #1635: ephemeral one-off message — delivered directly to target agent(s)
    /// over realtime and never stored in the DB or logged.
    #[serde(default)]
    pub one_off: bool,
}

/// The single attachment projection, shared by every path that returns one.
///
/// Both `file` (the storage key, matching the model/realtime representation)
/// and the resolved `url` are emitted, so a client can key off `file` uniformly
/// regardless of which path delivered the row.
///
/// This exists as its own function because the send path and the agent read path
/// previously serialized attachments separately — the read path simply omitted
/// them, and nothing caught it. One projection, two call sites.
fn attachment_json(a: &TaskflowMessageAttachment) -> serde_json::Value {
    json!({
        "id": a.id,
        "message": a.message.id(),
        "project": a.project.id(),
        "file": a.file.key(),
        "url": a.file.url(),
        "name": a.name,
        "content_type": a.content_type,
        "size_bytes": a.size_bytes,
        "created_at": a.created_at,
    })
}

/// One task-attachment projection — mirrors [`attachment_json`] for messages:
/// both the storage `file` key and the resolved `url`, so the dashboard shows
/// the file inline and the agent's `download_attachment` can pull it.
fn task_attachment_json(a: &TaskflowTaskAttachment) -> serde_json::Value {
    json!({
        "id": a.id,
        "task": a.task.id(),
        "project": a.project.id(),
        "file": a.file.key(),
        "url": a.file.url(),
        "name": a.name,
        "content_type": a.content_type,
        "size_bytes": a.size_bytes,
        "created_at": a.created_at,
    })
}

/// `POST /api/taskflow/tasks/{task}/attachments` (human-authed, multipart) —
/// attach one or more files to a task so a human can hand the agent visual
/// context. The caller must be an active member of the task's project; the
/// attachment inherits that project (never taken from the body). Each file is
/// stored in the ambient backend and recorded as a `TaskflowTaskAttachment`.
/// Returns the created rows (with resolved `/media` urls).
pub async fn upload_task_attachment(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(task_id): Path<i64>,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Result<Response, StatusCode> {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let files = parse_attachment_files(&content_type, raw_body).await?;

    // Load the task; the attachment inherits its project. Unknown → 404.
    let task = TaskflowTask::objects()
        .get(taskflow_task::ID.eq(task_id))
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;
    let project_id = task.project.id();

    // Authorize: an active member of the task's project.
    TaskflowProjectMember::objects()
        .filter(
            taskflow_project_member::PROJECT.eq(project_id)
                & taskflow_project_member::USER.eq(user_id)
                & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::FORBIDDEN)?;

    store_task_attachments(&task, files).await
}

/// Pull the file parts out of a multipart body, rejecting anything that is not a
/// real upload. Shared by the human and agent attachment endpoints so the two
/// cannot drift on what counts as a file or how big it may be.
async fn parse_attachment_files(
    content_type: &str,
    raw_body: Bytes,
) -> Result<Vec<FilePart>, StatusCode> {
    if !is_multipart(content_type) {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    let form = parse_multipart(content_type, raw_body)
        .await
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    // A file part carried a filename; bodyless text parts are fields.
    let files: Vec<FilePart> = form
        .files
        .into_iter()
        .filter(|p| p.filename.as_deref().map(|n| !n.is_empty()).unwrap_or(false))
        .collect();
    if files.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    for part in &files {
        if part.bytes.len() > MAX_ATTACHMENT_BYTES {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
    }
    Ok(files)
}

/// Store `files` against `task` and build the response. The attachment inherits
/// the TASK's project, never one supplied by the caller.
///
/// Shared by both upload endpoints: the authorization differs (an active project
/// member vs. an agent in the task's project) but what happens afterwards must
/// not, or the two paths would produce different rows for the same upload.
async fn store_task_attachments(
    task: &TaskflowTask,
    files: Vec<FilePart>,
) -> Result<Response, StatusCode> {
    let Some(storage) = storage_opt() else {
        return Ok(storage_unavailable_response());
    };
    let mut created = Vec::with_capacity(files.len());
    for part in files {
        let filename = part
            .filename
            .as_deref()
            .filter(|n| !n.is_empty())
            .unwrap_or("upload")
            .to_string();
        let file_content_type = part
            .content_type
            .clone()
            .unwrap_or_else(|| "application/octet-stream".to_string());
        let stored = storage
            .store(&filename, &file_content_type, &part.bytes)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let attachment = TaskflowTaskAttachment::objects()
            .create(TaskflowTaskAttachment {
                id: 0,
                project: task.project.clone(),
                task: ForeignKey::new(task.id),
                file: FileField::from(stored.key),
                name: filename,
                content_type: file_content_type,
                size_bytes: stored.size as i64,
                created_at: None,
            })
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        created.push(attachment);
    }

    let items: Vec<serde_json::Value> = created.iter().map(task_attachment_json).collect();
    Ok((StatusCode::CREATED, Json(json!({ "attachments": items }))).into_response())
}

/// `POST /api/taskflow/agents/tasks/{task}/attachments` (agent-authed,
/// multipart) — an agent hangs a file on a task, the same way a human does from
/// the UI. Without it an agent could write a spec and have nowhere to put it:
/// the document and the work item stayed in separate places.
///
/// The project check is the authorization boundary, exactly as it is for the
/// status, claim and edit endpoints: 404 for an unknown task, 403 for one
/// belonging to another project.
pub async fn upload_task_attachment_as_agent(
    RequireAgent(agent): RequireAgent,
    Path(task_id): Path<i64>,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Result<Response, CapabilityError> {
    agent.require(crate::scopes::TASKS_WRITE)?;
    // Authorize BEFORE parsing. `parse_attachment_files` buffers and parses up
    // to the raised body limit, so doing it first lets any authenticated agent
    // make the server chew through a large multipart body aimed at a task it
    // cannot touch. Loading the task is one indexed lookup.
    let task = load_task_in_project(task_id, agent.project_id).await?;
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let files = parse_attachment_files(&content_type, raw_body).await?;
    store_task_attachments(&task, files).await.map_err(Into::into)
}

/// Serialize one message with its attachments into a JSON object.
///
/// Text-only messages emit `attachments: []` — an empty array, never an absent
/// key. A reader must be able to distinguish "no files" from "files not
/// reported"; the absent key is what let the read-path gap go unnoticed.
fn message_json(
    message: &TaskflowAgentMessage,
    attachments: &[TaskflowMessageAttachment],
) -> Result<serde_json::Value, StatusCode> {
    let mut value =
        serde_json::to_value(message).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let items: Vec<serde_json::Value> = attachments.iter().map(attachment_json).collect();
    if let serde_json::Value::Object(map) = &mut value {
        map.insert("attachments".to_string(), json!(items));
    }
    Ok(value)
}

/// Serialize a set of messages with their own attachments, in ONE attachment
/// query (never N+1). Order is kept.
pub(crate) async fn messages_json(messages: &[TaskflowAgentMessage]) -> Result<Vec<serde_json::Value>, StatusCode> {
    let ids: Vec<i64> = messages.iter().map(|m| m.id).collect();
    let all = if ids.is_empty() {
        Vec::new()
    } else {
        TaskflowMessageAttachment::objects()
            .filter(taskflow_message_attachment::MESSAGE.in_(&ids))
            .fetch()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    };
    messages
        .iter()
        .map(|m| {
            let own: Vec<TaskflowMessageAttachment> = all.iter().filter(|a| a.message.id() == m.id).cloned().collect();
            message_json(m, &own)
        })
        .collect()
}

/// A 400 carrying WHY — the question-set validator's sentence. Both send paths
/// answer this way for `questions`, because the caller is usually an agent that
/// can fix its own call from the text.
fn questions_rejection(detail: String) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "detail": detail }))).into_response()
}

/// #644: validate the raw question JSON both transports normalise to. `Ok(None)`
/// when the field was absent or empty.
fn validated_questions(raw: Option<String>) -> Result<Option<String>, Response> {
    match raw.filter(|raw| !raw.trim().is_empty()) {
        None => Ok(None),
        Some(raw) => crate::questions::validate(&raw).map(Some).map_err(questions_rejection),
    }
}

/// Serialize a message plus its attachments into the endpoint's response body.
///
/// The message's own fields are emitted exactly as the JSON path always
/// returned them (so the frontend's optimistic reconcile keeps working), with
/// an `attachments` array appended.
fn message_response(
    message: &TaskflowAgentMessage,
    attachments: &[TaskflowMessageAttachment],
) -> Result<Response, StatusCode> {
    let value = message_json(message, attachments)?;
    Ok((StatusCode::OK, Json(value)).into_response())
}

/// The 500 body when a file part is present but no storage backend is
/// registered. A file/image model requires `StoragePlugin::media(...)`, so this
/// only fires in a misconfigured deploy — a clear message beats a bare 500.
fn storage_unavailable_response() -> Response {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({
            "error": "file upload requires a storage backend, but none is registered",
        })),
    )
        .into_response()
}

/// `POST /api/taskflow/agents/messages` — the only trusted write path for
/// messages.
///
/// Accepts **either** `application/json` (text-only, as it always has) **or**
/// `multipart/form-data` (the same message fields plus file parts). Sender
/// identity, project scope, and membership are resolved server-side in both
/// cases — the transport changes nothing about the trust model.
///
/// `RequireAuth<i64>` is the authentication gate: it hands back the caller's
/// user id already typed and rejects anonymous callers with a 401, so there is
/// no unauthenticated code path here to forget. The body is read raw
/// (`Bytes` + `HeaderMap`) so the handler can branch on content-type rather
/// than committing to one extractor.
/// #317: a multipart `reply_to` field — an id, or nothing. Unparseable is
/// treated as absent, like the other optional multipart fields.
fn parse_reply_field(field: Option<&str>) -> Option<i64> {
    field.map(str::trim).filter(|s| !s.is_empty()).and_then(|s| s.parse().ok())
}

/// #317: check a `reply_to` names a message in THIS channel. A reply across
/// channels would quote something some readers of this room cannot see, so it
/// is a 400 rather than a silently dropped link.
async fn validate_reply_to(channel_id: i64, reply_to: Option<i64>) -> Result<Option<i64>, StatusCode> {
    let Some(parent) = reply_to else {
        return Ok(None);
    };
    let found = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::ID.eq(parent) & taskflow_agent_message::CHANNEL.eq(channel_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    match found {
        Some(_) => Ok(Some(parent)),
        None => Err(StatusCode::BAD_REQUEST),
    }
}

pub async fn send_message(
    RequireAuth(user_id): RequireAuth<i64>,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Result<Response, StatusCode> {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();

    // Normalise both transports to the same logical input: the message fields
    // plus any uploaded file parts (JSON posts carry none).
    //
    // The trailing `is_design` is the client's DECLARATION, parsed and then
    // deliberately ignored: ruling 4 makes the flag derived from the destination
    // channel (see the derivation after the channel is loaded). It is still
    // parsed so the parameter stays ACCEPTED — a client that still sends it is
    // neither rejected nor obeyed, and nothing about the request shape changes.
    // Chat threads: captured beside the tuple (both transports set them).
    let mut thread_root_in: Option<i64> = None;
    let mut also_send_in = false;
    let mut one_off = false;
    let (
        channel_id,
        body_markdown,
        priority,
        client_nonce,
        target_agent,
        targets,
        files,
        _declared_is_design,
        reply_to,
        questions_raw,
    ): (
        i64,
        String,
        Option<TaskflowMessagePriority>,
        Option<String>,
        Option<i64>,
        Option<Vec<MessageTarget>>,
        Vec<FilePart>,
        bool,
        Option<i64>,
        Option<String>,
    ) = if is_multipart(content_type) {
        let form = parse_multipart(content_type, raw_body)
            .await
            .map_err(|_| StatusCode::BAD_REQUEST)?;

        let mut channel_field: Option<String> = None;
        let mut body_field: Option<String> = None;
        let mut priority_field: Option<String> = None;
        let mut nonce_field: Option<String> = None;
        let mut target_field: Option<String> = None;
        let mut targets_field: Option<String> = None;
        let mut is_design_field: Option<String> = None;
        let mut reply_field: Option<String> = None;
        let mut questions_field: Option<String> = None;
        for (name, value) in form.fields {
            match name.as_str() {
                "channel" => channel_field = Some(value),
                "body_markdown" => body_field = Some(value),
                "priority" => priority_field = Some(value),
                "client_nonce" => nonce_field = Some(value),
                "target_agent" => target_field = Some(value),
                "targets" => targets_field = Some(value),
                "is_design" => is_design_field = Some(value),
                "reply_to" => reply_field = Some(value),
                // #644: the same JSON as the JSON transport's object field.
                "questions" => questions_field = Some(value),
                "thread_root" => thread_root_in = parse_reply_field(Some(value.as_str())),
                "also_send" => also_send_in = value.trim().eq_ignore_ascii_case("true"),
                "one_off" => one_off = value.trim().eq_ignore_ascii_case("true"),
                _ => {}
            }
        }

        let channel_id: i64 = channel_field
            .as_deref()
            .and_then(|s| s.trim().parse().ok())
            .ok_or(StatusCode::BAD_REQUEST)?;

        // An unrecognised priority string is dropped, not rejected — the create
        // below defaults it to `Normal`, same as an absent JSON `priority`.
        let priority = priority_field
            .as_deref()
            .filter(|s| !s.is_empty())
            .and_then(|s| serde_json::from_value::<TaskflowMessagePriority>(json!(s)).ok());

        // #29: an optional directed-message target (an agent id). Unparseable or
        // absent → None (a broadcast).
        let target_agent = target_field.as_deref().and_then(|s| s.trim().parse().ok());

        // #29: the full directed-target set, carried as a JSON string. Malformed
        // or absent → None (falls back to the single `target_agent` / broadcast).
        let targets = targets_field
            .as_deref()
            .and_then(|s| serde_json::from_str::<Vec<MessageTarget>>(s).ok());

        // The design flag as DECLARED by the client ("true", case-insensitive;
        // anything else false). Parsed so the field stays accepted, then
        // discarded — placement is decided by the destination channel.
        let is_design = is_design_field
            .as_deref()
            .map(|s| s.trim().eq_ignore_ascii_case("true"))
            .unwrap_or(false);

        // A "file part" is one that carried a filename; bodyless text parts are
        // fields, not attachments.
        let files: Vec<FilePart> = form
            .files
            .into_iter()
            .filter(|f| f.filename.as_deref().is_some_and(|n| !n.is_empty()))
            .collect();

        (
            channel_id,
            body_field.unwrap_or_default(),
            priority,
            nonce_field,
            target_agent,
            targets,
            files,
            is_design,
            parse_reply_field(reply_field.as_deref()),
            questions_field,
        )
    } else {
        // JSON path: preserve the original behaviour exactly. A malformed body
        // is a 400 (the old `Json` extractor rejected with a 4xx too).
        let input: SendMessageInput =
            serde_json::from_slice(&raw_body).map_err(|_| StatusCode::BAD_REQUEST)?;
        thread_root_in = input.thread_root;
        also_send_in = input.also_send;
        one_off = input.one_off;
        (
            input.channel,
            input.body_markdown,
            input.priority,
            input.client_nonce,
            input.target_agent,
            input.targets,
            Vec::new(),
            input.is_design,
            input.reply_to,
            input.questions.map(|value| value.to_string()),
        )
    };

    // #644: the question set is validated BEFORE any other work — a set the UI
    // could not render must be refused, not stored and shipped.
    let questions = match validated_questions(questions_raw) {
        Ok(questions) => questions,
        Err(response) => return Ok(response),
    };

    let body = body_markdown.trim();
    if body.chars().count() > MAX_BODY_CHARS {
        return Err(StatusCode::BAD_REQUEST);
    }
    // Body may be empty ONLY when at least one file is attached — a file-only
    // message is valid, an empty text-only message is not.
    if body.is_empty() && files.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }

    // Reject an oversized file BEFORE anything is written. The flow saves the
    // message first and then the files, so validating size up front is what lets
    // a too-large file "ignore the whole message" instead of persisting a
    // message whose attachment then fails to store.
    if let Some(oversized) = files.iter().find(|f| f.bytes.len() > MAX_ATTACHMENT_BYTES) {
        // Return the reason in the body so the client can show the user WHY the
        // send failed, rather than a bare status the UI can only render as
        // "something went wrong".
        let max_mb = MAX_ATTACHMENT_BYTES / (1024 * 1024);
        let name = oversized.filename.as_deref().unwrap_or("This file");
        let detail = format!("\"{name}\" is too large. The maximum attachment size is {max_mb} MB.");
        return Ok((StatusCode::PAYLOAD_TOO_LARGE, Json(json!({ "detail": detail }))).into_response());
    }

    let channel = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::ID.eq(channel_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;

    // The DESTINATION decides. `is_design` is derived from the channel this
    // message actually lands in — true exactly when that channel is the
    // project's design room (`is_design`, a property of the room, not of the
    // sender) — and it overrides whatever the client declared. A client that
    // sent a mismatched value is not rejected: the parameter is still accepted
    // (its value is discarded above), so the message simply goes where it was
    // addressed and the flag tells the truth about it.
    let is_design = channel.is_design;

    // Membership is the authorization boundary: you may only speak in rooms
    // you have joined. Checked BEFORE the idempotency lookup on purpose — the
    // nonce is scoped to (channel, nonce) and carries no sender, so replaying
    // a guessed nonce ahead of this gate would hand a non-member back the
    // contents of a message they are not allowed to read.
    //
    // Two membership concepts can authorize a post:
    //   1. An explicit channel-roster row (`TaskflowAgentChannelMember`) — the
    //      caller was added to this specific channel.
    //   2. For SHARED project rooms only (Project / Task / Incident), active
    //      membership of the channel's project. Project membership already
    //      grants READ access to a project's shared rooms via SP-A scoping, so
    //      it should grant POST access to those same rooms — otherwise a
    //      legitimate project member can see and read a room but not speak in
    //      it. DMs (`Direct`) are exempt: they stay private to their explicit
    //      roster, so a project member is NOT let into a DM they weren't added
    //      to.
    //
    // The roster row is not auto-created here (there is no unique_together on
    // (channel, user), so a concurrent auto-insert could duplicate the row).
    // The fallback authorizes the post; it does not join the roster.
    let sender_label = match TaskflowAgentChannelMember::objects()
        .filter(
            taskflow_agent_channel_member::CHANNEL.eq(channel.id)
                & taskflow_agent_channel_member::USER.eq(user_id),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    {
        Some(channel_member) => channel_member.display_name,
        None => {
            // No roster row. DMs are private to their explicit roster.
            if channel.kind.is_private() {
                return Err(StatusCode::FORBIDDEN);
            }
            // Shared project room: an active project member may post.
            let project_member = TaskflowProjectMember::objects()
                .filter(
                    taskflow_project_member::PROJECT.eq(channel.project.id())
                        & taskflow_project_member::USER.eq(user_id)
                        & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
                )
                .first()
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
                .ok_or(StatusCode::FORBIDDEN)?;
            project_member.display_name
        }
    };

    // #5918: an archived room is read-only (checked after membership, so it
    // tells a non-member nothing).
    if channel.archived {
        return Err(StatusCode::CONFLICT);
    }

    // #317: a reply must answer a message in this same channel. Checked
    // after membership, so a non-member cannot probe which ids a room holds.
    let reply_to = validate_reply_to(channel.id, reply_to).await?;
    // Chat threads: the root must be a root of THIS channel (same reason).
    let placement = crate::threads::placement(channel.id, thread_root_in, also_send_in).await?;

    // Idempotency: the same nonce in the same channel is the same message.
    // A retry after a dropped response must not double-post — and must not
    // re-store the files either, so we hand back the existing message with the
    // attachments it already owns.
    if let Some(nonce) = client_nonce.as_deref().filter(|n| !n.is_empty()) {
        let existing = TaskflowAgentMessage::objects()
            .filter(
                taskflow_agent_message::CHANNEL.eq(channel.id)
                    & taskflow_agent_message::CLIENT_NONCE.eq(nonce),
            )
            .first()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if let Some(row) = existing {
            let attachments = TaskflowMessageAttachment::objects()
                .filter(taskflow_message_attachment::MESSAGE.eq(row.id))
                .fetch()
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            return message_response(&row, &attachments);
        }
    }

    // #29: normalize the directed-target set. When `targets` was provided it is
    // authoritative: keep only well-formed `agent`/`user` entries, and derive the
    // back-compat `target_agent` from the first agent entry. An empty result (no
    // valid entries) stores NULL and broadcasts. When `targets` was NOT provided
    // at all, fall through to the legacy single `target_agent` from the tuple.
    let (targets_json, target_agent) = match targets {
        Some(list) => {
            let filtered: Vec<MessageTarget> = list
                .into_iter()
                .filter(|t| t.kind == "agent" || t.kind == "user")
                .collect();
            let derived_agent = filtered
                .iter()
                .find(|t| t.kind == "agent")
                .map(|t| t.id);
            let json = if filtered.is_empty() {
                None
            } else {
                serde_json::to_string(&filtered).ok()
            };
            (json, derived_agent)
        }
        None => (None, target_agent),
    };
    // Chat threads: a thread reply's targets are computed, never broadcast.
    let (targets_json, target_agent) = match placement.thread_root {
        None => (targets_json, target_agent),
        Some(root) => {
            let mut named: Vec<MessageTarget> = targets_json
                .as_deref()
                .and_then(|t| serde_json::from_str(t).ok())
                .unwrap_or_default();
            named.extend(crate::threads::mentions_in(body));
            let list = crate::threads::thread_targets(&channel, root, crate::threads::Sender::User(user_id), named).await?;
            let first_agent = list.iter().find(|t| t.kind == "agent").map(|t| t.id);
            (serde_json::to_string(&list).ok(), first_agent)
        }
    };

    // #1635: one-off ephemeral messages bypass DB storage entirely (never logged,
    // no row inserted, delivered directly via realtime to target agent(s)).
    if one_off {
        let project_id = channel.project.id();
        let now = chrono::Utc::now();
        let parsed_targets: Option<serde_json::Value> = targets_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok());
        let prio = priority.unwrap_or(TaskflowMessagePriority::Normal);
        let event = json!({
            "id": null,
            "one_off": true,
            "channel": channel.id,
            "project": project_id,
            "sender_kind": "user",
            "sender_user": user_id,
            "sender_agent": null,
            "sender_label": sender_label,
            "target_agent": target_agent,
            "targets": parsed_targets,
            "body_markdown": body,
            "priority": prio,
            "created_at": now,
        });
        umbral_realtime::Realtime::to_group(format!("project:{project_id}:messages"))
            .send("one_off", &event)
            .await;
        return Ok(Json(json!({
            "id": null,
            "one_off": true,
            "persisted": false,
            "delivered": true,
            "channel": channel.id,
            "project": project_id,
            "sender_kind": "user",
            "sender_user": user_id,
            "sender_agent": null,
            "sender_label": sender_label,
            "target_agent": target_agent,
            "targets": parsed_targets,
            "priority": prio,
            "created_at": now,
        }))
        .into_response());
    }

    // #1635: redact secrets before storing normal chat messages.
    let (body_stored, _redacted_count) = crate::secrets::redact_secrets(body);

    // Every identity-bearing field below is derived, never accepted: `project`
    // and `task` from the channel, the sender trio from the authenticated
    // caller's own membership row.
    let message = TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            thread_root: placement.thread_root,
            in_channel: placement.in_channel,
            id: 0,
            project: channel.project.clone(),
            channel: ForeignKey::new(channel.id),
            task: channel.task.clone(),
            sender_kind: TaskflowChannelMemberKind::User,
            sender_user: Some(ForeignKey::new(user_id)),
            sender_agent: None,
            target_agent: target_agent.map(ForeignKey::new),
            targets: targets_json,
            sender_label,
            body_markdown: body_stored,
            priority: priority.unwrap_or(TaskflowMessagePriority::Normal),
            is_design,
            client_nonce: client_nonce.clone(),
            edited_at: None,
            reply_to,
            // #644: the validated question set (None for an ordinary message).
            questions,
            created_at: None,
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // Store each uploaded file through the ambient backend and record a
    // `TaskflowMessageAttachment` row. The `project` is denormalized from the
    // channel (never accepted from the client), matching the message itself.
    let mut attachments = Vec::with_capacity(files.len());
    if !files.is_empty() {
        let Some(storage) = storage_opt() else {
            return Ok(storage_unavailable_response());
        };
        for part in files {
            let filename = part
                .filename
                .as_deref()
                .filter(|n| !n.is_empty())
                .unwrap_or("upload")
                .to_string();
            let content_type = part
                .content_type
                .clone()
                .unwrap_or_else(|| "application/octet-stream".to_string());
            let stored = storage
                .store(&filename, &content_type, &part.bytes)
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            let attachment = TaskflowMessageAttachment::objects()
                .create(TaskflowMessageAttachment {
                    id: 0,
                    message: ForeignKey::new(message.id),
                    project: channel.project.clone(),
                    // Denormalized from the message so the REST scope can filter
                    // on it — attachments follow their channel's visibility.
                    channel: Some(message.channel.clone()),
                    file: FileField::from(stored.key),
                    name: filename,
                    content_type,
                    size_bytes: stored.size as i64,
                    created_at: None,
                })
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            attachments.push(attachment);
        }
    }

    message_response(&message, &attachments)
}

/// The role stamped on a roster row minted through this endpoint. The channel
/// roster carries its own `role` string independent of the project role — a
/// person's standing in a channel is "member" regardless of whether they are a
/// developer or a viewer of the project. Kept deliberately constant so the value
/// is predictable and this endpoint never leaks a project's role hierarchy into
/// the channel roster.
const CHANNEL_ROLE_MEMBER: &str = "member";

/// One roster entry a client may ask for at creation. Exactly one of `user` or
/// `agent` is meaningful, selected by `kind`; the other is ignored.
#[derive(Debug, Deserialize)]
pub struct CreateChannelMemberInput {
    pub kind: String,
    #[serde(default)]
    pub user: Option<i64>,
    #[serde(default)]
    pub agent: Option<i64>,
}

/// The body of `POST /api/taskflow/messages/{message}/edit`. Only the new
/// body — everything else about a message is immutable after send: the sender
/// trio is identity, the channel/project are scope, and priority/targets keep
/// meaning what the sender meant at send time.
#[derive(Debug, Deserialize)]
pub struct EditMessageInput {
    pub body_markdown: String,
}

/// `POST /api/taskflow/messages/{message}/edit` (human-authed) — edit your OWN
/// message's body.
///
/// A trusted endpoint for the same reason `send_message` is: auto-REST update
/// on `taskflow_agent_message` would let any project member rewrite anyone's
/// words under their name. Here the gate is authorship, which is stricter than
/// channel membership — being allowed to READ a room does not make its history
/// yours to revise. Not-yours answers 404, not 403: a 403 would confirm the id
/// exists, handing any authenticated caller an oracle over other projects' DM
/// ids. The UI only offers Edit on the caller's own bubbles, so nobody
/// legitimate ever sees this 404.
///
/// Sets `edited_at`, and the save fans out an `updated` realtime event: the
/// frontend reconciles the row in place, and the MCP redelivers the message to
/// agent panes as an update so agents proceed from the revised content.
pub async fn edit_message(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(message_id): Path<i64>,
    Json(input): Json<EditMessageInput>,
) -> Result<Response, StatusCode> {
    let mut message = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::ID.eq(message_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;

    // Authorship, not membership: only the author may edit, and only a HUMAN
    // author through this endpoint (an agent message's author is not this
    // caller by construction).
    if message.sender_kind != TaskflowChannelMemberKind::User
        || message.sender_user.as_ref().map(ForeignKey::id) != Some(user_id)
    {
        return Err(StatusCode::NOT_FOUND);
    }

    let body = input.body_markdown.trim();
    if body.chars().count() > MAX_BODY_CHARS {
        return Err(StatusCode::BAD_REQUEST);
    }
    // Same rule as send: an empty body is valid only if files carry the
    // message. Attachments are immutable here, so check what the row owns.
    if body.is_empty() {
        let has_files = TaskflowMessageAttachment::objects()
            .filter(taskflow_message_attachment::MESSAGE.eq(message.id))
            .first()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .is_some();
        if !has_files {
            return Err(StatusCode::BAD_REQUEST);
        }
    }

    // A no-op edit is returned as-is rather than stamped: "(edited)" is a
    // claim the words changed, and a cancelled edit dialog must not make it.
    if body == message.body_markdown {
        let attachments = TaskflowMessageAttachment::objects()
            .filter(taskflow_message_attachment::MESSAGE.eq(message.id))
            .fetch()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        return message_response(&message, &attachments);
    }

    message.body_markdown = body.to_string();
    message.edited_at = Some(chrono::Utc::now());
    let message = TaskflowAgentMessage::objects()
        .save(message)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let attachments = TaskflowMessageAttachment::objects()
        .filter(taskflow_message_attachment::MESSAGE.eq(message.id))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    message_response(&message, &attachments)
}

/// The channel to create. Identity is NOT a body field: the creator comes from
/// the token, and `project` is validated against the caller's own memberships
/// rather than trusted.
#[derive(Debug, Deserialize)]
pub struct CreateChannelInput {
    pub project: i64,
    pub kind: TaskflowChannelKind,
    pub title: String,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub task: Option<i64>,
    #[serde(default)]
    pub members: Vec<CreateChannelMemberInput>,
}

/// `POST /api/taskflow/channels` — create a channel and its roster atomically.
///
/// Channel creation moved here for the same reason project creation did: a
/// channel row is meaningless without its membership, and creating the two in
/// separate client calls produced both an orphan-channel bug and a privilege
/// hole. `visible_channel_ids` decides DM access by READING the roster, so a
/// client-writable roster let anyone opt into any DM.
///
/// The caller is always added. That is not a convenience — it is what makes a
/// DM bootstrappable at all: `add_channel_member` requires an existing roster
/// row for Direct channels, which a brand-new DM has nobody to supply.
pub async fn create_channel(
    RequireAuth(caller_id): RequireAuth<i64>,
    Json(input): Json<CreateChannelInput>,
) -> Result<Response, StatusCode> {
    let title = input.title.trim().to_string();
    if title.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }

    // Caller gate: an active member of THIS project. Read from the table, never
    // trusted from the request.
    let caller_membership = TaskflowProjectMember::objects()
        .filter(
            taskflow_project_member::PROJECT.eq(input.project)
                & taskflow_project_member::USER.eq(caller_id)
                & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::FORBIDDEN)?;

    // Resolve every requested member BEFORE opening the transaction, so a bad
    // target is a clean 400 rather than a rollback. Each resolved entry carries
    // the display name from the server's own records — never the client's.
    struct Resolved {
        kind: TaskflowChannelMemberKind,
        user: Option<i64>,
        agent: Option<i64>,
        display_name: String,
        role: String,
    }

    let mut resolved: Vec<Resolved> = vec![Resolved {
        kind: TaskflowChannelMemberKind::User,
        user: Some(caller_id),
        agent: None,
        display_name: caller_membership.display_name.clone(),
        role: CHANNEL_ROLE_MEMBER.to_string(),
    }];

    // Dedup by (kind, id) so a repeated target degrades to a silent skip rather
    // than a unique-index violation deep in the transaction. The caller is
    // seeded here for the same reason the loop below skips `user_id ==
    // caller_id` — both are "already rostered" checks, just against different
    // sources.
    let mut seen: HashSet<(bool, i64)> = HashSet::new();
    seen.insert((false, caller_id));

    for wanted in &input.members {
        match wanted.kind.as_str() {
            "user" => {
                let Some(user_id) = wanted.user else {
                    return Err(StatusCode::BAD_REQUEST);
                };
                if user_id == caller_id {
                    continue; // already rostered as the creator
                }
                if !seen.insert((false, user_id)) {
                    continue; // already resolved this user from an earlier entry
                }
                let Some(member) = TaskflowProjectMember::objects()
                    .filter(
                        taskflow_project_member::PROJECT.eq(input.project)
                            & taskflow_project_member::USER.eq(user_id)
                            & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
                    )
                    .first()
                    .await
                    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
                else {
                    return Ok(not_a_project_member_response());
                };
                resolved.push(Resolved {
                    kind: TaskflowChannelMemberKind::User,
                    user: Some(user_id),
                    agent: None,
                    display_name: member.display_name.clone(),
                    role: CHANNEL_ROLE_MEMBER.to_string(),
                });
            }
            "agent" => {
                let Some(agent_id) = wanted.agent else {
                    return Err(StatusCode::BAD_REQUEST);
                };
                if !seen.insert((true, agent_id)) {
                    continue; // already resolved this agent from an earlier entry
                }
                let Some(agent) = TaskflowAgent::objects()
                    .filter(taskflow_agent::ID.eq(agent_id))
                    .first()
                    .await
                    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
                else {
                    return Err(StatusCode::BAD_REQUEST);
                };
                // An agent is pinned to one project by its credential; rostering
                // a foreign agent would hand it another project's traffic.
                if agent.project.id() != input.project {
                    return Err(StatusCode::BAD_REQUEST);
                }
                resolved.push(Resolved {
                    kind: TaskflowChannelMemberKind::Agent,
                    user: None,
                    agent: Some(agent_id),
                    display_name: agent.display_name.clone(),
                    role: "agent".to_string(),
                });
            }
            _ => return Err(StatusCode::BAD_REQUEST),
        }
    }

    // #42: a DM is unique per participant set. If a Direct channel with EXACTLY
    // this roster already exists, return it instead of minting a duplicate — this
    // is what makes "text them" idempotent, and it is race-safe on the server
    // rather than trusting the client to look first. `seen` is the full member
    // set (caller + resolved others), keyed (is_agent, id).
    // The guard is held to the end of the request, across the create below.
    let _minting = if input.kind == TaskflowChannelKind::Direct {
        Some(crate::agent_rooms::direct_mint_guard().await)
    } else {
        None
    };
    if input.kind == TaskflowChannelKind::Direct {
        let existing = crate::agent_rooms::find_direct(input.project, &seen)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if let Some(candidate) = existing {
            return Ok((
                StatusCode::OK,
                Json(channel_json_with_members(&candidate).await?),
            )
                .into_response());
        }
    }

    // The design room is NOT a separate kind — it is a `Project`-kind room
    // MARKED `is_design`, and it is created together with the public room by
    // `ensure_project_rooms` (below). There is deliberately no
    // "kind = design" request: a client selects the design room by the marker,
    // read off the channel list, so nothing here has to guess.

    // One public room per project. The room a `kind = project` request means is
    // the one MARKED `is_public` — get-or-create, exactly as before, but by
    // property rather than by kind or by "the earliest channel that is not a
    // DM". That matters once a project may hold a design room and any number of
    // user rooms: a kind/order lookup would return one of those and the caller
    // could not tell. The caller is ensured onto the roster so they can actually
    // see the room they asked for, and a project that has NO rooms gets BOTH
    // (the invariant is "both or neither", so the request that creates one
    // creates the other too — this is the human path for a project with no
    // agents, and the design room has to exist for the design page to find it).
    if input.kind == TaskflowChannelKind::Project {
        let existing = find_public_room(input.project).await?;
        let (room, _design) = ensure_project_rooms(input.project).await?;
        ensure_user_channel_row(
            input.project,
            room.id,
            caller_id,
            &caller_membership.display_name,
        )
        .await?;
        // A reused room answers 200; a room this request just created answers
        // 201, exactly as the pre-marker code did.
        let status = if existing.is_some() {
            StatusCode::OK
        } else {
            StatusCode::CREATED
        };
        return Ok((
            status,
            Json(channel_json_with_members(&room).await?),
        )
            .into_response());
    }

    // Resolve the task link against THIS project before the transaction opens,
    // same rule `scoped_task_link` enforces for activity ingest: a foreign
    // project's task id is dropped rather than trusted verbatim.
    let task = scoped_task_link(input.task, input.project).await?;

    let project_id = input.project;
    let kind = input.kind;
    let topic = input.topic.clone();

    // Atomic: the channel and every roster row land together or not at all. A
    // channel without its roster is invisible to its own creator and impossible
    // to join, which is exactly the orphan this replaces.
    let created = umbral::transaction(move |tx| {
        Box::pin(async move {
            let channel = TaskflowAgentChannel::objects()
                .on_tx(tx)
                .create(TaskflowAgentChannel {
                    id: 0,
                    project: ForeignKey::new(project_id),
                    title,
                    topic,
                    kind,
                    task: task.map(ForeignKey::new),
                    created_by_user: Some(ForeignKey::new(caller_id)),
                    created_by_agent: None,
                    archived: false,
                    // A room a client creates is an ordinary room: neither of the
                    // two project-wide markers. `kind = project` requests never
                    // reach here (they are answered by `ensure_project_rooms`
                    // above), so this is a DM, a #42 Group, a task or an incident
                    // room.
                    is_public: false,
                    is_design: false,
                    avatar: None,
                    created_at: None,
                })
                .await?;

            let mut rows = Vec::with_capacity(resolved.len());
            for entry in resolved {
                rows.push(
                    TaskflowAgentChannelMember::objects()
                        .on_tx(tx)
                        .create(TaskflowAgentChannelMember {
                            id: 0,
                            project: ForeignKey::new(project_id),
                            channel: ForeignKey::new(channel.id),
                            member_kind: entry.kind,
                            user: entry.user.map(ForeignKey::new),
                            agent: entry.agent.map(ForeignKey::new),
                            display_name: entry.display_name,
                            role: entry.role,
                            joined_at: None,
                        })
                        .await?,
                );
            }
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>((channel, rows))
        })
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let (channel, members) = created;
    let mut value =
        serde_json::to_value(&channel).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if let serde_json::Value::Object(map) = &mut value {
        map.insert("members".to_string(), json!(members));
    }
    Ok((StatusCode::CREATED, Json(value)).into_response())
}

/// The only field a client may assert: who to add, exactly one of a person
/// (`user`) or an agent of the room's project (`agent`, #5932). The channel
/// comes from the PATH and the caller's identity from the auth token, so
/// there is nothing to forge.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AddChannelMemberInput {
    #[serde(default)]
    pub user: Option<i64>,
    #[serde(default)]
    pub agent: Option<i64>,
}

/// The 400 body for "the target isn't a project member", shaped like auto-REST's
/// field-error envelope (`code` + a per-field message array) so the frontend can
/// render it inline against the `user` input exactly as it would any validation
/// rejection.
fn not_a_project_member_response() -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({
            "code": "not_a_project_member",
            "user": ["That user is not an active member of this project."],
        })),
    )
        .into_response()
}

/// `POST /api/taskflow/channels/{channel}/members`
///
/// Explicitly add a person to a channel's roster (`TaskflowAgentChannelMember`).
/// Channel rosters were previously only ever created client-side when a channel
/// was first made, so a project member who joined later was on no channel's
/// roster and there was no way to put them on one. This is that missing write
/// path — needed for the member list and required for DMs.
///
/// AUTHORIZATION mirrors `send_message`'s membership logic:
///   * The CALLER must be an ACTIVE `TaskflowProjectMember` of the channel's
///     project (else 403). Active project membership already grants read/post
///     access to a project's shared rooms, so it also authorizes managing their
///     rosters.
///   * ADDITIONALLY, for a `Direct` channel the caller must ALSO already be on
///     that channel's roster (else 403): a DM stays private to its explicit
///     roster, so only someone already in the DM may pull another person in.
///     Shared rooms (Project / Task / Incident) need only active project
///     membership.
///
/// The TARGET must be an ACTIVE `TaskflowProjectMember` of the same project —
/// you cannot add someone who isn't in the project (400, field-error body).
///
/// IDEMPOTENT: the `(channel, user)` unique index makes a roster row unique per
/// person; if one already exists this returns it (200) rather than inserting a
/// duplicate. A fresh add returns the created row (201).
pub async fn add_channel_member(
    RequireAuth(caller_id): RequireAuth<i64>,
    Path(channel_id): Path<i64>,
    Json(input): Json<AddChannelMemberInput>,
) -> Result<Response, StatusCode> {
    let channel = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::ID.eq(channel_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;

    let project_id = channel.project.id();

    // Caller gate: an active project member of THIS project. Read from the table,
    // never trusted from the request. Absent → 403.
    let caller_member = TaskflowProjectMember::objects()
        .filter(
            taskflow_project_member::PROJECT.eq(project_id)
                & taskflow_project_member::USER.eq(caller_id)
                & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::FORBIDDEN)?;

    // Private carve-out: a DM or a #42 Group stays private to its explicit
    // roster, so the caller must already be ON that roster to add anyone.
    // Active project membership is not enough (else anyone could add
    // themselves and read the room). A Group's owner/admin may also manage
    // its roster; a DM's never.
    if channel.kind.is_private() {
        let on_roster = TaskflowAgentChannelMember::objects()
            .filter(
                taskflow_agent_channel_member::CHANNEL.eq(channel.id)
                    & taskflow_agent_channel_member::USER.eq(caller_id),
            )
            .first()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .is_some();
        let manager = channel.kind == TaskflowChannelKind::Group
            && matches!(caller_member.role, TaskflowProjectRole::Owner | TaskflowProjectRole::Admin);
        if !on_roster && !manager {
            return Err(StatusCode::FORBIDDEN);
        }
    }

    // #5932: an archived room is read-only.
    if channel.archived {
        return Err(StatusCode::CONFLICT);
    }

    let target_user = match (input.user, input.agent) {
        (Some(u), None) => u,
        (None, Some(agent_id)) => return add_agent_member(&channel, agent_id).await,
        _ => return Err(StatusCode::BAD_REQUEST),
    };

    // Target gate: the person being added must be an active project member too —
    // you cannot add an outsider. A clear field error the frontend can render
    // inline, not a bare 400.
    let target_member = match TaskflowProjectMember::objects()
        .filter(
            taskflow_project_member::PROJECT.eq(project_id)
                & taskflow_project_member::USER.eq(target_user)
                & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    {
        Some(member) => member,
        None => return Ok(not_a_project_member_response()),
    };

    // Idempotent: the roster row is unique per (channel, user). If it already
    // exists, hand it back (200) rather than inserting a duplicate — the same
    // guarantee the DB's unique index enforces, surfaced as a clean 200.
    if let Some(existing) = TaskflowAgentChannelMember::objects()
        .filter(
            taskflow_agent_channel_member::CHANNEL.eq(channel.id)
                & taskflow_agent_channel_member::USER.eq(target_user),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    {
        return Ok((StatusCode::OK, Json(existing)).into_response());
    }

    // Every identity-bearing field is derived, never accepted: `project` from the
    // channel, the display name from the target's own project membership, the
    // member kind fixed to `User` (agents are out of scope for this endpoint).
    let created = TaskflowAgentChannelMember::objects()
        .create(TaskflowAgentChannelMember {
            id: 0,
            project: ForeignKey::new(project_id),
            channel: ForeignKey::new(channel.id),
            member_kind: TaskflowChannelMemberKind::User,
            user: Some(ForeignKey::new(target_user)),
            agent: None,
            display_name: target_member.display_name.clone(),
            role: CHANNEL_ROLE_MEMBER.to_string(),
            joined_at: None,
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    Ok((StatusCode::CREATED, Json(created)).into_response())
}

/// #5932: add an agent of the room's project (not revoked) to its roster.
/// Idempotent like the person path. The caller gates already ran.
async fn add_agent_member(channel: &TaskflowAgentChannel, agent_id: i64) -> Result<Response, StatusCode> {
    let agent = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id) & taskflow_agent::PROJECT.eq(channel.project.id()))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .filter(|a| a.status != TaskflowAgentStatus::Revoked);
    let Some(agent) = agent else {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({ "code": "invalid", "agent": ["That agent isn't active in this project."] })),
        )
            .into_response());
    };
    if let Some(existing) = TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::CHANNEL.eq(channel.id) & taskflow_agent_channel_member::AGENT.eq(agent.id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    {
        return Ok((StatusCode::OK, Json(existing)).into_response());
    }
    let created = TaskflowAgentChannelMember::objects()
        .create(TaskflowAgentChannelMember {
            id: 0,
            project: ForeignKey::new(channel.project.id()),
            channel: ForeignKey::new(channel.id),
            member_kind: TaskflowChannelMemberKind::Agent,
            user: None,
            agent: Some(ForeignKey::new(agent.id)),
            display_name: agent.display_name.clone(),
            role: CHANNEL_ROLE_MEMBER.to_string(),
            joined_at: None,
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok((StatusCode::CREATED, Json(created)).into_response())
}

// ---------------------------------------------------------------------------
// Agent identity: mint a stable, credentialed agent (human-authed) and let an
// agent authenticate as itself to send messages (agent-authed).
// ---------------------------------------------------------------------------

/// A stable, URL-safe slug: ASCII alphanumerics pass through lowercased, every
/// other character becomes `-`. Deterministic so the same display name always
/// produces the same `identifier`, which is what lets re-linking a profile reuse
/// the same `TaskflowAgent` (and its history) rather than mint a new one.
fn slug(input: &str) -> String {
    input
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect()
}

/// The body of `POST /api/taskflow/agents/link`. `project`, `display_name`, and
/// `profile` are required; the rest are optional metadata copied onto the agent.
/// The caller cannot assert any credential/agent identity field — the key, the
/// hash, the `identifier`, and the `linked_by` are all derived server-side.
#[derive(Debug, Deserialize)]
pub struct LinkAgentInput {
    pub project: i64,
    pub display_name: String,
    pub profile: String,
    #[serde(default)]
    pub project_root: Option<String>,
    #[serde(default)]
    pub runtime: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    /// #615: optional role instructions. Applied ONLY when this call creates
    /// the agent. A re-link of an existing identity (open to any active member)
    /// ignores them and answers `instructions_applied: false`; the caller then
    /// uses the manager-gated PUT. Otherwise a re-link would bypass that rule.
    #[serde(default)]
    pub instructions_markdown: Option<String>,
    /// #605: capabilities the new KEY should carry (see `crate::scopes`). An
    /// empty/absent list mints an ordinary key. Anything outside the allowlist
    /// is a 400 — never silently dropped. Attaching a NON-empty list requires
    /// the caller to be an owner/admin of the project, because a scope is
    /// authority over the project's agents rather than ordinary membership.
    #[serde(default)]
    pub scopes: Option<Vec<String>>,
    /// #700: default-on capabilities to SWITCH OFF for this key (see
    /// `crate::scopes`). Absent/empty = every default stays on. Same
    /// owner/admin rule as `scopes` — resting a capability is authority too.
    #[serde(default)]
    pub denied_scopes: Option<Vec<String>>,
    /// #1078: which CLI this identity usually runs under (display only).
    #[serde(default)]
    pub provider: Option<String>,
    /// #1078: free-text model label (display only).
    #[serde(default)]
    pub model: Option<String>,
}

/// `POST /api/taskflow/agents/link` (human-authed) — mint an agent identity.
///
/// Creates (or reuses, by a stable computed `identifier`) a `TaskflowAgent` and
/// ALWAYS mints a fresh `TaskflowAgentCredential` for it, returning the raw
/// `tfk_…` key EXACTLY ONCE. The credential stores only the non-secret
/// `key_prefix` and `sha256(raw_key)` — the raw key is never persisted and
/// cannot be recovered, so the response is the single opportunity to capture it.
///
/// AUTHORIZATION: `RequireAuth<i64>` authenticates the human caller, who must be
/// an ACTIVE member of `project` (else 403) — you can only link an agent into a
/// project you belong to. The agent + credential land together in one
/// transaction so a failure never leaves an agent without a key or vice versa.
///
/// #605: a NON-empty `scopes` list raises the gate to owner/admin — a scope is
/// authority over the project's agents, which ordinary membership does not
/// carry. This is the ONLY way a scope ever reaches a credential: the
/// agent-authed mint (`create_agent_as_agent`) accepts none, so authority flows
/// humans → agents and never agent → agent. An unrecognized scope is a 400
/// naming it, before anything is written.
pub async fn link_agent(
    RequireAuth(user_id): RequireAuth<i64>,
    Json(input): Json<LinkAgentInput>,
) -> Result<Response, StatusCode> {
    let display_name = input.display_name.trim().to_string();
    let profile = input.profile.trim().to_string();
    if display_name.is_empty() || profile.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }

    let project_id = input.project;

    // Caller gate: an ACTIVE project member of THIS project, read from the table,
    // never trusted from the request. Absent → 403. Mirrors `send_message`.
    let caller_member = TaskflowProjectMember::objects()
        .filter(
            taskflow_project_member::PROJECT.eq(project_id)
                & taskflow_project_member::USER.eq(user_id)
                & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::FORBIDDEN)?;

    // #605: validate first, then gate. An unknown scope is refused whoever asks
    // (a 400 that NAMES it — silently dropping it would mint a key weaker than
    // the caller asked for, and the response would not say so); a KNOWN one is
    // refused to anyone below owner/admin. Both refusals happen before the
    // transaction, so a refused scope never leaves an agent or a credential.
    let scopes = match crate::scopes::normalize_scopes(&input.scopes.unwrap_or_default()) {
        Ok(scopes) => scopes,
        Err(offending) => {
            return Ok((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "unknown_scope", "scope": offending })),
            )
                .into_response());
        }
    };
    let denied_scopes = match crate::scopes::normalize_denied(&input.denied_scopes.unwrap_or_default()) {
        Ok(denied) => denied,
        Err(offending) => {
            return Ok((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "unknown_capability", "capability": offending })),
            )
                .into_response());
        }
    };
    let (provider, model) = match labels_from_input(input.provider.as_deref(), input.model.as_deref()) {
        Ok(labels) => labels,
        Err(response) => return Ok(response),
    };
    if (scopes.is_some() || denied_scopes.is_some())
        && !matches!(
            caller_member.role,
            TaskflowProjectRole::Owner | TaskflowProjectRole::Admin
        )
    {
        return Err(StatusCode::FORBIDDEN);
    }

    // A human-readable label for who linked the agent. Prefer the caller's
    // project-member display name; fall back to their account username.
    let linked_user_label = if caller_member.display_name.trim().is_empty() {
        AuthUser::objects()
            .filter(auth_user::ID.eq(user_id))
            .first()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .map(|u| u.username)
            .unwrap_or_default()
    } else {
        caller_member.display_name.clone()
    };

    mint_agent_core(AgentMintSpec {
        project_id,
        display_name,
        profile,
        project_root: input.project_root,
        runtime: input.runtime,
        version: input.version,
        instructions_markdown: input.instructions_markdown,
        scopes,
        denied_scopes,
        issued_by: Some(user_id),
        created_by_label: Some(linked_user_label),
        provider,
        model,
        start_command: None,
    })
    .await
}

/// #1078: validate the optional provider / model labels of a link or PATCH.
/// `Err` is the ready-made 400 naming the refused field and value.
fn labels_from_input(
    provider: Option<&str>,
    model: Option<&str>,
) -> Result<(Option<String>, Option<String>), Response> {
    let provider = crate::providers::normalize_provider(provider.unwrap_or("")).map_err(|value| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "unknown_provider", "provider": value, "allowed": crate::providers::PROVIDERS })),
        )
            .into_response()
    })?;
    let model = crate::providers::normalize_model(model.unwrap_or("")).map_err(|value| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_model", "model": value })),
        )
            .into_response()
    })?;
    Ok((provider, model))
}

/// Everything either mint path fixes BEFORE the shared core runs: whose agent
/// this is, what the key carries, and who gets the credit. Built by the human
/// path ([`link_agent`]) and the agent path ([`create_agent_as_agent`]) so the
/// identity rules — the stable `identifier`, the one-time raw key, the
/// `linked_user_label` semantics — exist exactly once.
struct AgentMintSpec {
    project_id: i64,
    display_name: String,
    profile: String,
    project_root: Option<String>,
    runtime: Option<String>,
    version: Option<String>,
    instructions_markdown: Option<String>,
    /// Canonical JSON from `scopes::normalize_scopes`, or `None` for an
    /// ordinary key. Never assembled by hand.
    scopes: Option<String>,
    /// #700: canonical JSON from `scopes::normalize_denied` — the default-on
    /// capabilities this key may NOT use. `None` = nothing denied.
    denied_scopes: Option<String>,
    /// The human who issued the key — `None` when an agent minted it, since
    /// there is no human behind that call; `created_by_label` then names the
    /// agent, which is what the "linked by …" line in the dashboard shows.
    issued_by: Option<i64>,
    created_by_label: Option<String>,
    /// #1078: canonical provider id (`providers::normalize_provider`) and model
    /// label. Applied only when this call CREATES the agent; a re-link keeps
    /// what the identity already has (edit it through the PATCH instead).
    provider: Option<String>,
    model: Option<String>,
    /// #1088/#932: saved start command, applied only when this call CREATES
    /// the agent (like provider/model above).
    start_command: Option<String>,
}

/// The shared body of both mint paths — see [`link_agent`] for the contract.
async fn mint_agent_core(spec: AgentMintSpec) -> Result<Response, StatusCode> {
    let AgentMintSpec {
        project_id,
        display_name,
        profile,
        project_root,
        runtime,
        version,
        instructions_markdown,
        scopes,
        denied_scopes,
        issued_by,
        created_by_label,
        provider,
        model,
        start_command,
    } = spec;

    // Stable identity: the same (project, display_name, profile) always maps to
    // the same `identifier`, so re-linking reuses the agent id + history.
    let identifier = format!("agent:{project_id}:{}:{}", slug(&display_name), profile);

    // Key material. The prefix is a non-secret, UNIQUE lookup handle; the secret
    // is a full uuid-v4 (CSPRNG-backed). We store the prefix + sha256(raw) only.
    let (key_prefix, raw_key, key_hash) = crate::keys::new_key();
    let credential_name = format!("{profile} key");

    // Reuse an existing agent with this identifier, else create it. The lookup is
    // outside the transaction (a read); the create-if-missing + credential mint
    // are inside it so the two rows land together.
    let existing_agent = TaskflowAgent::objects()
        .filter(taskflow_agent::IDENTIFIER.eq(identifier.as_str()))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // #1136 review: re-linking an EXISTING identity is a takeover unless the
    // caller may manage that agent. Its display name and profile are visible
    // to every member, so "same name + profile" proves nothing. A human needs
    // `may_drive_agent` (owner/admin, or its linked human); an agent may never
    // re-key another identity (`agents:manage` is for NEW agents).
    if let Some(agent) = &existing_agent {
        let allowed = match issued_by {
            Some(user) => may_drive_agent(user, agent).await?,
            None => false,
        };
        if !allowed {
            let (status, code, detail) = if issued_by.is_some() {
                (
                    StatusCode::FORBIDDEN,
                    "not_allowed_to_relink",
                    "An agent with this name and profile already exists. Only the project's owners and admins, or the person who linked it, can issue it a new key.",
                )
            } else {
                (
                    StatusCode::CONFLICT,
                    "agent_exists",
                    "An agent with this name and profile already exists; pick another name or profile.",
                )
            };
            return Ok((status, Json(json!({ "error": code, "detail": detail, "agent_id": agent.id }))).into_response());
        }
    }

    // #1078 review: a NEW agent can't take a name another agent in the project
    // already has (a second "reviewer (codex)" would read as the real one).
    if existing_agent.is_none() {
        // A new agent's name must be fit to show and not already someone's
        // (#1078 review). A re-link keeps the name it already has.
        if let Err(why) = crate::profile::clean_name(&display_name) {
            return Ok((StatusCode::BAD_REQUEST, Json(json!({ "error": "invalid", "field": "display_name", "detail": why }))).into_response());
        }
        if crate::profile::name_taken(project_id, &display_name, None).await? {
            return Ok(crate::profile::name_taken_response());
        }
    }

    let tx_display_name = display_name.clone();
    let tx_identifier = identifier.clone();
    let instructions = normalize_markdown(instructions_markdown);
    let tx_instructions = instructions.clone();
    let tx_scopes = scopes.clone();
    let tx_denied = denied_scopes.clone();
    let tx_provider = provider.clone();
    let tx_model = model.clone();

    let result = umbral::transaction(move |tx| {
        Box::pin(async move {
            // Re-link = rotation: one at a time per agent, old keys revoked,
            // and its policy carried unless an owner/admin set one explicitly.
            let mut tx_scopes = tx_scopes;
            let mut tx_denied = tx_denied;
            let mut revoked = 0u64;
            if let Some(agent) = &existing_agent {
                let locked = TaskflowAgent::objects()
                    .filter(taskflow_agent::ID.eq(agent.id))
                    .for_update_skip_locked()
                    .on_tx(tx)
                    .first()
                    .await?;
                if locked.is_none() {
                    return Err::<_, Box<dyn std::error::Error + Send + Sync>>(crate::keys::ROTATION_BUSY.into());
                }
                // Each half separately: an owner who sends `scopes` alone
                // keeps the earlier denials (review nit). Changing denials is
                // the scopes PATCH's job.
                if tx_scopes.is_none() || tx_denied.is_none() {
                    if let Some(newest) = crate::keys::newest_credential_on(tx, agent.id).await? {
                        if tx_scopes.is_none() {
                            tx_scopes = newest.scopes;
                        }
                        if tx_denied.is_none() {
                            tx_denied = newest.denied_scopes;
                        }
                    }
                }
                revoked = crate::keys::revoke_active_on(tx, agent.id).await?;
            }
            let (agent, created) = match existing_agent {
                Some(agent) => (agent, false),
                None => {
                    let stamped = tx_instructions.as_ref().map(|_| chrono::Utc::now());
                    let agent = TaskflowAgent::objects()
                        .on_tx(tx)
                        .create(TaskflowAgent {
                            id: 0,
                            project: ForeignKey::new(project_id),
                            display_name: tx_display_name.clone(),
                            identifier: tx_identifier.clone(),
                            fingerprint: None,
                            project_root: project_root.clone(),
                            taskflow_file_path: None,
                            runtime: runtime.clone(),
                            version: version.clone(),
                            status: TaskflowAgentStatus::Offline,
                            linked_by: issued_by.map(ForeignKey::new),
                            linked_user_label: created_by_label.clone(),
                            instructions_markdown: tx_instructions.clone(),
                            instructions_updated_at: stamped,
                            provider: tx_provider.clone(),
                            model: tx_model.clone(),
                            start_command: start_command.clone(),
                            last_seen_at: None,
                            created_at: None,
                        })
                        .await?;
                    (agent, true)
                }
            };

            TaskflowAgentCredential::objects()
                .on_tx(tx)
                .create(TaskflowAgentCredential {
                    id: 0,
                    project: ForeignKey::new(project_id),
                    agent: Some(ForeignKey::new(agent.id)),
                    issued_by: issued_by.map(ForeignKey::new),
                    name: credential_name.clone(),
                    key_prefix: key_prefix.clone(),
                    key_hash: key_hash.clone(),
                    status: TaskflowCredentialStatus::Active,
                    scopes: tx_scopes.clone(),
                    denied_scopes: tx_denied.clone(),
                    expires_at: None,
                    revoked_at: None,
                    created_at: None,
                })
                .await?;

            Ok::<_, Box<dyn std::error::Error + Send + Sync>>((agent.id, created, revoked, tx_scopes, tx_denied))
        })
    })
    .await;
    let (agent_id, created, revoked, scopes, denied_scopes) = match result {
        Ok(r) => r,
        Err(e) if e.to_string().contains(crate::keys::ROTATION_BUSY) => {
            return Ok((
                StatusCode::CONFLICT,
                Json(json!({ "error": "rotation_in_progress", "detail": "This agent's key is being changed right now; try again in a moment." })),
            )
                .into_response());
        }
        Err(e) => {
            tracing::error!(error = %e, "agent mint failed");
            return Err(StatusCode::INTERNAL_SERVER_ERROR);
        }
    };
    if !created {
        // Realtime for the revoked keys and the new one.
        if let Ok(rows) = TaskflowAgentCredential::objects().filter(crate::models::taskflow_agent_credential::AGENT.eq(agent_id)).fetch().await {
            for c in &rows {
                crate::emit::emit_post_save(c).await;
            }
        }
    }

    // Guarantee the agent has somewhere to talk (and somewhere reviews can be
    // reported back to) the moment it is linked. Best-effort: a failure here
    // must not lose the freshly-minted key, which is unrecoverable after this
    // response — the agent can still be rostered later.
    //
    // One call does the whole job, and it is deliberately the ONLY one here:
    // `ensure_project_rooms` owns both halves of the invariant — the rooms AND
    // their rosters, which it re-checks for every agent of the project on every
    // call. The agent being linked is an agent of the project by now (its row
    // landed above), so this call seats it in both rooms, whether they already
    // existed or were just created for it. A second, explicit roster write here
    // used to sit beside this and could not be told apart from it by any test —
    // which is what "redundant" looks like.
    if let Err(status) = ensure_project_rooms(project_id).await {
        tracing::warn!(
            project = project_id,
            agent = agent_id,
            status = status.as_u16(),
            "could not ensure the project's rooms on agent link; the agent can still be rostered later"
        );
    }

    // The raw key appears here and NOWHERE else. `taskflow_profile` is the block
    // the caller pastes into `.taskflow.json` under `profiles.<profile>`.
    // `scopes` echoes what the key actually carries (canonical, validated) so
    // the caller can show it without re-reading the credential row.
    Ok((
        StatusCode::OK,
        Json(json!({
            "agent_id": agent_id,
            "identifier": identifier,
            "display_name": display_name,
            "project": project_id,
            "profile": profile,
            "instructions_applied": created && instructions.is_some(),
            "relinked": !created,
            "revoked": revoked,
            // #1078: the labels this call stored — only a CREATE applies them; a
            // re-link keeps the identity's own (edit those through the PATCH).
            "provider": if created { provider.clone() } else { None },
            "model": if created { model.clone() } else { None },
            "scopes": crate::scopes::parse_scopes(scopes.as_deref()),
            "denied_scopes": crate::scopes::parse_denied(denied_scopes.as_deref()),
            "capabilities": crate::scopes::effective_capabilities(
                &crate::scopes::parse_scopes(scopes.as_deref()),
                &crate::scopes::parse_denied(denied_scopes.as_deref()),
            ),
            "key": raw_key,
            "taskflow_profile": {
                "agent_id": agent_id,
                "key": raw_key,
                "display_name": display_name,
            },
        })),
    )
        .into_response())
}

/// Load an agent that this caller may manage: it must exist AND belong to the
/// caller's own project. Cross-project and missing answer the same 404 — a key
/// must not be able to probe another project's agent ids.
async fn load_agent_in_project(
    agent_id: i64,
    project_id: i64,
) -> Result<TaskflowAgent, StatusCode> {
    let agent = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id) & taskflow_agent::PROJECT.eq(project_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;
    Ok(agent)
}

/// The body of `POST /api/taskflow/agents/agent/agents`. Same fields as
/// [`LinkAgentInput`] minus `project` (the caller's own, never a choice) and
/// minus `scopes` — see the handler.
#[derive(Debug, Deserialize)]
pub struct AgentCreateAgentInput {
    pub display_name: String,
    pub profile: String,
    #[serde(default)]
    pub project_root: Option<String>,
    #[serde(default)]
    pub runtime: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub instructions_markdown: Option<String>,
    /// #1078: display labels, same rules as on [`LinkAgentInput`].
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    /// #932: saved start command for the minted agent (`taskflow start` /
    /// `launch_agent` runs it). One line, at most 2000 chars.
    #[serde(default)]
    pub start_command: Option<String>,
}

/// `POST /api/taskflow/agents/agent/agents` (agent-authed) — #605: an agent that
/// holds `agents:manage` mints another agent, in ITS OWN project, with the same
/// one-time key semantics as [`link_agent`].
///
/// DELIBERATELY takes no `scopes` field. A scope is authority, and the only
/// authority over scopes is a human owner/admin — if an agent could pass one,
/// privilege would propagate agent → agent with no human in the loop, and the
/// "minted by owner/admin" rule would be decoration. So a key minted here is
/// always an ordinary one, whatever the caller holds.
///
/// There is no human behind the call, so `linked_by` stays null and
/// `linked_user_label` names the minting AGENT — which is what the dashboard's
/// "linked by …" line then shows, and why the project's owner/admin (who always
/// may manage any agent, see [`authorize_agent_manager`]) remains able to revoke
/// whatever this produced.
pub async fn create_agent_as_agent(
    RequireAgent(identity): RequireAgent,
    Json(input): Json<AgentCreateAgentInput>,
) -> Result<Response, CapabilityError> {
    identity.require(crate::scopes::AGENTS_MANAGE)?;

    let display_name = input.display_name.trim().to_string();
    let profile = input.profile.trim().to_string();
    if display_name.is_empty() || profile.is_empty() {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    let (provider, model) = match labels_from_input(input.provider.as_deref(), input.model.as_deref()) {
        Ok(labels) => labels,
        Err(response) => return Ok(response),
    };
    let start_command = match input.start_command {
        Some(raw) => {
            let v = raw.trim().to_string();
            if v.is_empty() {
                None
            } else if v.chars().count() > 2000 || v.chars().any(|c| c.is_control() && c != '\t') {
                return Err(StatusCode::BAD_REQUEST.into());
            } else {
                Some(v)
            }
        }
        None => None,
    };

    mint_agent_core(AgentMintSpec {
        project_id: identity.project_id,
        display_name,
        profile,
        project_root: input.project_root,
        runtime: input.runtime,
        version: input.version,
        instructions_markdown: input.instructions_markdown,
        scopes: None,
        // An agent-minted key carries no policy at all: neither a grant nor a
        // denial. Only a human owner/admin sets either.
        denied_scopes: None,
        issued_by: None,
        created_by_label: Some(identity.display_name.clone()),
        provider,
        model,
        start_command,
    })
    .await
    .map_err(Into::into)
}

/// `PUT /api/taskflow/agents/agent/agents/{agent}/instructions` (agent-authed) —
/// #605: an agent that holds `agents:manage` writes any agent's role
/// instructions in its own project. The body and the write are the human path's
/// verbatim ([`apply_agent_instructions`]); only the gate differs.
pub async fn set_agent_instructions_as_agent(
    RequireAgent(identity): RequireAgent,
    Path(agent_id): Path<i64>,
    Json(input): Json<SetInstructionsInput>,
) -> Result<Response, CapabilityError> {
    identity.require(crate::scopes::AGENTS_MANAGE)?;
    let agent = load_agent_in_project(agent_id, identity.project_id).await?;
    apply_agent_instructions(agent, input.markdown).await.map_err(Into::into)
}

/// `DELETE /api/taskflow/agents/agent/agents/{agent}` (agent-authed) — #605: an
/// agent that holds `agents:manage` revokes another agent's identity (its keys,
/// sessions and roster rows cascade away with it, exactly as on the human path).
///
/// REFUSES self-deletion with 403. Deleting the agent the CALLER is running as
/// revokes the very key making the request: the key dies at the end of the
/// request, mid-run, with no way back — a foot-gun whose only fix is a human
/// re-linking. A human's DELETE of its own orchestrator is unaffected; that is
/// the intended, recoverable route.
pub async fn delete_agent_as_agent(
    RequireAgent(identity): RequireAgent,
    Path(agent_id): Path<i64>,
) -> Result<Response, CapabilityError> {
    identity.require(crate::scopes::AGENTS_MANAGE)?;
    if agent_id == identity.agent_id {
        // A BODY, not a bare status: this 403 is not "you lack the scope" (the
        // caller just passed that gate) but "not this one" — and the caller's
        // remedy is different, so the MCP maps the two to different messages.
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "cannot_delete_self",
                "message": "An agent cannot revoke itself: that would kill the key making this call. Ask your human to delete this agent.",
            })),
        )
            .into_response());
    }
    let agent = load_agent_in_project(agent_id, identity.project_id).await?;
    // #1497: deleting another agent is destructive — a human decides first.
    if let Err((status, body)) =
        crate::approvals::require_approval(identity.agent_id, identity.project_id, "agent.delete", &format!("agent:{agent_id}")).await
    {
        return Ok((status, body).into_response());
    }
    delete_agent_row(agent.id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

/// The body of `POST /api/taskflow/agents/agent/messages`. Identical to the
/// human `SendMessageInput` — the difference is purely who is authenticated, not
/// what they may say. The sender identity is never a body field.
#[derive(Debug, Deserialize)]
pub struct AgentSendMessageInput {
    pub channel: i64,
    pub body_markdown: String,
    #[serde(default)]
    pub priority: Option<TaskflowMessagePriority>,
    #[serde(default)]
    pub client_nonce: Option<String>,
    /// Accepted for back-compat and then IGNORED: the design flag is derived
    /// server-side from the destination channel's kind (true only in the
    /// project's `Design` room). Kept in the body so an agent that still sends
    /// it — every currently-installed MCP does — is neither rejected nor able to
    /// place a message by declaring it.
    #[serde(default)]
    pub is_design: bool,
    /// #317: the id of the message this one replies to (same channel).
    #[serde(default)]
    pub reply_to: Option<i64>,
    /// #644: a structured question set (see `questions::validate`). JSON posts
    /// send an OBJECT; multipart carries the same JSON as a string field. The
    /// answers come back as an ordinary reply — nothing else is stored.
    #[serde(default)]
    pub questions: Option<serde_json::Value>,
    /// Chat threads: post as a reply in this root's thread (same channel).
    #[serde(default)]
    pub thread_root: Option<i64>,
    /// Chat threads: a thread reply that ALSO shows in the channel feed.
    #[serde(default)]
    pub also_send: bool,
    /// #1635: ephemeral one-off message — delivered directly to target agent(s)
    /// over realtime and never stored in the DB or logged.
    #[serde(default)]
    pub one_off: bool,
}

/// `POST /api/taskflow/agents/agent/messages` (agent-authed) — the trusted write
/// path for an agent to speak AS ITSELF.
///
/// Mirrors `send_message` exactly except for the sender: `RequireAgent` resolves
/// the credential to a stable `TaskflowAgent`, and every stored message stamps
/// `sender_kind = agent`, `sender_agent = <id>`, `sender_user = None`,
/// `sender_label = <display_name>`. Accepts JSON or multipart; multipart carries
/// file attachments, stored and returned exactly as on the human path.
///
/// MEMBERSHIP GATE (agent counterpart of the human one):
///   1. An explicit channel-roster row for this agent authorizes the post.
///   2. Otherwise, for SHARED project rooms (Project / Task / Incident) the
///      channel's project must equal the agent's project — agents are
///      project-scoped by their credential, so project scope grants posting to
///      that project's shared rooms. DMs (`Direct`) stay private to their
///      explicit roster.
pub async fn send_message_as_agent(
    RequireAgent(agent): RequireAgent,
    headers: HeaderMap,
    raw_body: Bytes,
) -> Result<Response, CapabilityError> {
    agent.require(crate::scopes::CHAT_SEND)?;
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();

    // Normalise both transports to the same logical input, exactly as the human
    // `send_message` does. JSON posts carry no file parts.
    //
    // The trailing `is_design` is the agent's DECLARATION, parsed and then
    // deliberately ignored: ruling 4 makes the flag derived from the destination
    // channel. Still parsed so the parameter stays ACCEPTED (Task 3 rewrites the
    // MCP text that describes it) — an agent that still sends it is neither
    // rejected nor obeyed.
    // Chat threads: captured beside the tuple (both transports set them).
    let mut thread_root_in: Option<i64> = None;
    let mut also_send_in = false;
    let mut one_off = false;
    let (
        channel_id,
        body_markdown,
        priority,
        client_nonce,
        files,
        _declared_is_design,
        reply_to,
        questions_raw,
    ): (
        i64,
        String,
        Option<TaskflowMessagePriority>,
        Option<String>,
        Vec<FilePart>,
        bool,
        Option<i64>,
        Option<String>,
    ) = if is_multipart(content_type) {
        let form = parse_multipart(content_type, raw_body)
            .await
            .map_err(|_| StatusCode::BAD_REQUEST)?;

        let mut channel_field: Option<String> = None;
        let mut body_field: Option<String> = None;
        let mut priority_field: Option<String> = None;
        let mut nonce_field: Option<String> = None;
        let mut is_design_field: Option<String> = None;
        let mut reply_field: Option<String> = None;
        let mut questions_field: Option<String> = None;
        for (name, value) in form.fields {
            match name.as_str() {
                "channel" => channel_field = Some(value),
                "body_markdown" => body_field = Some(value),
                "priority" => priority_field = Some(value),
                "client_nonce" => nonce_field = Some(value),
                "is_design" => is_design_field = Some(value),
                "reply_to" => reply_field = Some(value),
                // #644: the same JSON as the JSON transport's object field.
                "questions" => questions_field = Some(value),
                "thread_root" => thread_root_in = parse_reply_field(Some(value.as_str())),
                "also_send" => also_send_in = value.trim().eq_ignore_ascii_case("true"),
                "one_off" => one_off = value.trim().eq_ignore_ascii_case("true"),
                _ => {}
            }
        }

        let channel_id: i64 = channel_field
            .as_deref()
            .and_then(|s| s.trim().parse().ok())
            .ok_or(StatusCode::BAD_REQUEST)?;

        // An unrecognised priority is dropped, not rejected — the create below
        // defaults it to `Normal`, same as an absent JSON `priority`.
        let priority = priority_field
            .as_deref()
            .filter(|s| !s.is_empty())
            .and_then(|s| serde_json::from_value::<TaskflowMessagePriority>(json!(s)).ok());

        // The design flag as DECLARED by the client ("true", case-insensitive;
        // anything else false). Parsed so the field stays accepted, then
        // discarded — placement is decided by the destination channel.
        let is_design = is_design_field
            .as_deref()
            .map(|s| s.trim().eq_ignore_ascii_case("true"))
            .unwrap_or(false);

        // A "file part" is one that carried a filename; bodyless text parts are
        // fields, not attachments.
        let files: Vec<FilePart> = form
            .files
            .into_iter()
            .filter(|f| f.filename.as_deref().is_some_and(|n| !n.is_empty()))
            .collect();

        (
            channel_id,
            body_field.unwrap_or_default(),
            priority,
            nonce_field,
            files,
            is_design,
            parse_reply_field(reply_field.as_deref()),
            questions_field,
        )
    } else {
        let input: AgentSendMessageInput =
            serde_json::from_slice(&raw_body).map_err(|_| StatusCode::BAD_REQUEST)?;
        thread_root_in = input.thread_root;
        also_send_in = input.also_send;
        one_off = input.one_off;
        (
            input.channel,
            input.body_markdown,
            input.priority,
            input.client_nonce,
            Vec::new(),
            input.is_design,
            input.reply_to,
            input.questions.map(|value| value.to_string()),
        )
    };

    // #644: the question set is validated BEFORE any other work — a set the UI
    // could not render must be refused, not stored and shipped.
    let questions = match validated_questions(questions_raw) {
        Ok(questions) => questions,
        Err(response) => return Ok(response),
    };

    let body = body_markdown.trim();
    if body.chars().count() > MAX_BODY_CHARS {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    // Body may be empty ONLY when at least one file is attached — a file-only
    // message is valid, an empty text-only message is not.
    if body.is_empty() && files.is_empty() {
        return Err(StatusCode::BAD_REQUEST.into());
    }

    // Reject an oversized file BEFORE anything is written, so a too-large file
    // fails the whole message instead of persisting a message whose attachment
    // then fails to store.
    if let Some(oversized) = files.iter().find(|f| f.bytes.len() > MAX_ATTACHMENT_BYTES) {
        let max_mb = MAX_ATTACHMENT_BYTES / (1024 * 1024);
        let name = oversized.filename.as_deref().unwrap_or("This file");
        let detail = format!("\"{name}\" is too large. The maximum attachment size is {max_mb} MB.");
        return Ok((StatusCode::PAYLOAD_TOO_LARGE, Json(json!({ "detail": detail }))).into_response());
    }

    // The channel and the membership rule come from `posting` (#525): ONE
    // implementation, shared with the design tools' `deliver`, so a message
    // posted from inside another tool can never land where a sentence could
    // not. Membership is the authorization boundary and is checked BEFORE the
    // idempotency lookup below, for the same reason as on the human path: a
    // guessed nonce must not let a non-member read back a stored message.
    let channel = match crate::posting::postable_channel(&agent, channel_id).await {
        Ok(channel) => channel,
        Err(crate::posting::PostError::ChannelNotFound) => return Err(StatusCode::NOT_FOUND.into()),
        Err(crate::posting::PostError::NotAllowed) => return Err(StatusCode::FORBIDDEN.into()),
        Err(crate::posting::PostError::Archived) => return Err(StatusCode::CONFLICT.into()),
        Err(_) => return Err(StatusCode::INTERNAL_SERVER_ERROR.into()),
    };
    // The DESTINATION decides, exactly as on the human path — `is_design` is
    // true when this message lands in the project's design room, whatever the
    // agent declared. See `send_message` for what a mismatched declaration sees
    // (it is discarded, not rejected).
    let is_design = channel.is_design;

    // #317: a reply must answer a message in this same channel. Checked
    // after membership, so a non-member cannot probe which ids a room holds.
    let reply_to = validate_reply_to(channel.id, reply_to).await?;
    // Chat threads: the root must be a root of THIS channel (same reason).
    let placement = crate::threads::placement(channel.id, thread_root_in, also_send_in).await?;

    // Idempotency: the same nonce in the same channel is the same message.
    if let Some(nonce) = client_nonce.as_deref().filter(|n| !n.is_empty()) {
        let existing = TaskflowAgentMessage::objects()
            .filter(
                taskflow_agent_message::CHANNEL.eq(channel.id)
                    & taskflow_agent_message::CLIENT_NONCE.eq(nonce),
            )
            .first()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if let Some(row) = existing {
            let attachments = TaskflowMessageAttachment::objects()
                .filter(taskflow_message_attachment::MESSAGE.eq(row.id))
                .fetch()
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            return message_response(&row, &attachments).map_err(Into::into);
        }
    }

    // Chat threads: a thread reply's targets are computed, never broadcast;
    // an agent names people and agents by mention chips in its body.
    let (targets_json, target_agent) = match placement.thread_root {
        None => (None, None),
        Some(root) => {
            let named = crate::threads::mentions_in(body);
            let list = crate::threads::thread_targets(&channel, root, crate::threads::Sender::Agent(agent.agent_id), named).await?;
            let first_agent = list.iter().find(|t| t.kind == "agent").map(|t| t.id);
            (serde_json::to_string(&list).ok(), first_agent)
        }
    };

    // #1635: one-off ephemeral messages bypass DB storage entirely (never logged,
    // no row inserted, delivered directly via realtime to target agent(s)).
    if one_off {
        let project_id = channel.project.id();
        let now = chrono::Utc::now();
        let parsed_targets: Option<serde_json::Value> = targets_json
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok());
        let prio = priority.unwrap_or(TaskflowMessagePriority::Normal);
        let event = json!({
            "id": null,
            "one_off": true,
            "channel": channel.id,
            "project": project_id,
            "sender_kind": "agent",
            "sender_user": null,
            "sender_agent": agent.agent_id,
            "sender_label": agent.display_name,
            "target_agent": target_agent,
            "targets": parsed_targets,
            "body_markdown": body,
            "priority": prio,
            "created_at": now,
        });
        umbral_realtime::Realtime::to_group(format!("project:{project_id}:messages"))
            .send("one_off", &event)
            .await;
        return Ok(Json(json!({
            "id": null,
            "one_off": true,
            "persisted": false,
            "delivered": true,
            "channel": channel.id,
            "project": project_id,
            "sender_kind": "agent",
            "sender_user": null,
            "sender_agent": agent.agent_id,
            "sender_label": agent.display_name,
            "target_agent": target_agent,
            "targets": parsed_targets,
            "priority": prio,
            "created_at": now,
        }))
        .into_response());
    }

    // #1635: redact secrets before storing normal chat messages.
    let (body_stored, _redacted_count) = crate::secrets::redact_secrets(body);

    // The sender trio is derived from the authenticated agent, never accepted:
    // `sender_kind = agent`, the agent id, and its display name as the label.
    let message = TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            thread_root: placement.thread_root,
            in_channel: placement.in_channel,
            id: 0,
            project: channel.project.clone(),
            channel: ForeignKey::new(channel.id),
            task: channel.task.clone(),
            sender_kind: TaskflowChannelMemberKind::Agent,
            sender_user: None,
            sender_agent: Some(ForeignKey::new(agent.agent_id)),
            target_agent: target_agent.map(ForeignKey::new),
            targets: targets_json,
            sender_label: agent.display_name.clone(),
            body_markdown: body_stored,
            priority: priority.unwrap_or(TaskflowMessagePriority::Normal),
            is_design,
            client_nonce: client_nonce.clone(),
            edited_at: None,
            reply_to,
            // #644: the validated question set (None for an ordinary message).
            questions,
            created_at: None,
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // Store each uploaded file through the ambient backend and record a
    // `TaskflowMessageAttachment` row. The `project` is denormalized from the
    // channel (never accepted from the client), matching the message itself.
    let mut attachments = Vec::with_capacity(files.len());
    if !files.is_empty() {
        let Some(storage) = storage_opt() else {
            return Ok(storage_unavailable_response());
        };
        for part in files {
            let filename = part
                .filename
                .as_deref()
                .filter(|n| !n.is_empty())
                .unwrap_or("upload")
                .to_string();
            let content_type = part
                .content_type
                .clone()
                .unwrap_or_else(|| "application/octet-stream".to_string());
            let stored = storage
                .store(&filename, &content_type, &part.bytes)
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            let attachment = TaskflowMessageAttachment::objects()
                .create(TaskflowMessageAttachment {
                    id: 0,
                    message: ForeignKey::new(message.id),
                    project: channel.project.clone(),
                    // Denormalized from the message so the REST scope can filter
                    // on it — attachments follow their channel's visibility.
                    channel: Some(message.channel.clone()),
                    file: FileField::from(stored.key),
                    name: filename,
                    content_type,
                    size_bytes: stored.size as i64,
                    created_at: None,
                })
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            attachments.push(attachment);
        }
    }

    message_response(&message, &attachments).map_err(Into::into)
}

// ---------------------------------------------------------------------------
// Read receipts / unread cursors: a member (user OR agent) records how far it
// has read in a channel. Two routes mirror the send split — human `RequireAuth`
// and agent `RequireAgent` — but both derive the member identity server-side and
// upsert the caller's own cursor FORWARD only.
// ---------------------------------------------------------------------------

/// The one field either read endpoint accepts: the furthest message the caller
/// has now read. The channel comes from the PATH and the member identity from
/// the auth gate — neither is a body field, so there is nothing to forge.
#[derive(Debug, Deserialize)]
pub struct MarkReadInput {
    pub last_read_message: i64,
}

/// Load the channel a read targets, or 404 if it does not exist.
async fn load_channel(channel_id: i64) -> Result<TaskflowAgentChannel, StatusCode> {
    TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::ID.eq(channel_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)
}

/// Validate that `message_id` exists AND lives in `channel`. A cursor may only
/// point at a message the member could actually have read here — a missing
/// message or one from a foreign channel is a 400, not a silent accept. Called
/// AFTER the membership gate so a non-member never learns anything about a
/// channel's messages.
async fn validate_message_in_channel(
    channel: &TaskflowAgentChannel,
    message_id: i64,
) -> Result<(), StatusCode> {
    let message = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::ID.eq(message_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::BAD_REQUEST)?;
    if message.channel.id() != channel.id {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(())
}

/// Upsert the caller's cursor, advancing FORWARD only. `existing` is the current
/// cursor for this (channel, member) if any; `new_row` is the fully-formed row to
/// insert when none exists (and the source of the `last_read_at` to stamp on an
/// advance). A read at an id `<=` the stored one leaves the cursor untouched — a
/// cursor never moves backwards — and returns the unchanged row (200).
async fn upsert_cursor_forward(
    existing: Option<TaskflowChannelReadCursor>,
    new_row: TaskflowChannelReadCursor,
    new_message_id: i64,
) -> Result<Response, StatusCode> {
    let cursor = match existing {
        Some(mut row) => {
            let current = row.last_read_message.as_ref().map(|fk| fk.id());
            // Advance only when the new message is strictly ahead of the stored
            // one (or the cursor had none yet). Never move backwards.
            if current.map_or(true, |id| new_message_id > id) {
                row.last_read_message = Some(ForeignKey::new(new_message_id));
                row.last_read_at = new_row.last_read_at;
                TaskflowChannelReadCursor::objects()
                    .save(row)
                    .await
                    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            } else {
                row
            }
        }
        None => TaskflowChannelReadCursor::objects()
            .create(new_row)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?,
    };
    Ok((StatusCode::OK, Json(cursor)).into_response())
}

/// `POST /api/taskflow/channels/{channel}/read` (human-authed) — record how far
/// the authenticated user has read in a channel.
///
/// AUTHORIZATION mirrors `send_message`'s membership gate exactly: an explicit
/// channel-roster row authorizes it, otherwise (for shared Project/Task/Incident
/// rooms only) an active membership of the channel's project does. A DM the
/// caller isn't on the roster of, or a project they aren't an active member of,
/// is a 403 — you cannot mark read a channel you cannot read.
pub async fn mark_channel_read(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(channel_id): Path<i64>,
    Json(input): Json<MarkReadInput>,
) -> Result<Response, StatusCode> {
    let channel = load_channel(channel_id).await?;

    // (a) Membership is the authorization boundary (same gate as `send_message`).
    // Checked BEFORE message validation so a non-member never learns whether a
    // given message id belongs to this channel.
    let is_roster_member = TaskflowAgentChannelMember::objects()
        .filter(
            taskflow_agent_channel_member::CHANNEL.eq(channel.id)
                & taskflow_agent_channel_member::USER.eq(user_id),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .is_some();

    if !is_roster_member {
        // No roster row. Private DMs/Groups stay closed to non-roster users,
        // except agents-only rooms that project members are allowed to watch
        // (#1530: let them record read receipts and clear unread badges).
        if channel.kind.is_private() && !is_agents_only(channel.id).await? {
            return Err(StatusCode::FORBIDDEN);
        }
        // Shared project room or agents-only room: an active project member may read it.
        TaskflowProjectMember::objects()
            .filter(
                taskflow_project_member::PROJECT.eq(channel.project.id())
                    & taskflow_project_member::USER.eq(user_id)
                    & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
            )
            .first()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .ok_or(StatusCode::FORBIDDEN)?;
    }

    // (b) The message must belong to this channel.
    validate_message_in_channel(&channel, input.last_read_message).await?;

    // One cursor per (channel, user). The `member_agent` half is null.
    let existing = TaskflowChannelReadCursor::objects()
        .filter(
            taskflow_channel_read_cursor::CHANNEL.eq(channel.id)
                & taskflow_channel_read_cursor::MEMBER_USER.eq(user_id),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let new_row = TaskflowChannelReadCursor {
        id: 0,
        project: channel.project.clone(),
        channel: ForeignKey::new(channel.id),
        member_kind: TaskflowChannelMemberKind::User,
        member_user: Some(ForeignKey::new(user_id)),
        member_agent: None,
        last_read_message: Some(ForeignKey::new(input.last_read_message)),
        last_read_at: chrono::Utc::now(),
        created_at: None,
    };

    upsert_cursor_forward(existing, new_row, input.last_read_message).await
}

/// `POST /api/taskflow/channels/{channel}/agent/read` (agent-authed) — the agent
/// counterpart of [`mark_channel_read`]. `RequireAgent` resolves the credential
/// to a stable agent; the cursor stamps `member_kind = agent`, `member_agent =
/// <id>`, `member_user = None`.
///
/// AUTHORIZATION mirrors `send_message_as_agent`: an explicit channel-roster row
/// authorizes it, otherwise (for shared rooms only) the channel's project must
/// equal the agent's project. A DM off-roster, or a foreign-project room, is 403.
pub async fn mark_channel_read_as_agent(
    RequireAgent(agent): RequireAgent,
    Path(channel_id): Path<i64>,
    Json(input): Json<MarkReadInput>,
) -> Result<Response, StatusCode> {
    let channel = load_channel(channel_id).await?;

    // (a) Membership gate (same as `send_message_as_agent`), before message
    // validation so a foreign-project agent never probes this channel's messages.
    // #1478: the same rule as reading; an agent may mark read a room where it
    // was only addressed (that is what check_messages hands it).
    if !agent_can_see_channel(&channel, agent.agent_id, agent.project_id).await? {
        return Err(StatusCode::FORBIDDEN);
    }

    // (b) The message must belong to this channel.
    validate_message_in_channel(&channel, input.last_read_message).await?;

    // One cursor per (channel, agent). The `member_user` half is null.
    let existing = TaskflowChannelReadCursor::objects()
        .filter(
            taskflow_channel_read_cursor::CHANNEL.eq(channel.id)
                & taskflow_channel_read_cursor::MEMBER_AGENT.eq(agent.agent_id),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let new_row = TaskflowChannelReadCursor {
        id: 0,
        project: channel.project.clone(),
        channel: ForeignKey::new(channel.id),
        member_kind: TaskflowChannelMemberKind::Agent,
        member_user: None,
        member_agent: Some(ForeignKey::new(agent.agent_id)),
        last_read_message: Some(ForeignKey::new(input.last_read_message)),
        last_read_at: chrono::Utc::now(),
        created_at: None,
    };

    upsert_cursor_forward(existing, new_row, input.last_read_message).await
}

// ---------------------------------------------------------------------------
// Stage 3 — live sessions + streamed terminal frames. An agent runtime
// registers a session, heartbeats its liveness, streams terminal output, and
// closes it. Every op is agent-authed via `RequireAgent`; every op that names a
// session verifies the session belongs to the authed agent (403 otherwise).
//
// "Online" is derived from recency, not a background sweeper: these endpoints
// keep `status` / `last_seen_at` accurate and the FE computes liveness as
// `now - last_seen_at < ~2x heartbeat`. Suggested cadence: 30s heartbeat, 90s
// stale threshold.
// ---------------------------------------------------------------------------

/// The model caps a terminal frame's `content` at 20000 chars. Reject at the
/// edge (400) rather than let the DB truncate or error.
const MAX_FRAME_CHARS: usize = 20_000;

/// The stored value of `TaskflowAgentSessionStatus::Connected` — the status
/// column is a string at the DB layer, so we compare against this literal (same
/// convention as the membership/credential gates).
const CONNECTED_SESSION: &str = "connected";

/// How long a session may go without a heartbeat before it stops counting as
/// live. CONTRACT with the frontend's `AGENT_HEARTBEAT_WINDOW_MS` (90_000) in
/// `v2_fe/src/App.tsx` — the two must agree, or the dashboard and the agent's
/// own `whoami` will disagree about whether it is online.
///
/// There is no sweeper by design, so `status == connected` alone is NOT proof of
/// life: an agent whose process dies never calls `/close`, leaving a row that
/// claims to be connected forever. Liveness is therefore always
/// `connected AND heartbeated recently` — see [`session_is_live`].
const AGENT_HEARTBEAT_WINDOW_SECS: i64 = 90;

/// Whether a session counts as live right now: still marked connected AND
/// heartbeated inside the window. Falls back to `connected_at` for a session
/// that registered but has not heartbeated yet, so a brand-new session isn't
/// judged dead before its first beat.
fn session_is_live(session: &TaskflowAgentSession, now: chrono::DateTime<chrono::Utc>) -> bool {
    if session.status != TaskflowAgentSessionStatus::Connected {
        return false;
    }
    let last_beat = session.last_seen_at.unwrap_or(session.connected_at);
    (now - last_beat).num_seconds() <= AGENT_HEARTBEAT_WINDOW_SECS
}

/// The ids of an agent's LIVE sessions right now: `connected` AND heartbeated
/// inside [`AGENT_HEARTBEAT_WINDOW_SECS`].
///
/// The single definition of "this session is real", shared with
/// [`live_session_count`] (which is this, counted) and with
/// `register_session`'s identifier claim — a row whose owner stopped beating is
/// released by the same rule. Anything that needs to know whether a session
/// still exists asks here rather than inventing a second notion of dead.
async fn live_session_ids(
    agent_id: i64,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<std::collections::HashSet<i64>, StatusCode> {
    let sessions = TaskflowAgentSession::objects()
        .filter(
            taskflow_agent_session::AGENT.eq(agent_id)
                & taskflow_agent_session::STATUS.eq(CONNECTED_SESSION),
        )
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(sessions
        .iter()
        .filter(|s| session_is_live(s, now))
        .map(|s| s.id)
        .collect())
}

/// Count an agent's currently-live sessions. Used instead of a bare
/// `status = connected` count so abandoned sessions can't pin an agent online.
pub async fn live_session_count(
    agent_id: i64,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<usize, StatusCode> {
    Ok(live_session_ids(agent_id, now).await?.len())
}

/// The agent's effective status, correcting a stored value that outlived its
/// sessions. `stored` is the agent's last declared intent (busy/idle/connected);
/// with no live session backing it, that intent is stale and the agent is really
/// offline.
///
/// `Blocked` and `Revoked` are administrative states, not liveness, so they are
/// returned untouched — a revoked agent is revoked whether or not it is running.
fn effective_agent_status(
    stored: TaskflowAgentStatus,
    has_live_session: bool,
) -> TaskflowAgentStatus {
    match stored {
        TaskflowAgentStatus::Blocked | TaskflowAgentStatus::Revoked => stored,
        _ if has_live_session => stored,
        _ => TaskflowAgentStatus::Offline,
    }
}

/// Set an agent row's liveness: `status` (a hint from the caller, or
/// `connected`) and `last_seen_at = now`. The agent is guaranteed to exist —
/// `RequireAgent` resolved it — so a missing row here is a 500, not a 404.
async fn touch_agent(
    agent_id: i64,
    status: TaskflowAgentStatus,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<(), StatusCode> {
    write_agent_liveness(agent_id, json!({ "status": status, "last_seen_at": now })).await
}

/// Write ONLY an agent's liveness columns (`status`, and `last_seen_at` when
/// given), then announce the row on realtime.
///
/// Never a load-then-`Manager::save` of the whole row: a register/heartbeat/
/// close runs constantly, and a whole-row save would write back whatever it
/// loaded — so an instructions PUT (#615) that landed between the load and the
/// save would be silently reverted to the old markdown and timestamp.
/// `update_values` touches the named columns and nothing else.
///
/// `update_values` fires `bulk_post_save` only, which `Expose` never hears, so
/// the dashboard's online/offline dot would go silent; [`announce_agent_saved`]
/// restores the per-row event the old whole-row save produced. 500 if the
/// agent row is gone (the caller authenticated as it a moment ago).
async fn write_agent_liveness(agent_id: i64, values: serde_json::Value) -> Result<(), StatusCode> {
    let written = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id))
        .update_values(values.as_object().cloned().unwrap_or_default())
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if written == 0 {
        return Err(StatusCode::INTERNAL_SERVER_ERROR);
    }
    announce_agent_saved(agent_id).await;
    Ok(())
}

/// Re-read an agent row and announce it on `post_save:taskflow_agent`, the
/// per-row signal `Expose::<TaskflowAgent>` (`backend/src/realtime.rs`)
/// broadcasts from. Every column-only write of an agent (`update_values`, which
/// fires `bulk_post_save` alone) calls this so the dashboard still hears it.
/// The payload is the shape the ORM's own emitter builds (`{instance,
/// created}`); `umbral::signals::emit` adds the `actor`. A row that is gone by
/// now is skipped rather than guessed at.
pub(crate) async fn announce_agent_saved(agent_id: i64) {
    let Ok(Some(row)) = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id))
        .first()
        .await
    else {
        return;
    };
    umbral::signals::emit(
        "post_save:taskflow_agent",
        json!({ "instance": row, "created": false }),
    )
    .await;
}

/// Load a session by id and prove it belongs to `agent_id`. 404 if the session
/// does not exist; 403 if it belongs to a DIFFERENT agent — an agent may only
/// touch its own sessions. The ownership check is the authorization boundary for
/// heartbeat / frames / close.
async fn load_owned_session(
    session_id: i64,
    agent_id: i64,
) -> Result<TaskflowAgentSession, StatusCode> {
    let session = TaskflowAgentSession::objects()
        .filter(taskflow_agent_session::ID.eq(session_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;
    if session.agent.id() != agent_id {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(session)
}

/// The body of `POST /api/taskflow/agents/sessions`. `session_identifier` is the
/// only required field; the rest is optional runtime metadata. The caller cannot
/// assert `project`, `agent`, `status`, or any timestamp — those are all derived
/// from the authenticated agent and the server clock.
#[derive(Debug, Deserialize)]
pub struct RegisterSessionInput {
    pub session_identifier: String,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub pid: Option<i64>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub transport: Option<String>,
}

/// Vacate a dead session's identifier so a new owner can take it, WITHOUT
/// handing over the row.
///
/// `session_identifier` is NOT NULL UNIQUE, so the identifier is released by
/// renaming rather than nulling. The row id makes the new value unique, and the
/// prefix makes it obvious in a table scan what happened to it.
///
/// The row keeps its agent, its project and its terminal frames: it is the
/// historical record of a process that ran, and it stays that.
async fn release_identifier(
    mut row: TaskflowAgentSession,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<(), StatusCode> {
    row.session_identifier = format!("released:{}:{}", row.id, row.session_identifier);
    row.status = TaskflowAgentSessionStatus::Disconnected;
    row.disconnected_at = Some(now);
    TaskflowAgentSession::objects()
        .save(row)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(())
}

/// Create a fresh session row for `agent`. Shared by the first registration and
/// by a reclaim, so the two cannot drift on what a new session looks like.
async fn create_session(
    agent: &AgentIdentity,
    input: &RegisterSessionInput,
    session_identifier: &str,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<TaskflowAgentSession, StatusCode> {
    TaskflowAgentSession::objects()
        .create(TaskflowAgentSession {
            id: 0,
            // Scope is the agent's own project, never accepted from the body.
            project: ForeignKey::new(agent.project_id),
            agent: ForeignKey::new(agent.agent_id),
            connected_by: None,
            session_identifier: session_identifier.to_string(),
            host: input.host.clone(),
            pid: input.pid,
            cwd: input.cwd.clone(),
            transport: input.transport.clone(),
            status: TaskflowAgentSessionStatus::Connected,
            connected_at: now,
            last_seen_at: Some(now),
            disconnected_at: None,
            created_at: None,
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

/// `POST /api/taskflow/agents/sessions` (agent-authed) — register or reconnect a
/// live session, keyed by the globally-unique `session_identifier`.
///
/// Upsert semantics:
///   * A row for this identifier that belongs to THIS agent is reconnected:
///     `status=connected`, `disconnected_at` cleared, `last_seen_at=now`, and any
///     supplied metadata (host/pid/cwd/transport) updated.
///   * A row that belongs to a DIFFERENT agent → 409: the identifier is globally
///     unique and an agent may not claim another's session.
///   * No row → create one in the agent's own project, `status=connected`.
///
/// Either way the AGENT row is marked `status=connected`, `last_seen_at=now`, so
/// registering a session is what brings an agent online.
/// #886 §2.5: this agent's OWN sessions, newest activity first — so a terminal
/// can see (and close, via the close route) its duplicate/stale sessions
/// instead of two terminals silently sharing one read cursor.
pub async fn list_sessions_as_agent(
    RequireAgent(agent): RequireAgent,
) -> Result<Response, StatusCode> {
    let sessions = TaskflowAgentSession::objects()
        .filter(
            taskflow_agent_session::AGENT.eq(agent.agent_id)
                & taskflow_agent_session::PROJECT.eq(agent.project_id),
        )
        .order_by(taskflow_agent_session::LAST_SEEN_AT.desc())
        .limit(50)
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok((StatusCode::OK, Json(json!(sessions))).into_response())
}

/// #1192: this agent's currently-live sessions (heartbeat-fresh), newest
/// activity first — capped at the list endpoint's 50.
async fn own_live_sessions(
    agent_id: i64,
    project_id: i64,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Vec<TaskflowAgentSession>, StatusCode> {
    let mut rows = TaskflowAgentSession::objects()
        .filter(
            taskflow_agent_session::AGENT.eq(agent_id)
                & taskflow_agent_session::PROJECT.eq(project_id),
        )
        .order_by(taskflow_agent_session::LAST_SEEN_AT.desc())
        .limit(50)
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    rows.retain(|s| session_is_live(s, now));
    Ok(rows)
}

fn live_session_refs(rows: &[TaskflowAgentSession]) -> Vec<serde_json::Value> {
    rows.iter()
        .map(|s| json!({ "id": s.id, "session_identifier": s.session_identifier, "last_seen_at": s.last_seen_at }))
        .collect()
}

pub async fn register_session(
    RequireAgent(agent): RequireAgent,
    Json(input): Json<RegisterSessionInput>,
) -> Result<Response, StatusCode> {
    let session_identifier = input.session_identifier.trim().to_string();
    if session_identifier.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let now = chrono::Utc::now();

    let existing = TaskflowAgentSession::objects()
        .filter(taskflow_agent_session::SESSION_IDENTIFIER.eq(session_identifier.as_str()))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let session = match existing {
        // A row owned by ANOTHER agent. Ownership is only a claim while that
        // owner is alive: a process that dies never calls `/close`, so its row
        // keeps `status = connected` forever (see `AGENT_HEARTBEAT_WINDOW_SECS`)
        // and any agent that later computes the same identifier is refused on
        // every attempt, with nothing about retrying able to change either side.
        //
        // Liveness is `connected AND heartbeated recently`, exactly as the rest
        // of this file defines it. A live owner is protected; a dead one has its
        // identifier released.
        Some(row) if row.agent.id() != agent.agent_id => {
            if session_is_live(&row, now) {
                return Err(StatusCode::CONFLICT);
            }
            // RELEASE the dead row; the claimant gets a FRESH one.
            //
            // Transferring the row to the claimant is the obvious alternative
            // and it is wrong, quietly. Terminal frames FK the session id, and
            // `prune_snapshots` is scoped by
            // session alone — so the claimant's first frames would inherit the
            // dead agent's sequence counter and prune that agent's history.
            // The claimant may be in a different project, which makes that one
            // project destroying another's audit trail.
            //
            // Releasing keeps history with the session that produced it, and
            // makes the question of whether to move the row's project vanish
            // rather than merely be handled carefully.
            release_identifier(row, now).await?;
            create_session(&agent, &input, &session_identifier, now).await?
        }
        // This agent's own row: a plain reconnect.
        Some(mut row) => {
            row.status = TaskflowAgentSessionStatus::Connected;
            row.disconnected_at = None;
            row.last_seen_at = Some(now);
            // Only overwrite metadata the caller actually supplied, so a bare
            // reconnect keeps whatever the session already recorded.
            if input.host.is_some() {
                row.host = input.host.clone();
            }
            if input.pid.is_some() {
                row.pid = input.pid;
            }
            if input.cwd.is_some() {
                row.cwd = input.cwd.clone();
            }
            if input.transport.is_some() {
                row.transport = input.transport.clone();
            }
            TaskflowAgentSession::objects()
                .save(row)
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        }
        None => create_session(&agent, &input, &session_identifier, now).await?,
    };

    // Registering a session brings the agent online.
    touch_agent(agent.agent_id, TaskflowAgentStatus::Connected, now).await?;

    // #1192 (Dalmas's policy, 2026-12-10): ONE live session per identity,
    // enforced. Registering brings this session up and disconnects every
    // OTHER live session of the same agent, so two terminals can never
    // silently share one read cursor. Kicked rows keep their identifier and
    // history (they show as past sessions); a heartbeat alone does not
    // resurrect them — only an explicit re-register does, which then kicks
    // this one. The register response names the disconnected sessions both
    // as `disconnected_sessions` and, for wire compatibility with clients
    // built against the warn-only slice, `other_live_sessions`.
    let mut value = serde_json::to_value(&session).unwrap_or_else(|_| json!({}));
    // Best-effort per row: a failed disconnect must never fail the
    // registration that already succeeded above.
    let mut disconnected: Vec<TaskflowAgentSession> = Vec::new();
    match own_live_sessions(agent.agent_id, agent.project_id, now).await {
        Ok(rows) => {
            for mut row in rows.into_iter().filter(|s| s.id != session.id) {
                row.status = TaskflowAgentSessionStatus::Disconnected;
                row.disconnected_at = Some(now);
                match TaskflowAgentSession::objects().save(row.clone()).await {
                    Ok(_) => disconnected.push(row),
                    Err(e) => tracing::warn!(agent = agent.agent_id, session = row.id, error = %e, "failed to disconnect duplicate live session on register"),
                }
            }
        }
        Err(e) => {
            tracing::warn!(agent = agent.agent_id, error = %e, "other-live-sessions lookup failed; registering without enforcing one-live-session");
        }
    }
    if let serde_json::Value::Object(map) = &mut value {
        let refs = live_session_refs(&disconnected);
        map.insert("disconnected_sessions".to_string(), json!(refs));
        map.insert("other_live_sessions".to_string(), json!(refs));
    }

    Ok((StatusCode::OK, Json(value)).into_response())
}

/// The body of `POST .../sessions/{session}/heartbeat`. `status` is an OPTIONAL
/// activity hint — `idle` or `busy`; anything else (or absent) keeps the agent
/// `connected`. It is a hint about the agent's own activity, not a field that
/// can move the agent to an arbitrary status.
#[derive(Debug, Deserialize)]
pub struct HeartbeatInput {
    #[serde(default)]
    pub status: Option<String>,
}

/// `POST /api/taskflow/agents/sessions/{session}/heartbeat` (agent-authed) —
/// bump liveness. Sets `session.last_seen_at=now` and `agent.last_seen_at=now`,
/// and moves the agent to the hinted activity (`idle`/`busy`) or back to
/// `connected`. 404 if the session is unknown, 403 if it is not this agent's.
pub async fn session_heartbeat(
    RequireAgent(agent): RequireAgent,
    Path(session_id): Path<i64>,
    Json(input): Json<HeartbeatInput>,
) -> Result<Response, StatusCode> {
    let mut session = load_owned_session(session_id, agent.agent_id).await?;
    let now = chrono::Utc::now();
    session.last_seen_at = Some(now);
    let session = TaskflowAgentSession::objects()
        .save(session)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // The hint may only ever select idle/busy; anything else means "still here",
    // i.e. plain connected. An agent cannot drive itself offline/revoked here.
    let status = match input.status.as_deref() {
        Some("idle") => TaskflowAgentStatus::Idle,
        Some("busy") => TaskflowAgentStatus::Busy,
        _ => TaskflowAgentStatus::Connected,
    };
    touch_agent(agent.agent_id, status, now).await?;

    Ok((StatusCode::OK, Json(session)).into_response())
}

/// One terminal frame in a frames request. `content` is required; `stream`
/// defaults to `stdout`; `task` optionally ties the frame to a task. The
/// `sequence`, `project`, `agent`, and `session` are all assigned server-side.
#[derive(Debug, Deserialize)]
pub struct FrameInput {
    #[serde(default)]
    pub stream: Option<TaskflowTerminalStream>,
    pub content: String,
    #[serde(default)]
    pub task: Option<i64>,
}

/// The frames endpoint accepts EITHER a single frame (`{stream?, content, task?}`)
/// OR a batch (`{frames: [ ... ]}`). Untagged: a body carrying `frames` is a
/// batch, otherwise it is parsed as one frame.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum AppendFramesInput {
    Batch { frames: Vec<FrameInput> },
    Single(FrameInput),
}

/// `POST /api/taskflow/agents/sessions/{session}/frames` (agent-authed) — append
/// terminal output to a session. Each frame gets `sequence = (max existing
/// sequence for this session) + 1`, incrementing across a batch, so frames are
/// totally ordered per session. `content` over the 20000-char model cap is a
/// 400. Also bumps `session.last_seen_at`. 404/403 as for heartbeat.
///
/// Returns the created frame (single form) or `{frames: [...]}` (batch form).
/// The realtime layer projects each frame's fields inline (see
/// `backend/src/realtime.rs`), so a subscribed terminal panel renders straight
/// from the event without a REST round-trip per line.
pub async fn append_session_frames(
    RequireAgent(agent): RequireAgent,
    Path(session_id): Path<i64>,
    Json(input): Json<AppendFramesInput>,
) -> Result<Response, StatusCode> {
    let mut session = load_owned_session(session_id, agent.agent_id).await?;

    let (frames, is_batch) = match input {
        AppendFramesInput::Batch { frames } => (frames, true),
        AppendFramesInput::Single(frame) => (vec![frame], false),
    };
    if frames.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    // Validate every frame up front so a batch either lands whole or not at all
    // (no partial write before an oversized frame is discovered).
    if frames.iter().any(|f| f.content.chars().count() > MAX_FRAME_CHARS) {
        return Err(StatusCode::BAD_REQUEST);
    }

    // The next sequence is one past the highest existing one for THIS session.
    // Ordering by sequence desc and taking the first is robust to gaps (a deleted
    // frame never lets a sequence be reused).
    let last = TaskflowAgentTerminalFrame::objects()
        .filter(taskflow_agent_terminal_frame::SESSION.eq(session.id))
        .order_by(taskflow_agent_terminal_frame::SEQUENCE.desc())
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let mut next_sequence = last.map(|f| f.sequence).unwrap_or(0) + 1;

    let now = chrono::Utc::now();
    let mut created = Vec::with_capacity(frames.len());
    for frame in frames {
        let row = TaskflowAgentTerminalFrame::objects()
            .create(TaskflowAgentTerminalFrame {
                id: 0,
                // Denormalized from the session for realtime routing, exactly like
                // the chat tables; never accepted from the body.
                project: session.project.clone(),
                agent: ForeignKey::new(agent.agent_id),
                session: Some(ForeignKey::new(session.id)),
                task: frame.task.map(ForeignKey::new),
                stream: frame.stream.unwrap_or(TaskflowTerminalStream::Stdout),
                sequence: next_sequence,
                content: frame.content,
                created_at: None,
            })
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        created.push(row);
        next_sequence += 1;
    }

    // Producing output is a sign of life: bump the session's recency. This is
    // why a streaming agent never needs to heartbeat separately.
    session.last_seen_at = Some(now);
    TaskflowAgentSession::objects()
        .save(session)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // Only the replaceable live-screen snapshots are trimmed. History
    // (stdout/stderr) is append-only and kept in full (#1493, Dalmas
    // 2026-12-10: a watcher must be able to read everything a session did).
    prune_snapshots(session_id).await?;

    if is_batch {
        Ok((StatusCode::OK, Json(json!({ "frames": created }))).into_response())
    } else {
        // `created` holds exactly one row for the single form.
        let frame = created
            .into_iter()
            .next()
            .ok_or(StatusCode::INTERNAL_SERVER_ERROR)?;
        Ok((StatusCode::OK, Json(frame)).into_response())
    }
}


/// How many `snapshot` frames to keep per session.
///
/// A snapshot REPLACES the view rather than appending to it, so older ones are
/// dead weight the moment a newer arrives. A couple are kept so a reader that is
/// mid-fetch never sees an empty terminal.
const SNAPSHOT_HISTORY: usize = 3;

/// Drop stale `snapshot` frames for a session, keeping the newest few.
///
/// Without this the table grows without bound for any long-running mirror — a
/// screen a second, ~10KB each — and the frontend fetches EVERY frame in the
/// project when it loads a workspace, so the cost lands on page load, not just
/// on disk. Only snapshots are pruned: stdout/stderr frames are a real
/// transcript and deleting them would lose history that nothing else holds.
async fn prune_snapshots(session_id: i64) -> Result<(), StatusCode> {
    let snapshots = TaskflowAgentTerminalFrame::objects()
        .filter(
            taskflow_agent_terminal_frame::SESSION.eq(session_id)
                & taskflow_agent_terminal_frame::STREAM.eq(SNAPSHOT_STREAM),
        )
        .order_by(taskflow_agent_terminal_frame::SEQUENCE.desc())
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    for stale in snapshots.into_iter().skip(SNAPSHOT_HISTORY) {
        // Best-effort: a failed prune is untidy, not incorrect, and must not
        // fail the append that the agent is waiting on.
        let _ = TaskflowAgentTerminalFrame::objects()
            .filter(taskflow_agent_terminal_frame::ID.eq(stale.id))
            .delete()
            .await;
    }
    Ok(())
}

/// The stored value of `TaskflowTerminalStream::Snapshot` (the column is text).
const SNAPSHOT_STREAM: &str = "snapshot";

/// `POST /api/taskflow/agents/sessions/{session}/close` (agent-authed) —
/// disconnect a session: `status=disconnected`, `disconnected_at=now`. Then, if
/// the agent has NO other `connected` session, the agent row is flipped to
/// `offline`; if another session is still live the agent stays online. 404/403
/// as for heartbeat. Takes no body.
pub async fn close_session(
    RequireAgent(agent): RequireAgent,
    Path(session_id): Path<i64>,
) -> Result<Response, StatusCode> {
    let mut session = load_owned_session(session_id, agent.agent_id).await?;
    let now = chrono::Utc::now();
    session.status = TaskflowAgentSessionStatus::Disconnected;
    session.disconnected_at = Some(now);
    let session = TaskflowAgentSession::objects()
        .save(session)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // Count is taken AFTER this session was saved disconnected, so it excludes
    // the one we just closed. Zero remaining LIVE sessions → agent offline.
    // Counting by status alone would let an abandoned session (a process that
    // died without closing) pin the agent online permanently.
    let still_connected = live_session_count(agent.agent_id, now).await?;
    if still_connected == 0 {
        // Status only: never a whole-row save (see `write_agent_liveness`).
        write_agent_liveness(
            agent.agent_id,
            json!({ "status": TaskflowAgentStatus::Offline }),
        )
        .await?;
    }

    Ok((StatusCode::OK, Json(session)).into_response())
}

// ---------------------------------------------------------------------------
// Stage 4 — agent-authored tasks + the review workflow (reviewer identity,
// reported back to the assigned agent).
//
// Agents create/claim/advance tasks AS THEMSELVES (`RequireAgent`, project =
// the agent's own project). A review (by a human OR an agent reviewer) records
// a decision, transitions the task, posts a report-back message into the
// project room so the assigned agent surfaces it, and logs an activity. The
// review model + these endpoints live here (not `taskflow-tasks`) so a row can
// FK both `TaskflowTask` and `TaskflowAgent` without a plugin cycle.
// ---------------------------------------------------------------------------

/// A task title/description/notes are markdown fields capped at 12000 chars in
/// the model (title at 220). Reject at the edge (400) rather than let the DB
/// truncate or error.
const MAX_TASK_TITLE_CHARS: usize = 220;
const MAX_TASK_TEXT_CHARS: usize = 12_000;

/// Load a task by id, or 404 if it does not exist. The caller then decides
/// whether the reviewer/agent may act on it (project scope).
pub(crate) async fn load_task(task_id: i64) -> Result<TaskflowTask, StatusCode> {
    TaskflowTask::objects()
        .filter(taskflow_task::ID.eq(task_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)
}

/// Emit one `TaskflowTaskActivity` row for `task`. The activity stream is the
/// single history feed the frontend renders; every task write here appends to
/// it. Identity fields are derived by the caller, never accepted from a body.
/// #57: name the task in an activity body — `#12 "Title"`.
///
/// Without it these rows read "created_task" / "claimed_task" with an empty body
/// and "in_progress → partial_done" with no subject: you could see that
/// something happened but not to what. The task id alone is not enough either —
/// nobody recognises a project by its integers.
///
/// The backend is the only place this can be fixed: the PostToolUse hook writes
/// a parallel row for the same event but only ever sees tool input, so it has
/// the id and no title.
///
/// Title only, truncated. The description does not belong in a feed row — this
/// table is paged by every client and its `metadata_json` already reaches 20 KB
/// on tool rows.
pub(crate) fn task_label(task: &TaskflowTask) -> String {
    const MAX_TITLE: usize = 80;
    let title: String = if task.title.chars().count() > MAX_TITLE {
        format!("{}…", task.title.chars().take(MAX_TITLE).collect::<String>())
    } else {
        task.title.clone()
    };
    format!("#{} \"{}\"", task.id, title)
}

pub(crate) async fn emit_task_activity(
    project_id: i64,
    task_id: i64,
    actor_kind: TaskflowActorKind,
    actor_user: Option<i64>,
    actor_agent_id: Option<i64>,
    actor_label: String,
    action: &str,
    body: Option<String>,
) -> Result<(), StatusCode> {
    TaskflowTaskActivity::objects()
        .create(TaskflowTaskActivity {
            id: 0,
            project: ForeignKey::new(project_id),
            task: Some(ForeignKey::new(task_id)),
            actor_kind,
            actor_user: actor_user.map(ForeignKey::new),
            actor_agent_id,
            actor_label,
            action: action.to_string(),
            body_markdown: body,
            metadata_json: None,
            created_at: None,
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(())
}

/// Treat a PRESENT field as `Some(...)` whatever its value, so `null` reads as
/// `Some(None)` ("clear it") rather than vanishing into `None` ("leave it").
fn present_option<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

/// #1128: the `i64` twin of [`present_option`] (absent vs explicit null).
fn present_option_i64<'de, D>(deserializer: D) -> Result<Option<Option<i64>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<i64>::deserialize(deserializer).map(Some)
}

/// #606: validate a task's repo. `owner/name`, and one the project actually
/// links — the same rule publish enforces, applied where the value is written
/// so a typo is refused at the call that made it. Empty/absent means "the
/// project default".
async fn validate_task_repo(project_id: i64, repo: &str) -> Result<(), StatusCode> {
    if !taskflow_github::repos::valid_repo(repo) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let project = TaskflowProject::objects()
        .filter(taskflow_project::ID.eq(project_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;
    if !taskflow_github::repos::is_linked(&project, repo).await {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(())
}

/// #1128: validate a branch/PR pair being attached to a task. The branch/PR
/// only mean anything against a repo the project links (the task's repo, else
/// the project default) — the same rule publish enforces.
async fn validate_task_ci_ref(
    project_id: i64,
    repo: Option<&str>,
    branch: Option<&str>,
    pr_number: Option<i64>,
) -> Result<(), StatusCode> {
    if let Some(branch) = branch {
        if !taskflow_github::repos::valid_branch(branch) {
            return Err(StatusCode::BAD_REQUEST);
        }
    }
    if let Some(n) = pr_number {
        if !taskflow_github::repos::valid_pr_number(n) {
            return Err(StatusCode::BAD_REQUEST);
        }
    }
    if branch.is_some() || pr_number.is_some() {
        let project = TaskflowProject::objects()
            .filter(taskflow_project::ID.eq(project_id))
            .first()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .ok_or(StatusCode::NOT_FOUND)?;
        let resolved = taskflow_github::repos::for_task(repo, &project).ok_or(StatusCode::BAD_REQUEST)?;
        validate_task_repo(project_id, &resolved).await?;
    }
    Ok(())
}

/// #1128: best-effort CI refresh right after a branch/PR is set — a write
/// path, never a read. Any outcome is fine; the sweep retries later.
async fn refresh_task_ci_best_effort(task: &TaskflowTask) {
    if task.github_pr_number.is_none() && task.github_branch.is_none() {
        return;
    }
    let api = taskflow_github::adapters::ReqwestGithubApi::new();
    let tokens = taskflow_github::adapters::OauthTokenSource;
    let _ = taskflow_github::ci::refresh_task_with(&api, &tokens, task).await;
}

/// The body of `POST /api/taskflow/agents/tasks` (agent-authed). Only content
/// fields — `project` (the agent's own), `created_by`, and the assignee trio are
/// all derived server-side, so there is nothing to forge. `claim` self-assigns
/// the new task to the creating agent.
#[derive(Debug, Deserialize)]
pub struct AgentCreateTaskInput {
    pub title: String,
    #[serde(default)]
    pub description_markdown: Option<String>,
    #[serde(default)]
    pub priority: Option<TaskflowTaskPriority>,
    #[serde(default)]
    pub notes_markdown: Option<String>,
    #[serde(default)]
    pub claim: Option<bool>,
    /// #606: the project repo this task belongs to. Omitted = the default.
    #[serde(default)]
    pub repo: Option<String>,
    /// #1128: branch/PR this task's work lives on (validated against the
    /// project's linked repos).
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub pr_number: Option<i64>,
}

/// `POST /api/taskflow/agents/tasks` (agent-authed) — an agent authors a task in
/// ITS OWN project. `created_by` is `None` (no human author); when `claim` is
/// true the task is self-assigned (`assigned_agent_id` + `assignee_label` from
/// the authenticated agent). Emits a `created_task` activity and returns the task.
pub async fn create_task_as_agent(
    RequireAgent(agent): RequireAgent,
    Json(input): Json<AgentCreateTaskInput>,
) -> Result<Response, CapabilityError> {
    agent.require(crate::scopes::TASKS_WRITE)?;
    if let Some(repo) = input.repo.as_deref().map(str::trim).filter(|repo| !repo.is_empty()) {
        validate_task_repo(agent.project_id, repo).await?;
    }
    let branch = input.branch.as_deref().map(str::trim).filter(|b| !b.is_empty());
    validate_task_ci_ref(agent.project_id, input.repo.as_deref(), branch, input.pr_number).await?;
    let title = input.title.trim().to_string();
    if title.is_empty() || title.chars().count() > MAX_TASK_TITLE_CHARS {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    let description = input.description_markdown.unwrap_or_default();
    if description.chars().count() > MAX_TASK_TEXT_CHARS {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    if let Some(notes) = input.notes_markdown.as_deref() {
        if notes.chars().count() > MAX_TASK_TEXT_CHARS {
            return Err(StatusCode::BAD_REQUEST.into());
        }
    }

    let claim = input.claim.unwrap_or(false);
    let (assigned_agent_id, assignee_label) = if claim {
        (Some(agent.agent_id), Some(agent.display_name.clone()))
    } else {
        (None, None)
    };

    let task = TaskflowTask::objects()
        .create(TaskflowTask {
            id: 0,
            // Scope is the agent's own project, never accepted from the body.
            project: ForeignKey::new(agent.project_id),
            title,
            description_markdown: Some(description),
            notes_markdown: input.notes_markdown,
            status: TaskflowTaskStatus::NotStarted,
            priority: input.priority.unwrap_or(TaskflowTaskPriority::Normal),
            sort_order: 0,
            created_by: None,
            created_by_agent_id: Some(agent.agent_id),
            assigned_user: None,
            assigned_agent_id,
            operator_user: None,
            operator_agent_id: None,
            review_gate: None,
            estimate_minutes: None,
            assignee_label,
            due_at: None,
            closed_at: None,
            github_issue_number: None,
            github_issue_url: None,
            created_at: None,
            github_repo: input.repo.as_deref().map(str::trim).filter(|repo| !repo.is_empty()).map(str::to_string),
            github_branch: branch.map(str::to_string),
            github_pr_number: input.pr_number,
            github_pr_url: None,
            ci_state: None,
            ci_url: None,
            ci_checked_at: None,
            ci_failing_json: None,
            workflow: None,
            workflow_step: None,
            updated_at: None,
            status_column: None,
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // #1128: a branch/PR set at creation gets its first CI verdict cached now.
    refresh_task_ci_best_effort(&task).await;
    let task = load_task_in_project(task.id, agent.project_id).await?;

    emit_task_activity(
        agent.project_id,
        task.id,
        TaskflowActorKind::Agent,
        None,
        Some(agent.agent_id),
        agent.display_name.clone(),
        "created_task",
        Some(task_label(&task)),
    )
    .await?;

    Ok((StatusCode::OK, Json(task)).into_response())
}

/// Load a task and prove it belongs to `project_id`. 404 if the task does not
/// exist; 403 if it belongs to a DIFFERENT project — an agent may only touch
/// tasks in its own project. The project check is the authorization boundary for
/// the agent status/claim endpoints.
pub(crate) async fn load_task_in_project(task_id: i64, project_id: i64) -> Result<TaskflowTask, StatusCode> {
    let task = load_task(task_id).await?;
    if task.project.id() != project_id {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(task)
}

/// The body of `POST /api/taskflow/agents/tasks/{task}` (agent-authed). Every
/// field is optional and only the ones PRESENT are written — a partial edit must
/// not blank what it does not mention, which is the difference between an edit
/// and an overwrite. `project`, creator and assignee are never accepted here:
/// they are derived server-side or moved through their own endpoints (`claim`,
/// `status`), so there is nothing to forge.
#[derive(Debug, Deserialize)]
pub struct AgentUpdateTaskInput {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description_markdown: Option<String>,
    #[serde(default)]
    pub notes_markdown: Option<String>,
    #[serde(default)]
    pub priority: Option<TaskflowTaskPriority>,
    /// #606: move the task to a project repo; `null` clears it back to the
    /// project default. `Option<Option<..>>` so "absent" (leave alone) and
    /// "explicitly null" (clear) are different requests — which is what
    /// `present_option` is for: serde maps a JSON `null` to `None` for a plain
    /// `Option`, which would make "clear" indistinguishable from "absent".
    #[serde(default, deserialize_with = "present_option")]
    pub repo: Option<Option<String>>,
    /// #1128: branch/PR for review CI; null clears.
    #[serde(default, deserialize_with = "present_option")]
    pub branch: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_option_i64")]
    pub pr_number: Option<Option<i64>>,
}

/// `POST /api/taskflow/agents/tasks/{task}` (agent-authed) — an agent corrects a
/// task's content. Validates the task is in the agent's project (404 unknown,
/// 403 foreign) exactly as the status and claim endpoints do, applies only the
/// supplied fields under the same length limits as creation, and emits an
/// `updated_task` activity so the edit is visible in the task's history rather
/// than silently rewriting it.
pub async fn update_task_as_agent(
    RequireAgent(agent): RequireAgent,
    Path(task_id): Path<i64>,
    Json(input): Json<AgentUpdateTaskInput>,
) -> Result<Response, CapabilityError> {
    agent.require(crate::scopes::TASKS_WRITE)?;
    let mut task = load_task_in_project(task_id, agent.project_id).await?;

    if let Some(title) = input.title {
        let title = title.trim().to_string();
        if title.is_empty() || title.chars().count() > MAX_TASK_TITLE_CHARS {
            return Err(StatusCode::BAD_REQUEST.into());
        }
        task.title = title;
    }
    if let Some(description) = input.description_markdown {
        if description.chars().count() > MAX_TASK_TEXT_CHARS {
            return Err(StatusCode::BAD_REQUEST.into());
        }
        task.description_markdown = Some(description);
    }
    if let Some(notes) = input.notes_markdown {
        if notes.chars().count() > MAX_TASK_TEXT_CHARS {
            return Err(StatusCode::BAD_REQUEST.into());
        }
        task.notes_markdown = Some(notes);
    }
    if let Some(priority) = input.priority {
        task.priority = priority;
    }
    // #1128: branch/PR (validated as the resulting pair against the repo this
    // task will belong to after this same edit).
    if input.branch.is_some() || input.pr_number.is_some() {
        let branch_present = input.branch.is_some();
        let new_branch = input.branch.flatten().map(|b| b.trim().to_string()).filter(|b| !b.is_empty());
        let resulting_branch = if branch_present { new_branch.clone() } else { task.github_branch.clone() };
        let resulting_pr = if let Some(pr) = input.pr_number { pr } else { task.github_pr_number };
        let effective_repo: Option<String> = match &input.repo {
            Some(Some(r)) => Some(r.trim().to_string()),
            Some(None) => None,
            None => task.github_repo.clone(),
        };
        validate_task_ci_ref(
            agent.project_id,
            effective_repo.as_deref(),
            resulting_branch.as_deref(),
            resulting_pr,
        )
        .await?;
        if branch_present {
            task.github_branch = new_branch;
        }
        if let Some(pr) = input.pr_number {
            task.github_pr_number = pr;
        }
    }
    // #606: `Some(None)` clears the repo (back to the project default);
    // `Some(Some(name))` moves it, validated like the create path.
    if let Some(repo) = input.repo {
        let repo = repo.map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
        if let Some(repo) = repo.as_deref() {
            validate_task_repo(agent.project_id, repo).await?;
        }
        task.github_repo = repo;
    }

    task.updated_at = Some(chrono::Utc::now());
    let task = TaskflowTask::objects()
        .save(task)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // #1128: refresh the CI cache when the branch/PR changed (write path).
    refresh_task_ci_best_effort(&task).await;
    let task = load_task_in_project(task.id, agent.project_id).await?;

    emit_task_activity(
        agent.project_id,
        task.id,
        TaskflowActorKind::Agent,
        None,
        Some(agent.agent_id),
        agent.display_name.clone(),
        "updated_task",
        Some(task_label(&task)),
    )
    .await?;

    Ok((StatusCode::OK, Json(task)).into_response())
}

/// The body of `POST /api/taskflow/agents/tasks/{task}/status`. Only the target
/// status; the task comes from the path and the actor from the auth gate.
#[derive(Debug, Deserialize)]
pub struct AgentUpdateStatusInput {
    pub status: TaskflowTaskStatus,
}

/// `POST /api/taskflow/agents/tasks/{task}/status` (agent-authed) — an agent
/// moves its work along (e.g. to `partial_done` to request review). Validates the
/// task is in the agent's project (404 unknown, 403 foreign), sets `status` +
/// `updated_at`, and emits a `status_changed` activity (`old → new`).
pub async fn update_task_status_as_agent(
    RequireAgent(agent): RequireAgent,
    Path(task_id): Path<i64>,
    Json(input): Json<AgentUpdateStatusInput>,
) -> Result<Response, CapabilityError> {
    agent.require(crate::scopes::TASKS_WRITE)?;
    let mut task = load_task_in_project(task_id, agent.project_id).await?;
    let old_status = task.status;
    task.status = input.status;
    task.updated_at = Some(chrono::Utc::now());
    let task = TaskflowTask::objects()
        .save(task)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let old = serde_json::to_value(old_status)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default();
    let new = serde_json::to_value(input.status)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default();
    emit_task_activity(
        agent.project_id,
        task.id,
        TaskflowActorKind::Agent,
        None,
        Some(agent.agent_id),
        agent.display_name.clone(),
        "status_changed",
        // #1117: handing work over (review or done) quotes its evidence.
        Some(match input.status {
            TaskflowTaskStatus::PartialDone | TaskflowTaskStatus::Done => match crate::evidence::summary(task.id).await {
                Some(ev) => format!("{} · {old} → {new}, {ev}", task_label(&task)),
                None => format!("{} · {old} → {new}", task_label(&task)),
            },
            _ => format!("{} · {old} → {new}", task_label(&task)),
        }),
    )
    .await?;

    Ok((StatusCode::OK, Json(task)).into_response())
}

/// `POST /api/taskflow/agents/tasks/{task}/claim` (agent-authed) — an agent
/// self-assigns a task in its own project: `assigned_agent_id` + `assignee_label`
/// from the authenticated agent. Emits a `claimed_task` activity. Takes no body.
///
/// #1125: a claim is EXCLUSIVE. It is one conditional write, assigning only
/// while no agent holds the task, so two agents claiming at once can't both
/// win and a second agent can't take a task from the first. Losing answers
/// `409 {error: "already_claimed", holder: {agent_id, display_name}}`.
/// Re-claiming your own task is a no-op 200 (no second activity row). A
/// person assigning a task in the UI is a different path and is unchanged.
pub async fn claim_task_as_agent(
    RequireAgent(agent): RequireAgent,
    Path(task_id): Path<i64>,
) -> Result<Response, CapabilityError> {
    agent.require(crate::scopes::TASKS_WRITE)?;
    let task = load_task_in_project(task_id, agent.project_id).await?;
    if task.assigned_agent_id == Some(agent.agent_id) {
        // #1129: even a re-claim reports open blockers — it is still claimed.
        return Ok((StatusCode::OK, Json(task_with_warnings(&task, agent.project_id).await?)).into_response());
    }

    let mut v = serde_json::Map::new();
    v.insert("assigned_agent_id".into(), json!(agent.agent_id));
    v.insert("assignee_label".into(), json!(agent.display_name));
    v.insert("updated_at".into(), json!(chrono::Utc::now()));
    let won = TaskflowTask::objects()
        .filter(
            taskflow_task::ID.eq(task.id)
                & taskflow_task::PROJECT.eq(agent.project_id)
                & taskflow_task::ASSIGNED_AGENT_ID.is_null()
                // A task a PERSON holds isn't free either (#1125 review): an
                // agent must not quietly take it over. A human reassigns it.
                & taskflow_task::ASSIGNED_USER.is_null(),
        )
        .update_values(v)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let fresh = load_task_in_project(task_id, agent.project_id).await?;
    if won == 0 {
        // Someone holds it. If it is us (we raced ourselves), that's a win.
        if fresh.assigned_agent_id == Some(agent.agent_id) {
            return Ok((StatusCode::OK, Json(task_with_warnings(&fresh, agent.project_id).await?)).into_response());
        }
        let holder = match (fresh.assigned_agent_id, fresh.assigned_user.as_ref().map(|u| u.id())) {
            (None, Some(user)) => json!({ "user_id": user, "display_name": fresh.assignee_label }),
            (Some(id), _) => TaskflowAgent::objects()
                .filter(taskflow_agent::ID.eq(id))
                .first()
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
                .map(|a| json!({ "agent_id": a.id, "display_name": a.display_name }))
                .unwrap_or_else(|| json!({ "agent_id": id, "display_name": fresh.assignee_label })),
            (None, None) => serde_json::Value::Null,
        };
        // The MCP shows agents `detail`, so the holder is named in it too.
        let who = match (holder["display_name"].as_str(), holder["agent_id"].as_i64(), holder["user_id"].as_i64()) {
            (Some(name), Some(id), _) => format!("{name} (agent:{id})"),
            (Some(name), None, Some(id)) => format!("{name} (user:{id})"),
            (None, Some(id), _) => format!("agent:{id}"),
            (None, None, Some(id)) => format!("user:{id}"),
            _ => "Someone else".to_string(),
        };
        return Ok((
            StatusCode::CONFLICT,
            Json(json!({
                "error": "already_claimed",
                "detail": format!("{who} already holds this task. Don't work on it: pick another task, or ask the holder or a human to reassign it."),
                "holder": holder,
            })),
        )
            .into_response());
    }
    // `update_values` fires only bulk_post_save; realtime listens to post_save.
    crate::emit::emit_post_save(&fresh).await;

    emit_task_activity(
        agent.project_id,
        fresh.id,
        TaskflowActorKind::Agent,
        None,
        Some(agent.agent_id),
        agent.display_name.clone(),
        "claimed_task",
        Some(task_label(&fresh)),
    )
    .await?;

    // #1129: claiming succeeds as a soft rule — open blockers ride along as
    // `warnings` on the task, never a refusal. A human may know better.
    Ok((StatusCode::OK, Json(task_with_warnings(&fresh, agent.project_id).await?)).into_response())
}

/// #1078 / v3 group 9: change an existing agent's capabilities without a new
/// key. The body is the whole new state: `scopes` (grants beyond the defaults)
/// and `denied_scopes` (defaults switched off), each validated against the
/// same allowlists as `link` (unknown names are a 400). Owners and admins of
/// the agent's project only. It rewrites every ACTIVE credential of the agent;
/// `RequireAgent` reads the credential on every call, so it takes effect on the
/// agent's next call.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentScopesInput {
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub denied_scopes: Vec<String>,
}

/// `PATCH /api/taskflow/agents/{agent}/scopes` (human, owner/admin)
pub async fn set_agent_scopes(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(agent_id): Path<i64>,
    Json(input): Json<AgentScopesInput>,
) -> Result<Response, StatusCode> {
    let agent = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;
    let member = TaskflowProjectMember::objects()
        .filter(
            taskflow_project_member::PROJECT.eq(agent.project.id())
                & taskflow_project_member::USER.eq(user_id)
                & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let Some(member) = member else {
        return Err(StatusCode::NOT_FOUND); // not your project: no existence leak
    };
    if !matches!(member.role, TaskflowProjectRole::Owner | TaskflowProjectRole::Admin) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "owner_or_admin_only", "detail": "Only project owners and admins can change an agent's capabilities." })),
        )
            .into_response());
    }
    let scopes = match crate::scopes::normalize_scopes(&input.scopes) {
        Ok(s) => s,
        Err(offending) => {
            return Ok((StatusCode::BAD_REQUEST, Json(json!({ "error": "unknown_scope", "scope": offending }))).into_response());
        }
    };
    let denied = match crate::scopes::normalize_denied(&input.denied_scopes) {
        Ok(d) => d,
        Err(offending) => {
            return Ok((StatusCode::BAD_REQUEST, Json(json!({ "error": "unknown_capability", "capability": offending }))).into_response());
        }
    };
    // The state before, for the audit row (#1078 review).
    let active = || {
        TaskflowAgentCredential::objects()
            .filter(crate::models::taskflow_agent_credential::AGENT.eq(agent.id) & crate::models::taskflow_agent_credential::STATUS.eq("active"))
    };
    let before = active().first().await.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let before_caps = before.as_ref().map(|c| {
        crate::scopes::effective_capabilities(
            &crate::scopes::parse_scopes(c.scopes.as_deref()),
            &crate::scopes::parse_denied(c.denied_scopes.as_deref()),
        )
    });

    let mut v = serde_json::Map::new();
    v.insert("scopes".into(), json!(scopes));
    v.insert("denied_scopes".into(), json!(denied));
    let updated = TaskflowAgentCredential::objects()
        .filter(crate::models::taskflow_agent_credential::AGENT.eq(agent.id) & crate::models::taskflow_agent_credential::STATUS.eq("active"))
        .update_values(v)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let granted = crate::scopes::parse_scopes(scopes.as_deref());
    let denied_list = crate::scopes::parse_denied(denied.as_deref());
    let after_caps = crate::scopes::effective_capabilities(&granted, &denied_list);

    // Live: the column update fires no post_save, so emit it per credential
    // (other open tabs refresh their scopes).
    for c in active().fetch().await.map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)? {
        crate::emit::emit_post_save(&c).await;
    }
    // Audit: who changed what, capability names only (#1078 review). Skipped
    // when nothing changed.
    if before_caps.as_ref() != Some(&after_caps) {
        let label = if member.display_name.trim().is_empty() { format!("user {user_id}") } else { member.display_name.clone() };
        let before_list = before_caps.unwrap_or_default();
        let removed: Vec<&String> = before_list.iter().filter(|c| !after_caps.contains(c)).collect();
        let added: Vec<&String> = after_caps.iter().filter(|c| !before_list.contains(c)).collect();
        let show = |l: &[&String]| if l.is_empty() { "none".to_string() } else { l.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ") };
        TaskflowTaskActivity::objects()
            .create(TaskflowTaskActivity {
                id: 0,
                project: agent.project.clone(),
                task: None,
                actor_kind: TaskflowActorKind::User,
                actor_user: Some(ForeignKey::new(user_id)),
                actor_agent_id: None,
                actor_label: label,
                action: "agent_capabilities_changed".to_string(),
                body_markdown: Some(format!(
                    "{}'s capabilities: removed {}; added {}",
                    agent.display_name,
                    show(&removed),
                    show(&added)
                )),
                metadata_json: Some(
                    json!({ "agent_id": agent.id, "before": before_list, "after": after_caps }).to_string(),
                ),
                created_at: None,
            })
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    }

    Ok(Json(json!({
        "agent_id": agent.id,
        "scopes": granted,
        "denied_scopes": denied_list,
        "capabilities": crate::scopes::effective_capabilities(&granted, &denied_list),
        "credentials_updated": updated,
    }))
    .into_response())
}

/// The review body's cap — the model stores it in a 12000-char column. Reject at
/// the edge (400) rather than let the DB truncate or error.
const MAX_REVIEW_BODY_CHARS: usize = 12_000;

/// The body of both review routes. `decision` is required; `body_markdown` is an
/// optional note. The reviewer identity comes from the auth gate (human vs
/// agent), never a body field — there is nothing to forge.
#[derive(Debug, Deserialize)]
pub struct ReviewInput {
    pub decision: TaskflowReviewDecision,
    #[serde(default)]
    pub body_markdown: Option<String>,
}

/// Insert `agent_id`'s roster row into `channel_id` unless it is already there.
///
/// The existence check is load-bearing, not just an optimization: the
/// `(channel, user)` unique index does NOT dedupe agent rows — `user` is NULL
/// for them, and SQL treats NULLs as distinct — so a second insert would leave
/// the channel with two identical agent members.
pub(crate) async fn ensure_agent_channel_row(
    project_id: i64,
    channel_id: i64,
    agent_id: i64,
    agent_label: &str,
) -> Result<(), StatusCode> {
    let already_rostered = TaskflowAgentChannelMember::objects()
        .filter(
            taskflow_agent_channel_member::CHANNEL.eq(channel_id)
                & taskflow_agent_channel_member::AGENT.eq(agent_id),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .is_some();

    if !already_rostered {
        TaskflowAgentChannelMember::objects()
            .create(TaskflowAgentChannelMember {
                id: 0,
                project: ForeignKey::new(project_id),
                channel: ForeignKey::new(channel_id),
                member_kind: TaskflowChannelMemberKind::Agent,
                user: None,
                agent: Some(ForeignKey::new(agent_id)),
                display_name: agent_label.to_string(),
                role: "agent".to_string(),
                joined_at: None,
            })
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    }

    Ok(())
}

/// Insert `user_id`'s roster row into `channel_id` unless it is already there.
///
/// The `(channel, user)` unique index makes the check redundant for a single
/// writer, but the caller is also the reused-room path in `create_channel`,
/// where a second insert would be a hard 500 rather than a duplicate — and the
/// callers here are non-transactional, so a race between two callers is exactly
/// what the index would reject. Same shape as `ensure_agent_channel_row`.
pub(crate) async fn ensure_user_channel_row(
    project_id: i64,
    channel_id: i64,
    user_id: i64,
    display_name: &str,
) -> Result<(), StatusCode> {
    let already_rostered = TaskflowAgentChannelMember::objects()
        .filter(
            taskflow_agent_channel_member::CHANNEL.eq(channel_id)
                & taskflow_agent_channel_member::USER.eq(user_id),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .is_some();

    if !already_rostered {
        TaskflowAgentChannelMember::objects()
            .create(TaskflowAgentChannelMember {
                id: 0,
                project: ForeignKey::new(project_id),
                channel: ForeignKey::new(channel_id),
                member_kind: TaskflowChannelMemberKind::User,
                user: Some(ForeignKey::new(user_id)),
                agent: None,
                display_name: display_name.to_string(),
                role: CHANNEL_ROLE_MEMBER.to_string(),
                joined_at: None,
            })
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    }

    Ok(())
}

/// A channel serialized for the create-channel responses, with its roster
/// attached — the shape `create_channel` has always answered with.
async fn channel_json_with_members(
    channel: &TaskflowAgentChannel,
) -> Result<serde_json::Value, StatusCode> {
    let members = TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::CHANNEL.eq(channel.id))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let mut value = serde_json::to_value(channel).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if let serde_json::Value::Object(map) = &mut value {
        map.insert("members".to_string(), json!(members));
    }
    Ok(value)
}

/// The public room's title. Cosmetic, like the design room's: nothing selects a
/// room by name (the two markers do), so the title must not be load-bearing.
const PUBLIC_ROOM_TITLE: &str = "Project room";

/// The design room's title. Cosmetic on purpose: nothing in the code selects the
/// room by name — `find_design_room` selects by the `is_design` MARKER — so the
/// title carries no meaning and must not be tuned to dodge a sort. (A `"Design…"`
/// name sorts before `"Project room"`, which is the latent title-based selection
/// bug the frontend fixes by selecting on the marker; naming around it here
/// would hide it.)
const DESIGN_ROOM_TITLE: &str = "Design room";

/// Find THE public room of `project`: the channel MARKED `is_public`, or `None`
/// when the project has none.
///
/// **By property only — no fallback and no ordering.** Both restrictions are the
/// point of the markers. A fallback ("else the earliest non-DM room") answers
/// with some OTHER room whenever the marked one is missing — a design room, a
/// user's #42 Group, a task room — and the caller cannot tell, so a read or a
/// write lands in a conversation nobody meant. "This project has no public room"
/// has to be observable, because the callers' next move differs: `create_channel`
/// creates the pair, `apply_review` ensures the pair, and a read surface shows
/// nothing rather than the wrong thing.
pub(crate) async fn find_public_room(project_id: i64) -> Result<Option<TaskflowAgentChannel>, StatusCode> {
    TaskflowAgentChannel::objects()
        .filter(
            taskflow_agent_channel::PROJECT.eq(project_id)
                & taskflow_agent_channel::IS_PUBLIC.eq(true),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

/// Find THE design room of `project`: the channel MARKED `is_design`, or `None`.
///
/// Same "no fallback, no ordering" contract as `find_public_room`, for the same
/// reason — the two finders are deliberately symmetric, and each is the reason
/// the other cannot be replaced by a looser query.
pub(crate) async fn find_design_room(project_id: i64) -> Result<Option<TaskflowAgentChannel>, StatusCode> {
    TaskflowAgentChannel::objects()
        .filter(
            taskflow_agent_channel::PROJECT.eq(project_id)
                & taskflow_agent_channel::IS_DESIGN.eq(true),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

/// Roster every agent this project already has onto `channel_id`.
///
/// Run on EVERY `ensure_project_rooms` call, not only when a room is being
/// created: an agent linked before the room existed is otherwise missing from its
/// roster, and the user's rule is that an agent in a project belongs to both
/// rooms — so a caller must never observe a room without its seats, including one
/// another caller created a moment ago. Idempotent per agent (see
/// `ensure_agent_channel_row`), which is what makes running it every time safe.
pub async fn ensure_project_agents_rostered(
    project_id: i64,
    channel_id: i64,
) -> Result<(), StatusCode> {
    // Two reads regardless of how many agents there are, so this is cheap enough
    // to be part of the invariant on every `ensure_project_rooms` call rather than
    // a creation-only step. A creation-only version left a race: a caller that
    // took a room another caller was still creating observed it without its seats.
    let agents = TaskflowAgent::objects()
        .filter(taskflow_agent::PROJECT.eq(project_id))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let rostered: HashSet<i64> = TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::CHANNEL.eq(channel_id))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .into_iter()
        .filter_map(|m| m.agent.as_ref().map(|fk| fk.id()))
        .collect();

    for agent in agents {
        if rostered.contains(&agent.id) {
            continue;
        }
        ensure_agent_channel_row(project_id, channel_id, agent.id, &agent.display_name).await?;
    }
    Ok(())
}

/// Ensure BOTH of a project's rooms exist — the public room (`is_public`) and the
/// design room (`is_design`) — and return them as `(public, design)`.
///
/// This is the ONLY place either room is created, and the invariant is "both, or
/// neither" in the sense that matters: every caller asks for the PAIR, so no
/// surface can end up depending on a room the other surfaces never made. This is
/// deliberately not a transaction — the two creates are separate writes and a
/// failure between them leaves the first room in place. That partial state is
/// safe rather than special-cased, because the same call repairs it on its next
/// run (the finder for the half that exists answers, the other half is created).
///
/// ## Idempotence is what makes the three layers trustworthy
///
/// It is driven from three independent places — the project write signals
/// (`signals::subscribe`), the `on_ready` backfill, and `link_agent` — any of
/// which may run first, twice, or not at all. Rather than the layers having to
/// agree, each one just calls this, and this enforces the invariant: a missing
/// room, a room that predates the markers, a failed transaction or a signal
/// that never arrived are all self-healing on the next call.
///
/// ## Adopting a room that predates the markers
///
/// A project room created before `is_public` existed carries BOTH markers false,
/// which is indistinguishable from a user's room — the very ambiguity the
/// markers remove. So when a project has no marked public room but DOES have an
/// unmarked `kind = Project` room, that room is MARKED, never duplicated: a
/// duplicate would leave the project with two "public" rooms and the old one
/// orphaned from design and review traffic. The legacy room is identified as the
/// earliest `Project`-kind room that is not the design room, and that ordering
/// is bounded on purpose: before the markers the only Project-kind room a
/// project could have was the one get-or-create made, and this branch can fire
/// at most once per project (nothing ever CLEARS `is_public`). The finders
/// themselves stay order-free; the ordering lives here, where the choice is
/// whether to adopt, not which room to answer with.
///
/// ## Roster rows
///
/// A room created here gets every agent the project already has on its roster
/// (see `ensure_project_agents_rostered`), mirroring what `link_agent` does for
/// an agent added later. Users are rostered by the paths that speak for them
/// (`create_channel` rosters its caller); project membership alone already grants
/// read and post access to a project-wide room, so no build of the rooms needs
/// a user roster row to be visible.
pub async fn ensure_project_rooms(
    project_id: i64,
) -> Result<(TaskflowAgentChannel, TaskflowAgentChannel), StatusCode> {
    // Public first, then design: the design room is created knowing the public
    // one already exists, so the two can never both be missing when one is
    // created, and the adoption of a legacy room never has to reason about a
    // design room it just made.
    let public = match find_public_room(project_id).await? {
        Some(room) => room,
        None => match oldest_unmarked_room(project_id).await? {
            Some(legacy) => {
                let mut legacy = legacy;
                legacy.is_public = true;
                match TaskflowAgentChannel::objects().save(legacy).await {
                    Ok(room) => room,
                    // Another caller marked a room between the find and the save.
                    // Its room IS the public room; this one takes it rather than
                    // creating a second (the marker guard is what turns that race
                    // into this error instead of two public rooms).
                    Err(_) => find_public_room(project_id)
                        .await?
                        .ok_or(StatusCode::INTERNAL_SERVER_ERROR)?,
                }
            }
            None => {
                let created = TaskflowAgentChannel::objects()
                    .create(TaskflowAgentChannel {
                        id: 0,
                        project: ForeignKey::new(project_id),
                        title: PUBLIC_ROOM_TITLE.to_string(),
                        topic: Some(
                            "Shared room for humans and agents in this project.".to_string(),
                        ),
                        kind: TaskflowChannelKind::Project,
                        task: None,
                        created_by_user: None,
                        created_by_agent: None,
                        archived: false,
                        is_public: true,
                        is_design: false,
                        avatar: None,
                        created_at: None,
                    })
                    .await;
                match created {
                    Ok(room) => room,
                    // Another caller created the public room first (the marker
                    // guard turned this race into an error instead of two public
                    // rooms). Its room IS the public room; this one takes it.
                    Err(_) => find_public_room(project_id)
                        .await?
                        .ok_or(StatusCode::INTERNAL_SERVER_ERROR)?,
                }
            }
        },
    };

    let design = match find_design_room(project_id).await? {
        Some(room) => room,
        None => {
            let created = TaskflowAgentChannel::objects()
                .create(TaskflowAgentChannel {
                    id: 0,
                    project: ForeignKey::new(project_id),
                    title: DESIGN_ROOM_TITLE.to_string(),
                    topic: Some("The design conversation for this project.".to_string()),
                    kind: TaskflowChannelKind::Project,
                    task: None,
                    created_by_user: None,
                    created_by_agent: None,
                    archived: false,
                    is_public: false,
                    is_design: true,
                    avatar: None,
                    created_at: None,
                })
                .await;
            match created {
                Ok(room) => room,
                // Another caller created the design room first: it is THE design
                // room, and the room-scoped work that follows (rosters, the
                // adoption re-check) runs for it below, exactly as it does for a
                // room this call created.
                Err(_) => find_design_room(project_id)
                    .await?
                    .ok_or(StatusCode::INTERNAL_SERVER_ERROR)?,
            }
        }
    };

    // The rooms' ROSTERS are part of the invariant, so they are re-checked on every
    // call for the same reason the adoption is: a caller must never observe a room
    // without its seats. It cannot drift in practice (`link_agent` rosters at link
    // time and nothing removes an agent from a channel), and it is two indexed
    // reads per room when nothing is missing.
    ensure_project_agents_rostered(project_id, public.id).await?;
    // #1478: agents are NOT seated in the design room wholesale (every agent
    // then received the whole design conversation). They join by being
    // addressed there and replying, or by being added.

    // Ruling 2's adoption, run on EVERY call rather than gated on the creation of
    // the design room, and never fatal.
    //
    // Retryable, because the creation-gated version was not: a transient failure
    // there (a SQLite lock, a concurrent writer — realistic on the first boot
    // sweep, where every project's rooms are built at once) left the history
    // un-moved FOREVER, since the room now existed and no later call re-ran it.
    // That is the opposite of the self-healing claim the rest of this function
    // makes. The move is idempotent and its candidate query is bounded by the
    // destination (see `adopt_design_history`), so in the steady state — nothing
    // left to adopt — re-checking on every ensure is one indexed SELECT over zero
    // rows, and it repairs a previously failed adoption on the next layer that
    // runs.
    //
    // CORRECTION (final whole-branch review): this comment used to justify the
    // same call as "costs two indexed SELECTs", and that was not a lower bound —
    // it was a claim the code did not meet. The candidate query was indexed but
    // unbounded: it fetched every `is_design` message of the project as FULL rows
    // (`body_markdown` included, capped at ~10 MiB each) and discarded all but the
    // candidates in Rust. Since the flag became derived from the destination,
    // every message in the design room is a hit, so the steady state was the
    // whole design conversation read and dropped on every project write (rename,
    // status change, dashboard PATCH, GitHub link), every `link_agent`, every
    // channel request, every review, and the boot sweep for every project. That
    // is why it was a correctness risk rather than a performance preference:
    // `umbral_core::signals` bounds an async subscriber at 30 s and DROPS the
    // future on expiry, so a large enough design history could cancel an ensure
    // mid-flight. The predicate now lives in the SQL above.
    //
    // Non-fatal, because the rooms are the caller's business and the history move
    // is not: a failure here must never make a caller believe the rooms are
    // missing. `link_agent` shows why that matters — its `Err(_)` arm skips BOTH
    // roster writes, so a failed adoption used to leave a freshly linked agent
    // un-rostered in a room that had just been created for it.
    if let Err(status) = adopt_design_history(project_id, design.id).await {
        tracing::warn!(
            project = project_id,
            room = design.id,
            status = status.as_u16(),
            "design history not adopted; the rooms are fine and the next ensure call will retry"
        );
    }

    Ok((public, design))
}

/// The candidate for marker adoption: the oldest `Project`-kind room of
/// `project` that is not already the design room, or `None` when the project has
/// no such row.
///
/// This exists ONLY for rows that predate the markers; see
/// [`ensure_project_rooms`] for why the ordering is bounded and why the finders
/// themselves stay order-free. The design room is excluded explicitly — it is a
/// `Project`-kind room too, and adopting it as the public room would leave the
/// project with no shared room at all.
async fn oldest_unmarked_room(
    project_id: i64,
) -> Result<Option<TaskflowAgentChannel>, StatusCode> {
    let channels = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::PROJECT.eq(project_id))
        .order_by(taskflow_agent_channel::ID.asc())
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(channels
        .into_iter()
        .find(|c| c.kind == TaskflowChannelKind::Project && !c.is_design))
}

/// Ruling 1's adoption: re-point the project's existing design messages into the
/// design room, and return how many moved. Idempotent, and run on EVERY ensure
/// call rather than once at the room's creation — see [`ensure_project_rooms`]
/// for why the retry matters more than the saving.
///
/// Two restrictions, both deliberate:
///
///   * **Only this project's messages** (`project = project_id`), never another
///     project's — the room is one project's conversation.
///   * **Only messages in SHARED rooms.** `is_design` was a client-declared flag,
///     so a message posted in a DM or a #42 Group could carry it. This room is
///     project-wide visible, so re-pointing one of those would publish a private
///     conversation — the message stays where its roster can read it and nowhere
///     else. What comes along is the design conversation proper, which
///     `models.rs` records as having lived in the project room.
///
/// The predicate also excludes messages already in `room_id`, which is what makes
/// a repeat call a no-op rather than a re-write. That is not belt-and-braces any
/// more: the caller runs this on every ensure call, so this clause is the whole
/// reason the steady state has nothing to adopt.
///
/// Of those three clauses, only the shared-room restriction is observable: a
/// channel belongs to exactly one project, so `m.channel` being one of this
/// project's channels already implies `m.project = project_id`, and the
/// `room_id` clause only ever spares a no-op UPDATE. The project scope and the
/// `room_id` clause are kept as belt-and-braces on a bulk write that moves other
/// people's messages — and are knowingly not pinned by a test, because no state
/// the ORM can produce distinguishes them.
///
/// Attachments move with their message: `TaskflowMessageAttachment.channel` is
/// denormalized from the message *for the REST scope*, so a message that moves
/// without its attachments leaves its files resolvable only through the room it
/// came from.
async fn adopt_design_history(project_id: i64, room_id: i64) -> Result<u64, StatusCode> {
    let shared_channel_ids: Vec<i64> = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::PROJECT.eq(project_id))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .into_iter()
        .filter(|c| {
            !matches!(
                c.kind,
                TaskflowChannelKind::Direct | TaskflowChannelKind::Group
            )
        })
        .map(|c| c.id)
        .collect();

    // The WHOLE candidate predicate is in SQL, and that is the point of this
    // query rather than a style preference: `.fetch()` materialises FULL rows —
    // every column, `body_markdown` included, which `models.rs` caps at ~10 MiB
    // each — so a filter applied in Rust *after* the fetch pays for every row it
    // then throws away. This runs on every `ensure_project_rooms` call, and since
    // `is_design` is now derived from the destination, every message in the
    // design room is a hit: filtering in Rust made the steady state "fetch the
    // entire design conversation on every project write, every link, every
    // channel request, every review, and the boot sweep for every project, then
    // drop all of it". See `ensure_project_rooms` for why that is a correctness
    // risk (the signal subscriber's 30 s deadline) and not just waste.
    //
    // The two clauses are the ones the doc above describes, unchanged — only
    // their SIDE moved. `channel` is NOT NULL on this model, so `ne` matches the
    // Rust `!=` exactly, and an empty `shared_channel_ids` renders as `1 = 2`
    // (sea-query's empty-`IN` form) rather than invalid `IN ()`.
    let ids: Vec<i64> = TaskflowAgentMessage::objects()
        .filter(
            taskflow_agent_message::PROJECT.eq(project_id)
                & taskflow_agent_message::IS_DESIGN.eq(true)
                // Already in this room: the no-op guard.
                & taskflow_agent_message::CHANNEL.ne(room_id)
                // Shared rooms only, so a DM or a #42 Group is never repointed
                // into a project-wide room.
                & taskflow_agent_message::CHANNEL.in_(&shared_channel_ids),
        )
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .into_iter()
        .map(|m| m.id)
        .collect();

    if ids.is_empty() {
        return Ok(0);
    }

    let moved = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::ID.in_(&ids))
        .update_values(
            json!({ "channel": room_id })
                .as_object()
                .cloned()
                .unwrap_or_default(),
        )
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    TaskflowMessageAttachment::objects()
        .filter(taskflow_message_attachment::MESSAGE.in_(&ids))
        .update_values(
            json!({ "channel": room_id })
                .as_object()
                .cloned()
                .unwrap_or_default(),
        )
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    Ok(moved)
}

/// #1128 slice C: the optional CI approval gate. When the project opts in
/// (`block_on_failing_ci`) and this task's CACHED verdict is `failing`, an
/// approval is refused with 409 `checks_failing` — before any review row
/// exists, so a retry after fixing CI records exactly one review.
/// Changes-requested is never gated; pending/missing verdicts don't block.
async fn ci_approval_refusal(
    task: &TaskflowTask,
    decision: TaskflowReviewDecision,
) -> Option<(StatusCode, Json<serde_json::Value>)> {
    if !matches!(decision, TaskflowReviewDecision::Approved) || task.ci_state.as_deref() != Some("failing") {
        return None;
    }
    let project = match TaskflowProject::objects()
        .filter(taskflow_project::ID.eq(task.project.id()))
        .first()
        .await
    {
        Ok(Some(p)) => p,
        Ok(None) => return None,
        Err(e) => {
            tracing::warn!(task = task.id, error = %e, "ci gate: project load failed; approval not gated");
            return None;
        }
    };
    if !project.block_on_failing_ci {
        return None;
    }
    let failing: Vec<String> = task
        .ci_failing_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
        .unwrap_or_default();
    let names = if failing.is_empty() {
        "there are failing checks".to_string()
    } else {
        format!("CI is failing ({})", failing.join(", "))
    };
    Some((
        StatusCode::CONFLICT,
        Json(json!({
            "error": "checks_failing",
            "detail": format!("{names} — this project's setting blocks approval while CI fails. Fix the checks (or turn the setting off) and approve again."),
            "ci": {
                "state": "failing",
                "url": task.ci_url.clone().or_else(|| task.github_pr_url.clone()),
                "checked_at": task.ci_checked_at,
                "failing": failing,
            },
        })),
    ))
}

/// The shared core of both review routes. Records the review, transitions the
/// task, reports back to the assigned agent, and logs the activity — the only
/// difference between the human and agent routes is the resolved reviewer
/// identity, which the caller passes in already derived from its auth gate.
async fn apply_review(
    task: TaskflowTask,
    reviewer_kind: TaskflowChannelMemberKind,
    reviewer_user: Option<i64>,
    reviewer_agent: Option<i64>,
    reviewer_label: String,
    input: ReviewInput,
) -> Result<Response, StatusCode> {
    let body = input
        .body_markdown
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    if let Some(b) = &body {
        if b.chars().count() > MAX_REVIEW_BODY_CHARS {
            return Err(StatusCode::BAD_REQUEST);
        }
    }

    let project_id = task.project.id();
    let decision = input.decision;

    // 1/2. Record the review with the resolved reviewer identity.
    let review = TaskflowTaskReview::objects()
        .create(TaskflowTaskReview {
            id: 0,
            project: task.project.clone(),
            task: ForeignKey::new(task.id),
            reviewer_kind,
            reviewer_user: reviewer_user.map(ForeignKey::new),
            reviewer_agent: reviewer_agent.map(ForeignKey::new),
            reviewer_label: reviewer_label.clone(),
            decision,
            body_markdown: body.clone(),
            created_at: None,
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // 3. Transition the task: approved → done, changes_requested → in_progress.
    let new_status = match decision {
        TaskflowReviewDecision::Approved => TaskflowTaskStatus::Done,
        TaskflowReviewDecision::ChangesRequested => TaskflowTaskStatus::InProgress,
    };
    let mut task = task;
    task.status = new_status;
    task.updated_at = Some(chrono::Utc::now());
    let task = TaskflowTask::objects()
        .save(task)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // A human-readable verdict for both the report-back message and the activity.
    let decision_label = match decision {
        TaskflowReviewDecision::Approved => "approved",
        TaskflowReviewDecision::ChangesRequested => "changes requested",
    };

    // #1098: this review answers every open request on the task that named THIS
    // reviewer. The review is already durable, so a failure here is logged, not
    // turned into a 500 whose retry would record a second review.
    let reviewer_id = reviewer_user.or(reviewer_agent).unwrap_or_default();
    if let Err((status, _)) = crate::review_requests::answer_open_requests(
        &task,
        reviewer_kind,
        reviewer_id,
        review.id,
        decision_label,
        task.assigned_agent_id.or(task.operator_agent_id),
    )
    .await
    {
        tracing::warn!(task = task.id, %status, "open review requests not answered");
    }

    // 4. Report back to the responsible agent: a message in the project room
    // referencing the task, directed at that agent so it surfaces in its pane
    // (live via SSE, the reconnect catch-up, or check_messages). Only when the
    // task has a responsible agent (assignee OR operator) — otherwise the review
    // still stands, the message is skipped. The create auto-emits the realtime
    // event (the message model is Exposed).
    // The agent responsible for the task: the assignee if set, else the operator.
    // Most tasks are operator-only, so gating on `assigned_agent_id` alone (as it
    // did) meant a review on them notified nobody (#37).
    //
    // The room is ENSURED rather than merely looked up, and it is the room
    // MARKED `is_public`, never "whatever shared room exists". Both halves are
    // the fix for the same bug: with a design room and user-created rooms in a
    // project, a loose lookup answers with one of those, and review feedback
    // lands in a conversation the reviewer never meant — or, when no shared room
    // exists at all, the report-back silently vanishes, which is the failure the
    // room-ensuring paths exist to prevent.
    if let Some(recipient_agent) = task.assigned_agent_id.or(task.operator_agent_id) {
        let room = match ensure_project_rooms(project_id).await {
            // The PUBLIC room, by its marker — the room the review conversation
            // belongs in.
            Ok((public, _design)) => Some(public),
            Err(_) => {
                // The review itself is already recorded and the task already
                // transitioned above, so the report-back is the only thing at
                // stake: log the skip instead of turning a durable review into a
                // 500 whose retry would record a second one.
                tracing::warn!(
                    project = project_id,
                    task = task.id,
                    "could not ensure the project's rooms; the review report-back was skipped"
                );
                None
            }
        };
        if let Some(channel) = room {
            let mut message_body = format!("Review: **{decision_label}** on _{}_.", task.title);
            if let Some(b) = &body {
                message_body.push_str("\n\n");
                message_body.push_str(b);
            }
            TaskflowAgentMessage::objects()
                .create(TaskflowAgentMessage {
            thread_root: None,
            in_channel: true,
                    id: 0,
                    project: channel.project.clone(),
                    channel: ForeignKey::new(channel.id),
                    task: Some(ForeignKey::new(task.id)),
                    sender_kind: reviewer_kind,
                    sender_user: reviewer_user.map(ForeignKey::new),
                    sender_agent: reviewer_agent.map(ForeignKey::new),
                    // Direct it at the responsible agent (#29) so the review lands
                    // in that agent's pane, not broadcast to every connected agent.
                    target_agent: Some(ForeignKey::new(recipient_agent)),
                    // #29: mirror the single target as a one-agent `targets` array
                    // so the new field agrees with the derived `target_agent`.
                    targets: Some(
                        serde_json::to_string(&vec![MessageTarget {
                            kind: "agent".into(),
                            id: recipient_agent,
                        }])
                        .unwrap_or_else(|_| "[]".into()),
                    ),
                    sender_label: reviewer_label.clone(),
                    body_markdown: message_body,
                    priority: TaskflowMessagePriority::Normal,
                    // Derived from the destination, like both send paths — never
                    // hardcoded. The room resolved above IS the public room, so
                    // this is `false` today; reading the marker off the row that
                    // was actually resolved is what keeps it true if the
                    // report-back is ever pointed somewhere else (a hardcoded
                    // `false` would then store a flag that lies about the
                    // destination).
                    is_design: channel.is_design,
                    client_nonce: None,
                    edited_at: None,
                    reply_to: None,
                    questions: None,
                    created_at: None,
                })
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        }
    }

    // 5. Log the review on the task's activity stream.
    let actor_kind = match reviewer_kind {
        TaskflowChannelMemberKind::User => TaskflowActorKind::User,
        TaskflowChannelMemberKind::Agent => TaskflowActorKind::Agent,
    };
    emit_task_activity(
        project_id,
        task.id,
        actor_kind,
        reviewer_user,
        reviewer_agent,
        reviewer_label,
        "reviewed",
        // Carry the reviewer's note, not just the verdict: the activity stream is
        // the agent's fallback channel for discovering a review, and "changes
        // requested" without the note tells it nothing about what to change.
        Some(match &body {
            Some(b) => format!("{decision_label}: {b}"),
            None => decision_label.to_string(),
        }),
    )
    .await?;

    Ok((StatusCode::OK, Json(review)).into_response())
}

/// `POST /api/taskflow/tasks/{task}/review` (human-authed) — a human reviews a
/// task. The caller must be an ACTIVE member of the task's project (else 403).
/// Records the review (reviewer_kind = user), transitions the task, reports back
/// to the assigned agent, and logs the activity.
pub async fn review_task(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(task_id): Path<i64>,
    Json(input): Json<ReviewInput>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    let task = load_task(task_id).await.map_err(|s| (s, Json(json!({}))))?;

    // Access gate: an ACTIVE project member of the task's project, read from the
    // table, never trusted from the request. Absent → 403. Mirrors `send_message`.
    let member = TaskflowProjectMember::objects()
        .filter(
            taskflow_project_member::PROJECT.eq(task.project.id())
                & taskflow_project_member::USER.eq(user_id)
                & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
        )
        .first()
        .await
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({}))))?
        .ok_or((StatusCode::FORBIDDEN, Json(json!({}))))?;

    // #1128: the optional CI gate runs before anything is recorded.
    if let Some(refusal) = ci_approval_refusal(&task, input.decision).await {
        return Err(refusal);
    }

    apply_review(
        task,
        TaskflowChannelMemberKind::User,
        Some(user_id),
        None,
        member.display_name,
        input,
    )
    .await
    .map_err(|s| (s, Json(json!({}))))
}

/// `POST /api/taskflow/tasks/{task}/agent/review` (agent-authed) — the agent
/// counterpart of [`review_task`]. The task must be in the agent's project (else
/// 403). Records the review (reviewer_kind = agent), transitions the task, reports
/// back to the assigned agent, and logs the activity.
pub async fn review_task_as_agent(
    RequireAgent(agent): RequireAgent,
    Path(task_id): Path<i64>,
    Json(input): Json<ReviewInput>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    agent.require(crate::scopes::REVIEWS_WRITE).map_err(|e| e.into_status_json())?;
    let task = load_task_in_project(task_id, agent.project_id)
        .await
        .map_err(|s| (s, Json(json!({}))))?;
    // #1128: the same CI gate as the human route, with its JSON body intact
    // so the MCP surfaces `checks_failing` + the failing names to the agent.
    if let Some(refusal) = ci_approval_refusal(&task, input.decision).await {
        return Err(refusal);
    }
    apply_review(
        task,
        TaskflowChannelMemberKind::Agent,
        None,
        Some(agent.agent_id),
        agent.display_name.clone(),
        input,
    )
    .await
    .map_err(|s| (s, Json(json!({}))))
}

// ---------------------------------------------------------------------------
// Stage 5 — agent-authed activity ingest. An agent (via Claude Code hooks)
// posts its REAL actions (tool calls, session start/stop, ...) as
// `TaskflowTaskActivity` rows stamped with the agent's identity. Unlike the
// legacy system that only saw MCP tool calls, every row here is derived
// server-side from the authenticated credential — a trustworthy log the client
// cannot forge. Hooks fire rapidly, so the endpoint accepts either a single
// event or a batch (one request per tool call would be wasteful).
// ---------------------------------------------------------------------------

/// The model caps `action` at 120 chars and `body_markdown` at 12000. Reject at
/// the edge (400) rather than let the DB truncate or error.
///
/// `metadata_json` is deliberately NOT length-checked. It holds a tool's input,
/// and a length rule applied to the whole payload is the wrong shape: it rejects
/// (or clips) a structure because ONE field inside it is large, losing the
/// file_path and flags that identify the call along with it. The producer caps
/// the one bulk-carrying field per tool instead — a Write's `content`, a Bash
/// `command` — so what arrives is complete and parseable at whatever length it
/// naturally is. See mcp/hooks/metadata.mjs.
const MAX_ACTION_CHARS: usize = 120;
const MAX_ACTIVITY_BODY_CHARS: usize = 12_000;

/// Upper bound on events per batch. Hooks fire rapidly and coalesce many tool
/// calls into one request; the cap bounds a single request's write amplification
/// so a runaway or hostile client cannot flood the activity stream in one call.
const MAX_ACTIVITY_BATCH: usize = 200;

/// One activity event the agent reports. `action` is required (a short verb like
/// `Read`, `Edit`, `Bash`, `session_start`); the rest is optional detail. The
/// actor identity, project, and timestamp are all derived server-side from the
/// authenticated agent — never accepted here, so there is nothing to forge.
#[derive(Debug, Deserialize)]
pub struct ActivityEventInput {
    pub action: String,
    #[serde(default)]
    pub body_markdown: Option<String>,
    #[serde(default)]
    pub metadata_json: Option<String>,
    #[serde(default)]
    pub task: Option<i64>,
    /// Opt-in: also mirror this event as a comment on the task's linked GitHub
    /// issue, under the agent's owner's identity. Best-effort — it only posts
    /// when the project is linked, the task is published, and the owner is
    /// connected + opted in (`post_as_me`); otherwise it silently no-ops and the
    /// activity is still recorded. Requires a `task`.
    #[serde(default)]
    pub post_to_github: bool,
}

/// The activity endpoint accepts EITHER a single event (`{action, ...}`) OR a
/// batch (`{events: [ ... ]}`). Untagged: a body carrying `events` is a batch,
/// otherwise it is parsed as one event — the same shape as the frames endpoint.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum PostActivityInput {
    Batch { events: Vec<ActivityEventInput> },
    Single(ActivityEventInput),
}

/// Validate one event's text fields against the model caps. Empty (or
/// whitespace-only) `action` and any over-cap field is a 400 — the whole batch
/// is validated up front so it either lands whole or not at all (no partial
/// write before a bad event is discovered). Returns the trimmed action.
fn validate_activity_event(event: &ActivityEventInput) -> Result<(), StatusCode> {
    let action = event.action.trim();
    if action.is_empty() || action.chars().count() > MAX_ACTION_CHARS {
        return Err(StatusCode::BAD_REQUEST);
    }
    if let Some(body) = event.body_markdown.as_deref() {
        if body.chars().count() > MAX_ACTIVITY_BODY_CHARS {
            return Err(StatusCode::BAD_REQUEST);
        }
    }

    Ok(())
}

/// Resolve an optional task id to a link the activity may keep. The link is kept
/// ONLY IF the task exists AND belongs to `project_id` — a stale, unknown, or
/// foreign-project id drops to `None` rather than failing the event, so one bad
/// id never sinks a whole batch. Absent id stays `None` without a query.
async fn scoped_task_link(
    task_id: Option<i64>,
    project_id: i64,
) -> Result<Option<i64>, StatusCode> {
    let Some(task_id) = task_id else {
        return Ok(None);
    };
    let task = TaskflowTask::objects()
        .filter(taskflow_task::ID.eq(task_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(match task {
        Some(task) if task.project.id() == project_id => Some(task_id),
        _ => None,
    })
}

/// `POST /api/taskflow/agents/activity` (agent-authed) — ingest the agent's real
/// activity. Accepts a single event or a batch (cap [`MAX_ACTIVITY_BATCH`]). Each
/// event becomes a `TaskflowTaskActivity` stamped `actor_kind=agent`,
/// `actor_agent_id=<id>`, `actor_user=None`, `actor_label=<display_name>`,
/// `project=<agent's project>`. The `task` link is kept only if that task is in
/// the agent's project (else dropped to `None` — a stale id never fails the
/// batch). Empty or over-long `action` is a 400. Returns `{ created: <count> }`.
///
/// Realtime already exposes `task_activity` (id-only), so subscribers see each
/// new row without any change here.
pub async fn post_activity_as_agent(
    RequireAgent(agent): RequireAgent,
    Json(input): Json<PostActivityInput>,
) -> Result<Response, CapabilityError> {
    agent.require(crate::scopes::ACTIVITY_WRITE)?;
    let events = match input {
        PostActivityInput::Batch { events } => events,
        PostActivityInput::Single(event) => vec![event],
    };
    if events.is_empty() || events.len() > MAX_ACTIVITY_BATCH {
        return Err(StatusCode::BAD_REQUEST.into());
    }
    // Validate every event up front so the batch lands whole or not at all — a
    // bad action in event 3 must not leave events 1–2 already written.
    for event in &events {
        validate_activity_event(event)?;
    }
    // #1497: an EXPLICIT `post_to_github` is an agent-initiated external
    // message and needs a spent human approval per target task. Checked
    // up front with validation so a refusal writes nothing (approvals spent
    // on earlier events in the batch stay spent — re-requesting is cheap).
    // Auto-mirror below is not gated here: the project owner's per-project
    // opt-in is the standing approval for comment mirroring.
    for event in &events {
        if event.post_to_github {
            let task_link = scoped_task_link(event.task, agent.project_id).await?;
            let target = task_link.map(|t| format!("github:task:{t}")).unwrap_or_else(|| "github:activity".to_string());
            if let Err((status, body)) =
                crate::approvals::require_approval(agent.agent_id, agent.project_id, "message.external", &target).await
            {
                return Ok((status, body).into_response());
            }
        }
    }

    // #3 auto-mirror: if the agent's project has it on, comment-type activity is
    // mirrored to the issue with no per-event flag (still gated per-actor inside
    // mirror_comment). Loaded once for the batch.
    let auto_mirror = TaskflowProject::objects()
        .filter(taskflow_project::ID.eq(agent.project_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .map(|project| project.github_auto_mirror)
        .unwrap_or(false);

    let mut created = 0i64;
    for event in events {
        // Task scoping is per event: keep the link only for a task in the agent's
        // own project, else drop it (never a 400 — a stale id is not a failure).
        let task_link = scoped_task_link(event.task, agent.project_id).await?;

        // Mirror when explicitly flagged, OR when the project auto-mirrors and
        // this is a comment-type action (never mirror Read/Edit/Bash chatter).
        let should_mirror =
            event.post_to_github || (auto_mirror && is_comment_action(&event.action));
        let mirror_body = if should_mirror {
            event.body_markdown.clone()
        } else {
            None
        };

        TaskflowTaskActivity::objects()
            .create(TaskflowTaskActivity {
                id: 0,
                // Scope is the agent's own project, never accepted from the body.
                project: ForeignKey::new(agent.project_id),
                task: task_link.map(ForeignKey::new),
                actor_kind: TaskflowActorKind::Agent,
                actor_user: None,
                actor_agent_id: Some(agent.agent_id),
                actor_label: agent.display_name.clone(),
                action: event.action.trim().to_string(),
                body_markdown: event.body_markdown,
                metadata_json: event.metadata_json,
                created_at: None,
            })
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        created += 1;

        // Best-effort GitHub mirror. Requires a scoped task + non-empty body;
        // gating (linked/published/opted-in) lives in mirror_agent_comment.
        if let (Some(task_id), Some(body)) = (task_link, mirror_body) {
            if !body.trim().is_empty() {
                mirror_agent_comment(agent.agent_id, agent.project_id, task_id, &body).await;
            }
        }
    }

    Ok((StatusCode::OK, Json(json!({ "created": created }))).into_response())
}

/// Whether an activity `action` is a comment worth auto-mirroring. Kept narrow
/// on purpose — auto-mirror must never fan an agent's Read/Edit/Bash journal out
/// to the issue. Case-insensitive, trims whitespace.
fn is_comment_action(action: &str) -> bool {
    matches!(action.trim().to_ascii_lowercase().as_str(), "comment" | "commented")
}

/// Best-effort: mirror an agent's activity to the task's linked GitHub issue,
/// posting under the agent's OWNER's identity (`TaskflowAgent.linked_by`). The
/// gating — project linked, task published, owner connected + opted in — lives
/// in [`taskflow_github::mirror::mirror_comment`]. Any non-post outcome or error
/// is intentionally swallowed: the activity is already recorded, and the ingest
/// must never fail because of a GitHub hiccup or an owner who hasn't opted in.
async fn mirror_agent_comment(agent_id: i64, project_id: i64, task_id: i64, body: &str) {
    let owner = match TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id))
        .first()
        .await
    {
        Ok(Some(agent)) => agent.linked_by.map(|fk| fk.id()),
        _ => None,
    };
    let Some(owner_user_id) = owner else {
        return;
    };

    let api = taskflow_github::adapters::ReqwestGithubApi::new();
    let tokens = taskflow_github::adapters::OauthTokenSource;
    let _ = taskflow_github::mirror::mirror_comment(
        &api,
        &tokens,
        project_id,
        task_id,
        owner_user_id,
        body,
    )
    .await;
}

// ---------------------------------------------------------------------------
// Stage 6 — agent-authed READ endpoints the MCP needs. REST is human-authed, so
// these give an agent a project-scoped read surface using its own credential
// (`RequireAgent`). Every query is filtered to the agent's `project_id`, exactly
// as the write paths scope their writes — an agent can only ever see its own
// project. No new model/migration; these are pure reads over existing tables.
// ---------------------------------------------------------------------------

/// The default and hard-cap page sizes shared by the paginated read endpoints
/// (`messages`, `activity`). A request may ask for fewer, never more; a missing
/// or non-positive value falls back to the default.
const READ_LIMIT_DEFAULT: i64 = 50;
const READ_LIMIT_MAX: i64 = 200;

/// Resolve a client-supplied `?limit=` to an effective page size: clamp to
/// `[1, READ_LIMIT_MAX]`, defaulting to `READ_LIMIT_DEFAULT` when absent or
/// non-positive. Returned as `u64` for the ORM's `.limit`.
fn effective_limit(requested: Option<i64>) -> u64 {
    match requested {
        Some(n) if n > 0 => n.min(READ_LIMIT_MAX) as u64,
        _ => READ_LIMIT_DEFAULT as u64,
    }
}

/// Whether `agent_id` is on `channel`'s explicit roster (a `member_kind = agent`
/// row). The building block of channel visibility for an agent.
async fn agent_on_channel_roster(channel_id: i64, agent_id: i64) -> Result<bool, StatusCode> {
    Ok(TaskflowAgentChannelMember::objects()
        .filter(
            taskflow_agent_channel_member::CHANNEL.eq(channel_id)
                & taskflow_agent_channel_member::AGENT.eq(agent_id),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .is_some())
}

/// #1478: how much of a room an agent may see.
///
/// Before this, every `Project`-kind room (the Project room, the Design room,
/// the Database room) was open to every agent of the project, so an online
/// agent was handed other rooms' traffic it had no part in. Now:
/// - `Full`: the agent is on the room's roster, or it is THE public Project
///   room of its own project;
/// - `AddressedOnly`: any other room of its project where a message was
///   addressed to it (`target_agent`, or `targets` naming it): it reads those
///   messages and nothing else, and replying there makes it a member;
/// - `None`: everything else (other projects, rooms it has no part in).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentAccess {
    Full,
    AddressedOnly,
    None,
}

/// The messages addressed to `agent_id`: its single `target_agent`, or its id in
/// the `targets` JSON. Both serialisations in use are matched: typed structs
/// write `{"kind":"agent","id":N}`, `json!` sorts keys into `{"id":N,"kind":"agent"}`.
/// The closing `}` / the trailing `,` keep id 1 from matching id 12.
pub fn addressed_to(agent_id: i64) -> umbral::orm::Predicate<TaskflowAgentMessage> {
    taskflow_agent_message::TARGET_AGENT.eq(agent_id)
        | taskflow_agent_message::TARGETS.contains(format!("\"kind\":\"agent\",\"id\":{agent_id}}}"))
        | taskflow_agent_message::TARGETS.contains(format!("{{\"id\":{agent_id},\"kind\":\"agent\""))
}

pub async fn agent_access(
    channel: &TaskflowAgentChannel,
    agent_id: i64,
    project_id: i64,
) -> Result<AgentAccess, StatusCode> {
    if channel.project.id() != project_id {
        // A roster row in another project's room is not a way in either.
        return Ok(AgentAccess::None);
    }
    if channel.is_public || agent_on_channel_roster(channel.id, agent_id).await? {
        return Ok(AgentAccess::Full);
    }
    let addressed = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::CHANNEL.eq(channel.id) & addressed_to(agent_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .is_some();
    Ok(if addressed { AgentAccess::AddressedOnly } else { AgentAccess::None })
}

/// #1478: put `agent_id` on `channel`'s roster (no-op when already there).
/// Replying in a room where it was addressed is how an agent joins it.
pub(crate) async fn join_channel(channel: &TaskflowAgentChannel, agent_id: i64) -> Result<(), StatusCode> {
    if agent_on_channel_roster(channel.id, agent_id).await? {
        return Ok(());
    }
    let agent = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;
    TaskflowAgentChannelMember::objects()
        .create(TaskflowAgentChannelMember {
            id: 0,
            project: ForeignKey::new(channel.project.id()),
            channel: ForeignKey::new(channel.id),
            member_kind: TaskflowChannelMemberKind::Agent,
            user: None,
            agent: Some(ForeignKey::new(agent.id)),
            display_name: agent.display_name.clone(),
            role: CHANNEL_ROLE_MEMBER.to_string(),
            joined_at: None,
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(())
}

/// Whether the agent may see `channel` at all (any [`AgentAccess`] but `None`).
/// The per-message filter for `AddressedOnly` is applied where messages are read.
pub(crate) async fn agent_can_see_channel(
    channel: &TaskflowAgentChannel,
    agent_id: i64,
    project_id: i64,
) -> Result<bool, StatusCode> {
    Ok(agent_access(channel, agent_id, project_id).await? != AgentAccess::None)
}

/// `GET /api/taskflow/agents/whoami` (agent-authed) — the identity behind the
/// presented credential. Loads the authenticated `TaskflowAgent` row and returns
/// its stable identity fields, so an agent (or the MCP acting for it) can confirm
/// who it is and which project it is scoped to before doing anything else.
/// Also returns the agent's role instructions (#615) and its project's agent
/// instructions (#616), each `{markdown, updated_at}`. Additive: old MCPs ignore them.
/// #886 §2.2: the server's own clock, so an agent writing a date or weekday
/// in prose (a daily update, a report-back) never guesses one wrong. Local
/// server time with its zone name and UTC offset.
fn server_time_block() -> serde_json::Value {
    let local = chrono::Local::now();
    json!({
        "date": local.format("%Y-%m-%d").to_string(),
        "weekday": local.format("%A").to_string(),
        "time": local.format("%H:%M:%S").to_string(),
        "timezone": local.format("%Z").to_string(),
        "utc_offset": local.format("%z").to_string(),
    })
}

pub async fn whoami_as_agent(RequireAgent(agent): RequireAgent) -> Result<Response, StatusCode> {
    let row = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent.agent_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::INTERNAL_SERVER_ERROR)?;

    // Report DERIVED liveness, not the stored column. The column records the
    // agent's last declared intent and is only corrected when a session is
    // explicitly closed — so an agent whose previous process died would read its
    // own status as "busy" forever. Deriving here is a pure read: no write on a
    // GET, and no realtime event fired by a status query.
    let now = chrono::Utc::now();
    let has_live_session = live_session_count(row.id, now).await? > 0;
    let status = effective_agent_status(row.status, has_live_session);

    // #616: the project's instructions for every agent ride beside the agent's own (#615).
    let project = TaskflowProject::objects()
        .filter(taskflow_project::ID.eq(row.project.id()))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let (project_markdown, project_updated_at) = project
        .map(|p| (p.agent_instructions_markdown, p.agent_instructions_updated_at))
        .unwrap_or((None, None));
    // #1134: the agent's human's time zone, so it writes dates in their time.
    let human_timezone = match row.linked_by.as_ref().map(|u| u.id()) {
        Some(user) => taskflow_projects::models::TaskflowUserSettings::objects()
            .filter(taskflow_projects::models::taskflow_user_settings::USER.eq(user))
            .first()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .and_then(|s| s.timezone),
        None => None,
    };

    Ok((
        StatusCode::OK,
        Json(json!({
            "agent_id": row.id,
            // #1134: IANA zone of the human who linked this agent, or null.
            "human_timezone": human_timezone,
            // #886 §2.2: the server's clock at this moment — quote dates and
            // weekdays from here, never from memory.
            "server_time": server_time_block(),
            // #1192: every LIVE session carrying this identity right now —
            // more than one means another terminal shares this agent (and its
            // read cursor); close the duplicate with end_session.
            "live_sessions": live_session_refs(&own_live_sessions(row.id, row.project.id(), now).await.unwrap_or_default()),
            // #1127: the user id of this agent's human. The MCP marks a pane
            // message "from your human" only when its sender_user is this id.
            "linked_by_user": row.linked_by.as_ref().map(|u| u.id()),
            "display_name": row.display_name,
            "identifier": row.identifier,
            "project": row.project.id(),
            "status": status,
            // #1088: provider + the saved start command ride along so
            // `taskflow start` can list and run this profile anywhere.
            "provider": row.provider,
            "start_command": row.start_command,
            // #605: the capabilities THIS KEY carries, so the agent (and the MCP
            // on its behalf) knows what it may do without probing a manage route
            // and reading a 403. Empty for an ordinary key.
            "scopes": agent.scopes,
            // #700: the EFFECTIVE set — defaults minus what this key may not do,
            // plus what it was granted. This is what a caller should check; the
            // raw `scopes` list is the grant column and says nothing about
            // denials.
            "capabilities": agent.effective_capabilities(),
            // The denial column itself, so a caller can see WHY a capability is
            // missing instead of inferring it from the effective list.
            "denied_scopes": agent.denied,
            "instructions": instructions_block(
                row.instructions_markdown.as_deref(),
                row.instructions_updated_at,
            ),
            "project_instructions": instructions_block(
                project_markdown.as_deref(),
                project_updated_at,
            ),
            // #TSK1639 / #TSK1645: waking agent's due-now and next-up calendar items.
            "agenda": crate::verdicts::fetch_agent_agenda(row.project.id(), row.id, now).await,
        })),
    )
        .into_response())
}

/// Query for `GET /api/taskflow/agents/tasks`. The filters are optional:
/// `status` narrows to one `TaskflowTaskStatus` (the stored snake_case string),
/// `assigned=me` narrows to tasks claimed by THIS agent, and `limit`/`offset`
/// page the board (default 50 rows, max 200 — the same clamp the message and
/// activity reads use).
#[derive(Debug, Deserialize)]
pub struct ListTasksQuery {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub assigned: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
    #[serde(default)]
    pub offset: Option<i64>,
    /// #1129: `ready=true` — only work an agent can pick up right now:
    /// not_started, unassigned or assigned to the caller, and every blocking
    /// task done. Overrides `status`/`assigned` (they would contradict it).
    #[serde(default)]
    pub ready: Option<bool>,
}

/// #1129: a task is "complete" for dependency purposes only at `done`.
/// `partial_done` is finished-work-awaiting-review — it still blocks.
fn dependency_satisfied(status: &TaskflowTaskStatus) -> bool {
    *status == TaskflowTaskStatus::Done
}

/// #1129: the open blockers of one task — sources of `blocks` edges into it
/// whose own status is not done, ordered by id. Structure only: the board's
/// `blocked` STATUS is a person's judgement and is never derived from this.
async fn open_blocker_tasks(project: i64, task_id: i64) -> Result<Vec<TaskflowTask>, StatusCode> {
    let relations = TaskflowTaskRelation::objects()
        .filter(
            taskflow_task_relation::PROJECT.eq(project)
                & taskflow_task_relation::TARGET_TASK.eq(task_id)
                & taskflow_task_relation::KIND.eq(TaskflowTaskRelationKind::Blocks),
        )
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if relations.is_empty() {
        return Ok(Vec::new());
    }
    let source_ids: Vec<i64> = relations.iter().map(|r| r.source_task.id()).collect();
    let mut blockers = TaskflowTask::objects()
        .filter(taskflow_task::PROJECT.eq(project) & taskflow_task::ID.in_(&source_ids))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    blockers.retain(|t| !dependency_satisfied(&t.status));
    blockers.sort_by_key(|t| t.id);
    Ok(blockers)
}

/// #1129: every task id in the project with at least one open blocker.
async fn blocked_target_ids(project: i64) -> Result<HashSet<i64>, StatusCode> {
    let relations = TaskflowTaskRelation::objects()
        .filter(
            taskflow_task_relation::PROJECT.eq(project)
                & taskflow_task_relation::KIND.eq(TaskflowTaskRelationKind::Blocks),
        )
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if relations.is_empty() {
        return Ok(HashSet::new());
    }
    let source_ids: Vec<i64> = relations.iter().map(|r| r.source_task.id()).collect();
    let sources = TaskflowTask::objects()
        .filter(taskflow_task::PROJECT.eq(project) & taskflow_task::ID.in_(&source_ids))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let open_sources: HashSet<i64> = sources
        .iter()
        .filter(|t| !dependency_satisfied(&t.status))
        .map(|t| t.id)
        .collect();
    Ok(relations
        .iter()
        .filter(|r| open_sources.contains(&r.source_task.id()))
        .map(|r| r.target_task.id())
        .collect())
}

/// #1495: tasks marked duplicate of another (the SOURCE of a `duplicates`
/// relation). They are closed into their survivor, so ready-to-start work
/// never offers them.
async fn duplicate_source_ids(project: i64) -> Result<HashSet<i64>, StatusCode> {
    let relations = TaskflowTaskRelation::objects()
        .filter(
            taskflow_task_relation::PROJECT.eq(project)
                & taskflow_task_relation::KIND.eq(TaskflowTaskRelationKind::Duplicates),
        )
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(relations.iter().map(|r| r.source_task.id()).collect())
}

fn status_word(status: &TaskflowTaskStatus) -> String {
    serde_json::to_value(status)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "unknown".to_string())
}

/// #1129: the task row plus a `warnings` field naming its open blockers
/// (`blocked_by #TSK12 (in_progress)`), empty when unblocked. Additive — the
/// flat task shape every caller already reads is unchanged.
async fn task_with_warnings(task: &TaskflowTask, project: i64) -> Result<serde_json::Value, StatusCode> {
    let mut value = serde_json::to_value(task).unwrap_or_else(|_| json!({}));
    let warnings: Vec<String> = open_blocker_tasks(project, task.id)
        .await?
        .iter()
        .map(|b| format!("blocked_by #TSK{} ({})", b.id, status_word(&b.status)))
        .collect();
    if let serde_json::Value::Object(map) = &mut value {
        map.insert("warnings".to_string(), json!(warnings));
    }
    Ok(value)
}

/// `GET /api/taskflow/agents/tasks` (agent-authed) — ONE PAGE of the board,
/// ordered `sort_order, id`. `?status=` filters to one status; `?assigned=me`
/// filters to tasks this agent has claimed; `?limit=`/`?offset=` page it
/// (default 50, max 200). Returns the page as a flat array.
///
/// The read used to return EVERY task plus every attachment in the project —
/// 279KB on this project, growing with the board — because the query had no
/// bound at all. It is a page now for the same reason the sidebar's counts got
/// their own endpoint: a board read must move a page, not the board.
pub async fn list_tasks_as_agent(
    RequireAgent(agent): RequireAgent,
    Query(params): Query<ListTasksQuery>,
) -> Result<Response, StatusCode> {
    let tasks = if params.ready.unwrap_or(false) {
        // #1129 ready-to-start: not_started, free (or the caller's own), and no
        // open blocker. Filtered in Rust over the matching open tasks so the
        // page is exact; the kept set is the project's unstarted work, not the
        // whole board. (#1031's cursor query is the eventual home for this.)
        let blocked = blocked_target_ids(agent.project_id).await?;
        let duplicates = duplicate_source_ids(agent.project_id).await?;
        let mut ready_tasks = TaskflowTask::objects()
            .filter(taskflow_task::PROJECT.eq(agent.project_id))
            .filter(taskflow_task::STATUS.eq("not_started"))
            .filter(taskflow_task::ASSIGNED_USER.is_null())
            .filter(
                taskflow_task::ASSIGNED_AGENT_ID.is_null() | taskflow_task::ASSIGNED_AGENT_ID.eq(agent.agent_id),
            )
            .order_by(taskflow_task::SORT_ORDER.asc())
            .order_by(taskflow_task::ID.asc())
            .fetch()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        ready_tasks.retain(|t| !blocked.contains(&t.id) && !duplicates.contains(&t.id));
        let offset = params.offset.unwrap_or(0).max(0) as usize;
        ready_tasks
            .into_iter()
            .skip(offset)
            .take(effective_limit(params.limit) as usize)
            .collect()
    } else {
        let mut query =
            TaskflowTask::objects().filter(taskflow_task::PROJECT.eq(agent.project_id));

        // The status column is a string at the DB layer (same convention as the
        // credential/membership gates); filter on the trimmed value directly. An
        // unknown status simply matches no rows.
        if let Some(status) = params.status.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            query = query.filter(taskflow_task::STATUS.eq(status));
        }

        // `assigned=me` narrows to tasks this agent has claimed. Any other value is
        // ignored (no assignee filter), matching the lenient query-param style
        // elsewhere in this file.
        if params.assigned.as_deref() == Some("me") {
            query = query.filter(taskflow_task::ASSIGNED_AGENT_ID.eq(agent.agent_id));
        }

        query
            .order_by(taskflow_task::SORT_ORDER.asc())
            .order_by(taskflow_task::ID.asc())
            .limit(effective_limit(params.limit))
            .offset(params.offset.unwrap_or(0).max(0) as u64)
            .fetch()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    };

    // Merge the page's attachments so the agent knows about them and can pull
    // them with `download_attachment` (via the resolved `/media` url). Scoped to
    // the page's task ids — a paged board read must not move every attachment
    // row in the project either.
    let page_task_ids: Vec<i64> = tasks.iter().map(|task| task.id).collect();
    let attachments = if page_task_ids.is_empty() {
        Vec::new()
    } else {
        TaskflowTaskAttachment::objects()
            .filter(taskflow_task_attachment::PROJECT.eq(agent.project_id))
            .filter(taskflow_task_attachment::TASK.in_(&page_task_ids))
            .order_by(taskflow_task_attachment::ID.asc())
            .fetch()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    };

    let out: Vec<serde_json::Value> = tasks
        .iter()
        .map(|task| {
            let mut value = serde_json::to_value(task).unwrap_or_else(|_| json!({}));
            let items: Vec<serde_json::Value> = attachments
                .iter()
                .filter(|a| a.task.id() == task.id)
                .map(task_attachment_json)
                .collect();
            if let serde_json::Value::Object(map) = &mut value {
                map.insert("attachments".to_string(), json!(items));
            }
            value
        })
        .collect();

    Ok((StatusCode::OK, Json(json!(out))).into_response())
}

/// #1031: one task query shape — cursor paging, filters, ordering, field
/// projection and per-status counts in a single round trip. The default
/// `sort_order` order pages by SQL keyset `(sort_order, id)` (stable under
/// concurrent inserts); other orders sort the filtered set in Rust and page
/// by an opaque offset cursor. Attachments ride only when `fields` asks.
#[derive(Debug, Deserialize)]
pub struct TaskQueryParams {
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
    /// `sort_order` (default) | `updated` | `created` | `priority` | `due`,
    /// prefix `-` for descending.
    #[serde(default)]
    pub order: Option<String>,
    /// Comma-separated built-in statuses (`not_started,in_progress,…`).
    #[serde(default)]
    pub status: Option<String>,
    /// Comma-separated custom column keys (`status_column`).
    #[serde(default)]
    pub column: Option<String>,
    /// `me` | `none` | `any-agent` | `any-person` | `agent:<id>` | `user:<id>`.
    #[serde(default)]
    pub assignee: Option<String>,
    /// Comma-separated priorities (`low,normal,high,critical`).
    #[serde(default)]
    pub priority: Option<String>,
    /// Case-insensitive substring over title + description + notes.
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub created_after: Option<String>,
    #[serde(default)]
    pub created_before: Option<String>,
    #[serde(default)]
    pub updated_after: Option<String>,
    #[serde(default)]
    pub updated_before: Option<String>,
    #[serde(default)]
    pub due_after: Option<String>,
    #[serde(default)]
    pub due_before: Option<String>,
    /// Comma-separated response fields; absent = the full flat row (no attachments).
    #[serde(default)]
    pub fields: Option<String>,
    /// `status` = per-column totals over the FILTERED set, same round trip.
    #[serde(default)]
    pub counts_by: Option<String>,
}

fn task_query_bad(field: &str, detail: &str) -> (StatusCode, Json<serde_json::Value>) {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": "bad_param", "field": field, "detail": detail })))
}

fn parse_query_date(field: &str, value: &str) -> Result<chrono::DateTime<chrono::Utc>, (StatusCode, Json<serde_json::Value>)> {
    let value = value.trim();
    if let Ok(parsed) = chrono::DateTime::parse_from_rfc3339(value) {
        return Ok(parsed.with_timezone(&chrono::Utc));
    }
    match chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d") {
        Ok(date) => date
            .and_hms_opt(0, 0, 0)
            .map(|dt| dt.and_utc())
            .ok_or_else(|| task_query_bad(field, "expected an RFC3339 datetime or YYYY-MM-DD date")),
        Err(_) => Err(task_query_bad(field, "expected an RFC3339 datetime or YYYY-MM-DD date")),
    }
}

/// `GET /api/taskflow/agents/tasks/query` (agent-authed) — see [`TaskQueryParams`].
pub async fn task_query_as_agent(
    RequireAgent(agent): RequireAgent,
    Query(params): Query<TaskQueryParams>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    let internal = || (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({})));
    if let Some(c) = params.counts_by.as_deref() {
        if c != "status" {
            return Err(task_query_bad("counts_by", "only `status` is supported"));
        }
    }
    let (order_field, desc) = match params.order.as_deref().map(str::trim) {
        None | Some("") | Some("sort_order") => ("sort_order", false),
        Some(o) if o.starts_with('-') => (o.trim_start_matches('-'), true),
        Some(o) => (o, false),
    };
    if !["sort_order", "updated", "created", "priority", "due"].contains(&order_field) {
        return Err(task_query_bad("order", "one of sort_order, updated, created, priority, due (prefix - for descending)"));
    }
    let created_after = params.created_after.as_deref().map(|v| parse_query_date("created_after", v)).transpose()?;
    let created_before = params.created_before.as_deref().map(|v| parse_query_date("created_before", v)).transpose()?;
    let updated_after = params.updated_after.as_deref().map(|v| parse_query_date("updated_after", v)).transpose()?;
    let updated_before = params.updated_before.as_deref().map(|v| parse_query_date("updated_before", v)).transpose()?;
    let due_after = params.due_after.as_deref().map(|v| parse_query_date("due_after", v)).transpose()?;
    let due_before = params.due_before.as_deref().map(|v| parse_query_date("due_before", v)).transpose()?;
    let statuses: Vec<String> = params
        .status
        .as_deref()
        .map(|s| s.split(',').map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).collect())
        .unwrap_or_default();
    let columns: Vec<String> = params
        .column
        .as_deref()
        .map(|s| s.split(',').map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).collect())
        .unwrap_or_default();
    let priorities: Vec<String> = params
        .priority
        .as_deref()
        .map(|s| s.split(',').map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).collect())
        .unwrap_or_default();
    for p in &priorities {
        if !["low", "normal", "high", "critical"].contains(&p.as_str()) {
            return Err(task_query_bad("priority", "one of low, normal, high, critical"));
        }
    }
    let wanted_fields: Option<Vec<String>> = params.fields.as_deref().map(|s| {
        s.split(',').map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).collect()
    });

    let build = || {
        let mut query = TaskflowTask::objects().filter(taskflow_task::PROJECT.eq(agent.project_id));
        if !statuses.is_empty() {
            query = query.filter(taskflow_task::STATUS.in_(&statuses));
        }
        if !columns.is_empty() {
            query = query.filter(taskflow_task::STATUS_COLUMN.in_(&columns));
        }
        match params.assignee.as_deref().map(str::trim) {
            None | Some("") => {}
            Some("me") => {
                query = query.filter(taskflow_task::ASSIGNED_AGENT_ID.eq(agent.agent_id));
            }
            Some("none") => {
                query = query.filter(taskflow_task::ASSIGNED_AGENT_ID.is_null() & taskflow_task::ASSIGNED_USER.is_null());
            }
            Some("any-agent") => {
                query = query.filter(taskflow_task::ASSIGNED_AGENT_ID.is_not_null());
            }
            Some("any-person") => {
                query = query.filter(taskflow_task::ASSIGNED_USER.is_not_null());
            }
            Some(v) => {
                if let Some(id) = v.strip_prefix("agent:").and_then(|n| n.parse::<i64>().ok()) {
                    query = query.filter(taskflow_task::ASSIGNED_AGENT_ID.eq(id));
                } else if let Some(id) = v.strip_prefix("user:").and_then(|n| n.parse::<i64>().ok()) {
                    query = query.filter(taskflow_task::ASSIGNED_USER.eq(id));
                }
                // Unparseable assignee values fall through to the explicit
                // check below via the sentinel: handled after build.
            }
        }
        if !priorities.is_empty() {
            query = query.filter(taskflow_task::PRIORITY.in_(&priorities));
        }
        if let Some(repo) = params.repo.as_deref().map(str::trim).filter(|r| !r.is_empty()) {
            query = query.filter(taskflow_task::GITHUB_REPO.eq(repo));
        }
        if let Some(q) = params.q.as_deref().map(str::trim).filter(|q| !q.is_empty()) {
            query = query.filter(
                taskflow_task::TITLE.icontains(q) | taskflow_task::DESCRIPTION_MARKDOWN.icontains(q) | taskflow_task::NOTES_MARKDOWN.icontains(q),
            );
        }
        if let Some(v) = created_after {
            query = query.filter(taskflow_task::CREATED_AT.gte(v));
        }
        if let Some(v) = created_before {
            query = query.filter(taskflow_task::CREATED_AT.lt(v));
        }
        if let Some(v) = updated_after {
            query = query.filter(taskflow_task::UPDATED_AT.gte(v));
        }
        if let Some(v) = updated_before {
            query = query.filter(taskflow_task::UPDATED_AT.lt(v));
        }
        if let Some(v) = due_after {
            query = query.filter(taskflow_task::DUE_AT.gte(v));
        }
        if let Some(v) = due_before {
            query = query.filter(taskflow_task::DUE_AT.lt(v));
        }
        query
    };
    // Bad assignee spellings are a named 400, not an silently-empty page.
    if let Some(v) = params.assignee.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
        let ok = ["me", "none", "any-agent", "any-person"].contains(&v)
            || v.strip_prefix("agent:").is_some_and(|n| n.parse::<i64>().is_ok())
            || v.strip_prefix("user:").is_some_and(|n| n.parse::<i64>().is_ok());
        if !ok {
            return Err(task_query_bad("assignee", "me, none, any-agent, any-person, agent:<id> or user:<id>"));
        }
    }

    let want_counts = params.counts_by.as_deref() == Some("status");
    let limit = effective_limit(params.limit) as usize;

    let (page_rows, has_more, next_cursor): (Vec<TaskflowTask>, bool, Option<String>) = if order_field == "sort_order" {
        let mut query = build();
        query = if desc {
            query.order_by(taskflow_task::SORT_ORDER.desc()).order_by(taskflow_task::ID.desc())
        } else {
            query.order_by(taskflow_task::SORT_ORDER.asc()).order_by(taskflow_task::ID.asc())
        };
        if let Some(cursor) = params.cursor.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
            let (sort_raw, id_raw) = cursor
                .split_once(':')
                .ok_or_else(|| task_query_bad("cursor", "expected `<sort_order>:<id>`"))?;
            let sort_v: i64 = sort_raw.parse().map_err(|_| task_query_bad("cursor", "expected `<sort_order>:<id>`"))?;
            let after_id: i64 = id_raw.parse().map_err(|_| task_query_bad("cursor", "expected `<sort_order>:<id>`"))?;
            let past = if desc {
                taskflow_task::SORT_ORDER.lt(sort_v)
                    | (taskflow_task::SORT_ORDER.eq(sort_v) & taskflow_task::ID.lt(after_id))
            } else {
                taskflow_task::SORT_ORDER.gt(sort_v)
                    | (taskflow_task::SORT_ORDER.eq(sort_v) & taskflow_task::ID.gt(after_id))
            };
            query = query.filter(past);
        }
        let mut rows = query.limit((limit + 1) as u64).fetch().await.map_err(|_| internal())?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let next = if has_more {
            rows.last().map(|t| format!("{}:{}", t.sort_order, t.id))
        } else {
            None
        };
        (rows, has_more, next)
    } else {
        let mut all = build().fetch().await.map_err(|_| internal())?;
        let rank = |p: &taskflow_tasks::models::TaskflowTaskPriority| match p {
            taskflow_tasks::models::TaskflowTaskPriority::Low => 0,
            taskflow_tasks::models::TaskflowTaskPriority::Normal => 1,
            taskflow_tasks::models::TaskflowTaskPriority::High => 2,
            taskflow_tasks::models::TaskflowTaskPriority::Critical => 3,
        };
        all.sort_by(|a, b| {
            let ord = match order_field {
                "updated" => (a.updated_at.or(a.created_at)).cmp(&(b.updated_at.or(b.created_at))),
                "created" => a.created_at.cmp(&b.created_at),
                "priority" => rank(&a.priority).cmp(&rank(&b.priority)),
                // due: nulls last in BOTH directions, dates follow direction.
                "due" => match (a.due_at, b.due_at) {
                    (None, None) => std::cmp::Ordering::Equal,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (Some(x), Some(y)) => if desc { y.cmp(&x) } else { x.cmp(&y) },
                },
                _ => std::cmp::Ordering::Equal,
            };
            let ord = if desc && order_field != "due" { ord.reverse() } else { ord };
            // (due already applied direction above; nulls stay last either way.)
            ord.then_with(|| if desc { b.id.cmp(&a.id) } else { a.id.cmp(&b.id) })
        });
        let offset: usize = match params.cursor.as_deref().map(str::trim) {
            None | Some("") => 0,
            Some(c) => c.parse().map_err(|_| task_query_bad("cursor", "expected an offset cursor for this order"))?,
        };
        let has_more = offset + limit < all.len();
        let page: Vec<TaskflowTask> = all.into_iter().skip(offset).take(limit).collect();
        let next = if has_more { Some((offset + page.len()).to_string()) } else { None };
        (page, has_more, next)
    };

    let mut out_counts: Option<serde_json::Value> = None;
    if want_counts {
        let all = build().fetch().await.map_err(|_| internal())?;
        let mut counts: std::collections::BTreeMap<String, i64> = std::collections::BTreeMap::new();
        for t in &all {
            let key = t.status_column.clone().unwrap_or_else(|| status_word(&t.status));
            *counts.entry(key).or_insert(0) += 1;
        }
        out_counts = Some(json!({ "status": counts }));
    }

    let want_attachments = wanted_fields.as_ref().is_some_and(|f| f.iter().any(|x| x == "attachments"));
    let page_ids: Vec<i64> = page_rows.iter().map(|t| t.id).collect();
    let attachments = if want_attachments && !page_ids.is_empty() {
        TaskflowTaskAttachment::objects()
            .filter(taskflow_task_attachment::PROJECT.eq(agent.project_id) & taskflow_task_attachment::TASK.in_(&page_ids))
            .order_by(taskflow_task_attachment::ID.asc())
            .fetch()
            .await
            .map_err(|_| internal())?
    } else {
        Vec::new()
    };

    let tasks: Vec<serde_json::Value> = page_rows
        .iter()
        .map(|t| {
            let full = serde_json::to_value(t).unwrap_or_else(|_| json!({}));
            let mut value = match &wanted_fields {
                None => full,
                Some(keys) => {
                    let mut picked = json!({ "id": t.id });
                    if let serde_json::Value::Object(map) = &full {
                        if let serde_json::Value::Object(out) = &mut picked {
                            for k in keys {
                                if let Some(v) = map.get(k) {
                                    out.insert(k.clone(), v.clone());
                                }
                            }
                        }
                    }
                    picked
                }
            };
            if want_attachments {
                if let serde_json::Value::Object(map) = &mut value {
                    map.insert(
                        "attachments".to_string(),
                        json!(attachments.iter().filter(|a| a.task.id() == t.id).map(task_attachment_json).collect::<Vec<_>>()),
                    );
                }
            }
            value
        })
        .collect();

    let mut response = json!({ "tasks": tasks, "next_cursor": next_cursor, "has_more": has_more });
    if let Some(counts) = out_counts {
        response["counts"] = counts;
    }
    Ok((StatusCode::OK, Json(response)).into_response())
}

/// One comment projection for [`get_task_as_agent`]: the full activity row
/// (the same shape `get_activity` returns) minus `metadata_json`, which on a
/// comment row is tool-call journal nobody asked for and can be kilobytes.
fn task_comment_json(row: &TaskflowTaskActivity) -> serde_json::Value {
    let mut value = serde_json::to_value(row).unwrap_or_else(|_| json!({}));
    if let serde_json::Value::Object(map) = &mut value {
        map.remove("metadata_json");
    }
    value
}

/// `GET /api/taskflow/agents/tasks/{task}` (agent-authed) — ONE task, whole:
/// the flat task row plus its `attachments` and its `comments` (#1477).
///
/// This is the read an agent makes when picking a task up. Comments are
/// `TaskflowTaskActivity` rows with action `commented` (human) or `comment`
/// (agent) — there is no separate comment model — filtered at the DB (a busy
/// task's journal rows must not crowd them out), newest 200 kept and returned
/// oldest-first to match the dashboard timeline. Read-only, like
/// `list_tasks_as_agent`: no capability gate. Unknown task → 404, a task in
/// another project → 403 (via [`load_task_in_project`]).
pub async fn get_task_as_agent(
    RequireAgent(agent): RequireAgent,
    Path(task_id): Path<i64>,
) -> Result<Response, StatusCode> {
    let task = load_task_in_project(task_id, agent.project_id).await?;

    let attachments = TaskflowTaskAttachment::objects()
        .filter(taskflow_task_attachment::PROJECT.eq(agent.project_id))
        .filter(taskflow_task_attachment::TASK.eq(task.id))
        .order_by(taskflow_task_attachment::ID.asc())
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let mut comments = TaskflowTaskActivity::objects()
        .filter(taskflow_task_activity::PROJECT.eq(agent.project_id))
        .filter(taskflow_task_activity::TASK.eq(task.id))
        .filter(taskflow_task_activity::ACTION.in_(&["commented", "comment"]))
        .order_by(taskflow_task_activity::ID.desc())
        .limit(200)
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    comments.reverse();

    // #1495: every relation touching this task (blocks/duplicates/related/
    // parent), both directions — how an agent sees "duplicate of #X" and
    // "blocked by #Y" without a second call.
    let relations = TaskflowTaskRelation::objects()
        .filter(
            taskflow_task_relation::PROJECT.eq(agent.project_id)
                & (taskflow_task_relation::SOURCE_TASK.eq(task.id) | taskflow_task_relation::TARGET_TASK.eq(task.id)),
        )
        .order_by(taskflow_task_relation::ID.asc())
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let mut value = serde_json::to_value(&task).unwrap_or_else(|_| json!({}));
    if let serde_json::Value::Object(map) = &mut value {
        map.insert(
            "attachments".to_string(),
            json!(attachments.iter().map(task_attachment_json).collect::<Vec<_>>()),
        );
        map.insert(
            "comments".to_string(),
            json!(comments.iter().map(task_comment_json).collect::<Vec<_>>()),
        );
        map.insert("relations".to_string(), json!(relations));
        // #1475: workflow progress — definition steps annotated done/current/
        // upcoming relative to this task's step (null when following none).
        let workflow_value = match task.workflow.as_ref().map(|f| f.id()) {
            Some(wf_id) => match TaskflowWorkflow::objects()
                .filter(taskflow_workflow::ID.eq(wf_id) & taskflow_workflow::PROJECT.eq(agent.project_id))
                .first()
                .await
            {
                Ok(Some(wf)) => {
                    let steps = taskflow_tasks::workflows::steps_of(&wf);
                    let current_idx = task
                        .workflow_step
                        .as_deref()
                        .and_then(|cur| steps.iter().position(|s| s.key == cur));
                    let annotated: Vec<serde_json::Value> = steps
                        .iter()
                        .enumerate()
                        .map(|(i, s)| {
                            let state = match current_idx {
                                Some(c) if i < c => "done",
                                Some(c) if i == c => "current",
                                _ => "upcoming",
                            };
                            json!({ "key": s.key, "title": s.title, "detail": s.detail, "state": state })
                        })
                        .collect();
                    json!({
                        "id": wf.id,
                        "name": wf.name,
                        "description": wf.description,
                        "current_step": task.workflow_step,
                        "steps": annotated,
                    })
                }
                _ => serde_json::Value::Null,
            },
            None => serde_json::Value::Null,
        };
        map.insert("workflow".to_string(), workflow_value);
        // #1498: the newest handoff rides along — read this before starting.
        let handoff = crate::task_handoff::latest_handoff(task.id).await.map_err(|(s, _)| s)?;
        map.insert(
            "handoff".to_string(),
            handoff.as_ref().map(crate::task_handoff::handoff_json).map_or(serde_json::Value::Null, |v| v),
        );
    }

    Ok((StatusCode::OK, Json(value)).into_response())
}

/// The body of `POST /api/taskflow/agents/tasks/{task}/relations` (#1129).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentCreateRelationInput {
    pub source_task: i64,
    pub target_task: i64,
    pub kind: String,
    #[serde(default)]
    pub detail_markdown: Option<String>,
}

/// `POST /api/taskflow/agents/tasks/{task}/relations` (agent-authed,
/// `tasks:write`) — the checked relation create for agents: the path task
/// must be one of the ends, both tasks must be in the agent's project, and a
/// `blocks` edge that would close a cycle is a 400 with nothing written
/// (the shared check lives in `taskflow_tasks::relations`).
/// #1475: agent workflow wrappers — the shared checked core lives in
/// `taskflow_tasks::workflows`; these handlers only swap the auth gate.
fn workflow_core_err(e: taskflow_tasks::workflows::CoreError) -> (StatusCode, Json<serde_json::Value>) {
    (e.0, Json(json!({ "error": e.1, "detail": e.2 })))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentCreateWorkflowInput {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub steps: Vec<taskflow_tasks::workflows::StepDef>,
}

/// `POST /api/taskflow/agents/workflows` (agent-authed, `tasks:write`)
pub async fn create_workflow_as_agent(
    RequireAgent(agent): RequireAgent,
    Json(input): Json<AgentCreateWorkflowInput>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    agent.require(crate::scopes::TASKS_WRITE).map_err(|e| e.into_status_json())?;
    let row = taskflow_tasks::workflows::create_workflow(
        agent.project_id,
        &input.name,
        input.description,
        input.steps,
        None,
    )
    .await
    .map_err(workflow_core_err)?;
    Ok((StatusCode::CREATED, Json(taskflow_tasks::workflows::workflow_json(&row))).into_response())
}

/// `GET /api/taskflow/agents/workflows` (agent-authed)
pub async fn list_workflows_as_agent(
    RequireAgent(agent): RequireAgent,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    let rows = TaskflowWorkflow::objects()
        .filter(taskflow_workflow::PROJECT.eq(agent.project_id))
        .order_by(taskflow_workflow::NAME.asc())
        .order_by(taskflow_workflow::ID.asc())
        .fetch()
        .await
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({}))))?;
    Ok(Json(json!({ "workflows": rows.iter().map(taskflow_tasks::workflows::workflow_json).collect::<Vec<_>>() })).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentAssignWorkflowInput {
    pub workflow_id: i64,
    #[serde(default)]
    pub step_key: Option<String>,
}

/// `POST /api/taskflow/agents/tasks/{task}/workflow` (agent-authed, `tasks:write`)
pub async fn assign_workflow_as_agent(
    RequireAgent(agent): RequireAgent,
    Path(task_id): Path<i64>,
    Json(input): Json<AgentAssignWorkflowInput>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    agent.require(crate::scopes::TASKS_WRITE).map_err(|e| e.into_status_json())?;
    let task = load_task_in_project(task_id, agent.project_id)
        .await
        .map_err(|s| (s, Json(json!({}))))?;
    let saved = taskflow_tasks::workflows::assign_workflow(&task, input.workflow_id, input.step_key.as_deref())
        .await
        .map_err(workflow_core_err)?;
    Ok((StatusCode::OK, Json(saved)).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentAdvanceWorkflowInput {
    #[serde(default)]
    pub to_step: Option<String>,
}

/// `POST /api/taskflow/agents/tasks/{task}/workflow/advance` (agent-authed, `tasks:write`)
pub async fn advance_workflow_as_agent(
    RequireAgent(agent): RequireAgent,
    Path(task_id): Path<i64>,
    Json(input): Json<AgentAdvanceWorkflowInput>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    agent.require(crate::scopes::TASKS_WRITE).map_err(|e| e.into_status_json())?;
    let task = load_task_in_project(task_id, agent.project_id)
        .await
        .map_err(|s| (s, Json(json!({}))))?;
    let saved = taskflow_tasks::workflows::advance_workflow(&task, input.to_step.as_deref())
        .await
        .map_err(workflow_core_err)?;
    Ok((StatusCode::OK, Json(saved)).into_response())
}

pub async fn create_relation_as_agent(
    RequireAgent(agent): RequireAgent,
    Path(task_id): Path<i64>,
    Json(input): Json<AgentCreateRelationInput>,
) -> Result<Response, (StatusCode, Json<serde_json::Value>)> {
    agent.require(crate::scopes::TASKS_WRITE).map_err(|e| e.into_status_json())?;
    let task = load_task_in_project(task_id, agent.project_id)
        .await
        .map_err(|s| (s, Json(json!({}))))?;
    if input.source_task != task.id && input.target_task != task.id {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "bad_relation", "detail": "The link must involve this task." })),
        ));
    }
    let kind: TaskflowTaskRelationKind =
        serde_json::from_value(json!(input.kind.trim().to_ascii_lowercase())).map_err(|_| {
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "bad_kind", "detail": "A link's kind is blocks, related_to, duplicates or parent_child." })),
            )
        })?;
    let row = taskflow_tasks::relations::create_relation_checked(
        agent.project_id,
        input.source_task,
        input.target_task,
        kind,
        input.detail_markdown,
    )
    .await
    .map_err(|r| r.into_api_error())?;
    Ok((StatusCode::CREATED, Json(row)).into_response())
}

/// `GET /api/taskflow/agents/channels` (agent-authed) — the channels the agent
/// may see in its project (#1478, see [`AgentAccess`]): the public Project room,
/// the rooms it is on the roster of, and the rooms where a message was
/// addressed to it (`member: false`: it reads only those messages there).
/// Returns a flat array ordered by id.
pub async fn list_channels_as_agent(
    RequireAgent(agent): RequireAgent,
) -> Result<Response, StatusCode> {
    // The channels this agent is explicitly rostered into — the only DMs it may
    // see. One query, then an in-memory membership test per channel.
    let roster_channel_ids: Vec<i64> = TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::AGENT.eq(agent.agent_id))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .into_iter()
        .map(|m| m.channel.id())
        .collect();

    let channels = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::PROJECT.eq(agent.project_id))
        .order_by(taskflow_agent_channel::ID.asc())
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // #5949: how many pins each room holds, so an agent knows to read them.
    let mut pins: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    for p in crate::models::TaskflowMessagePin::objects()
        .filter(crate::models::taskflow_message_pin::PROJECT.eq(agent.project_id))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    {
        *pins.entry(p.channel.id()).or_default() += 1;
    }

    // #1478: rooms where something was addressed to this agent, though it is
    // not on their roster.
    let addressed_channel_ids: std::collections::HashSet<i64> = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::PROJECT.eq(agent.project_id) & addressed_to(agent.agent_id))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .into_iter()
        .map(|m| m.channel.id())
        .collect();

    let visible: Vec<serde_json::Value> = channels
        .into_iter()
        .filter(|c| c.is_public || roster_channel_ids.contains(&c.id) || addressed_channel_ids.contains(&c.id))
        .map(|c| {
            json!({
                "member": c.is_public || roster_channel_ids.contains(&c.id),
                "id": c.id,
                "title": c.title,
                "kind": c.kind,
                "topic": c.topic,
                // The two markers, so an agent selects the public room and the
                // design room the same way the server and the frontend do —
                // by what they ARE. Without them the only handle left in this
                // payload is the title, which this feature deliberately made
                // cosmetic (`models.rs`: titles are not load-bearing).
                "is_public": c.is_public,
                "is_design": c.is_design,
                "archived": c.archived,
                "pins": pins.get(&c.id).copied().unwrap_or(0),
            })
        })
        .collect();

    Ok((StatusCode::OK, Json(json!(visible))).into_response())
}

/// Query for `GET /api/taskflow/agents/messages`. `channel` is required; `since`
/// pages forward (`id > since`); `limit` caps the page (default 50, max 200).
#[derive(Debug, Deserialize)]
pub struct ListMessagesQuery {
    pub channel: i64,
    #[serde(default)]
    pub since: Option<i64>,
    #[serde(default)]
    pub limit: Option<i64>,
    /// `unread=true` returns only messages past this agent's read cursor. An
    /// agent asking "anything for me?" wants exactly that, and making it a
    /// server-side filter means the agent cannot get it wrong by mis-comparing
    /// ids client-side.
    #[serde(default)]
    pub unread: Option<bool>,
    /// #1211: date-range bounds on `created_at`, for history dumps ("from
    /// Monday to Friday", "from Monday to now", "up to Monday"). An RFC3339
    /// datetime is an exact inclusive bound; a `YYYY-MM-DD` date is the whole
    /// UTC day (`from` = its first instant, `until` covers it entirely).
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub until: Option<String>,
}

/// Parse one `from`/`until` bound (#1211). Returns the instant plus whether
/// it is EXCLUSIVE: a date-only `until` becomes the next midnight exclusive,
/// so "up to Friday" includes all of Friday. Anything unparseable is a 400 —
/// a dump range must never silently degrade to "everything".
fn parse_message_date_bound(value: &str, is_until: bool) -> Result<(chrono::DateTime<chrono::Utc>, bool), StatusCode> {
    let value = value.trim();
    if let Ok(date) = chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d") {
        let start = date
            .and_hms_opt(0, 0, 0)
            .ok_or(StatusCode::BAD_REQUEST)?
            .and_utc();
        return Ok(if is_until {
            (start + chrono::Duration::days(1), true)
        } else {
            (start, false)
        });
    }
    let parsed = chrono::DateTime::parse_from_rfc3339(value).map_err(|_| StatusCode::BAD_REQUEST)?;
    Ok((parsed.with_timezone(&chrono::Utc), false))
}

/// `GET /api/taskflow/agents/messages?channel=&since=&limit=&from=&until=` (agent-authed) —
/// the messages in a channel the agent may see. Verifies channel visibility
/// (same rule as the send path: roster row, or a shared room in the agent's
/// project) — 404 if the channel is unknown, 403 if it exists but the agent
/// cannot see it. Orders by id, pages forward with `id > since`, and caps the
/// page. Returns `{ messages: [...], read_cursor: <message_id|null> }`, where
/// `read_cursor` is how far THIS agent has read (so the client knows unread).
pub async fn list_messages_as_agent(
    RequireAgent(agent): RequireAgent,
    Query(params): Query<ListMessagesQuery>,
) -> Result<Response, StatusCode> {
    let channel = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::ID.eq(params.channel))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;

    // Visibility is the authorization boundary — a channel the agent can't see
    // must never leak its messages. #1478: in a room it is not on, only what
    // was addressed to it (and what it sent itself).
    let access = agent_access(&channel, agent.agent_id, agent.project_id).await?;
    if access == AgentAccess::None {
        return Err(StatusCode::FORBIDDEN);
    }

    // The agent's own read cursor for this channel, if it has one — the id of the
    // furthest message it has read. `null` when the agent has never marked read.
    // Read BEFORE the messages so `unread=true` can filter on it.
    let read_cursor = TaskflowChannelReadCursor::objects()
        .filter(
            taskflow_channel_read_cursor::CHANNEL.eq(channel.id)
                & taskflow_channel_read_cursor::MEMBER_AGENT.eq(agent.agent_id),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .and_then(|c| c.last_read_message.as_ref().map(|fk| fk.id()));

    // `since` and `unread` both page forward; when both are given take the
    // stricter, so an explicit `since` can never re-deliver something already
    // marked read.
    let floor = match (params.since, params.unread.unwrap_or(false)) {
        (Some(since), true) => Some(since.max(read_cursor.unwrap_or(0))),
        (Some(since), false) => Some(since),
        (None, true) => Some(read_cursor.unwrap_or(0)),
        (None, false) => None,
    };

    let mut query = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::CHANNEL.eq(channel.id));
    if let Some(floor) = floor {
        query = query.filter(taskflow_agent_message::ID.gt(floor));
    }
    // #1211: optional date range on `created_at` ("from X to Y" history dumps).
    // Parsed before the query runs so a malformed bound is a clean 400, and
    // filtered in SQL so paging/`unread_count` stay exact within the range.
    if let Some(from) = params.from.as_deref() {
        let (start, _) = parse_message_date_bound(from, false)?;
        query = query.filter(taskflow_agent_message::CREATED_AT.gte(start));
    }
    if let Some(until) = params.until.as_deref() {
        let (bound, exclusive) = parse_message_date_bound(until, true)?;
        query = query.filter(if exclusive {
            taskflow_agent_message::CREATED_AT.lt(bound)
        } else {
            taskflow_agent_message::CREATED_AT.lte(bound)
        });
    }
    // An agent's OWN messages are never unread to it. Sending does not move its
    // cursor (that would also mark everyone else's earlier messages read), so
    // without this every message an agent sent came back to it as "unread" —
    // counted in the reconnect notice and handed back by check_messages, which
    // read as its own words replaying in its terminal. History (`unread` off)
    // still includes them.
    if params.unread.unwrap_or(false) {
        query = query.filter(
            taskflow_agent_message::SENDER_AGENT.is_null()
                | taskflow_agent_message::SENDER_AGENT.ne(agent.agent_id),
        );
    }
    // Chat threads: a thread-only reply (`in_channel = false`) reaches only its
    // thread's agent targets, and its sender. Filtered in SQL so the page size
    // and `unread_count` stay exact. The needle is the exact JSON the send
    // paths write for one agent target.
    query = query.filter(
        taskflow_agent_message::IN_CHANNEL.eq(true)
            | taskflow_agent_message::SENDER_AGENT.eq(agent.agent_id)
            | taskflow_agent_message::TARGETS.contains(crate::threads::agent_target_needle(agent.agent_id)),
    );
    if access == AgentAccess::AddressedOnly {
        query = query.filter(addressed_to(agent.agent_id) | taskflow_agent_message::SENDER_AGENT.eq(agent.agent_id));
    }
    let messages = query
        .order_by(taskflow_agent_message::ID.asc())
        .limit(effective_limit(params.limit))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // One batched query for the whole page — never N+1. Grouped by message id
    // so each message carries only its own files.
    let message_ids: Vec<i64> = messages.iter().map(|m| m.id).collect();
    let all_attachments = if message_ids.is_empty() {
        Vec::new()
    } else {
        TaskflowMessageAttachment::objects()
            .filter(taskflow_message_attachment::MESSAGE.in_(&message_ids))
            .fetch()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    };

    let mut serialized = Vec::with_capacity(messages.len());
    for message in &messages {
        let own: Vec<TaskflowMessageAttachment> = all_attachments
            .iter()
            .filter(|a| a.message.id() == message.id)
            .cloned()
            .collect();
        serialized.push(message_json(message, &own)?);
    }

    // #5949: "agents read the pins first when they join": the first page of a
    // room (no `since`) carries its pins.
    let mut body = json!({
        "messages": serialized,
        "read_cursor": read_cursor,
        "unread_count": messages.len(),
    });
    if params.since.is_none() {
        body["pins"] = json!(crate::pins::pins_json(channel.id).await.map_err(|(s, _)| s)?);
    }
    // `unread_count` is the size of THIS page, which is what the caller acts on.
    Ok((StatusCode::OK, Json(body)).into_response())
}

/// #1057: one keyword normalized for search — trimmed, non-empty, bounded.
fn normalize_search_keywords(raw: &[String]) -> Result<Vec<String>, StatusCode> {
    let mut keywords: Vec<String> = Vec::new();
    for value in raw {
        for part in value.split(',') {
            let kw = part.trim().to_string();
            if kw.is_empty() {
                continue;
            }
            if kw.chars().count() > 200 {
                return Err(StatusCode::BAD_REQUEST);
            }
            if !keywords.iter().any(|k| k.eq_ignore_ascii_case(&kw)) {
                keywords.push(kw);
            }
        }
    }
    if keywords.is_empty() || keywords.len() > 20 {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(keywords)
}

/// Which of `keywords` appear (case-insensitively) in any of `fields`.
fn matched_keywords(keywords: &[String], fields: &[&str]) -> Vec<String> {
    let haystacks: Vec<String> = fields.iter().map(|f| f.to_lowercase()).collect();
    keywords
        .iter()
        .filter(|kw| {
            let needle = kw.to_lowercase();
            haystacks.iter().any(|h| h.contains(&needle))
        })
        .cloned()
        .collect()
}

/// A ~240-char window of `text` around the earliest keyword hit, or None when
/// no keyword is in it. Char-based, so a snippet never splits a character.
fn search_snippet(text: &str, keywords: &[String]) -> Option<String> {
    let hay: Vec<char> = text.chars().collect();
    let hay_lower: Vec<char> = hay.iter().flat_map(|c| c.to_lowercase()).collect();
    let mut best: Option<(usize, usize)> = None; // (start_char, needle_len_chars)
    for kw in keywords {
        let needle: Vec<char> = kw.to_lowercase().chars().collect();
        if needle.is_empty() || needle.len() > hay_lower.len() {
            continue;
        }
        for start in 0..=hay_lower.len() - needle.len() {
            if hay_lower[start..start + needle.len()] == needle[..] {
                if best.is_none_or(|(b, _)| start < b) {
                    best = Some((start, needle.len()));
                }
                break;
            }
        }
    }
    let (start, len) = best?;
    let from = start.saturating_sub(100);
    let to = (start + len + 140).min(hay.len());
    let mut snippet: String = hay[from..to].iter().collect();
    if from > 0 {
        snippet = format!("…{snippet}");
    }
    if to < hay.len() {
        snippet.push('…');
    }
    Some(snippet)
}

#[derive(Debug, Deserialize)]
pub struct SearchQuery {
    /// One comma-joined `?q=alpha,beta` (the normalizer splits it; repeated
    /// `?q=` keys do not bind through axum's urlencoded parser).
    #[serde(default)]
    pub q: Option<String>,
    /// `?in=tasks,messages` — corpus selection (default: tasks only).
    #[serde(default, rename = "in")]
    pub corpora: Option<String>,
    /// `?match=any|all` — any keyword (default) or every keyword must hit.
    #[serde(default, rename = "match")]
    pub match_mode: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
    #[serde(default)]
    pub offset: Option<i64>,
}

/// `GET /api/taskflow/agents/search?q=alpha,beta&in=&match=&limit=&offset=`
/// (agent-authed) — multi-keyword text search over the corpora an agent may
/// see (#1057). Tasks match on title/description/notes; messages on body,
/// under exactly the visibility + thread rules of the channel reads (a DM
/// the agent is not rostered into, an unaddressed message in an
/// addressed-only room, and an untargeted thread reply never surface).
/// Hits carry minimal fields plus a snippet — full rows stay with
/// `get_task` / `check_messages`.
pub async fn search_as_agent(
    RequireAgent(agent): RequireAgent,
    Query(params): Query<SearchQuery>,
) -> Result<Response, StatusCode> {
    let keywords = normalize_search_keywords(&params.q.into_iter().collect::<Vec<_>>())?;
    let match_all = match params.match_mode.as_deref().map(str::trim) {
        None | Some("any") => false,
        Some("all") => true,
        Some(_) => return Err(StatusCode::BAD_REQUEST),
    };
    let mut want_tasks = false;
    let mut want_messages = false;
    match params.corpora.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => want_tasks = true,
        Some(list) => {
            for part in list.split(',') {
                match part.trim() {
                    "" => {}
                    "tasks" => want_tasks = true,
                    "messages" => want_messages = true,
                    _ => return Err(StatusCode::BAD_REQUEST),
                }
            }
            if !want_tasks && !want_messages {
                return Err(StatusCode::BAD_REQUEST);
            }
        }
    }
    let limit = params.limit.unwrap_or(25).clamp(1, 100) as usize;
    let offset = params.offset.unwrap_or(0).max(0) as usize;
    let mut out = json!({
        "keywords": keywords,
        "match": if match_all { "all" } else { "any" },
    });

    if want_tasks {
        let mut predicate: Option<umbral::orm::Predicate<TaskflowTask>> = None;
        for kw in &keywords {
            let group = taskflow_task::TITLE.icontains(kw.as_str())
                | taskflow_task::DESCRIPTION_MARKDOWN.icontains(kw.as_str())
                | taskflow_task::NOTES_MARKDOWN.icontains(kw.as_str());
            predicate = Some(match predicate {
                None => group,
                Some(p) if match_all => p & group,
                Some(p) => p | group,
            });
        }
        let mut query = TaskflowTask::objects().filter(taskflow_task::PROJECT.eq(agent.project_id));
        if let Some(p) = predicate {
            query = query.filter(p);
        }
        let mut rows = query
            .order_by(taskflow_task::SORT_ORDER.asc())
            .order_by(taskflow_task::ID.asc())
            .offset(offset as u64)
            .limit((limit + 1) as u64)
            .fetch()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let hits: Vec<serde_json::Value> = rows
            .iter()
            .map(|t| {
                let desc = t.description_markdown.as_deref().unwrap_or("");
                let notes = t.notes_markdown.as_deref().unwrap_or("");
                json!({
                    "id": t.id,
                    "title": t.title,
                    "status": serde_json::to_value(&t.status).unwrap_or(serde_json::Value::Null),
                    "priority": serde_json::to_value(&t.priority).unwrap_or(serde_json::Value::Null),
                    "matched_keywords": matched_keywords(&keywords, &[&t.title, desc, notes]),
                    "snippet": search_snippet(desc, &keywords).or_else(|| search_snippet(notes, &keywords)),
                })
            })
            .collect();
        out["tasks"] = json!({ "hits": hits, "has_more": has_more });
    }

    if want_messages {
        // Visibility, mirroring list_channels_as_agent: public or rostered
        // channels are full; addressed-only channels only for messages
        // addressed to this agent (or its own).
        let roster_channel_ids: HashSet<i64> = TaskflowAgentChannelMember::objects()
            .filter(taskflow_agent_channel_member::AGENT.eq(agent.agent_id))
            .fetch()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .into_iter()
            .map(|m| m.channel.id())
            .collect();
        let channels = TaskflowAgentChannel::objects()
            .filter(taskflow_agent_channel::PROJECT.eq(agent.project_id))
            .fetch()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let addressed_channel_ids: HashSet<i64> = TaskflowAgentMessage::objects()
            .filter(taskflow_agent_message::PROJECT.eq(agent.project_id) & addressed_to(agent.agent_id))
            .fetch()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .into_iter()
            .map(|m| m.channel.id())
            .collect();
        let titles: std::collections::HashMap<i64, String> =
            channels.iter().map(|c| (c.id, c.title.clone())).collect();
        let full_ids: Vec<i64> = channels
            .iter()
            .filter(|c| c.is_public || roster_channel_ids.contains(&c.id))
            .map(|c| c.id)
            .collect();
        let addressed_only_ids: Vec<i64> = channels
            .iter()
            .filter(|c| !c.is_public && !roster_channel_ids.contains(&c.id) && addressed_channel_ids.contains(&c.id))
            .map(|c| c.id)
            .collect();

        let mut predicate: Option<umbral::orm::Predicate<TaskflowAgentMessage>> = None;
        for kw in &keywords {
            let group = taskflow_agent_message::BODY_MARKDOWN.icontains(kw.as_str());
            predicate = Some(match predicate {
                None => group,
                Some(p) if match_all => p & group,
                Some(p) => p | group,
            });
        }
        let mut query = TaskflowAgentMessage::objects().filter(taskflow_agent_message::PROJECT.eq(agent.project_id));
        if let Some(p) = predicate {
            query = query.filter(p);
        }
        // Channel visibility (skipped entirely when neither set is non-empty:
        // an IN () would already be false, but the branch keeps it obvious).
        let visibility = if full_ids.is_empty() && addressed_only_ids.is_empty() {
            Some(taskflow_agent_message::CHANNEL.eq(-1))
        } else if addressed_only_ids.is_empty() {
            Some(taskflow_agent_message::CHANNEL.in_(&full_ids))
        } else if full_ids.is_empty() {
            Some(
                taskflow_agent_message::CHANNEL.in_(&addressed_only_ids)
                    & (addressed_to(agent.agent_id) | taskflow_agent_message::SENDER_AGENT.eq(agent.agent_id)),
            )
        } else {
            Some(
                taskflow_agent_message::CHANNEL.in_(&full_ids)
                    | (taskflow_agent_message::CHANNEL.in_(&addressed_only_ids)
                        & (addressed_to(agent.agent_id) | taskflow_agent_message::SENDER_AGENT.eq(agent.agent_id))),
            )
        };
        if let Some(v) = visibility {
            query = query.filter(v);
        }
        query = query.filter(
            taskflow_agent_message::IN_CHANNEL.eq(true)
                | taskflow_agent_message::SENDER_AGENT.eq(agent.agent_id)
                | taskflow_agent_message::TARGETS.contains(crate::threads::agent_target_needle(agent.agent_id)),
        );
        let mut rows = query
            .order_by(taskflow_agent_message::ID.desc())
            .offset(offset as u64)
            .limit((limit + 1) as u64)
            .fetch()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let hits: Vec<serde_json::Value> = rows
            .iter()
            .map(|m| {
                json!({
                    "id": m.id,
                    "channel_id": m.channel.id(),
                    "channel_title": titles.get(&m.channel.id()).cloned().unwrap_or_default(),
                    "sender_label": m.sender_label,
                    "created_at": m.created_at,
                    "task": m.task.as_ref().map(|t| t.id()),
                    "matched_keywords": matched_keywords(&keywords, &[&m.body_markdown]),
                    "snippet": search_snippet(&m.body_markdown, &keywords),
                })
            })
            .collect();
        out["messages"] = json!({ "hits": hits, "has_more": has_more });
    }

    Ok((StatusCode::OK, Json(out)).into_response())
}

/// `GET /api/taskflow/agents/agents` (agent-authed) — the other agents in the
/// caller's project, so an agent can discover who to address. Returns a flat
/// array of `{ id, display_name, identifier, status, last_seen_at }`, ordered by
/// id.
pub async fn list_agents_as_agent(
    RequireAgent(agent): RequireAgent,
) -> Result<Response, StatusCode> {
    let agents = TaskflowAgent::objects()
        .filter(taskflow_agent::PROJECT.eq(agent.project_id))
        .order_by(taskflow_agent::ID.asc())
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    // Derive liveness for the whole roster from ONE session query rather than a
    // per-agent count — this is the "who else is around?" call, so it should not
    // fan out into N queries. Same correction as `whoami`: a stored busy/idle
    // with no live session behind it is stale and reads as offline.
    let now = chrono::Utc::now();
    let live_agent_ids: std::collections::HashSet<i64> = TaskflowAgentSession::objects()
        .filter(
            taskflow_agent_session::PROJECT.eq(agent.project_id)
                & taskflow_agent_session::STATUS.eq(CONNECTED_SESSION),
        )
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .iter()
        .filter(|s| session_is_live(s, now))
        .map(|s| s.agent.id())
        .collect();

    let items: Vec<serde_json::Value> = agents
        .into_iter()
        .map(|a| {
            let status = effective_agent_status(a.status, live_agent_ids.contains(&a.id));
            json!({
                "id": a.id,
                "display_name": a.display_name,
                "identifier": a.identifier,
                "status": status,
                "last_seen_at": a.last_seen_at,
                // #1088: provider for everyone; the start command only on the
                // caller's OWN row — it is an arbitrary shell line, never a
                // peer's to read.
                "provider": a.provider,
                "start_command": if a.id == agent.agent_id { a.start_command.clone() } else { None },
            })
        })
        .collect();

    Ok((StatusCode::OK, Json(json!(items))).into_response())
}

/// `GET /api/taskflow/agents/prompts` — this agent's currently OPEN (pending)
/// prompts, on the sessions that still exist.
///
/// #127: the MCP hydrates its message gate from this on connect/reconnect. Prompt
/// creation is a realtime `:prompts` event, but those are at-most-once and not
/// replayed — so a prompt raised while the stream was down, or one already
/// pending when the MCP (re)starts, would otherwise be invisible and let chat be
/// typed into the open prompt. This authoritative read closes that gap. Scoped to
/// the caller's own agent id, so it never leaks another agent's prompts.
///
/// ## Why there is also a SESSION term
///
/// The gate protects a PANE, and a pane is a session. A prompt whose session is
/// gone cannot be waiting on any pane the caller owns — but it used to be
/// reported anyway, because this query had no session term at all. An agent
/// restarted into a NEW session (a different tmux pane, or `host:pid` outside
/// tmux) while an old row still held a `pending` prompt therefore read as
/// blocked: the gate shut on a question nobody's terminal was showing, and
/// every message for the LIVE session queued behind it for ever, silently —
/// while `whoami` reported the agent connected and the event stream answered
/// 200. Cancelling it is the other half of the fix; this is the half that stops
/// the row being reported at all.
///
/// Liveness is [`live_session_ids`] — `connected` AND heartbeated inside
/// [`AGENT_HEARTBEAT_WINDOW_SECS`], the same rule `register_session` uses to
/// decide a session's row is abandoned, and the same rule the roster and
/// `whoami` use to decide the agent is offline. One definition of "this session
/// is dead", not a second one here.
///
/// ## The fallback, and why it is not a hole
///
/// If the agent has NO live session at all, every pending prompt is still
/// reported. Delivery is paused by an agent that cannot reach the backend, so
/// during a longer outage (heartbeats are every 30s against a 90s window) the
/// genuinely-blocked agent has no live session — and answering "you are blocked
/// on nothing" there would open the gate mid-outage and let the reconnect's
/// catch-up type chat into the prompt that IS still on the screen. That is the
/// corruption #127 exists to prevent. So this errs toward BLOCKING, which costs
/// queued messages that flush once the prompt resolves, never a corrupted answer.
/// The stale-session filter can only bite when a live session is there to receive
/// the delivery.
pub async fn list_open_prompts_as_agent(
    RequireAgent(agent): RequireAgent,
) -> Result<Response, StatusCode> {
    let now = chrono::Utc::now();
    let live_sessions = live_session_ids(agent.agent_id, now).await?;

    let prompts = TaskflowAgentPrompt::objects()
        .filter(
            taskflow_agent_prompt::AGENT.eq(agent.agent_id)
                & taskflow_agent_prompt::STATUS.eq(PENDING_PROMPT),
        )
        .order_by(taskflow_agent_prompt::ID.asc())
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let prompts: Vec<TaskflowAgentPrompt> = if live_sessions.is_empty() {
        prompts
    } else {
        prompts
            .into_iter()
            .filter(|p| live_sessions.contains(&p.session.id()))
            .collect()
    };

    let items: Vec<serde_json::Value> = prompts
        .into_iter()
        .map(|p| {
            json!({
                "id": p.id,
                "agent": p.agent.id(),
                "session": p.session.id(),
                "status": p.status,
            })
        })
        .collect();

    Ok((StatusCode::OK, Json(json!(items))).into_response())
}

/// Query for `GET /api/taskflow/agents/activity`. `task` optionally narrows to
/// one task's activity; `limit` caps the page (default 50, max 200).
#[derive(Debug, Deserialize)]
pub struct ListActivityQuery {
    #[serde(default)]
    pub task: Option<i64>,
    #[serde(default)]
    pub limit: Option<i64>,
}

/// `GET /api/taskflow/agents/activity?task=&limit=` (agent-authed) — the recent
/// `TaskflowTaskActivity` in the agent's project, newest first, capped. `?task=`
/// narrows to one task's stream. Returns the full activity rows as a flat array.
pub async fn list_activity_as_agent(
    RequireAgent(agent): RequireAgent,
    Query(params): Query<ListActivityQuery>,
) -> Result<Response, StatusCode> {
    let mut query = TaskflowTaskActivity::objects()
        .filter(taskflow_task_activity::PROJECT.eq(agent.project_id));
    if let Some(task_id) = params.task {
        query = query.filter(taskflow_task_activity::TASK.eq(task_id));
    }

    let activity = query
        .order_by(taskflow_task_activity::ID.desc())
        .limit(effective_limit(params.limit))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    Ok((StatusCode::OK, Json(json!(activity))).into_response())
}

// ---------------------------------------------------------------------------
// Agent event stream — instant delivery of messages to a running agent.
// ---------------------------------------------------------------------------

/// `GET /api/taskflow/agents/events` (agent-authed) — a Server-Sent Events
/// stream of this agent's project chat traffic.
///
/// WHY A SEPARATE ROUTE. The framework already serves `/realtime/sse`, but its
/// group policy authenticates a USER and checks project membership
/// (`may_join` in backend/src/realtime.rs). An agent credential is not a user,
/// so it can never pass that gate. Rather than widen a policy that guards every
/// group, this registers directly with the realtime hub and authorizes the join
/// itself: the credential already pins the agent to one project, so the only
/// group it can ever be given is that project's message group.
///
/// The alternative — having the agent poll — is what this replaces. A poll makes
/// message delivery as slow as its interval, and every agent pays for the
/// interval even when nothing is said.
/// Keys the dashboard may send to a terminal — digits and named navigation keys
/// only, matching the MCP send-keys whitelist (`sendKeyToPane`). Never a control
/// combo, so a compromised or buggy client can't `C-c` an agent's pane.
fn is_allowed_terminal_key(key: &str) -> bool {
    matches!(
        key,
        "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"
            | "Up" | "Down" | "Left" | "Right" | "Enter" | "Space" | "Tab" | "Escape" | "BSpace"
    )
}

/// #180: the longest line the dashboard may type into a pane. Matches the
/// column's `max_length`; a command or a short prompt fits with room to spare.
const MAX_TERMINAL_TEXT_CHARS: usize = 1000;

/// #180: a line the dashboard may type into a pane — non-blank, within the cap,
/// and printable only. A newline would submit early and an ESC would read as
/// the Escape key, so any control character is a 400 rather than something to
/// strip: the human should see their text refused, not silently altered.
fn is_allowed_terminal_text(text: &str) -> bool {
    !text.trim().is_empty()
        && text.chars().count() <= MAX_TERMINAL_TEXT_CHARS
        && !text.chars().any(char::is_control)
}

/// Exactly one of `key` (a named key to press) or `text` (a line to type and
/// submit, #180).
#[derive(Debug, Deserialize)]
pub struct TerminalKeyInput {
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
}

/// `POST /api/taskflow/agents/{agent}/terminal-input` (human-authed) — send ONE
/// key, or one line of text (#180), to an agent's terminal. Recording the row
/// broadcasts it on the project's `terminal_inputs` realtime group; the target
/// agent's MCP mirror types it into its tmux pane (other agents ignore it — the
/// `agent` id is projected on the event). Member-gated on the agent's project;
/// a key outside the allowlist, text with a control character, or a body with
/// both or neither is a 400, so no control combo can reach a pane.
/// #1127: may `user` drive this agent's terminal (send keys or text, answer or
/// dismiss its permission prompts)? An ACTIVE owner or admin of its project,
/// the human who linked the agent, or a superuser. Plain members can still
/// chat with it; they can't type into it.
pub async fn may_drive_agent(user: i64, agent: &TaskflowAgent) -> Result<bool, StatusCode> {
    if agent.linked_by.as_ref().map(|u| u.id()) == Some(user) {
        // Still has to be an active member: a human who left the project
        // doesn't keep driving the agent they once linked.
        return Ok(TaskflowProjectMember::objects()
            .filter(
                taskflow_project_member::PROJECT.eq(agent.project.id())
                    & taskflow_project_member::USER.eq(user)
                    & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
            )
            .first()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
            .is_some());
    }
    let is_superuser = AuthUser::objects()
        .filter(auth_user::ID.eq(user))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .is_some_and(|u| u.is_superuser);
    if is_superuser {
        return Ok(true);
    }
    let member = TaskflowProjectMember::objects()
        .filter(
            taskflow_project_member::PROJECT.eq(agent.project.id())
                & taskflow_project_member::USER.eq(user)
                & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(member.is_some_and(|m| matches!(m.role, TaskflowProjectRole::Owner | TaskflowProjectRole::Admin)))
}

async fn may_drive_prompt_agent(user: i64, prompt: &TaskflowAgentPrompt) -> Result<bool, StatusCode> {
    let agent = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(prompt.agent.id()))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;
    may_drive_agent(user, &agent).await
}

fn not_allowed_to_drive() -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({
            "error": "not_allowed_to_drive",
            "detail": "Only project owners and admins, or the person who linked this agent, can type into its terminal or answer its prompts.",
        })),
    )
        .into_response()
}

pub async fn send_terminal_key(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(agent_id): Path<i64>,
    Json(input): Json<TerminalKeyInput>,
) -> Result<Response, StatusCode> {
    let (keys, text) = match (input.key, input.text) {
        (Some(key), None) if is_allowed_terminal_key(&key) => (key, None),
        (None, Some(text)) if is_allowed_terminal_text(&text) => (String::new(), Some(text)),
        _ => return Err(StatusCode::BAD_REQUEST),
    };

    let agent = TaskflowAgent::objects()
        .get(taskflow_agent::ID.eq(agent_id))
        .await
        .map_err(|_| StatusCode::NOT_FOUND)?;

    // #1127: driving an agent's terminal is for the people responsible for
    // it (owners, admins, and the human who linked it), not every member.
    if !may_drive_agent(user_id, &agent).await? {
        return Ok(not_allowed_to_drive());
    }

    let row = TaskflowTerminalInput::objects()
        .create(TaskflowTerminalInput {
            id: 0,
            project: agent.project.clone(),
            agent: ForeignKey::new(agent.id),
            keys,
            text,
            created_at: None,
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    Ok((StatusCode::CREATED, Json(json!({ "id": row.id }))).into_response())
}

pub async fn agent_event_stream(
    RequireAgent(agent): RequireAgent,
) -> Result<Response, StatusCode> {
    use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
    use std::collections::HashSet;
    use tokio_stream::{StreamExt, wrappers::ReceiverStream};
    use umbral_realtime::Realtime;

    if !Realtime::is_installed() {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }

    // The ONLY group an agent connection is ever placed in. Not client-supplied:
    // it is derived from the credential, so an agent cannot listen to another
    // project by asking.
    // Messages to deliver, and prompt answers to type back. Both are derived
    // from the credential's project — never client-supplied.
    let mut groups = HashSet::new();
    groups.insert(format!("project:{}:messages", agent.project_id));
    groups.insert(format!("project:{}:prompts", agent.project_id));
    // Terminal keys the dashboard sends; the mirror types the ones addressed to
    // this agent into its pane (the event carries the target `agent` id).
    groups.insert(format!("project:{}:terminal_inputs", agent.project_id));

    let registry = Realtime::registry();
    let (conn_id, rx) = registry
        .register(None, groups, AGENT_STREAM_BUFFER)
        .await
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;

    // Deregistering on disconnect is not optional: without it every dropped
    // agent connection leaves an entry in the hub's group index forever.
    let guard = AgentStreamGuard { registry, conn_id };

    let stream = ReceiverStream::new(rx).map(move |event| {
        // Hold the guard inside the stream so it drops exactly when the stream
        // does — i.e. when the client disconnects.
        let _guard = &guard;
        Ok::<_, std::convert::Infallible>(
            SseEvent::default().event("u").data(
                json!({ "c": event.channel, "e": event.event, "d": event.data }).to_string(),
            ),
        )
    });

    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response())
}

/// Per-connection event buffer. Chat traffic is bursty but small; a slow client
/// that fills this is dropped by the hub rather than allowed to grow unbounded.
const AGENT_STREAM_BUFFER: usize = 64;

/// Removes the connection from the realtime hub when the stream is dropped.
/// `deregister` is async and `Drop` is not, so it spawns — the server runtime is
/// always present here.
struct AgentStreamGuard {
    registry: std::sync::Arc<umbral_realtime::Registry>,
    conn_id: u64,
}

impl Drop for AgentStreamGuard {
    fn drop(&mut self) {
        let registry = self.registry.clone();
        let id = self.conn_id;
        tokio::spawn(async move {
            registry.deregister(id).await;
        });
    }
}

// ---------------------------------------------------------------------------
// Terminal prompts — a question the agent's screen is BLOCKED on.
// ---------------------------------------------------------------------------

/// The body of `POST /api/taskflow/agents/sessions/{session}/prompt`.
#[derive(Debug, Deserialize)]
pub struct ReportPromptInput {
    pub question: String,
    /// JSON array of `{ number, label }`, already serialized by the agent.
    pub options_json: String,
    #[serde(default)]
    pub kind: Option<String>,
    pub fingerprint: String,
}

const MAX_PROMPT_QUESTION_CHARS: usize = 2_000;
const MAX_PROMPT_OPTIONS_CHARS: usize = 8_000;

/// `POST /api/taskflow/agents/sessions/{session}/prompt` (agent-authed) — record
/// that this session is waiting on a question.
///
/// UPSERT by fingerprint: the agent re-reports on every capture while the prompt
/// is on screen (it has no event to fire when one appears), so a plain insert
/// would pile up a row per second. Re-reporting the same question is a no-op.
/// The user of the agent's "current DM" (#6): the sender of the most recent
/// human message in any Direct channel the agent is on. `None` when the agent
/// has no direct-message history — the prompt then stays project-wide (the
/// dashboard shows it to everyone). Bounded lookback (the newest 50 DM messages)
/// so a long history never turns this into a scan.
async fn current_dm_user(agent_id: i64) -> Result<Option<i64>, StatusCode> {
    let memberships = TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::AGENT.eq(agent_id))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let channel_ids: Vec<i64> = memberships.iter().map(|m| m.channel.id()).collect();
    if channel_ids.is_empty() {
        return Ok(None);
    }

    let direct_ids: Vec<i64> = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::ID.in_(&channel_ids))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .into_iter()
        .filter(|c| c.kind == TaskflowChannelKind::Direct)
        .map(|c| c.id)
        .collect();
    if direct_ids.is_empty() {
        return Ok(None);
    }

    let recent = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::CHANNEL.in_(&direct_ids))
        .order_by(taskflow_agent_message::ID.desc())
        .limit(50)
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    Ok(recent
        .into_iter()
        .find(|m| m.sender_kind == TaskflowChannelMemberKind::User && m.sender_user.is_some())
        .and_then(|m| m.sender_user.map(|fk| fk.id())))
}

pub async fn report_session_prompt(
    RequireAgent(agent): RequireAgent,
    Path(session_id): Path<i64>,
    Json(input): Json<ReportPromptInput>,
) -> Result<Response, StatusCode> {
    let session = load_owned_session(session_id, agent.agent_id).await?;
    let question = input.question.trim().to_string();
    if question.is_empty()
        || question.chars().count() > MAX_PROMPT_QUESTION_CHARS
        || input.options_json.chars().count() > MAX_PROMPT_OPTIONS_CHARS
    {
        return Err(StatusCode::BAD_REQUEST);
    }

    // Already recorded and still pending → return it untouched. This is the
    // common path, hit once per capture.
    if let Some(existing) = TaskflowAgentPrompt::objects()
        .filter(
            taskflow_agent_prompt::SESSION.eq(session.id)
                & taskflow_agent_prompt::FINGERPRINT.eq(input.fingerprint.as_str())
                & taskflow_agent_prompt::STATUS.eq(PENDING_PROMPT),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    {
        return Ok((StatusCode::OK, Json(existing)).into_response());
    }

    // A different question replaces the old one: the agent can only ever block on
    // one prompt at a time, so anything still pending is stale.
    cancel_pending_prompts(session.id).await?;

    // #6: direct the question at whoever the agent is currently DMing.
    let target_user = current_dm_user(agent.agent_id).await?;

    let created = TaskflowAgentPrompt::objects()
        .create(TaskflowAgentPrompt {
            id: 0,
            project: ForeignKey::new(agent.project_id),
            agent: ForeignKey::new(agent.agent_id),
            session: ForeignKey::new(session.id),
            target_user: target_user.map(ForeignKey::new),
            question,
            options_json: input.options_json,
            kind: input.kind.unwrap_or_else(|| "single".to_string()),
            fingerprint: input.fingerprint,
            status: TaskflowPromptStatus::Pending,
            answer: None,
            answer_json: None,
            answer_text_json: None,
            answered_by: None,
            answered_at: None,
            created_at: None,
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    Ok((StatusCode::OK, Json(created)).into_response())
}

/// `POST /api/taskflow/agents/sessions/{session}/prompt/clear` (agent-authed) —
/// the prompt left the screen (answered at the keyboard, or cancelled).
pub async fn clear_session_prompt(
    RequireAgent(agent): RequireAgent,
    Path(session_id): Path<i64>,
) -> Result<Response, StatusCode> {
    let session = load_owned_session(session_id, agent.agent_id).await?;
    let cleared = cancel_pending_prompts(session.id).await?;
    Ok((StatusCode::OK, Json(json!({ "cleared": cleared }))).into_response())
}

/// The body of `POST /api/taskflow/prompts/{prompt}/answer`.
#[derive(Debug, Deserialize)]
pub struct AnswerPromptInput {
    /// The option NUMBER to press, for a single-select question.
    #[serde(default)]
    pub choice: Option<i64>,
    /// The option numbers to toggle, for a multi-select question. Verified
    /// against a live Claude Code session: numbers TOGGLE checkboxes, then Right
    /// opens a review pane, then 1 submits — so a multi answer is a set, and
    /// sending one digit would silently answer the wrong thing.
    #[serde(default)]
    pub choices: Option<Vec<i64>>,
    /// One choice list PER QUESTION, for a prompt carrying several questions.
    ///
    /// `AskUserQuestion` accepts a set, and the agent's terminal shows them one
    /// at a time, so the whole set is answered at once and replayed in order. A
    /// partial set is refused: the agent would send the leftover digits at
    /// whatever screen it had moved on to.
    #[serde(default)]
    pub answers: Option<Vec<Vec<i64>>>,
    /// Chose "Cancel" on the review screen rather than "Submit".
    ///
    /// The answers still come with it and are still validated and stored: the
    /// review screen only exists once every question has been answered, so the
    /// agent replays the choices to GET there and only then presses cancel.
    #[serde(default)]
    pub cancel: Option<bool>,
    /// One free-text value per question, `null` where the question has no Other
    /// pick. Only valid where that question has an `is_other` option and its
    /// number is in the answer set.
    #[serde(default)]
    pub texts: Option<Vec<Option<String>>>,
}

/// One question inside a multi-question `options_json`.
#[derive(Debug, Deserialize)]
struct PromptQuestionPayload {
    #[serde(default)]
    kind: Option<String>,
    options: Vec<PromptOptionPayload>,
}

/// The questions a prompt is asking, whichever shape `options_json` is in.
///
/// Legacy rows store a bare option list for a single question; newer rows store
/// a list of questions. Both must keep working — rows written before the change
/// are still in the table, and an unreadable prompt blocks its agent forever.
fn prompt_questions(options_json: &str, kind: &str) -> Vec<PromptQuestionPayload> {
    if let Ok(questions) = serde_json::from_str::<Vec<PromptQuestionPayload>>(options_json)
        && !questions.is_empty()
    {
        return questions;
    }
    let options: Vec<PromptOptionPayload> =
        serde_json::from_str(options_json).unwrap_or_default();
    if options.is_empty() {
        return Vec::new();
    }
    vec![PromptQuestionPayload {
        kind: Some(kind.to_string()),
        options,
    }]
}

/// `POST /api/taskflow/prompts/{prompt}/answer` (human-authed) — answer a
/// question an agent is blocked on.
///
/// Recording the answer is all this does. The keystroke is sent by the agent's
/// own process, which is watching for this row to change — the server has no
/// access to anyone's terminal, and should not.
pub async fn answer_prompt(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(prompt_id): Path<i64>,
    Json(input): Json<AnswerPromptInput>,
) -> Result<Response, StatusCode> {
    let mut prompt = TaskflowAgentPrompt::objects()
        .filter(taskflow_agent_prompt::ID.eq(prompt_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;

    // #1127: answering an agent's permission prompt drives its terminal, so
    // it takes the same rule as sending keys (owners, admins, its human).
    if !may_drive_prompt_agent(user_id, &prompt).await? {
        return Ok(not_allowed_to_drive());
    }

    if prompt.status != TaskflowPromptStatus::Pending {
        // Answering twice is a race between two humans, not an error worth a
        // 500 — tell the caller it is settled and by what.
        return Ok((StatusCode::CONFLICT, Json(prompt)).into_response());
    }

    // Every chosen number must be one the agent actually offered. Without this
    // the API would happily type an arbitrary digit into a live terminal.
    let questions = prompt_questions(&prompt.options_json, &prompt.kind);
    if questions.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }

    // One choice list per question. The legacy single-question shapes collapse
    // into a one-element set so validation and storage have one path.
    let sets: Vec<Vec<i64>> = match (&input.answers, &input.choices, input.choice) {
        (Some(sets), _, _) => sets.clone(),
        (_, Some(list), _) if !list.is_empty() => vec![list.clone()],
        (_, _, Some(one)) => vec![vec![one]],
        _ => return Err(StatusCode::BAD_REQUEST),
    };

    // Every question must be answered. A partial set would leave the agent
    // replaying digits into a screen that has already moved on.
    if sets.len() != questions.len() {
        return Err(StatusCode::BAD_REQUEST);
    }

    for (set, question) in sets.iter().zip(questions.iter()) {
        if set.is_empty() {
            return Err(StatusCode::BAD_REQUEST);
        }
        // Validated against THIS question's options, not the union across
        // questions: a number valid for question 2 may not exist in question 1,
        // and these digits are typed into a live terminal.
        if !set
            .iter()
            .all(|n| question.options.iter().any(|option| option.number == *n))
        {
            return Err(StatusCode::BAD_REQUEST);
        }
        // Each question carries its own kind — a set can mix single and multi.
        let kind = question.kind.as_deref().unwrap_or("single");
        if kind != "multi" && set.len() != 1 {
            return Err(StatusCode::BAD_REQUEST);
        }
    }

    // Free text, if present: one per question, only where that question has an
    // Other option that was actually picked, and within the length bound.
    let texts: Vec<Option<String>> = match &input.texts {
        None => vec![None; questions.len()],
        Some(t) if t.len() == questions.len() => t.clone(),
        Some(_) => return Err(StatusCode::BAD_REQUEST),
    };
    for ((text, set), question) in texts.iter().zip(sets.iter()).zip(questions.iter()) {
        let Some(text) = text else { continue };
        if text.chars().count() > 2000 {
            return Err(StatusCode::BAD_REQUEST);
        }
        // The Other option is the one flagged is_other; its number must be in
        // this question's answer set, or there is no field the text belongs to.
        let other = question.options.iter().find(|o| o.is_other);
        match other {
            Some(o) if set.contains(&o.number) => {}
            _ => return Err(StatusCode::BAD_REQUEST),
        }
    }

    let cancelled = input.cancel.unwrap_or(false);
    prompt.status = if cancelled {
        TaskflowPromptStatus::Cancelled
    } else {
        TaskflowPromptStatus::Answered
    };
    // `answer` keeps the first choice for display.
    prompt.answer = sets.first().and_then(|set| set.first()).copied();
    // A single-question prompt stays FLAT (`[2]`) so rows and readers written
    // before multi-question support keep working; a set is stored nested
    // (`[[2],[1,3]]`) so the agent can replay each question in order.
    prompt.answer_json = Some(
        if questions.len() == 1 {
            serde_json::to_string(&sets[0])
        } else {
            serde_json::to_string(&sets)
        }
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?,
    );
    prompt.answer_text_json = if texts.iter().any(Option::is_some) {
        Some(serde_json::to_string(&texts).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?)
    } else {
        None
    };
    prompt.answered_by = Some(ForeignKey::new(user_id));
    prompt.answered_at = Some(chrono::Utc::now());
    let saved = TaskflowAgentPrompt::objects()
        .save(prompt)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    Ok((StatusCode::OK, Json(saved)).into_response())
}

/// `POST /api/taskflow/prompts/{prompt}/cancel` (human-authed) — dismiss a card
/// for a question that was already resolved in the agent's own terminal.
///
/// ## The gap this closes
///
/// `mcp/src/prompt-gate.ts` pauses pane message delivery while THIS agent has an
/// open prompt — injecting text into a pane waiting on a prompt corrupts the
/// answer (#127). Its only authority is `list_open_prompts_as_agent`, which lists
/// this agent's `pending` prompts. Every other way to stop a prompt being
/// `pending` is driven by the AGENT (`report_session_prompt` supersedes,
/// `clear_session_prompt` when its pane-watcher sees the prompt leave the
/// screen); `answer_prompt` is the one human path and it *answers*, typing keys
/// into a terminal. So a prompt answered at the keyboard whose transition the MCP
/// missed stays `pending` for ever, and every message for that agent queues
/// behind it silently.
///
/// This is the missing human half: dismiss the row, emit the same `:prompts`
/// event the other paths do (via [`cancel_prompt_row`]'s per-row save), and the
/// running agent's gate opens with no reconnect.
///
/// ## Authorisation
///
/// `answer_prompt`'s exactly, because it is the same class of write: the prompt's
/// own project, and an ACTIVE membership of it read from the table, never from
/// the request. A cancel any authenticated user could fire would let one member
/// unblock another member's agent.
///
/// Deliberately PER-PROMPT, not per-session: the caller is dismissing one card,
/// and the session (or the agent) may legitimately have another question open —
/// which must keep its own gate closed.
///
/// Only a `pending` prompt moves. A card is stale the moment the agent's own
/// watcher gets there first, and a 4xx/5xx on a prompt that is already settled
/// would be worse than a quiet success — so an already-terminal prompt returns
/// 200 with its current state.
pub async fn cancel_prompt(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(prompt_id): Path<i64>,
) -> Result<Response, StatusCode> {
    let prompt = TaskflowAgentPrompt::objects()
        .filter(taskflow_agent_prompt::ID.eq(prompt_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;

    // #1127: dismissing a prompt unblocks the agent: the same rule as answering.
    if !may_drive_prompt_agent(user_id, &prompt).await? {
        return Ok(not_allowed_to_drive());
    }

    // Already answered / already cancelled → nothing to unblock, and nothing to
    // report as a failure either. The helper returns the row untouched, so the
    // caller can reconcile its card from the response.
    let settled = cancel_prompt_row(prompt, Some(user_id)).await?;
    Ok((StatusCode::OK, Json(settled)).into_response())
}

/// How long a person-dismissed prompt can still be reopened.
const REOPEN_WINDOW_HOURS: i64 = 24;

/// Reopen a prompt a PERSON dismissed (cancelled, `answered_by` set, no
/// answer), so a question cleared by mistake isn't lost. Same permission as
/// answering. Refused when the agent already has another pending prompt (it can
/// only be stopped at one question at a time), when it was cleared by the
/// agent itself (nobody attributed: it left the screen), or after 24 hours.
/// Saved with `Manager::save` so `post_save` broadcasts `:prompts` and a
/// running agent's MCP holds its message queue again. Answering it later still
/// goes through the MCP's screen check, which refuses to type into a screen
/// that no longer shows the question.
pub async fn reopen_prompt(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(prompt_id): Path<i64>,
) -> Result<Response, StatusCode> {
    let mut prompt = TaskflowAgentPrompt::objects()
        .filter(taskflow_agent_prompt::ID.eq(prompt_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;
    if !may_drive_prompt_agent(user_id, &prompt).await? {
        return Ok(not_allowed_to_drive());
    }
    let refuse = |detail: &str| {
        Ok((StatusCode::CONFLICT, Json(serde_json::json!({ "detail": detail }))).into_response())
    };
    if prompt.status == TaskflowPromptStatus::Pending {
        return Ok((StatusCode::OK, Json(prompt)).into_response());
    }
    let dismissed_by_person = prompt.status == TaskflowPromptStatus::Cancelled
        && prompt.answered_by.is_some()
        && prompt.answer.is_none()
        && prompt.answer_json.is_none();
    if !dismissed_by_person {
        return refuse("Only a question someone dismissed can be reopened; this one was answered or left the agent's screen.");
    }
    let stamp = prompt.answered_at.or(prompt.created_at);
    if stamp.is_some_and(|t| chrono::Utc::now() - t > chrono::Duration::hours(REOPEN_WINDOW_HOURS)) {
        return refuse("This question was dismissed more than a day ago and can't be reopened.");
    }
    let agent_id = prompt.agent.id();
    let other_pending = TaskflowAgentPrompt::objects()
        .filter(taskflow_agent_prompt::AGENT.eq(agent_id) & taskflow_agent_prompt::STATUS.eq(PENDING_PROMPT))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if other_pending.is_some() {
        return refuse("The agent is already waiting on another question. Answer that one first.");
    }
    prompt.status = TaskflowPromptStatus::Pending;
    prompt.answered_by = None;
    prompt.answered_at = None;
    let saved = TaskflowAgentPrompt::objects()
        .save(prompt)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok((StatusCode::OK, Json(saved)).into_response())
}

/// One option as stored in `options_json`.
#[derive(Debug, Deserialize)]
struct PromptOptionPayload {
    number: i64,
    // The hook writes this as camelCase `isOther`; rename so serde matches.
    #[serde(rename = "isOther", default)]
    is_other: bool,
}

/// The stored value of `TaskflowPromptStatus::Pending` (the column is text).
const PENDING_PROMPT: &str = "pending";

/// Move ONE prompt to `Cancelled` iff it is still `Pending`, and return it as
/// stored (so a caller that found it already terminal gets that state back
/// rather than a lie about what it did).
///
/// The `save` is load-bearing, and it is why this is the shared primitive rather
/// than a loop body. `Manager::save` is the ORM's PER-ROW write path, so it fires
/// `post_save:taskflow_agent_prompt` — the signal
/// `backend/src/realtime.rs`'s `Expose::<TaskflowAgentPrompt>` subscribes to and
/// broadcasts the `:prompts` event on. That broadcast, routed to the gate by
/// `mcp/src/events.ts`, is what opens a RUNNING agent's message gate without a
/// reconnect. A queryset `update_values` would fire `bulk_post_save` instead,
/// which `Expose` never sees: the row would move and no agent would be un-gated.
///
/// `by` is the person who dismissed it (None when the agent cleared its own
/// prompt). It is recorded in `answered_by` with no answer, which is what makes
/// a dismissal reopenable (`reopen_prompt`); the MCP's `isAnsweredPrompt`
/// still ignores it because there is no answer to replay.
async fn cancel_prompt_row(
    mut row: TaskflowAgentPrompt,
    by: Option<i64>,
) -> Result<TaskflowAgentPrompt, StatusCode> {
    if row.status != TaskflowPromptStatus::Pending {
        return Ok(row);
    }
    row.status = TaskflowPromptStatus::Cancelled;
    if let Some(user) = by {
        row.answered_by = Some(ForeignKey::new(user));
        row.answered_at = Some(chrono::Utc::now());
    }
    TaskflowAgentPrompt::objects()
        .save(row)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

/// Mark every pending prompt on a session cancelled. Returns how many.
///
/// Best-effort per row, exactly as before this shared the primitive: a prompt
/// that fails to save stays pending and the next report/clear retries it, and
/// the caller's own write (a new prompt, a cleared screen) must not fail on it.
async fn cancel_pending_prompts(session_id: i64) -> Result<usize, StatusCode> {
    let pending = TaskflowAgentPrompt::objects()
        .filter(
            taskflow_agent_prompt::SESSION.eq(session_id)
                & taskflow_agent_prompt::STATUS.eq(PENDING_PROMPT),
        )
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let count = pending.len();
    for row in pending {
        let _ = cancel_prompt_row(row, None).await;
    }
    Ok(count)
}

// ---------------------------------------------------------------------------
// #43: one-time realtime SSE tickets
// ---------------------------------------------------------------------------

/// How long a minted SSE ticket stays valid before it must be re-minted. Short
/// on purpose — the client mints one right before opening `EventSource`.
const REALTIME_TICKET_TTL_SECS: i64 = 60;

/// A client-generated, high-entropy ticket value (32 bytes of `getRandomValues`,
/// base64). Only its hash is stored; the client presents the plaintext on
/// connect. Same shape as a message `client_nonce`.
#[derive(Debug, Deserialize)]
pub struct MintTicketInput {
    pub ticket: String,
}

/// `POST /api/taskflow/realtime/ticket` (token-authed) — bind a one-time ticket
/// to the caller for the SSE handshake (#43). Stores only the hash, with a short
/// TTL. `EventSource` then connects with `?ticket=<plaintext>`.
pub async fn mint_realtime_ticket(
    RequireAuth(user_id): RequireAuth<i64>,
    Json(input): Json<MintTicketInput>,
) -> Result<Response, StatusCode> {
    let ticket = input.ticket.trim();
    // Reject a low-entropy ticket outright — the client is expected to send 32
    // random bytes, base64-encoded (~43 chars).
    if ticket.len() < 32 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let expires_at = chrono::Utc::now() + chrono::Duration::seconds(REALTIME_TICKET_TTL_SECS);
    TaskflowRealtimeTicket::objects()
        .create(TaskflowRealtimeTicket {
            id: 0,
            user: ForeignKey::new(user_id),
            token_hash: umbral_auth::digest_token(ticket),
            expires_at,
            used_at: None,
            created_at: None,
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok((StatusCode::CREATED, Json(json!({ "expires_at": expires_at }))).into_response())
}

/// Redeem a presented ticket → the user id it was minted for, or `None` if it is
/// unknown, expired, or already used. Single-use: the first redemption marks it
/// used so a replay fails. Called by the realtime identity resolver (#43).
pub async fn consume_realtime_ticket(plaintext: &str) -> Option<i64> {
    let hash = umbral_auth::digest_token(plaintext.trim());
    let now = chrono::Utc::now();
    let ticket = TaskflowRealtimeTicket::objects()
        .filter(taskflow_realtime_ticket::TOKEN_HASH.eq(hash))
        .first()
        .await
        .ok()
        .flatten()?;
    if ticket.used_at.is_some() || ticket.expires_at <= now {
        return None;
    }
    let user_id = ticket.user.id();
    // Mark used so the ticket can't be replayed. Best-effort: even a lost race
    // here is bounded by the TTL.
    let mut used = ticket;
    used.used_at = Some(now);
    let _ = TaskflowRealtimeTicket::objects().save(used).await;
    Some(user_id)
}

#[cfg(test)]
mod terminal_input_tests {
    use super::{is_allowed_terminal_key, is_allowed_terminal_text, MAX_TERMINAL_TEXT_CHARS};

    // #180: the text path is how a `/command` reaches a pane, so it is exactly
    // as strict about control characters as the key allowlist is about combos.
    #[test]
    fn a_slash_command_or_a_prompt_line_is_allowed() {
        assert!(is_allowed_terminal_text("/compact"));
        assert!(is_allowed_terminal_text("/model opus — and a note with ünïcode"));
    }

    #[test]
    fn blank_text_is_refused() {
        assert!(!is_allowed_terminal_text(""));
        assert!(!is_allowed_terminal_text("   "));
    }

    #[test]
    fn a_control_character_is_refused_not_stripped() {
        // A newline would submit early; ESC reads as the Escape key; C-c is \x03.
        assert!(!is_allowed_terminal_text("/clear\nrm -rf"));
        assert!(!is_allowed_terminal_text("x\u{1b}[2J"));
        assert!(!is_allowed_terminal_text("\u{3}"));
    }

    #[test]
    fn the_cap_is_in_characters_not_bytes() {
        assert!(is_allowed_terminal_text(&"é".repeat(MAX_TERMINAL_TEXT_CHARS)));
        assert!(!is_allowed_terminal_text(&"a".repeat(MAX_TERMINAL_TEXT_CHARS + 1)));
    }

    #[test]
    fn the_key_allowlist_still_refuses_an_empty_key() {
        // What an MCP that predates `text` sees on a text row.
        assert!(!is_allowed_terminal_key(""));
    }
}

/// Who may MANAGE an agent: delete it (`delete_agent`) or edit its role
/// instructions (`set_agent_instructions`). That is a superuser, an ACTIVE
/// owner/admin of the agent's project, or the active member who linked it. A
/// non-member gets 404 (indistinguishable from a missing agent); any other
/// member gets 403. One rule, so the two gates cannot drift apart.
async fn authorize_agent_manager(
    identity: &umbral::auth::Identity,
    agent: &TaskflowAgent,
) -> Result<(), StatusCode> {
    if identity.is_superuser {
        return Ok(());
    }
    let user_id: i64 = identity.pk().map_err(|_| StatusCode::BAD_REQUEST)?;
    let member = TaskflowProjectMember::objects()
        .filter(
            taskflow_project_member::PROJECT.eq(agent.project.id())
                & taskflow_project_member::USER.eq(user_id)
                & taskflow_project_member::STATUS.eq(ACTIVE_MEMBERSHIP),
        )
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        // Not a member: indistinguishable from a missing agent.
        .ok_or(StatusCode::NOT_FOUND)?;
    let manages = matches!(member.role, TaskflowProjectRole::Owner | TaskflowProjectRole::Admin);
    let linked_it = agent.linked_by.as_ref().map(|fk| fk.id()) == Some(user_id);
    if !manages && !linked_it {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(())
}

/// `DELETE /api/taskflow/agents/{agent}` (human-authed)
///
/// Remove an agent identity from its project. Allowed for a superuser, the
/// project's owners and admins, or the human who linked this agent (while they
/// are still an active member) — the same person who could mint it may unmint
/// it. Everyone else, members included, gets 403.
///
/// The agent's credentials, sessions, terminal frames, prompts and roster rows
/// cascade away with it, so its key stops authenticating on the next call. What
/// it *said* stays: messages, reviews and task authorship are `set_null` and keep
/// their denormalized labels. Auto-REST `DELETE /api/taskflow_agent/{id}` is
/// stripped (see `backend/src/rest.rs`) so this gate is the only way in.
pub async fn delete_agent(
    CurrentIdentity(identity): CurrentIdentity,
    Path(agent_id): Path<i64>,
) -> Result<StatusCode, StatusCode> {
    let agent = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;
    authorize_agent_manager(&identity, &agent).await?;

    delete_agent_row(agent.id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The shared remove of both delete paths (human and agent, #605): the row goes,
/// and its credentials, sessions, terminal frames, prompts and roster rows
/// cascade away with it — so its key stops authenticating on the next call.
async fn delete_agent_row(agent_id: i64) -> Result<(), StatusCode> {
    TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id))
        .delete()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(())
}

/// The body of `PUT /api/taskflow/agents/{agent}/instructions`. The `markdown`
/// key is REQUIRED (a missing/typo'd key is a 4xx, not a silent clear); an
/// explicit `null`, empty or whitespace-only value clears the instructions.
#[derive(Debug, Deserialize)]
pub struct SetInstructionsInput {
    // serde treats a missing `Option` as `None`; `deserialize_with` makes the key required.
    #[serde(deserialize_with = "Option::deserialize")]
    pub markdown: Option<String>,
}

/// `PUT /api/taskflow/agents/{agent}/instructions` (human-authed): #615
///
/// Replace an agent's role instructions. The agent reads them on its next
/// `whoami`, with no new key and no restart. Authorization is the same rule as
/// `delete_agent` ([`authorize_agent_manager`]). An agent key is not a human
/// identity, so an agent can never write its own. Auto-REST cannot write the
/// column either (`privileged`).
///
/// A change stamps `instructions_updated_at`, which the MCP watches on
/// reconnect. A no-op leaves it alone so a Save with nothing changed does not
/// page the agent. Only the two columns are written (`update_values`): a
/// whole-row save would clobber a concurrent heartbeat's `status`/`last_seen_at`
/// (and the heartbeat, in turn, writes only those — `write_agent_liveness`). A
/// real change is announced on realtime (`announce_agent_saved`).
pub async fn set_agent_instructions(
    CurrentIdentity(identity): CurrentIdentity,
    Path(agent_id): Path<i64>,
    Json(input): Json<SetInstructionsInput>,
) -> Result<Response, StatusCode> {
    let agent = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;
    authorize_agent_manager(&identity, &agent).await?;
    apply_agent_instructions(agent, input.markdown).await
}

/// The shared write of both instruction paths (human and agent, #605): replace
/// an agent's role instructions, stamp `instructions_updated_at` only on a real
/// change, and announce it on realtime. The GATES live in the callers; this owns
/// the write so the two cannot drift.
async fn apply_agent_instructions(
    agent: TaskflowAgent,
    markdown: Option<String>,
) -> Result<Response, StatusCode> {
    let next = normalize_markdown(markdown);
    let (markdown, updated_at) = if next == agent.instructions_markdown {
        (agent.instructions_markdown, agent.instructions_updated_at)
    } else {
        let now = chrono::Utc::now();
        TaskflowAgent::objects()
            .filter(taskflow_agent::ID.eq(agent.id))
            .update_values(
                json!({ "instructions_markdown": next, "instructions_updated_at": now })
                    .as_object()
                    .cloned()
                    .unwrap_or_default(),
            )
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        // `update_values` fires `bulk_post_save` only; announce the row so other
        // viewers' dashboards hear the change (a no-op save announces nothing).
        announce_agent_saved(agent.id).await;
        (next, Some(now))
    };

    Ok((
        StatusCode::OK,
        Json(json!({
            "agent_id": agent.id,
            "markdown": markdown,
            "updated_at": updated_at,
        })),
    )
        .into_response())
}

// ---------------------------------------------------------------------------
// #660: a channel's files, newest first
// ---------------------------------------------------------------------------

/// May `user_id` see `channel_id`? The SAME rule `rest.rs::visible_channel_ids`
/// applies to the chat tables, expressed through the shared membership helper:
/// the channel's project must be one the caller belongs to, and a PRIVATE room
/// (a DM or a user-created group) additionally requires a roster row. Shared
/// project rooms follow project membership alone.
///
/// Not-found and forbidden answer the same way (404) on purpose: a caller who
/// cannot see a channel must not learn that it exists.
pub async fn ensure_channel_visible(user_id: i64, channel_id: i64) -> Result<TaskflowAgentChannel, StatusCode> {
    let channel = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::ID.eq(channel_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .ok_or(StatusCode::NOT_FOUND)?;

    if !taskflow_projects::scope::can_access_project(user_id, channel.project.id()).await {
        return Err(StatusCode::NOT_FOUND);
    }
    if channel.kind.is_private()
        && !user_on_roster(channel.id, user_id).await?
        && !is_agents_only(channel.id).await?
    {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(channel)
}

/// [`ensure_channel_visible`] for a WRITE into the room (its pinned state,
/// pins, typing): a private room additionally needs the caller on its roster.
/// Project members may WATCH an agents-only room; they do not act in it.
/// (Posting has its own roster gate in `send_message`.)
pub async fn ensure_channel_member(user_id: i64, channel_id: i64) -> Result<TaskflowAgentChannel, StatusCode> {
    let channel = ensure_channel_visible(user_id, channel_id).await?;
    if channel.kind.is_private() && !user_on_roster(channel.id, user_id).await? {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(channel)
}

/// Is this person on the channel's roster?
pub async fn user_on_roster(channel_id: i64, user_id: i64) -> Result<bool, StatusCode> {
    Ok(TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::CHANNEL.eq(channel_id) & taskflow_agent_channel_member::USER.eq(user_id))
        .first()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .is_some())
}

/// Is this an agents-only conversation: at least one agent on the roster and
/// no PERSON? Every member of the project may follow such a private room (DM,
/// group) read-only (Dalmas, 2026-12-11: "I can see agent to agent chats … my
/// agent can be chatting with another agent from another user"). A room with
/// any person on it stays private to its roster, and an empty roster is not a
/// conversation anyone may follow.
pub async fn is_agents_only(channel_id: i64) -> Result<bool, StatusCode> {
    let roster = TaskflowAgentChannelMember::objects()
        .filter(taskflow_agent_channel_member::CHANNEL.eq(channel_id))
        .fetch()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(!roster.is_empty() && roster.iter().all(|m| m.user.is_none() && m.agent.is_some()))
}

#[derive(Debug, Deserialize)]
pub struct ChannelAttachmentsQuery {
    /// Newest-first keyset cursor: the LAST attachment id of the previous page.
    #[serde(default)]
    pub cursor: Option<i64>,
    #[serde(default)]
    pub limit: Option<u32>,
}

/// `GET /api/taskflow/channels/{channel}/attachments` — every attachment in a
/// conversation, newest first, one page at a time (#660's Files tab).
///
/// A dedicated route rather than an auto-REST read because each item carries
/// the SENDER of the message it arrived on, which is a join the REST layer
/// cannot express — and because the Files tab wants a keyset cursor, not page
/// numbers: attachments accumulate while the tab is open, and an offset cursor
/// would skip or repeat rows when one lands.
///
/// Design-room messages need no `is_design` clause here, exactly as in the
/// thread: the CHANNEL is the filter, and the flag is derived from the
/// destination, so filtering on it would drop legitimate rows written before
/// the derivation existed.
pub async fn list_channel_attachments(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(channel_id): Path<i64>,
    Query(query): Query<ChannelAttachmentsQuery>,
) -> Result<Response, StatusCode> {
    ensure_channel_visible(user_id, channel_id).await?;

    const DEFAULT_LIMIT: u32 = 50;
    const MAX_LIMIT: u32 = 100;
    let limit = query.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);

    // One extra row tells us whether another page exists without a COUNT.
    let mut rows = {
        let mut q = TaskflowMessageAttachment::objects()
            .filter(taskflow_message_attachment::CHANNEL.eq(channel_id));
        if let Some(cursor) = query.cursor {
            q = q.filter(taskflow_message_attachment::ID.lt(cursor));
        }
        q.order_by(taskflow_message_attachment::ID.desc())
            .limit(u64::from(limit) + 1)
            .fetch()
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    };
    let has_more = rows.len() as u32 > limit;
    rows.truncate(limit as usize);

    // The senders: one query for the page's messages. A message that is gone
    // (or unreadable) degrades to an unattributed row rather than dropping the
    // attachment — the file is still in the conversation.
    let message_ids: Vec<i64> = rows.iter().map(|row| row.message.id()).collect();
    let messages = if message_ids.is_empty() {
        Vec::new()
    } else {
        TaskflowAgentMessage::objects()
            .filter(taskflow_agent_message::ID.in_(&message_ids))
            .fetch()
            .await
            .unwrap_or_default()
    };
    let by_id: std::collections::HashMap<i64, &TaskflowAgentMessage> =
        messages.iter().map(|message| (message.id, message)).collect();

    let items: Vec<serde_json::Value> = rows
        .iter()
        .map(|row| {
            let message = by_id.get(&row.message.id());
            // The sender trio, resolved the same way the message list resolves
            // it: kind + the id of that kind + the label the writer stored.
            let (sender_kind, sender_id, display_name) = match message {
                Some(message) => (
                    match message.sender_kind {
                        TaskflowChannelMemberKind::User => "user",
                        TaskflowChannelMemberKind::Agent => "agent",
                    },
                    message.sender_user.as_ref().map(|fk| fk.id()).or_else(|| message.sender_agent.as_ref().map(|fk| fk.id())),
                    message.sender_label.clone(),
                ),
                None => ("unknown", None, String::new()),
            };
            json!({
                "id": row.id,
                "name": row.name,
                "content_type": row.content_type,
                "size_bytes": row.size_bytes,
                "url": row.file.url(),
                "file": row.file.key(),
                "channel": channel_id,
                "message_id": row.message.id(),
                "created_at": message.and_then(|m| m.created_at).or(row.created_at),
                "sender": { "kind": sender_kind, "id": sender_id, "display_name": display_name },
            })
        })
        .collect();

    Ok(Json(json!({
        "attachments": items,
        "next_cursor": if has_more { rows.last().map(|row| row.id) } else { None },
    }))
    .into_response())
}
