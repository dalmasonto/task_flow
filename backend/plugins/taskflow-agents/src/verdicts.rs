//! #TSK1645 (`verdict-inbox`): unified Verdict Inbox backend endpoint.
//!
//! Aggregates every pending decision/ask waiting on a human across their
//! accessible projects (or one `?project=<id>`):
//! - pending approvals (`taskflow_approval_request`, owner/admin/superuser only)
//! - open review requests (`taskflow_review_request`)
//! - pending terminal prompts (`taskflow_agent_prompt`)
//! - overdue/missed wake-ups (`taskflow_wake_rule`)
//! - overdue calendar events (`calendar_event`, queried via `pool_dispatched()`
//!   because `taskflow-toolbox` depends on this crate — absent table is a no-op)
//!
//! Every item is grouped into `live` (the underlying agent session is connected
//! and within [`LIVE_SESSION_WINDOW_MINUTES`]) vs `orphaned` (no live session
//! can act on it), with `age_seconds` and `stakes`.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Duration, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use umbral::db::DbPool;
use umbral::prelude::IntoResponse;
use umbral::web::{Json, Query, StatusCode};
use umbral_auth::CurrentIdentity;

use taskflow_projects::models::{
    TaskflowProject, TaskflowProjectMember, TaskflowProjectRole, taskflow_project,
    taskflow_project_member,
};

use crate::answers::{Reply, err, internal};
use crate::models::{
    TaskflowAgent, TaskflowAgentPrompt, TaskflowAgentSession, TaskflowAgentSessionStatus,
    TaskflowApprovalRequest, TaskflowChannelMemberKind, TaskflowReviewRequest, TaskflowWakeRule,
    TaskflowWakeStatus, taskflow_agent, taskflow_agent_prompt, taskflow_agent_session,
    taskflow_approval_request, taskflow_review_request, taskflow_wake_rule,
};

/// A `connected` session whose `last_seen_at` (or `connected_at`) is within
/// this window is treated as live for Verdict Inbox grouping.
pub const LIVE_SESSION_WINDOW_MINUTES: i64 = 10;

#[derive(Debug, Default, Deserialize)]
pub struct VerdictQuery {
    #[serde(default)]
    pub project: Option<i64>,
    /// When `true`, include all open review requests and pending prompts across
    /// the caller's projects, not just ones targeted to the caller or untargeted.
    #[serde(default)]
    pub include_all: Option<bool>,
}

fn age_seconds(now: DateTime<Utc>, created_at: Option<DateTime<Utc>>) -> i64 {
    created_at
        .map(|t| (now - t).num_seconds().max(0))
        .unwrap_or(0)
}

fn is_session_live(s: &TaskflowAgentSession, cutoff: DateTime<Utc>) -> bool {
    if s.status != TaskflowAgentSessionStatus::Connected {
        return false;
    }
    let anchor = s.last_seen_at.unwrap_or(s.connected_at);
    anchor >= cutoff
}

fn is_missing_table(e: &sqlx::Error) -> bool {
    match e {
        sqlx::Error::Database(db) => {
            let msg = db.message();
            msg.contains("no such table") || msg.contains("does not exist")
        }
        _ => false,
    }
}

