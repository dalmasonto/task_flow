/// Rules for the v3 board (tested in board-logic.test.ts): what a card shows
/// and which tasks the filter chips keep. Live data only; a field with no data
/// is left off the card rather than faked.
import type { TaskflowAgent, TaskflowTask } from "@/api/client"
import { matchesBoardSearch } from "@/lib/board-filter"
import type { Priority, Task } from "@/lib/workspace-view"

import { statusOf, STATUS_ORDER, type TaskStatus } from "../lib/task-status"

import { guessModel, type ModelId } from "../components/actor-models"

export type CardAssignee = { name: string; model: ModelId | null; isAgent: boolean }

export type CardInfo = {
  id: string
  title: string
  priority: Priority
  assignee: CardAssignee | null
  gate: string | null
  repo: string | null
  files: number
  due: { label: string; overdue: boolean } | null
  updatedAt: string | null
  /// Time left on the claim lease ("42m"), for a claimed task that's active.
  lease: string | null
  /// #1129: ids of this task's OPEN blockers (a `blocks` source not yet done),
  /// sorted. Empty when unblocked or the blocker isn't in the loaded slice.
  blockedBy: number[]
  /// #1495: the survivor this task is a duplicate of (source of a
  /// `duplicates` relation), or null.
  duplicateOf: number | null
}

/// #1126: minutes left on an agent's claim, or null when no lease applies.
/// Only active work is released (`not_started`, `in_progress`), and the lease
/// runs from `max(agent.last_seen_at, task.updated_at)`; any heartbeat or edit
/// renews it. Negative means the sweep will release it soon.
export function leaseLeft(raw: Pick<TaskflowTask, "assigned_agent_id" | "status" | "updated_at"> | undefined, agent: Pick<TaskflowAgent, "last_seen_at"> | undefined, leaseMinutes: number | null, now: number): number | null {
  if (!raw || raw.assigned_agent_id == null || leaseMinutes == null) return null
  if (raw.status !== "not_started" && raw.status !== "in_progress") return null
  const anchor = Math.max(Date.parse(agent?.last_seen_at ?? "") || 0, Date.parse(raw.updated_at ?? "") || 0)
  if (!anchor) return null
  // Rounded up, so a claim with 40 s left reads "1m", not "Releasing".
  return Math.ceil((anchor + leaseMinutes * 60_000 - now) / 60_000)
}

/// "42m" / "1h 5m" / "Releasing" for the card chip.
export function leaseLabel(left: number | null): string | null {
  if (left == null) return null
  if (left <= 0) return "Releasing"
  if (left < 60) return `${left}m`
  return `${Math.floor(left / 60)}h ${left % 60}m`
}

const DAY = 86_400_000

function dueLabel(iso: string, now: number): { label: string; overdue: boolean } | null {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return null
  const label = new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", ...(Math.abs(t - now) > 300 * DAY ? { year: "numeric" } : {}) })
  return { label, overdue: t < now }
}

/// Older tasks store a placeholder sentence instead of leaving the gate empty;
/// that isn't a gate.
function realGate(gate: string | null | undefined): string | null {
  const g = gate?.trim() ?? ""
  return !g || /^no review gate/i.test(g) ? null : g
}

export function cardInfo(task: Task, raw: TaskflowTask | undefined, agents: TaskflowAgent[], files: number, now: number, leaseMinutes: number | null = null, blockedBy: readonly number[] = [], duplicateOf: number | null = null): CardInfo {
  let assignee: CardAssignee | null = null
  const agent = raw?.assigned_agent_id != null ? agents.find((a) => a.id === raw.assigned_agent_id) : undefined
  if (raw?.assigned_agent_id != null) {
    const name = agent?.display_name ?? raw.assignee_label ?? "Agent"
    assignee = { name, model: guessModel(agent?.runtime) ?? guessModel(name), isAgent: true }
  } else if (raw?.assigned_user != null) {
    assignee = { name: raw.assignee_label ?? "Member", model: null, isAgent: false }
  }
  return {
    id: task.id,
    title: task.title,
    priority: task.priority,
    assignee,
    gate: realGate(raw?.review_gate),
    // "owner/name" reads as just "name" on a card.
    repo: raw?.github_repo ? (raw.github_repo.split("/").pop() ?? raw.github_repo) : null,
    files,
    due: raw?.due_at && task.status !== "done" ? dueLabel(raw.due_at, now) : null,
    updatedAt: raw?.updated_at ?? raw?.created_at ?? null,
    lease: leaseLabel(leaseLeft(raw, agent, leaseMinutes, now)),
    blockedBy: [...blockedBy],
    duplicateOf,
  }
}

/// Who a task is assigned to: a group, or one agent (`agent:<id>`) or person
/// (`user:<id>`).
export type AssigneeFilter = "all" | "agents" | "people" | "unassigned" | "mine" | `agent:${number}` | `user:${number}`

export type DueFilter = "any" | "overdue" | "week" | "none"

/// The board's filter. It narrows the cards INSIDE every column; it never
/// hides a column (a task assigned to me can be in any of them).
export type BoardFilter = { search: string; priorities: Priority[]; assignee: AssigneeFilter; repo: string | "all"; due: DueFilter }

export const EMPTY_FILTER: BoardFilter = { search: "", priorities: [], assignee: "all", repo: "all", due: "any" }

