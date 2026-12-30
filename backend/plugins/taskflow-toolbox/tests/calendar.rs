//! #TSK1639 — Unified Agents Calendar & "Wake me" timers integration tests.

mod support;

use chrono::{Duration, Utc};
use serde_json::json;
use support::{TestApp, seed_agent_key_owned, seed_member, seed_project};

#[tokio::test(flavor = "multi_thread")]
async fn calendar_lifecycle_a2a_overdue_and_recurring_ack() {
    let app = TestApp::new().await;
    let (owner, project) = seed_project(&app).await;
    let _ = seed_member(project, owner.id, "owner").await;
    let (other_user, other_project) = seed_project(&app).await;
    let _ = seed_member(other_project, other_user.id, "owner").await;

    let agent_1_key = seed_agent_key_owned(project, Some(owner.id), &[]).await;
    let agent_2_key = seed_agent_key_owned(project, Some(owner.id), &[]).await;
    let other_agent_key = seed_agent_key_owned(other_project, Some(other_user.id), &[]).await;

    // Resolve agent_2 id by creating a seed event for self.
    let a2_seed = app
        .post_json_as_agent(
            &agent_2_key,
            "/api/taskflow/agents/calendar",
            json!({
                "title": "A2 self timer",
                "in_minutes": 30
            }),
        )
        .await;
    assert_eq!(a2_seed.status(), 201, "{}", a2_seed.text());
    let agent_2_id = a2_seed.json().await["owner_agent_id"].as_i64().unwrap();

    // 1. A2A scheduling: agent 1 schedules a recurring event on agent 2's calendar.
    let a2a = app
        .post_json_as_agent(
            &agent_1_key,
            "/api/taskflow/agents/calendar",
            json!({
                "title": "Nightly server health check",
                "note": "Check disk and restart if needed.",
                "target_agent_id": agent_2_id,
                "trigger_kind": "at_time",
                "in_minutes": 60,
                "recurrence_kind": "interval",
                "recurrence_interval_minutes": 60,
                "repeat_until_ack_minutes": 1
            }),
        )
        .await;
    assert_eq!(a2a.status(), 201, "{}", a2a.text());
    let a2a_json = a2a.json().await;
    let a2a_id = a2a_json["id"].as_i64().unwrap();
    assert_eq!(a2a_json["owner_agent_id"], json!(agent_2_id));
    assert_eq!(a2a_json["status"], json!("scheduled"));
    assert_eq!(a2a_json["repeat_until_ack_minutes"], json!(1));
    assert_ne!(
        a2a_json["created_by_agent_id"], a2a_json["owner_agent_id"],
        "A2A event must record creator separately from owner"
    );

    // Cross-project target_agent_id MUST be rejected.
    let cross = app
        .post_json_as_agent(
            &other_agent_key,
            "/api/taskflow/agents/calendar",
            json!({
                "title": "Illegal cross-project event",
                "target_agent_id": agent_2_id,
                "in_minutes": 10
            }),
        )
        .await;
    assert_eq!(cross.status(), 400, "{}", cross.text());

    // 2. Missed-slot recovery: past event fires ONCE as overdue.
    let past = (Utc::now() - Duration::minutes(5)).to_rfc3339();
    let missed = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/calendar/{project}"),
            json!({
                "title": "Missed wakeup",
                "note": "TaskFlow was down across this slot.",
                "scheduled_at": past,
                "owner_kind": "agent",
                "target_agent_id": agent_2_id
            }),
        )
        .await;
    assert_eq!(missed.status(), 201, "{}", missed.text());
    let missed_id = missed.json().await["id"].as_i64().unwrap();

    // Agenda reconciles due events: missed event transitions to `overdue` once.
    let agenda = app
        .get_as_agent(&agent_2_key, "/api/taskflow/agents/calendar/agenda")
        .await;
    assert_eq!(agenda.status(), 200, "{}", agenda.text());
    let agenda_json = agenda.json().await;
    let due_now = agenda_json["due_now"].as_array().unwrap();
    let overdue_ev = due_now.iter().find(|e| e["id"] == json!(missed_id)).unwrap();
    assert_eq!(overdue_ev["status"], json!("overdue"));
    assert_eq!(overdue_ev["delivery_count"], json!(1));

    // Re-checking agenda does NOT double-increment delivery_count.
    let agenda2 = app
        .get_as_agent(&agent_2_key, "/api/taskflow/agents/calendar/agenda")
        .await;
    let due_now2 = agenda2.json().await["due_now"].as_array().unwrap().clone();
    let overdue_ev2 = due_now2.iter().find(|e| e["id"] == json!(missed_id)).unwrap();
    assert_eq!(overdue_ev2["delivery_count"], json!(1));

    // 3. Ack with closing "what I did" note closes a one-shot event.
    let acked = app
        .post_json_as_agent(
            &agent_2_key,
            &format!("/api/taskflow/agents/calendar/{missed_id}/ack"),
            json!({ "closing_note": "Checked logs, all healthy." }),
        )
        .await;
    assert_eq!(acked.status(), 200, "{}", acked.text());
    let acked_json = acked.json().await;
    assert_eq!(acked_json["status"], json!("acknowledged"));
    assert_eq!(acked_json["closing_note"], json!("Checked logs, all healthy."));
    assert!(acked_json["acknowledged_at"].is_string());

    // 4. Acking a recurring event records closing_note AND schedules next slot.
    let rec_ack = app
        .post_json_as_agent(
            &agent_2_key,
            &format!("/api/taskflow/agents/calendar/{a2a_id}/ack"),
            json!({ "closing_note": "Disk at 42%, OK." }),
        )
        .await;
    assert_eq!(rec_ack.status(), 200, "{}", rec_ack.text());
    let rec_json = rec_ack.json().await;
    assert_eq!(rec_json["status"], json!("scheduled"));
    assert_eq!(rec_json["closing_note"], json!("Disk at 42%, OK."));
    assert!(rec_json["next_scheduled_at"].is_string());

    // 5. Run-now, snooze, cancel.
    let run_now = app
        .post_json_as_agent(
            &agent_2_key,
            &format!("/api/taskflow/agents/calendar/{a2a_id}/run-now"),
            json!({}),
        )
        .await;
    assert_eq!(run_now.status(), 200);
    assert_eq!(run_now.json().await["status"], json!("delivered"));

    let snoozed = app
        .post_json_as_agent(
            &agent_2_key,
            &format!("/api/taskflow/agents/calendar/{a2a_id}/snooze"),
            json!({ "minutes": 15 }),
        )
        .await;
    assert_eq!(snoozed.status(), 200);
    assert_eq!(snoozed.json().await["status"], json!("snoozed"));

    let cancelled = app
        .post_json_as_agent(
            &agent_2_key,
            &format!("/api/taskflow/agents/calendar/{a2a_id}/cancel"),
            json!({}),
        )
        .await;
    assert_eq!(cancelled.status(), 200);
    assert_eq!(cancelled.json().await["status"], json!("cancelled"));
}
