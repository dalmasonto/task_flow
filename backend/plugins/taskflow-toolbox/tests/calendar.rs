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

#[tokio::test(flavor = "multi_thread")]
async fn whoami_includes_agent_due_now_and_next_up_calendar_agenda() {
    let app = TestApp::new().await;
    let (owner, project) = seed_project(&app).await;
    let _ = seed_member(project, owner.id, "owner").await;
    let agent_1_key = seed_agent_key_owned(project, Some(owner.id), &[]).await;
    let agent_2_key = seed_agent_key_owned(project, Some(owner.id), &[]).await;

    let agents_client = umbral_testing::TestClient::new(taskflow_agents::urls::router());
    let whoami = |key: &str| {
        agents_client.set_default_header(
            http::header::AUTHORIZATION,
            http::HeaderValue::from_str(&format!("Agent {key}")).unwrap(),
        );
        let client = &agents_client;
        async move { client.get("/api/taskflow/agents/whoami").await }
    };

    let w1 = whoami(&agent_1_key).await;
    assert_eq!(w1.status().as_u16(), 200, "{}", w1.body_text());
    let agent_1_id = w1.body_json::<serde_json::Value>()["agent_id"].as_i64().unwrap();
    let w2 = whoami(&agent_2_key).await;
    assert_eq!(w2.status().as_u16(), 200, "{}", w2.body_text());
    let agent_2_id = w2.body_json::<serde_json::Value>()["agent_id"].as_i64().unwrap();

    let past = (Utc::now() - Duration::minutes(10)).to_rfc3339();
    let future = (Utc::now() + Duration::hours(2)).to_rfc3339();

    // Past-due event for agent 1 (shows up in due_now as overdue).
    let r1 = app
        .post_json_as_agent(
            &agent_1_key,
            "/api/taskflow/agents/calendar",
            json!({
                "title": "Overdue check-in",
                "note": "Check deploy",
                "scheduled_at": past,
            }),
        )
        .await;
    assert_eq!(r1.status(), 201, "{}", r1.text());

    // Upcoming event for agent 1 (shows up in next_up).
    let r2 = app
        .post_json_as_agent(
            &agent_1_key,
            "/api/taskflow/agents/calendar",
            json!({
                "title": "Later sync",
                "note": "Review PR",
                "scheduled_at": future,
            }),
        )
        .await;
    assert_eq!(r2.status(), 201, "{}", r2.text());

    // Cancelled event for agent 1 (excluded).
    let r3 = app
        .post_json_as_agent(
            &agent_1_key,
            "/api/taskflow/agents/calendar",
            json!({
                "title": "Cancelled item",
                "scheduled_at": future,
            }),
        )
        .await;
    assert_eq!(r3.status(), 201, "{}", r3.text());
    let cancelled_id = r3.json().await["id"].as_i64().unwrap();
    assert_eq!(
        app.post_json_as_agent(
            &agent_1_key,
            &format!("/api/taskflow/agents/calendar/{cancelled_id}/cancel"),
            json!({}),
        )
        .await
        .status(),
        200
    );

    // Event for agent 2 (must NOT appear in agent 1's whoami).
    let r4 = app
        .post_json_as_agent(
            &agent_1_key,
            "/api/taskflow/agents/calendar",
            json!({
                "title": "Agent 2 private reminder",
                "target_agent_id": agent_2_id,
                "scheduled_at": past,
            }),
        )
        .await;
    assert_eq!(r4.status(), 201, "{}", r4.text());

    let who = whoami(&agent_1_key).await;
    assert_eq!(who.status().as_u16(), 200, "{}", who.body_text());
    let body: serde_json::Value = who.body_json();
    assert_eq!(body["agent_id"], json!(agent_1_id));
    assert_eq!(body["agenda"]["counts"], json!({ "due_now": 1, "next_up": 1 }));
    assert_eq!(body["agenda"]["due_now"][0]["title"], json!("Overdue check-in"));
    assert_eq!(body["agenda"]["due_now"][0]["status"], json!("overdue"));
    assert_eq!(body["agenda"]["next_up"][0]["title"], json!("Later sync"));
}

