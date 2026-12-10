//! #1491: remote machines — registration is manager work, the secret is
//! write-only (reads mask it), and starting goes through the stored machine
//! address with the configured header.

mod support;

use serde_json::json;
use support::{TestApp, seed_member, seed_project};
use taskflow_projects::models::{TaskflowMembershipStatus, TaskflowProjectRole};

async fn manager(app: &TestApp, project: i64, role: TaskflowProjectRole) -> i64 {
    let u = app.create_user().await.id;
    seed_member(project, u, role, TaskflowMembershipStatus::Active).await;
    u
}

#[tokio::test(flavor = "multi_thread")]
async fn machines_are_manager_written_and_secret_masked() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let admin = manager(&app, project, TaskflowProjectRole::Admin).await;
    let dev = manager(&app, project, TaskflowProjectRole::Developer).await;
    let outsider = app.create_user().await.id;
    let base = format!("/api/taskflow/projects/{project}/remote-machines");

    // Registration is manager work.
    let body = json!({ "name": "VPS-1", "base_url": "https://vps.example.test:8799", "auth_secret": "s3cret-token" });
    assert_eq!(app.post_body_as(dev, &base, body.clone()).await.status(), 403);
    assert_eq!(app.post_body_as(outsider, &base, body.clone()).await.status(), 404);

    let created = app.post_body_as(admin, &base, body).await;
    assert_eq!(created.status(), 201, "{}", created.text());
    let created = created.json();
    assert_eq!(created["has_secret"], json!(true));
    assert!(created.get("auth_secret").is_none(), "the secret never rides a read: {created}");
    let id = created["id"].as_i64().unwrap();

    // Any member can list (masked); outsiders cannot.
    let listed = app.get_as(dev, &base).await.json();
    assert_eq!(listed["machines"].as_array().unwrap().len(), 1);
    assert!(listed["machines"][0].get("auth_secret").is_none());
    assert_eq!(app.get_as(outsider, &base).await.status(), 404);

    // Bad shapes are named 400s.
    let bad = app.post_body_as(admin, &base, json!({ "name": "X", "base_url": "ftp://x.test" })).await;
    assert_eq!(bad.status(), 400, "{}", bad.text());
    assert_eq!(bad.json()["field"], json!("base_url"));

    // Patch without a secret keeps it; blank in the masked round-trip is a keep.
    let patched = app
        .patch_body_as(admin, &format!("{base}/{id}"), json!({ "name": "VPS-1 renamed", "auth_secret": "" }))
        .await;
    assert_eq!(patched.status(), 200, "{}", patched.text());
    assert_eq!(patched.json()["has_secret"], json!(true), "blank secret kept the stored one");

    // Start against an unreachable machine is a clean 502, never a panic —
    // and the secret is nowhere in the error body.
    let started = app
        .post_body_as(admin, &format!("{base}/{id}/start"), json!({ "profile": "main", "command": "claude --go" }))
        .await;
    assert_eq!(started.status(), 502, "{}", started.text());
    assert_eq!(started.json()["error"], json!("machine_unreachable"));
    assert!(!started.text().contains("s3cret-token"), "the secret never rides an error");

    // Delete is manager work too.
    assert_eq!(app.delete_as(dev, &format!("{base}/{id}")).await.status(), 403);
    assert_eq!(app.delete_as(admin, &format!("{base}/{id}")).await.status(), 204);
    assert_eq!(app.get_as(admin, &base).await.json()["machines"].as_array().unwrap().len(), 0);
}
