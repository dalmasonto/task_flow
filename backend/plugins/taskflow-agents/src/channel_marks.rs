//! A person's own mark on a channel: favorite or archived (personal; the
//! room-wide read-only archive is `channel_admin`'s).
//!
//! | Route | Body | Returns |
//! |---|---|---|
//! | `PUT /api/taskflow/channels/{c}/mark` | `{mark: "favorite" \| "archived"}` | 200 `{channel, mark}` |
//! | `DELETE /api/taskflow/channels/{c}/mark` | | 200 `{channel, mark: null}` |
//!
//! Any channel the caller can see, DMs and the shared rooms included (a 404
//! otherwise). Setting replaces the previous mark. The room summary carries
//! each room's `my_mark`, so the list needs no extra request.

use std::collections::HashMap;

use serde::Deserialize;
use serde_json::{Value, json};
use umbral::orm::ForeignKey;
use umbral::prelude::IntoResponse;
use umbral::web::{Json, Path, Response, StatusCode};
use umbral_auth::RequireAuth;

use crate::models::{TaskflowChannelMark, TaskflowChannelUserMark, taskflow_channel_user_mark};

type ApiError = (StatusCode, Json<Value>);

fn err(status: StatusCode, code: &str) -> ApiError {
    (status, Json(json!({ "error": code })))
}

fn internal<E: std::fmt::Display>(e: E) -> ApiError {
    tracing::error!(error = %e, "channel mark failed");
    err(StatusCode::INTERNAL_SERVER_ERROR, "internal")
}

fn mark_str(m: TaskflowChannelMark) -> &'static str {
    match m {
        TaskflowChannelMark::Favorite => "favorite",
        TaskflowChannelMark::Archived => "archived",
    }
}

#[derive(Deserialize)]
pub struct MarkBody {
    mark: String,
}

async fn clear(user: i64, channel: i64) -> Result<(), ApiError> {
    TaskflowChannelUserMark::objects()
        .filter(taskflow_channel_user_mark::CHANNEL.eq(channel) & taskflow_channel_user_mark::USER.eq(user))
        .delete()
        .await
        .map_err(internal)?;
    Ok(())
}

/// `PUT /api/taskflow/channels/{channel}/mark`
pub async fn put(RequireAuth(user): RequireAuth<i64>, Path(channel): Path<i64>, Json(body): Json<MarkBody>) -> Result<Response, ApiError> {
    let mark = match body.mark.as_str() {
        "favorite" => TaskflowChannelMark::Favorite,
        "archived" => TaskflowChannelMark::Archived,
        _ => return Err(err(StatusCode::BAD_REQUEST, "invalid_mark")),
    };
    let c = crate::views::ensure_channel_visible(user, channel).await.map_err(|_| err(StatusCode::NOT_FOUND, "not_found"))?;
    // Replace: one mark per (channel, person).
    clear(user, channel).await?;
    TaskflowChannelUserMark::objects()
        .create(TaskflowChannelUserMark {
            id: 0,
            project: ForeignKey::new(c.project.id()),
            channel: ForeignKey::new(channel),
            user: ForeignKey::new(user),
            mark,
            created_at: None,
        })
        .await
        .map_err(internal)?;
    Ok(Json(json!({ "channel": channel, "mark": mark_str(mark) })).into_response())
}

/// `DELETE /api/taskflow/channels/{channel}/mark`
pub async fn delete(RequireAuth(user): RequireAuth<i64>, Path(channel): Path<i64>) -> Result<Response, ApiError> {
    crate::views::ensure_channel_visible(user, channel).await.map_err(|_| err(StatusCode::NOT_FOUND, "not_found"))?;
    clear(user, channel).await?;
    Ok(Json(json!({ "channel": channel, "mark": null })).into_response())
}

/// My marks in `project`, by channel id (for the room summary).
pub async fn marks_of(user: i64, project: i64) -> Result<HashMap<i64, &'static str>, sqlx::Error> {
    Ok(TaskflowChannelUserMark::objects()
        .filter(taskflow_channel_user_mark::PROJECT.eq(project) & taskflow_channel_user_mark::USER.eq(user))
        .fetch()
        .await?
        .into_iter()
        .map(|m| (m.channel.id(), mark_str(m.mark)))
        .collect())
}
