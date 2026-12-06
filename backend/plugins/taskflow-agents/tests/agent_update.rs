//! #1078 — link stores an agent's provider (the model VENDOR: anthropic,
//! openai, google, other) and model label. Editing them afterwards is
//! `agent_profile.rs` (labels) and `agent_scopes.rs` (permissions).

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

#[tokio::test]
async fn link_stores_provider_and_model() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let owner = app.create_user().await;
    make_project_member_with_role(project, owner, TaskflowProjectRole::Owner).await;

    let (agent, _) = link(&app, owner, project, "builder", json!({ "provider": "OpenAI", "model": "gpt-5" })).await;
    let row = app.agent(agent).await;
    assert_eq!(row.provider.as_deref(), Some("openai"), "canonicalised");
    assert_eq!(row.model.as_deref(), Some("gpt-5"));

    let resp = app
        .post_as(
            owner,
            "/api/taskflow/agents/link",
            json!({ "project": project, "display_name": "X", "profile": "x", "provider": "codex" }),
        )
        .await;
    assert_eq!(resp.status(), 400);
    assert_eq!(body_of(&resp).await["provider"], "codex", "the refusal names the value");
}
