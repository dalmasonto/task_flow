import { type AgentsOutletContext } from "@/components/chat/conversation-view"
import { PROJECT_ROOM_TITLE, type AgentChatContext, type MessagePriority, type Project, type TargetMember } from "@/lib/workspace-view"
import { addChannelMember, answerAgentPrompt, cancelAgentPrompt, reopenAgentPrompt, createTaskflowChannel, editTaskflowAgentMessage, fetchAttachmentsForMessages, fetchChannelMessages, fetchChannelMessagesSince, sendTaskflowAgentMessage, type TaskflowWorkspace } from "@/lib/taskflow-api"
import { addPending, dismissPending, findPending, isPending, markFailed, markRetrying, reconcile, type PendingAttachment } from "@/lib/message-store"
import { liveId, mapLiveChannelChats, mapLiveDirectChats, mapLiveTerminalSessions, revokeBlobUrls, toLiveMessagePriority, upsertById, type LiveChannelChat } from "@/lib/live-mappers"
import { type AuthUser } from "@/lib/auth-api"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLivenessNow } from "@/hooks/use-liveness-now"

/// The failed-bubble reason that means "queued, sends when back online".
export const OFFLINE_QUEUED = "Offline · sends when you're back online"

/// fetch rejects with a TypeError when there is no connection at all; a
/// server's own refusal arrives as a response and is a real failure.
function isOfflineError(error: unknown): boolean {
  return (typeof navigator !== "undefined" && navigator.onLine === false) || error instanceof TypeError
}


