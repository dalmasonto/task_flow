//! Reopening a prompt a person dismissed, so a question cleared by mistake
//! is not lost (and one the agent cleared itself never comes back).

mod support;

use serde_json::json;
use support::{TestApp, make_active_project_member, seed_project};

async fn mint(app: &TestApp, user: i64, project: i64, display: &str) -> (i64, String) {
    let resp = app
        .post_as(
            user,
            "/api/taskflow/agents/link",
            json!({ "project": project, "display_name": display, "profile": display }),
        )
        .await;
    assert_eq!(resp.status(), 200, "mint failed");
    let b = resp.json().await;
    (
        b["agent_id"].as_i64().expect("agent_id"),
        b["key"].as_str().expect("key").to_string(),
    )
}

/// Unique per call: a session is keyed by `session_identifier` and every test in
/// this binary shares one database, so a fixed id collides with a 409.
static NEXT_SESSION: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

async fn register_session(app: &TestApp, key: &str) -> i64 {
    let n = NEXT_SESSION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let resp = app
        .post_as_agent(
            key,
            "/api/taskflow/agents/sessions",
            json!({ "session_identifier": format!("reopen:pane:{n}"), "host": "t", "pid": 1, "cwd": "/tmp" }),
        )
        .await;
    assert_eq!(resp.status(), 200, "register failed");
    resp.json().await["id"].as_i64().expect("session id")
}

async fn report(app: &TestApp, key: &str, session: i64) -> i64 {
    let resp = app
        .post_as_agent(
            key,
            &format!("/api/taskflow/agents/sessions/{session}/prompt"),
            json!({
                "question": "Colour?",
                "options_json": r#"[{"number":1,"label":"Red"},{"number":2,"label":"Green"}]"#,
                "kind": "single",
                "fingerprint": "f1",
            }),
        )
        .await;
    assert_eq!(resp.status(), 200, "report failed: {:?}", resp.json().await);
    resp.json().await["id"].as_i64().expect("prompt id")
}

/// What the MCP's gate reads: the agent's own OPEN (pending) prompts.
async fn open_prompt_ids(app: &TestApp, key: &str) -> Vec<i64> {
    let resp = app.get_as_agent(key, "/api/taskflow/agents/prompts").await;
    assert_eq!(resp.status(), 200, "open-prompts read failed");
    resp.json()
        .await
        .as_array()
        .expect("array")
        .iter()
        .map(|row| row["id"].as_i64().expect("prompt id"))
        .collect()
}


async fn post(app: &TestApp, user: i64, prompt: i64, what: &str) -> (u16, serde_json::Value) {
    let resp = app.post_as(user, &format!("/api/taskflow/prompts/{prompt}/{what}"), json!({})).await;
    let status = resp.status();
    (status, resp.json().await)
}

/// A question a person dismissed comes back: pending again, so it is in the
/// agent's open list (the MCP gate holds its queue) and answerable.
#[tokio::test]
async fn a_dismissed_prompt_can_be_reopened() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (_agent, key) = mint(&app, user, project, "claude").await;
    let session = register_session(&app, &key).await;
    let prompt = report(&app, &key, session).await;

    let (s, body) = post(&app, user, prompt, "cancel").await;
    assert_eq!(s, 200);
    assert_eq!(body["answered_by"].as_i64(), Some(user), "a dismissal records who dismissed it");
    assert!(body["answer"].is_null(), "a dismissal carries no answer, so nothing is replayed");
    assert!(open_prompt_ids(&app, &key).await.is_empty());

    let (s, body) = post(&app, user, prompt, "reopen").await;
    assert_eq!(s, 200, "reopen failed: {body:?}");
    assert_eq!(body["status"].as_str(), Some("pending"));
    assert!(body["answered_by"].is_null());
    assert_eq!(open_prompt_ids(&app, &key).await, vec![prompt], "reopened prompt is open again");
}

/// A prompt the agent cleared itself (it left the screen: superseded by a new
/// report) has nobody attributed and must not come back.
#[tokio::test]
async fn a_prompt_the_agent_cleared_cannot_be_reopened() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (_agent, key) = mint(&app, user, project, "claude").await;
    let session = register_session(&app, &key).await;
    let first = report(&app, &key, session).await;
    // A different screen (new fingerprint) supersedes the first prompt, which
    // the server cancels with nobody attributed.
    let resp = app
        .post_as_agent(
            &key,
            &format!("/api/taskflow/agents/sessions/{session}/prompt"),
            json!({ "question": "Size?", "options_json": r#"[{"number":1,"label":"S"},{"number":2,"label":"L"}]"#, "kind": "single", "fingerprint": "f2" }),
        )
        .await;
    assert_eq!(resp.status(), 200);
    let second = resp.json().await["id"].as_i64().expect("prompt id");
    assert_ne!(first, second);
    // Dismiss the newer one so the agent has nothing pending.
    assert_eq!(post(&app, user, second, "cancel").await.0, 200);

    let (s, _) = post(&app, user, first, "reopen").await;
    assert_eq!(s, 409, "an agent-cleared prompt is not reopenable");
}

/// One question at a time: with another prompt pending, reopening is refused.
#[tokio::test]
async fn reopening_is_refused_while_another_prompt_is_pending() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (_agent, key) = mint(&app, user, project, "claude").await;
    let s1 = register_session(&app, &key).await;
    let s2 = register_session(&app, &key).await;
    let a = report(&app, &key, s1).await;
    assert_eq!(post(&app, user, a, "cancel").await.0, 200);
    let _b = report(&app, &key, s2).await;

    let (s, _) = post(&app, user, a, "reopen").await;
    assert_eq!(s, 409);
}

/// Same permission as answering: an outsider can't reopen.
#[tokio::test]
async fn a_non_member_cannot_reopen() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (_agent, key) = mint(&app, user, project, "claude").await;
    let session = register_session(&app, &key).await;
    let prompt = report(&app, &key, session).await;
    assert_eq!(post(&app, user, prompt, "cancel").await.0, 200);

    let outsider = app.create_user().await;
    let (s, _) = post(&app, outsider, prompt, "reopen").await;
    assert_eq!(s, 403);
}
