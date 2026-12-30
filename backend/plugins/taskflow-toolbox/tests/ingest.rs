//! #TSK1645 (`bridges-ingest`) meeting-bundle ingest integration tests.

mod support;

use serde_json::json;
use support::{TestApp, seed_member, seed_project};

#[tokio::test(flavor = "multi_thread")]
async fn ingest_bundle_creates_tasks_and_links_track() {
    let app = TestApp::new().await;
    let (owner, project) = seed_project(&app).await;
    let _ = seed_member(project, owner.id, "owner").await;

    let t = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/tracks/{project}"),
            json!({ "title": "Q1 Sync", "north_star": "Close loose ends" }),
        )
        .await;
    assert_eq!(t.status(), 201);
    let track_id = t.json().await["id"].as_i64().unwrap();

    let res = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/ingest/{project}/bundle"),
            json!({
                "title": "Design review 31 Dec",
                "summary": "Agreed to switch voice dictation to ProofSay.",
                "track_id": track_id,
                "action_items": [
                    { "title": "Set PROOFSAY_API_KEY in prod", "priority": "high" },
                    { "title": "Test mic button on mobile", "priority": "medium" }
                ]
            }),
        )
        .await;
    assert_eq!(res.status(), 201, "{}", res.text());
    let body = res.json().await;
    assert_eq!(body["tasks_created"].as_array().unwrap().len(), 2);
    assert_eq!(body["linked_track_id"], json!(track_id));

    let track = app
        .get_as(owner.id, &format!("/api/taskflow/tracks/{project}/{track_id}"))
        .await
        .json()
        .await;
    assert_eq!(track["linked_task_ids"].as_array().unwrap().len(), 2);
}
