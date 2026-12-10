//! Stage 6 of the agent identity system: agent-authed READ endpoints the MCP
//! needs. REST is human-authed, so these six `GET`s give an agent a
//! project-scoped read surface using its own credential (`RequireAgent`). Every
//! query is filtered to the agent's project, so an agent can only ever see its
//! own project's tasks, channels, messages, peers, and activity. A garbage or
//! absent key is 401; a channel the agent can't see is 403.

use serde_json::json;

mod support;
use support::{
    TestApp, make_active_project_member, seed_channel_of_kind, seed_message, seed_project,
};
use taskflow_agents::models::{
    TaskflowAgentMessage, TaskflowChannelKind, TaskflowChannelMemberKind, TaskflowMessagePriority,
};
use taskflow_tasks::models::{
    TaskflowActorKind, TaskflowTask, TaskflowTaskActivity, TaskflowTaskPriority, TaskflowTaskRelation,
    TaskflowTaskRelationKind, TaskflowTaskStatus, taskflow_task,
};
use umbral::orm::ForeignKey;

/// Mint a fresh agent key for `(project, display_name, profile)` as `user`,
/// returning `(key, agent_id)`.
async fn mint_agent(
    app: &TestApp,
    user: i64,
    project: i64,
    display_name: &str,
    profile: &str,
) -> (String, i64) {
    let resp = app
        .post_as(
            user,
            "/api/taskflow/agents/link",
            json!({ "project": project, "display_name": display_name, "profile": profile }),
        )
        .await;
    assert_eq!(resp.status(), 200, "mint failed: {:?}", resp.json().await);
    let body = resp.json().await;
    (
        body["key"].as_str().unwrap().to_string(),
        body["agent_id"].as_i64().unwrap(),
    )
}

/// Seed a task in `project` with a chosen status, sort order, and optional agent
/// assignment. Returns its id.
async fn seed_task(
    project: i64,
    title: &str,
    status: TaskflowTaskStatus,
    sort_order: i64,
    assigned_agent_id: Option<i64>,
) -> i64 {
    TaskflowTask::objects()
        .create(TaskflowTask {
            id: 0,
            project: ForeignKey::new(project),
            title: title.to_string(),
            description_markdown: None,
            notes_markdown: None,
            status,
            priority: TaskflowTaskPriority::Normal,
            sort_order,
            created_by: None,
            created_by_agent_id: None,
            assigned_user: None,
            assigned_agent_id,
            operator_user: None,
            operator_agent_id: None,
            review_gate: None,
            estimate_minutes: None,
            assignee_label: assigned_agent_id.map(|_| "Builder".to_string()),
            due_at: None,
            closed_at: None,
            github_issue_number: None,
            github_issue_url: None,
            created_at: None,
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
            updated_at: None,
            status_column: None,
        })
        .await
        .expect("create task")
        .id
}

/// Seed one activity row in `project`, optionally tied to `task`. Returns its id.
async fn seed_activity(project: i64, action: &str, task: Option<i64>) -> i64 {
    TaskflowTaskActivity::objects()
        .create(TaskflowTaskActivity {
            id: 0,
            project: ForeignKey::new(project),
            task: task.map(ForeignKey::new),
            actor_kind: TaskflowActorKind::Agent,
            actor_user: None,
            actor_agent_id: None,
            actor_label: "Builder".to_string(),
            action: action.to_string(),
            body_markdown: None,
            metadata_json: None,
            created_at: None,
        })
        .await
        .expect("create activity")
        .id
}

// whoami returns the identity behind the presented credential — the agent's own
// id, display name, and project, all derived server-side from the key.
#[tokio::test]
async fn whoami_returns_identity() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, agent_id) = mint_agent(&app, user, project, "Builder", "main").await;

    let resp = app.get_as_agent(&key, "/api/taskflow/agents/whoami").await;
    assert_eq!(resp.status(), 200, "body: {:?}", resp.json().await);
    let body = resp.json().await;
    assert_eq!(body["agent_id"], json!(agent_id));
    assert_eq!(body["display_name"], json!("Builder"));
    assert_eq!(body["project"], json!(project));
    assert_eq!(body["identifier"].as_str().is_some(), true);
    assert_eq!(body["status"], json!("offline"));
    // #886 §2.2: the server clock — a date, a weekday name, a time, a zone.
    let server_time = &body["server_time"];
    assert_eq!(server_time["date"].as_str().unwrap().len(), 10, "YYYY-MM-DD: {server_time}");
    assert!(!server_time["weekday"].as_str().unwrap().is_empty(), "{server_time}");
    assert!(!server_time["time"].as_str().unwrap().is_empty(), "{server_time}");
    assert!(server_time.get("timezone").is_some() && server_time.get("utc_offset").is_some(), "{server_time}");
}

