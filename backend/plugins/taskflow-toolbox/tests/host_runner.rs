//! #TSK1645 (`host-runner` + `host-security-policy`) integration tests.

mod support;

use http::HeaderValue;
use http::header::AUTHORIZATION;
use serde_json::json;
use support::{TestApp, seed_agent_key_owned, seed_member, seed_project};

#[tokio::test(flavor = "multi_thread")]
async fn host_runner_allowances_idempotency_poll_receipt_and_revoke() {
    let app = TestApp::new().await;
    let (owner, project) = seed_project(&app).await;
    let _ = seed_member(project, owner.id, "owner").await;
    let (other, other_project) = seed_project(&app).await;
    let _ = seed_member(other_project, other.id, "owner").await;
    let agent_key = seed_agent_key_owned(project, Some(owner.id), &[]).await;

    // 1. Create a host runner with named allowances only.
    let created = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/hosts/{project}"),
            json!({
                "name": "prod-eu-1",
                "allowed_profiles": ["main", "reviewer"],
                "allowed_actions": ["wake_profile", "run_health_check"]
            }),
        )
        .await;
    assert_eq!(created.status(), 201, "{}", created.text());
    let cj = created.json().await;
    let runner_id = cj["runner"]["id"].as_i64().unwrap();
    let host_key = cj["key"].as_str().unwrap().to_string();
    assert!(host_key.starts_with("tfh_"));
    assert_eq!(cj["runner"]["revoked"], json!(false));
    assert!(cj["runner"].get("key_hash").is_none());

    // List must never leak the plaintext key.
    let list = app
        .get_as(owner.id, &format!("/api/taskflow/hosts/{project}"))
        .await;
    assert_eq!(list.status(), 200);
    assert!(!list.text().contains(&host_key));

    // Cross-project outsider gets 404.
    let outsider = app
        .get_as(other.id, &format!("/api/taskflow/hosts/{project}"))
        .await;
    assert_eq!(outsider.status(), 404);

    // 2. Agent sees active runner & can request an allowed wake.
    let a_hosts = app
        .get_as_agent(&agent_key, "/api/taskflow/agents/hosts")
        .await;
    assert_eq!(a_hosts.status(), 200, "{}", a_hosts.text());
    assert_eq!(a_hosts.json().await["runners"][0]["id"], json!(runner_id));

    // Disallowed action rejected + recorded in audit log.
    let bad_action = app
        .post_json_as_agent(
            &agent_key,
            &format!("/api/taskflow/agents/hosts/{runner_id}/wake"),
            json!({
                "event_id": "evt-shell-attempt",
                "action": "rm_rf_shell",
                "target_profile": "main"
            }),
        )
        .await;
    assert_eq!(bad_action.status(), 403, "{}", bad_action.text());

    // Disallowed profile rejected.
    let bad_profile = app
        .post_json_as_agent(
            &agent_key,
            &format!("/api/taskflow/agents/hosts/{runner_id}/wake"),
            json!({
                "event_id": "evt-bad-profile",
                "action": "wake_profile",
                "target_profile": "root"
            }),
        )
        .await;
    assert_eq!(bad_profile.status(), 403, "{}", bad_profile.text());

    // Valid wake queued once; duplicate event_id is idempotent (deduped).
    let wake1 = app
        .post_json_as_agent(
            &agent_key,
            &format!("/api/taskflow/agents/hosts/{runner_id}/wake"),
            json!({
                "event_id": "evt-wake-1",
                "action": "wake_profile",
                "target_profile": "reviewer",
                "note": "Please review PR #42"
            }),
        )
        .await;
    assert_eq!(wake1.status(), 201, "{}", wake1.text());
    let w1 = wake1.json().await;
    assert_eq!(w1["deduped"], json!(false));
    let event_row_id = w1["event"]["id"].as_i64().unwrap();

    let wake_dup = app
        .post_json_as_agent(
            &agent_key,
            &format!("/api/taskflow/agents/hosts/{runner_id}/wake"),
            json!({
                "event_id": "evt-wake-1",
                "action": "wake_profile",
                "target_profile": "reviewer"
            }),
        )
        .await;
    assert_eq!(wake_dup.status(), 200, "{}", wake_dup.text());
    assert_eq!(wake_dup.json().await["deduped"], json!(true));

    // 3. Runner daemon polls pending using scoped `Authorization: Host tfh_...`.
    let runner_client = umbral_testing::TestClient::new(taskflow_toolbox::urls::router());
    runner_client.set_default_header(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Host {host_key}")).unwrap(),
    );

    let pending = runner_client.get("/api/taskflow/host-runner/pending").await;
    assert_eq!(pending.status().as_u16(), 200, "{}", pending.body_text());
    let pj: serde_json::Value = pending.body_json();
    assert_eq!(pj["events"].as_array().unwrap().len(), 1);
    assert_eq!(pj["events"][0]["status"], json!("dispatched"));

    // Second poll returns empty (already dispatched).
    let pending2 = runner_client.get("/api/taskflow/host-runner/pending").await;
    assert_eq!(pending2.status().as_u16(), 200);
    assert!(pending2.body_json::<serde_json::Value>()["events"].as_array().unwrap().is_empty());

    // 4. Runner reports delivery receipt.
    let receipt = runner_client
        .post_json(
            &format!("/api/taskflow/host-runner/events/{event_row_id}/receipt"),
            &json!({
                "status": "delivered",
                "receipt_note": "tmux session %7 poked cleanly"
            }),
        )
        .await;
    assert_eq!(receipt.status().as_u16(), 200, "{}", receipt.body_text());
    assert_eq!(receipt.body_json::<serde_json::Value>()["status"], json!("delivered"));

    // Audit log shows rejected + delivered entries.
    let audit = app
        .get_as(owner.id, &format!("/api/taskflow/hosts/{project}/audit"))
        .await;
    assert_eq!(audit.status(), 200);
    let events = audit.json().await["events"].as_array().unwrap().clone();
    assert_eq!(events.len(), 3);
    assert!(events.iter().any(|e| e["status"] == json!("rejected") && e["event_id"] == json!("evt-shell-attempt")));
    assert!(events.iter().any(|e| e["status"] == json!("delivered") && e["event_id"] == json!("evt-wake-1")));

    // 5. Revoke runner -> blocks further polls and wakes.
    let revoked = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/hosts/{project}/{runner_id}/revoke"),
            json!({}),
        )
        .await;
    assert_eq!(revoked.status(), 200);
    assert_eq!(revoked.json().await["revoked"], json!(true));

    let poll_revoked = runner_client.get("/api/taskflow/host-runner/pending").await;
    assert_eq!(poll_revoked.status().as_u16(), 401);

    let wake_revoked = app
        .post_json_as_agent(
            &agent_key,
            &format!("/api/taskflow/agents/hosts/{runner_id}/wake"),
            json!({
                "action": "wake_profile",
                "target_profile": "main"
            }),
        )
        .await;
    assert_eq!(wake_revoked.status(), 409);
}
