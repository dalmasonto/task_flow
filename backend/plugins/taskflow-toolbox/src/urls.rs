//! URL conf for the `taskflow-toolbox` plugin (#617).
//!
//! Human routes serve the Toolbox page; the `agents/toolbox/...` routes are
//! what the MCP tools call. Both go through the same save core, so the secret
//! scan and the redaction are the same two layers wherever an entry enters.

use umbral::web::{Router, get, post};

use crate::{benchmarks, calendar, host_runner, ingest, orchestration, recovery, skills, stt, sync, tracks, views};

pub fn router() -> Router {
    Router::new()
        // #TSK1029 / #TSK1081: Phase 2 delta sync with tombstones.
        .route("/api/taskflow/sync/{project}", get(sync::delta_sync))
        // #TSK1645 (`host-runner` + `host-security-policy`): Host wake runners.
        .route(
            "/api/taskflow/hosts/{project}",
            get(host_runner::list_runners).post(host_runner::create_runner),
        )
        .route(
            "/api/taskflow/hosts/{project}/audit",
            get(host_runner::list_audit),
        )
        .route(
            "/api/taskflow/hosts/{project}/{runner_id}",
            umbral::web::patch(host_runner::update_runner),
        )
        .route(
            "/api/taskflow/hosts/{project}/{runner_id}/revoke",
            post(host_runner::revoke_runner),
        )
        .route(
            "/api/taskflow/hosts/{project}/{runner_id}/wake",
            post(host_runner::queue_wake),
        )
        .route(
            "/api/taskflow/agents/hosts",
            get(host_runner::agent_list_runners),
        )
        .route(
            "/api/taskflow/agents/hosts/{runner_id}/wake",
            post(host_runner::agent_queue_wake),
        )
        .route(
            "/api/taskflow/host-runner/pending",
            get(host_runner::runner_poll_pending),
        )
        .route(
            "/api/taskflow/host-runner/events/{event_row_id}/receipt",
            post(host_runner::runner_post_receipt),
        )
        .route("/api/taskflow/recovery/{project}", get(recovery::recovery_brief))
        // #TSK1645 autonomous slices: mini-loop template, review loop, triage, lock-all.
        .route("/api/taskflow/workflows/templates/mini-loop", get(orchestration::mini_loop_template))
        .route("/api/taskflow/agents/workflows/templates/mini-loop", get(orchestration::agent_mini_loop_template))
        .route("/api/taskflow/review-loop/{project}", post(orchestration::schedule_review_loop))
        .route("/api/taskflow/agents/review-loop", post(orchestration::agent_schedule_review_loop))
        .route("/api/taskflow/triage/{project}", post(orchestration::triage_items))
        .route("/api/taskflow/agents/triage", post(orchestration::agent_triage_items))
        .route("/api/taskflow/hosts/{project}/lock-all", post(orchestration::lock_all_runners))
        // #TSK1645 (`bridges-ingest`): Meeting bundle ingest into tasks + tracks.
        .route("/api/taskflow/ingest/{project}/bundle", post(ingest::ingest_bundle))
        .route("/api/taskflow/agents/ingest/bundle", post(ingest::agent_ingest_bundle))
        // ProofSay STT authenticated proxy (#TSK1645 voice).
        .route("/api/taskflow/stt/status", get(stt::status))
        .route("/api/taskflow/stt/dictate", post(stt::dictate))
        // #TSK1645 (`measured-toolbox-benchmarks`): skill/script benchmark runs & leaderboard.
        .route(
            "/api/taskflow/benchmarks/{project}",
            get(benchmarks::list_benchmarks).post(benchmarks::record_benchmark),
        )
        .route(
            "/api/taskflow/agents/benchmarks",
            get(benchmarks::agent_list_benchmarks).post(benchmarks::agent_record_benchmark),
        )
        // #TSK1645 (`track-timeline-analytics`): Track shipping analytics.
        .route(
            "/api/taskflow/tracks/{project}/analytics",
            get(tracks::track_analytics),
        )
        .route(
            "/api/taskflow/agents/tracks/analytics",
            get(tracks::agent_track_analytics),
        )
        // #TSK1645 (`tracks-goals` + `backcast-truth-detector`): Tracks & checkpoints.
        .route(
            "/api/taskflow/tracks/{project}",
            get(tracks::list_tracks).post(tracks::create_track),
        )
        .route(
            "/api/taskflow/tracks/{project}/{track_id}",
            get(tracks::get_track)
                .patch(tracks::update_track)
                .delete(tracks::delete_track),
        )
        .route(
            "/api/taskflow/tracks/{project}/{track_id}/checkpoints",
            post(tracks::create_checkpoint),
        )
        .route(
            "/api/taskflow/agents/tracks",
            get(tracks::agent_list_tracks).post(tracks::agent_create_track),
        )
        .route(
            "/api/taskflow/agents/tracks/{track_id}",
            get(tracks::agent_get_track),
        )
        .route(
            "/api/taskflow/agents/tracks/{track_id}/checkpoints",
            post(tracks::agent_create_checkpoint),
        )
        // #TSK1639: Unified Agents Calendar & Wake-me timers (human + agent A2A).
        .route(
            "/api/taskflow/calendar/{project}",
            get(calendar::list_events).post(calendar::create_event),
        )
        .route(
            "/api/taskflow/calendar/{project}/agenda",
            get(calendar::project_agenda),
        )
        .route(
            "/api/taskflow/calendar/{project}/deliver",
            post(calendar::deliver_events),
        )
        .route(
            "/api/taskflow/calendar/{project}/events/{event_id}",
            get(calendar::get_event)
                .patch(calendar::update_event)
                .delete(calendar::delete_event),
        )
        .route(
            "/api/taskflow/calendar/{project}/events/{event_id}/ack",
            post(calendar::ack_event),
        )
        .route(
            "/api/taskflow/calendar/{project}/events/{event_id}/comment",
            post(calendar::comment_event),
        )
        .route(
            "/api/taskflow/calendar/{project}/events/{event_id}/snooze",
            post(calendar::snooze_event),
        )
        .route(
            "/api/taskflow/calendar/{project}/events/{event_id}/cancel",
            post(calendar::cancel_event),
        )
        .route(
            "/api/taskflow/calendar/{project}/events/{event_id}/run-now",
            post(calendar::run_now_event),
        )
        .route(
            "/api/taskflow/agents/calendar",
            get(calendar::agent_list_events).post(calendar::agent_create_event),
        )
        .route(
            "/api/taskflow/agents/calendar/agenda",
            get(calendar::agent_agenda),
        )
        .route(
            "/api/taskflow/agents/calendar/deliver",
            post(calendar::agent_deliver_events),
        )
        .route(
            "/api/taskflow/agents/calendar/{event_id}",
            umbral::web::patch(calendar::agent_update_event),
        )
        .route(
            "/api/taskflow/agents/calendar/{event_id}/ack",
            post(calendar::agent_ack_event),
        )
        .route(
            "/api/taskflow/agents/calendar/{event_id}/snooze",
            post(calendar::agent_snooze_event),
        )
        .route(
            "/api/taskflow/agents/calendar/{event_id}/cancel",
            post(calendar::agent_cancel_event),
        )
        .route(
            "/api/taskflow/agents/calendar/{event_id}/run-now",
            post(calendar::agent_run_now_event),
        )
        // #TSK1806: Account-level & Public Verified Skills.
        .route(
            "/api/taskflow/skills",
            get(skills::list_my_skills).post(skills::create_skill),
        )
        .route("/api/taskflow/skills/public", get(skills::list_public_skills))
        .route(
            "/api/taskflow/skills/moderation/queue",
            get(skills::moderation_queue),
        )
        .route(
            "/api/taskflow/skills/{skill_id}",
            get(skills::get_skill)
                .patch(skills::update_skill)
                .delete(skills::delete_skill),
        )
        .route(
            "/api/taskflow/skills/{skill_id}/submit",
            post(skills::submit_for_verification),
        )
        .route(
            "/api/taskflow/skills/{skill_id}/verify",
            post(skills::verify_skill),
        )
        // Agent surface for #TSK1806 MCP tools: list_skills, search_skills, read_skill.
        .route("/api/taskflow/agents/skills", get(skills::agent_list_skills))
        .route(
            "/api/taskflow/agents/skills/search",
            get(skills::agent_search_skills),
        )
        .route(
            "/api/taskflow/agents/skills/{skill_id}",
            get(skills::agent_read_skill),
        )
        // Human surface: list, one entry (full), versions, restore, status,
        // delete.
        .route("/api/taskflow/toolbox/{project}", get(views::list_entries))
        .route(
            "/api/taskflow/toolbox/{project}/entry/{name}",
            get(views::get_entry).post(views::save_entry).delete(views::delete_entry),
        )
        .route(
            "/api/taskflow/toolbox/{project}/entry/{name}/versions",
            get(views::list_versions),
        )
        .route(
            "/api/taskflow/toolbox/{project}/entry/{name}/versions/{version}",
            get(views::get_version).delete(views::delete_version),
        )
        .route(
            "/api/taskflow/toolbox/{project}/entry/{name}/versions/restore",
            post(views::restore_version),
        )
        .route(
            "/api/taskflow/toolbox/{project}/entry/{name}/status",
            post(views::set_status),
        )
        // #1097: "still true" — moves checked_at only.
        .route(
            "/api/taskflow/toolbox/{project}/entry/{name}/recheck",
            post(views::recheck),
        )
        // Agent surface: the MCP tools. `{name}` is a path segment, so an
        // entry name is the lookup key everywhere.
        .route("/api/taskflow/agents/toolbox", get(views::agent_list))
        .route(
            "/api/taskflow/agents/toolbox/{name}",
            get(views::agent_get).post(views::agent_save),
        )
        .route(
            "/api/taskflow/agents/toolbox/{name}/run",
            post(views::agent_report_run),
        )
        .route(
            "/api/taskflow/agents/toolbox/{name}/deprecate",
            post(views::agent_deprecate),
        )
        .route(
            "/api/taskflow/agents/toolbox/{name}/versions",
            get(views::agent_list_versions),
        )
        .route(
            "/api/taskflow/agents/toolbox/{name}/vet",
            post(views::agent_vet),
        )
        .route(
            "/api/taskflow/agents/toolbox/{name}/recheck",
            post(views::agent_recheck),
        )
        .route(
            "/api/taskflow/agents/toolbox/{name}/versions/{version}",
            get(views::agent_get_version),
        )
}