// Tasks are scoped to the agent's project; `?assigned=me` narrows to tasks this
// agent has claimed; `?status=` narrows to one status. A task in another project
// is never returned.
#[tokio::test]
async fn list_tasks_scoped_to_project() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, agent_id) = mint_agent(&app, user, project, "Builder", "main").await;

    // Two tasks in the agent's project: one claimed by the agent, one not. Sort
    // order proves the `sort_order, id` ordering.
    let claimed = seed_task(project, "Claimed", TaskflowTaskStatus::InProgress, 0, Some(agent_id)).await;
    let unclaimed = seed_task(project, "Unclaimed", TaskflowTaskStatus::NotStarted, 1, None).await;
    // A task in a DIFFERENT project must never appear.
    let other_project = seed_project().await;
    let foreign = seed_task(other_project, "Foreign", TaskflowTaskStatus::NotStarted, 0, None).await;

    // All tasks in the project, ordered by sort_order then id.
    let resp = app.get_as_agent(&key, "/api/taskflow/agents/tasks").await;
    assert_eq!(resp.status(), 200, "body: {:?}", resp.json().await);
    let rows = resp.json().await;
    let ids: Vec<i64> = rows.as_array().unwrap().iter().map(|r| r["id"].as_i64().unwrap()).collect();
    assert_eq!(ids, vec![claimed, unclaimed], "project-scoped, sort_order,id ordered");
    assert!(!ids.contains(&foreign), "foreign-project task excluded");

    // `?assigned=me` → only the claimed task.
    let mine = app.get_as_agent(&key, "/api/taskflow/agents/tasks?assigned=me").await;
    assert_eq!(mine.status(), 200);
    let mine_rows = mine.json().await;
    let mine_ids: Vec<i64> = mine_rows.as_array().unwrap().iter().map(|r| r["id"].as_i64().unwrap()).collect();
    assert_eq!(mine_ids, vec![claimed], "assigned=me filters to claimed tasks");

    // `?status=not_started` → only the unclaimed (not-started) task.
    let ns = app.get_as_agent(&key, "/api/taskflow/agents/tasks?status=not_started").await;
    assert_eq!(ns.status(), 200);
    let ns_rows = ns.json().await;
    let ns_ids: Vec<i64> = ns_rows.as_array().unwrap().iter().map(|r| r["id"].as_i64().unwrap()).collect();
    assert_eq!(ns_ids, vec![unclaimed], "status filters to the matching status");
}

// Channels: shared rooms in the project are visible to any in-project agent;
// a DM is visible only when the agent is on its roster.
#[tokio::test]
async fn list_channels_shows_rooms_and_own_dms() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, agent_id) = mint_agent(&app, user, project, "Builder", "main").await;

    let room = seed_channel_of_kind(project, TaskflowChannelKind::Project).await;
    // A DM the agent is on the roster of — visible.
    let my_dm = seed_channel_of_kind(project, TaskflowChannelKind::Direct).await;
    app.add_agent_to_channel_roster(project, my_dm, agent_id).await;
    // A DM the agent is NOT on — invisible.
    let other_dm = seed_channel_of_kind(project, TaskflowChannelKind::Direct).await;

    let resp = app.get_as_agent(&key, "/api/taskflow/agents/channels").await;
    assert_eq!(resp.status(), 200, "body: {:?}", resp.json().await);
    let ids: Vec<i64> = resp
        .json()
        .await
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_i64().unwrap())
        .collect();
    assert!(ids.contains(&room), "shared room visible");
    assert!(ids.contains(&my_dm), "own DM visible");
    assert!(!ids.contains(&other_dm), "someone else's DM hidden");
}

// Messages: paged forward by `since` in a channel the agent may see; a channel
// the agent CANNOT see (a DM it isn't on) is a 403. The agent's read cursor is
// reported alongside the messages.
#[tokio::test]
async fn list_messages_by_channel_since() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, _agent_id) = mint_agent(&app, user, project, "Builder", "main").await;

    // A shared room the in-project agent may see, with three messages.
    let room = seed_channel_of_kind(project, TaskflowChannelKind::Project).await;
    let m1 = seed_message(project, room).await;
    let m2 = seed_message(project, room).await;
    let m3 = seed_message(project, room).await;

    // No `since` → all three, id-ordered.
    let all = app
        .get_as_agent(&key, &format!("/api/taskflow/agents/messages?channel={room}"))
        .await;
    assert_eq!(all.status(), 200, "body: {:?}", all.json().await);
    let all_body = all.json().await;
    let all_ids: Vec<i64> = all_body["messages"].as_array().unwrap().iter().map(|m| m["id"].as_i64().unwrap()).collect();
    assert_eq!(all_ids, vec![m1, m2, m3], "all messages id-ordered");
    assert_eq!(all_body["read_cursor"], json!(null), "no cursor yet");

    // `since=m1` → only the messages after m1.
    let since = app
        .get_as_agent(&key, &format!("/api/taskflow/agents/messages?channel={room}&since={m1}"))
        .await;
    assert_eq!(since.status(), 200);
    let since_ids: Vec<i64> = since.json().await["messages"].as_array().unwrap().iter().map(|m| m["id"].as_i64().unwrap()).collect();
    assert_eq!(since_ids, vec![m2, m3], "since filters to id > since");

    // After the agent marks read at m2, the cursor is reported.
    let mark = app
        .post_as_agent(
            &key,
            &format!("/api/taskflow/channels/{room}/agent/read"),
            json!({ "last_read_message": m2 }),
        )
        .await;
    assert_eq!(mark.status(), 200, "mark read: {:?}", mark.json().await);
    let after = app
        .get_as_agent(&key, &format!("/api/taskflow/agents/messages?channel={room}"))
        .await;
    assert_eq!(after.json().await["read_cursor"], json!(m2), "read cursor reported");

    // A DM the agent is NOT on the roster of → 403 (it can't see the channel).
    let secret_dm = seed_channel_of_kind(project, TaskflowChannelKind::Direct).await;
    let forbidden = app
        .get_as_agent(&key, &format!("/api/taskflow/agents/messages?channel={secret_dm}"))
        .await;
    assert_eq!(forbidden.status(), 403, "unseen channel is forbidden");

    // An unknown channel id → 404.
    let missing = app
        .get_as_agent(&key, "/api/taskflow/agents/messages?channel=999999")
        .await;
    assert_eq!(missing.status(), 404, "unknown channel is not found");
}