/// Read overdue/unacked rows from `calendar_event` (owned by `taskflow-toolbox`).
/// If the table does not exist (e.g. standalone `taskflow-agents` tests), returns empty.
async fn fetch_overdue_calendar_events(
    project_ids: &[i64],
    now: DateTime<Utc>,
    live_agents: &HashSet<i64>,
    agent_labels: &HashMap<i64, String>,
    project_names: &HashMap<i64, String>,
) -> Vec<Value> {
    if project_ids.is_empty() {
        return Vec::new();
    }
    let pool = umbral::db::pool_dispatched();
    let placeholders: Vec<String> = (1..=project_ids.len()).map(|i| format!("${i}")).collect();
    let sql = format!(
        "SELECT id, project, owner_kind, owner_agent_id, owner_user, title, note, \
                status, scheduled_at, linked_task_id, source, created_at \
         FROM calendar_event \
         WHERE project IN ({}) \
           AND status IN ('overdue', 'scheduled', 'delivered') \
           AND scheduled_at < ${} \
         ORDER BY scheduled_at ASC \
         LIMIT 100",
        placeholders.join(", "),
        project_ids.len() + 1,
    );

    let mut out = Vec::new();
    let rows = match &pool {
        DbPool::Sqlite(p) => {
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
            for pid in project_ids {
                q = q.bind(*pid);
            }
            q = q.bind(now);
            match q.fetch_all(p).await {
                Ok(r) => r,
                Err(e) if is_missing_table(&e) => return Vec::new(),
                Err(e) => {
                    tracing::warn!(error = %e, "verdicts: calendar_event query failed");
                    return Vec::new();
                }
            }
        }
        DbPool::Postgres(p) => {
            // Postgres uses a separate row type, handle via dedicated branch below.
            let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
            for pid in project_ids {
                q = q.bind(*pid);
            }
            q = q.bind(now);
            match q.fetch_all(p).await {
                Ok(pg_rows) => {
                    for row in pg_rows {
                        let id: i64 = row.try_get("id").unwrap_or_default();
                        let project: i64 = row.try_get("project").unwrap_or_default();
                        let owner_kind: String = row.try_get("owner_kind").unwrap_or_default();
                        let owner_agent_id: Option<i64> = row.try_get("owner_agent_id").ok().flatten();
                        let title: String = row.try_get("title").unwrap_or_default();
                        let note: String = row.try_get("note").unwrap_or_default();
                        let status: String = row.try_get("status").unwrap_or_default();
                        let scheduled_at: Option<DateTime<Utc>> = row.try_get("scheduled_at").ok();
                        let linked_task_id: Option<i64> = row.try_get("linked_task_id").ok().flatten();
                        let source: String = row.try_get("source").unwrap_or_default();
                        let is_live = owner_agent_id
                            .map(|aid| live_agents.contains(&aid))
                            .unwrap_or(owner_kind == "user");
                        out.push(json!({
                            "kind": "overdue_event",
                            "subkind": "calendar_event",
                            "id": id,
                            "project": project,
                            "project_name": project_names.get(&project),
                            "title": title,
                            "summary": note,
                            "status": status,
                            "source": source,
                            "owner_kind": owner_kind,
                            "owner_agent_id": owner_agent_id,
                            "owner_agent_label": owner_agent_id.and_then(|aid| agent_labels.get(&aid)),
                            "linked_task_id": linked_task_id,
                            "scheduled_at": scheduled_at,
                            "liveness": if is_live { "live" } else { "orphaned" },
                            "stakes": if status == "overdue" { "high" } else { "medium" },
                            "age_seconds": age_seconds(now, scheduled_at),
                        }));
                    }
                    return out;
                }
                Err(e) if is_missing_table(&e) => return Vec::new(),
                Err(e) => {
                    tracing::warn!(error = %e, "verdicts: calendar_event pg query failed");
                    return Vec::new();
                }
            }
        }
    };

    for row in rows {
        let id: i64 = row.try_get("id").unwrap_or_default();
        let project: i64 = row.try_get("project").unwrap_or_default();
        let owner_kind: String = row.try_get("owner_kind").unwrap_or_default();
        let owner_agent_id: Option<i64> = row.try_get("owner_agent_id").ok().flatten();
        let title: String = row.try_get("title").unwrap_or_default();
        let note: String = row.try_get("note").unwrap_or_default();
        let status: String = row.try_get("status").unwrap_or_default();
        let scheduled_at: Option<DateTime<Utc>> = row.try_get("scheduled_at").ok();
        let linked_task_id: Option<i64> = row.try_get("linked_task_id").ok().flatten();
        let source: String = row.try_get("source").unwrap_or_default();
        let is_live = owner_agent_id
            .map(|aid| live_agents.contains(&aid))
            .unwrap_or(owner_kind == "user");
        out.push(json!({
            "kind": "overdue_event",
            "subkind": "calendar_event",
            "id": id,
            "project": project,
            "project_name": project_names.get(&project),
            "title": title,
            "summary": note,
            "status": status,
            "source": source,
            "owner_kind": owner_kind,
            "owner_agent_id": owner_agent_id,
            "owner_agent_label": owner_agent_id.and_then(|aid| agent_labels.get(&aid)),
            "linked_task_id": linked_task_id,
            "scheduled_at": scheduled_at,
            "liveness": if is_live { "live" } else { "orphaned" },
            "stakes": if status == "overdue" { "high" } else { "medium" },
            "age_seconds": age_seconds(now, scheduled_at),
        }));
    }
    out
}

