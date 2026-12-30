//! #1534: versioned project export/import with ID remapping and credential exclusion.

mod support;

use serde_json::json;
use support::TestApp;
use taskflow_agents::models::{
    TaskflowAgent, TaskflowAgentChannel, TaskflowAgentMessage, TaskflowAgentStatus,
    TaskflowChannelKind, TaskflowChannelMemberKind, TaskflowMessagePriority,
    taskflow_agent, taskflow_agent_channel, taskflow_agent_message,
};
use taskflow_projects::models::{
    TaskflowMembershipStatus, TaskflowProject, TaskflowProjectMember, TaskflowProjectRole,
    TaskflowProjectStatus,
};
use taskflow_tasks::models::{
    TaskflowActorKind, TaskflowTask, TaskflowTaskActivity, TaskflowTaskPriority,
    TaskflowTaskRelation, TaskflowTaskRelationKind, TaskflowTaskStatus, taskflow_task,
    taskflow_task_relation,
};
use umbral::orm::ForeignKey;

#[tokio::test]
async fn export_and_import_project_remaps_ids_and_excludes_credentials() {
    let app = TestApp::new().await;
    let owner = app.create_user().await;
    let outsider = app.create_user().await;
    let importer = app.create_user().await;

    let project = TaskflowProject::objects()
        .create(TaskflowProject {
            id: 0,
            name: "Alpha Portable".into(),
            slug: "alpha-portable".into(),
            description_markdown: "Move me between servers".into(),
            repository_url: None,
            default_api_base_url: None,
            status: TaskflowProjectStatus::Active,
            owner: Some(ForeignKey::new(owner)),
            github_repo: Some("dalmasonto/task_flow".into()),
            github_linked_by: None,
            github_default_branch: Some("main".into()),
            github_auto_mirror: false,
            block_on_failing_ci: true,
            agent_instructions_markdown: Some("Be concise.".into()),
            agent_instructions_updated_at: None,
            created_at: None,
            updated_at: None,
        })
        .await
        .unwrap();

    TaskflowProjectMember::objects()
        .create(TaskflowProjectMember {
            id: 0,
            project: ForeignKey::new(project.id),
            member_key: format!("user:{owner}"),
            user: Some(ForeignKey::new(owner)),
            display_name: "Owner".into(),
            email: None,
            role: TaskflowProjectRole::Owner,
            status: TaskflowMembershipStatus::Active,
            invited_by: Some(ForeignKey::new(owner)),
            created_at: None,
            joined_at: None,
        })
        .await
        .unwrap();

    let agent = TaskflowAgent::objects()
        .create(TaskflowAgent {
            id: 0,
            project: ForeignKey::new(project.id),
            display_name: "Builder".into(),
            identifier: "agent:portable:builder".into(),
            fingerprint: None,
            project_root: None,
            taskflow_file_path: None,
            runtime: None,
            version: None,
            status: TaskflowAgentStatus::Offline,
            linked_by: Some(ForeignKey::new(owner)),
            linked_user_label: Some("Owner".into()),
            provider: Some("anthropic".into()),
            model: Some("claude-sonnet".into()),
            start_command: Some("claude".into()),
            last_seen_at: None,
            instructions_markdown: Some("Ship clean code.".into()),
            instructions_updated_at: None,
            created_at: None,
        })
        .await
        .unwrap();

    let t1 = TaskflowTask::objects()
        .create(TaskflowTask {
            id: 0,
            project: ForeignKey::new(project.id),
            title: "First task".into(),
            description_markdown: Some("Parent".into()),
            notes_markdown: None,
            status: TaskflowTaskStatus::InProgress,
            priority: TaskflowTaskPriority::High,
            sort_order: 1,
            created_by: Some(ForeignKey::new(owner)),
            assigned_user: None,
            assigned_agent_id: Some(agent.id),
            review_gate: None,
            estimate_minutes: Some(30),
            operator_user: None,
            operator_agent_id: None,
            created_by_agent_id: None,
            assignee_label: Some("Builder".into()),
            due_at: None,
            closed_at: None,
            github_issue_number: None,
            github_issue_url: None,
            github_repo: None,
            github_branch: None,
            github_pr_number: None,
            github_pr_url: None,
            ci_state: None,
            ci_url: None,
            ci_checked_at: None,
            ci_failing_json: None,
            workflow: None,
            workflow_step: None,
            status_column: None,
            created_at: None,
            updated_at: None,
        })
        .await
        .unwrap();

    let t2 = TaskflowTask::objects()
        .create(TaskflowTask {
            id: 0,
            project: ForeignKey::new(project.id),
            title: "Second task".into(),
            description_markdown: Some("Blocked".into()),
            notes_markdown: None,
            status: TaskflowTaskStatus::NotStarted,
            priority: TaskflowTaskPriority::Normal,
            sort_order: 2,
            created_by: Some(ForeignKey::new(owner)),
            assigned_user: None,
            assigned_agent_id: None,
            review_gate: None,
            estimate_minutes: None,
            operator_user: None,
            operator_agent_id: None,
            created_by_agent_id: None,
            assignee_label: None,
            due_at: None,
            closed_at: None,
            github_issue_number: None,
            github_issue_url: None,
            github_repo: None,
            github_branch: None,
            github_pr_number: None,
            github_pr_url: None,
            ci_state: None,
            ci_url: None,
            ci_checked_at: None,
            ci_failing_json: None,
            workflow: None,
            workflow_step: None,
            status_column: None,
            created_at: None,
            updated_at: None,
        })
        .await
        .unwrap();

    TaskflowTaskRelation::objects()
        .create(TaskflowTaskRelation {
            id: 0,
            project: ForeignKey::new(project.id),
            source_task: ForeignKey::new(t1.id),
            target_task: ForeignKey::new(t2.id),
            kind: TaskflowTaskRelationKind::Blocks,
            detail_markdown: Some("Do first".into()),
            created_at: None,
        })
        .await
        .unwrap();

    TaskflowTaskActivity::objects()
        .create(TaskflowTaskActivity {
            id: 0,
            project: ForeignKey::new(project.id),
            task: Some(ForeignKey::new(t1.id)),
            actor_kind: TaskflowActorKind::Agent,
            actor_user: None,
            actor_agent_id: Some(agent.id),
            actor_label: "Builder".into(),
            action: "comment".into(),
            body_markdown: Some("Working on it.".into()),
            metadata_json: None,
            created_at: None,
        })
        .await
        .unwrap();

    let ch = TaskflowAgentChannel::objects()
        .create(TaskflowAgentChannel {
            id: 0,
            project: ForeignKey::new(project.id),
            title: "Custom room".into(),
            topic: Some("Migration test".into()),
            kind: TaskflowChannelKind::Group,
            task: None,
            created_by_user: Some(ForeignKey::new(owner)),
            created_by_agent: None,
            archived: false,
            is_public: false,
            is_design: false,
            avatar: None,
            created_at: None,
        })
        .await
        .unwrap();

    let m1 = TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            id: 0,
            project: ForeignKey::new(project.id),
            channel: ForeignKey::new(ch.id),
            task: Some(ForeignKey::new(t1.id)),
            sender_kind: TaskflowChannelMemberKind::Agent,
            sender_user: None,
            sender_agent: Some(ForeignKey::new(agent.id)),
            target_agent: None,
            targets: None,
            sender_label: "Builder".into(),
            body_markdown: "Kickoff".into(),
            priority: TaskflowMessagePriority::Normal,
            is_design: false,
            client_nonce: None,
            edited_at: None,
            reply_to: None,
            questions: None,
            thread_root: None,
            in_channel: true,
            created_at: None,
        })
        .await
        .unwrap();

    TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            id: 0,
            project: ForeignKey::new(project.id),
            channel: ForeignKey::new(ch.id),
            task: None,
            sender_kind: TaskflowChannelMemberKind::User,
            sender_user: Some(ForeignKey::new(owner)),
            sender_agent: None,
            target_agent: None,
            targets: None,
            sender_label: "Owner".into(),
            body_markdown: "Ack".into(),
            priority: TaskflowMessagePriority::Normal,
            is_design: false,
            client_nonce: None,
            edited_at: None,
            reply_to: Some(m1.id),
            questions: None,
            thread_root: Some(m1.id),
            in_channel: true,
            created_at: None,
        })
        .await
        .unwrap();

    // Non-member cannot export.
    let denied = app
        .get_as(outsider, &format!("/api/taskflow/projects/{}/export", project.id))
        .await;
    assert_eq!(denied.status(), 403);

    // Owner exports the bundle.
    let exp = app
        .get_as(owner, &format!("/api/taskflow/projects/{}/export", project.id))
        .await;
    assert_eq!(exp.status(), 200);
    let bundle = exp.json().await;
    assert_eq!(bundle["format_version"], json!(1));
    assert_eq!(bundle["agents"].as_array().unwrap().len(), 1);
    assert_eq!(bundle["tasks"].as_array().unwrap().len(), 2);
    assert_eq!(bundle["task_relations"].as_array().unwrap().len(), 1);
    assert_eq!(bundle["task_activity"].as_array().unwrap().len(), 1);
    // Public room + Design room (auto-created) + Custom room.
    assert_eq!(bundle["channels"].as_array().unwrap().len(), 3);
    assert_eq!(bundle["messages"].as_array().unwrap().len(), 2);
    let serialized = bundle.to_string();
    assert!(!serialized.contains("key_hash"));
    assert!(!serialized.contains("credentials"));

    // Unsupported version rejected.
    let bad = app
        .post_as(
            importer,
            "/api/taskflow/projects/import",
            json!({ "format_version": 99, "project": { "name": "Bad" } }),
        )
        .await;
    assert_eq!(bad.status(), 400);

    // Import into a brand new project owned by `importer`.
    let imp = app
        .post_as(importer, "/api/taskflow/projects/import", bundle)
        .await;
    assert_eq!(imp.status(), 201, "import failed: {:?}", imp.json().await);
    let result = imp.json().await;
    let new_project_id = result["project"]["id"].as_i64().unwrap();
    assert_ne!(new_project_id, project.id);
    assert_eq!(result["counts"]["agents"], json!(1));
    assert_eq!(result["counts"]["tasks"], json!(2));
    assert_eq!(result["counts"]["task_relations"], json!(1));
    assert_eq!(result["counts"]["task_activity"], json!(1));
    assert_eq!(result["counts"]["channels"], json!(3));
    assert_eq!(result["counts"]["messages"], json!(2));

    let new_agents = TaskflowAgent::objects()
        .filter(taskflow_agent::PROJECT.eq(new_project_id))
        .fetch()
        .await
        .unwrap();
    assert_eq!(new_agents.len(), 1);
    assert_ne!(new_agents[0].identifier, agent.identifier, "identifier collision avoided");

    let new_tasks = TaskflowTask::objects()
        .filter(taskflow_task::PROJECT.eq(new_project_id))
        .order_by(taskflow_task::SORT_ORDER.asc())
        .fetch()
        .await
        .unwrap();
    assert_eq!(new_tasks.len(), 2);
    assert_eq!(new_tasks[0].assigned_agent_id, Some(new_agents[0].id));

    let new_rels = TaskflowTaskRelation::objects()
        .filter(taskflow_task_relation::PROJECT.eq(new_project_id))
        .fetch()
        .await
        .unwrap();
    assert_eq!(new_rels.len(), 1);
    assert_eq!(new_rels[0].source_task.id(), new_tasks[0].id);
    assert_eq!(new_rels[0].target_task.id(), new_tasks[1].id);

    let new_channels = TaskflowAgentChannel::objects()
        .filter(taskflow_agent_channel::PROJECT.eq(new_project_id))
        .fetch()
        .await
        .unwrap();
    let custom_ch = new_channels.iter().find(|c| c.title == "Custom room").unwrap();
    let new_msgs = TaskflowAgentMessage::objects()
        .filter(taskflow_agent_message::CHANNEL.eq(custom_ch.id))
        .order_by(taskflow_agent_message::ID.asc())
        .fetch()
        .await
        .unwrap();
    assert_eq!(new_msgs.len(), 2);
    assert_eq!(new_msgs[1].reply_to, Some(new_msgs[0].id));
    assert_eq!(new_msgs[1].thread_root, Some(new_msgs[0].id));
}
