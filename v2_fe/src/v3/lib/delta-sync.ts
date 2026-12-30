/// #TSK1029 / #TSK1081: Frontend delta-sync client & pure merge helper against
/// `GET /api/taskflow/sync/{project}` (backend: taskflow-toolbox/src/sync.rs).
import { API_BASE_URL, withBearer } from "@/lib/auth-api"

export type SyncResourceName = "tasks" | "agents" | "channels"

export type SyncResourceDelta<T extends { id: number } = { id: number; [key: string]: unknown }> = {
  upserted: T[]
  deleted: number[]
}

export type DeltaSyncResponse = {
  project_id: number
  cursor: string
  incremental: boolean
  tasks?: SyncResourceDelta
  agents?: SyncResourceDelta
  channels?: SyncResourceDelta
}

export type DeltaCursorStore = {
  getCursor: (projectId: number) => Promise<string | null>
  setCursor: (projectId: number, cursor: string) => Promise<void>
}

export async function fetchDeltaSync(
  projectId: number,
  opts: { updatedSince?: string | null; resources?: SyncResourceName[]; signal?: AbortSignal } = {},
): Promise<DeltaSyncResponse> {
  const sp = new URLSearchParams()
  if (opts.updatedSince) sp.set("updated_since", opts.updatedSince)
  if (opts.resources?.length) sp.set("resources", opts.resources.join(","))
  const qs = sp.toString() ? `?${sp.toString()}` : ""
  const res = await fetch(`${API_BASE_URL}/api/taskflow/sync/${projectId}${qs}`, withBearer({ signal: opts.signal }))
  if (!res.ok) throw new Error(`Delta sync failed (${res.status})`)
  return (await res.json()) as DeltaSyncResponse
}

/// Apply one resource delta (`upserted` + `deleted` tombstones) onto a cached
/// list. On a full (non-incremental) sync, replaces the entire list with
/// `upserted` minus any `deleted` IDs.
export function applyDeltaSlice<T extends { id: number }>(
  existing: T[],
  delta: SyncResourceDelta<T> | undefined,
  incremental: boolean,
): T[] {
  if (!delta) return existing
  const deleted = new Set(delta.deleted)
  if (!incremental) {
    return delta.upserted.filter((item) => !deleted.has(item.id))
  }
  const byId = new Map<number, T>()
  for (const item of existing) {
    if (!deleted.has(item.id)) byId.set(item.id, item)
  }
  for (const item of delta.upserted) {
    if (!deleted.has(item.id)) byId.set(item.id, item)
  }
  return Array.from(byId.values())
}

/// Fetch the next delta using the stored cursor, save the new cursor, and
/// return the response so callers can merge into Dexie / React state.
export async function pullProjectDelta(
  projectId: number,
  cursorStore: DeltaCursorStore,
  resources: SyncResourceName[] = ["tasks", "agents", "channels"],
  signal?: AbortSignal,
): Promise<DeltaSyncResponse> {
  const updatedSince = await cursorStore.getCursor(projectId)
  const delta = await fetchDeltaSync(projectId, { updatedSince, resources, signal })
  if (delta.cursor) {
    await cursorStore.setCursor(projectId, delta.cursor)
  }
  return delta
}