/// Pure-read helper for `whoami`: returns the waking agent's open calendar
/// items split into `due_now` (overdue, delivered, or scheduled/snoozed at or
/// before `now`) and `next_up` (up to 5 upcoming items).
///
/// Queries `calendar_event` via `pool_dispatched()` to avoid a crate cycle with
/// `taskflow-toolbox`; if the table is absent (standalone tests), returns an
/// empty agenda.
pub(crate) async fn fetch_agent_agenda(
    project_id: i64,
    agent_id: i64,
    now: DateTime<Utc>,
) -> Value {
    let empty = || {
        json!({
            "due_now": [],
            "next_up": [],
            "counts": { "due_now": 0, "next_up": 0 },
        })
    };

    let sql = "SELECT id, title, note, status, trigger_kind, source, \
                      scheduled_at, snoozed_until, linked_task_id \
               FROM calendar_event \
               WHERE project = $1 \
                 AND owner_agent_id = $2 \
                 AND status NOT IN ('acknowledged', 'cancelled') \
               ORDER BY scheduled_at ASC \
               LIMIT 50";

    fn push_item(
        due_now: &mut Vec<Value>,
        next_up: &mut Vec<Value>,
        now: DateTime<Utc>,
        id: i64,
        title: String,
        note: String,
        status: String,
        trigger_kind: String,
        source: String,
        scheduled_at: Option<DateTime<Utc>>,
        snoozed_until: Option<DateTime<Utc>>,
        linked_task_id: Option<i64>,
    ) {
        let effective_due = if status == "snoozed" {
            snoozed_until.or(scheduled_at)
        } else {
            scheduled_at
        };
        let is_due = status == "overdue"
            || status == "delivered"
            || effective_due.is_some_and(|t| t <= now);
        let effective_status = if matches!(status.as_str(), "scheduled" | "snoozed")
            && effective_due.is_some_and(|t| now - t > Duration::seconds(60))
        {
            "overdue".to_string()
        } else {
            status
        };
        let item = json!({
            "id": id,
            "title": title,
            "note": note,
            "status": effective_status,
            "trigger_kind": trigger_kind,
            "source": source,
            "scheduled_at": scheduled_at,
            "snoozed_until": snoozed_until,
            "effective_due_at": effective_due,
            "linked_task_id": linked_task_id,
        });
        if is_due {
            due_now.push(item);
        } else if next_up.len() < 5 {
            next_up.push(item);
        }
    }

    let pool = umbral::db::pool_dispatched();
    let mut due_now = Vec::new();
    let mut next_up = Vec::new();

    match &pool {
        DbPool::Sqlite(p) => {
            let rows = match sqlx::query(sql)
                .bind(project_id)
                .bind(agent_id)
                .fetch_all(p)
                .await
            {
                Ok(r) => r,
                Err(e) if is_missing_table(&e) => return empty(),
                Err(e) => {
                    tracing::warn!(error = %e, "whoami: calendar_event query failed");
                    return empty();
                }
            };
            for row in rows {
                push_item(
                    &mut due_now,
                    &mut next_up,
                    now,
                    row.try_get("id").unwrap_or_default(),
                    row.try_get("title").unwrap_or_default(),
                    row.try_get("note").unwrap_or_default(),
                    row.try_get("status").unwrap_or_default(),
                    row.try_get("trigger_kind").unwrap_or_default(),
                    row.try_get("source").unwrap_or_default(),
                    row.try_get("scheduled_at").ok(),
                    row.try_get("snoozed_until").ok().flatten(),
                    row.try_get("linked_task_id").ok().flatten(),
                );
            }
        }
        DbPool::Postgres(p) => {
            let rows = match sqlx::query(sql)
                .bind(project_id)
                .bind(agent_id)
                .fetch_all(p)
                .await
            {
                Ok(r) => r,
                Err(e) if is_missing_table(&e) => return empty(),
                Err(e) => {
                    tracing::warn!(error = %e, "whoami: calendar_event pg query failed");
                    return empty();
                }
            };
            for row in rows {
                push_item(
                    &mut due_now,
                    &mut next_up,
                    now,
                    row.try_get("id").unwrap_or_default(),
                    row.try_get("title").unwrap_or_default(),
                    row.try_get("note").unwrap_or_default(),
                    row.try_get("status").unwrap_or_default(),
                    row.try_get("trigger_kind").unwrap_or_default(),
                    row.try_get("source").unwrap_or_default(),
                    row.try_get("scheduled_at").ok(),
                    row.try_get("snoozed_until").ok().flatten(),
                    row.try_get("linked_task_id").ok().flatten(),
                );
            }
        }
    }

    json!({
        "due_now": due_now,
        "next_up": next_up,
        "counts": {
            "due_now": due_now.len(),
            "next_up": next_up.len(),
        },
    })
}