/// Seed one message at an explicit `created_at`. The ORM's `auto_now_add`
/// stamps "now" over any value passed to `create`, so the row is created
/// normally and then backdated with a raw UPDATE (the precedent in
/// `tools_per_message.rs`).
async fn seed_message_at(project: i64, channel: i64, created_at: &str) -> i64 {
    let at = chrono::DateTime::parse_from_rfc3339(created_at).unwrap().with_timezone(&chrono::Utc);
    let id = TaskflowAgentMessage::objects()
        .create(TaskflowAgentMessage {
            thread_root: None,
            in_channel: true,
            id: 0,
            project: ForeignKey::new(project),
            channel: ForeignKey::new(channel),
            task: None,
            sender_kind: TaskflowChannelMemberKind::User,
            sender_user: None,
            sender_agent: None,
            target_agent: None,
            targets: None,
            sender_label: "Seeder".to_string(),
            body_markdown: format!("seeded at {created_at}"),
            priority: TaskflowMessagePriority::Normal,
            is_design: false,
            client_nonce: None,
            edited_at: None,
            reply_to: None,
            questions: None,
            created_at: None,
        })
        .await
        .expect("create message")
        .id;
    let ts = at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, false);
    let sql = format!("UPDATE taskflow_agent_message SET created_at = '{ts}' WHERE id = {id}");
    let pool = umbral::db::pool_dispatched();
    let backdated: Result<(), sqlx::Error> = match &pool {
        umbral::db::DbPool::Sqlite(p) => sqlx::query(&sql).execute(p).await.map(|_| ()),
        umbral::db::DbPool::Postgres(p) => sqlx::query(&sql).execute(p).await.map(|_| ()),
    };
    backdated.expect("backdate message");
    id
}

// #1211: `from`/`until` narrow a channel read by `created_at` — a date-only
// bound is that whole UTC day, an RFC3339 bound is exact, garbage is a 400.
#[tokio::test]
async fn list_messages_date_range() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, _agent_id) = mint_agent(&app, user, project, "Builder", "main").await;

    let room = seed_channel_of_kind(project, TaskflowChannelKind::Project).await;
    let m1 = seed_message_at(project, room, "2026-01-01T10:00:00Z").await;
    let m2 = seed_message_at(project, room, "2026-01-02T10:00:00Z").await;
    let m3 = seed_message_at(project, room, "2026-01-03T10:00:00Z").await;

    let get_ids = |url: String| {
        let key = key.clone();
        let app = &app;
        async move {
            let resp = app.get_as_agent(&key, &url).await;
            assert_eq!(resp.status(), 200, "url {url}: {:?}", resp.json().await);
            resp.json().await["messages"]
                .as_array()
                .unwrap()
                .iter()
                .map(|m| m["id"].as_i64().unwrap())
                .collect::<Vec<i64>>()
        }
    };

    assert_eq!(
        get_ids(format!("/api/taskflow/agents/messages?channel={room}")).await,
        vec![m1, m2, m3],
        "no range → everything"
    );
    assert_eq!(
        get_ids(format!("/api/taskflow/agents/messages?channel={room}&from=2026-01-02")).await,
        vec![m2, m3],
        "from a date → that day to now"
    );
    assert_eq!(
        get_ids(format!("/api/taskflow/agents/messages?channel={room}&until=2026-01-02")).await,
        vec![m1, m2],
        "until a date → up to and including that whole day"
    );
    assert_eq!(
        get_ids(format!("/api/taskflow/agents/messages?channel={room}&from=2026-01-02&until=2026-01-02")).await,
        vec![m2],
        "from=until=one date → exactly that day"
    );
    assert_eq!(
        get_ids(format!("/api/taskflow/agents/messages?channel={room}&from=2026-01-02T11:00:00Z")).await,
        vec![m3],
        "RFC3339 from is an exact inclusive bound"
    );
    assert_eq!(
        get_ids(format!("/api/taskflow/agents/messages?channel={room}&until=2026-01-02T09:00:00Z")).await,
        vec![m1],
        "RFC3339 until is an exact inclusive bound"
    );

    let bad = app
        .get_as_agent(&key, &format!("/api/taskflow/agents/messages?channel={room}&from=not-a-date"))
        .await;
    assert_eq!(bad.status(), 400, "a malformed bound is a clean 400, never 'everything'");
    let bad_until = app
        .get_as_agent(&key, &format!("/api/taskflow/agents/messages?channel={room}&until=2026-13-40"))
        .await;
    assert_eq!(bad_until.status(), 400, "an impossible date is a 400 too");
}

// Agents and activity are both project-scoped; activity is newest-first.
#[tokio::test]
async fn list_agents_and_activity() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, caller_id) = mint_agent(&app, user, project, "Builder", "main").await;
    // A second agent in the SAME project — must appear in the peer list.
    let (_key2, peer_id) = mint_agent(&app, user, project, "Reviewer", "review").await;
    // An agent in ANOTHER project — must NOT appear.
    let other_project = seed_project().await;
    let other_user = app.create_user().await;
    make_active_project_member(other_project, other_user).await;
    let (_key3, foreign_id) = mint_agent(&app, other_user, other_project, "Outsider", "main").await;

    let agents = app.get_as_agent(&key, "/api/taskflow/agents/agents").await;
    assert_eq!(agents.status(), 200, "body: {:?}", agents.json().await);
    let ids: Vec<i64> = agents.json().await.as_array().unwrap().iter().map(|a| a["id"].as_i64().unwrap()).collect();
    assert!(ids.contains(&caller_id) && ids.contains(&peer_id), "same-project agents listed");
    assert!(!ids.contains(&foreign_id), "foreign-project agent excluded");

    // Activity: two rows in the project, one in another project.
    let a1 = seed_activity(project, "first", None).await;
    let a2 = seed_activity(project, "second", None).await;
    let foreign_activity = seed_activity(other_project, "foreign", None).await;

    let activity = app.get_as_agent(&key, "/api/taskflow/agents/activity").await;
    assert_eq!(activity.status(), 200, "body: {:?}", activity.json().await);
    let act_ids: Vec<i64> = activity.json().await.as_array().unwrap().iter().map(|a| a["id"].as_i64().unwrap()).collect();
    assert_eq!(act_ids, vec![a2, a1], "newest-first, project-scoped");
    assert!(!act_ids.contains(&foreign_activity), "foreign-project activity excluded");

    // `?task=` narrows to one task's stream.
    let task = seed_task(project, "T", TaskflowTaskStatus::NotStarted, 0, None).await;
    let ta = seed_activity(project, "on_task", Some(task)).await;
    let task_activity = app
        .get_as_agent(&key, &format!("/api/taskflow/agents/activity?task={task}"))
        .await;
    let task_ids: Vec<i64> = task_activity.json().await.as_array().unwrap().iter().map(|a| a["id"].as_i64().unwrap()).collect();
    assert_eq!(task_ids, vec![ta], "task filter narrows to that task");
}

