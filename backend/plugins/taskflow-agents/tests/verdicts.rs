//! #TSK1645 (`verdict-inbox`): integration tests for `GET /api/taskflow/verdicts`
//! and `GET /api/taskflow/inbox/verdicts`.

mod support;

use chrono::{Duration, Utc};
use serde_json::json;
use support::{TestApp, make_project_member_with_role, seed_project};
use taskflow_agents::models::{
    TaskflowAgentSession, TaskflowAgentSessionStatus, TaskflowWakeDeliver, TaskflowWakeRule,
    TaskflowWakeStatus, TaskflowWakeTrigger,
};
use taskflow_projects::models::TaskflowProjectRole;
use taskflow_tasks::models::{TaskflowTask, TaskflowTaskPriority, TaskflowTaskStatus};
use umbral::orm::ForeignKey;

async fn mint_agent(app: &TestApp, user: i64, project: i64, label: &str) -> (String, i64) {
    let resp = app
        .post_as(
            user,
            "/api/taskflow/agents/link",
            json!({ "project": project, "display_name": label, "profile": label }),
        )
        .await;
    assert_eq!(resp.status(), 200, "{}", resp.text());
    let body = resp.json().await;
    (
        body["key"].as_str().unwrap().to_string(),
        body["agent_id"].as_i64().unwrap(),
    )
}

async fn user_with_role(app: &TestApp, project: i64, role: TaskflowProjectRole) -> i64 {
    let user = app.create_user().await;
    make_project_member_with_role(project, user, role).await;
    user
}

