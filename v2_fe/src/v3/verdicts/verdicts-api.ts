/// API client for Verdict Inbox & Recovery Brief (#TSK1645).
/// Mirrors taskflow-agents/src/verdicts.rs and taskflow-toolbox/src/recovery.rs.
import { API_BASE_URL, withBearer } from "@/lib/auth-api"

export type VerdictItem = {
  kind: string
  subkind?: string
  id: number
  project?: number
  project_name?: string
  task_id?: number | null
  linked_task_id?: number | null
  channel_id?: number | null
  agent_id?: number | null
  owner_agent_id?: number | null
  agent_label?: string | null
  title?: string
  summary?: string
  liveness: "live" | "orphaned"
  stakes?: "high" | "medium" | "low" | string
  age_seconds: number
  created_at?: string | null
  scheduled_at?: string | null
  action?: string
  target_ref?: string
}

export type VerdictInbox = {
  generated_at: string
  live_window_minutes: number
  counts: {
    total: number
    live: number
    orphaned: number
    approvals: number
    reviews: number
    prompts: number
    overdue_events: number
  }
  live: VerdictItem[]
  orphaned: VerdictItem[]
}

export type RecoveryBrief = {
  project_id: number
  generated_at: string
  thresholds: { stale_ask_hours: number; agent_stale_minutes: number }
  summary: {
    orphaned_tasks: number
    overdue_events: number
    stale_asks: number
    total_open_items: number
  }
  orphaned_in_progress_tasks: {
    id: number
    title: string
    reason: string
    assigned_agent_id?: number | null
    assignee_label?: string | null
  }[]
  overdue_calendar_events: {
    id: number
    title: string
    overdue_seconds: number
    scheduled_at?: string | null
    linked_task_id?: number | null
  }[]
  stale_asks: {
    message_id: number
    channel_id: number
    task_id?: number | null
    sender_label: string
    age_hours: number
    preview: string
    question_count: number
  }[]
}

export async function fetchVerdictInbox(projectId?: number | null, signal?: AbortSignal): Promise<VerdictInbox> {
  const qs = projectId ? `?project=${projectId}&include_all=true` : "?include_all=true"
  const res = await fetch(`${API_BASE_URL}/api/taskflow/verdicts${qs}`, withBearer({ signal }))
  if (!res.ok) throw new Error(`Couldn't load verdicts (${res.status})`)
  return (await res.json()) as VerdictInbox
}

export async function fetchRecoveryBrief(projectId: number, signal?: AbortSignal): Promise<RecoveryBrief> {
  const res = await fetch(`${API_BASE_URL}/api/taskflow/recovery/${projectId}`, withBearer({ signal }))
  if (!res.ok) throw new Error(`Couldn't load recovery brief (${res.status})`)
  return (await res.json()) as RecoveryBrief
}

export async function cancelVerdictPrompt(promptId: number): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/taskflow/prompts/${promptId}/cancel`, withBearer({ method: "POST" }))
  if (!res.ok) throw new Error(`Couldn't cancel prompt (${res.status})`)
}

export async function cancelVerdictReviewRequest(requestId: number): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/taskflow/review-requests/${requestId}/cancel`, withBearer({ method: "POST" }))
  if (!res.ok) throw new Error(`Couldn't cancel review request (${res.status})`)
}

export async function releaseOrphanedTask(taskId: number): Promise<void> {
  const res = await fetch(
    `${API_BASE_URL}/api/taskflow_task/${taskId}/`,
    withBearer({
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        status: "not_started",
        assigned_agent_id: null,
        assigned_user: null,
        assignee_label: null,
      }),
    }),
  )
  if (!res.ok) throw new Error(`Couldn't release task (${res.status})`)
}
