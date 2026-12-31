import { AgentChatBubble, StagedFileList } from "@/components/chat/bubbles"
import { AgentPromptCard, DismissedPromptsBar } from "@/components/chat/prompt-card"
import { AgentTerminalPanel } from "@/components/chat/terminal"
import { ChatFilesTab } from "@/components/chat/files-tab"
import { QuestionActionButton, QuestionDialog } from "@/components/chat/structured-question"
import { ArrowDownIcon, ArrowLeftIcon, AtSignIcon, CheckIcon, ChevronDownIcon, EyeOffIcon, InboxIcon, MicIcon, MicOffIcon, MoreHorizontalIcon, PaperclipIcon, ReplyIcon, SendIcon, SmileIcon, TerminalIcon, XIcon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { MESSAGE_PAGE_SIZE, buildThreadItems } from "@/lib/live-mappers"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { appendDesignRef, type DesignRef } from "@/lib/design-ref"
import { cn } from "@/lib/utils"
import { composerEmojiGroups, messagePriorityOptions, type AgentChatContext, type AgentMessage, type AgentTerminalSessionView, type MessagePriority, type StagedFile, type TargetMember } from "@/lib/workspace-view"
import { detectMention } from "@/lib/mention"
import { clampActive, mentionKey, mentionPickerKey, rankMentionMatches } from "@/lib/mention-picker"
import { encodeMentions, plainExcerpt, type PickedMention } from "@/lib/mention-tokens"
import { PageMentionContext } from "@/lib/markdown-contexts"
import { fileReferenceText, spliceAtCaret } from "@/lib/composer"
import { markChannelRead, sendTaskflowAgentMessage, type TaskflowWorkspace } from "@/lib/taskflow-api"
import { type AuthUser } from "@/lib/auth-api"
import { cancelBody, parseQuestionSet, questionState, type QuestionSet } from "@/lib/structured-questions"
import { firstUnreadIndex, isAtBottom, tailChange, unreadCountFrom, windowCountToRevealBoundary } from "@/lib/thread-follow"
import { speechRecognitionSupported, startDictation, type DictationHandle } from "@/lib/speech"
import { proofsayDictationSupported, startProofsayDictation } from "@/lib/proofsay-dictation"
import { whisperDictationSupported, startWhisperDictation } from "@/lib/whisper-dictation"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, Fragment, type ChangeEvent, type DragEvent, type FormEvent, type ReactNode, type UIEvent } from "react"
import { useNavigate } from "react-router-dom"


/// #55: the conversation view reads its inputs from PROPS, not from the router
/// outlet, so it can be mounted somewhere that has no route of its own — the
/// chat dock. `AgentsConversationRoute` below keeps the Agents page unchanged by
/// feeding it the outlet context.
///
/// `variant` only tunes density: "compact" is the same component with the same
/// features in a ~380px panel. Splitting it into a second, simpler chat is what
/// would let the two drift.
const alwaysDrive = () => true

/// Row layout: does `message` carry on from the row above it (same sender,
/// within five minutes, no date line between, not a reply)? Then it drops
/// the repeated avatar and name.
function continuesFrom(prev: { type: string; message?: AgentMessage } | undefined, message: AgentMessage): boolean {
  if (!prev || prev.type !== "message" || !prev.message) return false
  const p = prev.message
  if (p.from !== message.from || message.replyTo || p.questions) return false
  if (!p.createdAt || !message.createdAt) return false
  return Date.parse(message.createdAt) - Date.parse(p.createdAt) < 5 * 60_000
}

/// Unsent drafts per conversation, for this tab's session.
const DRAFTS = new Map<string, string>()