/// Seed one comment row (`commented`/`comment` activity with a body).
async fn seed_comment(project: i64, task: i64, action: &str, body: &str) -> i64 {
    TaskflowTaskActivity::objects()
        .create(TaskflowTaskActivity {
            id: 0,
            project: ForeignKey::new(project),
            task: Some(ForeignKey::new(task)),
            actor_kind: TaskflowActorKind::User,
            actor_user: None,
            actor_agent_id: None,
            actor_label: "dalmasonto".to_string(),
            action: action.to_string(),
            body_markdown: Some(body.to_string()),
            metadata_json: Some("{\"tool\":\"should-not-ride-along\"}".to_string()),
            created_at: None,
        })
        .await
        .expect("create comment")
        .id
}

// #1477: ONE task read whole — flat row + attachments + comments (oldest
// first), read-only. Unknown → 404, another project's → 403, and the paged
// board read still carries NO comments key.
#[tokio::test]
async fn get_task_includes_comments() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, _agent_id) = mint_agent(&app, user, project, "Builder", "main").await;

    let task = seed_task(project, "Whole task", TaskflowTaskStatus::NotStarted, 0, None).await;
    let c1 = seed_comment(project, task, "commented", "first note").await;
    let c2 = seed_comment(project, task, "comment", "second note").await;
    // Journal noise on the same task must not ride along as a "comment".
    seed_activity(project, "status_changed", Some(task)).await;
    seed_activity(project, "tool:mcp__taskflow_v2__read", Some(task)).await;
    // Another task's comment and another project's task stay out.
    let other_task = seed_task(project, "Other", TaskflowTaskStatus::NotStarted, 1, None).await;
    seed_comment(project, other_task, "commented", "not mine").await;
    let foreign_project = seed_project().await;
    let foreign_task = seed_task(foreign_project, "Foreign", TaskflowTaskStatus::NotStarted, 0, None).await;
    seed_comment(foreign_project, foreign_task, "commented", "foreign note").await;

    let resp = app.get_as_agent(&key, &format!("/api/taskflow/agents/tasks/{task}")).await;
    assert_eq!(resp.status(), 200, "body: {:?}", resp.json().await);
    let body = resp.json().await;
    assert_eq!(body["id"], json!(task));
    assert_eq!(body["title"], json!("Whole task"));
    assert_eq!(body["attachments"], json!([]), "attachments ride along (empty here)");
    let comments = body["comments"].as_array().unwrap();
    assert_eq!(comments.len(), 2, "exactly the two comments: {comments:?}");
    assert_eq!(comments[0]["id"], json!(c1), "oldest first");
    assert_eq!(comments[0]["body_markdown"], json!("first note"));
    assert_eq!(comments[0]["actor_label"], json!("dalmasonto"));
    assert_eq!(comments[1]["id"], json!(c2));
    assert_eq!(comments[1]["body_markdown"], json!("second note"));
    assert!(comments[0].get("metadata_json").is_none(), "journal metadata never rides along");

    // The board page read is unchanged: rows carry attachments, no comments.
    let board = app.get_as_agent(&key, "/api/taskflow/agents/tasks").await;
    assert_eq!(board.status(), 200);
    let row = board
        .json()
        .await
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == json!(task))
        .expect("the task is on the board page")
        .clone();
    assert!(row.get("comments").is_none(), "list_tasks rows must not grow comments (page-size contract)");

    let missing = app.get_as_agent(&key, "/api/taskflow/agents/tasks/999999").await;
    assert_eq!(missing.status(), 404, "unknown task is not found");
    let foreign = app.get_as_agent(&key, &format!("/api/taskflow/agents/tasks/{foreign_task}")).await;
    assert_eq!(foreign.status(), 403, "another project's task is forbidden");
}

// Every read endpoint is agent-authed: a garbage key is 401, and an absent key
// is 401.
#[tokio::test]
async fn read_endpoints_require_agent_auth() {
    let app = TestApp::new().await;

    // No key at all — the client sends no Authorization header. Must be the first
    // request on this fresh client (no header-removal API).
    let no_key = app.get_noauth("/api/taskflow/agents/whoami").await;
    assert_eq!(no_key.status(), 401, "missing key is unauthorized");

    // A well-formed-looking but bogus key resolves to no credential → 401.
    for path in [
        "/api/taskflow/agents/whoami",
        "/api/taskflow/agents/tasks",
        "/api/taskflow/agents/channels",
        "/api/taskflow/agents/agents",
        "/api/taskflow/agents/activity",
        "/api/taskflow/agents/messages?channel=1",
    ] {
        let garbage = app.get_as_agent("tfk_deadbeef_notarealsecret", path).await;
        assert_eq!(garbage.status(), 401, "garbage key is unauthorized for {path}");
    }
}

