//! #TSK1639 / #TSK1645: Unified Agents Calendar & "Wake me" timers.
//!
//! Unifies time-based and condition-based wake-ups (`at_time`, `after_time`,
//! `task_unblocked`, `reply_to_message`, `message_in_room`) into a single
//! `CalendarEvent` model with:
//! - Lifecycle: `scheduled -> delivered -> acknowledged | snoozed | overdue | cancelled`
//! - Optional `repeat_until_ack_minutes` and interval/daily/cron recurrence
//! - Closing "what I did" note (`closing_note`) recorded on ack
//! - Missed-slot recovery: if a scheduled slot elapsed past grace, transition
//!   once to `overdue` instead of silently dropping or storming
//! - Multi-agent (A2A) scheduling within the same project

use std::collections::HashMap;

use chrono::{DateTime, Duration, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use taskflow_agents::agent_auth::RequireAgent;
use taskflow_agents::models::{
    TaskflowAgent, TaskflowAgentMessage, TaskflowAgentStatus, TaskflowChannelMemberKind,
    TaskflowMessagePriority, taskflow_agent,
};
use umbral::orm::ForeignKey;
use umbral::web::{Json, Path, Query, StatusCode};
use umbral_auth::RequireAuth;

use crate::models::{
    CalendarEvent, CalendarEventStatus, CalendarOwnerKind, CalendarRecurrenceKind,
    CalendarTriggerKind, calendar_event,
};

type ApiError = (StatusCode, Json<Value>);
type ApiResult = Result<(StatusCode, Json<Value>), ApiError>;

const MAX_TITLE_LEN: usize = 200;
const MAX_NOTE_LEN: usize = 4000;
const MAX_CLOSING_NOTE_LEN: usize = 4000;
const MAX_CRON_LEN: usize = 120;
const MAX_TZ_LEN: usize = 64;
const DEFAULT_LIMIT: usize = 100;
const MAX_LIMIT: usize = 200;
const OVERDUE_GRACE_SECONDS: i64 = 60;
const AGENT_LIVE_MINUTES: i64 = 30;
const DEFAULT_ESCALATION_AFTER_MINUTES: i64 = 30;
const MIN_ESCALATION_AFTER_MINUTES: i64 = 5;
const ESCALATED_PREFIX: &str = "escalated:";

fn err(status: StatusCode, code: &str) -> ApiError {
    (status, Json(json!({ "error": code })))
}

fn internal(e: impl std::fmt::Display) -> ApiError {
    err(StatusCode::INTERNAL_SERVER_ERROR, &format!("db_error: {e}"))
}

async fn ensure_member(user_id: i64, project_id: i64) -> Result<(), ApiError> {
    if taskflow_projects::scope::can_access_project(user_id, project_id).await {
        Ok(())
    } else {
        Err(err(StatusCode::NOT_FOUND, "project"))
    }
}

async fn ensure_agent_in_project(agent_id: i64, project_id: i64) -> Result<(), ApiError> {
    let agent = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id))
        .first()
        .await
        .map_err(internal)?;
    match agent {
        Some(a) if a.project.id() == project_id => Ok(()),
        _ => Err(err(StatusCode::BAD_REQUEST, "target_agent_not_in_project")),
    }
}

fn owner_kind_str(v: CalendarOwnerKind) -> &'static str {
    match v {
        CalendarOwnerKind::Agent => "agent",
        CalendarOwnerKind::User => "user",
    }
}

fn trigger_kind_str(v: CalendarTriggerKind) -> &'static str {
    match v {
        CalendarTriggerKind::AtTime => "at_time",
        CalendarTriggerKind::AfterTime => "after_time",
        CalendarTriggerKind::TaskUnblocked => "task_unblocked",
        CalendarTriggerKind::ReplyToMessage => "reply_to_message",
        CalendarTriggerKind::MessageInRoom => "message_in_room",
    }
}

fn recurrence_kind_str(v: CalendarRecurrenceKind) -> &'static str {
    match v {
        CalendarRecurrenceKind::None => "none",
        CalendarRecurrenceKind::Interval => "interval",
        CalendarRecurrenceKind::Daily => "daily",
        CalendarRecurrenceKind::Cron => "cron",
    }
}

fn status_str(v: CalendarEventStatus) -> &'static str {
    match v {
        CalendarEventStatus::Scheduled => "scheduled",
        CalendarEventStatus::Delivered => "delivered",
        CalendarEventStatus::Acknowledged => "acknowledged",
        CalendarEventStatus::Snoozed => "snoozed",
        CalendarEventStatus::Overdue => "overdue",
        CalendarEventStatus::Cancelled => "cancelled",
    }
}

fn parse_owner_kind(raw: &str) -> Result<CalendarOwnerKind, ApiError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "agent" => Ok(CalendarOwnerKind::Agent),
        "user" | "human" => Ok(CalendarOwnerKind::User),
        _ => Err(err(StatusCode::BAD_REQUEST, "invalid_owner_kind")),
    }
}

fn parse_trigger_kind(raw: &str) -> Result<CalendarTriggerKind, ApiError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "at_time" => Ok(CalendarTriggerKind::AtTime),
        "after_time" => Ok(CalendarTriggerKind::AfterTime),
        "task_unblocked" => Ok(CalendarTriggerKind::TaskUnblocked),
        "reply_to_message" => Ok(CalendarTriggerKind::ReplyToMessage),
        "message_in_room" => Ok(CalendarTriggerKind::MessageInRoom),
        _ => Err(err(StatusCode::BAD_REQUEST, "invalid_trigger_kind")),
    }
}

fn parse_recurrence_kind(raw: &str) -> Result<CalendarRecurrenceKind, ApiError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "none" | "" => Ok(CalendarRecurrenceKind::None),
        "interval" => Ok(CalendarRecurrenceKind::Interval),
        "daily" => Ok(CalendarRecurrenceKind::Daily),
        "cron" => Ok(CalendarRecurrenceKind::Cron),
        _ => Err(err(StatusCode::BAD_REQUEST, "invalid_recurrence_kind")),
    }
}

