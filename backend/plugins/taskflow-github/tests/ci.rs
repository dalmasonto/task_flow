//! #1128 slice A+B: branch/PR attach + the cached CI verdict.
//! What must hold:
//! 1. Linking a PR through the person endpoint stores it and refreshes the
//!    CI cache immediately through the OWNER token (scripted fake here).
//! 2. The sweep leaves fresh verdicts alone and re-checks stale ones.
//! 3. Bad branch / bad PR number / outsider are refused and write nothing.

mod support;

use serde_json::json;
use support::{TestApp, seed_member, seed_project_linked, seed_task};
use taskflow_github::api::PrChecks;
use taskflow_github::ci::sweep_once_with;
use taskflow_github::tokens::FakeTokenSource;
use taskflow_projects::models::TaskflowProjectRole;
use taskflow_tasks::models::{TaskflowTask, taskflow_task};

async fn load_task(id: i64) -> TaskflowTask {
    TaskflowTask::objects()
        .filter(taskflow_task::ID.eq(id))
        .first()
        .await
        .unwrap()
        .expect("task exists")
}

fn script_failing(app: &TestApp) {
    *app.fake_api().pr_checks_result.lock().unwrap() = Some(PrChecks {
        state: "failing".into(),
        url: "https://github.com/acme/widgets/pull/7".into(),
        failing: vec!["lint".into(), "test".into()],
        pending: vec![],
    });
}

#[tokio::test(flavor = "multi_thread")]
async fn linking_a_pr_caches_the_ci_verdict_from_the_owner_token() {
    let app = TestApp::with_owner_token("owner-tok").await;
    let owner = app.owner_user();
    let project = seed_project_linked(owner.id, "acme/widgets").await;
    seed_member(project, owner.id, TaskflowProjectRole::Owner).await;
    let task = seed_task(project, "Ship it").await;
    script_failing(&app);

    let res = app
        .post_body_as(
            owner.id,
            &format!("/api/taskflow/github/projects/{project}/tasks/{task}/pull-request"),
            json!({ "pr_number": 7 }),
        )
        .await;
    assert_eq!(res.status(), 200, "{}", res.text());
    let body = res.json();
    assert_eq!(body["github_pr_number"], json!(7));
    assert_eq!(body["ci_state"], json!("failing"), "body: {body}");
    assert_eq!(body["ci_failing_json"], json!("[\"lint\",\"test\"]"));
    assert_eq!(body["github_pr_url"], json!("https://github.com/acme/widgets/pull/7"));

    let calls = app.fake_api().pr_checks_calls.lock().unwrap().clone();
    assert_eq!(calls, vec![("owner-tok".into(), "acme/widgets".into(), "7".into())], "owner token, linked repo, PR ref");

    // The sweep leaves the fresh verdict alone…
    let api = app.fake_api();
    let tokens = FakeTokenSource::new().with(owner.id, "owner-tok");
    assert_eq!(sweep_once_with(api, &tokens, chrono::Utc::now()).await, 0, "fresh cache is not re-checked");

    // …and re-checks once it goes stale.
    let mut values = serde_json::Map::new();
    values.insert("ci_checked_at".into(), json!(chrono::Utc::now() - chrono::Duration::minutes(10)));
    TaskflowTask::objects().filter(taskflow_task::ID.eq(task)).update_values(values).await.unwrap();
    assert_eq!(sweep_once_with(api, &tokens, chrono::Utc::now()).await, 1, "stale cache is refreshed");
    assert_eq!(load_task(task).await.ci_state.as_deref(), Some("failing"));
}

#[tokio::test(flavor = "multi_thread")]
async fn link_validation_refuses_and_writes_nothing() {
    let app = TestApp::with_owner_token("owner-tok").await;
    let owner = app.owner_user();
    let project = seed_project_linked(owner.id, "acme/widgets").await;
    seed_member(project, owner.id, TaskflowProjectRole::Owner).await;
    let task = seed_task(project, "Ship it").await;
    let path = format!("/api/taskflow/github/projects/{project}/tasks/{task}/pull-request");

    let bad_branch = app.post_body_as(owner.id, &path, json!({ "branch": "bad branch!" })).await;
    assert_eq!(bad_branch.status(), 400, "{}", bad_branch.text());
    let bad_pr = app.post_body_as(owner.id, &path, json!({ "pr_number": 0 })).await;
    assert_eq!(bad_pr.status(), 400, "{}", bad_pr.text());

    let outsider = app.create_user().await;
    let refused = app.post_body_as(outsider.id, &path, json!({ "pr_number": 7 })).await;
    assert_eq!(refused.status(), 404, "{}", refused.text());

    let stored = load_task(task).await;
    assert_eq!(stored.github_branch, None);
    assert_eq!(stored.github_pr_number, None);
    assert_eq!(stored.ci_state, None);
}

// #1128 slice C: the owner/admin toggle for the approval gate.
#[tokio::test(flavor = "multi_thread")]
async fn block_failing_ci_toggle_is_owner_admin_only() {
    let app = TestApp::with_owner_token("owner-tok").await;
    let owner = app.owner_user();
    let project = seed_project_linked(owner.id, "acme/widgets").await;
    seed_member(project, owner.id, TaskflowProjectRole::Owner).await;
    let path = format!("/api/taskflow/github/projects/{project}/block-failing-ci");

    let on = app.post_body_as(owner.id, &path, json!({ "enabled": true })).await;
    assert_eq!(on.status(), 200, "{}", on.text());
    assert_eq!(on.json()["block_on_failing_ci"], json!(true));

    let member = app.create_user().await;
    seed_member(project, member.id, TaskflowProjectRole::Developer).await;
    let denied = app.post_body_as(member.id, &path, json!({ "enabled": false })).await;
    assert_eq!(denied.status(), 403, "{}", denied.text());

    let status = app.get_as(owner.id, &format!("/api/taskflow/github/projects/{project}/status")).await;
    assert_eq!(status.json()["block_on_failing_ci"], json!(true), "the toggle persisted and rides the status read");
}