/// Seed one `blocks` edge: `source` blocks `target` (#1129 direction).
async fn seed_blocks(project: i64, source: i64, target: i64) {
    TaskflowTaskRelation::objects()
        .create(TaskflowTaskRelation {
            id: 0,
            project: ForeignKey::new(project),
            source_task: ForeignKey::new(source),
            target_task: ForeignKey::new(target),
            kind: TaskflowTaskRelationKind::Blocks,
            detail_markdown: None,
            created_at: None,
        })
        .await
        .expect("create blocks relation");
}

// #1129: `ready=true` is only work that can start now — not_started, free or
// the caller's own, every blocker done. Claiming a blocked task still works
// (soft rule) and carries the blockers as `warnings`.
#[tokio::test]
async fn ready_filter_and_claim_warnings() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, me) = mint_agent(&app, user, project, "Builder", "main").await;
    let (other_key, other) = mint_agent(&app, user, project, "Reviewer", "review").await;
    let _ = other_key;

    let blocker = seed_task(project, "Blocker", TaskflowTaskStatus::InProgress, 0, None).await;
    let blocked = seed_task(project, "Blocked", TaskflowTaskStatus::NotStarted, 1, None).await;
    seed_blocks(project, blocker, blocked).await;
    let done_blocker = seed_task(project, "Done blocker", TaskflowTaskStatus::Done, 2, None).await;
    let freed = seed_task(project, "Freed", TaskflowTaskStatus::NotStarted, 3, None).await;
    seed_blocks(project, done_blocker, freed).await;
    let review_blocker = seed_task(project, "Review blocker", TaskflowTaskStatus::PartialDone, 4, None).await;
    let still_blocked = seed_task(project, "Still blocked", TaskflowTaskStatus::NotStarted, 5, None).await;
    seed_blocks(project, review_blocker, still_blocked).await;
    let free = seed_task(project, "Free", TaskflowTaskStatus::NotStarted, 6, None).await;
    let mine = seed_task(project, "Mine already", TaskflowTaskStatus::NotStarted, 7, Some(me)).await;
    let theirs = seed_task(project, "Theirs", TaskflowTaskStatus::NotStarted, 8, Some(other)).await;

    let ready = app.get_as_agent(&key, "/api/taskflow/agents/tasks?ready=true").await;
    assert_eq!(ready.status(), 200, "{}", ready.text());
    let ready_ids: Vec<i64> = ready
        .json()
        .await
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["id"].as_i64().unwrap())
        .collect();
    assert!(ready_ids.contains(&free), "unassigned + unblocked is ready: {ready_ids:?}");
    assert!(ready_ids.contains(&mine), "the caller's own not_started is ready");
    assert!(ready_ids.contains(&freed), "a done blocker frees its target");
    assert!(!ready_ids.contains(&blocked), "an in-progress blocker holds its target");
    assert!(!ready_ids.contains(&still_blocked), "partial_done (awaiting review) still blocks");
    assert!(!ready_ids.contains(&theirs), "another agent's task is not ready for the caller");
    assert!(!ready_ids.contains(&blocker), "started work is not ready-to-start");

    // Claiming the blocked task succeeds and names the blocker.
    let claim = app.post_as_agent(&key, &format!("/api/taskflow/agents/tasks/{blocked}/claim"), json!({})).await;
    assert_eq!(claim.status(), 200, "{}", claim.text());
    let body = claim.json().await;
    assert_eq!(body["id"], json!(blocked));
    assert_eq!(body["warnings"], json!([format!("blocked_by #TSK{blocker} (in_progress)")]));

    // Claiming a free task carries an empty warnings list (additive field).
    let free_claim = app.post_as_agent(&key, &format!("/api/taskflow/agents/tasks/{free}/claim"), json!({})).await;
    assert_eq!(free_claim.status(), 200, "{}", free_claim.text());
    assert_eq!(free_claim.json().await["warnings"], json!([]));
}

// #1129: the agent relation endpoint runs the same cycle guard as the
// person's — a closing edge is a 400, a duplicate a 409.
#[tokio::test]
async fn agent_relation_create_is_cycle_guarded() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, _me) = mint_agent(&app, user, project, "Builder", "main").await;
    let x = seed_task(project, "X", TaskflowTaskStatus::NotStarted, 0, None).await;
    let y = seed_task(project, "Y", TaskflowTaskStatus::NotStarted, 1, None).await;
    let z = seed_task(project, "Z", TaskflowTaskStatus::NotStarted, 2, None).await;

    let link = |path_task: i64, source: i64, target: i64| {
        let key = key.clone();
        let app = &app;
        async move {
            app.post_as_agent(
                &key,
                &format!("/api/taskflow/agents/tasks/{path_task}/relations"),
                json!({ "source_task": source, "target_task": target, "kind": "blocks" }),
            )
            .await
        }
    };

    assert_eq!(link(y, y, z).await.status(), 201, "Y blocks Z");
    assert_eq!(link(z, z, x).await.status(), 201, "Z blocks X");
    let cycle = link(x, x, y).await;
    assert_eq!(cycle.status(), 400, "{}", cycle.text());
    assert_eq!(cycle.json().await["error"], json!("cycle"));
    assert_eq!(link(y, y, z).await.status(), 409, "the same edge twice");
    // The path task must be an end of the link.
    let stray = app
        .post_as_agent(
            &key,
            &format!("/api/taskflow/agents/tasks/{x}/relations"),
            json!({ "source_task": y, "target_task": z, "kind": "related_to" }),
        )
        .await;
    assert_eq!(stray.status(), 400, "{}", stray.text());
}