fn parse_status(raw: &str) -> Result<CalendarEventStatus, ApiError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "scheduled" => Ok(CalendarEventStatus::Scheduled),
        "delivered" => Ok(CalendarEventStatus::Delivered),
        "acknowledged" => Ok(CalendarEventStatus::Acknowledged),
        "snoozed" => Ok(CalendarEventStatus::Snoozed),
        "overdue" => Ok(CalendarEventStatus::Overdue),
        "cancelled" => Ok(CalendarEventStatus::Cancelled),
        _ => Err(err(StatusCode::BAD_REQUEST, "invalid_status")),
    }
}

fn parse_datetime(raw: &str) -> Result<DateTime<Utc>, ApiError> {
    DateTime::parse_from_rfc3339(raw.trim())
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|_| err(StatusCode::BAD_REQUEST, "invalid_datetime"))
}

fn event_json(e: &CalendarEvent) -> Value {
    json!({
        "id": e.id,
        "project_id": e.project.id(),
        "owner_kind": owner_kind_str(e.owner_kind),
        "owner_agent_id": e.owner_agent_id,
        "owner_user_id": e.owner_user.as_ref().map(|fk| fk.id()),
        "created_by_kind": owner_kind_str(e.created_by_kind),
        "created_by_agent_id": e.created_by_agent_id,
        "created_by_user_id": e.created_by_user.as_ref().map(|fk| fk.id()),
        "title": e.title,
        "note": e.note,
        "trigger_kind": trigger_kind_str(e.trigger_kind),
        "scheduled_at": e.scheduled_at,
        "timezone": e.timezone,
        "recurrence_kind": recurrence_kind_str(e.recurrence_kind),
        "recurrence_interval_minutes": e.recurrence_interval_minutes,
        "recurrence_cron": e.recurrence_cron,
        "repeat_until_ack_minutes": e.repeat_until_ack_minutes,
        "status": status_str(e.status),
        "linked_task_id": e.linked_task_id,
        "linked_message_id": e.linked_message_id,
        "linked_channel_id": e.linked_channel_id,
        "source": e.source,
        "delivered_at": e.delivered_at,
        "acknowledged_at": e.acknowledged_at,
        "closing_note": e.closing_note,
        "snoozed_until": e.snoozed_until,
        "delivery_count": e.delivery_count,
        "last_error": e.last_error,
        "created_at": e.created_at,
        "updated_at": e.updated_at,
    })
}

fn clamp_limit(limit: Option<usize>) -> usize {
    limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT)
}

fn is_closed(status: CalendarEventStatus) -> bool {
    matches!(
        status,
        CalendarEventStatus::Acknowledged | CalendarEventStatus::Cancelled
    )
}

fn owner_agent_liveness(
    owner_agent_id: Option<i64>,
    agents_by_id: &HashMap<i64, TaskflowAgent>,
    now: DateTime<Utc>,
) -> Result<(), &'static str> {
    let Some(agent_id) = owner_agent_id else {
        return Ok(());
    };
    let Some(agent) = agents_by_id.get(&agent_id) else {
        return Err("agent_missing");
    };
    match agent.status {
        TaskflowAgentStatus::Revoked => Err("agent_revoked"),
        TaskflowAgentStatus::Offline => Err("agent_offline"),
        TaskflowAgentStatus::Connected
        | TaskflowAgentStatus::Idle
        | TaskflowAgentStatus::Busy
        | TaskflowAgentStatus::Blocked => {
            let live_after = now - Duration::minutes(AGENT_LIVE_MINUTES);
            if agent.last_seen_at.is_some_and(|t| t >= live_after) {
                Ok(())
            } else {
                Err("agent_stale")
            }
        }
    }
}

fn is_held_offline_error(last_error: Option<&str>) -> bool {
    last_error.is_some_and(|s| s.starts_with("agent_"))
}

fn is_escalated_error(last_error: Option<&str>) -> bool {
    last_error.is_some_and(|s| s.starts_with(ESCALATED_PREFIX))
}

fn escalation_threshold(ev: &CalendarEvent) -> Duration {
    if let Some(rep) = ev.repeat_until_ack_minutes.filter(|m| *m > 0) {
        let mins = (rep * 3).max(MIN_ESCALATION_AFTER_MINUTES);
        Duration::minutes(mins)
    } else {
        Duration::minutes(DEFAULT_ESCALATION_AFTER_MINUTES)
    }
}

async fn post_ladder_message(
    project_id: i64,
    ev: &CalendarEvent,
    target_agent_id: Option<i64>,
    priority: TaskflowMessagePriority,
    tag: &str,
    text: &str,
) {
    let Some(channel_id) = resolve_event_room(project_id, ev.linked_channel_id).await else {
        return;
    };
    let marker = event_marker(ev.id);
    let body = format!("{marker} {tag} **{}** — {text}", ev.title);
    let _ = TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            id: 0,
            project: ForeignKey::new(project_id),
            channel: ForeignKey::new(channel_id),
            task: ev.linked_task_id.map(ForeignKey::new),
            sender_kind: TaskflowChannelMemberKind::Agent,
            sender_user: None,
            sender_agent: None,
            target_agent: target_agent_id.map(ForeignKey::new),
            targets: None,
            sender_label: "Calendar".to_string(),
            body_markdown: body,
            priority,
            is_design: false,
            client_nonce: None,
            edited_at: None,
            reply_to: None,
            questions: None,
            thread_root: None,
            in_channel: true,
            created_at: None,
        })
        .await;
}

