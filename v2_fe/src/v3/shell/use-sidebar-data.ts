/// Live data for the sidebar's sections and badges (tf-shell).
///
/// Three server reads back it, all debounced together: the room summary
/// (unread and mentions per room, #5983), the inbox's "needs you" count and the
/// open decisions. None has its own realtime group, so they refetch when
/// something that moves them happens: a message arrives or a read cursor moves
/// on App's one stream, or the page changes (reading an inbox or ruling a
/// decision happens on a page, and leaving it should settle the badge).
import { useEffect, useMemo, useState } from "react"
import { useLocation } from "react-router-dom"
import { sectionOf } from "@/v3/routes"

import { useLivenessNow } from "@/hooks/use-liveness-now"
import { CHANNEL_MARKS_EVENT, fetchMyUnread, fetchRoomSummaries, unreadTitle, type ProjectUnread, type RoomSummary } from "@/lib/chat-summary-api"
import { loadMeta, saveMeta } from "@/lib/local-cache"
import { liveId } from "@/lib/live-mappers"

import { listDecisions } from "../decisions/decisions-api"
import { fetchInbox, type InboxItem } from "../inbox/inbox-api"
import { useWorkspace } from "../workspace"
import { chatBadge, liveAgents, sidebarDms, sidebarRooms, unreadEverywhere } from "./sidebar-logic"
import { useDbRoomId } from "../chat/use-db-room"
import { useRememberedMarks } from "../chat/use-remembered-marks"

const DEBOUNCE_MS = 600
/// Other projects' messages don't move this tab's signals, so the title's
/// cross-project totals also refresh on this beat.
const TITLE_POLL_MS = 30_000
/// #1518: how often the cross-project "waiting on you" list is re-read.
const WAITING_POLL_MS = 20_000

/// #1034: an agent paused on a question for THIS person (the inbox's pending
/// prompt items), for the shell's "waiting on you" banner.
export type WaitingPrompt = Extract<InboxItem, { prompt: number }> & { kind: "prompt" }

type Remote = { project: number; summary: RoomSummary[] | null; inbox: number | null; decisions: number | null; waiting: WaitingPrompt[] | null }