/// Seed a task with searchable text (#1057).
async fn seed_task_text(project: i64, title: &str, description: Option<&str>) -> i64 {
    TaskflowTask::objects()
        .create(TaskflowTask {
            id: 0,
            project: ForeignKey::new(project),
            title: title.to_string(),
            description_markdown: description.map(str::to_string),
            notes_markdown: None,
            status: TaskflowTaskStatus::NotStarted,
            priority: TaskflowTaskPriority::Normal,
            sort_order: 0,
            created_by: None,
            created_by_agent_id: None,
            assigned_user: None,
            assigned_agent_id: None,
            operator_user: None,
            operator_agent_id: None,
            review_gate: None,
            estimate_minutes: None,
            assignee_label: None,
            due_at: None,
            closed_at: None,
            github_issue_number: None,
            github_issue_url: None,
            created_at: None,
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
            updated_at: None,
            status_column: None,
        })
        .await
        .expect("create task")
        .id
}

// #1057: multi-keyword search — any/all semantics, tasks by default,
// messages only where visible (roster/public), minimal hits with snippets.
#[tokio::test]
async fn search_tasks_and_messages() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, me) = mint_agent(&app, user, project, "Builder", "main").await;

    let alpha_only = seed_task_text(project, "Alpha board", None).await;
    let both = seed_task_text(project, "Alpha work", Some("the beta rollout plan")).await;
    let beta_only = seed_task_text(project, "Beta", None).await;
    let other_project = seed_project().await;
    seed_task_text(other_project, "Alpha foreign", None).await;

    let search = |qs: &str| {
        let key = key.clone();
        let qs = qs.to_string();
        let app = &app;
        async move {
            let resp = app.get_as_agent(&key, &format!("/api/taskflow/agents/search?{qs}")).await;
            assert_eq!(resp.status(), 200, "qs={qs}: {}", resp.text());
            resp.json().await
        }
    };
    let hit_ids = |body: &serde_json::Value| -> Vec<i64> {
        body["tasks"]["hits"].as_array().unwrap().iter().map(|h| h["id"].as_i64().unwrap()).collect()
    };

    // Default corpus is tasks; any-keyword matches on the first round.
    let any = search("q=alpha,beta").await;
    assert!(any.get("messages").is_none(), "default is tasks only");
    assert_eq!(hit_ids(&any), vec![alpha_only, both, beta_only], "one round, every keyword: {any}");
    // Case-insensitive.
    let upper = search("q=ALPHA").await;
    assert_eq!(hit_ids(&upper), vec![alpha_only, both]);
    // match=all needs every keyword somewhere in the row.
    let all = search("q=alpha,beta&match=all").await;
    assert_eq!(hit_ids(&all), vec![both], "alpha in title + beta in description: {all}");
    // Snippets: title-only hits snippet the description channel (null), a
    // description hit snippets around the match; matched_keywords ride along.
    let both_hit = all["tasks"]["hits"].as_array().unwrap()[0].clone();
    assert_eq!(both_hit["matched_keywords"], json!(["alpha", "beta"]));
    assert!(both_hit["snippet"].as_str().unwrap().contains("beta rollout"));
    // Validation.
    for qs in ["", "q=", "q=alpha&match=some", "q=alpha&in=widgets"] {
        let resp = app.get_as_agent(&key, &format!("/api/taskflow/agents/search?{qs}")).await;
        assert_eq!(resp.status(), 400, "qs={qs} must be rejected");
    }

    // Messages: the public room shows; a DM the agent is not rostered into
    // never does; a rostered DM does.
    let room = seed_channel_of_kind(project, TaskflowChannelKind::Project).await;
    let public_msg = seed_message(project, room).await;
    let secret_dm = seed_channel_of_kind(project, TaskflowChannelKind::Direct).await;
    seed_message(project, secret_dm).await;
    let my_dm = seed_channel_of_kind(project, TaskflowChannelKind::Direct).await;
    app.add_agent_to_channel_roster(project, my_dm, me).await;
    let rostered_msg = seed_message(project, my_dm).await;

    let msgs = search("q=seeded&in=messages").await;
    let msg_ids: Vec<i64> = msgs["messages"]["hits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["id"].as_i64().unwrap())
        .collect();
    assert!(msg_ids.contains(&public_msg), "public room hit: {msgs}");
    assert!(msg_ids.contains(&rostered_msg), "rostered DM hit");
    assert_eq!(msg_ids.len(), 2, "the unrostered DM never surfaces: {msg_ids:?}");
    let hit = msgs["messages"]["hits"].as_array().unwrap().iter().find(|h| h["id"] == json!(public_msg)).unwrap();
    assert!(hit["snippet"].as_str().unwrap().contains("seeded message"), "bounded snippet, not the row: {hit}");
    assert_eq!(hit["matched_keywords"], json!(["seeded"]));
}