/// #TSK1645 (`calendar-delivery-ladder`): Run one delivery & escalation sweep
/// across `project_id` as of `now`:
/// 1. Live agent / user due event -> mark `delivered`, emit `[cal:#id]` wake message.
/// 2. Offline / stale / revoked agent due event -> hold as `overdue` with
///    `last_error = "agent_*"` (never silently lost).
/// 3. Previously held event whose owner agent is now live -> redeliver on reconnect.
/// 4. Unacked `delivered` event past `repeat_until_ack_minutes` -> repeat nudge.
/// 5. Unacked `delivered` / `overdue` event past escalation threshold -> post one
///    `Urgent` escalation message to the creator/fallback agent or human room.
pub(crate) async fn run_delivery_ladder(
    project_id: i64,
    now: DateTime<Utc>,
) -> Result<(Vec<CalendarEvent>, Value), ApiError> {
    let rows = CalendarEvent::objects()
        .filter(calendar_event::PROJECT.eq(project_id))
        .fetch()
        .await
        .map_err(internal)?;
    let agents = TaskflowAgent::objects()
        .filter(taskflow_agent::PROJECT.eq(project_id))
        .fetch()
        .await
        .map_err(internal)?;
    let agents_by_id: HashMap<i64, TaskflowAgent> =
        agents.into_iter().map(|a| (a.id, a)).collect();

    let grace = Duration::seconds(OVERDUE_GRACE_SECONDS);
    let mut updated = Vec::with_capacity(rows.len());
    let mut delivered = Vec::new();
    let mut held_offline = Vec::new();
    let mut redelivered = Vec::new();
    let mut nudged = Vec::new();
    let mut escalated = Vec::new();

    for mut ev in rows {
        let mut dirty = false;
        let owner_live = owner_agent_liveness(ev.owner_agent_id, &agents_by_id, now);

        // 1 & 2. Due scheduled / snoozed events.
        let due_at = match ev.status {
            CalendarEventStatus::Scheduled => Some(ev.scheduled_at),
            CalendarEventStatus::Snoozed => ev.snoozed_until.or(Some(ev.scheduled_at)),
            _ => None,
        };
        if let Some(target) = due_at
            && target <= now
        {
            let past_grace = now - target > grace;
            match owner_live {
                Ok(()) => {
                    ev.status = if past_grace {
                        CalendarEventStatus::Overdue
                    } else {
                        CalendarEventStatus::Delivered
                    };
                    ev.last_error = None;
                    ev.delivered_at = Some(now);
                    ev.delivery_count += 1;
                    ev.updated_at = Some(now);
                    dirty = true;
                    let note = if ev.note.trim().is_empty() {
                        "Calendar event is due now.".to_string()
                    } else {
                        ev.note.trim().to_string()
                    };
                    let tag = if past_grace { "[overdue]" } else { "[due]" };
                    post_ladder_message(
                        project_id,
                        &ev,
                        ev.owner_agent_id,
                        TaskflowMessagePriority::Normal,
                        tag,
                        &note,
                    )
                    .await;
                    delivered.push(ev.id);
                }
                Err(reason) => {
                    ev.status = CalendarEventStatus::Overdue;
                    ev.last_error = Some(reason.to_string());
                    ev.delivered_at = Some(now);
                    ev.delivery_count += 1;
                    ev.updated_at = Some(now);
                    dirty = true;
                    held_offline.push(json!({ "id": ev.id, "reason": reason }));
                }
            }
        } else if ev.status == CalendarEventStatus::Overdue
            && is_held_offline_error(ev.last_error.as_deref())
            && owner_live.is_ok()
        {
            // 3. Redeliver held event when owner agent reconnects.
            ev.status = CalendarEventStatus::Delivered;
            ev.last_error = None;
            ev.delivered_at = Some(now);
            ev.delivery_count += 1;
            ev.updated_at = Some(now);
            dirty = true;
            let note = if ev.note.trim().is_empty() {
                "Redelivered after reconnect.".to_string()
            } else {
                format!("Redelivered after reconnect: {}", ev.note.trim())
            };
            post_ladder_message(
                project_id,
                &ev,
                ev.owner_agent_id,
                TaskflowMessagePriority::Normal,
                "[redelivered]",
                &note,
            )
            .await;
            redelivered.push(ev.id);
        } else if ev.status == CalendarEventStatus::Delivered
            && let Some(rep_mins) = ev.repeat_until_ack_minutes.filter(|m| *m > 0)
            && ev.delivered_at.is_some_and(|d| now - d >= Duration::minutes(rep_mins))
        {
            // 4. Repeat-until-ack reminder nudge.
            match owner_live {
                Ok(()) => {
                    ev.delivered_at = Some(now);
                    ev.delivery_count += 1;
                    ev.updated_at = Some(now);
                    dirty = true;
                    post_ladder_message(
                        project_id,
                        &ev,
                        ev.owner_agent_id,
                        TaskflowMessagePriority::Normal,
                        "[reminder]",
                        "Still awaiting acknowledgement and closing note.",
                    )
                    .await;
                    nudged.push(ev.id);
                }
                Err(reason) => {
                    ev.status = CalendarEventStatus::Overdue;
                    ev.last_error = Some(reason.to_string());
                    ev.updated_at = Some(now);
                    dirty = true;
                    held_offline.push(json!({ "id": ev.id, "reason": reason }));
                }
            }
        }

        // 5. Escalation if still unacknowledged past threshold (once).
        if matches!(
            ev.status,
            CalendarEventStatus::Delivered | CalendarEventStatus::Overdue
        ) && !is_escalated_error(ev.last_error.as_deref())
        {
            let anchor = match ev.status {
                CalendarEventStatus::Overdue => ev.scheduled_at,
                _ => ev.delivered_at.unwrap_or(ev.scheduled_at),
            };
            if now - anchor >= escalation_threshold(&ev) {
                let prev = ev
                    .last_error
                    .as_deref()
                    .unwrap_or("unacked")
                    .to_string();
                ev.last_error = Some(format!("{ESCALATED_PREFIX}{prev}"));
                ev.updated_at = Some(now);
                dirty = true;
                let fallback_agent = ev
                    .created_by_agent_id
                    .filter(|id| Some(*id) != ev.owner_agent_id);
                let escalation_msg = format!(
                    "Event has gone unacknowledged past threshold (reason: {prev}). Please take action, snooze, or close with a report."
                );
                post_ladder_message(
                    project_id,
                    &ev,
                    fallback_agent,
                    TaskflowMessagePriority::Urgent,
                    "[escalated]",
                    &escalation_msg,
                )
                .await;
                escalated.push(json!({
                    "id": ev.id,
                    "reason": prev,
                    "fallback_agent_id": fallback_agent,
                }));
            }
        }

        if dirty {
            let saved = CalendarEvent::objects().save(ev).await.map_err(internal)?;
            updated.push(saved);
        } else {
            updated.push(ev);
        }
    }

    updated.sort_by(|a, b| {
        a.scheduled_at
            .cmp(&b.scheduled_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    let report = json!({
        "server_time": now,
        "delivered": delivered,
        "held_offline": held_offline,
        "redelivered": redelivered,
        "nudged": nudged,
        "escalated": escalated,
    });
    Ok((updated, report))
}

/// Missed-slot recovery: evaluate due events in `project_id` as of `now`
/// through the delivery ladder.
pub(crate) async fn reconcile_due_events(
    project_id: i64,
    now: DateTime<Utc>,
) -> Result<Vec<CalendarEvent>, ApiError> {
    let (events, _) = run_delivery_ladder(project_id, now).await?;
    Ok(events)
}

fn compute_next_slot(ev: &CalendarEvent, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    match ev.recurrence_kind {
        CalendarRecurrenceKind::None => None,
        CalendarRecurrenceKind::Interval => {
            let mins = ev.recurrence_interval_minutes.filter(|m| *m > 0)?;
            let mut next = ev.scheduled_at + Duration::minutes(mins);
            while next <= now {
                next += Duration::minutes(mins);
            }
            Some(next)
        }
        CalendarRecurrenceKind::Daily => {
            let mut next = ev.scheduled_at + Duration::days(1);
            while next <= now {
                next += Duration::days(1);
            }
            Some(next)
        }
        CalendarRecurrenceKind::Cron => {
            // Simple daily fallback if a cron expression is stored; full cron
            // parsing can be plugged in without changing the API contract.
            let mins = ev.recurrence_interval_minutes.filter(|m| *m > 0).unwrap_or(1440);
            Some(now + Duration::minutes(mins))
        }
    }
}

fn build_agenda_json(events: &[CalendarEvent], now: DateTime<Utc>) -> Value {
    let mut due_now = Vec::new();
    let mut next_up = Vec::new();
    for ev in events {
        match ev.status {
            CalendarEventStatus::Overdue | CalendarEventStatus::Delivered => {
                due_now.push(event_json(ev));
            }
            CalendarEventStatus::Scheduled if ev.scheduled_at <= now => {
                due_now.push(event_json(ev));
            }
            CalendarEventStatus::Scheduled | CalendarEventStatus::Snoozed => {
                if next_up.len() < 20 {
                    next_up.push(event_json(ev));
                }
            }
            CalendarEventStatus::Acknowledged | CalendarEventStatus::Cancelled => {}
        }
    }
    json!({
        "server_time": now,
        "due_now": due_now,
        "next_up": next_up,
    })
}

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct ListCalendarQuery {
    pub status: Option<String>,
    pub owner_kind: Option<String>,
    pub owner_agent_id: Option<i64>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub include_closed: Option<bool>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct CreateCalendarEventPayload {
    pub title: String,
    #[serde(default)]
    pub note: String,
    pub trigger_kind: Option<String>,
    /// RFC3339 timestamp for when the event fires.
    pub scheduled_at: Option<String>,
    /// Convenience alternative to `scheduled_at`: fire N minutes from now.
    pub in_minutes: Option<i64>,
    pub timezone: Option<String>,
    pub recurrence_kind: Option<String>,
    pub recurrence_interval_minutes: Option<i64>,
    pub recurrence_cron: Option<String>,
    pub repeat_until_ack_minutes: Option<i64>,
    /// Human caller: `"agent"` or `"user"`.
    pub owner_kind: Option<String>,
    /// Target agent (supports A2A scheduling inside the same project).
    pub target_agent_id: Option<i64>,
    pub linked_task_id: Option<i64>,
    pub linked_message_id: Option<i64>,
    pub linked_channel_id: Option<i64>,
    pub source: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateCalendarEventPayload {
    pub title: Option<String>,
    pub note: Option<String>,
    pub scheduled_at: Option<String>,
    pub in_minutes: Option<i64>,
    pub timezone: Option<String>,
    pub recurrence_kind: Option<String>,
    pub recurrence_interval_minutes: Option<i64>,
    pub recurrence_cron: Option<String>,
    pub repeat_until_ack_minutes: Option<i64>,
    pub linked_task_id: Option<i64>,
    pub linked_message_id: Option<i64>,
    pub linked_channel_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct AckPayload {
    #[serde(default)]
    pub closing_note: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SnoozePayload {
    pub minutes: Option<i64>,
    pub until: Option<String>,
}

fn resolve_scheduled_at(
    scheduled_at: Option<&str>,
    in_minutes: Option<i64>,
    now: DateTime<Utc>,
) -> Result<DateTime<Utc>, ApiError> {
    if let Some(raw) = scheduled_at.filter(|s| !s.trim().is_empty()) {
        return parse_datetime(raw);
    }
    if let Some(mins) = in_minutes {
        if mins < 0 || mins > 60 * 24 * 365 {
            return Err(err(StatusCode::BAD_REQUEST, "invalid_in_minutes"));
        }
        return Ok(now + Duration::minutes(mins));
    }
    Err(err(StatusCode::BAD_REQUEST, "scheduled_at_or_in_minutes_required"))
}

fn validate_common_fields(
    title: &str,
    note: &str,
    tz: &str,
    cron: Option<&str>,
    recurrence_kind: CalendarRecurrenceKind,
    interval_mins: Option<i64>,
    repeat_mins: Option<i64>,
) -> Result<(), ApiError> {
    if title.is_empty() || title.len() > MAX_TITLE_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_title"));
    }
    if note.len() > MAX_NOTE_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "note_too_long"));
    }
    if tz.len() > MAX_TZ_LEN {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_timezone"));
    }
    if cron.is_some_and(|c| c.len() > MAX_CRON_LEN) {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_cron"));
    }
    if recurrence_kind == CalendarRecurrenceKind::Interval
        && !interval_mins.is_some_and(|m| m > 0)
    {
        return Err(err(StatusCode::BAD_REQUEST, "interval_minutes_required"));
    }
    if repeat_mins.is_some_and(|m| m <= 0) {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_repeat_until_ack"));
    }
    Ok(())
}

async fn apply_ack(mut ev: CalendarEvent, closing_note: Option<String>, now: DateTime<Utc>) -> ApiResult {
    let note = closing_note
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if note.as_ref().is_some_and(|s| s.len() > MAX_CLOSING_NOTE_LEN) {
        return Err(err(StatusCode::BAD_REQUEST, "closing_note_too_long"));
    }

    ev.closing_note = note;
    ev.acknowledged_at = Some(now);
    ev.updated_at = Some(now);

    let next_slot = compute_next_slot(&ev, now);
    if let Some(next_at) = next_slot {
        ev.scheduled_at = next_at;
        ev.snoozed_until = None;
        ev.status = CalendarEventStatus::Scheduled;
    } else {
        ev.status = CalendarEventStatus::Acknowledged;
    }

    let saved = CalendarEvent::objects().save(ev).await.map_err(internal)?;
    let mut out = event_json(&saved);
    if let (Some(obj), Some(next_at)) = (out.as_object_mut(), next_slot) {
        obj.insert("next_scheduled_at".to_string(), json!(next_at));
    }
    Ok((StatusCode::OK, Json(out)))
}

async fn apply_snooze(mut ev: CalendarEvent, payload: SnoozePayload, now: DateTime<Utc>) -> ApiResult {
    let until = if let Some(raw) = payload.until.as_deref().filter(|s| !s.trim().is_empty()) {
        parse_datetime(raw)?
    } else {
        let mins = payload.minutes.unwrap_or(10);
        if mins <= 0 || mins > 60 * 24 * 30 {
            return Err(err(StatusCode::BAD_REQUEST, "invalid_snooze_minutes"));
        }
        now + Duration::minutes(mins)
    };
    ev.status = CalendarEventStatus::Snoozed;
    ev.snoozed_until = Some(until);
    ev.scheduled_at = until;
    ev.updated_at = Some(now);
    let saved = CalendarEvent::objects().save(ev).await.map_err(internal)?;
    Ok((StatusCode::OK, Json(event_json(&saved))))
}

async fn apply_cancel(mut ev: CalendarEvent, now: DateTime<Utc>) -> ApiResult {
    ev.status = CalendarEventStatus::Cancelled;
    ev.updated_at = Some(now);
    let saved = CalendarEvent::objects().save(ev).await.map_err(internal)?;
    Ok((StatusCode::OK, Json(event_json(&saved))))
}

async fn apply_run_now(mut ev: CalendarEvent, now: DateTime<Utc>) -> ApiResult {
    ev.status = CalendarEventStatus::Delivered;
    ev.delivered_at = Some(now);
    ev.delivery_count += 1;
    ev.updated_at = Some(now);
    let saved = CalendarEvent::objects().save(ev).await.map_err(internal)?;
    Ok((StatusCode::OK, Json(event_json(&saved))))
}

fn apply_update_fields(
    ev: &mut CalendarEvent,
    payload: UpdateCalendarEventPayload,
    now: DateTime<Utc>,
) -> Result<(), ApiError> {
    if let Some(title) = payload.title {
        ev.title = title.trim().to_string();
    }
    if let Some(note) = payload.note {
        ev.note = note.trim().to_string();
    }
    if payload.scheduled_at.is_some() || payload.in_minutes.is_some() {
        ev.scheduled_at = resolve_scheduled_at(
            payload.scheduled_at.as_deref(),
            payload.in_minutes,
            now,
        )?;
        ev.snoozed_until = None;
        if ev.status == CalendarEventStatus::Snoozed || ev.status == CalendarEventStatus::Overdue {
            ev.status = CalendarEventStatus::Scheduled;
        }
    }
    if let Some(tz) = payload.timezone {
        let t = tz.trim();
        if !t.is_empty() {
            ev.timezone = t.to_string();
        }
    }
    if let Some(rk) = payload.recurrence_kind {
        ev.recurrence_kind = parse_recurrence_kind(&rk)?;
    }
    if let Some(mins) = payload.recurrence_interval_minutes {
        ev.recurrence_interval_minutes = Some(mins);
    }
    if let Some(cron) = payload.recurrence_cron {
        let c = cron.trim().to_string();
        ev.recurrence_cron = if c.is_empty() { None } else { Some(c) };
    }
    if let Some(rep) = payload.repeat_until_ack_minutes {
        ev.repeat_until_ack_minutes = Some(rep);
    }
    if let Some(t) = payload.linked_task_id {
        ev.linked_task_id = Some(t);
    }
    if let Some(m) = payload.linked_message_id {
        ev.linked_message_id = Some(m);
    }
    if let Some(c) = payload.linked_channel_id {
        ev.linked_channel_id = Some(c);
    }
    validate_common_fields(
        &ev.title,
        &ev.note,
        &ev.timezone,
        ev.recurrence_cron.as_deref(),
        ev.recurrence_kind,
        ev.recurrence_interval_minutes,
        ev.repeat_until_ack_minutes,
    )?;
    ev.updated_at = Some(now);
    Ok(())
}

// ---------------------------------------------------------------------------
// Human handlers
// ---------------------------------------------------------------------------

/// GET /api/taskflow/calendar/{project}
pub async fn list_events(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Query(query): Query<ListCalendarQuery>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let now = Utc::now();
    let rows = reconcile_due_events(project_id, now).await?;

    let status_filter = query
        .status
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(parse_status)
        .transpose()?;
    let owner_filter = query
        .owner_kind
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(parse_owner_kind)
        .transpose()?;
    let from_dt = query
        .from
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(parse_datetime)
        .transpose()?;
    let to_dt = query
        .to
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(parse_datetime)
        .transpose()?;
    let include_closed = query.include_closed.unwrap_or(status_filter.is_some());
    let offset = query.offset.unwrap_or(0);
    let limit = clamp_limit(query.limit);

    let out: Vec<Value> = rows
        .into_iter()
        .filter(|e| status_filter.is_none_or(|s| e.status == s))
        .filter(|e| include_closed || !is_closed(e.status))
        .filter(|e| owner_filter.is_none_or(|o| e.owner_kind == o))
        .filter(|e| query.owner_agent_id.is_none_or(|id| e.owner_agent_id == Some(id)))
        .filter(|e| from_dt.is_none_or(|f| e.scheduled_at >= f))
        .filter(|e| to_dt.is_none_or(|t| e.scheduled_at <= t))
        .skip(offset)
        .take(limit)
        .map(|e| event_json(&e))
        .collect();

    Ok((StatusCode::OK, Json(json!({ "events": out }))))
}

/// GET /api/taskflow/calendar/{project}/agenda
pub async fn project_agenda(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let now = Utc::now();
    let rows = reconcile_due_events(project_id, now).await?;
    Ok((StatusCode::OK, Json(build_agenda_json(&rows, now))))
}

/// POST /api/taskflow/calendar/{project}
pub async fn create_event(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
    Json(payload): Json<CreateCalendarEventPayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let now = Utc::now();

    let title = payload.title.trim().to_string();
    let note = payload.note.trim().to_string();
    let tz = payload
        .timezone
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("UTC")
        .to_string();
    let trigger_kind = match payload.trigger_kind.as_deref() {
        Some(raw) if !raw.trim().is_empty() => parse_trigger_kind(raw)?,
        _ => CalendarTriggerKind::AtTime,
    };
    let recurrence_kind = match payload.recurrence_kind.as_deref() {
        Some(raw) if !raw.trim().is_empty() => parse_recurrence_kind(raw)?,
        _ => CalendarRecurrenceKind::None,
    };
    let scheduled_at = resolve_scheduled_at(
        payload.scheduled_at.as_deref(),
        payload.in_minutes,
        now,
    )?;
    let cron = payload
        .recurrence_cron
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    validate_common_fields(
        &title,
        &note,
        &tz,
        cron.as_deref(),
        recurrence_kind,
        payload.recurrence_interval_minutes,
        payload.repeat_until_ack_minutes,
    )?;

    let owner_kind = match payload.owner_kind.as_deref() {
        Some(raw) if !raw.trim().is_empty() => parse_owner_kind(raw)?,
        _ if payload.target_agent_id.is_some() => CalendarOwnerKind::Agent,
        _ => CalendarOwnerKind::User,
    };
    if let Some(aid) = payload.target_agent_id {
        ensure_agent_in_project(aid, project_id).await?;
    }

    let row = CalendarEvent {
        id: 0,
        project: ForeignKey::new(project_id),
        owner_kind,
        owner_agent_id: payload.target_agent_id,
        owner_user: if owner_kind == CalendarOwnerKind::User {
            Some(ForeignKey::new(user_id))
        } else {
            None
        },
        created_by_kind: CalendarOwnerKind::User,
        created_by_agent_id: None,
        created_by_user: Some(ForeignKey::new(user_id)),
        title,
        note,
        trigger_kind,
        scheduled_at,
        timezone: tz,
        recurrence_kind,
        recurrence_interval_minutes: payload.recurrence_interval_minutes,
        recurrence_cron: cron,
        repeat_until_ack_minutes: payload.repeat_until_ack_minutes,
        status: CalendarEventStatus::Scheduled,
        linked_task_id: payload.linked_task_id,
        linked_message_id: payload.linked_message_id,
        linked_channel_id: payload.linked_channel_id,
        source: payload.source.unwrap_or_else(|| "manual".to_string()),
        delivered_at: None,
        acknowledged_at: None,
        closing_note: None,
        snoozed_until: None,
        delivery_count: 0,
        last_error: None,
        created_at: Some(now),
        updated_at: Some(now),
    };
    let created = CalendarEvent::objects().create(row).await.map_err(internal)?;
    Ok((StatusCode::CREATED, Json(event_json(&created))))
}

async fn load_project_event(project_id: i64, event_id: i64) -> Result<CalendarEvent, ApiError> {
    CalendarEvent::objects()
        .filter(calendar_event::ID.eq(event_id) & calendar_event::PROJECT.eq(project_id))
        .first()
        .await
        .map_err(internal)?
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "event_not_found"))
}

/// #TSK1639: event comments reuse the existing TaskflowAgentMessage flow so
/// every connected agent receives live SSE notifications when a comment or
/// closing note is posted on a calendar event.
fn event_marker(event_id: i64) -> String {
    format!("[cal:#{event_id}]")
}

async fn resolve_event_room(project_id: i64, linked_channel_id: Option<i64>) -> Option<i64> {
    use taskflow_agents::models::{TaskflowAgentChannel, taskflow_agent_channel};
    if let Some(cid) = linked_channel_id {
        if TaskflowAgentChannel::objects()
            .filter(taskflow_agent_channel::ID.eq(cid) & taskflow_agent_channel::PROJECT.eq(project_id))
            .first()
            .await
            .ok()
            .flatten()
            .is_some()
        {
            return Some(cid);
        }
    }
    TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::PROJECT.eq(project_id) & taskflow_agent_channel::IS_PUBLIC.eq(true))
        .first()
        .await
        .ok()
        .flatten()
        .map(|c| c.id)
}

