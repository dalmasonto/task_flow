/// #1081 phase 1: the last project list + core workspace, kept in IndexedDB per
/// user, so a reload paints the sidebar, the project and its rosters at once
/// instead of after two round trips in a row on a slow link.
///
/// Only the CORE workspace is stored (what `fetchTaskflowWorkspace` returns:
/// project, members, invites, task sessions, agents — every slice array is
/// empty there). Slices are not snapshotted, so nothing stale can stick to a
/// board or a chat: they load fresh, as before. A cache, never the truth: the
/// network answer always replaces it, and sign-out wipes it.

import Dexie, { type Table } from "dexie"

import type { TaskflowProjectSummary, TaskflowWorkspace } from "@/lib/taskflow-api"

type Snapshot = {
  userId: number
  savedAt: string
  summary: TaskflowProjectSummary
  workspace: TaskflowWorkspace
}

class SnapshotDb extends Dexie {
  snapshots!: Table<Snapshot, number>
  constructor() {
    super("taskflow_workspace_snapshot")
    // Bump the version to drop the stored shape when it changes.
    this.version(1).stores({ snapshots: "userId" })
  }
}

let db: SnapshotDb | null | undefined
function snapshotDb(): SnapshotDb | null {
  if (db !== undefined) return db
  try {
    db = typeof indexedDB === "undefined" ? null : new SnapshotDb()
  } catch {
    db = null
  }
  return db
}

/// The fields `fetchTaskflowWorkspace` fills; everything else is a slice.
export const CORE_WORKSPACE_KEYS = ["project", "members", "invites", "taskSessions", "agents"] as const

export async function readSnapshot(userId: number): Promise<Snapshot | null> {
  const d = snapshotDb()
  if (!d) return null
  try {
    return (await d.snapshots.get(userId)) ?? null
  } catch {
    return null
  }
}

export async function writeSnapshot(
  userId: number,
  summary: TaskflowProjectSummary,
  workspace: TaskflowWorkspace
): Promise<void> {
  const d = snapshotDb()
  if (!d) return
  try {
    // Keep a channel list already stored for this project: the core workspace
    // never carries one, and dropping it would undo writeSnapshotChannels.
    const previous = await d.snapshots.get(userId)
    const keep =
      previous?.workspace.project.id === workspace.project.id && previous.workspace.agentChannelsLoaded
        ? {
            agentChannels: previous.workspace.agentChannels,
            agentChannelMembers: previous.workspace.agentChannelMembers,
            agentChannelsLoaded: true,
          }
        : {}
    await d.snapshots.put({ userId, savedAt: new Date().toISOString(), summary, workspace: { ...workspace, ...keep } })
  } catch {
    /* quota or a closed DB: the next reload is just not instant */
  }
}

/// Fold a fresh CORE workspace into one that was painted from the snapshot:
/// the core fields are replaced, and every slice the page already loaded fresh
/// in the meantime is kept (refetching them would double the requests on the
/// very slow link this exists for).
export function mergeFreshCore(current: TaskflowWorkspace, fresh: TaskflowWorkspace): TaskflowWorkspace {
  const next = { ...current }
  for (const key of CORE_WORKSPACE_KEYS) {
    ;(next as Record<string, unknown>)[key] = fresh[key]
  }
  return next
}

/// #1081: also keep the project's channel list + rosters, so a reload of a chat
/// route can pick the open conversation (and paint its cached messages) before
/// the 6-request chat slice answers. The chat slice REPLACES these arrays when
/// it lands (App spreads the slice over the workspace), so a stale channel
/// cannot outlive the next load.
export async function writeSnapshotChannels(
  userId: number,
  projectId: number,
  channels: TaskflowWorkspace["agentChannels"],
  members: TaskflowWorkspace["agentChannelMembers"]
): Promise<void> {
  const d = snapshotDb()
  if (!d) return
  try {
    await d.transaction("rw", d.snapshots, async () => {
      const current = await d.snapshots.get(userId)
      if (!current || current.workspace.project.id !== projectId) return
      await d.snapshots.put({
        ...current,
        workspace: { ...current.workspace, agentChannels: channels, agentChannelMembers: members, agentChannelsLoaded: true },
      })
    })
  } catch {
    /* best effort */
  }
}

export async function clearSnapshots(): Promise<void> {
  const d = snapshotDb()
  if (!d) return
  try {
    await d.snapshots.clear()
  } catch {
    /* best effort */
  }
}
