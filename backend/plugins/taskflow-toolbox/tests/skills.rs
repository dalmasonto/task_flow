//! #TSK1806 — Account-level & Public Verified Skills integration tests.

mod support;

use serde_json::json;
use support::{TestApp, seed_agent_key_owned, seed_project};

#[tokio::test(flavor = "multi_thread")]
async fn private_skill_acl_and_cross_project_owner_agent_access() {
    let app = TestApp::new().await;
    let (owner, project_a) = seed_project(&app).await;
    let (stranger, project_b) = seed_project(&app).await;

    // Owner creates a private skill (account-scoped, independent of project).
    let created = app
        .post_json_as(
            owner.id,
            "/api/taskflow/skills",
            json!({
                "title": "Release Checklist",
                "description": "Steps to cut a release.",
                "body": "# Release\n1. Run tests\n2. Tag",
                "visibility": "private",
                "tags": ["Release", "ops"]
            }),
        )
        .await;
    assert_eq!(created.status(), 201, "{}", created.text());
    let skill = created.json().await;
    let skill_id = skill["id"].as_i64().unwrap();
    assert_eq!(skill["owner_user_id"], json!(owner.id));
    assert_eq!(skill["visibility"], json!("private"));
    assert_eq!(skill["verification_status"], json!("unverified"));
    assert_eq!(skill["tags"], json!(["release", "ops"]));

    // Owner's agent in project_b (different project!) can list, search, and read it.
    let owner_agent_key = seed_agent_key_owned(project_b, Some(owner.id), &[]).await;
    let listed = app.get_as_agent(&owner_agent_key, "/api/taskflow/agents/skills").await;
    assert_eq!(listed.status(), 200, "{}", listed.text());
    let listed_json = listed.json().await;
    let items = listed_json["skills"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert!(items[0].get("body").is_none(), "list_skills must not include body");
    assert_eq!(items[0]["id"], json!(skill_id));

    let read = app
        .get_as_agent(&owner_agent_key, &format!("/api/taskflow/agents/skills/{skill_id}"))
        .await;
    assert_eq!(read.status(), 200, "{}", read.text());
    assert_eq!(read.json().await["body"], json!("# Release\n1. Run tests\n2. Tag"));

    // Stranger user and stranger's agent get 403 on private skill.
    let stranger_get = app
        .get_as(stranger.id, &format!("/api/taskflow/skills/{skill_id}"))
        .await;
    assert_eq!(stranger_get.status(), 403);

    let stranger_agent_key = seed_agent_key_owned(project_a, Some(stranger.id), &[]).await;
    let stranger_read = app
        .get_as_agent(&stranger_agent_key, &format!("/api/taskflow/agents/skills/{skill_id}"))
        .await;
    assert_eq!(stranger_read.status(), 403);

    let stranger_search = app
        .get_as_agent(&stranger_agent_key, "/api/taskflow/agents/skills/search?q=release")
        .await;
    assert_eq!(stranger_search.status(), 200);
    assert_eq!(stranger_search.json().await["skills"].as_array().unwrap().len(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn public_verification_workflow_and_edit_resets_verification() {
    let app = TestApp::new().await;
    let (owner, project) = seed_project(&app).await;
    let (stranger, stranger_project) = seed_project(&app).await;
    let moderator = app.create_moderator().await;
    let stranger_agent_key = seed_agent_key_owned(stranger_project, Some(stranger.id), &[]).await;

    // 1. Secret detection refuses credentials on create.
    let bad = app
        .post_json_as(
            owner.id,
            "/api/taskflow/skills",
            json!({
                "title": "Bad Skill",
                "body": "api_key = \"sk-1234567890abcdefghijklmnop\""
            }),
        )
        .await;
    assert_eq!(bad.status(), 400, "{}", bad.text());
    assert_eq!(bad.json().await["error"], json!("secret_detected"));

    // 2. Private skill cannot be submitted for public verification.
    let priv_skill = app
        .post_json_as(
            owner.id,
            "/api/taskflow/skills",
            json!({
                "title": "Private Only",
                "body": "Internal notes",
                "visibility": "private"
            }),
        )
        .await
        .json()
        .await;
    let priv_id = priv_skill["id"].as_i64().unwrap();
    let bad_submit = app
        .post_json_as(owner.id, &format!("/api/taskflow/skills/{priv_id}/submit"), json!({}))
        .await;
    assert_eq!(bad_submit.status(), 400);

    // 3. Create public skill (unverified by default).
    let pub_skill = app
        .post_json_as(
            owner.id,
            "/api/taskflow/skills",
            json!({
                "title": "Rust Diagnostics",
                "description": "How to debug Rust borrow checker errors.",
                "body": "Check lifetimes and borrow scopes.",
                "visibility": "public",
                "tags": ["rust"]
            }),
        )
        .await;
    assert_eq!(pub_skill.status(), 201, "{}", pub_skill.text());
    let pub_id = pub_skill.json().await["id"].as_i64().unwrap();

    // Unverified public skill MUST NOT appear in public directory or stranger search/read.
    let public_dir = app.get_anon("/api/taskflow/skills/public?q=diagnostics").await;
    assert_eq!(public_dir.status(), 200);
    assert_eq!(public_dir.json().await["skills"].as_array().unwrap().len(), 0);

    let stranger_search = app
        .get_as_agent(&stranger_agent_key, "/api/taskflow/agents/skills/search?q=diagnostics")
        .await;
    assert_eq!(stranger_search.json().await["skills"].as_array().unwrap().len(), 0);

    let stranger_read = app
        .get_as_agent(&stranger_agent_key, &format!("/api/taskflow/agents/skills/{pub_id}"))
        .await;
    assert_eq!(stranger_read.status(), 403);

    // 4. Submit for verification.
    let submitted = app
        .post_json_as(owner.id, &format!("/api/taskflow/skills/{pub_id}/submit"), json!({}))
        .await;
    assert_eq!(submitted.status(), 200, "{}", submitted.text());
    assert_eq!(submitted.json().await["verification_status"], json!("pending_review"));

    // Non-moderator cannot view queue or verify.
    assert_eq!(
        app.get_as(stranger.id, "/api/taskflow/skills/moderation/queue").await.status(),
        403
    );
    assert_eq!(
        app.post_json_as(
            stranger.id,
            &format!("/api/taskflow/skills/{pub_id}/verify"),
            json!({ "decision": "verified" })
        )
        .await
        .status(),
        403
    );

    // 5. Moderator sees pending skill and verifies it (audit fields recorded).
    let queue = app.get_as(moderator, "/api/taskflow/skills/moderation/queue").await;
    assert_eq!(queue.status(), 200, "{}", queue.text());
    assert!(
        queue.json().await["skills"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == json!(pub_id))
    );

    let verified = app
        .post_json_as(
            moderator,
            &format!("/api/taskflow/skills/{pub_id}/verify"),
            json!({ "decision": "verified" }),
        )
        .await;
    assert_eq!(verified.status(), 200, "{}", verified.text());
    let vj = verified.json().await;
    assert_eq!(vj["verification_status"], json!("verified"));
    assert_eq!(vj["verified_by"], json!(moderator));
    assert!(vj["verified_at"].is_string());

    // Now visible in public directory, stranger search, and stranger read_skill!
    let public_dir_after = app.get_anon("/api/taskflow/skills/public?q=diagnostics").await;
    assert_eq!(public_dir_after.json().await["skills"].as_array().unwrap().len(), 1);

    let stranger_search_after = app
        .get_as_agent(&stranger_agent_key, "/api/taskflow/agents/skills/search?q=diagnostics")
        .await;
    assert_eq!(stranger_search_after.json().await["skills"].as_array().unwrap().len(), 1);

    let stranger_read_after = app
        .get_as_agent(&stranger_agent_key, &format!("/api/taskflow/agents/skills/{pub_id}"))
        .await;
    assert_eq!(stranger_read_after.status(), 200);

    // Owner's own agent also finds it in list_skills.
    let owner_agent_key = seed_agent_key_owned(project, Some(owner.id), &[]).await;
    let owner_list = app.get_as_agent(&owner_agent_key, "/api/taskflow/agents/skills").await;
    assert_eq!(owner_list.status(), 200);
    assert_eq!(owner_list.json().await["skills"].as_array().unwrap().len(), 2);

    // 6. Content edit resets verification status to unverified & clears audit fields.
    let edited = app
        .patch_json_as(
            owner.id,
            &format!("/api/taskflow/skills/{pub_id}"),
            json!({ "body": "Updated unreviewed body content." }),
        )
        .await;
    assert_eq!(edited.status(), 200, "{}", edited.text());
    let ej = edited.json().await;
    assert_eq!(ej["verification_status"], json!("unverified"));
    assert_eq!(ej["verified_by"], json!(null));
    assert_eq!(ej["verified_at"], json!(null));
    assert_eq!(ej["version"], json!(2));

    // And disappears from public directory immediately.
    let public_dir_reset = app.get_anon("/api/taskflow/skills/public?q=diagnostics").await;
    assert_eq!(public_dir_reset.json().await["skills"].as_array().unwrap().len(), 0);
}