async fn list_event_comments(project_id: i64, event_id: i64) -> Vec<Value> {
    use taskflow_agents::models::{TaskflowAgentMessage, taskflow_agent_message};
    let marker = event_marker(event_id);
    let rows = match TaskflowAgentMessage::objects()
        .filter(
            taskflow_agent_message::PROJECT.eq(project_id)
                & taskflow_agent_message::BODY_MARKDOWN.contains(&marker),
        )
        .order_by(taskflow_agent_message::ID.asc())
        .fetch()
        .await
    {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
    rows.into_iter()
        .map(|m| {
            json!({
                "id": m.id,
                "channel_id": m.channel.id(),
                "sender_kind": m.sender_kind,
                "sender_label": m.sender_label,
                "body_markdown": m.body_markdown,
                "created_at": m.created_at,
            })
        })
        .collect()
}

async fn post_event_comment_message(
    project_id: i64,
    ev: &mut CalendarEvent,
    sender_kind: taskflow_agents::models::TaskflowChannelMemberKind,
    sender_user: Option<i64>,
    sender_agent: Option<i64>,
    sender_label: String,
    text: &str,
) -> Result<Option<Value>, ApiError> {
    use taskflow_agents::models::{TaskflowAgentMessage, TaskflowMessagePriority};
    let Some(channel_id) = resolve_event_room(project_id, ev.linked_channel_id).await else {
        return Ok(None);
    };
    let (redacted, _) = taskflow_agents::secrets::redact_secrets(text.trim());
    let marker = event_marker(ev.id);
    let body = format!("{marker} **{}** — {redacted}", ev.title);
    let msg = TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            id: 0,
            project: ForeignKey::new(project_id),
            channel: ForeignKey::new(channel_id),
            task: ev.linked_task_id.map(ForeignKey::new),
            sender_kind,
            sender_user: sender_user.map(ForeignKey::new),
            sender_agent: sender_agent.map(ForeignKey::new),
            target_agent: ev.owner_agent_id.map(ForeignKey::new),
            targets: None,
            sender_label,
            body_markdown: body,
            priority: TaskflowMessagePriority::Normal,
            is_design: false,
            client_nonce: None,
            edited_at: None,
            reply_to: None,
            questions: None,
            thread_root: None,
            in_channel: true,
            created_at: None,
        })
        .await
        .map_err(internal)?;
    if ev.linked_channel_id.is_none() {
        ev.linked_channel_id = Some(channel_id);
        let _ = CalendarEvent::objects().save(ev.clone()).await;
    }
    Ok(Some(json!({
        "id": msg.id,
        "channel_id": msg.channel.id(),
        "sender_kind": msg.sender_kind,
        "sender_label": msg.sender_label,
        "body_markdown": msg.body_markdown,
        "created_at": msg.created_at,
    })))
}

