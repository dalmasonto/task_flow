/// Tracks / Goals + Backcast truth-detector API client (#TSK1645).
/// Mirrors backend/plugins/taskflow-toolbox/src/tracks.rs.
import { API_BASE_URL, withBearer } from "@/lib/auth-api"

export type TrackStatus = "active" | "paused" | "completed" | "escalated"
export type TrackCheckpointVerdict = "closer" | "unchanged" | "further"
export type TrackTruthFlag = "on_track" | "warning" | "escalated"

export type TrackCheckpoint = {
  id: number
  track_id: number
  project_id: number
  round: number
  verdict: TrackCheckpointVerdict
  evidence_markdown: string
  next_best_step: string
  created_by_user_id: number | null
  created_by_agent_id: number | null
  created_at: string | null
}

export type Track = {
  id: number
  project_id: number
  title: string
  north_star: string
  success_criteria: string
  status: TrackStatus
  round_count: number
  consecutive_non_advancing: number
  truth_flag: TrackTruthFlag
  linked_task_ids: number[]
  budget_tokens: number | null
  budget_minutes: number | null
  linked_channel_id: number | null
  created_by_user_id: number | null
  created_by_agent_id: number | null
  created_at: string | null
  updated_at: string | null
  checkpoints?: TrackCheckpoint[]
}

export type CreateTrackInput = {
  title: string
  north_star?: string
  success_criteria?: string
  linked_task_ids?: number[]
  budget_tokens?: number | null
  budget_minutes?: number | null
  linked_channel_id?: number | null
}

export type CreateCheckpointInput = {
  verdict: TrackCheckpointVerdict
  evidence_markdown?: string
  next_best_step?: string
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

export function listTracks(projectId: number, status?: TrackStatus): Promise<{ tracks: Track[] }> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : ""
  return req(`/api/taskflow/tracks/${projectId}${qs}`)
}

export function getTrack(projectId: number, trackId: number): Promise<Track> {
  return req(`/api/taskflow/tracks/${projectId}/${trackId}`)
}

export function createTrack(projectId: number, input: CreateTrackInput): Promise<Track> {
  return req(`/api/taskflow/tracks/${projectId}`, {
    method: "POST",
    body: JSON.stringify(input),
  })
}

export function updateTrack(
  projectId: number,
  trackId: number,
  input: Partial<CreateTrackInput> & { status?: TrackStatus },
): Promise<Track> {
  return req(`/api/taskflow/tracks/${projectId}/${trackId}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  })
}

export function deleteTrack(projectId: number, trackId: number): Promise<{ deleted: number }> {
  return req(`/api/taskflow/tracks/${projectId}/${trackId}`, {
    method: "DELETE",
  })
}

export function createCheckpoint(
  projectId: number,
  trackId: number,
  input: CreateCheckpointInput,
): Promise<{ checkpoint: TrackCheckpoint; track: Track }> {
  return req(`/api/taskflow/tracks/${projectId}/${trackId}/checkpoints`, {
    method: "POST",
    body: JSON.stringify(input),
  })
}

export type TrackAnalytics = {
  project_id: number
  tracks: { total: number; active: number; paused: number; completed: number; escalated: number }
  checkpoints: { total: number; closer: number; unchanged: number; further: number }
  shipping: { linked_tasks_total: number; linked_tasks_done: number; completion_rate: number }
}

export function getTrackAnalytics(projectId: number): Promise<TrackAnalytics> {
  return req(`/api/taskflow/tracks/${projectId}/analytics`)
}
