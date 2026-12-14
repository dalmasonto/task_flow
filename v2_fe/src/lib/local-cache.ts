/// The local-first cache (docs/superpowers/plans/2026-11-25-local-first-cache.md):
/// the workspace the server last gave this browser, in IndexedDB via Dexie, so
/// a reload paints at once (and works offline) and the network only refreshes.
///
/// One database per SERVER + USER (`taskflow_cache:<host>:<user>`): another
/// account or another server never reads these rows, and signing out deletes
/// them (`clearLocalCache`).
///
/// Stage 2 stores a per-project snapshot of the workspace's tasks, people, agents,
/// rooms, rosters, read cursors, prompts and the newest messages per room
/// (capped), plus the project list. Heavy or presence-only slices (terminal
/// frames, sessions, activity, credentials) are never stored: they are either
/// big, short-lived or secret-adjacent.
import Dexie, { type Table } from "dexie"

import { API_BASE_URL } from "@/lib/auth-api"
import type { TaskflowWorkspace } from "@/lib/taskflow-api"
import type { Project } from "@/lib/workspace-view"

/// Newest messages kept per room.
export const MESSAGES_PER_ROOM = 300

type WorkspaceRow = { project: number; savedAt: number; workspace: Partial<TaskflowWorkspace> }
type MetaRow = { key: string; value: unknown }

class CacheDb extends Dexie {
  workspaces!: Table<WorkspaceRow, number>
  meta!: Table<MetaRow, string>
  constructor(name: string) {
    super(name)
    this.version(1).stores({ workspaces: "project", meta: "key" })
  }
}

const dbs = new Map<string, CacheDb>()

/// `server` is a base URL ("" = this page's origin); default: the active server.
function hostKey(server: string = API_BASE_URL): string {
  try {
    return new URL(server || window.location.origin).host
  } catch {
    return "local"
  }
}

const dbName = (userId: number, server?: string) => `taskflow_cache:${hostKey(server)}:${userId}`

function dbFor(userId: number): CacheDb {
  const name = dbName(userId)
  let db = dbs.get(name)
  if (!db) {
    db = new CacheDb(name)
    dbs.set(name, db)
  }
  return db
}

/// IndexedDB can hang (a tab on an older schema blocks an upgrade): never wait
/// on it longer than this before carrying on without the cache.
const TIMEOUT_MS = 1200
const withTimeout = <T,>(p: Promise<T>, fallback: T): Promise<T> =>
  Promise.race([p.catch(() => fallback), new Promise<T>((res) => setTimeout(() => res(fallback), TIMEOUT_MS))])

/// What is kept of a workspace: the data surfaces paint from, trimmed.
export function snapshotOf(ws: TaskflowWorkspace): Partial<TaskflowWorkspace> {
  const perRoom = new Map<number, number>()
  // Newest first, so the cap keeps each room's latest messages.
  const messages = [...ws.agentMessages]
    .filter((m) => "id" in m && typeof m.id === "number")
    .sort((a, b) => ("id" in b ? b.id : 0) - ("id" in a ? a.id : 0))
    .filter((m) => {
      const n = (perRoom.get(m.channel) ?? 0) + 1
      perRoom.set(m.channel, n)
      return n <= MESSAGES_PER_ROOM
    })
  const keptIds = new Set(messages.map((m) => ("id" in m ? m.id : -1)))
  return {
    project: ws.project,
    members: ws.members,
    agents: ws.agents,
    agentChannels: ws.agentChannels,
    agentChannelMembers: ws.agentChannelMembers,
    agentChannelsLoaded: ws.agentChannelsLoaded,
    agentMessages: messages.reverse(),
    messageAttachments: ws.messageAttachments.filter((a) => keptIds.has(a.message)),
    channelReadCursors: ws.channelReadCursors,
    agentPrompts: ws.agentPrompts,
    taskReviews: ws.taskReviews,
    // The board: the loaded task pages and their totals.
    tasks: ws.tasks,
    taskCounts: ws.taskCounts,
    statusCounts: ws.statusCounts,
  }
}

export async function saveWorkspace(userId: number, ws: TaskflowWorkspace): Promise<void> {
  try {
    await dbFor(userId).workspaces.put({ project: ws.project.id, savedAt: Date.now(), workspace: snapshotOf(ws) })
  } catch {
    // A cache that doesn't save is not worth surfacing.
  }
}

export async function loadWorkspace(userId: number, project: number): Promise<Partial<TaskflowWorkspace> | null> {
  const row = await withTimeout(dbFor(userId).workspaces.get(project), undefined)
  return row?.workspace ?? null
}

export async function saveProjects(userId: number, projects: Project[], activeProjectId: string | null): Promise<void> {
  try {
    await dbFor(userId).meta.bulkPut([
      { key: "projects", value: projects },
      { key: "activeProject", value: activeProjectId },
    ])
  } catch {
    /* best effort */
  }
}

export async function loadProjects(userId: number): Promise<{ projects: Project[]; activeProjectId: string | null } | null> {
  const rows = await withTimeout(dbFor(userId).meta.bulkGet(["projects", "activeProject"]), [])
  const projects = rows[0]?.value as Project[] | undefined
  if (!projects?.length) return null
  return { projects, activeProjectId: (rows[1]?.value as string | null) ?? null }
}

