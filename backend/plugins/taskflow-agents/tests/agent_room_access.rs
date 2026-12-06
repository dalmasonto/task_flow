//! #1478: an agent sees only what is its own. What must hold:
//! - the public Project room is open to every agent of the project;
//! - any other room (the Design room, an ordinary project room) is not: it is
//!   neither listed nor readable, and an agent cannot post there;
//! - a message ADDRESSED to the agent in such a room makes that room appear
//!   (`member: false`) with only that message readable, nothing else in it;
//! - replying there makes the agent a member, and then it reads the whole room;
//! - another project's room stays closed whatever happens.

mod support;

use serde_json::{Value, json};
use support::{TestApp, make_active_project_member, seed_channel_of_kind, seed_project, seed_room};
use taskflow_agents::models::{TaskflowAgentChannel, TaskflowChannelKind, taskflow_agent_channel};

async fn mint_agent(app: &TestApp, project: i64, label: &str) -> (String, i64) {
    let human = app.create_user().await;
    make_active_project_member(project, human).await;
    let resp = app
        .post_as(human, "/api/taskflow/agents/link", json!({ "project": project, "display_name": label, "profile": label }))
        .await;
    let body = resp.json().await;
    (body["key"].as_str().unwrap().to_string(), body["agent_id"].as_i64().unwrap())
}

async fn person_send(app: &TestApp, user: i64, body: Value) -> i64 {
    let r = app.post_as(user, "/api/taskflow/agents/messages", body).await;
    assert!(r.status() == 200 || r.status() == 201, "{}", r.text());
    serde_json::from_str::<Value>(&r.text()).unwrap()["id"].as_i64().unwrap()
}

async fn channels(app: &TestApp, key: &str) -> Vec<Value> {
    app.get_as_agent(key, "/api/taskflow/agents/channels").await.json().await.as_array().unwrap().clone()
}

async fn read(app: &TestApp, key: &str, channel: i64) -> (u16, Vec<i64>) {
    let r = app.get_as_agent(key, &format!("/api/taskflow/agents/messages?channel={channel}")).await;
    let status = r.status();
    if status != 200 {
        return (status, vec![]);
    }
    let ids = r.json().await["messages"].as_array().unwrap().iter().map(|m| m["id"].as_i64().unwrap()).collect();
    (status, ids)
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_sees_its_rooms_and_what_is_addressed_to_it_nothing_else() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let (key, agent) = mint_agent(&app, project, "Builder").await;
    let person = app.create_user().await;
    make_active_project_member(project, person).await;

    let public = seed_channel_of_kind(project, TaskflowChannelKind::Project).await;
    // Minting created the project's real Design room; use that one.
    let design = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::PROJECT.eq(project) & taskflow_agent_channel::IS_DESIGN.eq(true))
        .first()
        .await
        .unwrap()
        .expect("the design room")
        .id;

    // Chatter in the design room, addressed to nobody.
    let chatter = person_send(&app, person, json!({ "channel": design, "body_markdown": "palette thoughts" })).await;

    let listed: Vec<i64> = channels(&app, &key).await.iter().map(|c| c["id"].as_i64().unwrap()).collect();
    assert!(listed.contains(&public), "the public room is open: {listed:?}");
    assert!(!listed.contains(&design), "the design room is not this agent's: {listed:?}");
    assert_eq!(read(&app, &key, design).await.0, 403, "and it cannot be read");
    let post = app
        .post_as_agent(&key, "/api/taskflow/agents/agent/messages", json!({ "channel": design, "body_markdown": "hi" }))
        .await;
    assert_eq!(post.status(), 403, "nor posted in");

    // Someone addresses it there.
    let ask = person_send(
        &app,
        person,
        json!({ "channel": design, "body_markdown": "Builder, can you check this?", "targets": [{ "kind": "agent", "id": agent }] }),
    )
    .await;
    let room = channels(&app, &key).await.into_iter().find(|c| c["id"] == design).expect("the room appears once addressed");
    assert_eq!(room["member"], false, "listed, but not as a member");
    let (status, ids) = read(&app, &key, design).await;
    assert_eq!(status, 200);
    assert_eq!(ids, vec![ask], "only the addressed message, never the chatter ({chatter})");

    // Replying makes it a member: the whole room is its own now.
    let reply = app
        .post_as_agent(&key, "/api/taskflow/agents/agent/messages", json!({ "channel": design, "body_markdown": "on it", "reply_to": ask }))
        .await;
    assert_eq!(reply.status(), 200, "{}", reply.text());
    let room = channels(&app, &key).await.into_iter().find(|c| c["id"] == design).unwrap();
    assert_eq!(room["member"], true);
    let (_, ids) = read(&app, &key, design).await;
    assert!(ids.contains(&chatter) && ids.contains(&ask), "a member reads the room: {ids:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn being_addressed_never_opens_another_projects_room() {
    let app = TestApp::new().await;
    let mine = seed_project().await;
    let theirs = seed_project().await;
    let (key, agent) = mint_agent(&app, mine, "Builder").await;
    let person = app.create_user().await;
    make_active_project_member(theirs, person).await;
    let room = seed_room(theirs, TaskflowChannelKind::Project, "Elsewhere", false, false).await;
    // A target naming this agent's id in another project's room.
    let _ = app
        .post_as(person, "/api/taskflow/agents/messages", json!({ "channel": room, "body_markdown": "x", "targets": [{ "kind": "agent", "id": agent }] }))
        .await;
    let listed: Vec<i64> = channels(&app, &key).await.iter().map(|c| c["id"].as_i64().unwrap()).collect();
    assert!(!listed.contains(&room));
    assert_eq!(read(&app, &key, room).await.0, 403);
}
