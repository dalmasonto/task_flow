//! #1129: the checked relation create — `POST /api/taskflow/tasks/{task}/relations`.
//! What must hold:
//! 1. A `blocks` edge that would close a cycle is a 400 and writes nothing;
//!    acyclic chains and non-`blocks` kinds are unaffected by the guard.
//! 2. The same (source, target, kind) twice is a 409, a self-link 400, the
//!    link must involve the path task, and both ends must be in its project.
//! 3. An outsider (or a missing task) gets 404 and nothing is written.

mod support;

use serde_json::json;
use support::{TestApp, seed_active_member, seed_project, seed_task};
use taskflow_tasks::models::{TaskflowTaskRelation, taskflow_task_relation};

async fn rows(project: i64) -> Vec<TaskflowTaskRelation> {
    TaskflowTaskRelation::objects()
        .filter(taskflow_task_relation::PROJECT.eq(project))
        .fetch()
        .await
        .unwrap()
}

async fn link(app: &TestApp, me: i64, path_task: i64, source: i64, target: i64, kind: &str) -> u16 {
    app.post_as(
        me,
        &format!("/api/taskflow/tasks/{path_task}/relations"),
        json!({ "source_task": source, "target_task": target, "kind": kind }),
    )
    .await
    .status()
}

#[tokio::test]
async fn blocks_cycles_are_refused_and_nothing_is_written() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let a = seed_task(project).await;
    let b = seed_task(project).await;
    let c = seed_task(project).await;
    let me = app.create_user().await;
    seed_active_member(project, me).await;

    // A blocks B, B blocks C — a chain, fine.
    assert_eq!(link(&app, me, a, a, b, "blocks").await, 201);
    assert_eq!(link(&app, me, b, b, c, "blocks").await, 201);
    // C blocks A would close the loop.
    let cycle = app
        .post_as(me, &format!("/api/taskflow/tasks/{c}/relations"), json!({ "source_task": c, "target_task": a, "kind": "blocks" }))
        .await;
    assert_eq!(cycle.status(), 400, "{}", cycle.text());
    assert_eq!(cycle.json().await["error"], json!("cycle"));
    assert_eq!(rows(project).await.len(), 2, "the refused edge was not written");

    // The guard is for `blocks` only: a related_to back-edge is not a cycle.
    assert_eq!(link(&app, me, a, a, b, "related_to").await, 201);
    assert_eq!(link(&app, me, b, b, a, "related_to").await, 201);
}

#[tokio::test]
async fn duplicates_self_links_and_scope_are_refused() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let elsewhere = seed_project().await;
    let a = seed_task(project).await;
    let b = seed_task(project).await;
    let foreign = seed_task(elsewhere).await;
    let me = app.create_user().await;
    seed_active_member(project, me).await;

    assert_eq!(link(&app, me, a, a, b, "blocks").await, 201);
    assert_eq!(link(&app, me, a, a, b, "blocks").await, 409, "the same triple twice");
    assert_eq!(link(&app, me, a, a, a, "blocks").await, 400, "a task cannot block itself");
    assert_eq!(link(&app, me, a, a, b, "nonsense").await, 400, "unknown kind");
    assert_eq!(link(&app, me, a, a, foreign, "related_to").await, 404, "the far end must be in this project");
    assert_eq!(rows(project).await.len(), 1, "only the first link landed");
    assert!(rows(elsewhere).await.is_empty());
}

#[tokio::test]
async fn outsiders_get_404_and_write_nothing() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let a = seed_task(project).await;
    let b = seed_task(project).await;
    let outsider = app.create_user().await;

    assert_eq!(link(&app, outsider, a, a, b, "blocks").await, 404);
    let me = app.create_user().await;
    seed_active_member(project, me).await;
    assert_eq!(link(&app, me, 999999999, a, b, "blocks").await, 404, "a missing path task");
    assert!(rows(project).await.is_empty());
}
