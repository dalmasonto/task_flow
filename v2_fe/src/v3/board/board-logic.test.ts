import { describe, expect, it } from "vitest"

import type { TaskflowAgent, TaskflowTask } from "@/api/client"
import type { Task } from "@/lib/workspace-view"

import { boardRepos, cardInfo, EMPTY_FILTER, filterBoard, filterIsActive, filterParams, leaseLabel, leaseLeft, readFilter } from "./board-logic"

const task = (id: string, extra: Partial<Task> = {}) =>
  ({ id, title: `Task ${id}`, priority: "normal", status: "in_progress", owner: "", operatorName: "", tags: [], ...extra }) as Task
const raw = (id: number, extra: Partial<TaskflowTask> = {}) =>
  ({ id, assigned_agent_id: null, assigned_user: null, assignee_label: null, review_gate: null, github_repo: null, due_at: null, ...extra }) as TaskflowTask
const now = Date.parse("2026-11-08T12:00:00Z")

describe("cardInfo", () => {
  it("names an agent assignee with its model, and shortens the repo", () => {
    const agents = [{ id: 5, display_name: "reviewer (codex)", runtime: "codex" }] as TaskflowAgent[]
    const c = cardInfo(task("7"), raw(7, { assigned_agent_id: 5, github_repo: "dalmasonto/task_flow", review_gate: " codex review " }), agents, 2, now)
    expect(c.assignee).toEqual({ name: "reviewer (codex)", model: "codex", isAgent: true })
    expect([c.repo, c.gate, c.files]).toEqual(["task_flow", "codex review", 2])
  })
  it("marks an overdue open task, and drops the due date once done", () => {
    expect(cardInfo(task("1"), raw(1, { due_at: "2026-11-01T00:00:00Z" }), [], 0, now).due?.overdue).toBe(true)
    expect(cardInfo(task("1", { status: "done" }), raw(1, { due_at: "2026-11-01T00:00:00Z" }), [], 0, now).due).toBeNull()
  })
  it("treats the old placeholder gate as no gate", () => {
    expect(cardInfo(task("4"), raw(4, { review_gate: "No review gate defined." }), [], 0, now).gate).toBeNull()
  })
  it("leaves unknown fields off instead of inventing them", () => {
    const c = cardInfo(task("3"), undefined, [], 0, now)
    expect([c.assignee, c.gate, c.repo, c.due]).toEqual([null, null, null, null])
    expect(c.blockedBy).toEqual([])
  })
  it("carries open blockers for the card chip (#1129)", () => {
    const c = cardInfo(task("3"), raw(3), [], 0, now, null, [12, 30])
    expect(c.blockedBy).toEqual([12, 30])
    expect(c.duplicateOf).toBeNull()
  })
  it("carries the duplicate survivor for the card chip (#1495)", () => {
    expect(cardInfo(task("3"), raw(3), [], 0, now, null, [], 41).duplicateOf).toBe(41)
  })
})

describe("filterBoard", () => {
  const tasks = [task("1", { priority: "high" }), task("2"), task("3")]
  const raws = new Map([
    ["1", raw(1, { assigned_agent_id: 5, github_repo: "a/x" })],
    ["2", raw(2, { assigned_user: 9, github_repo: "a/y" })],
    ["3", raw(3)],
  ])
  const ids = (f: Partial<typeof EMPTY_FILTER>, me: number | null = 9) => filterBoard(tasks, raws, { ...EMPTY_FILTER, ...f }, me).map((t) => t.id)
  it("filters by who it's assigned to", () => {
    expect(ids({ assignee: "agents" })).toEqual(["1"])
    expect(ids({ assignee: "people" })).toEqual(["2"])
    expect(ids({ assignee: "unassigned" })).toEqual(["3"])
    expect(ids({ assignee: "mine" })).toEqual(["2"])
    expect(ids({ assignee: "mine" }, null)).toEqual([])
  })
  it("combines priority, repo and search", () => {
    expect(ids({ priorities: ["high"] })).toEqual(["1"])
    expect(ids({ priorities: ["high", "normal"] })).toEqual(["1", "2", "3"])
    expect(ids({ assignee: "agent:5" })).toEqual(["1"])
    expect(ids({ assignee: "user:9" })).toEqual(["2"])
    expect(ids({ repo: "a/y" })).toEqual(["2"])
    expect(ids({ search: "#3" })).toEqual(["3"])
    expect(filterIsActive(EMPTY_FILTER)).toBe(false)
    expect(filterIsActive({ ...EMPTY_FILTER, search: " x " })).toBe(true)
  })
  it("lists repos only from loaded tasks", () => {
    expect(boardRepos(raws.values())).toEqual(["a/x", "a/y"])
  })
})