#[tokio::test(flavor = "multi_thread")]
async fn delivery_ladder_holds_offline_redelivers_on_reconnect_and_escalates_once() {
    use taskflow_agents::models::{
        TaskflowAgent, TaskflowAgentChannel, TaskflowAgentMessage, TaskflowAgentStatus,
        TaskflowMessagePriority, taskflow_agent, taskflow_agent_message,
    };
    use umbral::orm::ForeignKey;

    let app = TestApp::new().await;
    let (owner, project) = seed_project(&app).await;
    let _ = seed_member(project, owner.id, "owner").await;
    let agent_key = seed_agent_key_owned(project, Some(owner.id), &[]).await;

    // Ensure project has a public room for ladder messages.
    let room = TaskflowAgentChannel::objects()
        .create(TaskflowAgentChannel {
            id: 0,
            project: ForeignKey::new(project),
            title: "Project room".to_string(),
            topic: None,
            kind: taskflow_agents::models::TaskflowChannelKind::Project,
            task: None,
            created_by_user: Some(ForeignKey::new(owner.id)),
            created_by_agent: None,
            archived: false,
            is_public: true,
            is_design: false,
            avatar: None,
            created_at: None,
        })
        .await
        .unwrap();

    // Resolve agent_id via a seed event, then mark agent offline.
    let seed = app
        .post_json_as_agent(
            &agent_key,
            "/api/taskflow/agents/calendar",
            json!({ "title": "seed", "in_minutes": 120 }),
        )
        .await;
    assert_eq!(seed.status(), 201, "{}", seed.text());
    let agent_id = seed.json().await["owner_agent_id"].as_i64().unwrap();

    let mut agent_row = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id))
        .first()
        .await
        .unwrap()
        .unwrap();
    agent_row.status = TaskflowAgentStatus::Offline;
    agent_row.last_seen_at = Some(Utc::now() - Duration::hours(2));
    TaskflowAgent::objects().save(agent_row).await.unwrap();

    // Event 1: due 5 min ago (below 30m escalation threshold) -> held offline.
    let ev1 = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/calendar/{project}"),
            json!({
                "title": "Reconnect check",
                "note": "Check build after coming back online",
                "owner_kind": "agent",
                "target_agent_id": agent_id,
                "linked_channel_id": room.id,
                "scheduled_at": (Utc::now() - Duration::minutes(5)).to_rfc3339(),
            }),
        )
        .await;
    assert_eq!(ev1.status(), 201, "{}", ev1.text());
    let ev1_id = ev1.json().await["id"].as_i64().unwrap();

    // Event 2: due 45 min ago (above 30m escalation threshold) -> held + escalated once.
    let ev2 = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/calendar/{project}"),
            json!({
                "title": "Long overdue report",
                "owner_kind": "agent",
                "target_agent_id": agent_id,
                "linked_channel_id": room.id,
                "scheduled_at": (Utc::now() - Duration::minutes(45)).to_rfc3339(),
            }),
        )
        .await;
    assert_eq!(ev2.status(), 201, "{}", ev2.text());
    let ev2_id = ev2.json().await["id"].as_i64().unwrap();

    // First sweep while offline.
    let sweep1 = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/calendar/{project}/deliver"),
            json!({}),
        )
        .await;
    assert_eq!(sweep1.status(), 200, "{}", sweep1.text());
    let s1 = sweep1.json().await;
    let held = s1["held_offline"].as_array().unwrap();
    assert!(held.iter().any(|h| h["id"] == json!(ev1_id) && h["reason"] == json!("agent_offline")));
    assert!(held.iter().any(|h| h["id"] == json!(ev2_id) && h["reason"] == json!("agent_offline")));
    let esc = s1["escalated"].as_array().unwrap();
    assert_eq!(esc.len(), 1);
    assert_eq!(esc[0]["id"], json!(ev2_id));

    // Verify urgent escalation message was posted in the room.
    let msgs = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::CHANNEL.eq(room.id))
        .fetch()
        .await
        .unwrap();
    assert!(msgs.iter().any(|m| {
        m.priority == TaskflowMessagePriority::Urgent
            && m.body_markdown.contains(&format!("[cal:#{ev2_id}]"))
            && m.body_markdown.contains("[escalated]")
    }));

    // Second sweep while still offline MUST NOT double-escalate.
    let sweep2 = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/calendar/{project}/deliver"),
            json!({}),
        )
        .await;
    assert_eq!(sweep2.status(), 200, "{}", sweep2.text());
    assert!(sweep2.json().await["escalated"].as_array().unwrap().is_empty());

    // Bring agent back online -> ev1 redelivers cleanly.
    let mut agent_online = TaskflowAgent::objects()
        .filter(taskflow_agent::ID.eq(agent_id))
        .first()
        .await
        .unwrap()
        .unwrap();
    agent_online.status = TaskflowAgentStatus::Connected;
    agent_online.last_seen_at = Some(Utc::now());
    TaskflowAgent::objects().save(agent_online).await.unwrap();

    let sweep3 = app
        .post_json_as_agent(&agent_key, "/api/taskflow/agents/calendar/deliver", json!({}))
        .await;
    assert_eq!(sweep3.status(), 200, "{}", sweep3.text());
    let s3 = sweep3.json().await;
    assert!(
        s3["redelivered"].as_array().unwrap().contains(&json!(ev1_id)),
        "expected ev1 redelivered on reconnect: {s3}"
    );

    let msgs_after = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::CHANNEL.eq(room.id))
        .fetch()
        .await
        .unwrap();
    assert!(msgs_after.iter().any(|m| {
        m.body_markdown.contains(&format!("[cal:#{ev1_id}]"))
            && m.body_markdown.contains("[redelivered]")
    }));
}
