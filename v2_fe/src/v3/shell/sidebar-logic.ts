/// The sidebar's live sections from the design's `tf-shell`: Live now, Rooms
/// and Direct messages, plus the Chat badge. Pure, so it is tested without
/// rendering (sidebar-logic.test.ts).
///
/// Unread and mention counts come from the server's room summary (#5983), not
/// from loaded messages: the sidebar is on every page, and only the chat page
/// loads message history, so counting loaded messages would read 0 elsewhere.
import type { AuthUser } from "@/lib/auth-api"
import type { RoomSummary } from "@/lib/chat-summary-api"
import { chatIdToSlug, isAgentOnline, mapLiveChannelChats, mapLiveDirectChats } from "@/lib/live-mappers"
import type { TaskflowWorkspace } from "@/lib/taskflow-api"
import type { Task } from "@/lib/workspace-view"

import { guessModel, type ModelId } from "../components/actor-models"

export type SidebarChat = {
  id: string
  title: string
  href: string
  unread: number
  mentions: number
  /// DMs only: the agent on the other end, for its avatar.
  agentModel: ModelId | null
  agentId: number | null
  online: boolean
  /// A DM (drawn with an avatar) rather than a room (#).
  dm: boolean
  /// My favorite: listed under Favorites instead.
  favorite: boolean
  /// Rooms (#1478): the channel row, for its logo or default icon.
  room?: { kind: string; is_design: boolean; avatar?: string | null } | null
  /// Rooms: this is the project's database room.
  isDb?: boolean
}

export type LiveAgent = {
  id: number
  name: string
  model: ModelId | null
  /// What it is doing: its in-progress task, else "Online".
  doing: string
}

function counts(summary: RoomSummary[] | null, channel: number | undefined) {
  const s = channel == null ? undefined : summary?.find((r) => r.channel === channel)
  const unread = s?.unread ?? 0
  return { unread, mentions: Math.min(s?.mentions ?? 0, unread) }
}

const markOf = (summary: RoomSummary[] | null, channel: number | null | undefined) =>
  channel == null ? null : (summary?.find((s) => s.channel === channel)?.my_mark ?? null)

/// My own marks: archived chats leave the sidebar, favorites go first.
function byMarks<T extends { channel: number | null | undefined }>(rows: T[], summary: RoomSummary[] | null): T[] {
  const kept = rows.filter((r) => markOf(summary, r.channel) !== "archived")
  return [...kept.filter((r) => markOf(summary, r.channel) === "favorite"), ...kept.filter((r) => markOf(summary, r.channel) !== "favorite")]
}

export function sidebarRooms(live: TaskflowWorkspace | null, user: AuthUser | null, summary: RoomSummary[] | null, dbRoomId: number | null = null): SidebarChat[] {
  if (!live?.agentChannelsLoaded) return []
  // Archived rooms leave the sidebar (they stay under Archived in Chat).
  const archived = new Set(live.agentChannels.filter((c) => c.archived).map((c) => c.id))
  const rows = mapLiveChannelChats(live, user, { includeDesignRoom: true }).filter((c) => c.liveChannelId == null || !archived.has(c.liveChannelId))
  return byMarks(rows.map((c) => ({ c, channel: c.liveChannelId })), summary).map(({ c }) => ({
    id: c.id,
    title: c.title,
    href: `/chat/${chatIdToSlug(c.id)}`,
    ...counts(summary, c.liveChannelId),
    agentModel: null,
    agentId: null,
    online: false,
    dm: false,
    favorite: markOf(summary, c.liveChannelId) === "favorite",
    room: live.agentChannels.find((ch) => ch.id === c.liveChannelId) ?? null,
    isDb: c.liveChannelId != null && c.liveChannelId === dbRoomId,
  }))
}

export function sidebarDms(live: TaskflowWorkspace | null, user: AuthUser | null, summary: RoomSummary[] | null, now: number): SidebarChat[] {
  if (!live?.agentChannelsLoaded) return []
  return byMarks(mapLiveDirectChats(live, user, now).map((c) => ({ c, channel: c.liveChannelId })), summary).map(({ c }) => {
    const agent = c.liveAgentId == null ? undefined : live.agents.find((a) => a.id === c.liveAgentId)
    return {
      id: c.id,
      title: c.title,
      href: `/chat/${chatIdToSlug(c.id)}`,
      ...counts(summary, c.liveChannelId),
      agentModel: agent ? (guessModel(agent.runtime) ?? guessModel(agent.display_name)) : null,
      agentId: agent?.id ?? null,
      online: agent ? isAgentOnline(agent.id, live.agents, [], now) : false,
      dm: true,
      favorite: markOf(summary, c.liveChannelId) === "favorite",
    }
  })
}

/// Working agents first (they have a task in progress), then the rest online,
/// each group by name.
export function liveAgents(live: TaskflowWorkspace | null, tasks: Task[], now: number): LiveAgent[] {
  if (!live) return []
  const rows = live.agents
    .filter((a) => a.status !== "revoked" && isAgentOnline(a.id, live.agents, [], now))
    .map((a) => {
      const task = tasks.find((t) => t.owner === a.display_name && (t.liveStatus ?? "") === "in_progress")
      return { id: a.id, name: a.display_name, model: guessModel(a.runtime) ?? guessModel(a.display_name), doing: task ? `#${task.id} ${task.title}` : "Online" }
    })
  const working = (r: LiveAgent) => Number(r.doing !== "Online")
  return rows.sort((x, y) => working(y) - working(x) || x.name.localeCompare(y.name))
}

/// The Chat item's badge: total unread across rooms and DMs, and whether any
/// of it mentions me (the design's "@12" in primary).
export function chatBadge(rows: SidebarChat[]): { unread: number; mention: boolean } {
  return { unread: rows.reduce((n, r) => n + r.unread, 0), mention: rows.some((r) => r.mentions > 0) }
}

/// "99+" past two digits, like the chat list.
export function badgeText(n: number): string {
  return n > 99 ? "99+" : String(n)
}

/// #1518: one row of the sidebar's "Unread" section: a room or DM with unread
/// messages, in ANY of my projects.
export type UnreadRow = { key: string; project: number; projectName: string; current: boolean; channel: number; title: string; dm: boolean; unread: number; mentions: number }

/// Every room holding unread across my projects: the project on screen first,
/// then the rest by project name; inside a project, mentions first, then the
/// most unread. `nameOf` gives a project's name (null when it isn't loaded).
export function unreadEverywhere(
  rows: { project: number; channels?: { channel: number; title: string; kind: string; unread: number; mentions: number }[] }[],
  nameOf: (project: number) => string | null,
  current: number | null,
): UnreadRow[] {
  return rows
    .flatMap((p) =>
      (p.channels ?? []).map((c) => ({
        key: `${p.project}:${c.channel}`,
        project: p.project,
        projectName: nameOf(p.project) ?? `Project ${p.project}`,
        current: p.project === current,
        channel: c.channel,
        title: c.title || (c.kind === "direct" ? "Direct message" : "Room"),
        dm: c.kind === "direct",
        unread: c.unread,
        mentions: Math.min(c.mentions, c.unread),
      })),
    )
    .sort((a, b) => Number(b.current) - Number(a.current) || a.projectName.localeCompare(b.projectName) || Number(b.mentions > 0) - Number(a.mentions > 0) || b.unread - a.unread || a.title.localeCompare(b.title))
}
