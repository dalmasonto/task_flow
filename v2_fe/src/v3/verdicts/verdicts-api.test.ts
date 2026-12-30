import { describe, expect, it, vi, afterEach } from "vitest"

import { fetchRecoveryBrief, fetchVerdictInbox } from "./verdicts-api"

describe("verdicts-api (#TSK1645)", () => {
  afterEach(() => vi.restoreAllMocks())

  it("loads verdict inbox with include_all and project filter", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        generated_at: "2026-12-30T12:00:00Z",
        live_window_minutes: 10,
        counts: { total: 1, live: 0, orphaned: 1, approvals: 0, reviews: 0, prompts: 0, overdue_events: 1 },
        live: [],
        orphaned: [{ kind: "overdue_event", id: 7, project: 2, linked_task_id: 42, owner_agent_id: 5, liveness: "orphaned", age_seconds: 120 }],
      }),
    })
    vi.stubGlobal("fetch", fetchMock)

    const inbox = await fetchVerdictInbox(2)
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/taskflow/verdicts?project=2&include_all=true")
    expect(inbox.orphaned[0].linked_task_id).toBe(42)
    expect(inbox.orphaned[0].owner_agent_id).toBe(5)
    expect(inbox.orphaned[0].project).toBe(2)
  })

  it("loads recovery brief with task id field", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        project_id: 2,
        generated_at: "2026-12-30T12:00:00Z",
        thresholds: { stale_ask_hours: 24, agent_stale_minutes: 30 },
        summary: { orphaned_tasks: 1, overdue_events: 0, stale_asks: 0, total_open_items: 1 },
        orphaned_in_progress_tasks: [{ id: 99, title: "Stuck task", reason: "agent_offline" }],
        overdue_calendar_events: [],
        stale_asks: [],
      }),
    })
    vi.stubGlobal("fetch", fetchMock)

    const brief = await fetchRecoveryBrief(2)
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/taskflow/recovery/2")
    expect(brief.orphaned_in_progress_tasks[0].id).toBe(99)
  })
})