// #1088: whoami carries the caller's own start_command; list_agents carries
// provider for everyone but start_command ONLY on the caller's own row —
// it is an arbitrary shell line and peers never see it.
#[tokio::test]
async fn start_command_rides_whoami_and_own_row_only() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, me) = mint_agent(&app, user, project, "Builder", "main").await;
    let (peer_key, peer) = mint_agent(&app, user, project, "Reviewer", "review").await;

    let patched = app
        .patch_as(user, &format!("/api/taskflow/agents/{me}"), json!({ "start_command": "claude --go", "provider": "anthropic" }))
        .await;
    assert_eq!(patched.status(), 200, "{}", patched.text());

    let who = app.get_as_agent(&key, "/api/taskflow/agents/whoami").await.json().await;
    assert_eq!(who["start_command"], json!("claude --go"));
    assert_eq!(who["provider"], json!("anthropic"));

    let list = app.get_as_agent(&key, "/api/taskflow/agents/agents").await.json().await;
    let rows = list.as_array().unwrap();
    let mine = rows.iter().find(|r| r["id"] == json!(me)).expect("own row");
    let theirs = rows.iter().find(|r| r["id"] == json!(peer)).expect("peer row");
    assert_eq!(mine["start_command"], json!("claude --go"));
    assert_eq!(theirs["start_command"], serde_json::Value::Null, "a peer's start command never rides along");
    assert!(theirs.get("provider").is_some(), "provider is listed for everyone");

    let peer_list = app.get_as_agent(&peer_key, "/api/taskflow/agents/agents").await.json().await;
    let builder_row = peer_list.as_array().unwrap().iter().find(|r| r["id"] == json!(me)).unwrap();
    assert_eq!(builder_row["start_command"], serde_json::Value::Null, "nor the other way round");
}

// #1128: an agent attaches branch/PR only against a repo the project links;
// shapes are validated and null clears on update.
#[tokio::test]
async fn agents_set_branch_and_pr_only_for_linked_repos() {
    use taskflow_projects::models::{TaskflowProject, taskflow_project};
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, _me) = mint_agent(&app, user, project, "Builder", "main").await;
    let mut proj = TaskflowProject::objects()
        .filter(taskflow_project::ID.eq(project))
        .first()
        .await
        .unwrap()
        .expect("project");
    proj.github_repo = Some("acme/widgets".to_string());
    TaskflowProject::objects().save(proj).await.unwrap();

    let created = app
        .post_as_agent(&key, "/api/taskflow/agents/tasks", json!({ "title": "Work", "branch": "feat/work", "pr_number": 12 }))
        .await;
    assert_eq!(created.status(), 200, "{}", created.text());
    let created = created.json().await;
    assert_eq!(created["github_branch"], json!("feat/work"));
    assert_eq!(created["github_pr_number"], json!(12));
    let task = created["id"].as_i64().unwrap();

    for body in [
        json!({ "title": "Bad", "branch": "bad branch" }),
        json!({ "title": "Bad PR", "pr_number": 0 }),
        json!({ "title": "Unlinked", "repo": "acme/nope", "pr_number": 1 }),
    ] {
        let resp = app.post_as_agent(&key, "/api/taskflow/agents/tasks", body).await;
        assert_eq!(resp.status(), 400, "must be refused: {}", resp.text());
    }

    let cleared = app
        .post_as_agent(&key, &format!("/api/taskflow/agents/tasks/{task}"), json!({ "branch": null, "pr_number": null }))
        .await;
    assert_eq!(cleared.status(), 200, "{}", cleared.text());
    let cleared = cleared.json().await;
    assert_eq!(cleared["github_branch"], serde_json::Value::Null);
    assert_eq!(cleared["github_pr_number"], serde_json::Value::Null);
}

// #1495: a task marked duplicate of another (source of a `duplicates`
// relation) is never ready-to-start work, and get_task on either end
// carries the relation.
#[tokio::test]
async fn duplicates_are_not_ready_and_relations_ride_get_task() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, _me) = mint_agent(&app, user, project, "Builder", "main").await;

    let survivor = seed_task(project, "Survivor", TaskflowTaskStatus::NotStarted, 0, None).await;
    let dup = seed_task(project, "Duplicate", TaskflowTaskStatus::NotStarted, 1, None).await;
    TaskflowTaskRelation::objects()
        .create(TaskflowTaskRelation {
            id: 0,
            project: ForeignKey::new(project),
            source_task: ForeignKey::new(dup),
            target_task: ForeignKey::new(survivor),
            kind: TaskflowTaskRelationKind::Duplicates,
            detail_markdown: None,
            created_at: None,
        })
        .await
        .expect("create duplicates relation");

    let ready = app.get_as_agent(&key, "/api/taskflow/agents/tasks?ready=true").await.json().await;
    let ready_ids: Vec<i64> = ready.as_array().unwrap().iter().map(|t| t["id"].as_i64().unwrap()).collect();
    assert!(ready_ids.contains(&survivor), "the survivor stays ready: {ready_ids:?}");
    assert!(!ready_ids.contains(&dup), "the duplicate is closed into the survivor");

    for (id, label) in [(dup, "duplicate side"), (survivor, "survivor side")] {
        let got = app.get_as_agent(&key, &format!("/api/taskflow/agents/tasks/{id}")).await.json().await;
        let relations = got["relations"].as_array().expect("relations ride get_task");
        assert_eq!(relations.len(), 1, "{label}: {got}");
        assert_eq!(relations[0]["kind"], json!("duplicates"));
        assert_eq!(relations[0]["source_task"], json!(dup));
        assert_eq!(relations[0]["target_task"], json!(survivor));
    }
}

