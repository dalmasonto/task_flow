/// Host Wake Runners & Security API client (#TSK1645).
/// Mirrors backend/plugins/taskflow-toolbox/src/host_runner.rs.
import { API_BASE_URL, withBearer } from "@/lib/auth-api"

export type HostWakeStatus =
  | "pending"
  | "dispatched"
  | "delivered"
  | "failed"
  | "rejected"

export type HostRunner = {
  id: number
  project_id: number
  name: string
  key_prefix: string
  allowed_profiles: string[]
  allowed_actions: string[]
  revoked: boolean
  revoked_at: string | null
  last_seen_at: string | null
  created_by_user_id: number | null
  created_at: string | null
}

export type HostWakeEvent = {
  id: number
  runner_id: number
  project_id: number
  event_id: string
  action: string
  target_profile: string | null
  note: string
  status: HostWakeStatus
  requested_by_user_id: number | null
  requested_by_agent_id: number | null
  receipt_note: string | null
  dispatched_at: string | null
  completed_at: string | null
  created_at: string | null
}

export type CreateRunnerInput = {
  name: string
  allowed_profiles?: string[]
  allowed_actions?: string[]
}

export type QueueWakeInput = {
  event_id?: string
  action: string
  target_profile?: string
  note?: string
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(
    `${API_BASE_URL}${path}`,
    withBearer({
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers as Record<string, string> | undefined),
      },
    }),
  )
  if (!res.ok) {
    let message = `HTTP ${res.status}`
    try {
      const data = await res.json()
      message = data?.error ?? data?.detail ?? message
    } catch {
      // ignore parse failure
    }
    throw new Error(message)
  }
  return res.json() as Promise<T>
}

export function listHostRunners(
  projectId: number,
): Promise<{ runners: HostRunner[]; recent_events: HostWakeEvent[] }> {
  return req(`/api/taskflow/hosts/${projectId}`)
}

export function createHostRunner(
  projectId: number,
  input: CreateRunnerInput,
): Promise<{ runner: HostRunner; key: string }> {
  return req(`/api/taskflow/hosts/${projectId}`, {
    method: "POST",
    body: JSON.stringify(input),
  })
}

export function updateHostRunner(
  projectId: number,
  runnerId: number,
  input: Partial<CreateRunnerInput>,
): Promise<HostRunner> {
  return req(`/api/taskflow/hosts/${projectId}/${runnerId}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  })
}

export function revokeHostRunner(
  projectId: number,
  runnerId: number,
): Promise<HostRunner> {
  return req(`/api/taskflow/hosts/${projectId}/${runnerId}/revoke`, {
    method: "POST",
    body: JSON.stringify({}),
  })
}

export function queueHostWake(
  projectId: number,
  runnerId: number,
  input: QueueWakeInput,
): Promise<{ deduped: boolean; event: HostWakeEvent }> {
  return req(`/api/taskflow/hosts/${projectId}/${runnerId}/wake`, {
    method: "POST",
    body: JSON.stringify(input),
  })
}

export function listHostAudit(
  projectId: number,
  runnerId?: number,
): Promise<{ events: HostWakeEvent[] }> {
  const qs = runnerId ? `?runner_id=${runnerId}` : ""
  return req(`/api/taskflow/hosts/${projectId}/audit${qs}`)
}

export function lockAllHostRunners(
  projectId: number,
): Promise<{ project_id: number; locked_count: number; locked_at: string }> {
  return req(`/api/taskflow/hosts/${projectId}/lock-all`, {
    method: "POST",
    body: JSON.stringify({}),
  })
}