export function useSidebarData() {
  const { live, currentUser, projectTasks, activeProject, projects } = useWorkspace()
  const { pathname } = useLocation()
  const now = useLivenessNow()
  const project = activeProject ? liveId(activeProject.id) : null
  const [remote, setRemote] = useState<Remote | null>(null)

  // What moves the counts: the newest message, and my own read cursors.
  const lastMessage = live?.agentMessages.reduce((max, m) => ("id" in m ? Math.max(max, m.id) : max), 0) ?? 0
  const myCursors =
    live?.channelReadCursors
      .filter((c) => c.member_kind === "user" && c.member_user === currentUser?.id)
      .map((c) => `${c.channel}:${c.last_read_message ?? 0}`)
      .join(",") ?? ""
  // #1034: a prompt raised or answered arrives on App's one stream (the row is
  // upserted even when the chat slice isn't loaded), so it moves the signal
  // and the banner follows within the debounce.
  const promptSig = live?.agentPrompts.map((p) => `${p.id}:${p.status}`).join(",") ?? ""
  // The SECTION, not the full path: moving between rooms inside Chat must not
  // refetch the summary, inbox and decisions (the read cursor already moves
  // the signal when a room is read).
  const section = sectionOf(pathname)

  // Two reads with their own triggers, so opening a room (which moves my read
  // cursor) refetches only the room summary, not the inbox and decisions.
  // A mark set in Chat (favorite / archived) moves the summary too.
  const [markTick, setMarkTick] = useState(0)
  useEffect(() => {
    const bump = () => setMarkTick((t) => t + 1)
    window.addEventListener(CHANNEL_MARKS_EVENT, bump)
    return () => window.removeEventListener(CHANNEL_MARKS_EVENT, bump)
  }, [])
  const summarySignal = `${lastMessage}|${myCursors}|${markTick}`
  // Not lastMessage: loading another room's history moves it, and these
  // two don't depend on chat reads (prompts and section changes do).
  const needsSignal = `${section}|${promptSig}`
  const merge = (project: number, part: Partial<Omit<Remote, "project">>) =>
    setRemote((cur) => {
      const same = cur?.project === project ? cur : { project, summary: null, inbox: null, decisions: null, waiting: null }
      return { ...same, project, ...Object.fromEntries(Object.entries(part).filter(([, v]) => v !== undefined)) }
    })

  useEffect(() => {
    if (project == null) return
    const ctl = new AbortController()
    const t = setTimeout(() => {
      void fetchRoomSummaries(project, ctl.signal)
        .then((summary) => !ctl.signal.aborted && merge(project, { summary }))
        .catch(() => {})
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(t)
      ctl.abort()
    }
  }, [project, summarySignal])

  // The tab title: "(4) TaskFlow · 4 unread in 3 projects", painted from the
  // cached totals at once, then from the server on every read/arrival.
  const userId = currentUser?.id ?? null
  // #1518: the same read also names the rooms holding unread, in every project.
  const [unreadRows, setUnreadRows] = useState<{ user: number; rows: ProjectUnread[] } | null>(null)
  useEffect(() => {
    if (userId == null) return
    let alive = true
    void loadMeta<Parameters<typeof unreadTitle>[0]>(userId, "unread").then((rows) => {
      if (alive && rows) document.title = unreadTitle(rows)
    })
    return () => {
      alive = false
    }
  }, [userId])
  useEffect(() => {
    if (userId == null) return
    const ctl = new AbortController()
    const pull = () =>
      void fetchMyUnread(ctl.signal)
        .then((rows) => {
          if (!rows || ctl.signal.aborted) return
          setUnreadRows({ user: userId, rows })
          document.title = unreadTitle(rows)
          void saveMeta(userId, "unread", rows)
        })
        .catch(() => {})
    const t = setTimeout(pull, DEBOUNCE_MS)
    const iv = setInterval(pull, TITLE_POLL_MS)
    return () => {
      clearTimeout(t)
      clearInterval(iv)
      ctl.abort()
    }
  }, [userId, summarySignal])
  useEffect(() => () => void (document.title = "TaskFlow"), [])

  useEffect(() => {
    if (project == null) return
    const ctl = new AbortController()
    const t = setTimeout(() => {
      // Each read stands alone: one failing keeps the last good value of its own.
      void Promise.all([
        fetchInbox("needs_you", project, ctl.signal).catch(() => undefined),
        listDecisions(project, ctl.signal)
          .then((ds) => ds.filter((d) => d.status === "open").length)
          .catch(() => undefined),
      ]).then(([page, decisions]) => {
        if (ctl.signal.aborted) return
        merge(project, {
          inbox: page?.counts.needs_you,
          decisions,
          waiting: page?.items.filter((i): i is WaitingPrompt => i.kind === "prompt" && i.can_answer !== false),
        })
      })
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(t)
      ctl.abort()
    }
  }, [project, needsSignal])

  // #1518: agents waiting on me in EVERY project (the inbox with no project
  // named). Other projects' prompts don't move this tab's signals, so this
  // also polls: an agent blocked elsewhere shows up within the beat.
  const [everywhere, setEverywhere] = useState<{ user: number; waiting: WaitingPrompt[] } | null>(null)
  useEffect(() => {
    if (userId == null) return
    const ctl = new AbortController()
    const pull = () =>
      void fetchInbox("needs_you", null, ctl.signal)
        .then((page) => {
          if (ctl.signal.aborted) return
          setEverywhere({ user: userId, waiting: page.items.filter((i): i is WaitingPrompt => i.kind === "prompt" && i.can_answer !== false) })
        })
        .catch(() => {})
    const t = setTimeout(pull, DEBOUNCE_MS)
    const iv = setInterval(pull, WAITING_POLL_MS)
    return () => {
      clearTimeout(t)
      clearInterval(iv)
      ctl.abort()
    }
  }, [userId, needsSignal])

  const current = remote?.project === project ? remote : null
  // #1511: until the summary loads, the marks remembered from last time
  // (IndexedDB) keep archived chats out of the sidebar; rooms and DMs wait
  // for that read rather than paint unmarked.
  const remembered = useRememberedMarks(userId, project, current?.summary ?? null)
  const summary = remembered.marks
  const dbRoomId = useDbRoomId(project)
  const marksReady = remembered.ready
  const allRooms = useMemo(() => (marksReady ? sidebarRooms(live, currentUser, summary, dbRoomId) : []), [marksReady, live, currentUser, summary, dbRoomId])
  const allDms = useMemo(() => (marksReady ? sidebarDms(live, currentUser, summary, now) : []), [marksReady, live, currentUser, summary, now])
  // My favorites get their own section; they leave Rooms and DMs.
  const favorites = useMemo(() => [...allRooms, ...allDms].filter((r) => r.favorite), [allRooms, allDms])
  const rooms = useMemo(() => allRooms.filter((r) => !r.favorite), [allRooms])
  const dms = useMemo(() => allDms.filter((r) => !r.favorite), [allDms])
  const agents = useMemo(() => liveAgents(live, projectTasks, now), [live, projectTasks, now])
  const chat = useMemo(() => chatBadge([...allRooms, ...allDms]), [allRooms, allDms])

  const waiting = current?.waiting ?? []
  // Until the all-projects read answers, this project's own are what is known.
  const waitingEverywhere = everywhere?.user === userId ? everywhere.waiting : waiting
  const unreadEverywhereRows = useMemo(
    () => unreadEverywhere(unreadRows?.user === userId ? unreadRows.rows : [], (p) => projects.find((x) => liveId(x.id) === p)?.name ?? null, project),
    [unreadRows, userId, projects, project],
  )
  return { favorites, rooms, dms, agents, chat, inbox: current?.inbox ?? 0, decisions: current?.decisions ?? 0, waiting, waitingEverywhere, unreadEverywhere: unreadEverywhereRows }
}
