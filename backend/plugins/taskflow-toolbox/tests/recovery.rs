//! #TSK1645 (`continuity-recovery`) — Recovery Brief endpoint tests.

mod support;

use chrono::{Duration, Utc};
use serde_json::json;
use support::{TestApp, seed_member, seed_project};
use taskflow_agents::models::{
    TaskflowAgent, TaskflowAgentChannel, TaskflowAgentChannelMember, TaskflowAgentMessage,
    TaskflowAgentStatus, TaskflowChannelKind, TaskflowChannelMemberKind, TaskflowMessagePriority,
};
use taskflow_tasks::models::{TaskflowTask, TaskflowTaskPriority, TaskflowTaskStatus};
use taskflow_toolbox::models::{
    CalendarEvent, CalendarEventStatus, CalendarOwnerKind, CalendarRecurrenceKind,
    CalendarTriggerKind,
};
use umbral::orm::ForeignKey;

async fn backdate_message(id: i64, ts: chrono::DateTime<Utc>) {
    let pool = umbral::db::pool_dispatched();
    let r: Result<(), sqlx::Error> = match &pool {
        umbral::db::DbPool::Sqlite(p) => sqlx::query(
            "UPDATE taskflow_agent_message SET created_at = ? WHERE id = ?",
        )
        .bind(ts.to_rfc3339())
        .bind(id)
        .execute(p)
        .await
        .map(|_| ()),
        umbral::db::DbPool::Postgres(p) => sqlx::query(
            "UPDATE taskflow_agent_message SET created_at = $1 WHERE id = $2",
        )
        .bind(ts)
        .bind(id)
        .execute(p)
        .await
        .map(|_| ()),
    };
    r.expect("backdate message");
}

fn make_task(
    project: i64,
    owner_id: i64,
    title: &str,
    status: TaskflowTaskStatus,
    assigned_agent_id: Option<i64>,
    assigned_user: Option<i64>,
) -> TaskflowTask {
    TaskflowTask {
        id: 0,
        project: ForeignKey::new(project),
        title: title.to_string(),
        description_markdown: None,
        notes_markdown: None,
        status,
        priority: TaskflowTaskPriority::High,
        sort_order: 0,
        created_by: Some(ForeignKey::new(owner_id)),
        assigned_user: assigned_user.map(ForeignKey::new),
        assigned_agent_id,
        review_gate: None,
        estimate_minutes: None,
        operator_user: None,
        operator_agent_id: None,
        created_by_agent_id: None,
        assignee_label: None,
        due_at: None,
        closed_at: None,
        github_issue_number: None,
        github_issue_url: None,
        github_repo: None,
        github_branch: None,
        github_pr_number: None,
        github_pr_url: None,
        ci_state: None,
        ci_url: None,
        ci_checked_at: None,
        ci_failing_json: None,
        workflow: None,
        workflow_step: None,
        status_column: None,
        created_at: None,
        updated_at: None,
    }
}