// #1498: a task handoff set by an agent (or a member) is the newest row,
// rides get_task, and histories append-only.
#[tokio::test]
async fn task_handoff_rides_get_task_and_appends() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, me) = mint_agent(&app, user, project, "Builder", "main").await;
    let task = seed_task(project, "Handoff task", TaskflowTaskStatus::InProgress, 0, Some(me)).await;

    let before = app.get_as_agent(&key, &format!("/api/taskflow/agents/tasks/{task}")).await.json().await;
    assert_eq!(before["handoff"], serde_json::Value::Null, "no handoff yet");

    let set = app
        .post_as_agent(&key, &format!("/api/taskflow/agents/tasks/{task}/handoff"), json!({ "body_markdown": "State: API done. Next: tests. Blocked on CI." }))
        .await;
    assert_eq!(set.status(), 201, "{}", set.text());
    assert_eq!(set.json().await["current"]["author_agent"], json!(me));

    let got = app.get_as_agent(&key, &format!("/api/taskflow/agents/tasks/{task}")).await.json().await;
    assert_eq!(got["handoff"]["body_markdown"], json!("State: API done. Next: tests. Blocked on CI."));

    // A member sets a newer one through the human door; history keeps both.
    let human = app
        .post_as(user, &format!("/api/taskflow/tasks/{task}/handoff"), json!({ "body_markdown": "State: tests green. Next: review." }))
        .await;
    assert_eq!(human.status(), 201, "{}", human.text());
    let history = app.get_as(user, &format!("/api/taskflow/tasks/{task}/handoff?history=true")).await.json().await;
    assert_eq!(history["current"]["body_markdown"], json!("State: tests green. Next: review."));
    assert_eq!(history["history"].as_array().unwrap().len(), 1, "the agent's handoff is history now: {history}");

    let outsider = app.create_user().await;
    let refused = app.get_as(outsider, &format!("/api/taskflow/tasks/{task}/handoff")).await;
    assert_eq!(refused.status(), 404, "{}", refused.text());
}

// #1031: the unified task query — keyset paging stable under inserts,
// filters, counts over the filtered set, field projection, due ordering.
#[tokio::test]
async fn task_query_paging_filters_counts_and_fields() {
    let app = TestApp::new().await;
    let project = seed_project().await;
    let user = app.create_user().await;
    make_active_project_member(project, user).await;
    let (key, me) = mint_agent(&app, user, project, "Builder", "main").await;
    let (_peer_key, peer) = mint_agent(&app, user, project, "Reviewer", "review").await;

    let t1 = seed_task(project, "Alpha board", TaskflowTaskStatus::NotStarted, 0, None).await;
    let t2 = seed_task_text(project, "Beta work", Some("the alpha rollout")).await;
    let t3 = seed_task(project, "Gamma", TaskflowTaskStatus::NotStarted, 2, Some(peer)).await;
    let t4 = seed_task(project, "Mine", TaskflowTaskStatus::NotStarted, 3, Some(me)).await;
    for (id, due) in [(t1, "2026-03-01"), (t2, "2026-01-15")] {
        let mut row = TaskflowTask::objects().filter(taskflow_task::ID.eq(id)).first().await.unwrap().expect("task");
        row.due_at = Some(
            chrono::NaiveDate::parse_from_str(due, "%Y-%m-%d").unwrap().and_hms_opt(0, 0, 0).unwrap().and_utc(),
        );
        TaskflowTask::objects().save(row).await.unwrap();
    }

    let query = |qs: &str| {
        let key = key.clone();
        let qs = qs.to_string();
        let app = &app;
        async move {
            let resp = app.get_as_agent(&key, &format!("/api/taskflow/agents/tasks/query?{qs}")).await;
            assert_eq!(resp.status(), 200, "qs={qs}: {}", resp.text());
            resp.json().await
        }
    };
    let ids = |body: &serde_json::Value| -> Vec<i64> {
        body["tasks"].as_array().unwrap().iter().map(|t| t["id"].as_i64().unwrap()).collect()
    };

    // Keyset paging: page 2 is unaffected by an insert behind the cursor.
    let page1 = query("limit=2").await;
    assert_eq!(ids(&page1), vec![t1, t2]);
    assert_eq!(page1["has_more"], json!(true));
    let cursor = page1["next_cursor"].as_str().unwrap().to_string();
    let _t0 = seed_task(project, "Inserted behind", TaskflowTaskStatus::NotStarted, -1, None).await;
    let page2 = query(&format!("limit=2&cursor={cursor}")).await;
    assert_eq!(ids(&page2), vec![t3, t4], "the insert behind the cursor does not shift page 2");
    assert_eq!(page2["has_more"], json!(false));
    assert_eq!(page2["next_cursor"], serde_json::Value::Null);

    assert_eq!(ids(&query("q=alpha").await), vec![t1, t2], "q over title+description");
    assert_eq!(ids(&query("assignee=me").await), vec![t4]);
    assert!(ids(&query("assignee=none").await).contains(&t1));
    assert!(!ids(&query("assignee=none").await).contains(&t3));

    let counted = query("q=alpha&counts_by=status").await;
    assert_eq!(counted["counts"]["status"]["not_started"], json!(2), "counts honour the filter: {counted}");

    let slim = query("fields=id,title&limit=1").await;
    let row = &slim["tasks"].as_array().unwrap()[0];
    let keys: Vec<&str> = row.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(keys, vec!["id", "title"], "only the asked fields ride along");

    let due_asc = ids(&query("order=due").await);
    assert_eq!(due_asc.iter().take(2).copied().collect::<Vec<_>>(), vec![t2, t1], "earliest due first, nulls last");
    let due_desc = ids(&query("order=-due").await);
    assert_eq!(due_desc.iter().take(2).copied().collect::<Vec<_>>(), vec![t1, t2]);

    for (qs, field) in [("assignee=spaghetti", "assignee"), ("order=banana", "order"), ("cursor=garbage", "cursor")] {
        let resp = app.get_as_agent(&key, &format!("/api/taskflow/agents/tasks/query?{qs}")).await;
        assert_eq!(resp.status(), 400, "qs={qs}: {}", resp.text());
        assert_eq!(resp.json().await["field"], json!(field), "the error names the field");
    }
}