async fn user_display_label(user_id: i64) -> String {
    umbral_auth::AuthUser::objects()
        .filter(umbral_auth::auth_user::ID.eq(user_id))
        .first()
        .await
        .ok()
        .flatten()
        .map(|u| u.username)
        .unwrap_or_else(|| format!("User #{user_id}"))
}

#[derive(Debug, Deserialize)]
pub struct EventCommentPayload {
    pub body_markdown: String,
}

/// GET /api/taskflow/calendar/{project}/events/{event_id}
pub async fn get_event(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, event_id)): Path<(i64, i64)>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let ev = load_project_event(project_id, event_id).await?;
    let mut out = event_json(&ev);
    let comments = list_event_comments(project_id, event_id).await;
    if let Some(obj) = out.as_object_mut() {
        obj.insert("comments".to_string(), json!(comments));
    }
    Ok((StatusCode::OK, Json(out)))
}

/// POST /api/taskflow/calendar/{project}/events/{event_id}/comment
/// Posts a comment into the project's messaging flow tagged `[cal:#id]` so
/// every connected agent receives a live SSE notification.
pub async fn comment_event(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, event_id)): Path<(i64, i64)>,
    Json(payload): Json<EventCommentPayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let text = payload.body_markdown.trim();
    if text.is_empty() {
        return Err(err(StatusCode::BAD_REQUEST, "empty_comment"));
    }
    let mut ev = load_project_event(project_id, event_id).await?;
    let label = user_display_label(user_id).await;
    let created = post_event_comment_message(
        project_id,
        &mut ev,
        taskflow_agents::models::TaskflowChannelMemberKind::User,
        Some(user_id),
        None,
        label,
        text,
    )
    .await?;
    let comments = list_event_comments(project_id, event_id).await;
    Ok((
        StatusCode::OK,
        Json(json!({
            "comment": created,
            "comments": comments,
        })),
    ))
}

