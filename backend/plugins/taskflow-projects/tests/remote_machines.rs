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

/// A one-shot fake machine: answers the first request with `{"ok":true}` and
/// hands back the raw request head (lowercased) it received.
async fn fake_machine() -> (String, tokio::task::JoinHandle<String>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 16384];
        let n = sock.read(&mut buf).await.unwrap();
        let head = String::from_utf8_lossy(&buf[..n]).to_lowercase();
        let body = r#"{"ok":true}"#;
        let resp = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
        sock.write_all(resp.as_bytes()).await.unwrap();
        head
    });
    (format!("http://{addr}"), handle)
}

/// Several headers (e.g. an access gateway's id + secret in front of the
/// machine): values are write-only like the token, a blank value keeps the
/// stored one, bad shapes are refused, and a start call sends them all.
#[tokio::test(flavor = "multi_thread")]
async fn extra_headers_are_masked_kept_validated_and_sent() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let admin = manager(&app, project, TaskflowProjectRole::Admin).await;
    let base = format!("/api/taskflow/projects/{project}/remote-machines");
    let (url, seen) = fake_machine().await;

    let created = app
        .post_body_as(admin, &base, json!({
            "name": "Gated box",
            "base_url": url,
            "auth_secret": "machine-token",
            "headers": [
                { "name": "CF-Access-Client-Id", "value": "client-id-123" },
                { "name": "CF-Access-Client-Secret", "value": "client-secret-456" },
            ],
        }))
        .await;
    assert_eq!(created.status(), 201, "{}", created.text());
    let text = created.text();
    assert!(!text.contains("client-secret-456") && !text.contains("client-id-123"), "values never come back: {text}");
    let id = created.json()["id"].as_i64().unwrap();
    assert_eq!(created.json()["headers"], json!([
        { "name": "CF-Access-Client-Id", "has_value": true },
        { "name": "CF-Access-Client-Secret", "has_value": true },
    ]));

    // Re-sending the set with blank values keeps them; a renamed/added one needs a value.
    let kept = app
        .patch_body_as(admin, &format!("{base}/{id}"), json!({ "headers": [{ "name": "CF-Access-Client-Id" }, { "name": "CF-Access-Client-Secret", "value": "" }] }))
        .await;
    assert_eq!(kept.status(), 200, "{}", kept.text());
    let missing = app.patch_body_as(admin, &format!("{base}/{id}"), json!({ "headers": [{ "name": "X-New" }] })).await;
    assert_eq!(missing.status(), 400, "{}", missing.text());

    // Refused: reserved names, duplicates (incl. the token header), line breaks.
    for bad in [
        json!([{ "name": "Host", "value": "evil" }]),
        json!([{ "name": "X-A", "value": "1" }, { "name": "x-a", "value": "2" }]),
        json!([{ "name": "X-Taskflow-Machine-Token", "value": "1" }]),
        json!([{ "name": "X-A", "value": "line\r\nInjected: yes" }]),
        json!([{ "name": "Bad Name", "value": "1" }]),
    ] {
        let r = app.patch_body_as(admin, &format!("{base}/{id}"), json!({ "headers": bad })).await;
        assert_eq!(r.status(), 400, "{bad}: {}", r.text());
    }

    // A start call carries the token header AND every extra header.
    let started = app
        .post_body_as(admin, &format!("{base}/{id}/start"), json!({ "profile": "main", "command": "claude" }))
        .await;
    assert_eq!(started.status(), 200, "{}", started.text());
    let head = seen.await.unwrap();
    assert!(head.contains("x-taskflow-machine-token: machine-token"), "{head}");
    assert!(head.contains("cf-access-client-id: client-id-123"), "{head}");
    assert!(head.contains("cf-access-client-secret: client-secret-456"), "{head}");

    // Removing them all clears the set.
    let cleared = app.patch_body_as(admin, &format!("{base}/{id}"), json!({ "headers": [] })).await;
    assert_eq!(cleared.json()["headers"], json!([]));
}