describe("filterParams", () => {
  const now = Date.parse("2026-11-25T00:00:00Z")
  it("says the same thing to the server", () => {
    expect(filterParams(EMPTY_FILTER, 9, now)).toEqual({})
    expect(filterParams({ ...EMPTY_FILTER, assignee: "mine", priorities: ["high", "low"], search: "login" }, 9, now)).toEqual({
      assigned_user: 9,
      priority__in: "high,low",
      title__icontains: "login",
    })
    expect(filterParams({ ...EMPTY_FILTER, assignee: "unassigned" }, 9, now)).toEqual({ assigned_agent_id__isnull: true, assigned_user__isnull: true })
    expect(filterParams({ ...EMPTY_FILTER, due: "overdue" }, 9, now)).toEqual({
      due_at__lt: "2026-11-25T00:00:00.000Z",
      status__in: "not_started,in_progress,paused,blocked,partial_done",
    })
  })
  it("never calls a closed task overdue", () => {
    const due = "2026-11-01T00:00:00Z"
    const ts = [task("1", { status: "done" }), task("2", { status: "in_progress" })]
    const rs = new Map([["1", raw(1, { due_at: due })], ["2", raw(2, { due_at: due })]])
    expect(filterBoard(ts, rs, { ...EMPTY_FILTER, due: "overdue" }, 9, now).map((t) => t.id)).toEqual(["2"])
  })
  it("leaves an id search to the client", () => {
    expect(filterParams({ ...EMPTY_FILTER, search: "#12" }, 9, now)).toEqual({})
  })
  it("reads the older saved shape", () => {
    expect(readFilter({ search: "x", priority: "high", assignee: "mine", repo: "all", statuses: ["blocked"] })).toEqual({ ...EMPTY_FILTER, search: "x", priorities: ["high"], assignee: "mine" })
  })
})

describe("leaseLeft / leaseLabel (#1126)", () => {
  const now = Date.parse("2026-11-08T12:00:00Z")
  const raw = (status: string, updated: string, agent: number | null = 7) => ({ assigned_agent_id: agent, status, updated_at: updated }) as Parameters<typeof leaseLeft>[0]
  it("runs from the later of the heartbeat and the last edit", () => {
    expect(leaseLeft(raw("in_progress", "2026-11-08T11:40:00Z"), { last_seen_at: "2026-11-08T11:50:00Z" }, 30, now)).toBe(20)
    expect(leaseLeft(raw("in_progress", "2026-11-08T11:55:00Z"), { last_seen_at: "2026-11-08T11:00:00Z" }, 30, now)).toBe(25)
    expect(leaseLeft(raw("not_started", "2026-11-08T11:00:00Z"), undefined, 30, now)).toBe(-30)
    expect(leaseLeft(raw("in_progress", "2026-11-08T11:30:40Z"), undefined, 30, now)).toBe(1)
  })
  it("applies only to claimed active work", () => {
    expect(leaseLeft(raw("partial_done", "2026-11-08T11:55:00Z"), undefined, 30, now)).toBeNull()
    expect(leaseLeft(raw("blocked", "2026-11-08T11:55:00Z"), undefined, 30, now)).toBeNull()
    expect(leaseLeft(raw("in_progress", "2026-11-08T11:55:00Z", null), undefined, 30, now)).toBeNull()
    expect(leaseLeft(raw("in_progress", "2026-11-08T11:55:00Z"), undefined, null, now)).toBeNull()
  })
  it("labels it", () => {
    expect(leaseLabel(42)).toBe("42m")
    expect(leaseLabel(65)).toBe("1h 5m")
    expect(leaseLabel(0)).toBe("Releasing")
    expect(leaseLabel(null)).toBeNull()
  })
})
