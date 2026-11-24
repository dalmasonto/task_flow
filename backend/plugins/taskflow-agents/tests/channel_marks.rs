//! A person's own channel mark (favorite | archived). What must hold:
//! 1. Setting shows in MY summary as `my_mark`; another member sees null.
//! 2. Setting again replaces; DELETE clears.
//! 3. A bad mark is 400; a room I can't see is 404.

mod support;

use serde_json::json;
use support::{TestApp, make_active_project_member, seed_channel_of_kind, seed_project};
use taskflow_agents::models::TaskflowChannelKind;

#[tokio::test(flavor = "multi_thread")]
async fn marks_are_personal_and_replace() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let room = seed_channel_of_kind(project, TaskflowChannelKind::Project).await;
    let group = seed_channel_of_kind(project, TaskflowChannelKind::Group).await;
    let me = app.create_user().await;
    let other = app.create_user().await;
    make_active_project_member(project, me).await;
    make_active_project_member(project, other).await;
    let url = format!("/api/taskflow/channels/{room}/mark");
    let summary = format!("/api/taskflow/projects/{project}/channels/summary");
    let mark_of = |list: serde_json::Value, ch: i64| list.as_array().unwrap().iter().find(|r| r["channel"] == ch).unwrap()["my_mark"].clone();

    let r = app.put_as(me, &url, json!({ "mark": "favorite" })).await;
    assert_eq!(r.status(), 200, "{}", r.text());
    assert_eq!(mark_of(app.get_as(me, &summary).await.json().await, room), "favorite");
    assert!(mark_of(app.get_as(other, &summary).await.json().await, room).is_null(), "marks are personal");

    assert_eq!(app.put_as(me, &url, json!({ "mark": "archived" })).await.status(), 200);
    assert_eq!(mark_of(app.get_as(me, &summary).await.json().await, room), "archived");

    assert_eq!(app.delete_as(me, &url).await.status(), 200);
    assert!(mark_of(app.get_as(me, &summary).await.json().await, room).is_null());

    assert_eq!(app.put_as(me, &url, json!({ "mark": "muted" })).await.status(), 400);
    // A private group off my roster.
    assert_eq!(app.put_as(me, &format!("/api/taskflow/channels/{group}/mark"), json!({ "mark": "favorite" })).await.status(), 404);
}