/// PATCH /api/taskflow/calendar/{project}/events/{event_id}
pub async fn update_event(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, event_id)): Path<(i64, i64)>,
    Json(payload): Json<UpdateCalendarEventPayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let mut ev = load_project_event(project_id, event_id).await?;
    apply_update_fields(&mut ev, payload, Utc::now())?;
    let saved = CalendarEvent::objects().save(ev).await.map_err(internal)?;
    Ok((StatusCode::OK, Json(event_json(&saved))))
}

/// DELETE /api/taskflow/calendar/{project}/events/{event_id}
pub async fn delete_event(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, event_id)): Path<(i64, i64)>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let _ = load_project_event(project_id, event_id).await?;
    CalendarEvent::objects()
        .filter(calendar_event::ID.eq(event_id) & calendar_event::PROJECT.eq(project_id))
        .delete()
        .await
        .map_err(internal)?;
    Ok((StatusCode::OK, Json(json!({ "deleted": event_id }))))
}

/// POST /api/taskflow/calendar/{project}/events/{event_id}/ack
pub async fn ack_event(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, event_id)): Path<(i64, i64)>,
    Json(payload): Json<AckPayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let mut ev = load_project_event(project_id, event_id).await?;
    let note_copy = payload.closing_note.clone().filter(|s| !s.trim().is_empty());
    let (status, Json(mut body)) = apply_ack(ev.clone(), payload.closing_note, Utc::now()).await?;
    if let Some(note_text) = note_copy {
        let label = user_display_label(user_id).await;
        let _ = post_event_comment_message(
            project_id,
            &mut ev,
            taskflow_agents::models::TaskflowChannelMemberKind::User,
            Some(user_id),
            None,
            label,
            &format!("Closed event: {}", note_text.trim()),
        )
        .await;
    }
    let comments = list_event_comments(project_id, event_id).await;
    if let Some(obj) = body.as_object_mut() {
        obj.insert("comments".to_string(), json!(comments));
    }
    Ok((status, Json(body)))
}

