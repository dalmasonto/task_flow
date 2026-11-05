//! #1078 — `PATCH /api/taskflow/agents/{agent}`: edit an agent after linking
//! it, without minting a new key.
//!
//! Labels (name, provider, model) follow the delete/instructions rule: owner,
//! admin, or the human who linked it. Permissions follow the MINT rule: owner or
//! admin only, so a linker cannot widen their own agent's key. A permission
//! change lands on the agent's LIVE key and takes effect on its next call.

use serde_json::{Value, json};

mod support;
use support::{TestApp, TestResponse, make_project_member_with_role, seed_project};
use taskflow_projects::models::TaskflowProjectRole;

async fn body_of(resp: &TestResponse) -> Value {
    serde_json::from_str(&resp.text()).unwrap_or(Value::Null)
}

/// Link an agent as `user` and return `(agent_id, raw_key)`.
async fn link(app: &TestApp, user: i64, project: i64, profile: &str, extra: Value) -> (i64, String) {
    let mut body = json!({
        "project": project,
        "display_name": format!("Agent {profile}"),
        "profile": profile,
    });
    if let (Some(dst), Some(src)) = (body.as_object_mut(), extra.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    let resp = app.post_as(user, "/api/taskflow/agents/link", body).await;
    let body = body_of(&resp).await;
    assert_eq!(resp.status(), 200, "link failed: {body}");
    (
        body["agent_id"].as_i64().expect("agent id"),
        body["key"].as_str().expect("key").to_string(),
    )
}

async fn caps_of(app: &TestApp, key: &str) -> Vec<String> {
    let who = app.get_as_agent(key, "/api/taskflow/agents/whoami").await.json().await;
    who["capabilities"]
        .as_array()
        .expect("capabilities")
        .iter()
        .map(|c| c.as_str().unwrap().to_string())
        .collect()
}

fn path(agent: i64) -> String {
    format!("/api/taskflow/agents/{agent}")
}

#[tokio::test]
async fn link_stores_provider_and_model() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let owner = app.create_user().await;
    make_project_member_with_role(project, owner, TaskflowProjectRole::Owner).await;

    let (agent, _) = link(&app, owner, project, "builder", json!({ "provider": "Codex", "model": "gpt-5" })).await;
    let row = app.agent(agent).await;
    assert_eq!(row.provider.as_deref(), Some("codex"), "canonicalised");
    assert_eq!(row.model.as_deref(), Some("gpt-5"));

    let resp = app
        .post_as(
            owner,
            "/api/taskflow/agents/link",
            json!({ "project": project, "display_name": "X", "profile": "x", "provider": "cursor" }),
        )
        .await;
    assert_eq!(resp.status(), 400);
    assert_eq!(body_of(&resp).await["provider"], "cursor", "the refusal names the value");
}

#[tokio::test]
async fn owner_edits_labels_and_permissions_on_the_live_key() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let owner = app.create_user().await;
    make_project_member_with_role(project, owner, TaskflowProjectRole::Owner).await;
    let (agent, key) = link(&app, owner, project, "main", json!({})).await;
    assert!(caps_of(&app, &key).await.contains(&"design:write".to_string()));

    let resp = app
        .patch_as(
            owner,
            &path(agent),
            json!({
                "display_name": "  Claude (builder) ",
                "provider": "claude-code",
                "model": "opus-5.5",
                "denied_scopes": ["design:write"],
                "scopes": ["agents:manage"],
            }),
        )
        .await;
    let body = body_of(&resp).await;
    assert_eq!(resp.status(), 200, "{body}");
    assert_eq!(body["agent"]["display_name"], "Claude (builder)");
    assert_eq!(body["agent"]["provider"], "claude-code");
    assert_eq!(body["denied_scopes"], json!(["design:write"]));

    // The SAME key, no re-mint: the new policy applies on its next call.
    let caps = caps_of(&app, &key).await;
    assert!(!caps.contains(&"design:write".to_string()), "{caps:?}");
    assert!(caps.contains(&"agents:manage".to_string()), "{caps:?}");

    // Clearing: empty lists restore the defaults; "" clears a label.
    let resp = app
        .patch_as(owner, &path(agent), json!({ "denied_scopes": [], "scopes": [], "model": "" }))
        .await;
    assert_eq!(resp.status(), 200);
    let caps = caps_of(&app, &key).await;
    assert!(caps.contains(&"design:write".to_string()));
    assert!(!caps.contains(&"agents:manage".to_string()));
    let row = app.agent(agent).await;
    assert_eq!(row.model, None);
    assert_eq!(row.provider.as_deref(), Some("claude-code"), "absent key = untouched");
}

#[tokio::test]
async fn the_linker_may_relabel_but_not_change_permissions() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let dev = app.create_user().await;
    make_project_member_with_role(project, dev, TaskflowProjectRole::Developer).await;
    let (agent, key) = link(&app, dev, project, "mine", json!({})).await;

    let resp = app.patch_as(dev, &path(agent), json!({ "provider": "gemini" })).await;
    assert_eq!(resp.status(), 200, "the linker may relabel");

    for body in [json!({ "scopes": ["agents:manage"] }), json!({ "denied_scopes": ["chat:send"] })] {
        let resp = app.patch_as(dev, &path(agent), body.clone()).await;
        assert_eq!(resp.status(), 403, "{body}");
    }
    // A refused permission change writes nothing — not even the label beside it.
    let resp = app
        .patch_as(dev, &path(agent), json!({ "provider": "codex", "scopes": ["agents:manage"] }))
        .await;
    assert_eq!(resp.status(), 403);
    assert_eq!(app.agent(agent).await.provider.as_deref(), Some("gemini"));
    assert!(!caps_of(&app, &key).await.contains(&"agents:manage".to_string()));
}

#[tokio::test]
async fn strangers_and_other_members_are_refused() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let owner = app.create_user().await;
    make_project_member_with_role(project, owner, TaskflowProjectRole::Owner).await;
    let (agent, _) = link(&app, owner, project, "main", json!({})).await;

    let dev = app.create_user().await;
    make_project_member_with_role(project, dev, TaskflowProjectRole::Developer).await;
    assert_eq!(app.patch_as(dev, &path(agent), json!({ "display_name": "Mine now" })).await.status(), 403);

    let stranger = app.create_user().await;
    assert_eq!(app.patch_as(stranger, &path(agent), json!({ "display_name": "x" })).await.status(), 404);
    assert_eq!(app.agent(agent).await.display_name, "Agent main");
}

#[tokio::test]
async fn invalid_values_are_400s_that_name_them() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let owner = app.create_user().await;
    make_project_member_with_role(project, owner, TaskflowProjectRole::Owner).await;
    let (agent, _) = link(&app, owner, project, "main", json!({})).await;

    let cases = [
        (json!({ "scopes": ["root"] }), "scope", "root"),
        (json!({ "denied_scopes": ["agents:manage"] }), "capability", "agents:manage"),
        (json!({ "provider": "cursor" }), "provider", "cursor"),
    ];
    for (body, field, value) in cases {
        let resp = app.patch_as(owner, &path(agent), body.clone()).await;
        assert_eq!(resp.status(), 400, "{body}");
        assert_eq!(body_of(&resp).await[field], value, "{body}");
    }
    assert_eq!(app.patch_as(owner, &path(agent), json!({ "display_name": "  " })).await.status(), 400);
}
