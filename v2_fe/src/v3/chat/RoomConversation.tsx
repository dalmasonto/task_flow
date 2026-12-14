/// One room's conversation, the same everywhere (#1154): the Chat page, the
/// Design chat and the Database room all render this. Flat message rows with
/// avatars and sender badges (chat.html), the "for you" tint, clickable
/// @mentions, pins and the pin bar, reactions, "ran N tools", delivery
/// receipts, thread links, "X is writing" and the v3 composer.
///
/// What differs per surface comes in as props: the Chat page opens threads
/// and people in its own side panels; a surface without one gets a thread
/// sheet here and people open on their own pages. The Design chat adds its
/// comment cards, selection chip and page mentions through `viewProps`.
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react"
import { useNavigate } from "react-router-dom"
import { CheckCheckIcon, CheckIcon, CircleDashedIcon, PinIcon, PinOffIcon, SmileIcon } from "lucide-react"

import { AgentsConversationView } from "@/components/chat/conversation-view"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { ActorMentionContext, ActorNameContext } from "@/lib/markdown-contexts"
import { subscribeThreadEvents } from "@/lib/thread-bus"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { MarkdownRenderer } from "@/components/markdown-renderer"
import { fetchChannelClaims, fetchChannelState, setChannelState } from "@/lib/taskflow-api"
import { fetchThreadSummaries } from "@/lib/threads-api"
import { sendTyping, TYPING_LIVE, typingText } from "@/lib/typing"
import type { AgentMessage } from "@/lib/workspace-view"

import { ActorAvatar } from "../components/actor-avatar"
import { timeAgo } from "../lib/time"
import { guessModel } from "../components/actor-models"
import { useLoad } from "../lib/use-load"
import { useMayDrive } from "../lib/use-may-drive"
import { useWorkspace } from "../workspace"
import { mentionsUser } from "./chat-logic"
import { DeliveredLine, SeenLine, PinBar, PinnedMark, ReactionRow, ToolsLine, TypingLine } from "./pins"
import { reactionIds } from "./pins-logic"
import { receiptRows, receiptSummary, type ReceiptRow } from "./receipts-logic"
import { ThreadPanel } from "./ThreadPanel"
import { useDeliveries } from "./use-deliveries"
import { useMessageTools } from "./use-message-tools"
import { useRoomExtras } from "./use-room-extras"
import { useTypers } from "./use-typing"

type ViewProps = ComponentProps<typeof AgentsConversationView>

