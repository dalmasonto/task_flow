//! #TSK1645 autonomous slices integration tests:
//! mini-loop template, spaced review loop, nimble triage, and host lock-all.

mod support;

use serde_json::json;
use support::{TestApp, seed_member, seed_project};

#[tokio::test(flavor = "multi_thread")]
async fn mini_loop_review_loop_triage_and_lock_all() {
    let app = TestApp::new().await;
    let (owner, project) = seed_project(&app).await;
    let _ = seed_member(project, owner.id, "owner").await;

    // 1. Mini-loop template.
    let tpl = app
        .get_as(owner.id, "/api/taskflow/workflows/templates/mini-loop")
        .await;
    assert_eq!(tpl.status(), 200, "{}", tpl.text());
    assert_eq!(tpl.json().await["steps"].as_array().unwrap().len(), 6);

    // 2. Spaced review loop.
    let rl = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/review-loop/{project}"),
            json!({
                "title": "Review auth migration checklist",
                "note": "Check pending email_verify rows",
                "interval_minutes": 1440
            }),
        )
        .await;
    assert_eq!(rl.status(), 201, "{}", rl.text());
    assert_eq!(rl.json().await["source"], json!("review_loop"));

    // 3. Nimble triage.
    let tr = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/triage/{project}"),
            json!({
                "items": [
                    { "id": 1, "title": "Critical outage", "body": "Production API returning 500" },
                    { "id": 2, "title": "Update README", "body": "Adjust wording" },
                    { "id": 3, "title": "Nice to have", "body": "Low priority wishlist nit" }
                ]
            }),
        )
        .await;
    assert_eq!(tr.status(), 200, "{}", tr.text());
    let tj = tr.json().await;
    assert_eq!(tj["counts"], json!({ "urgent": 1, "normal": 1, "defer": 1 }));

    // 4. Lock-all emergency stop for host runners.
    for name in ["box-a", "box-b"] {
        let c = app
            .post_json_as(
                owner.id,
                &format!("/api/taskflow/hosts/{project}"),
                json!({ "name": name }),
            )
            .await;
        assert_eq!(c.status(), 201);
    }
    let locked = app
        .post_json_as(owner.id, &format!("/api/taskflow/hosts/{project}/lock-all"), json!({}))
        .await;
    assert_eq!(locked.status(), 200, "{}", locked.text());
    assert_eq!(locked.json().await["locked_count"], json!(2));
}
