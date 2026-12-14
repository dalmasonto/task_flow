//! #1478: agents open rooms themselves. What must hold:
//! - an agent creates a room with other agents and people; it is an ordinary
//!   project room, so every PERSON on the project can read it and step in;
//! - only its members' agents see it (another agent of the project does not);
//! - a retry with the same title returns the same room, not a second one;
//! - members resolve in the caller's project only; a member adds more people,
//!   a non-member cannot.

mod support;

use serde_json::{Value, json};
use support::{TestApp, make_active_project_member, make_project_member_with_role, seed_project};
use taskflow_projects::models::TaskflowProjectRole;

const CREATE: &str = "/api/taskflow/agents/agent/channels";
const DIRECT: &str = "/api/taskflow/agents/agent/channels/direct";

async fn mint_agent(app: &TestApp, project: i64, label: &str) -> (String, i64) {
    let human = app.create_user().await;
    make_active_project_member(project, human).await;
    let resp = app
        .post_as(human, "/api/taskflow/agents/link", json!({ "project": project, "display_name": label, "profile": label }))
        .await;
    let body = resp.json().await;
    (body["key"].as_str().unwrap().to_string(), body["agent_id"].as_i64().unwrap())
}

async fn listed(app: &TestApp, key: &str) -> Vec<i64> {
    app.get_as_agent(key, "/api/taskflow/agents/channels")
        .await
        .json()
        .await
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_i64().unwrap())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn agents_open_a_room_people_see_it_outsiders_do_not() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let (builder, _) = mint_agent(&app, project, "Builder").await;
    let (reviewer_key, reviewer) = mint_agent(&app, project, "Reviewer").await;
    let (outsider, _) = mint_agent(&app, project, "Outsider").await;
    let person = app.create_user().await;
    make_active_project_member(project, person).await;

    let resp = app
        .post_as_agent(
            &builder,
            CREATE,
            json!({ "title": "Feature X", "topic": "How we build X", "members": [{ "kind": "agent", "id": reviewer }] }),
        )
        .await;
    assert_eq!(resp.status(), 201, "{}", resp.text());
    let room: Value = serde_json::from_str(&resp.text()).unwrap();
    let id = room["id"].as_i64().unwrap();
    assert_eq!(room["kind"], "project");
    assert_eq!(room["is_public"], false);
    assert_eq!(room["members"].as_array().unwrap().len(), 2, "the creator and the reviewer");

    // The two agents talk.
    let said = app
        .post_as_agent(&reviewer_key, "/api/taskflow/agents/agent/messages", json!({ "channel": id, "body_markdown": "I'll review X" }))
        .await;
    assert_eq!(said.status(), 200, "{}", said.text());
    assert!(listed(&app, &builder).await.contains(&id));
    assert!(listed(&app, &reviewer_key).await.contains(&id));
    assert!(!listed(&app, &outsider).await.contains(&id), "an agent not in the room never sees it");

    // A person on the project reads it and can step in, without being added.
    let summary = app.get_as(person, &format!("/api/taskflow/projects/{project}/channels/summary")).await;
    assert_eq!(summary.status(), 200, "{}", summary.text());
    assert!(summary.text().contains(&format!("\"id\":{id}")) || summary.text().contains(&format!("\"channel\":{id}")), "people see agent-to-agent rooms: {}", summary.text());
    let stepped_in = app
        .post_as(person, "/api/taskflow/agents/messages", json!({ "channel": id, "body_markdown": "X is already done in #12" }))
        .await;
    assert!(stepped_in.status() == 200 || stepped_in.status() == 201, "{}", stepped_in.text());

    // A retry is the same room.
    let again = app.post_as_agent(&builder, CREATE, json!({ "title": "feature x" })).await;
    assert_eq!(again.status(), 200);
    assert_eq!(serde_json::from_str::<Value>(&again.text()).unwrap()["id"], json!(id));
}

#[tokio::test(flavor = "multi_thread")]
async fn members_resolve_in_the_callers_project_and_members_add_members() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let elsewhere = seed_project().await;
    let (builder, _) = mint_agent(&app, project, "Builder").await;
    let (later_key, later) = mint_agent(&app, project, "Later").await;
    let (_, foreign) = mint_agent(&app, elsewhere, "Foreign").await;
    let stranger = app.create_user().await;

    let bad = app.post_as_agent(&builder, CREATE, json!({ "title": "X", "members": [{ "kind": "agent", "id": foreign }] })).await;
    assert_eq!(bad.status(), 400, "another project's agent is not a member here");
    let bad = app.post_as_agent(&builder, CREATE, json!({ "title": "X", "members": [{ "kind": "user", "id": stranger }] })).await;
    assert_eq!(bad.status(), 400, "nor is someone off the project");
    let bad = app.post_as_agent(&builder, CREATE, json!({ "title": "   " })).await;
    assert_eq!(bad.status(), 400);

    let room = app.post_as_agent(&builder, CREATE, json!({ "title": "Solo" })).await;
    let id = serde_json::from_str::<Value>(&room.text()).unwrap()["id"].as_i64().unwrap();
    let members = format!("/api/taskflow/agents/agent/channels/{id}/members");

    // `later` is not in the room: it cannot add itself or anyone.
    let refused = app.post_as_agent(&later_key, &members, json!({ "kind": "agent", "id": later })).await;
    assert_eq!(refused.status(), 403);

    let added = app.post_as_agent(&builder, &members, json!({ "kind": "agent", "id": later })).await;
    assert_eq!(added.status(), 201, "{}", added.text());
    let again = app.post_as_agent(&builder, &members, json!({ "kind": "agent", "id": later })).await;
    assert_eq!(again.status(), 200, "adding twice is a no-op");
    assert!(listed(&app, &later_key).await.contains(&id), "and now it sees the room");
}