export function AgentsConversationView({
  selectedChat,
  messagesLoaded = true,
  selectedSession,
  onSendMessage,
  onRetryMessage,
  onCancelMessage,
  canManageMembers,
  addMemberCandidates,
  onAddMember,
  pendingPrompt,
  onAnswerPrompt,
  onDismissPrompt,
  dismissedPrompts,
  onReopenPrompt,
  onLoadOlder,
  onCreateTask,
  onEditMessage,
  currentUser,
  variant = "full",
  contextChip = null,
  onClearContextChip,
  showDesignBadge = true,
  readCursorMessages,
  pageMentions,
  onOpenPage,
  onOpenThread,
  threadSummaries,
  mayDrive = alwaysDrive,
  messageLayout = "bubble",
  renderAvatar,
  senderBadge,
  renderBody,
  renderActions,
  renderMenuItems,
  liveReadMessageId,
  renderFooter,
  renderMeta,
  bare = false,
  readOnly = false,
  readOnlyNote,
  onComposerInput,
  aboveComposer,
  composerStyle = "classic",
  messageHighlight,
  openAtLastRead = false,
  initialReadMessageId,
  dictate = false,
}: AgentsOutletContext & {
  variant?: "full" | "compact" | "design"
  /// #506: the design pages `@page:` can mention. Absent (every surface but the
  /// design page), `@page:` lists nothing.
  pageMentions?: { route: string; label: string }[]
  /// #506: open a mentioned page — makes page chips in this thread clickable.
  onOpenPage?: (route: string) => void
  contextChip?: { label: string; ref: DesignRef } | null
  onClearContextChip?: () => void
  showDesignBadge?: boolean
  /// Messages used ONLY to compute the mark-read watermark. Defaults to
  /// `selectedChat.messages`, which is what every caller now wants.
  ///
  /// It was added for the design rail, which RENDERED a filtered (is_design) view
  /// while having to advance the read cursor over the whole channel. That rail
  /// no longer renders a subset — the design room IS the filter now — so it
  /// passes nothing here and reads as the Agents page does. Kept because the
  /// distinction it names is real and a rail that renders a subset would need it
  /// again; nothing passes it today.
  readCursorMessages?: AgentMessage[]
  /// #1132: open a thread panel for this root id. Absent: no thread actions.
  onOpenThread?: (rootId: string) => void
  /// #1132: reply counts by root id, for the links under root bubbles.
  threadSummaries?: Record<string, { replyCount: number; lastReplyAt: string | null }>
  /// #1127: may the viewer answer this agent's prompts and type into its
  /// terminal? v3 passes the server's rule; omitted, every control shows.
  mayDrive?: (agentId: number) => boolean
  /// v3 chat (#5918): flat rows instead of bubbles; see AgentChatBubble.
  messageLayout?: "bubble" | "row"
  renderAvatar?: (from: string) => ReactNode
  senderBadge?: (from: string) => string | null
  renderBody?: (message: AgentMessage) => ReactNode | null
  renderActions?: (message: AgentMessage) => ReactNode
  /// #1503: items for a row's "More" menu; passing it folds the toolbar down
  /// to three actions (see AgentChatBubble).
  renderMenuItems?: (message: AgentMessage) => ReactNode
  /// #1503: the viewer's read cursor as it is NOW (it advances as messages
  /// scroll into view). The frozen `initialReadMessageId` keeps the divider
  /// where it was; this keeps the counts honest about what is still unread.
  liveReadMessageId?: number | null
  renderFooter?: (message: AgentMessage) => ReactNode
  renderMeta?: (message: AgentMessage) => ReactNode
  /// v3 draws its own room header and details panel, so this view drops its
  /// title bar and the Messages/Files switch (Files lives in v3's panel).
  bare?: boolean
  /// An archived room: no composer (the server refuses posts there). Hidden,
  /// not unmounted, so a draft survives an Unarchive.
  readOnly?: boolean
  /// Says why there is no composer (an archived room, an agents-only chat).
  readOnlyNote?: string
  /// The person typed in the composer (v3: "X is writing" signals).
  onComposerInput?: () => void
  /// Just above the composer (v3: who else is writing).
  aboveComposer?: ReactNode
  /// "v3": chat.html's composer (attach, @, emoji; an Enter hint; a labelled
  /// Send). Same behaviour, different dress; v2 surfaces keep "classic".
  composerStyle?: "classic" | "v3"
  /// Row layout: which messages to mark as yours ("me") or urgent.
  messageHighlight?: (message: AgentMessage) => "me" | "urgent" | null
  /// #1494 (v3 rooms only): open the conversation at the last-read boundary
  /// with an unread divider instead of pinning to the newest message, so a
  /// room arrives with its unread messages still unread and visible. Off for
  /// every legacy surface (agents page, chat dock): they keep pinning to the
  /// bottom exactly as before.
  openAtLastRead?: boolean
  /// #1494: the viewer's read cursor (the newest message id they had read)
  /// snapshotted when the room was opened, before mark-read-by-sight can
  /// advance it. Required for `openAtLastRead` to engage; null/undefined
  /// (cursor not known yet) falls back to the classic open-at-bottom.
  initialReadMessageId?: number | null
  /// #739: show the dictation mic in the v3 composer (browser speech
  /// recognition; audio never touches our server). Opt-in per surface —
  /// legacy composers keep no mic. Hidden automatically where the browser
  /// has no SpeechRecognition.
  dictate?: boolean
}) {
  const compact = variant === "compact"
  const v3Composer = composerStyle === "v3"
  const isDesign = variant === "design"
  const navigate = useNavigate()

  const [draftMessage, setDraftMessage] = useState("")
  const [messagePriority, setMessagePriority] = useState<MessagePriority>("normal")
  // #1635: ephemeral message delivered directly to agents without persisting.
  const [oneOff, setOneOff] = useState(false)
  const [sendingOneOff, setSendingOneOff] = useState(false)
  // #29: in a group channel, direct a message at one or more members — agents
  // (routed to their pane) and/or users (a mention). Empty = broadcast.
  const [targetMembers, setTargetMembers] = useState<TargetMember[]>([])
  // #29: the in-progress `@mention` (an `@` being typed), for the member picker.
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null)
  // #1122: the highlighted picker row (↑/↓, Enter/Tab picks it), and the `@`
  // the person dismissed with Esc, which stays closed until a NEW `@` is typed.
  const [mentionActive, setMentionActive] = useState(0)
  const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null)
  const [mentionActiveFor, setMentionActiveFor] = useState<string | null>(null)
  const currentMentionKey = mentionKey(mention)
  if (mentionActiveFor !== currentMentionKey) {
    // A new query starts at the best match (render-time adjust, not an effect).
    setMentionActiveFor(currentMentionKey)
    setMentionActive(0)
  }
  // #29: the "To:" multi-select popover open state.
  const [targetPickerOpen, setTargetPickerOpen] = useState(false)
  const [stagedFiles, setStagedFiles] = useState<StagedFile[]>([])
  // #318: the entities the picker inserted into the draft, so the send can
  // store them by id. Plain `@Name` text the picker did not insert stays text.
  const [pickedMentions, setPickedMentions] = useState<PickedMention[]>([])
  // #317: the message the next send answers, shown above the composer.
  const [replyingTo, setReplyingTo] = useState<AgentMessage | null>(null)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const threadRef = useRef<HTMLDivElement>(null)
  const pendingCaret = useRef<number | null>(null)
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false)
  // #739 dictation (opt-in `dictate` prop): offline Whisper in a worker is
  // primary; browser SpeechRecognition remains only for browsers without
  // Worker/MediaRecorder (and its audio leaves the device — see speech.ts).
  const [dictating, setDictating] = useState(false)
  const [dictError, setDictError] = useState<string | null>(null)
  const [dictStatus, setDictStatus] = useState<string | null>(null)
  const dictationRef = useRef<DictationHandle | null>(null)
  const [dictWhisper] = useState(() => whisperDictationSupported())
  const [dictSupported] = useState(() => whisperDictationSupported() || speechRecognitionSupported())
  const stopDictation = () => {
    dictationRef.current?.stop()
    dictationRef.current = null
    setDictating(false)
  }
  const canSendMessage = draftMessage.trim().length > 0 || stagedFiles.length > 0
  const focusComposer = () => {
    composerRef.current?.focus()
  }

  /// #317: scroll a quoted parent into view and flash it. A parent outside the
  /// rendered window (an older page) has no element yet: it opens in the side
  /// panel instead (loaded from the server by id, as pins do), where a room
  /// has one.
  const scrollToMessage = (id: string): boolean => {
    const node = threadRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`)
    if (!node) return false
    node.scrollIntoView({ block: "center", behavior: "smooth" })
    node.classList.add("ring-2", "ring-primary/40", "rounded-lg")
    setTimeout(() => node.classList.remove("ring-2", "ring-primary/40", "rounded-lg"), 1200)
    return true
  }
  const jumpToMessage = (id: string) => {
    if (!scrollToMessage(id)) onOpenThread?.(id)
  }

  // Auto-grow the composer textarea with its content, up to ~180px (capped on short viewports).
  useEffect(() => {
    const textarea = composerRef.current
    if (!textarea) return
    textarea.style.height = "auto"
    const maxPx = typeof window !== "undefined" ? Math.min(180, Math.round(window.innerHeight * 0.32)) : 180
    textarea.style.height = `${Math.min(textarea.scrollHeight, maxPx)}px`
  }, [draftMessage])

  // Restore the caret after an emoji is spliced into the draft.
  useEffect(() => {
    if (pendingCaret.current === null || !composerRef.current) return
    composerRef.current.setSelectionRange(pendingCaret.current, pendingCaret.current)
    pendingCaret.current = null
  }, [draftMessage])

  /// Insert text at the caret, replacing any selection, and put the caret after
  /// it once React has re-rendered (see the `pendingCaret` effect above).
  /// Shared by the emoji picker and the newline shortcuts so the caret cannot
  /// jump to the end on one path and not the other.
  const insertAtCaret = (text: string) => {
    const textarea = composerRef.current
    const start = textarea?.selectionStart ?? draftMessage.length
    const end = textarea?.selectionEnd ?? draftMessage.length
    const { value, caret } = spliceAtCaret(draftMessage, start, end, text)
    pendingCaret.current = caret
    setDraftMessage(value)
    textarea?.focus()
  }

  const insertEmoji = (emoji: string) => insertAtCaret(emoji)

  /// #739: start/stop dictation into the composer. Final segments land at
  /// the caret via the same splice every other insert uses.
  const toggleDictate = () => {
    if (dictating) {
      stopDictation()
      return
    }
    setDictError(null)
    setDictStatus(null)
    const callbacks = {
      onFinalText: (text: string) => insertAtCaret(text),
      onError: (msg: string) => {
        setDictError(msg)
        setDictStatus(null)
        setDictating(false)
        dictationRef.current = null
      },
      onEnd: () => {
        dictationRef.current = null
        setDictating(false)
        setDictStatus(null)
      },
    }
    const startFallback = () => {
      const fb = dictWhisper
        ? startWhisperDictation({ ...callbacks, onStatus: setDictStatus })
        : startDictation(callbacks)
      if (!fb) {
        setDictError("Dictation isn't supported in this browser.")
        setDictating(false)
        dictationRef.current = null
        return
      }
      dictationRef.current = fb
      setDictating(true)
    }
    const handle = proofsayDictationSupported()
      ? startProofsayDictation({
          ...callbacks,
          onStatus: setDictStatus,
          onUnavailable: startFallback,
        })
      : null
    if (handle) {
      dictationRef.current = handle
      setDictating(true)
      return
    }
    startFallback()
  }
  useEffect(() => () => dictationRef.current?.stop(), [])

  // Clicking a staged file drops [its-name] at the caret, so a message can point
  // at one specific attachment among several.
  const insertFileReference = (name: string) => insertAtCaret(fileReferenceText(name))

  // #29: every addressable member of the room — agents (pane delivery) and users
  // (mention). A member with no id is not a target and is dropped, and YOU are
  // dropped too: you address other people, never yourself, so the current user
  // is never in the pick list (this is why your own name showed up before).
  const roomTargets: TargetMember[] = (selectedChat?.members ?? [])
    .map((member): TargetMember | null => {
      if (member.type === "agent" && member.agentId != null)
        return { kind: "agent", id: member.agentId, name: member.name }
      if (member.type === "human" && member.userId != null)
        return { kind: "user", id: member.userId, name: member.name }
      return null
    })
    .filter((t): t is TargetMember => t !== null)
    .filter((t) => !(t.kind === "user" && currentUser != null && t.id === currentUser.id))
    // Agents first, since only they can be directed to a pane.
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "agent" ? -1 : 1))

  const isTargeted = (t: TargetMember) =>
    targetMembers.some((m) => m.kind === t.kind && m.id === t.id)

  const addTarget = (t: TargetMember) =>
    setTargetMembers((prev) => (prev.some((m) => m.kind === t.kind && m.id === t.id) ? prev : [...prev, t]))

  const toggleTarget = (t: TargetMember) =>
    setTargetMembers((prev) =>
      prev.some((m) => m.kind === t.kind && m.id === t.id)
        ? prev.filter((m) => !(m.kind === t.kind && m.id === t.id))
        : [...prev, t]
    )

  // The room's targets matching the in-progress @mention (by display name),
  // online or offline, so anyone can always be addressed. `@page:` switches the
  // list to design pages (#506) where the surface supplies them.
  const openMention = mention && mention.start !== mentionDismissedAt ? mention : null
  const pageQuery = openMention && /^page:/i.test(openMention.query) ? openMention.query.slice(5).toLowerCase() : null
  // #1122: ranked, best match first (exact, prefix, word start, anywhere).
  const mentionMembers =
    openMention && pageQuery === null ? rankMentionMatches(roomTargets, openMention.query, (t) => t.name, 6) : []
  const mentionPages =
    pageQuery !== null && pageMentions ? rankMentionMatches(pageMentions, pageQuery, (p) => `${p.label} ${p.route}`, 8) : []
  const mentionRows = mentionPages.length ? mentionPages.length : mentionMembers.length
  const activeRow = clampActive(mentionActive, mentionRows)
  const pickMentionRow = (index: number) => {
    if (mentionPages.length) {
      const page = mentionPages[index]
      if (page) insertMention({ kind: "page", id: page.route, label: page.label })
    } else {
      const target = mentionMembers[index]
      if (target) selectMention(target)
    }
  }

  /// Replace the in-progress `@query` with `@Label ` and remember what it names.
  const insertMention = (picked: PickedMention) => {
    if (!mention) return
    const textarea = composerRef.current
    const caret = textarea?.selectionStart ?? draftMessage.length
    const token = `@${picked.label} `
    const next = draftMessage.slice(0, mention.start) + token + draftMessage.slice(caret)
    pendingCaret.current = mention.start + token.length
    setDraftMessage(next)
    setPickedMentions((prev) => [...prev, picked])
    setMention(null)
    textarea?.focus()
  }

  const selectMention = (target: TargetMember) => {
    if (!mention) return
    insertMention({ kind: target.kind, id: String(target.id), label: target.name })
    // Picking a member from the @ list both writes the mention and adds them as a
    // target: an agent gets pane delivery (on reconnect if offline), a user is
    // recorded as an addressed mention.
    addTarget(target)
  }

  // The terminal stays CLOSED by default and is opened on demand from the header
  // terminal icon, showing as an overlay over the chat area. Switching
  // conversations closes it so the new chat starts clean. Resetting during
  // render (rather than in an effect) is the React-blessed "adjust state when a
  // prop changes" pattern and avoids a set-state-in-effect lint error.
  const chatKey = selectedChat?.id ?? ""
  // #739: dictation must never keep typing into the NEXT conversation.
  useEffect(() => {
    return () => {
      dictationRef.current?.stop()
      dictationRef.current = null
      setDictating(false)
    }
  }, [chatKey])
  const [terminalOpen, setTerminalOpen] = useState(false)
  const [terminalChatId, setTerminalChatId] = useState(chatKey)
  // #660: Messages | Files. The Files pane is not mounted until the tab is
  // FIRST opened (its page-1 fetch is the whole point of "only when opened");
  // after that it stays mounted, hidden, so its loaded pages and its realtime
  // prepend survive switching back and forth.
  const [chatTab, setChatTab] = useState<"messages" | "files">("messages")
  const [filesOpened, setFilesOpened] = useState(false)
  // A "jump to message" from the Files tab that needs the message rendered
  // before it can be scrolled to. Held as state (not a ref) so the effect
  // below runs after the grown window has painted.
  const [fileJumpTarget, setFileJumpTarget] = useState<string | null>(null)
  // #644: the structured-question dialog. An unanswered question opens it by
  // DEFAULT (the owner's ask) — ONCE per conversation visit: after this reader
  // has handled one, a second unanswered question does not pop over their work,
  // it waits behind the floating red control, which always shows the count.
  const [questionsHandled, setQuestionsHandled] = useState(false)
  const [questionOverride, setQuestionOverride] = useState<{ messageId: string; set: QuestionSet } | null>(null)
  // Client-side window: the thread renders only the last `visibleCount` messages
  // and reveals another page of MESSAGE_PAGE_SIZE as the user scrolls to the top.
  const [visibleCount, setVisibleCount] = useState(MESSAGE_PAGE_SIZE)
  if (terminalChatId !== chatKey) {
    // A draft belongs to its conversation: park this one, bring that one's back
    // (the view stays mounted when you switch rooms).
    DRAFTS.set(terminalChatId, draftMessage)
    setDraftMessage(DRAFTS.get(chatKey) ?? "")
    for (const staged of stagedFiles) if (staged.previewUrl) URL.revokeObjectURL(staged.previewUrl)
    setStagedFiles([])
    setTerminalChatId(chatKey)
    setTerminalOpen(false)
    // A directed target is per-conversation; switching chats resets it.
    setTargetMembers([])
    setMention(null)
    setTargetPickerOpen(false)
    // A reply belongs to the conversation it was started in.
    setReplyingTo(null)
    setPickedMentions([])
    // Switching conversations starts a fresh window at the most recent page.
    setVisibleCount(MESSAGE_PAGE_SIZE)
    // ...and on the Messages tab, with the Files tab unmounted until asked for
    // again in THIS conversation.
    setChatTab("messages")
    setFilesOpened(false)
    setFileJumpTarget(null)
    setQuestionsHandled(false)
    setQuestionOverride(null)
  }

  // #661: follow new messages only while the reader is following. The thread
  // goes to the bottom when the conversation changes, when the user sends, or
  // when a message is appended while they are already at the bottom. A reader
  // scrolled up keeps their place and gets a "new messages" pill instead.
  // Keyed on the LAST message, not the count: fetching older history also
  // changes the count, and used to throw the reader to the bottom.
  const messages = selectedChat?.messages
  const messageCount = messages?.length ?? 0
  const lastMessageId = messageCount ? messages![messageCount - 1].id : null
  // #1494: where this visit's unread boundary sits, against the cursor
  // snapshotted at open. -1 = nothing unread (or the feature is off).
  const lastReadSnapshot = openAtLastRead ? (initialReadMessageId ?? null) : null
  const boundaryIndex = lastReadSnapshot == null ? -1 : firstUnreadIndex(messages ?? [], lastReadSnapshot)
  const boundaryUnread = lastReadSnapshot == null ? 0 : unreadCountFrom(messages ?? [], lastReadSnapshot)
  // #1503: how many of those are STILL unread. The boundary is frozen for the
  // visit, but its label and the "new messages" pill kept saying "7 unread"
  // after all seven had been read.
  const stillUnread = lastReadSnapshot == null || liveReadMessageId == null ? null : unreadCountFrom(messages ?? [], Math.max(lastReadSnapshot, liveReadMessageId))
  const dividerLabel =
    stillUnread == null ? (boundaryUnread === 1 ? "1 unread message" : `${boundaryUnread} unread messages`) : stillUnread === 0 ? "New since your last visit" : stillUnread === 1 ? "1 unread message" : `${stillUnread} unread messages`
  const boundaryMessageId = boundaryIndex >= 0 ? messages![boundaryIndex].id : null
  // Bumped when a conversation opens at its boundary: the layout effect below
  // scrolls the divider into place once the (possibly grown) window renders.
  const [openAnchor, setOpenAnchor] = useState<{ nonce: number; id: string }>({ nonce: 0, id: "" })
  // The chat whose open has been settled (anchored at its boundary, or
  // classic-bottom with a known cursor). Left unset while the #1494 snapshot
  // is still unknown, so a late-arriving cursor can still anchor the room
  // instead of leaving it pinned to the bottom.
  const [anchoredChatKey, setAnchoredChatKey] = useState("")
  // Set from the scroll handler (only when it flips), so during render it holds
  // where the reader was BEFORE this change.
  const [atBottom, setAtBottom] = useState(true)
  const [unseenCount, setUnseenCount] = useState(0)
  // #1503: never more than is really still unread (read elsewhere, or by sight).
  const pillCount = stillUnread == null ? unseenCount : Math.min(unseenCount, stillUnread)
  // Bumped to ask the layout effect below to scroll to the bottom.
  const [pinRequest, setPinRequest] = useState(0)
  const [tail, setTail] = useState<{ chatKey: string; lastId: string | null }>({ chatKey, lastId: null })
  if (tail.chatKey !== chatKey || tail.lastId !== lastMessageId) {
    setTail({ chatKey, lastId: lastMessageId })
    const change = tailChange(tail.lastId, messages ?? [])
    // A new conversation, or the first messages to load into this one, starts
    // at the bottom — unless #1494 is on and there is unread to come back to:
    // then it opens at the last-read boundary (growing the window to reach it)
    // and the reader scrolls down through the unread messages themselves.
    if (tail.chatKey !== chatKey || tail.lastId == null) {
      if (lastMessageId != null && openAtLastRead && boundaryIndex >= 0 && boundaryMessageId != null) {
        // A fresh conversation starts from the reset window (above), not the
        // previous room's grown one; a first load into the same room keeps its.
        const baseWindow = tail.chatKey !== chatKey ? MESSAGE_PAGE_SIZE : visibleCount
        setVisibleCount(windowCountToRevealBoundary(messageCount, baseWindow, boundaryIndex))
        setOpenAnchor((a) => ({ nonce: a.nonce + 1, id: boundaryMessageId }))
        setUnseenCount(boundaryUnread)
        setAtBottom(false)
        setAnchoredChatKey(chatKey)
      } else {
        if (lastMessageId != null) {
          setPinRequest((n) => n + 1)
          // Unknown snapshot (#1494 on, cursor not in yet): leave the open
          // unsettled — the block below anchors when the cursor lands. A
          // known cursor with nothing unread settles as classic-bottom.
          if (!openAtLastRead || lastReadSnapshot != null) setAnchoredChatKey(chatKey)
        }
        setUnseenCount(0)
        setAtBottom(true)
      }
    } else if (change.appended > 0) {
      if (atBottom || change.ownAppended) {
        setPinRequest((n) => n + 1)
        setUnseenCount(0)
      } else {
        setUnseenCount((n) => n + change.appended)
        // The window is the last `visibleCount` messages, so an append would
        // drop the oldest rendered one and shift what the reader is looking at.
        // Grow the window instead while they are scrolled up.
        setVisibleCount((n) => n + change.appended)
      }
    }
  }
  // #1494: the snapshot landed after the messages did (the room already opened
  // classic-bottom above). Anchor now, once — `anchoredChatKey` is what stops
  // this firing again on later renders of the same visit.
  if (
    openAtLastRead &&
    boundaryIndex >= 0 &&
    boundaryMessageId != null &&
    lastMessageId != null &&
    tail.chatKey === chatKey &&
    tail.lastId === lastMessageId &&
    anchoredChatKey !== chatKey
  ) {
    setVisibleCount(windowCountToRevealBoundary(messageCount, visibleCount, boundaryIndex))
    setOpenAnchor((a) => ({ nonce: a.nonce + 1, id: boundaryMessageId }))
    setUnseenCount(boundaryUnread)
    setAtBottom(false)
    setAnchoredChatKey(chatKey)
  }
  useLayoutEffect(() => {
    const el = threadRef.current
    if (el && pinRequest) el.scrollTop = el.scrollHeight
  }, [pinRequest])
  // #1494: place the unread divider about a third down the viewport, so the
  // last read messages sit above it, the first unread below it, and the rest
  // of the unread run is a scroll-down the reader makes themselves. Keyed on
  // the anchor nonce only — growing the window while scrolling up for older
  // history must never yank the reader back here.
  useLayoutEffect(() => {
    if (!openAnchor.nonce) return
    const el = threadRef.current
    if (!el) return
    let frame = 0
    let tries = 0
    const place = () => {
      const node =
        el.querySelector<HTMLElement>("[data-unread-divider]") ??
        (openAnchor.id ? el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(openAnchor.id)}"]`) : null)
      if (!node) {
        if (tries++ < 30) frame = requestAnimationFrame(place)
        return
      }
      const rootRect = el.getBoundingClientRect()
      const nodeRect = node.getBoundingClientRect()
      el.scrollTop = Math.max(0, el.scrollTop + (nodeRect.top - rootRect.top) - el.clientHeight * 0.35)
    }
    place()
    return () => cancelAnimationFrame(frame)
  }, [openAnchor])
  const scrollToBottom = () => {
    threadRef.current?.scrollTo({ top: threadRef.current.scrollHeight, behavior: "smooth" })
  }

  // Images and attachment previews load after the message renders and grow the
  // thread; a reader at the bottom stays there. `load` does not bubble, so this
  // listens in the capture phase. It reads the DOM, not `atBottom`, so the
  // listener never needs re-binding.
  useEffect(() => {
    const el = threadRef.current
    if (!el) return
    let wasAtBottom = true
    const track = () => {
      wasAtBottom = isAtBottom(el)
    }
    const repin = () => {
      // #1494: a room that opened at its unread boundary must not be dragged
      // to the bottom by late-loading rows growing underneath it.
      if (wasAtBottom && !openAtLastRead) el.scrollTop = el.scrollHeight
    }
    el.addEventListener("scroll", track, { passive: true })
    el.addEventListener("load", repin, true)
    // Rows also grow after they render without any `load`: reactions, delivery
    // receipts, "ran N tools" and thread counts arrive from their own reads.
    // Without this the room opened ~200 px above its last message (Dalmas:
    // "no scroll to bottom").
    const grown = new MutationObserver(repin)
    grown.observe(el, { childList: true, subtree: true, characterData: true })
    return () => {
      el.removeEventListener("scroll", track)
      el.removeEventListener("load", repin, true)
      grown.disconnect()
    }
    // #1494: `openAtLastRead` is in the deps so `repin` reads the current
    // value; it never flips for a mounted surface, so this still binds once.
  }, [openAtLastRead])

  // Mark-read by SIGHT: my read cursor advances to the newest saved message
  // that has actually been on screen (at least half of it, or half the view
  // for a tall one) while the tab is visible. Never backwards, debounced, and
  // best-effort (a failed cursor update is silent). Before, opening a room
  // marked everything read even when you never scrolled down to it.
  const liveChannelId = selectedChat?.liveChannelId ?? null
  void readCursorMessages
  useEffect(() => {
    const root = threadRef.current
    if (!root || !liveChannelId) return
    let seen = 0
    let sent = 0
    let timer: number | undefined
    const flush = () => {
      if (document.visibilityState !== "visible" || seen <= sent) return
      sent = seen
      void markChannelRead(liveChannelId, seen).catch(() => {})
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue
          const enough = e.intersectionRatio >= 0.5 || e.intersectionRect.height >= root.clientHeight * 0.5
          const id = Number((e.target as HTMLElement).dataset.messageId)
          if (enough && Number.isInteger(id) && id > seen) seen = id
        }
        window.clearTimeout(timer)
        timer = window.setTimeout(flush, 600)
      },
      { root, threshold: [0, 0.5, 1] },
    )
    const watched = new WeakSet<Element>()
    const observeRows = () => {
      root.querySelectorAll("[data-message-id]").forEach((el) => {
        if (watched.has(el)) return
        watched.add(el)
        io.observe(el)
      })
    }
    observeRows()
    const rows = new MutationObserver(observeRows)
    rows.observe(root, { childList: true, subtree: true })
    document.addEventListener("visibilitychange", flush)
    return () => {
      window.clearTimeout(timer)
      io.disconnect()
      rows.disconnect()
      document.removeEventListener("visibilitychange", flush)
    }
  }, [liveChannelId])

  // The window shows the last N messages; a new message lands at the end, so it
  // is always inside the window and the bottom-scroll effect above reveals it.
  const windowedMessages = useMemo(
    () => (selectedChat ? selectedChat.messages.slice(Math.max(0, messageCount - visibleCount)) : []),
    [selectedChat, messageCount, visibleCount]
  )
  const hasMoreOlder = visibleCount < messageCount
  // #1494: the divider sits before the first unread message in the rendered
  // window. When the boundary itself is older than the window (a very long
  // absence), the divider fronts the window instead — every rendered message
  // is unread, and the label still counts them all.
  const dividerMessageId =
    boundaryIndex < 0 ? null : ((messages ?? [])[Math.max(boundaryIndex, Math.max(0, messageCount - windowedMessages.length))]?.id ?? null)

  // #644: every question in this conversation that still needs an answer. The
  // STATE comes from the thread itself (a reply answers it, a cancellation
  // sentence cancels it — no extra field), so it stays right on every surface
  // and across reloads without a write.
  const openQuestions = useMemo(() => {
    const list = messages ?? []
    return list
      .filter((message) => message.questions && message.status === "posted" && questionState(message, list) === "open")
      .map((message) => ({ messageId: message.id, set: parseQuestionSet(message.questions) }))
      .filter((entry): entry is { messageId: string; set: QuestionSet } => entry.set !== null)
  }, [messages])
  // The newest open question — what opens by default (until this visit has
  // handled one) and what the floating control offers.
  const defaultQuestion = questionsHandled ? null : (openQuestions[openQuestions.length - 1] ?? null)
  const activeQuestion = questionOverride ?? defaultQuestion
  const answerQuestion = (question: { messageId: string; set: QuestionSet }, body: string) => {
    if (!selectedChat || !body) return
    // The answer is an ordinary reply — the whole point of #644's design.
    onSendMessage(selectedChat, body, "normal", [], [], Number(question.messageId))
    closeQuestion()
  }
  const cancelQuestion = (question: { messageId: string; set: QuestionSet }) => {
    if (!selectedChat) return
    onSendMessage(selectedChat, cancelBody(question.set), "normal", [], [], Number(question.messageId))
    closeQuestion()
  }
  const closeQuestion = () => {
    setQuestionsHandled(true)
    setQuestionOverride(null)
  }

  /// #660: a "jump to message" from the Files tab. Two differences from the
  /// bubble's own `jumpToMessage`: the target may be in a page the client has
  /// fetched but is not RENDERING (the window shows the last `visibleCount`),
  /// so the window grows to cover it first; and the answer is honest — `false`
  /// when the message is older than everything loaded, which the Files tab
  /// relays to the reader instead of doing nothing. A refused jump does not
  /// switch tabs: there would be nothing to see.
  const jumpToFileMessage = (messageId: number): boolean => {
    const list = messages ?? []
    const index = list.findIndex((message) => message.id === String(messageId))
    if (index < 0) {
      // Not loaded: open it in the side panel by id, where the room has one.
      if (!onOpenThread) return false
      onOpenThread(String(messageId))
      return true
    }
    if (index < messageCount - visibleCount) setVisibleCount(messageCount - index)
    setChatTab("messages")
    setFileJumpTarget(String(messageId))
    return true
  }
  // The scroll itself, one frame after the grown window renders. Keyed on
  // `visibleCount` too, because growing the window is a separate render.
  useEffect(() => {
    if (!fileJumpTarget) return
    const frame = requestAnimationFrame(() => {
      scrollToMessage(fileJumpTarget)
      setFileJumpTarget(null)
    })
    return () => cancelAnimationFrame(frame)
  }, [fileJumpTarget, visibleCount])

  // Reverse-infinite-scroll anchor: revealing older messages grows the container
  // at the top, which would shove the reading position down. We snapshot the
  // pre-growth scrollHeight on the scroll that triggers a reveal, then — after
  // the DOM grows — add the height delta back onto scrollTop so the messages the
  // user was reading stay exactly in place (no jump to the top).
  const pendingRevealAnchor = useRef<number | null>(null)
  useLayoutEffect(() => {
    const el = threadRef.current
    const anchor = pendingRevealAnchor.current
    if (el && anchor != null) {
      el.scrollTop += el.scrollHeight - anchor
      pendingRevealAnchor.current = null
    }
  }, [visibleCount])

  const handleThreadScroll = (event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget
    const nowAtBottom = isAtBottom(el)
    if (nowAtBottom !== atBottom) setAtBottom(nowAtBottom)
    if (nowAtBottom && unseenCount) setUnseenCount(0)
    // #56: everything fetched is already revealed — ask the server for older.
    if (el.scrollTop < 48 && visibleCount >= messageCount) onLoadOlder()
    if (el.scrollTop < 48 && visibleCount < messageCount) {
      pendingRevealAnchor.current = el.scrollHeight
      setVisibleCount((current) => Math.min(current + MESSAGE_PAGE_SIZE, messageCount))
    }
  }

  // Revoke every staged preview URL when the composer unmounts so switching
  // chats mid-compose doesn't leak object URLs.
  useEffect(() => {
    return () => {
      setStagedFiles((current) => {
        for (const staged of current) {
          if (staged.previewUrl) URL.revokeObjectURL(staged.previewUrl)
        }
        return current
      })
    }
  }, [])

  /// Stage files for upload. The picker and drag-and-drop both land here so the
  /// two entry points cannot drift on preview URLs, id shape, or which types get
  /// a thumbnail — a dropped image must behave exactly like a picked one.
  const stageFiles = (incoming: File[]) => {
    if (!incoming.length) return
    setStagedFiles((current) => [
      ...current,
      ...incoming.map((file) => ({
        id: `staged:${Date.now()}:${file.name}:${Math.random().toString(36).slice(2, 8)}`,
        file,
        previewUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
      })),
    ])
  }

  const handleFileSelect = (event: ChangeEvent<HTMLInputElement>) => {
    stageFiles(Array.from(event.target.files ?? []))
    // Reset so picking the same file again re-fires change.
    event.target.value = ""
  }

  // Drag-and-drop onto the conversation. `dragenter`/`dragleave` fire for every
  // child element the cursor crosses, so a boolean would flicker off the moment
  // the pointer moved from the thread onto a message bubble. Counting enters
  // against leaves tracks the section as a whole.
  const dragDepth = useRef(0)
  const [isDraggingFiles, setIsDraggingFiles] = useState(false)

  /// Only FILE drags. Dragging selected text, a link, or one of the board's
  /// cards also fires these events, and offering to "drop files here" for a text
  /// selection would be a lie.
  const isFileDrag = (event: DragEvent<HTMLElement>) =>
    Array.from(event.dataTransfer?.types ?? []).includes("Files")

  const handleDragEnter = (event: DragEvent<HTMLElement>) => {
    if (!isFileDrag(event)) return
    event.preventDefault()
    dragDepth.current += 1
    setIsDraggingFiles(true)
  }

  const handleDragOver = (event: DragEvent<HTMLElement>) => {
    if (!isFileDrag(event)) return
    // Without preventDefault the browser refuses the drop and opens the file in
    // a new tab instead — the default action for a dragged file.
    event.preventDefault()
    event.dataTransfer.dropEffect = "copy"
  }

  const handleDragLeave = (event: DragEvent<HTMLElement>) => {
    if (!isFileDrag(event)) return
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setIsDraggingFiles(false)
  }

  const handleDrop = (event: DragEvent<HTMLElement>) => {
    if (!isFileDrag(event)) return
    event.preventDefault()
    dragDepth.current = 0
    setIsDraggingFiles(false)
    stageFiles(Array.from(event.dataTransfer.files ?? []))
    // The files are staged, not sent — the composer keeps them so the user can
    // add a message, review, or remove one before sending.
    requestAnimationFrame(focusComposer)
  }

  const removeStagedFile = (id: string) => {
    setStagedFiles((current) => {
      const target = current.find((staged) => staged.id === id)
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
      return current.filter((staged) => staged.id !== id)
    })
  }

  const handleSendMessage = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selectedChat) return
    const trimmedMessage = draftMessage.trim()
    if (!trimmedMessage && stagedFiles.length === 0) return

    // #Task8: the design rail appends the inspected element's encoded ref to
    // the body here; `is_design` itself is set by the rail's own
    // `onSendMessage` wiring (Task 9/10), keeping this component send-agnostic.
    // #318: the names the picker inserted become id tokens; nothing else does.
    const encoded = encodeMentions(trimmedMessage, pickedMentions)
    const outgoingBody = isDesign && contextChip ? appendDesignRef(encoded, contextChip.ref) : encoded

    // #1635: one-off ephemeral messages bypass optimistic React state and browser
    // caches completely, posting directly to the API with `one_off: true`.
    if (oneOff) {
      if (!selectedChat.liveChannelId) {
        toast.error("Open a live channel to send a one-off message.")
        return
      }
      if (!trimmedMessage) {
        toast.error("One-off messages require text (attachments are not stored).")
        return
      }
      if (sendingOneOff) return
      setSendingOneOff(true)
      const priorityForApi =
        messagePriority === "blocking" ? "urgent" : messagePriority === "needs-response" ? "important" : "normal"
      const targetsForApi = selectedChat.mode === "channel" ? targetMembers.map((t) => ({ kind: t.kind, id: t.id })) : []
      void sendTaskflowAgentMessage({
        channel: selectedChat.liveChannelId,
        body_markdown: outgoingBody,
        priority: priorityForApi,
        targets: targetsForApi,
        one_off: true,
        reply_to: replyingTo && /^\d+$/.test(replyingTo.id) ? Number(replyingTo.id) : null,
      })
        .then(() => {
          toast.success("One-off message sent (never stored in DB or history).")
          setDraftMessage("")
          setReplyingTo(null)
          setPickedMentions([])
          setTargetMembers([])
          setTargetPickerOpen(false)
          setMessagePriority("normal")
          setOneOff(false)
          onClearContextChip?.()
          requestAnimationFrame(focusComposer)
        })
        .catch((err) => {
          toast.error(err instanceof Error ? err.message : "Could not send one-off message.")
        })
        .finally(() => setSendingOneOff(false))
      return
    }

    onSendMessage(
      selectedChat,
      outgoingBody,
      messagePriority,
      stagedFiles.map((staged) => staged.file),
      selectedChat.mode === "channel" ? targetMembers : [],
      replyingTo && /^\d+$/.test(replyingTo.id) ? Number(replyingTo.id) : null
    )
    setReplyingTo(null)
    setPickedMentions([])
    // Revoke the composer's own preview URLs; the optimistic bubble mints its
    // own from the same File objects, so these are no longer needed.
    for (const staged of stagedFiles) {
      if (staged.previewUrl) URL.revokeObjectURL(staged.previewUrl)
    }
    setDraftMessage("")
    setStagedFiles([])
    setMessagePriority("normal")
    setEmojiPickerOpen(false)
    setTargetMembers([])
    setTargetPickerOpen(false)
    onClearContextChip?.()
    requestAnimationFrame(focusComposer)
  }

  // A hand-typed or stale conversation id doesn't resolve to a chat — show the
  // same empty state as the index route rather than a broken thread.
  if (!selectedChat) {
    return <AgentsConversationEmpty />
  }

  const chatLabel = selectedChat.mode === "channel" ? "Group chat" : "DM"

  return (
    // #506: page chips in this thread open the page where the surface can.
    <PageMentionContext.Provider value={onOpenPage ?? null}>
    <section
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drop affordance. Rendered only while a file drag is in flight, and
          pointer-events-none so it cannot swallow the drop it is advertising —
          the events stay on the section underneath. */}
      {isDraggingFiles ? (
        <div className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-xl border-2 border-dashed border-primary/60 bg-background/80 backdrop-blur-[2px]">
          <div className="flex flex-col items-center gap-2 text-center">
            <PaperclipIcon className="h-7 w-7 text-primary" />
            <p className="text-sm font-medium text-foreground">Drop files to attach</p>
            <p className="text-xs text-muted-foreground">
              They'll be added to your message — nothing sends until you do.
            </p>
          </div>
        </div>
      ) : null}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* #55: the dock draws its own header (title, switcher, minimise,
            close), so this one would be a second title bar in a 380px panel. */}
        <div className={cn("flex items-center justify-between gap-3 border-b px-4 py-3", (compact || isDesign || bare) && "hidden")}>
          <div className="flex min-w-0 items-center gap-2">
            {/* Mobile-only back control: returns to the full-screen list. On
                lg+ the list is always visible beside the thread, so it's hidden. */}
            <Button
              variant="ghost"
              size="icon-sm"
              className="-ml-1 shrink-0 lg:hidden"
              onClick={() => navigate("/chat")}
            >
              <ArrowLeftIcon />
              <span className="sr-only">Back to conversations</span>
            </Button>
            <h2 className="truncate text-sm font-semibold">{selectedChat.title}</h2>
            <span className="shrink-0 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800 ring-1 ring-emerald-200">
              {chatLabel}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => setTerminalOpen((open) => !open)}
              aria-label="Toggle terminal"
              title="Terminal"
            >
              <TerminalIcon />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="ghost" size="icon-sm" aria-label="More actions" title="More actions">
                    <MoreHorizontalIcon />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" className="min-w-56">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Add member</DropdownMenuLabel>
                  {canManageMembers ? (
                    addMemberCandidates.length === 0 ? (
                      <p className="px-1.5 py-2 text-xs text-muted-foreground">
                        Everyone in the project is already here.
                      </p>
                    ) : (
                      addMemberCandidates.map((candidate) => (
                        <DropdownMenuItem
                          key={candidate.user}
                          onClick={() => {
                            void onAddMember(candidate.user).catch(() => {})
                          }}
                        >
                          {candidate.name}
                        </DropdownMenuItem>
                      ))
                    )
                  ) : (
                    <p className="px-1.5 py-2 text-xs text-muted-foreground">
                      You can't manage members here.
                    </p>
                  )}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* #660: Messages | Files. A segmented control rather than a header
            icon, because the compact dock and the design rail both draw their
            own headers and an icon there would be a second meaning for the
            same corner. */}
        {liveChannelId != null && !bare ? (
          <div className="flex shrink-0 items-center px-3 pt-2">
            <div className="flex items-center gap-0.5 rounded-lg bg-muted p-0.5" role="tablist" aria-label="Conversation view">
              {(
                [
                  ["messages", "Messages"],
                  ["files", "Files"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={chatTab === value}
                  onClick={() => {
                    if (value === "files") setFilesOpened(true)
                    setChatTab(value)
                  }}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                    chatTab === value
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {/* The thread stays MOUNTED behind the Files pane (which overlays it),
            so switching tabs never costs the reader their scroll position or
            drops the mark-read follow. */}
        <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={threadRef}
          onScroll={handleThreadScroll}
          className="chat-thread-bg scrollbar-y min-h-0 flex-1 space-y-2.5 overflow-y-auto p-2.5 sm:space-y-3 sm:p-4"
        >
          {hasMoreOlder ? (
            <div className="pb-1 text-center text-xs text-muted-foreground/70">Scroll up for older messages</div>
          ) : messageCount > 0 ? (
            <div className="pb-1 text-center text-[11px] font-medium uppercase tracking-wide text-muted-foreground/50">
              Beginning of conversation
            </div>
          ) : !messagesLoaded ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground/70">
              Loading messages…
            </div>
          ) : (
            // #194: an empty thread used to render nothing at all, which reads
            // as "broken" or "did my message go somewhere else?".
            <div className="flex h-full flex-col items-center justify-center gap-1 px-6 text-center">
              <p className="text-sm font-medium text-muted-foreground">No messages here yet</p>
              <p className="text-xs text-muted-foreground/70">Be the first to say something.</p>
            </div>
          )}
          {buildThreadItems(windowedMessages).map((item, index, items) => {
            if (item.type === "date") {
              return (
                <div
                  key={item.key}
                  className="sticky top-0 z-10 -mx-4 flex items-center justify-center bg-gradient-to-b from-background via-background/85 to-transparent px-4 py-1"
                >
                  <span className="rounded-full bg-muted px-3 py-0.5 text-xs font-medium text-muted-foreground ring-1 ring-border">
                    {item.label}
                  </span>
                </div>
              )
            }
            const bubble = (
              <AgentChatBubble
                key={item.message.id}
                message={item.message}
                onRetry={onRetryMessage}
                onCancel={onCancelMessage}
                onCreateTask={onCreateTask}
                onEdit={onEditMessage}
                onReply={(message) => {
                  setReplyingTo(message)
                  requestAnimationFrame(focusComposer)
                }}
                onJumpTo={jumpToMessage}
                onOpenThread={onOpenThread}
                threadSummary={threadSummaries?.[item.message.id] ?? null}
                showDesignBadge={showDesignBadge}
                layout={messageLayout}
                // #1494: the first unread message always shows its sender — it
                // no longer "continues" the last read one across the divider.
                continued={messageLayout === "row" && item.message.id !== dividerMessageId && continuesFrom(items[index - 1], item.message)}
                renderAvatar={renderAvatar}
                senderBadge={senderBadge}
                renderBody={renderBody}
                renderActions={renderActions}
                renderMenuItems={renderMenuItems}
                renderFooter={renderFooter}
                renderMeta={renderMeta}
                // #1503: what arrived since I last read this room keeps a mark
                // for the visit, so "1 unread" can be found by eye after the
                // cursor has moved past it.
                highlight={
                  messageHighlight?.(item.message) ??
                  (lastReadSnapshot != null && item.message.from !== "user" && /^\d+$/.test(item.message.id) && Number(item.message.id) > lastReadSnapshot ? "new" : null)
                }
                // #644: the card inside the bubble reads the question's state
                // from the thread, and its Answer button targets THIS message.
                questionState={
                  item.message.questions ? questionState(item.message, messages ?? []) : undefined
                }
                onOpenQuestion={(message) => {
                  const set = parseQuestionSet(message.questions)
                  if (set) setQuestionOverride({ messageId: message.id, set })
                }}
              />
            )
            // #1494: the unread divider — everything below it is still unread
            // for this visit; everything above it was already read at open.
            return dividerMessageId != null && item.message.id === dividerMessageId ? (
              <Fragment key={item.message.id}>
                <div
                  data-unread-divider=""
                  role="separator"
                  aria-label={`${dividerLabel} below`}
                  className="flex items-center gap-3 py-1 text-primary"
                >
                  <span className="h-px flex-1 bg-primary/40" />
                  <span className="text-[11px] font-semibold tracking-wide">
                    {dividerLabel}
                  </span>
                  <span className="h-px flex-1 bg-primary/40" />
                </div>
                {bubble}
              </Fragment>
            ) : (
              bubble
            )
          })}
          {/* #661/#644: the bottom row of the thread — the "new messages"
              pill and the red "needs an answer" control share one sticky
              container so neither can cover the other. */}
          {pillCount > 0 || openQuestions.length || !atBottom ? (
            <div className="pointer-events-none sticky bottom-1 z-20 flex flex-col items-center gap-1">
              {openQuestions.length ? (
                <QuestionActionButton
                  count={openQuestions.length}
                  onClick={() =>
                    setQuestionOverride(openQuestions[openQuestions.length - 1])
                  }
                />
              ) : null}
              {pillCount > 0 ? (
                <button
                  type="button"
                  onClick={scrollToBottom}
                  className="pointer-events-auto flex items-center gap-1 rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground shadow-lg ring-1 ring-primary/30 transition hover:bg-primary/90"
                >
                  <ChevronDownIcon className="size-3.5" />
                  {pillCount === 1 ? "1 new message" : `${pillCount} new messages`}
                </button>
              ) : !atBottom ? (
                // Scrolled up with nothing new: a way back down all the same.
                <button
                  type="button"
                  onClick={scrollToBottom}
                  aria-label="Jump to the latest message"
                  title="Jump to the latest message"
                  className="pointer-events-auto flex size-8 items-center justify-center self-end rounded-full border border-border bg-background text-muted-foreground shadow-md transition hover:bg-accent hover:text-foreground"
                >
                  <ArrowDownIcon className="size-4" />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* #660: the Files pane, mounted on first open and overlaid from then
            on. Keyed by conversation so a chat switch starts it over. */}
        {filesOpened && liveChannelId != null ? (
          <div className={cn("absolute inset-0 z-10 bg-background", chatTab === "files" ? "flex" : "hidden")}>
            <ChatFilesTab
              key={chatKey}
              channelId={liveChannelId}
              messages={messages ?? []}
              currentUserId={currentUser?.id ?? null}
              dense={compact}
              onJumpToMessage={jumpToFileMessage}
            />
          </div>
        ) : null}
        </div>

        {chatTab === "messages" && pendingPrompt ? (
          <div className="shrink-0 border-t bg-background px-3 pt-3">
            <AgentPromptCard prompt={pendingPrompt} onAnswer={onAnswerPrompt} onDismiss={onDismissPrompt} readOnly={!mayDrive(pendingPrompt.agent)} />
          </div>
        ) : null}
        {chatTab === "messages" && !pendingPrompt && dismissedPrompts?.length && onReopenPrompt ? (
          <div className="shrink-0 border-t bg-background px-3 pt-3">
            <DismissedPromptsBar prompts={dismissedPrompts} onReopen={onReopenPrompt} canReopen={mayDrive(dismissedPrompts[0]!.agent)} />
          </div>
        ) : null}

        {isDesign && contextChip ? (
          <div className="mx-4 mb-1 inline-flex items-center gap-1 self-start rounded-md border bg-muted/50 px-2 py-1 text-xs">
            <span className="truncate">{contextChip.label}</span>
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => onClearContextChip?.()}
              aria-label="Remove selection"
            >
              ×
            </button>
          </div>
        ) : null}

        {readOnly ? null : aboveComposer}
        {readOnly && readOnlyNote ? (
          <p className="shrink-0 border-t px-4 py-3 text-center text-xs text-muted-foreground">{readOnlyNote}</p>
        ) : null}
        <form
          className={cn(
            // A floating card, not a ruled-off form: a short fade above lets the
            // thread scroll under it instead of stopping at a hard line.
            "relative shrink-0 bg-background px-3 pt-1 pb-3 sm:px-4 sm:pb-4",
            "before:pointer-events-none before:absolute before:inset-x-0 before:-top-6 before:h-6 before:bg-gradient-to-t before:from-background before:to-transparent",
            v3Composer && "@container",
            readOnly && "hidden",
          )}
          onSubmit={handleSendMessage}
        >
          {emojiPickerOpen ? (
            <button
              type="button"
              className="fixed inset-0 z-20 cursor-default"
              aria-label="Close emoji picker"
              onClick={() => setEmojiPickerOpen(false)}
            />
          ) : null}

          <div className="flex min-w-0 flex-col gap-1.5 rounded-2xl border border-border bg-card p-2 shadow-xs transition-[border-color,box-shadow] duration-150 focus-within:border-primary/45 focus-within:shadow-md focus-within:ring-4 focus-within:ring-primary/10">
            {replyingTo ? (
              // #317: the message this send answers, quoted the way the thread
              // shows a reply, so it is obvious what the answer attaches to.
              <div className="relative flex items-start gap-2.5 overflow-hidden rounded-xl bg-muted/60 py-2 pr-2 pl-3.5 animate-in fade-in-0 slide-in-from-bottom-1 duration-150">
                <span className="absolute inset-y-2 left-1.5 w-0.5 rounded-full bg-primary" aria-hidden />
                <ReplyIcon className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="text-xs text-muted-foreground">
                    Replying to{" "}
                    <span className="font-medium text-foreground">{replyingTo.from === "user" ? "yourself" : replyingTo.from}</span>
                  </p>
                  <p className="truncate text-sm text-foreground/80">{plainExcerpt(replyingTo.body).slice(0, 200) || "Attachment"}</p>
                </div>
                <button
                  type="button"
                  className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
                  aria-label="Cancel reply"
                  title="Cancel reply (Esc)"
                  onClick={() => setReplyingTo(null)}
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
            ) : null}
            {stagedFiles.length ? (
              <div className="px-1">
                <StagedFileList
                  files={stagedFiles}
                  onRemove={removeStagedFile}
                  onReference={(staged) => insertFileReference(staged.file.name)}
                />
              </div>
            ) : null}

            <div className="relative">
            {/* #29: typing `@` surfaces everyone in the room — humans and agents,
                online or offline — so anyone can be addressed by picking from a
                list instead of typing a long, spaced handle by hand. */}
            {mentionPages.length ? (
              <div id="mention-picker" role="listbox" aria-label="Mention a page" className="absolute bottom-full left-0 z-30 mb-2 w-64 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-2xl">
                <div className="px-2 py-1 text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
                  Mention a page
                </div>
                {mentionPages.map((page, index) => (
                  <button
                    key={page.route}
                    id={`mention-option-${index}`}
                    role="option"
                    aria-selected={index === activeRow}
                    type="button"
                    onMouseEnter={() => setMentionActive(index)}
                    onMouseDown={(event) => {
                      event.preventDefault()
                      insertMention({ kind: "page", id: page.route, label: page.label })
                    }}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors",
                      index === activeRow && "bg-accent",
                    )}
                  >
                    <span className="truncate">{page.label}</span>
                    <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">{page.route}</span>
                  </button>
                ))}
              </div>
            ) : null}
            {mentionMembers.length ? (
              <div id="mention-picker" role="listbox" aria-label="Mention" className="absolute bottom-full left-0 z-30 mb-2 w-64 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-2xl">
                <div className="px-2 py-1 text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
                  Mention
                </div>
                {mentionMembers.map((target, index) => (
                  <button
                    key={`${target.kind}:${target.id}`}
                    id={`mention-option-${index}`}
                    role="option"
                    aria-selected={index === activeRow}
                    type="button"
                    onMouseEnter={() => setMentionActive(index)}
                    // Mousedown (not click) so the textarea keeps focus and its
                    // caret — click would blur first and lose the insert point.
                    onMouseDown={(event) => {
                      event.preventDefault()
                      selectMention(target)
                    }}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors",
                      index === activeRow && "bg-accent",
                    )}
                  >
                    <span className="truncate">{target.name}</span>
                    {isTargeted(target) ? (
                      <CheckIcon className="ml-auto size-3.5 shrink-0 text-primary" />
                    ) : null}
                    <span className={cn("shrink-0 text-[10px] uppercase tracking-wide text-muted-foreground", !isTargeted(target) && "ml-auto")}>
                      {target.kind}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
            <textarea
              ref={composerRef}
              rows={1}
              className="max-h-[32vh] min-h-9 w-full resize-none bg-transparent px-2 py-1.5 text-sm leading-5 outline-none placeholder:text-muted-foreground/80 sm:max-h-[11.25rem] sm:min-h-10 sm:py-2 sm:leading-6"
              placeholder={v3Composer ? `Message ${selectedChat.mode === "channel" ? "#" : ""}${selectedChat.title}, type @ to mention` : `Message ${selectedChat.title}…`}
              value={draftMessage}
              onChange={(event) => {
                const value = event.target.value
                setDraftMessage(value)
                if (value.trim()) onComposerInput?.()
                // #29: opening/updating an @mention as the human types.
                setMention(detectMention(value, event.target.selectionStart ?? value.length))
              }}
              aria-autocomplete="list"
              aria-expanded={mentionRows > 0}
              aria-controls={mentionRows > 0 ? "mention-picker" : undefined}
              aria-activedescendant={mentionRows > 0 ? `mention-option-${activeRow}` : undefined}
              onKeyDown={(event) => {
                // #1122: while the @ picker shows rows, ↑/↓/Tab/Enter/Esc are its.
                const action = mentionPickerKey(
                  {
                    key: event.key,
                    shiftKey: event.shiftKey,
                    altKey: event.altKey,
                    ctrlKey: event.ctrlKey,
                    metaKey: event.metaKey,
                    isComposing: event.nativeEvent.isComposing,
                  },
                  mentionRows,
                  activeRow,
                )
                if (action.kind !== "none") {
                  event.preventDefault()
                  if (action.kind === "move") setMentionActive(action.index)
                  else if (action.kind === "pick") pickMentionRow(action.index)
                  else if (openMention) setMentionDismissedAt(openMention.start)
                  return
                }
                if (event.key === "Escape" && replyingTo) {
                  event.preventDefault()
                  setReplyingTo(null)
                  return
                }
                if (event.key !== "Enter") return
                // An IME uses Enter to accept a candidate. Submitting there
                // would send half-composed text and swallow the keystroke that
                // was meant to finish the word.
                if (event.nativeEvent.isComposing) return

                // Alt+Enter inserts a newline. Shift+Enter already did, via the
                // textarea's own default, but Alt+Enter has no default insert to
                // fall through to — so it is done explicitly rather than left to
                // the browser, which varies by platform.
                if (event.altKey) {
                  event.preventDefault()
                  insertAtCaret("\n")
                  return
                }

                // Shift+Enter: let the textarea insert the newline itself.
                if (event.shiftKey) return

                // On small/touch screens, let Enter insert a newline so users can
                // compose multiline messages naturally and tap Send when ready.
                const isCompactOrTouch =
                  typeof window !== "undefined" &&
                  (window.matchMedia("(max-width: 767px)").matches ||
                    window.matchMedia("(pointer: coarse)").matches)
                if (isCompactOrTouch && !event.metaKey && !event.ctrlKey) return

                event.preventDefault()
                event.currentTarget.form?.requestSubmit()
              }}
            />
            </div>

            {dictStatus && !dictError ? <p className="px-1 pb-1 text-xs text-muted-foreground">{dictStatus}</p> : null}
            {dictError ? <p className="px-1 pb-1 text-xs text-destructive">{dictError}</p> : null}
            <div className="flex min-w-0 items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-0.5">
                {v3Composer ? (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="rounded-full text-muted-foreground hover:text-foreground"
                      aria-label="Attach file"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <PaperclipIcon />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="rounded-full text-muted-foreground hover:text-foreground"
                      aria-label="Mention someone"
                      title="Mention someone"
                      onClick={() => {
                        // Same path as typing "@": the picker opens at the caret.
                        const textarea = composerRef.current
                        const start = textarea?.selectionStart ?? draftMessage.length
                        const end = textarea?.selectionEnd ?? draftMessage.length
                        const before = draftMessage.slice(0, start)
                        const text = before && !/\s$/.test(before) ? " @" : "@"
                        const { value, caret } = spliceAtCaret(draftMessage, start, end, text)
                        insertAtCaret(text)
                        setMention(detectMention(value, caret))
                      }}
                    >
                      <AtSignIcon />
                    </Button>
                    {dictate && dictSupported ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className={cn("rounded-full text-muted-foreground hover:text-foreground", dictating && "bg-destructive/10 text-destructive hover:text-destructive")}
                        aria-label={dictating ? "Stop dictation" : "Dictate"}
                        aria-pressed={dictating}
                        title={dictating ? "Stop dictation" : dictWhisper ? "Dictate — offline Whisper, audio never leaves this device" : "Dictate"}
                        onClick={toggleDictate}
                      >
                        {dictating ? <MicOffIcon className="animate-pulse motion-reduce:animate-none" /> : <MicIcon />}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className={cn(
                        "rounded-full text-muted-foreground hover:text-foreground",
                        oneOff && "bg-amber-500/15 text-amber-600 hover:bg-amber-500/20 hover:text-amber-700 dark:text-amber-400",
                      )}
                      aria-label={oneOff ? "Disable one-off message" : "Enable one-off message"}
                      aria-pressed={oneOff}
                      title="One-off message: sent directly to agent(s), never stored in the database"
                      onClick={() => setOneOff((v) => !v)}
                    >
                      <EyeOffIcon />
                    </Button>
                  </>
                ) : null}
                <div className="relative">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="rounded-full text-muted-foreground hover:text-foreground"
                    aria-label="Emoji"
                    onClick={() => setEmojiPickerOpen((open) => !open)}
                  >
                    <SmileIcon />
                  </Button>

                  {emojiPickerOpen ? (
                    <div className="absolute bottom-full left-0 z-30 mb-2 w-[21rem] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-2xl">
                      <div className="grid gap-3">
                        {composerEmojiGroups.map((group) => (
                          <div key={group.label}>
                            <div className="px-1 pb-1 text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
                              {group.label}
                            </div>
                            <div className="grid grid-cols-8 gap-1">
                              {group.emojis.map((emoji) => (
                                <button
                                  key={`${group.label}-${emoji}`}
                                  type="button"
                                  className="flex size-8 items-center justify-center rounded-lg text-lg transition-colors hover:bg-accent"
                                  onClick={() => insertEmoji(emoji)}
                                >
                                  {emoji}
                                </button>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>

                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={handleFileSelect}
                />

                {/* #29: in a group channel, direct the message at one or more
                    members — agents (their pane) and/or users (a mention) —
                    instead of broadcasting to every agent. Mirrors the @ list. */}
                {/* To and priority hide in a slim composer (the design rail,
                    phones) while they are at their defaults; a set value keeps
                    its pill so nothing hidden changes what gets sent. */}
                {selectedChat.mode === "channel" && roomTargets.length ? (
                  <div className={cn("relative", !targetMembers.length && !targetPickerOpen && "hidden @lg:block")}>
                    {targetPickerOpen ? (
                      <button
                        type="button"
                        className="fixed inset-0 z-20 cursor-default"
                        aria-label="Close recipients"
                        onClick={() => setTargetPickerOpen(false)}
                      />
                    ) : null}
                    <button
                      type="button"
                      onClick={() => setTargetPickerOpen((open) => !open)}
                      aria-label="Choose who this message is for"
                      className={cn(
                        "ml-1 flex h-7 max-w-[7.5rem] items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors @sm:max-w-[12rem]",
                        targetMembers.length
                          ? "bg-primary/10 text-primary hover:bg-primary/15"
                          : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground"
                      )}
                    >
                      <span className="truncate">
                        {targetMembers.length === 0
                          ? "To: everyone"
                          : targetMembers.length === 1
                            ? `To: ${targetMembers[0].name}`
                            : `To: ${targetMembers.length} members`}
                      </span>
                      <ChevronDownIcon className="size-3.5 shrink-0" />
                    </button>
                    {targetPickerOpen ? (
                      <div className="absolute bottom-full left-0 z-30 mb-2 w-60 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-2xl">
                        <div className="px-2 py-1 text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
                          Direct to
                        </div>
                        <button
                          type="button"
                          onClick={() => setTargetMembers([])}
                          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent"
                        >
                          <span className="truncate">Everyone</span>
                          {targetMembers.length === 0 ? (
                            <CheckIcon className="ml-auto size-3.5 shrink-0 text-primary" />
                          ) : null}
                        </button>
                        {roomTargets.map((target) => (
                          <button
                            key={`${target.kind}:${target.id}`}
                            type="button"
                            onClick={() => toggleTarget(target)}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent"
                          >
                            <span className="truncate">{target.name}</span>
                            {isTargeted(target) ? (
                              <CheckIcon className="ml-auto size-3.5 shrink-0 text-primary" />
                            ) : null}
                            <span
                              className={cn(
                                "shrink-0 text-[10px] uppercase tracking-wide text-muted-foreground",
                                !isTargeted(target) && "ml-auto"
                              )}
                            >
                              {target.kind}
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {v3Composer ? null : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="rounded-full text-muted-foreground hover:text-foreground"
                    aria-label="Attach file"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <PaperclipIcon />
                  </Button>
                )}


                <Select
                  value={messagePriority}
                  onValueChange={(value) => setMessagePriority(value as MessagePriority)}
                  items={messagePriorityOptions}
                >
                  <SelectTrigger
                    className={cn(
                      "ml-1 h-7! w-auto gap-1 rounded-full border-0 bg-muted/70 px-2.5 text-xs font-medium text-muted-foreground shadow-none hover:bg-muted hover:text-foreground",
                      messagePriority === "normal" && "hidden @lg:flex",
                    )}
                    aria-label="Message priority"
                  >
                    <SelectValue placeholder="Priority" />
                  </SelectTrigger>
                  <SelectContent>
                    {messagePriorityOptions.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {v3Composer ? (
                <div className="ml-auto flex shrink-0 items-center gap-3">
                  <span className="hidden items-center gap-1 text-xs text-muted-foreground @2xl:inline-flex">
                    <Kbd>Enter</Kbd> to send
                    <span className="mx-1 text-border" aria-hidden>·</span>
                    <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> new line
                  </span>
                  {/* One round button at every width: a touch larger than the
                      toolbar icons so it reads as the primary action. */}
                  <Button
                    type="submit"
                    size="icon"
                    className="size-9 rounded-full shadow-sm transition-transform active:scale-95 disabled:shadow-none [&_svg]:size-4"
                    disabled={!canSendMessage}
                    aria-label="Send"
                    title="Send (Enter)"
                  >
                    <SendIcon className="-translate-x-px translate-y-px" />
                  </Button>
                </div>
              ) : (
                <Button
                  type="submit"
                  size="icon-lg"
                  className="rounded-2xl"
                  disabled={!canSendMessage}
                  aria-label="Send"
                >
                  <SendIcon />
                </Button>
              )}
            </div>
          </div>
        </form>
      </div>

      {/* #644: the answer dialog. Unanswered questions open it by default;
          closing it (or answering/cancelling) is remembered for this chat. */}
      {activeQuestion ? (
        <QuestionDialog
          set={activeQuestion.set}
          onAnswer={(body) => answerQuestion(activeQuestion, body)}
          onCancel={() => cancelQuestion(activeQuestion)}
          onClose={() => closeQuestion()}
        />
      ) : null}

      {terminalOpen && !compact ? (
        // Opened from the header terminal icon: an overlay the size of the chat
        // column (anchored to the relative <section>), dismissable via its own
        // close (X) control, on every screen size.
        <AgentTerminalPanel
          selectedSession={selectedSession}
          canDrive={selectedSession ? mayDrive(selectedSession.agentId) : true}
          onFocusComposer={focusComposer}
          onClose={() => setTerminalOpen(false)}
          className="absolute inset-0 z-30 bg-card shadow-xl animate-in slide-in-from-right duration-200"
        />
      ) : null}
    </section>
    </PageMentionContext.Provider>
  )
}

/// The data + handlers a conversation view needs (built by `useAgentChat`).
/// `selectedChat` is null when no conversation is open or the id doesn't match
/// a real chat.
export type AgentsOutletContext = {
  selectedChat: AgentChatContext | null
  /// #194: whether the open conversation's first page has settled. Lets the
  /// thread say "loading" instead of "no messages" while the fetch is out.
  /// Absent means loaded.
  messagesLoaded?: boolean
  selectedSession?: AgentTerminalSessionView
  /// #317: `replyTo` is the id of the message this one answers (same room).
  onSendMessage: (
    chat: AgentChatContext,
    body: string,
    priority: MessagePriority,
    files: File[],
    targets?: TargetMember[],
    replyTo?: number | null
  ) => void
  onRetryMessage: (nonce: string) => void
  onCancelMessage: (nonce: string) => void
  canManageMembers: boolean
  addMemberCandidates: { user: number; name: string }[]
  onAddMember: (userId: number) => Promise<void>
  currentUser: AuthUser | null
  /// The question the selected agent is blocked on, if any.
  pendingPrompt?: TaskflowWorkspace["agentPrompts"][number]
  onAnswerPrompt: (promptId: number, answers: number[][], cancel?: boolean, texts?: (string | null)[]) => Promise<void>
  /// Clear a prompt card WITHOUT answering it — for a question the agent's own
  /// terminal already resolved. It types nothing into the terminal; it re-opens
  /// the agent's message queue, which is held while the prompt is pending.
  onDismissPrompt: (promptId: number) => Promise<void>
  /// Questions a person dismissed in the last day; each can be reopened.
  dismissedPrompts?: TaskflowWorkspace["agentPrompts"]
  onReopenPrompt?: (promptId: number) => Promise<void>
  /// #56: fetch the next page of older messages for the open conversation.
  onLoadOlder: () => void
  /// Turn a message into a task — first line as the title, the rest as the body.
  onCreateTask: (body: string) => void
  /// #107: edit your OWN message. Resolves when the server has the new body;
  /// rejects with the server's reason so the editor can stay open on failure.
  onEditMessage: (messageId: number, body: string) => Promise<void>
}

/// An honest empty state shown in the message area before any conversation is
/// opened. No message content loads here.
export function AgentsConversationEmpty() {
  return (
    // Desktop-only: on mobile the index route shows the full-screen conversation
    // list, so this empty state (the outlet's index element) is hidden there.
    <div className="hidden min-h-0 min-w-0 place-items-center p-8 text-center lg:grid">
      <div className="max-w-sm">
        <div className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-primary/10 text-primary ring-1 ring-primary/20">
          <InboxIcon className="size-6" />
        </div>
        <h2 className="mt-4 text-lg font-semibold">Select a conversation</h2>
        <p className="mx-auto mt-2 text-sm leading-6 text-muted-foreground">
          Pick a group chat or a DM from the list to start messaging, share files, and inspect the active terminal session.
        </p>
      </div>
    </div>
  )
}