/// `GET /api/taskflow/verdicts` (and alias `GET /api/taskflow/inbox/verdicts`)
/// — unified Verdict Inbox grouped into `live` vs `orphaned`.
pub async fn list_verdicts(
    CurrentIdentity(identity): CurrentIdentity,
    Query(query): Query<VerdictQuery>,
) -> Reply {
    let user_id: i64 = identity
        .pk()
        .map_err(|_| err(StatusCode::BAD_REQUEST, "identity"))?;
    let include_all = query.include_all.unwrap_or(false);
    let now = Utc::now();
    let live_cutoff = now - Duration::minutes(LIVE_SESSION_WINDOW_MINUTES);

    // 1. Resolve accessible projects and roles (owner/admin gate for approvals).
    let memberships = TaskflowProjectMember::objects()
        .filter(
            taskflow_project_member::USER.eq(user_id)
                & taskflow_project_member::STATUS.eq("active"),
        )
        .fetch()
        .await
        .map_err(internal)?;

    let mut roles: HashMap<i64, TaskflowProjectRole> = HashMap::new();
    for m in memberships {
        roles.insert(m.project.id(), m.role);
    }

    let project_ids: Vec<i64> = if let Some(pid) = query.project {
        if !identity.is_superuser && !roles.contains_key(&pid) {
            return Err(err(StatusCode::NOT_FOUND, "project"));
        }
        vec![pid]
    } else if identity.is_superuser && roles.is_empty() {
        TaskflowProject::objects()
            .fetch()
            .await
            .map_err(internal)?
            .into_iter()
            .map(|p| p.id)
            .collect()
    } else {
        let mut ids: Vec<i64> = roles.keys().copied().collect();
        ids.sort_unstable();
        ids
    };

    if project_ids.is_empty() {
        return Ok(Json(json!({
            "generated_at": now,
            "live_window_minutes": LIVE_SESSION_WINDOW_MINUTES,
            "counts": {
                "total": 0,
                "live": 0,
                "orphaned": 0,
                "approvals": 0,
                "reviews": 0,
                "prompts": 0,
                "overdue_events": 0,
            },
            "live": [],
            "orphaned": [],
        }))
        .into_response());
    }

    let decider_projects: HashSet<i64> = project_ids
        .iter()
        .copied()
        .filter(|pid| {
            identity.is_superuser
                || matches!(
                    roles.get(pid),
                    Some(TaskflowProjectRole::Owner | TaskflowProjectRole::Admin)
                )
        })
        .collect();

    // Load project names & agents for display labels.
    let projects = TaskflowProject::objects()
        .filter(taskflow_project::ID.in_(&project_ids))
        .fetch()
        .await
        .map_err(internal)?;
    let project_names: HashMap<i64, String> =
        projects.into_iter().map(|p| (p.id, p.name)).collect();

    let agents = TaskflowAgent::objects()
        .filter(taskflow_agent::PROJECT.in_(&project_ids))
        .fetch()
        .await
        .map_err(internal)?;
    let agent_labels: HashMap<i64, String> =
        agents.into_iter().map(|a| (a.id, a.display_name)).collect();

    // 2. Determine live sessions & live agents.
    let sessions = TaskflowAgentSession::objects()
        .filter(
            taskflow_agent_session::PROJECT.in_(&project_ids)
                & taskflow_agent_session::STATUS.eq("connected"),
        )
        .fetch()
        .await
        .map_err(internal)?;
    let mut live_session_ids = HashSet::new();
    let mut live_agent_ids = HashSet::new();
    for s in &sessions {
        if is_session_live(s, live_cutoff) {
            live_session_ids.insert(s.id);
            live_agent_ids.insert(s.agent.id());
        }
    }

    let mut live_items: Vec<Value> = Vec::new();
    let mut orphaned_items: Vec<Value> = Vec::new();
    let mut approvals_count = 0usize;
    let mut reviews_count = 0usize;
    let mut prompts_count = 0usize;
    let mut overdue_count = 0usize;

    let mut push_item = |is_live: bool, item: Value| {
        if is_live {
            live_items.push(item);
        } else {
            orphaned_items.push(item);
        }
    };

    // 3. Pending approvals (owner/admin/superuser only).
    if !decider_projects.is_empty() {
        let dp_vec: Vec<i64> = decider_projects.iter().copied().collect();
        let approvals = TaskflowApprovalRequest::objects()
            .filter(
                taskflow_approval_request::PROJECT.in_(&dp_vec)
                    & taskflow_approval_request::STATUS.eq("pending"),
            )
            .order_by(taskflow_approval_request::ID.desc())
            .limit(100)
            .fetch()
            .await
            .map_err(internal)?;
        for a in approvals {
            let pid = a.project.id();
            let aid = a.agent.id();
            let is_live = live_agent_ids.contains(&aid);
            approvals_count += 1;
            push_item(
                is_live,
                json!({
                    "kind": "approval",
                    "id": a.id,
                    "project": pid,
                    "project_name": project_names.get(&pid),
                    "agent_id": aid,
                    "agent_label": agent_labels.get(&aid),
                    "action": a.action,
                    "target_ref": a.target_ref,
                    "title": format!("Approve {}", a.action),
                    "summary": a.summary,
                    "liveness": if is_live { "live" } else { "orphaned" },
                    "stakes": "high",
                    "age_seconds": age_seconds(now, a.created_at),
                    "created_at": a.created_at,
                }),
            );
        }
    }

    // 4. Open review requests.
    let reviews = TaskflowReviewRequest::objects()
        .filter(
            taskflow_review_request::PROJECT.in_(&project_ids)
                & taskflow_review_request::STATUS.eq("open"),
        )
        .order_by(taskflow_review_request::ID.desc())
        .limit(100)
        .fetch()
        .await
        .map_err(internal)?;
    for r in reviews {
        let targeted_to_me = r.reviewer_user.as_ref().is_some_and(|u| u.id() == user_id);
        let reviewer_is_orphaned_agent = r.reviewer_kind == TaskflowChannelMemberKind::Agent
            && r.reviewer_agent
                .as_ref()
                .is_some_and(|a| !live_agent_ids.contains(&a.id()));
        if !include_all && !targeted_to_me && !reviewer_is_orphaned_agent {
            continue;
        }
        let pid = r.project.id();
        let req_is_live = match r.requester_agent.as_ref() {
            Some(a) => live_agent_ids.contains(&a.id()),
            None => true,
        };
        let reviewer_liveness = match r.reviewer_agent.as_ref() {
            Some(a) => {
                if live_agent_ids.contains(&a.id()) {
                    "live"
                } else {
                    "orphaned"
                }
            }
            None => "live",
        };
        let item_is_live = req_is_live && reviewer_liveness == "live";
        reviews_count += 1;
        push_item(
            item_is_live,
            json!({
                "kind": "review_request",
                "id": r.id,
                "project": pid,
                "project_name": project_names.get(&pid),
                "task_id": r.task.id(),
                "requester_label": r.requester_label,
                "reviewer_label": r.reviewer_label,
                "reviewer_liveness": reviewer_liveness,
                "link": r.link,
                "title": format!("Review requested on #{}", r.task.id()),
                "summary": r.focus_markdown,
                "liveness": if item_is_live { "live" } else { "orphaned" },
                "stakes": "medium",
                "age_seconds": age_seconds(now, r.created_at),
                "created_at": r.created_at,
            }),
        );
    }

    // 5. Pending terminal prompts.
    let prompts = TaskflowAgentPrompt::objects()
        .filter(
            taskflow_agent_prompt::PROJECT.in_(&project_ids)
                & taskflow_agent_prompt::STATUS.eq("pending"),
        )
        .order_by(taskflow_agent_prompt::ID.desc())
        .limit(100)
        .fetch()
        .await
        .map_err(internal)?;
    for p in prompts {
        if !include_all
            && p.target_user
                .as_ref()
                .is_some_and(|u| u.id() != user_id)
        {
            continue;
        }
        let pid = p.project.id();
        let aid = p.agent.id();
        let sid = p.session.id();
        let is_live = live_session_ids.contains(&sid);
        prompts_count += 1;
        push_item(
            is_live,
            json!({
                "kind": "prompt",
                "id": p.id,
                "project": pid,
                "project_name": project_names.get(&pid),
                "agent_id": aid,
                "agent_label": agent_labels.get(&aid),
                "session_id": sid,
                "prompt_kind": p.kind,
                "title": p.question,
                "liveness": if is_live { "live" } else { "orphaned" },
                "stakes": "high",
                "age_seconds": age_seconds(now, p.created_at),
                "created_at": p.created_at,
            }),
        );
    }

    // 6. Missed or overdue wake-up rules.
    let wakes = TaskflowWakeRule::objects()
        .filter(taskflow_wake_rule::PROJECT.in_(&project_ids))
        .order_by(taskflow_wake_rule::ID.desc())
        .limit(200)
        .fetch()
        .await
        .map_err(internal)?;
    for w in wakes {
        let is_missed = w.status == TaskflowWakeStatus::Missed;
        let is_overdue_armed = w.status == TaskflowWakeStatus::Armed
            && w.fire_at.is_some_and(|t| t < now);
        if !is_missed && !is_overdue_armed {
            continue;
        }
        let pid = w.project.id();
        let aid = w.agent.id();
        let is_live = live_agent_ids.contains(&aid);
        overdue_count += 1;
        push_item(
            is_live,
            json!({
                "kind": "overdue_event",
                "subkind": "wake_rule",
                "id": w.id,
                "project": pid,
                "project_name": project_names.get(&pid),
                "agent_id": aid,
                "agent_label": agent_labels.get(&aid),
                "linked_task_id": w.target_task,
                "status": w.status,
                "scheduled_at": w.fire_at,
                "title": w.note,
                "liveness": if is_live { "live" } else { "orphaned" },
                "stakes": if is_missed { "high" } else { "medium" },
                "age_seconds": age_seconds(now, w.fire_at.or(w.created_at)),
                "created_at": w.created_at,
            }),
        );
    }

    // 7. Overdue calendar events (optional cross-plugin table read).
    let cal_events =
        fetch_overdue_calendar_events(&project_ids, now, &live_agent_ids, &agent_labels, &project_names)
            .await;
    for ev in cal_events {
        let is_live = ev.get("liveness").and_then(Value::as_str) == Some("live");
        overdue_count += 1;
        push_item(is_live, ev);
    }

    // Sort oldest first inside each group so the most overdue asks bubble up.
    let sort_by_age_desc = |a: &Value, b: &Value| {
        let aa = a.get("age_seconds").and_then(Value::as_i64).unwrap_or(0);
        let bb = b.get("age_seconds").and_then(Value::as_i64).unwrap_or(0);
        bb.cmp(&aa)
    };
    live_items.sort_by(sort_by_age_desc);
    orphaned_items.sort_by(sort_by_age_desc);

    let live_len = live_items.len();
    let orphaned_len = orphaned_items.len();
    Ok(Json(json!({
        "generated_at": now,
        "live_window_minutes": LIVE_SESSION_WINDOW_MINUTES,
        "counts": {
            "total": live_len + orphaned_len,
            "live": live_len,
            "orphaned": orphaned_len,
            "approvals": approvals_count,
            "reviews": reviews_count,
            "prompts": prompts_count,
            "overdue_events": overdue_count,
        },
        "live": live_items,
        "orphaned": orphaned_items,
    }))
    .into_response())
}