fn make_agent(
    project: i64,
    name: &str,
    identifier: &str,
    status: TaskflowAgentStatus,
    last_seen_at: Option<chrono::DateTime<Utc>>,
) -> TaskflowAgent {
    TaskflowAgent {
        id: 0,
        project: ForeignKey::new(project),
        display_name: name.to_string(),
        identifier: identifier.to_string(),
        fingerprint: None,
        project_root: None,
        taskflow_file_path: None,
        runtime: None,
        version: None,
        status,
        linked_by: None,
        linked_user_label: None,
        provider: None,
        model: None,
        start_command: None,
        last_seen_at,
        instructions_markdown: None,
        instructions_updated_at: None,
        created_at: None,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn recovery_brief_reports_orphans_overdue_events_and_stale_asks() {
    let app = TestApp::new().await;
    let (owner, project) = seed_project(&app).await;
    let _ = seed_member(project, owner.id, "owner").await;
    let (outsider, _) = seed_project(&app).await;

    // Non-member gets 404.
    assert_eq!(
        app.get_as(outsider.id, &format!("/api/taskflow/recovery/{project}"))
            .await
            .status(),
        404
    );

    let now = Utc::now();

    // Agents: offline, stale, and live.
    let offline_agent = TaskflowAgent::objects()
        .create(make_agent(
            project,
            "Offline Bot",
            "agent:recovery:offline",
            TaskflowAgentStatus::Offline,
            Some(now - Duration::hours(2)),
        ))
        .await
        .expect("offline agent");
    let stale_agent = TaskflowAgent::objects()
        .create(make_agent(
            project,
            "Stale Bot",
            "agent:recovery:stale",
            TaskflowAgentStatus::Busy,
            Some(now - Duration::hours(2)),
        ))
        .await
        .expect("stale agent");
    let live_agent = TaskflowAgent::objects()
        .create(make_agent(
            project,
            "Live Bot",
            "agent:recovery:live",
            TaskflowAgentStatus::Busy,
            Some(now - Duration::seconds(30)),
        ))
        .await
        .expect("live agent");

    // Tasks: 3 orphaned in_progress, 1 live agent in_progress, 1 human in_progress, 1 not_started.
    let t_offline = TaskflowTask::objects()
        .create(make_task(
            project,
            owner.id,
            "Owned by offline",
            TaskflowTaskStatus::InProgress,
            Some(offline_agent.id),
            None,
        ))
        .await
        .expect("t_offline");
    let t_stale = TaskflowTask::objects()
        .create(make_task(
            project,
            owner.id,
            "Owned by stale",
            TaskflowTaskStatus::InProgress,
            Some(stale_agent.id),
            None,
        ))
        .await
        .expect("t_stale");
    let t_unassigned = TaskflowTask::objects()
        .create(make_task(
            project,
            owner.id,
            "Unassigned in progress",
            TaskflowTaskStatus::InProgress,
            None,
            None,
        ))
        .await
        .expect("t_unassigned");
    let _t_live = TaskflowTask::objects()
        .create(make_task(
            project,
            owner.id,
            "Owned by live",
            TaskflowTaskStatus::InProgress,
            Some(live_agent.id),
            None,
        ))
        .await
        .expect("t_live");
    let _t_human = TaskflowTask::objects()
        .create(make_task(
            project,
            owner.id,
            "Owned by human",
            TaskflowTaskStatus::InProgress,
            None,
            Some(owner.id),
        ))
        .await
        .expect("t_human");

    // Calendar events: 1 overdue (scheduled in the past past grace), 1 future.
    let ev_overdue = CalendarEvent::objects()
        .create(CalendarEvent {
            id: 0,
            project: ForeignKey::new(project),
            owner_kind: CalendarOwnerKind::Agent,
            owner_agent_id: Some(offline_agent.id),
            owner_user: None,
            created_by_kind: CalendarOwnerKind::User,
            created_by_agent_id: None,
            created_by_user: Some(ForeignKey::new(owner.id)),
            title: "Missed check-in".to_string(),
            note: "Should appear overdue".to_string(),
            trigger_kind: CalendarTriggerKind::AtTime,
            scheduled_at: now - Duration::hours(3),
            timezone: "UTC".to_string(),
            recurrence_kind: CalendarRecurrenceKind::None,
            recurrence_interval_minutes: None,
            recurrence_cron: None,
            repeat_until_ack_minutes: None,
            status: CalendarEventStatus::Scheduled,
            linked_task_id: Some(t_offline.id),
            linked_message_id: None,
            linked_channel_id: None,
            source: "manual".to_string(),
            delivered_at: None,
            acknowledged_at: None,
            closing_note: None,
            snoozed_until: None,
            delivery_count: 0,
            last_error: None,
            created_at: None,
            updated_at: None,
        })
        .await
        .expect("ev_overdue");
    let _ev_future = CalendarEvent::objects()
        .create(CalendarEvent {
            id: 0,
            project: ForeignKey::new(project),
            owner_kind: CalendarOwnerKind::User,
            owner_agent_id: None,
            owner_user: Some(ForeignKey::new(owner.id)),
            created_by_kind: CalendarOwnerKind::User,
            created_by_agent_id: None,
            created_by_user: Some(ForeignKey::new(owner.id)),
            title: "Future check-in".to_string(),
            note: "Not overdue".to_string(),
            trigger_kind: CalendarTriggerKind::AtTime,
            scheduled_at: now + Duration::hours(4),
            timezone: "UTC".to_string(),
            recurrence_kind: CalendarRecurrenceKind::None,
            recurrence_interval_minutes: None,
            recurrence_cron: None,
            repeat_until_ack_minutes: None,
            status: CalendarEventStatus::Scheduled,
            linked_task_id: None,
            linked_message_id: None,
            linked_channel_id: None,
            source: "manual".to_string(),
            delivered_at: None,
            acknowledged_at: None,
            closing_note: None,
            snoozed_until: None,
            delivery_count: 0,
            last_error: None,
            created_at: None,
            updated_at: None,
        })
        .await
        .expect("ev_future");

    // Channels: 1 public, 1 private owned by someone else.
    let public_ch = TaskflowAgentChannel::objects()
        .create(TaskflowAgentChannel {
            id: 0,
            project: ForeignKey::new(project),
            title: "Project room".to_string(),
            topic: None,
            kind: TaskflowChannelKind::Project,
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
        .expect("public_ch");
    let private_ch = TaskflowAgentChannel::objects()
        .create(TaskflowAgentChannel {
            id: 0,
            project: ForeignKey::new(project),
            title: "Secret DM".to_string(),
            topic: None,
            kind: TaskflowChannelKind::Direct,
            task: None,
            created_by_user: Some(ForeignKey::new(outsider.id)),
            created_by_agent: None,
            archived: false,
            is_public: false,
            is_design: false,
            avatar: None,
            created_at: None,
        })
        .await
        .expect("private_ch");
    let _ = TaskflowAgentChannelMember::objects()
        .create(TaskflowAgentChannelMember {
            id: 0,
            project: ForeignKey::new(project),
            channel: ForeignKey::new(private_ch.id),
            member_kind: TaskflowChannelMemberKind::User,
            user: Some(ForeignKey::new(outsider.id)),
            agent: None,
            display_name: "Outsider".to_string(),
            role: "member".to_string(),
            joined_at: None,
        })
        .await
        .expect("private member");

    let questions_json = json!({
        "questions": [
            { "key": "ship", "label": "Ship it?", "type": "radio" }
        ]
    })
    .to_string();

    // 1. Stale unanswered ask in public channel (included).
    let stale_ask = TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            id: 0,
            project: ForeignKey::new(project),
            channel: ForeignKey::new(public_ch.id),
            task: Some(ForeignKey::new(t_offline.id)),
            sender_kind: TaskflowChannelMemberKind::Agent,
            sender_user: None,
            sender_agent: Some(ForeignKey::new(offline_agent.id)),
            target_agent: None,
            targets: None,
            sender_label: "Offline Bot".to_string(),
            body_markdown: "Need your decision before proceeding.".to_string(),
            priority: TaskflowMessagePriority::Normal,
            is_design: false,
            client_nonce: None,
            edited_at: None,
            reply_to: None,
            questions: Some(questions_json.clone()),
            thread_root: None,
            in_channel: true,
            created_at: None,
        })
        .await
        .expect("stale_ask");
    backdate_message(stale_ask.id, now - Duration::hours(48)).await;

    // 2. Fresh unanswered ask in public channel (excluded).
    let _fresh_ask = TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            id: 0,
            project: ForeignKey::new(project),
            channel: ForeignKey::new(public_ch.id),
            task: None,
            sender_kind: TaskflowChannelMemberKind::Agent,
            sender_user: None,
            sender_agent: Some(ForeignKey::new(live_agent.id)),
            target_agent: None,
            targets: None,
            sender_label: "Live Bot".to_string(),
            body_markdown: "Brand new question.".to_string(),
            priority: TaskflowMessagePriority::Normal,
            is_design: false,
            client_nonce: None,
            edited_at: None,
            reply_to: None,
            questions: Some(questions_json.clone()),
            thread_root: None,
            in_channel: true,
            created_at: None,
        })
        .await
        .expect("fresh_ask");

    // 3. Old ask that HAS a reply (excluded).
    let answered_ask = TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            id: 0,
            project: ForeignKey::new(project),
            channel: ForeignKey::new(public_ch.id),
            task: None,
            sender_kind: TaskflowChannelMemberKind::Agent,
            sender_user: None,
            sender_agent: Some(ForeignKey::new(offline_agent.id)),
            target_agent: None,
            targets: None,
            sender_label: "Offline Bot".to_string(),
            body_markdown: "Already answered ask.".to_string(),
            priority: TaskflowMessagePriority::Normal,
            is_design: false,
            client_nonce: None,
            edited_at: None,
            reply_to: None,
            questions: Some(questions_json.clone()),
            thread_root: None,
            in_channel: true,
            created_at: None,
        })
        .await
        .expect("answered_ask");
    backdate_message(answered_ask.id, now - Duration::hours(48)).await;
    let _reply = TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            id: 0,
            project: ForeignKey::new(project),
            channel: ForeignKey::new(public_ch.id),
            task: None,
            sender_kind: TaskflowChannelMemberKind::User,
            sender_user: Some(ForeignKey::new(owner.id)),
            sender_agent: None,
            target_agent: None,
            targets: None,
            sender_label: "Owner".to_string(),
            body_markdown: "- Ship it? (ship): yes".to_string(),
            priority: TaskflowMessagePriority::Normal,
            is_design: false,
            client_nonce: None,
            edited_at: None,
            reply_to: Some(answered_ask.id),
            questions: None,
            thread_root: None,
            in_channel: true,
            created_at: None,
        })
        .await
        .expect("reply");

    // 4. Stale ask in private channel the owner is NOT in (excluded).
    let private_ask = TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            id: 0,
            project: ForeignKey::new(project),
            channel: ForeignKey::new(private_ch.id),
            task: None,
            sender_kind: TaskflowChannelMemberKind::User,
            sender_user: Some(ForeignKey::new(outsider.id)),
            sender_agent: None,
            target_agent: None,
            targets: None,
            sender_label: "Outsider".to_string(),
            body_markdown: "Private secret question.".to_string(),
            priority: TaskflowMessagePriority::Normal,
            is_design: false,
            client_nonce: None,
            edited_at: None,
            reply_to: None,
            questions: Some(questions_json),
            thread_root: None,
            in_channel: true,
            created_at: None,
        })
        .await
        .expect("private_ask");
    backdate_message(private_ask.id, now - Duration::hours(48)).await;

    let res = app
        .get_as(
            owner.id,
            &format!("/api/taskflow/recovery/{project}?stale_ask_hours=24&agent_stale_minutes=30"),
        )
        .await;
    assert_eq!(res.status(), 200, "{}", res.text());
    let body = res.json().await;

    assert_eq!(body["project_id"], json!(project));
    assert_eq!(
        body["summary"],
        json!({
            "orphaned_tasks": 3,
            "overdue_events": 1,
            "stale_asks": 1,
            "total_open_items": 5,
        })
    );

    let orphans = body["orphaned_in_progress_tasks"].as_array().unwrap();
    let orphan_pairs: Vec<(i64, String)> = orphans
        .iter()
        .map(|o| {
            (
                o["id"].as_i64().unwrap(),
                o["reason"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    assert_eq!(
        orphan_pairs,
        vec![
            (t_offline.id, "agent_offline".to_string()),
            (t_stale.id, "agent_stale".to_string()),
            (t_unassigned.id, "unassigned".to_string()),
        ]
    );

    let overdue = body["overdue_calendar_events"].as_array().unwrap();
    assert_eq!(overdue.len(), 1);
    assert_eq!(overdue[0]["id"], json!(ev_overdue.id));
    assert_eq!(overdue[0]["linked_task_id"], json!(t_offline.id));
    assert!(overdue[0]["overdue_seconds"].as_i64().unwrap() > 0);

    let asks = body["stale_asks"].as_array().unwrap();
    assert_eq!(asks.len(), 1);
    assert_eq!(asks[0]["message_id"], json!(stale_ask.id));
    assert_eq!(asks[0]["question_count"], json!(1));
}
