//! #1497: approval gates. What must hold: an agent requests (one pending per
//! agent+action+target), only an owner/admin decides, an approved request is
//! spent exactly once by the gated handler, and a denied/absent approval
//! refuses the action with 409 `approval_required`.

mod support;

use serde_json::json;
use support::{TestApp, make_project_member_with_role, seed_project};
use taskflow_projects::models::TaskflowProjectRole;
use taskflow_tasks::models::{TaskflowTask, TaskflowTaskPriority, TaskflowTaskStatus};
use umbral::orm::ForeignKey;

async fn mint_agent(app: &TestApp, user: i64, project: i64, label: &str) -> (String, i64) {
    let resp = app
        .post_as(user, "/api/taskflow/agents/link", json!({ "project": project, "display_name": label, "profile": label }))
        .await;
    assert_eq!(resp.status(), 200, "{}", resp.text());
    let body = resp.json().await;
    (body["key"].as_str().unwrap().to_string(), body["agent_id"].as_i64().unwrap())
}

async fn user_with_role(app: &TestApp, project: i64, role: TaskflowProjectRole) -> i64 {
    let user = app.create_user().await;
    make_project_member_with_role(project, user, role).await;
    user
}

fn target(action: &str, target_ref: &str) -> serde_json::Value {
    json!({ "action": action, "target_ref": target_ref })
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_are_deduped_decided_by_owner_admins_and_single_use() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let owner = user_with_role(&app, project, TaskflowProjectRole::Owner).await;
    let dev = user_with_role(&app, project, TaskflowProjectRole::Developer).await;
    let (key, _agent) = mint_agent(&app, owner, project, "builder").await;
    let (_peer_key, peer) = mint_agent(&app, owner, project, "peer").await;

    // Request → 201 pending; the same request again returns the SAME row.
    let first = app.post_as_agent(&key, "/api/taskflow/agents/approvals", target("evidence.delete", "evidence:41")).await;
    assert_eq!(first.status(), 201, "{}", first.text());
    let first = first.json().await;
    assert_eq!(first["status"], json!("pending"));
    let again = app.post_as_agent(&key, "/api/taskflow/agents/approvals", target("evidence.delete", "evidence:41")).await;
    assert_eq!(again.status(), 200, "{}", again.text());
    assert_eq!(again.json().await["id"], first["id"], "a pending request is not duplicated");

    // Bad shapes are refused.
    let bad = app.post_as_agent(&key, "/api/taskflow/agents/approvals", target("  ", "evidence:41")).await;
    assert_eq!(bad.status(), 400);
    assert_eq!(bad.json().await["error"], json!("invalid_action"));

    // Only owner/admin decide: the developer can neither list nor decide.
    assert_eq!(app.get_as(dev, &format!("/api/taskflow/projects/{project}/approvals")).await.status(), 403);
    assert_eq!(
        app.post_as(dev, &format!("/api/taskflow/projects/{project}/approvals/{}/approve", first["id"]), json!({})).await.status(),
        403
    );

    // The owner lists pending, approves once; a second decision is a 409.
    let pending = app.get_as(owner, &format!("/api/taskflow/projects/{project}/approvals?status=pending")).await;
    assert_eq!(pending.status(), 200, "{}", pending.text());
    let pending = pending.json().await;
    assert_eq!(pending["results"].as_array().unwrap().len(), 1);
    assert_eq!(pending["results"][0]["agent_label"], json!("builder"));

    let approved = app.post_as(owner, &format!("/api/taskflow/projects/{project}/approvals/{}/approve", first["id"]), json!({})).await;
    assert_eq!(approved.status(), 200, "{}", approved.text());
    let approved = approved.json().await;
    assert_eq!(approved["status"], json!("approved"));
    assert_eq!(approved["decided_by"], json!(owner));
    assert_eq!(
        app.post_as(owner, &format!("/api/taskflow/projects/{project}/approvals/{}/deny", first["id"]), json!({})).await.status(),
        409
    );

    // The agent polls its own decisions; a peer sees none of them.
    let mine = app.get_as_agent(&key, "/api/taskflow/agents/approvals?status=approved").await;
    assert_eq!(mine.json().await["results"].as_array().unwrap().len(), 1);
    let theirs = app.get_as_agent(&_peer_key, "/api/taskflow/agents/approvals").await;
    assert_eq!(theirs.json().await["results"].as_array().unwrap().len(), 0);
    assert_eq!(app.get_as_agent(&key, "/api/taskflow/agents/approvals?status=bogus").await.status(), 400);

    // Deny path: after a denial the same action can be requested afresh
    // (dedupe only covers PENDING), under a new id.
    let del = app.post_as_agent(&key, "/api/taskflow/agents/approvals", target("agent.delete", &format!("agent:{peer}"))).await;
    assert_eq!(del.status(), 201, "{}", del.text());
    let del = del.json().await;
    let denied = app.post_as(owner, &format!("/api/taskflow/projects/{project}/approvals/{}/deny", del["id"]), json!({})).await;
    assert_eq!(denied.json().await["status"], json!("denied"));
    let fresh = app.post_as_agent(&key, "/api/taskflow/agents/approvals", target("agent.delete", &format!("agent:{peer}"))).await;
    assert_eq!(fresh.status(), 201, "{}", fresh.text());
    assert_ne!(fresh.json().await["id"], del["id"], "a denied request does not block re-requesting");
}