#[tokio::test(flavor = "multi_thread")]
async fn verdicts_groups_live_vs_orphaned_and_enforces_scoping() {
    let app = TestApp::new().await;
    let project_a = seed_project().await;
    let project_b = seed_project().await;

    let owner = user_with_role(&app, project_a, TaskflowProjectRole::Owner).await;
    let dev = user_with_role(&app, project_a, TaskflowProjectRole::Developer).await;
    let outsider = app.create_user().await;

    let (live_key, live_agent) = mint_agent(&app, owner, project_a, "live-bot").await;
    let (dead_key, dead_agent) = mint_agent(&app, owner, project_a, "dead-bot").await;
    let _ = dead_key;

    let now = Utc::now();

    // Create one live connected session and one disconnected session.
    let live_session = TaskflowAgentSession::objects()
        .create(TaskflowAgentSession {
            id: 0,
            project: ForeignKey::new(project_a),
            agent: ForeignKey::new(live_agent),
            connected_by: Some(ForeignKey::new(owner)),
            session_identifier: "sess-live-1".to_string(),
            host: None,
            pid: None,
            cwd: None,
            transport: Some("mcp".to_string()),
            status: TaskflowAgentSessionStatus::Connected,
            connected_at: now - Duration::minutes(1),
            last_seen_at: Some(now),
            disconnected_at: None,
            created_at: None,
        })
        .await
        .expect("create live session");

    let dead_session = TaskflowAgentSession::objects()
        .create(TaskflowAgentSession {
            id: 0,
            project: ForeignKey::new(project_a),
            agent: ForeignKey::new(dead_agent),
            connected_by: Some(ForeignKey::new(owner)),
            session_identifier: "sess-dead-1".to_string(),
            host: None,
            pid: None,
            cwd: None,
            transport: Some("mcp".to_string()),
            status: TaskflowAgentSessionStatus::Disconnected,
            connected_at: now - Duration::hours(2),
            last_seen_at: Some(now - Duration::hours(1)),
            disconnected_at: Some(now - Duration::hours(1)),
            created_at: None,
        })
        .await
        .expect("create dead session");

    // 1. Approval from live agent -> live; from dead agent -> orphaned.
    let r1 = app
        .post_as_agent(
            &live_key,
            "/api/taskflow/agents/approvals",
            json!({ "action": "agent.delete", "target_ref": "agent:999" }),
        )
        .await;
    assert_eq!(r1.status(), 201, "{}", r1.text());

    let r2 = app
        .post_as_agent(
            &dead_key,
            "/api/taskflow/agents/approvals",
            json!({ "action": "evidence.delete", "target_ref": "evidence:5" }),
        )
        .await;
    assert_eq!(r2.status(), 201, "{}", r2.text());

    // 2. Pending prompt on live session -> live; on dead session -> orphaned.
    let p_live = app
        .post_as_agent(
            &live_key,
            &format!("/api/taskflow/agents/sessions/{}/prompt", live_session.id),
            json!({
                "question": "Proceed with deploy?",
                "options_json": "[\"Yes\",\"No\"]",
                "fingerprint": "fp-live-1"
            }),
        )
        .await;
    assert_eq!(p_live.status(), 200, "{}", p_live.text());

    // Insert dead-session prompt directly via ORM since session is disconnected.
    taskflow_agents::models::TaskflowAgentPrompt::objects()
        .create(taskflow_agents::models::TaskflowAgentPrompt {
            id: 0,
            project: ForeignKey::new(project_a),
            agent: ForeignKey::new(dead_agent),
            session: ForeignKey::new(dead_session.id),
            target_user: Some(ForeignKey::new(owner)),
            question: "Stuck question?".to_string(),
            options_json: "[\"A\",\"B\"]".to_string(),
            kind: "single".to_string(),
            fingerprint: "fp-dead-1".to_string(),
            status: taskflow_agents::models::TaskflowPromptStatus::Pending,
            answer: None,
            answer_json: None,
            answer_text_json: None,
            answered_by: None,
            answered_at: None,
            created_at: None,
        })
        .await
        .expect("create dead prompt");

    // 3. Review request targeted to owner from live agent -> live.
    let task = TaskflowTask::objects()
        .create(TaskflowTask {
            id: 0,
            project: ForeignKey::new(project_a),
            title: "Ship verdicts".to_string(),
            description_markdown: None,
            notes_markdown: None,
            status: TaskflowTaskStatus::PartialDone,
            priority: TaskflowTaskPriority::High,
            sort_order: 0,
            created_by: Some(ForeignKey::new(owner)),
            assigned_user: None,
            assigned_agent_id: Some(live_agent),
            review_gate: None,
            estimate_minutes: None,
            operator_user: None,
            operator_agent_id: None,
            created_by_agent_id: Some(live_agent),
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
            status_column: Some("partial_done".to_string()),
            created_at: None,
            updated_at: None,
        })
        .await
        .expect("create task");

    let rev = app
        .post_as_agent(
            &live_key,
            &format!("/api/taskflow/tasks/{}/agent/review-requests", task.id),
            json!({ "reviewer": { "kind": "user", "id": owner }, "focus_markdown": "Check grouping" }),
        )
        .await;
    assert_eq!(rev.status(), 201, "{}", rev.text());

    // 4. Missed wake-up rule for dead agent -> orphaned overdue_event.
    TaskflowWakeRule::objects()
        .create(TaskflowWakeRule {
            id: 0,
            project: ForeignKey::new(project_a),
            agent: ForeignKey::new(dead_agent),
            created_by_user: Some(ForeignKey::new(owner)),
            created_by_agent: None,
            created_by_label: "owner".to_string(),
            trigger_kind: TaskflowWakeTrigger::AfterTime,
            target_task: Some(task.id),
            target_message: None,
            watch_channel: None,
            mentions_only: false,
            fire_at: Some(now - Duration::minutes(30)),
            note: "Check nightly job".to_string(),
            deliver: TaskflowWakeDeliver::Pane,
            deliver_channel: None,
            pane_channel: None,
            status: TaskflowWakeStatus::Missed,
            fired_at: None,
            delivered_at: None,
            source_ref: None,
            created_at: None,
            updated_at: None,
        })
        .await
        .expect("create missed wake");

    // Non-member gets 404 when requesting project_a explicitly.
    assert_eq!(
        app.get_as(outsider, &format!("/api/taskflow/verdicts?project={project_a}"))
            .await
            .status(),
        404
    );

    // Owner gets all items grouped properly (3 live, 3 orphaned).
    let resp = app
        .get_as(owner, &format!("/api/taskflow/verdicts?project={project_a}"))
        .await;
    assert_eq!(resp.status(), 200, "{}", resp.text());
    let body = resp.json().await;
    assert_eq!(body["counts"]["approvals"], json!(2));
    assert_eq!(body["counts"]["reviews"], json!(1));
    assert_eq!(body["counts"]["prompts"], json!(2));
    assert_eq!(body["counts"]["overdue_events"], json!(1));
    assert_eq!(body["counts"]["live"], json!(3), "body={body}");
    assert_eq!(body["counts"]["orphaned"], json!(3), "body={body}");
    assert_eq!(body["counts"]["total"], json!(6));

    // Alias `/api/taskflow/inbox/verdicts` returns the same counts.
    let alias = app.get_as(owner, "/api/taskflow/inbox/verdicts").await;
    assert_eq!(alias.status(), 200, "{}", alias.text());
    assert_eq!(alias.json().await["counts"]["total"], json!(6));

    // Developer does NOT see approvals (owner/admin only).
    let dev_resp = app
        .get_as(dev, &format!("/api/taskflow/verdicts?project={project_a}"))
        .await;
    assert_eq!(dev_resp.status(), 200, "{}", dev_resp.text());
    assert_eq!(dev_resp.json().await["counts"]["approvals"], json!(0));

    // Empty project_b returns zero items.
    make_project_member_with_role(project_b, owner, TaskflowProjectRole::Owner).await;
    let empty = app
        .get_as(owner, &format!("/api/taskflow/verdicts?project={project_b}"))
        .await;
    assert_eq!(empty.status(), 200, "{}", empty.text());
    assert_eq!(empty.json().await["counts"]["total"], json!(0));
}
