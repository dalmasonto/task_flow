//! #TSK1645 (`tracks-goals` + `backcast-truth-detector`) integration tests.

mod support;

use serde_json::json;
use support::{TestApp, seed_agent_key_owned, seed_member, seed_project};
use taskflow_agents::models::{
    TaskflowAgentChannel, TaskflowAgentMessage, TaskflowChannelKind, TaskflowMessagePriority,
    taskflow_agent_message,
};
use umbral::orm::ForeignKey;

#[tokio::test(flavor = "multi_thread")]
async fn tracks_crud_truth_detector_warning_escalation_and_reset() {
    let app = TestApp::new().await;
    let (owner, project) = seed_project(&app).await;
    let _ = seed_member(project, owner.id, "owner").await;
    let (other, other_project) = seed_project(&app).await;
    let _ = seed_member(other_project, other.id, "owner").await;
    let agent_key = seed_agent_key_owned(project, Some(owner.id), &[]).await;

    let room = TaskflowAgentChannel::objects()
        .create(TaskflowAgentChannel {
            id: 0,
            project: ForeignKey::new(project),
            title: "Project room".to_string(),
            topic: None,
            kind: TaskflowChannelKind::Project,
            task: None,
            created_by_user: Some(ForeignKey::new(owner.id)),
            created_by_agent: None,
            archived: false,
            is_public: true,
            is_design: false,
            avatar: None,
            created_at: None,
        })
        .await
        .unwrap();

    // 1. Create a track.
    let created = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/tracks/{project}"),
            json!({
                "title": "Ship Calendar & Tracks",
                "north_star": "Agents run on schedule with human visibility.",
                "success_criteria": "Calendar live, delivery ladder tested, truth detector active.",
                "linked_task_ids": [1639, 1645, 1639],
                "budget_tokens": 500000,
                "budget_minutes": 180,
                "linked_channel_id": room.id
            }),
        )
        .await;
    assert_eq!(created.status(), 201, "{}", created.text());
    let tj = created.json().await;
    let track_id = tj["id"].as_i64().unwrap();
    assert_eq!(tj["status"], json!("active"));
    assert_eq!(tj["round_count"], json!(0));
    assert_eq!(tj["consecutive_non_advancing"], json!(0));
    assert_eq!(tj["truth_flag"], json!("on_track"));
    assert_eq!(tj["linked_task_ids"], json!([1639, 1645]));

    // Cross-project isolation.
    let outsider = app
        .get_as(other.id, &format!("/api/taskflow/tracks/{project}/{track_id}"))
        .await;
    assert_eq!(outsider.status(), 404);

    // 2. Round 1: unchanged (streak 1 -> still on_track).
    let cp1 = app
        .post_json_as_agent(
            &agent_key,
            &format!("/api/taskflow/agents/tracks/{track_id}/checkpoints"),
            json!({
                "verdict": "unchanged",
                "evidence_markdown": "CI flaky",
                "next_best_step": "Isolate flake"
            }),
        )
        .await;
    assert_eq!(cp1.status(), 201, "{}", cp1.text());
    let j1 = cp1.json().await;
    assert_eq!(j1["track"]["round_count"], json!(1));
    assert_eq!(j1["track"]["consecutive_non_advancing"], json!(1));
    assert_eq!(j1["track"]["truth_flag"], json!("on_track"));

    // 3. Round 2: further (streak 2 -> warning flag + room message).
    let cp2 = app
        .post_json_as_agent(
            &agent_key,
            &format!("/api/taskflow/agents/tracks/{track_id}/checkpoints"),
            json!({
                "verdict": "further",
                "evidence_markdown": "Regression introduced",
                "next_best_step": "Revert commit"
            }),
        )
        .await;
    assert_eq!(cp2.status(), 201, "{}", cp2.text());
    let j2 = cp2.json().await;
    assert_eq!(j2["track"]["consecutive_non_advancing"], json!(2));
    assert_eq!(j2["track"]["truth_flag"], json!("warning"));
    assert_eq!(j2["track"]["status"], json!("active"));

    let msgs_warn = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::CHANNEL.eq(room.id))
        .fetch()
        .await
        .unwrap();
    assert!(msgs_warn.iter().any(|m| {
        m.body_markdown.contains(&format!("[track:#{track_id}]"))
            && m.body_markdown.contains("[drift-warning]")
    }));

    // 4. Round 3: unchanged (streak 3 -> escalated status + Urgent room message).
    let cp3 = app
        .post_json_as_agent(
            &agent_key,
            &format!("/api/taskflow/agents/tracks/{track_id}/checkpoints"),
            json!({
                "verdict": "unchanged",
                "evidence_markdown": "Still blocked on review",
                "next_best_step": "Ask supervisor"
            }),
        )
        .await;
    assert_eq!(cp3.status(), 201, "{}", cp3.text());
    let j3 = cp3.json().await;
    assert_eq!(j3["track"]["consecutive_non_advancing"], json!(3));
    assert_eq!(j3["track"]["truth_flag"], json!("escalated"));
    assert_eq!(j3["track"]["status"], json!("escalated"));

    let msgs_esc = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::CHANNEL.eq(room.id))
        .fetch()
        .await
        .unwrap();
    assert!(msgs_esc.iter().any(|m| {
        m.priority == TaskflowMessagePriority::Urgent
            && m.body_markdown.contains(&format!("[track:#{track_id}]"))
            && m.body_markdown.contains("[escalated]")
    }));

    // 5. Round 4: closer resets streak to 0.
    let cp4 = app
        .post_json_as(
            owner.id,
            &format!("/api/taskflow/tracks/{project}/{track_id}/checkpoints"),
            json!({
                "verdict": "closer",
                "evidence_markdown": "PR merged, tests green",
                "next_best_step": "Verify deploy"
            }),
        )
        .await;
    assert_eq!(cp4.status(), 201, "{}", cp4.text());
    let j4 = cp4.json().await;
    assert_eq!(j4["track"]["round_count"], json!(4));
    assert_eq!(j4["track"]["consecutive_non_advancing"], json!(0));
    assert_eq!(j4["track"]["truth_flag"], json!("on_track"));

    // 6. Get track includes ordered checkpoints.
    let detail = app
        .get_as(owner.id, &format!("/api/taskflow/tracks/{project}/{track_id}"))
        .await;
    assert_eq!(detail.status(), 200);
    let dj = detail.json().await;
    assert_eq!(dj["checkpoints"].as_array().unwrap().len(), 4);
    assert_eq!(dj["checkpoints"][0]["round"], json!(1));
    assert_eq!(dj["checkpoints"][3]["verdict"], json!("closer"));

    // 7. Delete track.
    let del = app
        .delete_as(owner.id, &format!("/api/taskflow/tracks/{project}/{track_id}"))
        .await;
    assert_eq!(del.status(), 200);
}
