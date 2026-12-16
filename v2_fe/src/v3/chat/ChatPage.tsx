/// Chat (design: chat.html, chat--empty). The conversation engine (thread,
/// composer, attachments, questions, mentions, edits, read cursors) is v2's
/// `useAgentChat` + `AgentsConversationView`, kept whole; v3 owns the layout,
/// the conversation list, and #TSK1092: opening a chat puts the cursor in its
/// message box.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { RoomConversation } from "./RoomConversation"
import { useNavigate, useParams, useSearchParams } from "react-router-dom"
import { ArchiveIcon, ArchiveRestoreIcon, ArrowLeftIcon, ChevronRightIcon, EllipsisIcon, MessagesSquareIcon, MessageSquarePlusIcon, XIcon, SearchIcon, StarIcon, StarOffIcon, Trash2Icon, SearchXIcon } from "lucide-react"

import { toast } from "sonner"

import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"

import { NewConversationPanel, type ConversationCandidate } from "@/components/chat/new-conversation"
import { useAgentChat } from "@/components/chat/use-agent-chat"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { useIsBelowLg } from "@/hooks/use-mobile"
import { chatIdToSlug, findPublicRoomChat, isAgentOnline, liveId, mapLiveTerminalSessions, pickTerminalSession, slugToChatId, upsertById } from "@/lib/live-mappers"
import { forgetChannel, loadMeta, saveMeta, withoutChannel } from "@/lib/local-cache"
import { createTaskflowChannel, deleteDirectChannel, setChannelArchived } from "@/lib/taskflow-api"
import type { Project } from "@/lib/workspace-view"
import { cn } from "@/lib/utils"

import { ActorAvatar } from "../components/actor-avatar"
import { AvatarGroup, AvatarGroupCount } from "@/components/ui/avatar"
import { guessModel } from "../components/actor-models"
import { timeAgo } from "../lib/time"
import { V3Shell } from "../shell/V3Shell"
import { seedTaskFrom } from "../tasks/task-seed"
import { useWorkspace } from "../workspace"
import { byRecent, canDeleteRow, chatRow, defaultChatId, filterChats, followLine, lastChatKey, listTime, rowBadge, rowIdsWhere, withMentions, type ChatFilter, type ChatRow } from "./chat-logic"
import { useChatSummary } from "./use-chat-summary"
import { useTypers } from "./use-typing"
import { typingText } from "@/lib/typing"
import { setChannelMark, type ChannelMark, type FollowedThread } from "@/lib/chat-summary-api"
import { focusComposerIn } from "./focus"
import { type Actor } from "./ActorDetails"
import { ThreadPanel } from "./ThreadPanel"
import { channelIdOf } from "./thread-logic"
import { useDetail } from "../lib/use-detail"
import { useMessageChannel } from "../shell/use-message-channel"
import { MessageRefContext } from "@/lib/markdown-contexts"
import { useRememberedMarks } from "./use-remembered-marks"
import { useIsWide } from "../lib/use-wide"
import { myMembership } from "../invites/invites-logic"
import { mayManageKeys } from "../api-keys/api-keys-logic"
import { ChatTerminal } from "./ChatTerminal"
import { CHAT_SIDE_PANEL, usePanelOpen, usePanelWidth } from "@/components/panels/panel-width"
import { ResizeHandle } from "@/components/panels/resize-handle"
import { RoomHeader } from "./RoomHeader"
import { RoomPanel } from "./RoomPanel"
import { RoomIcon, type RoomLook } from "./room-icon"
import { useDbRoomId } from "./use-db-room"
import { linkedTaskIds, roomMembers, roomPowers } from "./room-logic"
import { statusOf } from "../lib/task-status"
import { StateView } from "../components/state-view"


/// The chat page's right column (room details or a thread): slides in.
const SIDE_ASIDE = "relative h-full min-h-0 overflow-hidden border-l border-border motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-right-6 motion-safe:duration-200"

/// chat.html's tabs: always the same five, so the row never jumps while the
/// summary loads (an empty Mentions or Threads tab just says so).
function filtersFor(): { id: ChatFilter; label: string }[] {
  return [
    { id: "all", label: "All" },
    { id: "unread", label: "Unread" },
    { id: "mentions", label: "Mentions" },
    { id: "threads", label: "Threads" },
    { id: "agents", label: "Agents" },
  ]
}

function ThreadRow({ t, room, now, onOpen }: { t: FollowedThread; room: string | null; now: number; onOpen: () => void }) {
  return (
    <li>
      <button type="button" onClick={onOpen} className="flex w-full min-w-0 items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring">
        <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground" aria-hidden>
          <MessagesSquareIcon className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className={cn("min-w-0 flex-1 truncate text-sm", t.new_replies ? "font-semibold" : "font-medium")}>{t.excerpt || "Thread"}</span>
            {t.last_reply_at ? <time className="shrink-0 text-xs text-muted-foreground">{timeAgo(t.last_reply_at, now)}</time> : null}
          </span>
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{followLine(t, room)}</span>
            {t.new_replies ? (
              <span className="shrink-0 rounded-full bg-muted px-1.5 text-xs font-medium tabular-nums text-foreground" aria-label={`${t.new_replies} new ${t.new_replies === 1 ? "reply" : "replies"}`}>
                {t.new_replies > 99 ? "99+" : t.new_replies}
              </span>
            ) : null}
          </span>
        </span>
      </button>
    </li>
  )
}

/// chat.html's conversation avatars: an agent DM shows the agent's model,
/// a person their initials, and a room its kind's icon with up to three of
/// its members (agents first) along the bottom edge.
function RowIcon({ row, agentRuntime, look }: { row: ChatRow; agentRuntime?: string | null; look: RoomLookup }) {
  if (row.kind === "agent") return <ActorAvatar model={guessModel(agentRuntime) ?? guessModel(row.title)} name={row.title} status={row.online ? "running" : "offline"} size="md" />
  if (row.kind === "person") return <ActorAvatar name={row.title} size="md" />
  const { room, isDb } = look(row.channelId)
  return <RoomIcon room={room ?? { kind: row.kind === "group" ? "group" : "project", is_design: false }} isDb={isDb} />
}