/// How many of the popover's filters are set (search lives outside it).
export function filterCount(f: BoardFilter): number {
  return (f.priorities.length > 0 ? 1 : 0) + (f.assignee !== "all" ? 1 : 0) + (f.repo !== "all" ? 1 : 0) + (f.due !== "any" ? 1 : 0)
}

export function filterIsActive(f: BoardFilter): boolean {
  return f.search.trim() !== "" || filterCount(f) > 0
}

/// "#12" or "12": a search by id, which the server can't filter on.
const ID_SEARCH = /^#?\d+$/

function matchesAssignee(raw: TaskflowTask | undefined, who: AssigneeFilter, me: number | null): boolean {
  if (who.startsWith("agent:")) return raw?.assigned_agent_id === Number(who.slice(6))
  if (who.startsWith("user:")) return raw?.assigned_user === Number(who.slice(5))
  switch (who) {
    case "agents":
      return raw?.assigned_agent_id != null
    case "people":
      return raw?.assigned_user != null
    case "unassigned":
      return raw?.assigned_agent_id == null && raw?.assigned_user == null
    case "mine":
      return me != null && raw?.assigned_user === me
    default:
      return true
  }
}

const WEEK = 7 * DAY

/// A closed task isn't overdue or coming due: its date is history.
const CLOSED: TaskStatus[] = ["done", "archived"]
const OPEN_STATUSES = STATUS_ORDER.filter((s) => !CLOSED.includes(s))

function matchesDue(raw: TaskflowTask | undefined, status: TaskStatus, due: DueFilter, now: number): boolean {
  if (due === "any") return true
  const t = raw?.due_at ? Date.parse(raw.due_at) : NaN
  if (due === "none") return !Number.isFinite(t)
  if (!Number.isFinite(t) || CLOSED.includes(status)) return false
  return due === "overdue" ? t < now : t >= now && t < now + WEEK
}

export function filterBoard(tasks: Task[], rawById: Map<string, TaskflowTask>, f: BoardFilter, me: number | null, now = Date.now()): Task[] {
  return tasks.filter((t) => {
    const raw = rawById.get(t.id)
    return (
      (f.priorities.length === 0 || f.priorities.includes(t.priority)) &&
      (f.repo === "all" || raw?.github_repo === f.repo) &&
      matchesAssignee(raw, f.assignee, me) &&
      matchesDue(raw, statusOf(t), f.due, now) &&
      matchesBoardSearch(t, f.search)
    )
  })
}

/// The same filter as REST query params, so each column's page and COUNT come
/// from the server (counting only what's loaded made "4" sit over an empty
/// column). An id search can't be expressed and stays client-side.
export function filterParams(f: BoardFilter, me: number | null, now = Date.now()): Record<string, string | number | boolean> {
  const p: Record<string, string | number | boolean> = {}
  const q = f.search.trim()
  if (q && !ID_SEARCH.test(q)) p.title__icontains = q
  if (f.priorities.length) p.priority__in = f.priorities.join(",")
  if (f.repo !== "all") p.github_repo = f.repo
  const who = f.assignee
  if (who.startsWith("agent:")) p.assigned_agent_id = Number(who.slice(6))
  else if (who.startsWith("user:")) p.assigned_user = Number(who.slice(5))
  else if (who === "agents") p.assigned_agent_id__isnull = false
  else if (who === "people") p.assigned_user__isnull = false
  else if (who === "mine") p.assigned_user = me ?? -1
  else if (who === "unassigned") {
    p.assigned_agent_id__isnull = true
    p.assigned_user__isnull = true
  }
  const iso = (ms: number) => new Date(ms).toISOString()
  if (f.due === "none") p.due_at__isnull = true
  else if (f.due === "overdue" || f.due === "week") {
    if (f.due === "overdue") p.due_at__lt = iso(now)
    else {
      p.due_at__gte = iso(now)
      p.due_at__lt = iso(now + WEEK)
    }
    // With the column's own `status`, a closed column counts 0.
    p.status__in = OPEN_STATUSES.join(",")
  }
  return p
}

/// Whether the server can count this filter exactly (an id search can't).
export function serverCounts(f: BoardFilter): boolean {
  return !ID_SEARCH.test(f.search.trim())
}

/// Read a saved filter, including the older shape (single `priority`,
/// `statuses`), keeping what still applies.
export function readFilter(saved: unknown): BoardFilter {
  if (!saved || typeof saved !== "object") return EMPTY_FILTER
  const o = saved as Partial<BoardFilter> & { priority?: string }
  const priorities = Array.isArray(o.priorities) ? o.priorities : o.priority && o.priority !== "all" ? [o.priority as Priority] : []
  return {
    search: typeof o.search === "string" ? o.search : "",
    priorities,
    assignee: (o.assignee as AssigneeFilter) ?? "all",
    repo: typeof o.repo === "string" ? o.repo : "all",
    due: (["any", "overdue", "week", "none"] as const).includes(o.due as DueFilter) ? (o.due as DueFilter) : "any",
  }
}

/// The repos on loaded tasks, for the repo filter.
export function boardRepos(raws: Iterable<TaskflowTask>): string[] {
  const set = new Set<string>()
  for (const r of raws) if (r.github_repo) set.add(r.github_repo)
  return [...set].sort()
}
