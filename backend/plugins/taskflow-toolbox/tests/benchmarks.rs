//! #TSK1645 (`measured-toolbox-benchmarks` + `track-timeline-analytics`) tests.

mod support;

use serde_json::json;
use support::{TestApp, seed_agent_key_owned, seed_member, seed_project};

#[tokio::test(flavor = "multi_thread")]
async fn benchmarks_leaderboard_and_track_analytics() {
    let app = TestApp::new().await;
    let (owner, project) = seed_project(&app).await;
    let _ = seed_member(project, owner.id, "owner").await;
    let agent_key = seed_agent_key_owned(project, Some(owner.id), &[]).await;

    // 1. Record benchmark runs across v1 (1/2 pass) and v2 (2/2 pass, faster).
    for (version, passed, wall_ms, tokens) in [
        (1, true, 1200, 4000),
        (1, false, 1800, 6000),
        (2, true, 900, 3000),
        (2, true, 700, 2600),
    ] {
        let r = app
            .post_json_as_agent(
                &agent_key,
                "/api/taskflow/agents/benchmarks",
                json!({
                    "entry_name": "backcast-skill",
                    "version": version,
                    "task_class": "planning",
                    "passed": passed,
                    "wall_ms": wall_ms,
                    "tokens": tokens
                }),
            )
            .await;
        assert_eq!(r.status(), 201, "{}", r.text());
    }

    let lb = app
        .get_as(owner.id, &format!("/api/taskflow/benchmarks/{project}?entry_name=backcast-skill"))
        .await;
    assert_eq!(lb.status(), 200, "{}", lb.text());
    let lj = lb.json().await;
    let board = lj["leaderboard"].as_array().unwrap();
    assert_eq!(board.len(), 2);
    // v2 has 100% pass rate so it ranks first.
    assert_eq!(board[0]["version"], json!(2));
    assert_eq!(board[0]["pass_rate"], json!(1.0));
    assert_eq!(board[0]["avg_wall_ms"], json!(800));
    assert_eq!(board[0]["avg_tokens"], json!(2800));
    assert_eq!(board[1]["version"], json!(1));
    assert_eq!(board[1]["pass_rate"], json!(0.5));

    // 2. Track shipping analytics.
    let t = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/tracks/{project}"),
            json!({
                "title": "Q4 Launch",
                "north_star": "Ship cleanly",
                "linked_task_ids": [1, 2]
            }),
        )
        .await;
    assert_eq!(t.status(), 201);
    let track_id = t.json().await["id"].as_i64().unwrap();

    let _ = app
        .post_json_as_agent(
            &agent_key,
            &format!("/api/taskflow/agents/tracks/{track_id}/checkpoints"),
            json!({ "verdict": "closer", "evidence_markdown": "CI green" }),
        )
        .await;

    let an = app
        .get_as(owner.id, &format!("/api/taskflow/tracks/{project}/analytics"))
        .await;
    assert_eq!(an.status(), 200, "{}", an.text());
    let aj = an.json().await;
    assert_eq!(aj["tracks"]["total"], json!(1));
    assert_eq!(aj["tracks"]["active"], json!(1));
    assert_eq!(aj["checkpoints"]["total"], json!(1));
    assert_eq!(aj["checkpoints"]["closer"], json!(1));
    assert_eq!(aj["shipping"]["linked_tasks_total"], json!(2));
}
