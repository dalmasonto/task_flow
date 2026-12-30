//! #TSK1029 / #TSK1081 — Phase 2 delta sync (`updated_since` + tombstones) tests.

mod support;

use serde_json::json;
use support::{TestApp, seed_member, seed_project};
use taskflow_tasks::models::{TaskflowTask, TaskflowTaskPriority, TaskflowTaskStatus, taskflow_task};
use umbral::orm::ForeignKey;

#[tokio::test(flavor = "multi_thread")]
async fn delta_sync_snapshot_incremental_and_delete_tombstone() {
    let app = TestApp::new().await;
    let (owner, project) = seed_project(&app).await;
    let _ = seed_member(project, owner.id, "owner").await;
    let (outsider, _) = seed_project(&app).await;

    // Outsider cannot sync someone else's project.
    assert_eq!(
        app.get_as(outsider.id, &format!("/api/taskflow/sync/{project}"))
            .await
            .status(),
        404
    );

    // Seed initial task.
    let t1 = TaskflowTask::objects()
        .create(TaskflowTask {
            id: 0,
            project: ForeignKey::new(project),
            title: "Initial task".to_string(),
            description_markdown: None,
            notes_markdown: None,
            status: TaskflowTaskStatus::NotStarted,
            priority: TaskflowTaskPriority::Normal,
            sort_order: 0,
            created_by: Some(ForeignKey::new(owner.id)),
            assigned_user: None,
            assigned_agent_id: None,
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
            status_column: Some("not_started".to_string()),
            created_at: None,
            updated_at: None,
        })
        .await
        .expect("create task 1");

    // 1. Full snapshot returns t1 and a server cursor.
    let snap = app
        .get_as(owner.id, &format!("/api/taskflow/sync/{project}"))
        .await;
    assert_eq!(snap.status(), 200, "{}", snap.text());
    let snap_json = snap.json().await;
    assert_eq!(snap_json["incremental"], json!(false));
    let cursor = snap_json["cursor"].as_str().unwrap().to_string();
    assert!(
        snap_json["tasks"]["upserted"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == json!(t1.id))
    );

    // Ensure subsequent mutations have a strictly newer timestamp.
    tokio::time::sleep(std::time::Duration::from_millis(10)).await;

    // 2. Create task t2 and delete t1 (tombstone hook fires on post_delete).
    let t2 = TaskflowTask::objects()
        .create(TaskflowTask {
            id: 0,
            project: ForeignKey::new(project),
            title: "Added after cursor".to_string(),
            description_markdown: None,
            notes_markdown: None,
            status: TaskflowTaskStatus::NotStarted,
            priority: TaskflowTaskPriority::Normal,
            sort_order: 1,
            created_by: Some(ForeignKey::new(owner.id)),
            assigned_user: None,
            assigned_agent_id: None,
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
            status_column: Some("not_started".to_string()),
            created_at: None,
            updated_at: None,
        })
        .await
        .expect("create task 2");

    TaskflowTask::objects()
        .filter(taskflow_task::ID.eq(t1.id))
        .delete()
        .await
        .expect("delete task 1");

    // Allow async post_delete signal handler to persist tombstone.
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    // 3. Incremental sync returns ONLY t2 upserted and t1 deleted.
    let encoded_cursor = cursor.replace('+', "%2B").replace(':', "%3A");
    let delta = app
        .get_as(
            owner.id,
            &format!("/api/taskflow/sync/{project}?updated_since={encoded_cursor}&resources=tasks"),
        )
        .await;
    assert_eq!(delta.status(), 200, "{}", delta.text());
    let dj = delta.json().await;
    assert_eq!(dj["incremental"], json!(true));
    let upserted = dj["tasks"]["upserted"].as_array().unwrap();
    assert_eq!(upserted.len(), 1, "expected only t2 upserted: {dj}");
    assert_eq!(upserted[0]["id"], json!(t2.id));
    let deleted = dj["tasks"]["deleted"].as_array().unwrap();
    assert!(deleted.contains(&json!(t1.id)), "expected t1 tombstone: {dj}");
    assert!(dj.get("agents").is_none());
    assert!(dj.get("channels").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn delta_sync_tombstones_filter_by_cursor_and_project_in_sql() {
    use chrono::{Duration, Utc};
    use taskflow_toolbox::models::SyncTombstone;

    let app = TestApp::new().await;
    let (owner, project) = seed_project(&app).await;
    let _ = seed_member(project, owner.id, "owner").await;
    let (_, other_project) = seed_project(&app).await;

    let now = Utc::now();
    let cursor = now - Duration::seconds(30);

    // Before cursor (must be excluded).
    SyncTombstone::objects()
        .create(SyncTombstone {
            id: 0,
            project: ForeignKey::new(project),
            resource: "tasks".to_string(),
            entity_id: 1001,
            deleted_at: cursor - Duration::seconds(10),
        })
        .await
        .expect("create old tombstone");

    // Exactly at cursor (strictly `>` means excluded).
    SyncTombstone::objects()
        .create(SyncTombstone {
            id: 0,
            project: ForeignKey::new(project),
            resource: "tasks".to_string(),
            entity_id: 1002,
            deleted_at: cursor,
        })
        .await
        .expect("create boundary tombstone");

    // After cursor (included, plus duplicate to verify dedup).
    for entity_id in [2002, 2001, 2002] {
        SyncTombstone::objects()
            .create(SyncTombstone {
                id: 0,
                project: ForeignKey::new(project),
                resource: "tasks".to_string(),
                entity_id,
                deleted_at: cursor + Duration::seconds(5),
            })
            .await
            .expect("create new tombstone");
    }

    // Wrong project after cursor (excluded).
    SyncTombstone::objects()
        .create(SyncTombstone {
            id: 0,
            project: ForeignKey::new(other_project),
            resource: "tasks".to_string(),
            entity_id: 9999,
            deleted_at: cursor + Duration::seconds(5),
        })
        .await
        .expect("create other-project tombstone");

    let encoded_cursor = cursor.to_rfc3339().replace('+', "%2B").replace(':', "%3A");
    let res = app
        .get_as(
            owner.id,
            &format!("/api/taskflow/sync/{project}?updated_since={encoded_cursor}&resources=tasks"),
        )
        .await;
    assert_eq!(res.status(), 200, "{}", res.text());
    let body = res.json().await;
    assert_eq!(body["tasks"]["deleted"], json!([2001, 2002]));
}