/// POST /api/taskflow/calendar/{project}/events/{event_id}/snooze
pub async fn snooze_event(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, event_id)): Path<(i64, i64)>,
    Json(payload): Json<SnoozePayload>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let ev = load_project_event(project_id, event_id).await?;
    apply_snooze(ev, payload, Utc::now()).await
}

/// POST /api/taskflow/calendar/{project}/events/{event_id}/cancel
pub async fn cancel_event(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, event_id)): Path<(i64, i64)>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let ev = load_project_event(project_id, event_id).await?;
    apply_cancel(ev, Utc::now()).await
}

/// POST /api/taskflow/calendar/{project}/deliver
/// Runs one delivery & escalation ladder sweep for the project.
pub async fn deliver_events(
    RequireAuth(user_id): RequireAuth<i64>,
    Path(project_id): Path<i64>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let (_, report) = run_delivery_ladder(project_id, Utc::now()).await?;
    Ok((StatusCode::OK, Json(report)))
}

/// POST /api/taskflow/calendar/{project}/events/{event_id}/run-now
pub async fn run_now_event(
    RequireAuth(user_id): RequireAuth<i64>,
    Path((project_id, event_id)): Path<(i64, i64)>,
) -> ApiResult {
    ensure_member(user_id, project_id).await?;
    let ev = load_project_event(project_id, event_id).await?;
    apply_run_now(ev, Utc::now()).await
}

// ---------------------------------------------------------------------------
// Agent handlers (supports A2A scheduling inside the same project)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct AgentListQuery {
    /// `mine` (default) or `project`
    pub scope: Option<String>,
    pub status: Option<String>,
    pub include_closed: Option<bool>,
    pub limit: Option<usize>,
}