/// #1503: who has read one message. Scrolls inside the dialog, so a project
/// with hundreds of agents stays one screen tall.
function Receipts({ message, rows, now }: { message: AgentMessage; rows: ReceiptRow[]; now: number }) {
  const excerpt = message.body.replace(/\s+/g, " ").trim()
  return (
    <>
      <DialogHeader className="border-b border-border px-4 py-3">
        <DialogTitle>Read receipts</DialogTitle>
        <DialogDescription>
          {receiptSummary(rows)}
          {excerpt ? `. “${excerpt.length > 70 ? `${excerpt.slice(0, 69)}…` : excerpt}”` : ""}
        </DialogDescription>
      </DialogHeader>
      {rows.length ? (
        <ul className="max-h-[min(24rem,60vh)] overflow-y-auto p-2">
          {rows.map((r) => (
            <li key={r.key} className="flex items-center gap-2.5 rounded-md px-2 py-1.5">
              <ActorAvatar name={r.name} model={r.agent ? guessModel(r.name) : null} size="sm" />
              <span className="min-w-0 flex-1 truncate text-sm">{r.name}</span>
              {r.state === "read" ? (
                <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-primary">
                  <CheckCheckIcon className="size-3.5" aria-hidden />
                  Read
                </span>
              ) : r.state === "delivered" ? (
                <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground" title={r.at ? new Date(r.at).toLocaleString() : undefined}>
                  <CheckIcon className="size-3.5" aria-hidden />
                  Delivered{r.at ? ` ${timeAgo(r.at, now) ?? ""}` : ""}
                </span>
              ) : (
                <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                  <CircleDashedIcon className="size-3.5" aria-hidden />
                  Not yet
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">Nobody else is in this conversation.</p>
      )}
    </>
  )
}

/// #1498: the room's pinned current state (#1096) — what this room is
/// working on, read first on joining. Anyone who can see the room may set
/// it; the newest note wins and history is kept server-side.
function ChannelStateBanner({ channelId }: { channelId: number }) {
  const now = useLivenessNow()
  const state = useLoad(`channel-state|${channelId}`, (signal) => fetchChannelState(channelId, signal))
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState("")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const current = state.data

  async function save() {
    setSaving(true)
    setError(null)
    try {
      await setChannelState(channelId, draft.trim())
      setEditing(false)
      state.reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the room state.")
    } finally {
      setSaving(false)
    }
  }

  if (editing) {
    return (
      <div className="border-b border-border bg-muted/40 px-4 py-3">
        <Textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={4}
          maxLength={8000}
          placeholder="Where this room stands: working on…, branch/PR, verified …, next: …"
          aria-label="Room state"
          autoFocus
        />
        {error ? <p className="mt-1 text-xs text-destructive">{error}</p> : null}
        <div className="mt-2 flex gap-2">
          <Button size="sm" disabled={saving} onClick={() => void save()}>
            Save state
          </Button>
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </div>
      </div>
    )
  }
  if (!current) {
    return (
      <div className="border-b border-border px-4 py-2">
        <button
          type="button"
          className="text-xs text-muted-foreground underline-offset-2 hover:underline"
          onClick={() => {
            setDraft("")
            setEditing(true)
          }}
        >
          Pin this room&apos;s current state…
        </button>
      </div>
    )
  }
  return (
    <div className="border-b border-border bg-muted/40 px-4 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 text-sm">
          <MarkdownRenderer content={current.body_markdown} compact />
          <p className="mt-1 text-xs text-muted-foreground">
            {current.author_label}
            {current.created_at ? ` · ${timeAgo(current.created_at, now)?.toLowerCase()}` : ""}
          </p>
        </div>
        <Button
          size="sm"
          variant="ghost"
          className="shrink-0 text-muted-foreground"
          onClick={() => {
            setDraft(current.body_markdown)
            setEditing(true)
          }}
        >
          Edit
        </Button>
      </div>
    </div>
  )
}

export function RoomConversation({
  context,
  channelId,
  readOnly = false,
  readOnlyNote,
  canSignalTyping = true,
  openAtLastRead = false,
  showClaims = false,
  showChannelState = false,
  dictate = false,
  onOpenThread,
  onShowActor,
  viewProps,
  inThread = false,
}: {
  /// What useAgentChat returns as `outletContext`, its selectedChat set.
  context: Omit<ViewProps, "variant">
  channelId: number | null
  /// #1494: open at the last-read boundary with an unread divider instead of
  /// the newest message. Opt-in per surface: only the v3 Chat and Database
  /// rooms pass it; the design rail and thread panels keep the classic open.
  openAtLastRead?: boolean
  /// #1496: render the "answering…" claim marker from the #1095 claims API.
  /// Opt-in per surface (v3 Chat/Database pass it); thread panels and the
  /// design rail keep the classic meta row.
  showClaims?: boolean
  /// #1498: show the room's pinned current state (#1096) above the messages.
  /// Opt-in per surface (v3 Chat/Database pass it).
  showChannelState?: boolean
  /// #739: show the dictation mic in the composer (browser speech recognition).
  dictate?: boolean
  /// An archived room: read, never write.
  readOnly?: boolean
  readOnlyNote?: string
  /// "X is writing" goes to shared rooms only (the server drops private
  /// rooms' events), so DMs and groups pass false.
  canSignalTyping?: boolean
  /// Open a thread in the caller's own panel; without it, a sheet here.
  onOpenThread?: (root: string) => void
  /// Show a person or agent in the caller's panel; without it, their page.
  /// `"none"` makes mentions inert (Design, Database: leaving is harm).
  onShowActor?: ((kind: "user" | "agent", id: number) => void) | "none"
  /// Scroll to a message (the pin bar); without it, within this view.
  /// Unused since pins open in the side panel; kept so callers still type-check.
  onJump?: (id: number) => boolean
  /// Surface extras for the view (the Design chat: variant, renderBody,
  /// contextChip, pageMentions…).
  viewProps?: Partial<ViewProps>
  /// Rendered inside a thread panel: no pin bar, no nested threads.
  inThread?: boolean
}) {
  const { live, currentUser } = useWorkspace()
  const now = useLivenessNow()
  const mayDrive = useMayDrive()
  const navigate = useNavigate()
  // #1494: my read cursor for THIS room, snapshotted the first render the
  // workspace is known — before mark-read-by-sight can advance it — and frozen
  // for the visit, so the unread boundary does not move while I scroll. A new
  // room (or a new user) re-snapshots; no cursor row yet means never read (0).
  const myUserId = currentUser?.id ?? null
  const [readSnap, setReadSnap] = useState<{ channel: number | null; user: number | null; lastRead: number | null }>({ channel: null, user: null, lastRead: null })
  if (
    openAtLastRead &&
    channelId != null &&
    live != null &&
    myUserId != null &&
    (readSnap.channel !== channelId || (readSnap.user != null && readSnap.user !== myUserId))
  ) {
    const cursor = (live.channelReadCursors ?? []).find(
      (c) => c.channel === channelId && c.member_kind === "user" && c.member_user === myUserId,
    )
    setReadSnap({ channel: channelId, user: myUserId, lastRead: cursor?.last_read_message ?? 0 })
  }
  const initialReadMessageId = openAtLastRead && readSnap.channel === channelId ? readSnap.lastRead : undefined
  // #1503: the same cursor as it stands now, so the unread counts follow it.
  const liveReadMessageId =
    openAtLastRead && channelId != null && myUserId != null
      ? ((live?.channelReadCursors ?? []).find((c) => c.channel === channelId && c.member_kind === "user" && c.member_user === myUserId)?.last_read_message ?? 0)
      : undefined
  const box = useRef<HTMLDivElement>(null)
  const messages = useMemo(() => context.selectedChat?.messages ?? [], [context.selectedChat?.messages])
  // The bubble's own "Seen" (on every read message of mine) gives way to one
  // SeenLine under my newest message.
  const unseen = useMemo(() => (context.selectedChat ? { ...context.selectedChat, messages: messages.map((m) => (m.seen ? { ...m, seen: false } : m)) } : context.selectedChat), [context.selectedChat, messages])

  // Who's who: avatars and the badge after a name.
  const agentNames = useMemo(() => new Map((live?.agents ?? []).map((a) => [a.display_name, a])), [live?.agents])
  const roleByName = useMemo(() => new Map((live?.members ?? []).filter((m) => m.status === "active").map((m) => [m.display_name, m.role])), [live?.members])
  const renderAvatar = (from: string) => {
    if (from === "user") return <ActorAvatar name={currentUser?.username || "You"} size="md" />
    const a = agentNames.get(from)
    return <ActorAvatar name={from} model={a ? (guessModel(a.runtime) ?? guessModel(a.display_name)) : null} size="md" />
  }
  const senderBadge = (from: string) => {
    if (agentNames.has(from)) return "agent"
    const role = roleByName.get(from)
    return role === "owner" ? "Owner" : role === "admin" ? "Admin" : null
  }


  // Threads: reply counts under each root, refreshed when a reply arrives.
  const rootIds = messages.filter((m) => m.status === "posted" && !m.threadRoot).map((m) => Number(m.id)).filter((n) => Number.isInteger(n) && n > 0)
  const summaries = useLoad(channelId && rootIds.length ? `threads|${channelId}|${rootIds.join(",")}` : null, (signal) => fetchThreadSummaries(channelId!, rootIds.slice(-200), signal))
  const reloadSummaries = summaries.reload
  useEffect(() => subscribeThreadEvents((e) => (e.kind === "delete" || (e.message.thread_root != null && e.message.channel === channelId) ? reloadSummaries() : undefined)), [channelId, reloadSummaries])
  const threadSummaries = useMemo(() => Object.fromEntries(Object.entries(summaries.data ?? {}).map(([k, v]) => [k, { replyCount: v.reply_count, lastReplyAt: v.last_reply_at }])), [summaries.data])
  const [sheetThread, setSheetThread] = useState<number | null>(null)
  const openThread = onOpenThread ?? ((root: string) => setSheetThread(Number(root) || null))

  // Pins and reactions (hidden on a server without them).
  const extras = useRoomExtras(channelId, reactionIds(messages))
  const [pickerFor, setPickerFor] = useState<string | null>(null)
  // #1503: the row toolbar shows copy markdown, reply and reply-in-thread;
  // react, pin and read receipts live in its "More" menu.
  const [receiptsFor, setReceiptsFor] = useState<AgentMessage | null>(null)
  const renderMenuItems = (m: AgentMessage) => {
    const id = Number(m.id)
    const pinned = extras.pinned.has(id)
    return (
      <>
        {extras.supported && !readOnly ? (
          <>
            <DropdownMenuItem onClick={() => setPickerFor(m.id)}>
              <SmileIcon />
              Add reaction
            </DropdownMenuItem>
            {/* Only a room's own messages can be pinned, not thread replies. */}
            {!m.threadRoot ? (
              <DropdownMenuItem onClick={() => void extras.togglePin(id, !pinned)}>
                {pinned ? <PinOffIcon /> : <PinIcon />}
                {pinned ? "Unpin" : "Pin"}
              </DropdownMenuItem>
            ) : null}
          </>
        ) : null}
        {channelId != null && Number.isInteger(id) && id > 0 ? (
          <DropdownMenuItem onClick={() => setReceiptsFor(m)}>
            <CheckCheckIcon />
            Read receipts
          </DropdownMenuItem>
        ) : null}
      </>
    )
  }
  // #1496: active claims for the visible messages (server filters to active;
  // the expiry check here is belt-and-braces for a claim that lapses while
  // this page sits open).
  const claimIds = useMemo(
    () =>
      showClaims && channelId != null
        ? messages
            .filter((m) => m.status === "posted")
            .map((m) => Number(m.id))
            .filter((n) => Number.isInteger(n) && n > 0)
            .slice(-100)
        : [],
    [showClaims, channelId, messages],
  )
  const claims = useLoad(showClaims && channelId != null && claimIds.length ? `claims|${channelId}|${claimIds.join(",")}` : null, (signal) =>
    fetchChannelClaims(channelId!, claimIds, signal),
  )
  const claimByMessage = useMemo(
    () =>
      new Map(
        (claims.data ?? [])
          .filter((c) => !c.expires_at || Date.parse(c.expires_at) > now)
          .map((c) => [String(c.message), c] as const),
      ),
    [claims.data, now],
  )
  const renderMeta = (m: AgentMessage) => {
    const claim = claimByMessage.get(m.id)
    return (
      <>
        {extras.pinned.has(Number(m.id)) ? <PinnedMark /> : null}
        {claim ? (
          <span
            className="rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary ring-1 ring-primary/20"
            title={`Claimed until ${claim.expires_at ?? ""}`}
          >
            {claim.claimer_label} is answering…
          </span>
        ) : null}
      </>
    )
  }

  // What each agent message's sender ran, and whose terminals it reached.
  const agentMessageIds = messages
    .filter((m) => m.status === "posted" && agentNames.has(m.from))
    .map((m) => Number(m.id))
    .filter((n) => Number.isInteger(n) && n > 0)
    .slice(-100)
  const tools = useMessageTools(channelId, agentMessageIds)
  const posted = messages
    .filter((m) => m.status === "posted")
    .map((m) => ({ id: Number(m.id), createdAt: m.createdAt ?? null }))
    .filter((m) => Number.isInteger(m.id) && m.id > 0)
    .slice(-100)
  const deliveries = useDeliveries(channelId, posted)
  // Read receipts from the room's read cursors (one per member, kept live by
  // the stream): under MY newest message, who has read up to it. A DM says
  // "Read"; a room names the readers.
  const lastMine = useMemo(() => [...messages].reverse().find((m) => m.from === "user" && m.status === "posted" && /^\d+$/.test(m.id))?.id ?? null, [messages])
  const isDirect = context.selectedChat?.mode === "direct"
  const readersOf = (id: number): string[] => {
    if (channelId == null) return []
    return (live?.channelReadCursors ?? [])
      .filter((c) => c.channel === channelId && (c.last_read_message ?? 0) >= id && !(c.member_kind === "user" && c.member_user === currentUser?.id))
      .map((c) =>
        c.member_kind === "agent"
          ? (live?.agents.find((a) => a.id === c.member_agent)?.display_name ?? "An agent")
          : (live?.members.find((mm) => mm.user === c.member_user)?.display_name ?? "Someone"),
      )
  }
  // #1503: everyone on the roster against one message: read, delivered, or
  // neither yet. The sender is left out (my own when it is mine).
  const receiptsOf = (m: AgentMessage) => {
    const id = Number(m.id)
    const sender =
      m.from === "user"
        ? currentUser ? `user:${currentUser.id}` : null
        : agentNames.has(m.from)
          ? `agent:${agentNames.get(m.from)!.id}`
          : (() => {
              const who = (live?.members ?? []).find((mm) => mm.display_name === m.from && mm.user != null)
              return who ? `user:${who.user}` : null
            })()
    return receiptRows(
      id,
      (live?.agentChannelMembers ?? []).filter((mm) => mm.channel === channelId),
      (live?.channelReadCursors ?? []).filter((c) => c.channel === channelId),
      deliveries[m.id] ?? [],
      (key) => {
        const [kind, raw] = key.split(":")
        const n = Number(raw)
        return kind === "agent" ? (live?.agents.find((a) => a.id === n)?.display_name ?? null) : (live?.members.find((mm) => mm.user === n)?.display_name ?? null)
      },
      sender,
    )
  }
  const renderFooter = (m: AgentMessage) => (
    <>
      <ToolsLine tools={tools[m.id]} />
      {extras.supported ? (
        <ReactionRow
          reactions={extras.reactions[m.id] ?? []}
          picking={pickerFor === m.id}
          readOnly={readOnly}
          onToggle={(emoji) => void extras.react(Number(m.id), emoji)}
          onPick={() => setPickerFor(m.id)}
          onClosePicker={() => setPickerFor(null)}
        />
      ) : null}
      <DeliveredLine deliveries={deliveries[m.id]} />
      {m.id === lastMine ? <SeenLine readers={readersOf(Number(m.id))} direct={isDirect} /> : null}
    </>
  )

  // "X is writing".
  const typers = useTypers(currentUser ? `user:${currentUser.id}` : null)
  const signalTyping = TYPING_LIVE && canSignalTyping && channelId != null && !readOnly

  // A plain `@name` resolves by display name (agents first), case-insensitive.
  const resolveName = useCallback(
    (name: string) => {
      const n = name.toLowerCase()
      const a = (live?.agents ?? []).find((x) => x.display_name.toLowerCase() === n || x.display_name.toLowerCase().split(" ")[0] === n)
      if (a) return { kind: "agent" as const, id: a.id }
      const m = (live?.members ?? []).find((x) => x.user != null && x.display_name.toLowerCase() === n)
      return m ? { kind: "user" as const, id: m.user! } : null
    },
    [live?.agents, live?.members],
  )
  // @mentions open the person: in the caller's panel, or on their page.
  const showActor = onShowActor === "none" ? null : (onShowActor ?? ((kind: "user" | "agent", id: number) => navigate(kind === "agent" ? `/agents/${id}` : `/chat?user=${id}`)))

  return (
    <div ref={box} className="flex min-h-0 flex-1 flex-col">
      {/* A pin opens in the side panel (the thread panel, loaded from the
          server by id), so it works however far back the message is. */}
      {/* Distinct key prefixes: these are siblings, and sharing `key={channelId}`
          made React mismatch them on a room switch, leaving the old room's pin
          bar behind (stacking one more copy per switch). */}
      {!inThread && extras.pins?.length ? <PinBar key={`pins-${channelId ?? 0}`} pins={extras.pins} onJump={(id) => openThread(String(id))} /> : null}
      {!inThread && showChannelState && channelId != null ? <ChannelStateBanner key={`state-${channelId}`} channelId={channelId} /> : null}
      <ActorNameContext.Provider value={resolveName}>
      <ActorMentionContext.Provider value={showActor}>
        <AgentsConversationView
          {...context}
          selectedChat={unseen}
          bare
          readOnly={readOnly}
          readOnlyNote={readOnlyNote}
          messageLayout="row"
          composerStyle="v3"
          renderAvatar={renderAvatar}
          senderBadge={senderBadge}
          renderMenuItems={renderMenuItems}
          liveReadMessageId={liveReadMessageId}
          renderFooter={renderFooter}
          renderMeta={renderMeta}
          messageHighlight={(m) => (currentUser && m.from !== "user" && mentionsUser(m.body, currentUser.id) ? "me" : m.priority === "blocking" ? "urgent" : null)}
          openAtLastRead={openAtLastRead}
          dictate={dictate}
          initialReadMessageId={initialReadMessageId}
          onOpenThread={channelId && !inThread ? openThread : undefined}
          threadSummaries={threadSummaries}
          mayDrive={(id) => mayDrive(id) !== false}
          onComposerInput={signalTyping ? () => void sendTyping(channelId!) : undefined}
          aboveComposer={TYPING_LIVE && channelId != null ? <TypingLine text={typingText(typers.get(channelId) ?? [])} /> : null}
          {...viewProps}
        />
      </ActorMentionContext.Provider>
      </ActorNameContext.Provider>
      <Dialog open={receiptsFor != null} onOpenChange={(o) => !o && setReceiptsFor(null)}>
        <DialogContent className="gap-0 p-0 sm:max-w-sm">
          {receiptsFor ? <Receipts message={receiptsFor} rows={receiptsOf(receiptsFor)} now={now} /> : null}
        </DialogContent>
      </Dialog>
      {!onOpenThread && channelId != null ? (
        <Sheet open={sheetThread != null} onOpenChange={(o) => !o && setSheetThread(null)}>
          <SheetContent side="right" showCloseButton={false} className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-md">
            <SheetTitle className="sr-only">Thread</SheetTitle>
            {sheetThread != null ? <ThreadPanel key={`${channelId}:${sheetThread}`} channel={channelId} root={sheetThread} currentUser={currentUser} onClose={() => setSheetThread(null)} openedByTap context={context} /> : null}
          </SheetContent>
        </Sheet>
      ) : null}
    </div>
  )
}