/// #55: everything the chat needs, independent of where it is rendered.
///
/// This used to live inside `AgentsPage`, which meant chat only existed on that
/// route — to message an agent you left the board and came back. The logic is
/// unchanged; it just takes the selected conversation as an ARGUMENT instead of
/// reading the URL, so the Agents page can drive it from the route and the dock
/// can drive it from local state.
export function useAgentChat({
  project,
  liveWorkspace,
  currentUser,
  onWorkspaceUpdate,
  onRefreshWorkspace,
  selectedChatId,
  onComposeTask,
  isDesign = false,
  includeArchived = false,
  includeDesignRoom = false,
}: {
  onComposeTask: (body: string) => void
  project: Project
  liveWorkspace: TaskflowWorkspace | null
  currentUser: AuthUser | null
  onWorkspaceUpdate: (updater: (workspace: TaskflowWorkspace) => TaskflowWorkspace) => void
  onRefreshWorkspace: () => Promise<void>
  selectedChatId: string | null
  /// #Task10: this instance is the DESIGN RAIL's. It decides two things, and
  /// they are the same fact read twice:
  ///
  ///   * the chat list it resolves against INCLUDES the room marked `is_design`
  ///     (`mapLiveChannelChats` excludes it for every ordinary surface, ruling 3)
  ///     — without this the rail's `selectedChatId` would resolve to nothing and
  ///     the rail would have no thread, no send and no read cursor;
  ///   * its sends declare `is_design: true`. The server DERIVES the flag from
  ///     the destination room and ignores the declaration, so this is not what
  ///     places the message — it keeps the optimistic bubble's mirrored flag
  ///     agreeing with the row the server is about to store.
  ///
  /// `fetchChannelMessages` is NOT scoped by it: the room is the filter now, and
  /// a flag-scoped read would drop messages that are in the design room with a
  /// disagreeing flag. A separate `useAgentChat` opens no SSE of its own
  /// (realtime feeds the shared `liveWorkspace` at the app level), so this does
  /// not duplicate the stream.
  isDesign?: boolean
  /// v3's chat lists archived rooms in their own section (read-only, with
  /// Unarchive); every other surface keeps hiding them.
  includeArchived?: boolean
  /// #1478: v3's chat lists every room, the design room included.
  includeDesignRoom?: boolean
}) {
  const [messageError, setMessageError] = useState<string | null>(null)
  // `livenessNow` is passed in, not read inside: these mappers decide who is
  // online, and without a refreshing clock a silent agent keeps its last known
  // (green) state forever — no data changes, no re-map, no staleness.
  const livenessNow = useLivenessNow()
  const directChats = useMemo<AgentChatContext[]>(
    () => (liveWorkspace ? mapLiveDirectChats(liveWorkspace, currentUser, livenessNow) : []),
    [currentUser, liveWorkspace, livenessNow]
  )
  const channelChats = useMemo<LiveChannelChat[]>(
    () => (liveWorkspace ? mapLiveChannelChats(liveWorkspace, currentUser, { includeDesignRoom: isDesign || includeDesignRoom, includeArchived }) : []),
    [currentUser, liveWorkspace, isDesign, includeArchived, includeDesignRoom]
  )
  const allChats = useMemo(() => [...channelChats, ...directChats], [channelChats, directChats])

  const selectedChat = useMemo<AgentChatContext | null>(
    () => (selectedChatId ? (allChats.find((chat) => chat.id === selectedChatId) ?? null) : null),
    [allChats, selectedChatId]
  )

  const terminalSessions = useMemo(
    () => (liveWorkspace ? mapLiveTerminalSessions(liveWorkspace, livenessNow) : []),
    [liveWorkspace, livenessNow]
  )
  // The terminal is an agent-only surface: resolve a session only when the
  // selected chat is an agent DM, and only for THAT agent (matched by the
  // agent's display name, which is how mapLiveTerminalSessions labels each
  // session). Non-agent conversations get no session, so the terminal shows its
  // honest empty state rather than some other agent's global first session.
  const selectedSession = useMemo(() => {
    if (!selectedChat?.liveAgentId) return undefined
    const agent = liveWorkspace?.agents.find((candidate) => candidate.id === selectedChat.liveAgentId)
    const agentName = agent?.display_name ?? selectedChat.primaryAgent
    return terminalSessions.find((session) => session.agent === agentName)
  }, [liveWorkspace, selectedChat, terminalSessions])

  const ensureLiveChannel = async (chat: AgentChatContext) => {
    if (chat.liveChannelId) return chat.liveChannelId
    const projectId = liveId(project.id)
    if (!projectId || !liveWorkspace) {
      throw new Error("Select a live project before sending project chat messages.")
    }

    // The other participants; the server adds the caller. A DM is named for who
    // it is with: an agent DM rosters that agent, a human DM that person, and a
    // shared room every active member plus every agent.
    const members: Array<{ kind: "user"; user: number } | { kind: "agent"; agent: number }> = []
    if (chat.mode === "direct" && chat.liveMemberUserId) {
      members.push({ kind: "user", user: chat.liveMemberUserId })
    } else if (chat.mode === "direct") {
      const agentId = liveWorkspace.agents.find((c) => c.id === chat.liveAgentId)?.id ?? chat.liveAgentId
      if (agentId) members.push({ kind: "agent", agent: agentId })
    } else {
      for (const member of liveWorkspace.members) {
        if (member.status === "active" && member.user && member.user !== currentUser?.id) {
          members.push({ kind: "user", user: member.user })
        }
      }
      for (const agent of liveWorkspace.agents) members.push({ kind: "agent", agent: agent.id })
    }

    const channel = await createTaskflowChannel({
      project: projectId,
      kind: chat.mode === "direct" ? "direct" : "project",
      title: chat.mode === "direct" ? chat.title : PROJECT_ROOM_TITLE,
      topic: chat.detail,
      members,
    })

    onWorkspaceUpdate((workspace) => ({
      ...workspace,
      agentChannels: upsertById(workspace.agentChannels, channel),
      agentChannelMembers: channel.members.reduce(
        (current, member) => upsertById(current, member),
        workspace.agentChannelMembers
      ),
    }))
    return channel.id
  }

  // Sends made with no connection, by nonce, with what the bubble can't hold.
  const offlineQueue = useRef(new Map<string, { files: File[]; targets: { kind: TargetMember["kind"]; id: number }[] }>())

  const sendLiveMessage = async (
    chat: AgentChatContext,
    body: string,
    priority: MessagePriority,
    files: File[],
    targets: TargetMember[] = [],
    opts?: { isDesign?: boolean; replyTo?: number | null }
  ) => {
    const projectId = liveId(project.id)
    if (!projectId || !liveWorkspace) {
      throw new Error("Select a live project before sending project chat messages.")
    }

    const channelId = await ensureLiveChannel(chat)
    const nonce = crypto.randomUUID()

    // Local previews for the optimistic bubble: object URLs for images so the
    // thumbnail shows immediately; non-images render from name + size. These
    // URLs are revoked once the server echo replaces the pending bubble.
    const pendingAttachments: PendingAttachment[] = files.map((file, index) => ({
      id: `pending:${nonce}:${index}`,
      name: file.name,
      content_type: file.type || "application/octet-stream",
      size_bytes: file.size,
      url: file.type.startsWith("image/") ? URL.createObjectURL(file) : "",
    }))
    const revokePreviews = () => {
      for (const attachment of pendingAttachments) {
        if (attachment.url) URL.revokeObjectURL(attachment.url)
      }
    }

    onWorkspaceUpdate((workspace) => ({
      ...workspace,
      agentMessages: addPending(workspace.agentMessages, {
        client_nonce: nonce,
        body_markdown: body,
        priority: toLiveMessagePriority(priority),
        channel: channelId,
        status: "pending",
        attachments: pendingAttachments,
        is_design: opts?.isDesign ?? false,
        reply_to: opts?.replyTo ?? null,
      }),
    }))

    try {
      const saved = await sendTaskflowAgentMessage(
        {
          channel: channelId,
          body_markdown: body,
          priority: toLiveMessagePriority(priority),
          client_nonce: nonce,
          targets: targets.map((target) => ({ kind: target.kind, id: target.id })),
          is_design: opts?.isDesign ?? false,
          reply_to: opts?.replyTo ?? null,
        },
        files
      )
      // Reconcile the response as well as the SSE echo. Whichever lands first
      // wins and the other is a no-op — they key on the same nonce. Relying on
      // the echo alone would strand the bubble as pending whenever SSE is down,
      // even though the message saved fine. The response also carries the stored
      // attachments, which we merge so the bubble swaps its object-URL previews
      // for the real /media links even if the attachment SSE frames never land.
      onWorkspaceUpdate((workspace) => ({
        ...workspace,
        agentMessages: reconcile(workspace.agentMessages, saved),
        messageAttachments: saved.attachments.reduce(
          (rows, attachment) => upsertById(rows, attachment),
          workspace.messageAttachments
        ),
      }))
      revokePreviews()
    } catch (error) {
      // Keep the previews: the failed bubble still shows what was staged. Carry
      // the server's reason (e.g. "…too large…") onto the bubble so the user
      // learns WHY, not just that it failed.
      // Stage 5: no connection is not a failure. The bubble waits, marked
      // as queued, and goes (same nonce, files and targets) when the
      // browser is back online; the composer clears as if it had sent.
      if (isOfflineError(error)) {
        offlineQueue.current.set(nonce, { files, targets: targets.map((t) => ({ kind: t.kind, id: t.id })) })
        onWorkspaceUpdate((workspace) => ({
          ...workspace,
          agentMessages: markFailed(workspace.agentMessages, nonce, OFFLINE_QUEUED),
        }))
        return
      }
      const reason = error instanceof Error ? error.message : undefined
      onWorkspaceUpdate((workspace) => ({
        ...workspace,
        agentMessages: markFailed(workspace.agentMessages, nonce, reason),
      }))
      throw error
    }
  }

  /// #107: edit your own message in place. The server stamps `edited_at` and
  /// fans an `updated` event out over realtime (which also redelivers to agent
  /// panes); reconcile the returned row immediately so the author is not
  /// waiting on their own echo.
  const editLiveMessage = async (messageId: number, body: string) => {
    const saved = await editTaskflowAgentMessage(messageId, body)
    onWorkspaceUpdate((workspace) => ({
      ...workspace,
      agentMessages: reconcile(workspace.agentMessages, saved),
    }))
  }

  const retryLiveMessage = async (nonce: string) => {
    const failed = findPending(liveWorkspace?.agentMessages ?? [], nonce)
    if (!failed) return

    onWorkspaceUpdate((workspace) => ({
      ...workspace,
      agentMessages: markRetrying(workspace.agentMessages, nonce),
    }))

    const queued = offlineQueue.current.get(nonce)
    try {
      const saved = await sendTaskflowAgentMessage({
        channel: failed.channel,
        body_markdown: failed.body_markdown,
        priority: failed.priority,
        client_nonce: nonce,          // same nonce: the send endpoint is idempotent
        is_design: failed.is_design ?? false, // preserve the design flag across a retry
        reply_to: failed.reply_to ?? null, // #317: and what it replied to
        ...(queued ? { targets: queued.targets } : {}),
      }, queued?.files)
      offlineQueue.current.delete(nonce)
      onWorkspaceUpdate((workspace) => ({
        ...workspace,
        agentMessages: reconcile(workspace.agentMessages, saved),
        messageAttachments: saved.attachments.reduce(
          (rows, attachment) => upsertById(rows, attachment),
          workspace.messageAttachments
        ),
      }))
      // #44: the bubble now points at real /media links — free the old blob
      // previews the failed attempt was still showing.
      revokeBlobUrls(failed.attachments)
    } catch (error) {
      const offline = isOfflineError(error)
      const reason = offline ? OFFLINE_QUEUED : error instanceof Error ? error.message : undefined
      onWorkspaceUpdate((workspace) => ({
        ...workspace,
        agentMessages: markFailed(workspace.agentMessages, nonce, reason),
      }))
      if (!offline) setMessageError(reason ?? "Could not send the message.")
    }
  }

  // Back online: every queued bubble goes, oldest first.
  const retryRef = useRef(retryLiveMessage)
  const messagesRef = useRef(liveWorkspace?.agentMessages)
  useEffect(() => {
    retryRef.current = retryLiveMessage
    messagesRef.current = liveWorkspace?.agentMessages
  })
  useEffect(() => {
    const flush = () => {
      const waiting = (messagesRef.current ?? []).filter(
        (m) => isPending(m) && m.status === "failed" && m.error === OFFLINE_QUEUED
      )
      void waiting.reduce<Promise<void>>((chain, m) => chain.then(() => isPending(m) ? retryRef.current(m.client_nonce) : undefined), Promise.resolve())
    }
    window.addEventListener("online", flush)
    return () => window.removeEventListener("online", flush)
  }, [])

  // Drop a failed optimistic bubble from the view. The message never reached the
  // server (or was rejected), so there is nothing to delete server-side — just
  // remove the local pending row keyed by its nonce.
  const cancelLiveMessage = (nonce: string) => {
    // #44: free the failed bubble's blob previews before dropping the row.
    revokeBlobUrls(findPending(liveWorkspace?.agentMessages ?? [], nonce)?.attachments)
    onWorkspaceUpdate((workspace) => ({
      ...workspace,
      agentMessages: dismissPending(workspace.agentMessages, nonce),
    }))
  }

  const handleSendMessage = (
    chat: AgentChatContext,
    body: string,
    priority: MessagePriority,
    files: File[],
    targets: TargetMember[] = [],
    replyTo?: number | null
  ) => {
    const trimmedBody = body.trim()
    if (!trimmedBody && files.length === 0) return

    setMessageError(null)
    void sendLiveMessage(chat, trimmedBody, priority, files, targets, { isDesign, replyTo }).catch((error) => {
      setMessageError(error instanceof Error ? error.message : "Could not send the live message.")
    })
  }

  // Active project members who are not already on the selected LIVE channel.
  // "Already a member" is read straight from the channel's member rows (the same
  // data mapLiveChannelMembers renders), keyed by user id so display-name
  // collisions or a differing self-label never let someone be re-added by hand.
  const addMemberCandidates = useMemo<{ user: number; name: string }[]>(() => {
    const channelId = selectedChat?.liveChannelId
    if (!liveWorkspace || channelId == null) return []
    const existingUserIds = new Set(
      liveWorkspace.agentChannelMembers
        .filter((member) => member.channel === channelId && member.user != null)
        .map((member) => member.user as number)
    )
    return liveWorkspace.members
      .filter((member) => member.status === "active" && member.user != null && !existingUserIds.has(member.user))
      .map((member) => ({ user: member.user as number, name: member.display_name }))
  }, [liveWorkspace, selectedChat?.liveChannelId])

  const handleAddMember = async (userId: number) => {
    const channelId = selectedChat?.liveChannelId
    if (channelId == null) return
    await addChannelMember(channelId, userId)
    // Re-fetch so the roster, member counts, and candidate list all reflect the
    // new membership (mirrors how invite-accept re-syncs the workspace).
    await onRefreshWorkspace()
  }

  // The question THIS agent is blocked on. Newest pending wins: an agent can
  // only be stopped at one keypress at a time, and older pending rows are stale
  // (the terminal moved on without anyone answering here).
  const pendingPrompt = useMemo(() => {
    const agentId = selectedChat?.liveAgentId
    if (!agentId || !liveWorkspace) return undefined
    return liveWorkspace.agentPrompts
      .filter(
        (prompt) =>
          prompt.agent === agentId &&
          prompt.status === "pending" &&
          // #6: a targeted question is only for that user; an untargeted one
          // (the agent had no DM context) still shows to every member.
          (prompt.target_user == null || prompt.target_user === currentUser?.id)
      )
      .sort((a, b) => b.id - a.id)[0]
  }, [selectedChat, liveWorkspace, currentUser])

  // Questions a person dismissed in the last day, for this agent: they can be
  // reopened (POST /prompts/{id}/reopen) so a query cleared by mistake isn't
  // lost. Hidden while another question is pending (one at a time).
  const dismissedPrompts = useMemo(() => {
    const agentId = selectedChat?.liveAgentId
    if (!agentId || !liveWorkspace || pendingPrompt) return []
    const dayAgo = livenessNow - 24 * 3600_000
    return liveWorkspace.agentPrompts
      .filter(
        (prompt) =>
          prompt.agent === agentId &&
          prompt.status === "cancelled" &&
          prompt.answered_by != null &&
          prompt.answer == null &&
          !prompt.answer_json &&
          Date.parse(prompt.answered_at ?? prompt.created_at ?? "") > dayAgo &&
          (prompt.target_user == null || prompt.target_user === currentUser?.id)
      )
      .sort((a, b) => b.id - a.id)
  }, [selectedChat, liveWorkspace, pendingPrompt, currentUser, livenessNow])

  // #56: last page fetched per channel. A ref for the same reasons as the board
  // cursor: it guards a fetch, must not be stale inside a scroll handler, and
  // has no business causing a render.
  const messagePages = useRef<Record<number, number>>({})

  /// Merge one server page of a channel into the workspace: the rows plus the
  /// attachments belonging to exactly those rows, so a bubble never renders
  /// with its files missing because a project-wide attachment window happened
  /// not to cover it.
  const mergeChannelPage = useCallback(
    async (rows: Awaited<ReturnType<typeof fetchChannelMessages>>["rows"]) => {
      if (!rows.length) return
      const attachments = await fetchAttachmentsForMessages(rows.map((row) => row.id))
      onWorkspaceUpdate((workspace) => ({
        ...workspace,
        // reconcile(), not upsertById: agentMessages holds optimistic
        // PendingMessage rows that have no id yet, and it is the merge the
        // realtime path already uses for saved rows.
        agentMessages: rows.reduce((current, row) => reconcile(current, row), workspace.agentMessages),
        messageAttachments: attachments.reduce(
          (current, row) => upsertById(current, row),
          workspace.messageAttachments
        ),
      }))
    },
    [onWorkspaceUpdate]
  )

  // The open conversation loads its OWN first page. The chat slice only
  // carries the project's newest server page for list previews, so a channel
  // whose traffic is older than that would open empty — this fetch is what
  // fills it, and scroll-up (loadOlderMessages) continues from page 2.
  //
  // Tiny state machine per `${project}:${channel}`, because "have I loaded
  // this?" has three answers that must not be confused: "pending" stops a
  // double-fetch, "loaded" stops refetching on every realtime event, "empty"
  // stops an empty channel from being re-probed forever. A "loaded" channel
  // whose rows have VANISHED (a core-workspace reload handed back fresh empty
  // slices) is fetched again — the ref alone would have said "done" and left
  // the open thread blank.
  const channelPageState = useRef<Record<string, "pending" | "loaded" | "empty">>({})
  // #194: the ref above is invisible to render, so the channels whose first
  // page has settled are mirrored here — it is what lets the thread tell
  // "still loading" from "empty".
  const [settledChannels, setSettledChannels] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    const channelId = selectedChat?.liveChannelId
    const projectId = liveWorkspace?.project.id
    if (channelId == null || projectId == null || !liveWorkspace) return
    const key = `${projectId}:${channelId}`
    const state = channelPageState.current[key]
    if (state === "pending") return
    const hasRows = liveWorkspace.agentMessages.some(
      (message) => !isPending(message) && message.channel === channelId
    )
    if (state === "loaded" && hasRows) return
    if (state === "empty") {
      // Realtime can populate an "empty" channel; note it and stop probing.
      if (hasRows) channelPageState.current[key] = "loaded"
      return
    }
    channelPageState.current[key] = "pending"
    // Stage 3: rows already here (painted from the local cache) mean only
    // what's newer is asked for; a gap wider than a page takes page 1.
    const newest = liveWorkspace.agentMessages.reduce<{ id: number; at: string } | null>(
      (best, m) => (!isPending(m) && m.channel === channelId && m.created_at && (!best || m.id > best.id) ? { id: m.id, at: m.created_at } : best),
      null
    )
    const firstPage =
      newest
        ? fetchChannelMessagesSince(channelId, newest.at).then((delta) =>
            delta.count > delta.pageSize ? fetchChannelMessages(channelId, 1) : delta
          )
        : fetchChannelMessages(channelId, 1)
    void firstPage
      .then(async ({ rows }) => {
        await mergeChannelPage(rows)
        channelPageState.current[key] = rows.length || newest ? "loaded" : "empty"
        messagePages.current[channelId] = 1
        setSettledChannels((current) => (current.has(key) ? current : new Set(current).add(key)))
      })
      .catch(() => {
        // Retried the next time the effect runs (any workspace change).
        delete channelPageState.current[key]
      })
  }, [selectedChat?.liveChannelId, liveWorkspace, mergeChannelPage])

  const loadOlderMessages = useCallback(() => {
    const channelId = selectedChat?.liveChannelId
    if (channelId == null) return
    const nextPage = (messagePages.current[channelId] ?? 1) + 1
    // Claimed before the request: scrolling fires this repeatedly, and two hits
    // must not fetch the same page twice. Released on failure so it can retry.
    messagePages.current[channelId] = nextPage
    void fetchChannelMessages(channelId, nextPage)
      .then(({ rows }) => mergeChannelPage(rows))
      .catch(() => {
        messagePages.current[channelId] = nextPage - 1
      })
  }, [selectedChat?.liveChannelId, mergeChannelPage])

  /// Capture a message as a task. Commitments made in conversation go missing
  /// because opening a form costs more than the sentence did; this makes it one
  /// click. Refreshes the workspace afterwards rather than merging locally —
  /// `tasks` and `liveWorkspace.tasks` are separate stores, and a local merge
  /// into one leaves the board showing the other.
  const createTaskFromMessage = onComposeTask

  const handleAnswerPrompt = useCallback(
    async (promptId: number, answers: number[][], cancel = false, texts: (string | null)[] = []) => {
      await answerAgentPrompt(promptId, answers, cancel, texts)
    },
    []
  )

  /// Dismiss a card whose question the agent's terminal already resolved.
  ///
  /// No local state is touched: the row's own update comes back over realtime
  /// (`agentPrompts` upsert in App), and `pendingPrompt` filters on
  /// `status === "pending"`, so the card unmounts from the server's answer rather
  /// than from an optimistic guess. That is the same path an answer takes, and it
  /// is also what un-gates the agent — the cancel emits the `:prompts` event the
  /// MCP's message gate re-evaluates on.
  const handleDismissPrompt = useCallback(async (promptId: number) => {
    await cancelAgentPrompt(promptId)
  }, [])

  // #194: a chat with no live channel has nothing to fetch, so it is "loaded".
  const selectedChannelId = selectedChat?.liveChannelId
  const selectedProjectId = liveWorkspace?.project.id
  const messagesLoaded =
    selectedChannelId == null ||
    selectedProjectId == null ||
    settledChannels.has(`${selectedProjectId}:${selectedChannelId}`)

  const outletContext: AgentsOutletContext = {
    selectedChat,
    messagesLoaded,
    selectedSession,
    onSendMessage: handleSendMessage,
    onRetryMessage: retryLiveMessage,
    onCancelMessage: cancelLiveMessage,
    canManageMembers: selectedChat?.liveChannelId != null && selectedChat.mode === "channel",
    addMemberCandidates,
    onAddMember: handleAddMember,
    currentUser,
    pendingPrompt,
    onAnswerPrompt: handleAnswerPrompt,
    onDismissPrompt: handleDismissPrompt,
    dismissedPrompts,
    onReopenPrompt: reopenAgentPrompt,
    onLoadOlder: loadOlderMessages,
    onCreateTask: createTaskFromMessage,
    onEditMessage: editLiveMessage,
  }

  return {
    directChats,
    channelChats,
    allChats,
    selectedChat,
    messageError,
    setMessageError,
    outletContext,
  }
}