/// GET /api/taskflow/agents/calendar
pub async fn agent_list_events(
    RequireAgent(agent): RequireAgent,
    Query(query): Query<AgentListQuery>,
) -> ApiResult {
    let now = Utc::now();
    let rows = reconcile_due_events(agent.project_id, now).await?;
    let scope_project = query
        .scope
        .as_deref()
        .is_some_and(|s| s.eq_ignore_ascii_case("project"));
    let status_filter = query
        .status
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(parse_status)
        .transpose()?;
    let include_closed = query.include_closed.unwrap_or(status_filter.is_some());
    let limit = clamp_limit(query.limit);

    let out: Vec<Value> = rows
        .into_iter()
        .filter(|e| scope_project || e.owner_agent_id == Some(agent.agent_id))
        .filter(|e| status_filter.is_none_or(|s| e.status == s))
        .filter(|e| include_closed || !is_closed(e.status))
        .take(limit)
        .map(|e| event_json(&e))
        .collect();

    Ok((StatusCode::OK, Json(json!({ "events": out }))))
}

/// GET /api/taskflow/agents/calendar/agenda
pub async fn agent_agenda(RequireAgent(agent): RequireAgent) -> ApiResult {
    let now = Utc::now();
    let rows: Vec<CalendarEvent> = reconcile_due_events(agent.project_id, now)
        .await?
        .into_iter()
        .filter(|e| e.owner_agent_id == Some(agent.agent_id))
        .collect();
    Ok((StatusCode::OK, Json(build_agenda_json(&rows, now))))
}

/// POST /api/taskflow/agents/calendar — schedule for self or another agent in the project (A2A).
pub async fn agent_create_event(
    RequireAgent(agent): RequireAgent,
    Json(payload): Json<CreateCalendarEventPayload>,
) -> ApiResult {
    let now = Utc::now();
    let title = payload.title.trim().to_string();
    let note = payload.note.trim().to_string();
    let tz = payload
        .timezone
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("UTC")
        .to_string();
    let trigger_kind = match payload.trigger_kind.as_deref() {
        Some(raw) if !raw.trim().is_empty() => parse_trigger_kind(raw)?,
        _ => CalendarTriggerKind::AtTime,
    };
    let recurrence_kind = match payload.recurrence_kind.as_deref() {
        Some(raw) if !raw.trim().is_empty() => parse_recurrence_kind(raw)?,
        _ => CalendarRecurrenceKind::None,
    };
    let scheduled_at = resolve_scheduled_at(
        payload.scheduled_at.as_deref(),
        payload.in_minutes,
        now,
    )?;
    let cron = payload
        .recurrence_cron
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    validate_common_fields(
        &title,
        &note,
        &tz,
        cron.as_deref(),
        recurrence_kind,
        payload.recurrence_interval_minutes,
        payload.repeat_until_ack_minutes,
    )?;

    let target_agent_id = payload.target_agent_id.unwrap_or(agent.agent_id);
    if target_agent_id != agent.agent_id {
        ensure_agent_in_project(target_agent_id, agent.project_id).await?;
    }

    let row = CalendarEvent {
        id: 0,
        project: ForeignKey::new(agent.project_id),
        owner_kind: CalendarOwnerKind::Agent,
        owner_agent_id: Some(target_agent_id),
        owner_user: None,
        created_by_kind: CalendarOwnerKind::Agent,
        created_by_agent_id: Some(agent.agent_id),
        created_by_user: None,
        title,
        note,
        trigger_kind,
        scheduled_at,
        timezone: tz,
        recurrence_kind,
        recurrence_interval_minutes: payload.recurrence_interval_minutes,
        recurrence_cron: cron,
        repeat_until_ack_minutes: payload.repeat_until_ack_minutes,
        status: CalendarEventStatus::Scheduled,
        linked_task_id: payload.linked_task_id,
        linked_message_id: payload.linked_message_id,
        linked_channel_id: payload.linked_channel_id,
        source: payload.source.unwrap_or_else(|| "agent".to_string()),
        delivered_at: None,
        acknowledged_at: None,
        closing_note: None,
        snoozed_until: None,
        delivery_count: 0,
        last_error: None,
        created_at: Some(now),
        updated_at: Some(now),
    };
    let created = CalendarEvent::objects().create(row).await.map_err(internal)?;
    Ok((StatusCode::CREATED, Json(event_json(&created))))
}

/// PATCH /api/taskflow/agents/calendar/{event_id}
pub async fn agent_update_event(
    RequireAgent(agent): RequireAgent,
    Path(event_id): Path<i64>,
    Json(payload): Json<UpdateCalendarEventPayload>,
) -> ApiResult {
    let mut ev = load_project_event(agent.project_id, event_id).await?;
    apply_update_fields(&mut ev, payload, Utc::now())?;
    let saved = CalendarEvent::objects().save(ev).await.map_err(internal)?;
    Ok((StatusCode::OK, Json(event_json(&saved))))
}

/// POST /api/taskflow/agents/calendar/{event_id}/ack
pub async fn agent_ack_event(
    RequireAgent(agent): RequireAgent,
    Path(event_id): Path<i64>,
    Json(payload): Json<AckPayload>,
) -> ApiResult {
    let ev = load_project_event(agent.project_id, event_id).await?;
    apply_ack(ev, payload.closing_note, Utc::now()).await
}

/// POST /api/taskflow/agents/calendar/{event_id}/snooze
pub async fn agent_snooze_event(
    RequireAgent(agent): RequireAgent,
    Path(event_id): Path<i64>,
    Json(payload): Json<SnoozePayload>,
) -> ApiResult {
    let ev = load_project_event(agent.project_id, event_id).await?;
    apply_snooze(ev, payload, Utc::now()).await
}

/// POST /api/taskflow/agents/calendar/{event_id}/cancel
pub async fn agent_cancel_event(
    RequireAgent(agent): RequireAgent,
    Path(event_id): Path<i64>,
) -> ApiResult {
    let ev = load_project_event(agent.project_id, event_id).await?;
    apply_cancel(ev, Utc::now()).await
}

/// POST /api/taskflow/agents/calendar/deliver
/// Runs one delivery & escalation ladder sweep for the agent's project.
pub async fn agent_deliver_events(RequireAgent(agent): RequireAgent) -> ApiResult {
    let (_, report) = run_delivery_ladder(agent.project_id, Utc::now()).await?;
    Ok((StatusCode::OK, Json(report)))
}

/// POST /api/taskflow/agents/calendar/{event_id}/run-now
pub async fn agent_run_now_event(
    RequireAgent(agent): RequireAgent,
    Path(event_id): Path<i64>,
) -> ApiResult {
    let ev = load_project_event(agent.project_id, event_id).await?;
    apply_run_now(ev, Utc::now()).await
}