/// Fill a fresh workspace's EMPTY arrays from the cached snapshot, so the
/// network's core answer (which carries empty chat arrays until the slices
/// load) doesn't blank what was already on screen. Slices replace them.
export function withCached(ws: TaskflowWorkspace, cached: Partial<TaskflowWorkspace> | null): TaskflowWorkspace {
  if (!cached || cached.project?.id !== ws.project.id) return ws
  const out = { ...ws } as Record<string, unknown>
  for (const [k, v] of Object.entries(cached)) {
    if (k === "project") continue
    const cur = out[k]
    if (Array.isArray(cur) && cur.length === 0 && Array.isArray(v) && v.length) out[k] = v
    if (k === "agentChannelsLoaded" && v === true && !ws.agentChannelsLoaded) out[k] = true
  }
  return out as TaskflowWorkspace
}

/// A session ended (logout, or the server refused the token): this user's copy
/// for that server goes, and so does the design cache, which isn't keyed by
/// user or server. `server` defaults to the active one; pass a kept session's
/// URL to clear a server you're not on.
export async function clearLocalCache(userId: number, server?: string): Promise<void> {
  const name = dbName(userId, server)
  try {
    dbs.get(name)?.close()
    dbs.delete(name)
    await Dexie.delete(name)
  } catch {
    /* nothing to recover */
  }
  // Lazy: the design cache is only loaded by the design pages.
  await import("@/pages/design/design-cache").then((m) => m.clearDesignCache()).catch(() => undefined)
}

/// A workspace without one channel and everything that hangs off it: its
/// roster, messages, their attachments and its read cursors. Used when a
/// channel is deleted (here or by anyone, over realtime), so nothing of it
/// lingers in memory — and, because the snapshot is re-saved whole after every
/// change, nothing of it lingers in IndexedDB either.
export function withoutChannel<W extends Pick<TaskflowWorkspace, "agentChannels" | "agentChannelMembers" | "agentMessages" | "messageAttachments" | "channelReadCursors">>(ws: W, channel: number): W {
  return {
    ...ws,
    agentChannels: ws.agentChannels.filter((c) => c.id !== channel),
    agentChannelMembers: ws.agentChannelMembers.filter((m) => m.channel !== channel),
    agentMessages: ws.agentMessages.filter((m) => m.channel !== channel),
    messageAttachments: ws.messageAttachments.filter((a) => a.channel !== channel),
    channelReadCursors: ws.channelReadCursors.filter((c) => c.channel !== channel),
  }
}

/// Drop one keyed value (a remembered choice that points at something gone).
export async function deleteMeta(userId: number, key: string): Promise<void> {
  try {
    await dbFor(userId).meta.delete(key)
  } catch {
    /* best effort */
  }
}

/// Forget what was remembered ABOUT a deleted channel: the project's
/// "last open conversation" if it was this one, and its archive/favorite mark.
export async function forgetChannel(userId: number, project: number | string, channel: number): Promise<void> {
  try {
    const db = dbFor(userId)
    const last = await withTimeout(db.meta.get(`last-chat:${project}`), undefined)
    if (typeof last?.value === "string" && new RegExp(`:${channel}$`).test(last.value)) await db.meta.delete(`last-chat:${project}`)
    const marks = await withTimeout(db.meta.get(`channel-marks:${project}`), undefined)
    const value = marks?.value as Record<string, unknown> | undefined
    if (value && String(channel) in value) {
      const next = { ...value }
      delete next[String(channel)]
      await db.meta.put({ key: `channel-marks:${project}`, value: next })
    }
  } catch {
    /* best effort */
  }
}

/// Small keyed values (the cross-project unread totals, sync marks).
export async function saveMeta(userId: number, key: string, value: unknown): Promise<void> {
  try {
    await dbFor(userId).meta.put({ key, value })
  } catch {
    /* best effort */
  }
}

export async function loadMeta<T>(userId: number, key: string): Promise<T | null> {
  const row = await withTimeout(dbFor(userId).meta.get(key), undefined)
  return (row?.value as T | undefined) ?? null
}

/// Apply a chat slice over the workspace without losing rows already held:
/// messages and attachments are unioned by id (the slice's copy wins, pending
/// optimistic bubbles stay); every other key is replaced as before.
export function mergeChatSlice<W extends Pick<TaskflowWorkspace, "agentMessages" | "messageAttachments">>(ws: W, slice: Partial<TaskflowWorkspace>): W {
  const out = { ...ws, ...slice } as W
  if (slice.agentMessages) {
    const fresh = new Set(slice.agentMessages.map((m) => ("id" in m ? m.id : -1)))
    const kept = ws.agentMessages.filter((m) => !("id" in m) || typeof m.id !== "number" || !fresh.has(m.id))
    out.agentMessages = [...kept, ...slice.agentMessages].sort(
      (a, b) => ("id" in a && typeof a.id === "number" ? a.id : Infinity) - ("id" in b && typeof b.id === "number" ? b.id : Infinity),
    )
  }
  if (slice.messageAttachments) {
    const fresh = new Set(slice.messageAttachments.map((a) => a.id))
    out.messageAttachments = [...ws.messageAttachments.filter((a) => !fresh.has(a.id)), ...slice.messageAttachments]
  }
  return out
}