/// A room's look by channel id: its row (logo, design marker) and whether it is
/// the database room.
type RoomLookup = (channel: number | null) => { room: RoomLook | null; isDb: boolean }

/// Who is in a room: shadcn's AvatarGroup, up to three faces (agents first)
/// and a "+N" for the rest.
function RoomMembers({ row, runtimeOf }: { row: ChatRow; runtimeOf: (title: string) => string | null }) {
  const faces = row.faces ?? []
  if (!faces.length) return null
  const rest = (row.memberCount ?? faces.length) - faces.length
  return (
    <AvatarGroup className="shrink-0 -space-x-1.5" aria-label={`${row.memberCount ?? faces.length} members`} title={faces.map((f) => f.name).join(", ") + (rest > 0 ? ` and ${rest} more` : "")}>
      {faces.map((f) => (
        <ActorAvatar key={f.name} name={f.name} model={f.agent ? (guessModel(runtimeOf(f.name)) ?? guessModel(f.name)) : null} size="xs" round className="rounded-full ring-2 ring-background" />
      ))}
      {rest > 0 ? <AvatarGroupCount className="size-5 text-[10px]">+{rest}</AvatarGroupCount> : null}
    </AvatarGroup>
  )
}

function ChatList({ rows, archived, favorites, onMark, onDelete, activeId, onOpen, runtimeOf, roomLook, onNew, candidates, onCreate, following, roomTitle, onOpenThread, typingIn }: {
  rows: ChatRow[]
  /// My favorites' chat ids: listed first, under Favorites.
  favorites: Set<string>
  /// Set or clear my own mark on a row's channel.
  onMark: (row: ChatRow, mark: ChannelMark | null) => void
  /// #1502: ask to delete this DM (the page confirms first).
  onDelete: (row: ChatRow) => void
  /// "X is writing" for a room, replacing its preview (chat.html, #5988).
  typingIn: (channel: number) => string | null
  /// The server's mention counts are in (#5983): show the Mentions tab.
  hasMentions: boolean
  /// Threads I follow; null on a server without them (no Threads tab).
  following: FollowedThread[] | null
  roomTitle: (channel: number) => string | null
  onOpenThread: (channel: number, root: number) => void
  /// Archived chat ids (the room-wide archive or my own): listed last,
  /// folded away (#5951).
  archived: Set<string>
  activeId: string | null
  onOpen: (id: string) => void
  runtimeOf: (title: string) => string | null
  roomLook: RoomLookup
  /// ?new=dm / ?new=room (the sidebar's Create menu): open the new
  /// conversation panel on that tab.
  onNew: "direct" | "group" | null
  candidates: ConversationCandidate[]
  onCreate: (kind: "direct" | "group", title: string, members: ConversationCandidate["member"][]) => Promise<void>
}) {
  const now = useLivenessNow()
  const [filter, setFilter] = useState<ChatFilter>("all")
  const [query, setQuery] = useState("")
  const [newOpen, setNewOpen] = useState(onNew != null)
  const [newMode, setNewMode] = useState<"direct" | "group">(onNew ?? "direct")
  // The Create menu can ask again while this page is already up (state
  // adjusted during render when the prop changes, not in an effect).
  const [askedNew, setAskedNew] = useState(onNew)
  if (onNew !== askedNew) {
    setAskedNew(onNew)
    if (onNew) {
      setNewMode(onNew)
      setNewOpen(true)
    }
  }
  const filters = filtersFor()
  // A tab that went away (older server) falls back to All.
  const active: ChatFilter = filters.some((f) => f.id === filter) ? filter : "all"
  const all = active === "threads" ? [] : filterChats(rows, active, query)
  const shown = all.filter((r) => !archived.has(r.id))
  const archivedRows = all.filter((r) => archived.has(r.id))
  const [showArchived, setShowArchived] = useState(false)
  const favored = shown.filter((r) => favorites.has(r.id)).sort(byRecent)
  const rest = shown.filter((r) => !favorites.has(r.id))
  const rooms = rest.filter((r) => r.kind === "room")
  const dms = rest.filter((r) => r.kind !== "room").sort(byRecent)
  const unread = rows.filter((r) => r.unread > 0).length
  const mentioned = rows.filter((r) => r.mentions > 0).length
  const q = query.trim().toLowerCase()
  const threads = (following ?? []).filter((t) => !q || t.excerpt.toLowerCase().includes(q))
  const freshThreads = threads.filter((t) => t.new_replies > 0)
  const threadItem = (t: FollowedThread) => <ThreadRow key={t.root} t={t} room={roomTitle(t.channel)} now={now} onOpen={() => onOpenThread(t.channel, t.root)} />

  const item = (r: ChatRow) => {
    const badge = rowBadge(r)
    const writing = r.channelId != null ? typingIn(r.channelId) : null
    const fav = favorites.has(r.id)
    const arch = archived.has(r.id)
    return (
    <li key={r.id} className="group/row relative">
      <button
        type="button"
        onClick={() => onOpen(r.id)}
        aria-current={activeId === r.id ? "page" : undefined}
        className={cn(
          "flex w-full min-w-0 items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring",
          activeId === r.id ? "bg-accent text-accent-foreground shadow-[inset_2px_0_0_var(--ring)]" : "hover:bg-muted/60",
        )}
      >
        <RowIcon row={r} agentRuntime={runtimeOf(r.title)} look={roomLook} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className={cn("min-w-0 flex-1 truncate text-sm", r.unread ? "font-semibold" : "font-medium")}>{r.title}</span>
            {r.at ? (
              <time dateTime={r.at} title={new Date(r.at).toLocaleString()} className="shrink-0 text-xs text-muted-foreground tabular-nums">
                {listTime(r.at, now)}
              </time>
            ) : null}
          </span>
          <span className="flex items-center gap-2">
            {writing ? (
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground italic">{writing}</span>
            ) : (
              <span className={cn("min-w-0 flex-1 truncate text-xs", r.unread ? "text-foreground" : "text-muted-foreground")}>{r.preview}</span>
            )}
            {r.kind === "room" || r.kind === "group" ? <RoomMembers row={r} runtimeOf={runtimeOf} /> : null}
            {badge ? (
              <span className={cn("shrink-0 rounded-full px-1.5 text-xs font-semibold tabular-nums", "bg-primary text-primary-foreground", badge.mention && "ring-2 ring-primary/30")} aria-label={badge.label}>
                {badge.text}
              </span>
            ) : null}
          </span>
        </span>
      </button>
      {r.channelId != null ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="secondary"
                size="icon-xs"
                aria-label={`Actions for ${r.title}`}
                className="absolute top-1.5 right-1.5 opacity-0 shadow-sm group-hover/row:opacity-100 focus-visible:opacity-100 data-[popup-open]:opacity-100"
              />
            }
          >
            <EllipsisIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuItem onClick={() => onMark(r, fav ? null : "favorite")}>
              {fav ? <StarOffIcon /> : <StarIcon />}
              {fav ? "Remove from favorites" : "Add to favorites"}
            </DropdownMenuItem>
            {/* My own archive; a room archived for everyone stays so. */}
            {!r.roomArchived ? (
              <DropdownMenuItem onClick={() => onMark(r, arch ? null : "archived")}>
                {arch ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
                {arch ? "Unarchive" : "Archive for me"}
              </DropdownMenuItem>
            ) : null}
            {canDeleteRow(r) ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => onDelete(r)}>
                  <Trash2Icon />
                  Delete conversation
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </li>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Fixed: a 56px search row (same height as every chat header) and the
          filter row under it; only the list below scrolls. */}
      <div className="relative shrink-0 border-b border-border">
        <div className="flex h-14 items-center gap-2 border-b border-border px-3">
          <div className="relative min-w-0 flex-1">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
            {/* 13px, not the input's 14px: it sits over 12px filter pills. */}
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a room or person" aria-label="Find a room or person" className="h-8 rounded-full pl-8 text-[13px] md:text-[13px]" />
          </div>
          {/* While the popup is open the same button closes it, and says so. */}
          <Button variant={newOpen ? "secondary" : "outline"} size="icon-sm" aria-label={newOpen ? "Close new conversation" : "New conversation"} title={newOpen ? "Close" : "New conversation"} aria-expanded={newOpen} onClick={() => setNewOpen((o) => !o)}>
            {newOpen ? <XIcon /> : <MessageSquarePlusIcon />}
          </Button>
        </div>
        <div role="tablist" aria-label="Filter conversations" className="flex h-11 items-center gap-0.5 overflow-x-auto px-3 [scrollbar-width:none]">
          {filters.map((f) => (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={active === f.id}
              onClick={() => setFilter(f.id)}
              className={cn("inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-xs", active === f.id ? "bg-primary font-medium text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground")}
            >
              {f.label}
              {f.id === "unread" && unread ? <span className="tabular-nums">{unread}</span> : null}
              {f.id === "mentions" && mentioned ? <span className="tabular-nums">{mentioned}</span> : null}
              {f.id === "threads" && freshThreads.length ? <span className="tabular-nums">{freshThreads.length}</span> : null}
            </button>
          ))}
        </div>
        {/* A popover anchored under the header (it positions itself against
            this relative box), so opening it never pushes the list down. */}
        {newOpen ? <NewConversationPanel key={newMode} initialMode={newMode} candidates={candidates} onCreate={onCreate} onClose={() => setNewOpen(false)} /> : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {active === "threads" ? (
          threads.length ? (
            <>
              <p className="px-2.5 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">Threads you follow</p>
              <ul className="space-y-0.5">{threads.map(threadItem)}</ul>
            </>
          ) : (
            q ? (
              <StateView size="sm" icon={SearchXIcon} title={`No followed thread matches “${query.trim()}”`} action={<Button size="sm" variant="outline" onClick={() => setQuery("")}>Clear search</Button>} />
            ) : (
              <StateView size="sm" icon={MessagesSquareIcon} title="You aren't following any threads" description="Reply in a thread, or open one and choose Follow, and it is listed here with its new replies." />
            )
          )
        ) : null}
        {favored.length ? (
          <>
            <p className="px-2.5 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">Favorites</p>
            <ul className="mb-2 space-y-0.5">{favored.map(item)}</ul>
          </>
        ) : null}
        {rooms.length ? (
          <>
            <p className="px-2.5 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">Rooms</p>
            <ul className="space-y-0.5">{rooms.map(item)}</ul>
          </>
        ) : null}
        {active === "all" && freshThreads.length ? (
          <>
            <p className="px-2.5 pt-3 pb-1.5 text-xs font-medium text-muted-foreground">Threads you follow</p>
            <ul className="space-y-0.5">{freshThreads.map(threadItem)}</ul>
          </>
        ) : null}
        {dms.length ? (
          <>
            <p className="px-2.5 pt-3 pb-1.5 text-xs font-medium text-muted-foreground">Direct messages</p>
            <ul className="space-y-0.5">{dms.map(item)}</ul>
          </>
        ) : null}
        {archivedRows.length ? (
          <Collapsible open={showArchived} onOpenChange={setShowArchived} className="group/arch mt-3 border-t border-border pt-2">
            <CollapsibleTrigger className="flex h-8 w-full items-center gap-1.5 rounded-md px-2.5 text-left text-xs font-medium text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
              <ChevronRightIcon className="size-3.5 transition-transform group-data-[open]/arch:rotate-90" aria-hidden />
              <ArchiveIcon className="size-3.5" aria-hidden />
              Archived
              <span className="ml-auto rounded-full bg-muted px-1.5 tabular-nums">{archivedRows.length}</span>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <ul className="mt-1 space-y-0.5 opacity-80">{archivedRows.map(item)}</ul>
            </CollapsibleContent>
          </Collapsible>
        ) : null}
        {active !== "threads" && !favored.length && !rooms.length && !dms.length && !archivedRows.length ? (
          query.trim() ? (
            <StateView size="sm" icon={SearchXIcon} title={`No conversation matches “${query.trim()}”`} description="Search looks at names and the last message." action={<Button size="sm" variant="outline" onClick={() => setQuery("")}>Clear search</Button>} />
          ) : active !== "all" ? (
            <StateView size="sm" icon={MessagesSquareIcon} title={active === "unread" ? "Nothing unread" : active === "mentions" ? "No mentions waiting" : "No agent conversations"} description="You're caught up here." action={<Button size="sm" variant="outline" onClick={() => setFilter("all")}>Show all</Button>} />
          ) : (
            <StateView size="sm" icon={MessageSquarePlusIcon} title="No conversations yet" description="Message a person or an agent, or start a room for a piece of work." action={<Button size="sm" variant="outline" onClick={() => { setNewMode("direct"); setNewOpen(true) }}>New conversation</Button>} />
          )
        ) : null}
      </div>
    </div>
  )
}

/// #1504: the project whose rooms Chat last showed, across remounts, to tell
/// a project switch from a fresh load.
let shownProject: string | null = null
/// The last conversation opened per `${user}:${project}`, mirrored from Dexie so
/// a remount of this page (every return from another section) needn't wait on it.
const lastChatMemo = new Map<string, string | null>()

function ChatWorkspace({ project, onTitle }: { project: Project; onTitle: (title: ReactNode) => void }) {
  const navigate = useNavigate()
  const detail = useDetail()
  const { slug } = useParams()
  const [params, setParams] = useSearchParams()
  const isBelowLg = useIsBelowLg()
  const { live, currentUser, applyLiveUpdate, reloadLive, setChatSurfaceMounted } = useWorkspace()
  const pane = useRef<HTMLDivElement>(null)

  // Tell App the chat slices are needed while this page is up.
  useEffect(() => {
    setChatSurfaceMounted(true)
    return () => setChatSurfaceMounted(false)
  }, [setChatSurfaceMounted])

  const { directChats, channelChats, selectedChat, messageError, outletContext } = useAgentChat({
    project,
    liveWorkspace: live,
    currentUser,
    onWorkspaceUpdate: applyLiveUpdate,
    onRefreshWorkspace: reloadLive,
    selectedChatId: slug ? slugToChatId(slug) : null,
    includeArchived: true,
    includeDesignRoom: true,
    onComposeTask: (body) => {
      if (seedTaskFrom(body)) detail.open({ kind: "new-task", status: "not_started" })
    },
  })

  // chat.html puts the open conversation's name in the shell header.
  const headerTitle = selectedChat ? `${selectedChat.mode === "channel" ? "# " : ""}${selectedChat.title}` : "Chat"
  useEffect(() => onTitle(headerTitle), [headerTitle, onTitle])

  const baseRows = useMemo(() => [...channelChats, ...directChats].map((c) => chatRow(c)), [channelChats, directChats])
  // #5983: mention counts and followed threads, refetched when any unread
  // count moves (there's no realtime group for them, by design).
  const unreadSignal = baseRows.map((r) => `${r.id}:${r.unread}`).join(",")
  const chatSummary = useChatSummary(liveId(project.id), unreadSignal)
  const rows = useMemo(() => withMentions(baseRows, chatSummary.summary), [baseRows, chatSummary.summary])
  const roomTitle = (channel: number) => [...channelChats, ...directChats].find((c) => c.liveChannelId === channel)?.title ?? null
  const openFollowedThread = (channel: number, root: number) => {
    const chat = [...channelChats, ...directChats].find((c) => c.liveChannelId === channel)
    if (chat) navigate(`/chat/${chatIdToSlug(chat.id)}?thread=${root}`)
  }
  const runtimeOf = (title: string) => live?.agents.find((a) => a.display_name === title)?.runtime ?? null
  const dbRoomId = useDbRoomId(liveId(project.id))
  const roomLook: RoomLookup = (channel) => ({
    room: channel == null ? null : ((live?.agentChannels.find((c) => c.id === channel) as RoomLook | undefined) ?? null),
    isDb: channel != null && channel === dbRoomId,
  })
  const open = (chatId: string) => {
    navigate(`/chat/${chatIdToSlug(chatId)}`)
    // Clicking a row (even the open one) means "I want to type here" (#TSK1092).
    requestAnimationFrame(() => focusComposerIn(pane.current, { byTap: true }))
  }

  const candidates = useMemo<ConversationCandidate[]>(() => {
    if (!live) return []
    return [
      ...live.members
        .filter((m) => m.status === "active" && m.user != null && m.user !== currentUser?.id)
        .map((m) => ({ key: `user:${m.user}`, label: m.display_name, type: "user" as const, member: { kind: "user" as const, user: m.user as number } })),
      ...live.agents.filter((a) => a.status !== "revoked").map((a) => ({ key: `agent:${a.id}`, label: a.display_name, type: "agent" as const, member: { kind: "agent" as const, agent: a.id } })),
    ]
  }, [live, currentUser?.id])

  const createConversation = async (kind: "direct" | "group", title: string, members: ConversationCandidate["member"][]) => {
    const projectId = liveId(project.id)
    if (!projectId) throw new Error("Select a live project first.")
    const channel = await createTaskflowChannel({ project: projectId, kind, title, members })
    applyLiveUpdate((w) => ({
      ...w,
      agentChannels: upsertById(w.agentChannels, channel),
      agentChannelMembers: channel.members.reduce((cur, m) => upsertById(cur, m), w.agentChannelMembers),
    }))
    open(`live:${kind === "direct" ? "direct" : "channel"}:${channel.id}`)
  }

  // ?agent=<id> (the palette's "Message"): open that agent's DM, starting one
  // if none exists yet. Handled once, then dropped from the URL.
  const agentParam = params.get("agent")
  const handledAgent = useRef<string | null>(null)
  useEffect(() => {
    // #1518: the header's alert switches project and lands here in one go, so
    // wait for THAT project's rooms: against the one being left, the agent
    // isn't found and the request would be dropped.
    if (!agentParam || handledAgent.current === agentParam || !live?.agentChannelsLoaded || live.project.id !== liveId(project.id)) return
    const id = Number(agentParam)
    const existing = directChats.find((c) => c.liveAgentId === id)
    const agent = live.agents.find((a) => a.id === id)
    // Rooms and agents arrive in separate reads. Right after a project switch
    // the rooms can be in while the agents are not, and then neither lookup
    // finds anything: wait for the agents instead of dropping the request
    // (it used to land in the project room about one time in two).
    if (!existing && !agent && live.agents.length === 0) return
    handledAgent.current = agentParam
    params.delete("agent")
    setParams(params, { replace: true })
    if (existing) open(existing.id)
    else if (agent) void createConversation("direct", agent.display_name, [{ kind: "agent", agent: id }])
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per ?agent= value; the ref guards repeats
  }, [agentParam, live?.agentChannelsLoaded, live?.project.id, live?.agents.length, project.id, directChats])

  // ?channel=<id>[&msg=<id>] (inbox items, links that only know the channel):
  // open whichever room or DM that channel is, keeping ?msg= for the jump.
  const channelParam = Number(params.get("channel")) || null
  useEffect(() => {
    if (!channelParam || !live?.agentChannelsLoaded) return
    const chat = [...channelChats, ...directChats].find((c) => c.liveChannelId === channelParam)
    if (!chat) return
    const next = new URLSearchParams(params)
    next.delete("channel")
    const q = next.toString()
    navigate(`/chat/${chatIdToSlug(chat.id)}${q ? `?${q}` : ""}`, { replace: true })
  }, [channelParam, live?.agentChannelsLoaded, channelChats, directChats, params, navigate])

  // ?user=<id> (a person's "Message" in the details panel): open your DM
  // with them, starting one if none exists yet.
  const userParam = params.get("user")
  const handledUser = useRef<string | null>(null)
  useEffect(() => {
    if (!userParam || handledUser.current === userParam || !live?.agentChannelsLoaded) return
    handledUser.current = userParam
    const id = Number(userParam)
    const existing = directChats.find((c) => c.liveMemberUserId === id)
    const person = live.members.find((m) => m.user === id)
    params.delete("user")
    setParams(params, { replace: true })
    if (existing) open(existing.id)
    else if (person) void createConversation("direct", person.display_name, [{ kind: "user", user: id }])
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per ?user= value; the ref guards repeats
  }, [userParam, live?.agentChannelsLoaded, directChats])

  // #1504: the conversation I last had open, per project, kept in Dexie.
  // `undefined` until this project's value has been read. Leaving Chat
  // unmounts this page, so the value is also held in memory (lastChatMemo):
  // coming back from the sidebar redirects to the room in the same frame,
  // not after another IndexedDB round trip (up to its 1.2 s timeout).
  const userId = currentUser?.id ?? null
  const memoKey = `${userId}:${project.id}`
  const [remembered, setRemembered] = useState<{ project: string; chat: string | null } | undefined>(undefined)
  // Read once per user+project in render: a hit needs no state and no effect.
  const memoHit = useMemo(
    () => (lastChatMemo.has(memoKey) ? { project: project.id, chat: lastChatMemo.get(memoKey) ?? null } : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- memoKey carries project.id
    [memoKey]
  )
  useEffect(() => {
    if (userId == null || memoHit) return
    let live = true
    void loadMeta<string>(userId, lastChatKey(project.id))
      .catch(() => null)
      .then((chat) => {
        if (!lastChatMemo.has(memoKey)) lastChatMemo.set(memoKey, chat)
        if (live) setRemembered({ project: project.id, chat: lastChatMemo.get(memoKey) ?? null })
      })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- memoKey is userId + project.id
  }, [userId, project.id])
  const rememberedChat = memoHit ?? (remembered?.project === project.id ? remembered : undefined)
  const openChatId = selectedChat?.id ?? null
  useEffect(() => {
    if (userId == null || !openChatId) return
    lastChatMemo.set(`${userId}:${project.id}`, openChatId)
    void saveMeta(userId, lastChatKey(project.id), openChatId)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the chat that opened; project.id is read as it opens
  }, [userId, openChatId])

  // #1504: switching project while a conversation is open leaves the URL
  // naming a chat of the project I just left. Once the new project's rooms
  // are in and that name matches none of them, drop it; the effect below
  // then opens this project's last conversation. Only after a SWITCH: a slug
  // that doesn't resolve yet on a fresh load is a room still arriving.
  const workspaceIsThisProject = live?.project.id === liveId(project.id) && !!live.agentChannelsLoaded
  useEffect(() => {
    if (!workspaceIsThisProject) return
    const switched = shownProject != null && shownProject !== project.id
    shownProject = project.id
    if (switched && slug && !selectedChat) navigate("/chat", { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when a project's rooms finish loading
  }, [workspaceIsThisProject, project.id])

  // Desktop with no conversation chosen: open the one I last had open here,
  // else the project room, as v2 does. The query string goes along: ?new=room
  // from the sidebar's + must survive this redirect, or the new-conversation
  // panel opens and closes at once.
  useEffect(() => {
    if (slug || isBelowLg || agentParam || userParam || channelParam || !workspaceIsThisProject || !live || !rememberedChat) return
    const first = defaultChatId(rememberedChat.chat, [...channelChats, ...directChats].map((c) => c.id), findPublicRoomChat(live, currentUser)?.id ?? null)
    const q = params.toString()
    if (first) navigate(`/chat/${chatIdToSlug(first)}${q ? `?${q}` : ""}`, { replace: true })
  }, [slug, isBelowLg, agentParam, userParam, channelParam, live, workspaceIsThisProject, rememberedChat, currentUser, channelChats, directChats, navigate, params])

  // #TSK1092: a newly opened conversation puts the cursor in its message box.
  const selectedId = selectedChat?.id ?? null
  useEffect(() => {
    if (!selectedId) return
    const raf = requestAnimationFrame(() => focusComposerIn(pane.current))
    return () => cancelAnimationFrame(raf)
  }, [selectedId])

  // #1132: threads. ?thread=<root id> opens the panel (deep-linkable); reply
  // counts load for the roots on screen and refresh when a thread row arrives.
  const channelId = channelIdOf(selectedId)
  const threadParam = Number(params.get("thread")) || null
  // #1092: a thread opened by a click may focus its reply box even on touch.
  const [threadTapped, setThreadTapped] = useState(false)
  const openThread = (rootId: string) => {
    setThreadTapped(true)
    const next = new URLSearchParams(params)
    next.set("thread", rootId)
    setParams(next, { replace: false })
  }
  const closeThread = () => {
    // Closing a thread closes the side column; it doesn't fall back to Room details.
    if (isWide) setPanelPref(false)
    const next = new URLSearchParams(params)
    next.delete("thread")
    setParams(next, { replace: true })
  }
  const threadOpen = !!(threadParam && channelId)

  // #5918: the room header, details panel and flat message rows of chat.html.
  const now = useLivenessNow()
  const isWide = useIsWide()
  const { projectTasks } = useWorkspace()
  // Closed until asked for, as in chat.html; remembered per user in
  // IndexedDB (taskflow_design_ui.panelPrefs), like Design and Database.
  const [panelPref, setPanelPref] = usePanelOpen("chat.side", currentUser?.id ?? null, false)
  // The right panel (details or a thread) is resizable; its width is stored
  // with the other panel widths.
  const [sideWidth, setSideWidth, sideDefault] = usePanelWidth(CHAT_SIDE_PANEL, currentUser?.id ?? null)
  const gridRef = useRef<HTMLDivElement>(null)
  const [panelSheet, setPanelSheet] = useState(false)
  const togglePanel = () => {
    if (!isWide) return setPanelSheet((o) => !o)
    setPanelPref((o) => !o)
  }
  // Someone opened from Members or an @mention chip, and "Edit room".
  const [actor, setActor] = useState<Actor | null>(null)
  // The page stays mounted across rooms now: a person opened in one room's
  // panel doesn't follow you into the next.
  const [actorRoom, setActorRoom] = useState(slug)
  if (actorRoom !== slug) {
    setActorRoom(slug)
    setActor(null)
  }
  const [editRequest, setEditRequest] = useState(0)
  const openPanel = () => (isWide ? setPanelPref(true) : setPanelSheet(true))
  const showActor = useCallback(
    (kind: "user" | "agent", id: number) => {
      // #1506: an agent opens in the sheet (its terminal and settings) over
      // this room; no trip to its page or its DM to see what it is doing.
      if (kind === "agent") {
        detail.open({ kind: "terminal", agent: id })
        return
      }
      setActor({ kind, id })
      // Replaces whatever the side column shows, a thread included.
      if (params.has("thread")) {
        const next = new URLSearchParams(params)
        next.delete("thread")
        setParams(next, { replace: true })
      }
      if (isWide) setPanelPref(true)
      else setPanelSheet(true)
    },
    [isWide, setPanelPref, params, setParams, detail],
  )
  const messageActor = (a: Actor) => {
    setActor(null)
    setPanelSheet(false)
    navigate(`/chat?${a.kind === "agent" ? "agent" : "user"}=${a.id}`)
  }
  const channel = channelId != null ? (live?.agentChannels.find((c) => c.id === channelId) ?? null) : null
  const members = useMemo(
    () => (channel && live ? roomMembers(channel, live.agentChannelMembers, live.members, live.agents, live.tasks, (id) => isAgentOnline(id, live.agents, live.agentSessions, now)) : null),
    [channel, live, now],
  )
  const me = myMembership(live?.members ?? [], currentUser?.id)
  const powers = channel ? roomPowers(channel, { user: currentUser?.id ?? null, role: me?.role ?? null, inRoom: !!members?.people.some((p) => p.user === currentUser?.id), superuser: !!currentUser?.is_superuser }) : null
  const messages = useMemo(() => selectedChat?.messages ?? [], [selectedChat?.messages])
  const linkedTasks = useMemo(() => {
    const byId = new Map(projectTasks.map((t) => [Number(t.id), t]))
    return linkedTaskIds(channel?.task ?? null, messages.map((m) => m.body), new Set(byId.keys())).map((id) => {
      const t = byId.get(id)!
      return { id, title: t.title, status: statusOf(t) }
    })
  }, [channel?.task, messages, projectTasks])
  const terminals = useMemo(() => {
    const seen = new Set<number>()
    return (live ? mapLiveTerminalSessions(live, now) : []).filter((t) => (seen.has(t.agentId) ? false : (seen.add(t.agentId), true)))
  }, [live, now])
  // Agent DMs can swap the conversation for the agent's full terminal
  // (?view=terminal, so a reload or a shared link keeps it).
  const dmAgentId = selectedChat?.liveAgentId ?? null
  const termOpen = dmAgentId != null && params.get("view") === "terminal"
  // #1493: ?session=<id> watches one specific (possibly past) session of this
  // agent — frozen and read-only unless it is the live one.
  const termSessions = useMemo(
    () => (dmAgentId == null || !live ? [] : mapLiveTerminalSessions(live, now).filter((t) => t.agentId === dmAgentId)),
    [dmAgentId, live, now],
  )
  const termSession = pickTerminalSession(termSessions, dmAgentId ?? -1, Number(params.get("session")) || null)
  const setTermSession = (sessionId: number | null) => {
    const next = new URLSearchParams(params)
    if (sessionId == null) next.delete("session")
    else next.set("session", String(sessionId))
    setParams(next, { replace: true })
  }
  const dmAgent = dmAgentId != null ? live?.agents.find((a) => a.id === dmAgentId) : undefined
  const canDriveTerm = dmAgent ? mayManageKeys(dmAgent, me, !!currentUser?.is_superuser) : false
  const setTermOpen = (open: boolean) => {
    const next = new URLSearchParams(params)
    if (open) next.set("view", "terminal")
    else next.delete("view")
    setParams(next, { replace: true })
  }
  const unarchive = async () => {
    if (!channel) return
    try {
      const c = await setChannelArchived(channel.id, false)
      applyLiveUpdate((w) => ({ ...w, agentChannels: upsertById(w.agentChannels, c) }))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't unarchive the room.")
    }
  }
  /// Scroll to a message on screen, or (not loaded yet, however far back)
  /// open it in the side panel, loaded by id, as a pin does. Files, room
  /// search and pins all come through here.
  const messageChannel = useMessageChannel()
  const jumpTo = (id: number) => {
    const el = pane.current?.querySelector<HTMLElement>(`[data-message-id="${id}"]`)
    if (!el) {
      openThread(String(id))
      return true
    }
    el.scrollIntoView({ block: "center", behavior: "smooth" })
    el.classList.add("bg-accent")
    setTimeout(() => el.classList.remove("bg-accent"), 1600)
    return true
  }
  // ?msg=<id> (inbox items): scroll to that message once it's on screen, then
  // drop the param. Re-tried as messages arrive, so a slow load still lands.
  const msgParam = Number(params.get("msg")) || null
  const loadedCount = outletContext.selectedChat?.messages.length ?? 0
  useEffect(() => {
    if (!msgParam || !pane.current?.querySelector(`[data-message-id="${msgParam}"]`)) return
    const raf = requestAnimationFrame(() => {
      jumpTo(msgParam)
      const next = new URLSearchParams(params)
      next.delete("msg")
      setParams(next, { replace: true })
    })
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jumpTo/params are read fresh when it fires
  }, [msgParam, loadedCount, selectedId])

  const typers = useTypers(currentUser ? `user:${currentUser.id}` : null)
  // My own marks (favorite / archived), from the room summary, overlaid by
  // the ones I just set until the summary catches up.
  // #1511: until the summary loads, last time's marks (IndexedDB) keep
  // archived chats out of the main list; the list waits for that read.
  const markMemory = useRememberedMarks(currentUser?.id ?? null, liveId(project.id), chatSummary.summary)
  const [markEdits, setMarkEdits] = useState<Map<number, ChannelMark | null>>(() => new Map())
  const markOf = (channel: number): ChannelMark | null =>
    markEdits.has(channel) ? (markEdits.get(channel) ?? null) : (markMemory.marks?.find((s) => s.channel === channel)?.my_mark ?? null)
  const idsWhere = (pred: (channel: number) => boolean) => rowIdsWhere(rows, pred)
  const roomArchived = new Set((live?.agentChannels ?? []).filter((c) => c.archived).map((c) => c.id))
  const archivedIds = idsWhere((id) => roomArchived.has(id) || markOf(id) === "archived")
  const favoriteIds = idsWhere((id) => markOf(id) === "favorite")
  const markRow = (row: ChatRow, mark: ChannelMark | null) => {
    if (row.channelId != null) markChannel(row.channelId, mark)
  }
  function markChannel(ch: number, mark: ChannelMark | null) {
    const before = markOf(ch)
    setMarkEdits((m) => new Map(m).set(ch, mark))
    setChannelMark(ch, mark)
      .then(() => chatSummary.reload())
      .catch((e: unknown) => {
        setMarkEdits((m) => new Map(m).set(ch, before))
        toast.error(e instanceof Error ? e.message : "Couldn't update the room.")
      })
  }
  // #1502: deleting a DM is confirmed first; it takes the messages with it.
  const [deleting, setDeleting] = useState<ChatRow | null>(null)
  const deleteRow = async (row: ChatRow) => {
    const ch = row.channelId
    if (ch == null) return
    try {
      await deleteDirectChannel(ch)
      // Its messages, files and cursors go too, from memory and (the snapshot
      // is re-saved whole) from IndexedDB; so do the choices remembered about it.
      applyLiveUpdate((w) => withoutChannel(w, ch))
      if (userId != null) void forgetChannel(userId, project.id, ch)
      if (selectedId === row.id) navigate("/chat")
      toast.success("Conversation deleted")
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't delete the conversation.")
    }
  }
  // Held (empty) for the few ms the remembered marks take to read.
  const listRows = (markMemory.ready ? rows : []).map((r) => (r.channelId != null && roomArchived.has(r.channelId) ? { ...r, roomArchived: true } : r))
  const panelOpen = !!channel && (isWide ? panelPref && !threadOpen : panelSheet)
  const panel =
    channel && members && powers ? (
      <RoomPanel
        channel={channel}
        members={members}
        powers={powers}
        isDb={channel.id === dbRoomId}
        meUser={currentUser?.id ?? null}
        linkedTasks={linkedTasks}
        terminals={terminals}
        messages={messages}
        addCandidates={outletContext.addMemberCandidates}
        agentCandidates={
          // #1478: agents are seated in every room but the public one.
          members && !channel.is_public
            ? (live?.agents ?? []).filter((x) => x.status !== "revoked" && !members.agents.some((m) => m.id === x.id)).map((x) => ({ id: x.id, name: x.display_name }))
            : []
        }
        onAddMember={outletContext.onAddMember}
        onJumpToMessage={(id) => {
          setPanelSheet(false)
          return jumpTo(id)
        }}
        onClose={isWide ? () => setPanelPref(false) : () => setPanelSheet(false)}
        actor={actor}
        // #1506: an agent picked from the member list opens in the sheet too.
        onActor={(a) => (a?.kind === "agent" ? detail.open({ kind: "terminal", agent: a.id }) : setActor(a))}
        onMessage={messageActor}
        editRequest={editRequest}
        myMark={markOf(channel.id)}
        onMark={(mark) => markChannel(channel.id, mark)}
      />
    ) : null


  // Drag the right panel's left edge to resize it (double-click: default).
  const sideHandle = (
    <ResizeHandle
      edge="left"
      width={sideWidth}
      spec={CHAT_SIDE_PANEL}
      defaultWidth={sideDefault}
      otherWidth={320}
      rowWidth={() => gridRef.current?.clientWidth ?? 0}
      onChange={(w, persist) => setSideWidth(w, persist)}
      label="Resize the side panel"
    />
  )

  const showList = !isBelowLg || !slug
  const showConvo = (!isBelowLg || !!slug) && !(isBelowLg && threadOpen)

  // #1527: a `#MSG<n>` chip. In the room on screen it scrolls to the message,
  // or opens it in the side panel when it is further back than what is
  // loaded; a message of another conversation opens that conversation.
  const openMessageRef = (id: number) => {
    void messageChannel(id).then((ch) => {
      if (ch == null) toast.error(`Message #MSG${id} isn't in a conversation you can open.`)
      else if (ch === channelId) jumpTo(id)
      else navigate(`/chat?channel=${ch}&msg=${id}`)
    })
  }

  return (
    <MessageRefContext.Provider value={openMessageRef}>
    <div className="flex h-full min-h-0 flex-col">
      <AlertDialog open={deleting != null} onOpenChange={(o) => (o ? undefined : setDeleting(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete your conversation with {deleting?.title}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its {deleting?.at ? "messages and files are" : "history is"} removed for good, for you and the agent. This can&apos;t be undone. To just tidy your list, archive it instead.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                const row = deleting
                setDeleting(null)
                if (row) void deleteRow(row)
              }}
            >
              Delete conversation
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {messageError ? <p className="border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-sm text-destructive">{messageError}</p> : null}
      <div
        ref={gridRef}
        className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] overflow-hidden lg:grid-cols-[var(--chat-cols)]"
        style={{ "--chat-cols": threadOpen || (isWide && panelOpen) ? `20rem minmax(0,1fr) ${sideWidth}px` : "20rem minmax(0,1fr)" } as CSSProperties}
      >
        {showList ? (
          <aside className="min-h-0 border-border lg:border-r" aria-label="Conversations">
            <ChatList
              rows={listRows}
              archived={archivedIds}
              favorites={favoriteIds}
              onMark={markRow}
              onDelete={setDeleting}
              activeId={selectedId}
              onOpen={open}
              runtimeOf={runtimeOf}
              roomLook={roomLook}
              onNew={params.get("new") === "dm" ? "direct" : params.get("new") === "room" ? "group" : null}
              candidates={candidates}
              onCreate={createConversation}
              hasMentions={chatSummary.summary != null}
              following={chatSummary.following}
              roomTitle={roomTitle}
              onOpenThread={openFollowedThread}
              typingIn={(ch) => typingText(typers.get(ch) ?? [])}
            />
          </aside>
        ) : null}
        {showConvo ? (
          <section ref={pane} className="flex min-h-0 min-w-0 flex-col" aria-label={selectedChat?.title ?? "Conversation"}>
            {isBelowLg && slug ? (
              <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1.5">
                <Button variant="ghost" size="sm" onClick={() => navigate("/chat")}>
                  <ArrowLeftIcon />
                  Conversations
                </Button>
              </div>
            ) : null}
            {selectedChat ? (
              <div className="flex min-h-0 flex-1 flex-col">
                <RoomHeader
                  title={selectedChat.title}
                  topic={channel?.topic ?? null}
                  isRoom={selectedChat.mode === "channel"}
                  members={members}
                  channelId={channelId}
                  panelOpen={panelOpen}
                  onTogglePanel={togglePanel}
                  onEditRoom={
                    powers?.edit
                      ? () => {
                          setActor(null)
                          setEditRequest((n) => n + 1)
                          openPanel()
                        }
                      : undefined
                  }
                  onJump={jumpTo}
                  terminal={dmAgentId != null ? { open: termOpen, live: !!termSession?.connected, onToggle: setTermOpen } : undefined}
                />
                {channel?.archived ? (
                  <div className="flex shrink-0 items-center gap-3 border-b border-border bg-muted/40 px-4 py-2 text-sm">
                    <span className="text-muted-foreground">This room is archived. It&apos;s read-only; nobody can post in it.</span>
                    {powers?.archive ? (
                      <Button size="sm" variant="outline" className="ml-auto" onClick={() => void unarchive()}>
                        Unarchive
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {termOpen ? (
                  <ChatTerminal session={termSession} sessions={termSessions} onSelectSession={setTermSession} canDrive={canDriveTerm} onBackToChat={() => setTermOpen(false)} />
                ) : (
                  <RoomConversation
                    context={outletContext}
                    channelId={channelId}
                    openAtLastRead
                    showClaims
                    showChannelState
                    dictate
                    readOnly={!!channel?.archived || !!selectedChat?.observing}
                    readOnlyNote={selectedChat?.observing ? "You're following a conversation between agents. Only they can post here." : channel?.archived ? "This room is archived." : undefined}
                    canSignalTyping={!!channel && channel.kind !== "direct" && channel.kind !== "group"}
                    onOpenThread={openThread}
                    onShowActor={showActor}
                    onJump={jumpTo}
                  />
                )}
              </div>
            ) : (
              <Empty className="m-auto max-w-sm">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <MessagesSquareIcon />
                  </EmptyMedia>
                  <EmptyTitle>{rows.length ? "Pick a conversation" : "No conversations yet"}</EmptyTitle>
                  <EmptyDescription>
                    {rows.length ? "Choose a room or a direct message on the left." : "Start one with the pencil: a DM with an agent or a person, or a group."}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </section>
        ) : null}
        {isWide && panelOpen && panel ? (
          <aside className={SIDE_ASIDE} aria-label="Room details">
            {sideHandle}
            {panel}
          </aside>
        ) : null}
        {threadOpen ? (
          <aside className={SIDE_ASIDE} aria-label="Thread">
            {sideHandle}
            <ThreadPanel
              context={outletContext}
              onShowActor={showActor}
              key={`${channelId}:${threadParam}`}
              channel={channelId!}
              root={threadParam!}
              currentUser={currentUser}
              onClose={closeThread}
              following={chatSummary.following ? chatSummary.following.some((t) => t.root === threadParam) : null}
              onFollowChanged={chatSummary.reload}
              openedByTap={threadTapped}
              onRoot={(r) => {
                const next = new URLSearchParams(params)
                next.set("thread", String(r))
                setParams(next, { replace: true })
              }}
            />
          </aside>
        ) : null}
      </div>
      {!isWide ? (
        <Sheet open={panelSheet && !!panel} onOpenChange={setPanelSheet}>
          <SheetContent side="right" showCloseButton={false} className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-sm">
            <SheetTitle className="sr-only">Room details</SheetTitle>
            {panel}
          </SheetContent>
        </Sheet>
      ) : null}
    </div>
    </MessageRefContext.Provider>
  )
}

export function ChatPage() {
  const { activeProject } = useWorkspace()
  const [title, setTitle] = useState<ReactNode>("Chat")
  return (
    <V3Shell title={title} flush>
      {activeProject ? (
        <ChatWorkspace project={activeProject} onTitle={setTitle} />
      ) : (
        <Empty className="mx-auto mt-16 max-w-md rounded-2xl border border-dashed">
          <EmptyHeader>
            <EmptyTitle>No project yet</EmptyTitle>
            <EmptyDescription>Chat rooms belong to a project. Create one to start.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </V3Shell>
  )
}
