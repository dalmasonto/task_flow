/// #5983: per-room unread/mention counts and followed threads. Shapes mirror
/// backend/plugins/taskflow-agents/src/{summary,follows}.rs.
///
/// Both reads answer `null` on a server that predates them (a 404 without
/// the handlers' `error: "not_found"`), remembered for the session, so the
/// chat list simply hides Mentions and Threads there.
import { API_BASE_URL, withBearer } from "@/lib/auth-api"

export type RoomSummary = {
  channel: number
  is_design: boolean
  archived: boolean
  unread: number
  mentions: number
  /// My own mark on this room (favorite / archived), or null. Absent on an
  /// older server.
  my_mark?: ChannelMark | null
  last: { id: number; excerpt: string; sender_label: string; created_at: string | null } | null
}

export type ChannelMark = "favorite" | "archived"

/// Mark a channel for myself (favorite / archived), or clear my mark (null).
export async function setChannelMark(channel: number, mark: ChannelMark | null): Promise<void> {
  const res = await fetch(
    `${API_BASE_URL}/api/taskflow/channels/${channel}/mark`,
    withBearer(mark ? { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ mark }) } : { method: "DELETE" }),
  )
  if (!res.ok) throw new Error(`Couldn't update the room (${res.status}).`)
  window.dispatchEvent(new Event(CHANNEL_MARKS_EVENT))
}

/// Fired after a mark changes, so the sidebar's summary refetches.
export const CHANNEL_MARKS_EVENT = "taskflow:channel-marks"

export type FollowedThread = {
  channel: number
  root: number
  excerpt: string
  replies: number
  new_replies: number
  last_reply_at: string | null
  last_repliers: string[]
}

const unsupported = { summary: false, following: false }

async function readOrNull<T>(res: Response, which: keyof typeof unsupported, what: string): Promise<T | null> {
  if (res.status === 404 || res.status === 405) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    // An endpoint-shaped 404 means an older server; "not_found" means not a member.
    if (body?.error !== "not_found") unsupported[which] = true
    return null
  }
  if (!res.ok) throw new Error(`Couldn't load ${what} (${res.status}).`)
  return (await res.json()) as T
}

/// Concurrent asks for the same project's summary (the sidebar and the chat
/// page both want it after a read) share one request. The shared fetch has no
/// abort signal of its own; a caller that aborts just ignores the answer.
const summaryInFlight = new Map<number, Promise<RoomSummary[] | null>>()

export async function fetchRoomSummaries(project: number, signal?: AbortSignal): Promise<RoomSummary[] | null> {
  if (unsupported.summary) return null
  let p = summaryInFlight.get(project)
  if (!p) {
    p = fetch(`${API_BASE_URL}/api/taskflow/projects/${project}/channels/summary`, withBearer())
      .then((res) => readOrNull<RoomSummary[]>(res, "summary", "unread counts"))
      .finally(() => summaryInFlight.delete(project))
    summaryInFlight.set(project, p)
  }
  const out = await p
  if (out) rememberMarks(project, out)
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
  return out
}

/// #1511: my marks from the last summary, kept in localStorage (read
/// synchronously, so the FIRST render already knows what is archived). The
/// summary arrives a debounce and a request after the chat list paints; with
/// nothing to go on until then, archived chats were drawn in the main list
/// and then pulled out.
const marksKey = (project: number) => `taskflow:channel-marks:${project}`

export function marksOf(summary: RoomSummary[]): Record<string, ChannelMark> {
  const marks: Record<string, ChannelMark> = {}
  for (const s of summary) if (s.my_mark) marks[s.channel] = s.my_mark
  return marks
}

function rememberMarks(project: number, summary: RoomSummary[]) {
  try {
    localStorage.setItem(marksKey(project), JSON.stringify(marksOf(summary)))
  } catch {
    // Storage full or unavailable: the list just waits for the summary.
  }
}

/// The remembered marks as a stand-in summary (no counts), for use until the
/// real one loads. `null` when nothing is remembered.
export function rememberedMarkSummary(project: number | null): RoomSummary[] | null {
  if (project == null) return null
  try {
    const marks = JSON.parse(localStorage.getItem(marksKey(project)) ?? "null") as Record<string, ChannelMark> | null
    if (!marks) return null
    return Object.entries(marks)
      .filter(([, mark]) => mark === "favorite" || mark === "archived")
      .map(([channel, my_mark]) => ({ channel: Number(channel), is_design: false, archived: false, unread: 0, mentions: 0, my_mark, last: null }))
  } catch {
    return null
  }
}

export async function fetchFollowedThreads(project: number, signal?: AbortSignal): Promise<FollowedThread[] | null> {
  if (unsupported.following) return null
  const res = await fetch(`${API_BASE_URL}/api/taskflow/projects/${project}/threads/following`, withBearer({ signal }))
  return readOrNull<FollowedThread[]>(res, "following", "followed threads")
}

export async function setThreadFollowed(channel: number, root: number, follow: boolean): Promise<boolean> {
  const res = await fetch(`${API_BASE_URL}/api/taskflow/channels/${channel}/threads/${root}/follow`, withBearer({ method: follow ? "POST" : "DELETE" }))
  if (!res.ok) throw new Error(follow ? "Couldn't follow the thread." : "Couldn't unfollow the thread.")
  return ((await res.json()) as { following: boolean }).following
}

/// Best effort: a failed read mark only means the count stays until next time.
export async function markThreadRead(channel: number, root: number, lastReadReply: number): Promise<void> {
  await fetch(
    `${API_BASE_URL}/api/taskflow/channels/${channel}/threads/${root}/read`,
    withBearer({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ last_read_reply: lastReadReply }) }),
  ).catch(() => undefined)
}

/// Unread totals for every project I'm in (`GET /api/taskflow/me/unread`),
/// for the page title. `null` on a server without the route.
export type ProjectUnread = { project: number; unread: number; mentions: number; rooms: number }

let meUnreadMissing = false
export async function fetchMyUnread(signal?: AbortSignal): Promise<ProjectUnread[] | null> {
  if (meUnreadMissing) return null
  const res = await fetch(`${API_BASE_URL}/api/taskflow/me/unread`, withBearer({ signal }))
  if (res.status === 404 || res.status === 405) {
    meUnreadMissing = true
    return null
  }
  if (!res.ok) throw new Error(`Couldn't load unread totals (${res.status}).`)
  return (await res.json()) as ProjectUnread[]
}

/// "(4) TaskFlow", and on hover of the tab "4 unread in 3 projects".
export function unreadTitle(rows: ProjectUnread[], base = "TaskFlow"): string {
  const total = rows.reduce((n, r) => n + r.unread, 0)
  if (total === 0) return base
  const projects = rows.filter((r) => r.unread > 0).length
  const where = projects > 1 ? ` · ${total} unread in ${projects} projects` : ""
  return `(${total > 99 ? "99+" : total}) ${base}${where}`
}
