//! #1475: workflow definitions + per-task step tracking.
//! 1. Definitions validate (steps present, unique keys, sane shapes).
//! 2. Assign defaults to the first step; advance walks steps and clears
//!    the workflow past the last one.
//! 3. A steps edit that would strand a task on a removed step is a 409.
//! 4. Outsiders get 404 everywhere.

mod support;

use serde_json::json;
use support::{TestApp, load_task, seed_active_member, seed_project, seed_task};

fn steps() -> serde_json::Value {
    json!([
    { "key": "design", "title": "Design" },
    { "key": "build", "title": "Build", "detail": "Ship it behind a flag" },
    { "key": "verify", "title": "Verify" },
    ])
}

#[tokio::test(flavor = "multi_thread")]
async fn assign_and_advance_through_steps() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    seed_active_member(project, user).await;
    let task = seed_task(project).await;

    let created = app
        .post_as(user, &format!("/api/taskflow/projects/{project}/workflows"), json!({ "name": "Feature build", "steps": steps() }))
        .await;
    assert_eq!(created.status(), 201, "{}", created.text());
    let workflow = created.json().await["id"].as_i64().unwrap();

    // Duplicate name is a 409; a duplicate step key is a 400.
    let dup = app
        .post_as(user, &format!("/api/taskflow/projects/{project}/workflows"), json!({ "name": "Feature build", "steps": steps() }))
        .await;
    assert_eq!(dup.status(), 409, "{}", dup.text());
    let bad_steps = app
        .post_as(
            user,
            &format!("/api/taskflow/projects/{project}/workflows"),
            json!({ "name": "Broken", "steps": [{ "key": "a", "title": "A" }, { "key": "a", "title": "Again" }] }),
        )
        .await;
    assert_eq!(bad_steps.status(), 400, "{}", bad_steps.text());

    let assigned = app
        .post_as(user, &format!("/api/taskflow/tasks/{task}/workflow"), json!({ "workflow_id": workflow }))
        .await;
    assert_eq!(assigned.status(), 200, "{}", assigned.text());
    assert_eq!(assigned.json().await["workflow_step"], json!("design"), "defaults to the first step");

    for expected in ["build", "verify"] {
        let advanced = app
            .post_as(user, &format!("/api/taskflow/tasks/{task}/workflow/advance"), json!({}))
            .await;
        assert_eq!(advanced.status(), 200, "{}", advanced.text());
        assert_eq!(advanced.json().await["workflow_step"], json!(expected));
    }
    // Past the last step the workflow completes and clears.
    let done = app
        .post_as(user, &format!("/api/taskflow/tasks/{task}/workflow/advance"), json!({}))
        .await;
    assert_eq!(done.status(), 200, "{}", done.text());
    let done = done.json().await;
    assert_eq!(done["workflow"], serde_json::Value::Null);
    assert_eq!(done["workflow_step"], serde_json::Value::Null);

    // Advancing an unassigned task is a named 400.
    let bare = seed_task(project).await;
    let refused = app
        .post_as(user, &format!("/api/taskflow/tasks/{bare}/workflow/advance"), json!({}))
        .await;
    assert_eq!(refused.status(), 400, "{}", refused.text());
}

#[tokio::test(flavor = "multi_thread")]
async fn reshaping_steps_cannot_strand_a_task() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    seed_active_member(project, user).await;
    let task = seed_task(project).await;
    let workflow = app
        .post_as(user, &format!("/api/taskflow/projects/{project}/workflows"), json!({ "name": "W", "steps": steps() }))
        .await
        .json().await["id"]
        .as_i64()
        .unwrap();
    app.post_as(user, &format!("/api/taskflow/tasks/{task}/workflow"), json!({ "workflow_id": workflow, "step_key": "build" }))
        .await;

    let stranded = app
        .patch_as(
            user,
            &format!("/api/taskflow/projects/{project}/workflows/{workflow}"),
            json!({ "steps": [{ "key": "design", "title": "Design" }, { "key": "verify", "title": "Verify" }] }),
        )
        .await;
    assert_eq!(stranded.status(), 409, "{}", stranded.text());
    assert_eq!(load_task(task).await.workflow_step.as_deref(), Some("build"), "the task kept its step");
}

#[tokio::test(flavor = "multi_thread")]
async fn outsiders_get_404_everywhere() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let member = app.create_user().await;
    seed_active_member(project, member).await;
    let task = seed_task(project).await;
    let workflow = app
        .post_as(member, &format!("/api/taskflow/projects/{project}/workflows"), json!({ "name": "W", "steps": steps() }))
        .await
        .json().await["id"]
        .as_i64()
        .unwrap();

    let outsider = app.create_user().await;
    assert_eq!(app.get_as(outsider, &format!("/api/taskflow/projects/{project}/workflows")).await.status(), 404);
    assert_eq!(
        app.post_as(outsider, &format!("/api/taskflow/tasks/{task}/workflow"), json!({ "workflow_id": workflow })).await.status(),
        404
    );
}