// #721/#804: an agent DMs any person or agent in its project with no
// pre-existing channel; the pair shares ONE thread either direction, a third
// agent never sees it, cross-project/off-project/self are 400s, and denying
// chat:send switches DM initiation off.
#[tokio::test(flavor = "multi_thread")]
async fn agents_dm_anyone_in_their_project() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let elsewhere = seed_project().await;
    let (builder, builder_id) = mint_agent(&app, project, "Builder").await;
    let (reviewer_key, reviewer) = mint_agent(&app, project, "Reviewer").await;
    let (outsider, _) = mint_agent(&app, project, "Outsider").await;
    let (_, foreign) = mint_agent(&app, elsewhere, "Foreign").await;
    let person = app.create_user().await;
    let person_name = make_active_project_member(project, person).await;
    let stranger = app.create_user().await;

    // Agent → person: minted, titled for the recipient, exactly two seated.
    let dm = app
        .post_as_agent(&builder, DIRECT, json!({ "recipient": { "kind": "user", "id": person } }))
        .await;
    assert_eq!(dm.status(), 201, "{}", dm.text());
    let dm: Value = serde_json::from_str(&dm.text()).unwrap();
    let dm_id = dm["id"].as_i64().unwrap();
    assert_eq!(dm["kind"], "direct");
    assert_eq!(dm["title"], json!(person_name));
    assert_eq!(dm["members"].as_array().unwrap().len(), 2, "caller + recipient only");

    // The caller can post in it, and a repeat returns the same thread.
    let said = app
        .post_as_agent(&builder, "/api/taskflow/agents/agent/messages", json!({ "channel": dm_id, "body_markdown": "hi, privately" }))
        .await;
    assert_eq!(said.status(), 200, "{}", said.text());
    let again = app
        .post_as_agent(&builder, DIRECT, json!({ "recipient": { "kind": "user", "id": person } }))
        .await;
    assert_eq!(again.status(), 200, "{}", again.text());
    assert_eq!(serde_json::from_str::<Value>(&again.text()).unwrap()["id"], json!(dm_id), "one thread per pair");

    // Agent → agent, both directions share the thread.
    let to_reviewer = app
        .post_as_agent(&builder, DIRECT, json!({ "recipient": { "kind": "agent", "id": reviewer } }))
        .await;
    assert_eq!(to_reviewer.status(), 201, "{}", to_reviewer.text());
    let pair: Value = serde_json::from_str(&to_reviewer.text()).unwrap();
    assert_eq!(pair["title"], json!("Builder <> Reviewer"), "an agent-to-agent DM names both agents");
    let pair_id = pair["id"].as_i64().unwrap();
    let reverse = app
        .post_as_agent(&reviewer_key, DIRECT, json!({ "recipient": { "kind": "agent", "id": builder_id } }))
        .await;
    assert_eq!(reverse.status(), 200, "{}", reverse.text());
    assert_eq!(serde_json::from_str::<Value>(&reverse.text()).unwrap()["id"], json!(pair_id), "either direction, one thread");
    let reply = app
        .post_as_agent(&reviewer_key, "/api/taskflow/agents/agent/messages", json!({ "channel": pair_id, "body_markdown": "got it" }))
        .await;
    assert_eq!(reply.status(), 200, "{}", reply.text());

    // A third agent sees neither DM.
    let outsider_sees = listed(&app, &outsider).await;
    assert!(!outsider_sees.contains(&dm_id) && !outsider_sees.contains(&pair_id), "DMs are need-to-know");

    // Cross-project, off-project, and self are clean 400s.
    for (label, recipient) in [
        ("foreign agent", json!({ "kind": "agent", "id": foreign })),
        ("off-project person", json!({ "kind": "user", "id": stranger })),
        ("yourself", json!({ "kind": "agent", "id": builder_id })),
    ] {
        let bad = app.post_as_agent(&builder, DIRECT, json!({ "recipient": recipient })).await;
        assert_eq!(bad.status(), 400, "{label} must be rejected: {}", bad.text());
    }

    // Denying chat:send switches DM initiation off with the structured refusal.
    // (Minting WITH denials is an owner act — a plain member's link is refused.)
    let muted_human = app.create_user().await;
    make_project_member_with_role(project, muted_human, TaskflowProjectRole::Owner).await;
    let link = app
        .post_as(
            muted_human,
            "/api/taskflow/agents/link",
            json!({ "project": project, "display_name": "Muted", "profile": "muted", "denied_scopes": ["chat:send"] }),
        )
        .await;
    assert_eq!(link.status(), 200, "{}", link.text());
    let muted_key = serde_json::from_str::<Value>(&link.text()).unwrap()["key"].as_str().unwrap().to_string();
    let denied = app
        .post_as_agent(&muted_key, DIRECT, json!({ "recipient": { "kind": "agent", "id": reviewer } }))
        .await;
    assert_eq!(denied.status(), 403, "{}", denied.text());
    assert_eq!(serde_json::from_str::<Value>(&denied.text()).unwrap()["capability"], json!("chat:send"));
}