async fn seed_task(project: i64) -> i64 {
    TaskflowTask::objects()
        .create(TaskflowTask {
            id: 0, project: ForeignKey::new(project), title: "ship it".into(), description_markdown: None, notes_markdown: None,
            status: TaskflowTaskStatus::InProgress, priority: TaskflowTaskPriority::Normal, sort_order: 0, created_by: None, assigned_user: None,
            assigned_agent_id: None, review_gate: None, estimate_minutes: None, operator_user: None, operator_agent_id: None,
            created_by_agent_id: None, assignee_label: None, due_at: None, closed_at: None, github_issue_number: None,
            github_issue_url: None, github_repo: None, created_at: None, updated_at: None,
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
        })
        .await
        .unwrap()
        .id
}

#[tokio::test(flavor = "multi_thread")]
async fn evidence_withdrawal_needs_and_spends_an_approval() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let owner = user_with_role(&app, project, TaskflowProjectRole::Owner).await;
    let (key, _agent) = mint_agent(&app, owner, project, "author").await;
    let task = seed_task(project).await;
    let path = format!("/api/taskflow/tasks/{task}/agent/evidence");

    let ev = app.post_as_agent(&key, &path, json!({ "kind": "note", "label": "stale run" })).await;
    assert_eq!(ev.status(), 201, "{}", ev.text());
    let ev_id = ev.json().await["id"].as_i64().unwrap();
    let del_path = format!("/api/taskflow/agents/evidence/{ev_id}");

    // No approval yet: refused 409 naming the exact gate.
    let refused = app.delete_as_agent(&key, &del_path).await;
    assert_eq!(refused.status(), 409, "{}", refused.text());
    let refused = refused.json().await;
    assert_eq!(refused["error"], json!("approval_required"));
    assert_eq!(refused["action"], json!("evidence.delete"));
    assert_eq!(refused["target_ref"], json!(format!("evidence:{ev_id}")));

    // Request + approve, then the withdrawal goes through and the approval
    // reads consumed — spent by the handler, not reusable.
    let req = app.post_as_agent(&key, "/api/taskflow/agents/approvals", target("evidence.delete", &format!("evidence:{ev_id}"))).await;
    assert_eq!(req.status(), 201, "{}", req.text());
    let req_id = req.json().await["id"].as_i64().unwrap();
    assert_eq!(
        app.post_as(owner, &format!("/api/taskflow/projects/{project}/approvals/{req_id}/approve"), json!({})).await.status(),
        200
    );
    assert_eq!(app.delete_as_agent(&key, &del_path).await.status(), 204);

    let consumed = app.get_as_agent(&key, "/api/taskflow/agents/approvals?status=consumed").await;
    assert_eq!(consumed.json().await["results"].as_array().unwrap().len(), 1);

    // A fresh piece of evidence with a DENIED request stays put.
    let ev2 = app.post_as_agent(&key, &path, json!({ "kind": "note", "label": "keep me" })).await;
    assert_eq!(ev2.status(), 201, "{}", ev2.text());
    let ev2_id = ev2.json().await["id"].as_i64().unwrap();
    let req2 = app.post_as_agent(&key, "/api/taskflow/agents/approvals", target("evidence.delete", &format!("evidence:{ev2_id}"))).await;
    let req2_id = req2.json().await["id"].as_i64().unwrap();
    app.post_as(owner, &format!("/api/taskflow/projects/{project}/approvals/{req2_id}/deny"), json!({})).await;
    assert_eq!(app.delete_as_agent(&key, &format!("/api/taskflow/agents/evidence/{ev2_id}")).await.status(), 409);
    let list = app.get_as_agent(&key, &path).await.json().await;
    assert_eq!(list["evidence"].as_array().unwrap().len(), 1, "denied withdrawal keeps the evidence: {list}");
}
