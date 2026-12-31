/// WARNING — size limit. This is the largest module in the repo (roughly
/// two-thirds of the way to the limit at the time of writing), and
/// `vite.config.ts`'s `fullReloadForHugeModules` plugin HARD-RELOADS the dev tab
/// — no HMR, no warning — for any edited module over `FULL_RELOAD_OVER_BYTES`
/// (200 KB) in source bytes. Every task in the project/workspace area grows this
/// file. Crossing that line makes the user's tab reload on EVERY SAVE, which
/// looks exactly like the bug this file was fixed for: "random page reloads as
/// different projects try to take that spot" — a reload re-picks the active
/// project, so it reads as the app moving on its own. If this file needs more
/// room, split it; do not raise the threshold without reading the plugin's own
/// comment about dev-tab memory.
import { fetchTaskRef } from "@/lib/task-ref-fetch"
import { type TaskRefAnswer } from "@/lib/task-ref-state"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Navigate, useLocation, useNavigate } from "react-router-dom"

import { invalidateSlices, sliceGatesForPaths, type LoadedSlices } from "@/lib/live-slices"
import { resolveActiveProject } from "@/lib/active-project"
import { createLoadSequence } from "@/lib/load-sequence"
import { readDefaultProjectId, writeDefaultProjectId } from "@/lib/site-config"
import { type BoardColumnId } from "@/lib/board-columns"
import { clearLocalCache, forgetChannel, loadProjects, loadWorkspace, mergeChatSlice, saveProjects, saveWorkspace, withCached, withoutChannel } from "@/lib/local-cache"
import { fetchCurrentUser, hasStoredAuthSession, getStoredUser, logoutUser, type AuthUser } from "@/lib/auth-api"
import type { TaskflowAgentMessage, TaskflowMessageAttachment, TaskflowTaskCreate, TaskflowTaskStatus, TaskflowTaskUpdate } from "@/api/client"
import { emitDesignRealtimeEvent } from "@/lib/design-realtime"
import { publishThreadEvent } from "@/lib/thread-bus"
import { publishTyping } from "@/lib/typing"
import { BATCH_LIVE, batchGroups, batchKindOf, publishBatchEvent } from "@/lib/batch-live"
import { crossProjectGroups, crossProjectKindOf, publishCrossProject } from "@/lib/cross-project-live"
import { emptyWorkspaceFor, createTaskflowTaskActivity, createTaskflowTask, createTaskflowProject, fetchTaskflowProjectSummary, fetchTaskflowWorkspace, fetchBoardColumn, fetchStatusCounts, fetchTaskPage, fetchWorkspaceBoard, shiftStatusCount, fetchWorkspacePresence, fetchWorkspaceChat, fetchWorkspaceChannels, fetchWorkspaceTerminalFrames, fetchWorkspaceSettings, fetchWorkspaceReviews, fetchWorkspaceTaskDetail, openTaskflowRealtimeStream, taskflowRealtimeGroups, isScopeDenial, realtimeEventHasInlineRow, taskflowApi, taskflowTables, updateTaskflowTask, uploadTaskAttachment, umbralErrorMessage, type RealtimeStatus, type TaskflowRealtimeEvent, type TaskflowWorkspace, type WorkspaceTaskDetailSlice, type PersonActivityAction } from "@/lib/taskflow-api"
import { reconcile, removeMessage } from "@/lib/message-store"

/// The shared room every project gets. Named in one place so the auto-open
/// preference and the create path cannot drift apart.
import { AuthGateScreen } from "@/pages/auth"
import { overlayTaskDetail, pruneTaskDetail } from "@/lib/task-detail-overlay"
import { MAX_LIVE_ACTIVITY, MAX_LIVE_TERMINAL_FRAMES, countOnlineAgents, designRoomUnreadCount, getRunningLiveTaskSession, liveId, mapLiveInvites, mapLiveProjectRow, mapLiveProjects, mapLiveTasks, mergeProjectTasks, realtimeEventRowId, removeById, reorderTasks, toLiveStatus, upsertById, upsertCapped } from "@/lib/live-mappers"
import { type AuthGateStatus, type ColumnId, type DropTarget, type Project, type Task } from "@/lib/workspace-view"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { V3App } from "@/v3/V3App"
import { V3Public } from "@/v3/V3Public"
import { V3WorkspaceContext, type V3Workspace } from "@/v3/workspace"
import { V3_LOGIN, legacyRedirect, v3GatePaths, v3RouteKind } from "@/v3/routes"

// #56 review: which open-task-detail field a deleted row belongs to, by realtime
// table. Used to prune `openTaskDetail` on delete so the sheet overlay can't
// resurrect a removed row. Module-level so it's stable across renders.
const TASK_DETAIL_FIELD_BY_TABLE: Partial<Record<string, keyof WorkspaceTaskDetailSlice>> = {
  [taskflowTables.taskAttachments]: "taskAttachments",
  [taskflowTables.taskRelations]: "taskRelations",
  [taskflowTables.taskReviews]: "taskReviews",
  [taskflowTables.taskActivity]: "taskActivity",
  [taskflowTables.taskSessions]: "taskSessions",
}

function App() {
  const location = useLocation()
  const navigate = useNavigate()
  const [workspaceProjects, setWorkspaceProjects] = useState<Project[]>([])
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null)
  const [tasks, setTasks] = useState<Task[]>([])
  // Per-project total task counts (from the summary's cheap count queries) so the
  // sidebar list shows a real count for every project, not 0-until-clicked.
  const [projectTaskCounts, setProjectTaskCounts] = useState<Record<number, number>>({})
  // Per-project pending-review counts (also from the summary), so the sidebar's
  // Reviews badge is honest on every page without loading the board's task rows.
  const [projectReviewCounts, setProjectReviewCounts] = useState<Record<number, number>>({})
  // Incremented every time a fresh core workspace replaces the current one.
  const [workspaceEpoch, setWorkspaceEpoch] = useState(0)

  // #56: the last page fetched for each board column. A ref, not state — it
  // guards a fetch and must not be stale inside the sentinel's callback, and it
  // has no business triggering a render of its own.
  //
  // This replaces #26's client-side limit, which sliced an array that already
  // held every task. The column now holds only what has been fetched, and the
  // sentinel asks the server for the next 25.
  const boardColumnPages = useRef<Record<string, number>>({})
  useEffect(() => {
    boardColumnPages.current = {}
  }, [activeProjectId])

  const [openTaskId, setOpenTaskId] = useState<string | null>(null)
  // #56: the OPEN task's own detail (attachments/relations/reviews/activity/
  // sessions), loaded task-scoped so the sheet's "No X yet" states are truthful.
  // Overlaid onto the workspace for the sheet only (see sheetWorkspace); pruned on
  // realtime deletes so the overlay can't resurrect a removed row. Declared here
  // (above applyRealtimeDeletion) because that handler prunes it on delete.
  const [openTaskDetail, setOpenTaskDetail] = useState<({ taskId: number } & WorkspaceTaskDetailSlice) | null>(null)

  const [usesLiveApi, setUsesLiveApi] = useState(false)
  const [isLiveSyncing, setIsLiveSyncing] = useState(false)
  const [liveSyncError, setLiveSyncError] = useState<string | null>(null)
  const [realtimeStatus, setRealtimeStatus] = useState<RealtimeStatus>("connecting")
  const [liveWorkspace, setLiveWorkspace] = useState<TaskflowWorkspace | null>(null)
  // Mirror of liveWorkspace for stable callbacks (e.g. the realtime handler) that
  // must read the latest members/agents without taking a reactive dependency.
  const liveWorkspaceRef = useRef(liveWorkspace)
  useEffect(() => {
    liveWorkspaceRef.current = liveWorkspace
  }, [liveWorkspace])
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(() =>
    hasStoredAuthSession() ? getStoredUser() : null
  )
  const [authGateStatus, setAuthGateStatus] = useState<AuthGateStatus>(
    () => (hasStoredAuthSession() ? "checking" : "anonymous")
  )
  // The project the USER last chose, from the site-wide config table
  // (lib/site-config) — the second preference in `resolveActiveProject`, and the
  // reason a fresh load no longer drops them onto whichever project sorts first.
  //
  // State, because the render path resolves against it; mirrored in a ref,
  // because the async loader has to read it WITHOUT taking a reactive
  // dependency — a dependency there would churn loadLiveWorkspace's identity,
  // and the realtime effect below re-opens the SSE stream whenever that identity
  // changes. Both copies are written only through rememberPersistedProjectId.
  const [persistedProjectId, setPersistedProjectId] = useState<string | null>(null)
  const persistedProjectIdRef = useRef<string | null>(null)
  const rememberPersistedProjectId = useCallback((projectId: string | null) => {
    persistedProjectIdRef.current = projectId
    setPersistedProjectId(projectId)
  }, [])
  // Mirror of the signed-in user's id, for the same reason: the loader reads the
  // site config BY USER and cannot depend on `currentUser`. This effect is
  // declared above the auth and load effects, and React runs effects in
  // declaration order, so the ref is filled by the commit in which authGateStatus
  // becomes "authenticated" — the one that first lets the loader run.
  //
  // It also DROPS the cached choice whenever the user changes. Logout is a
  // client-side navigate, not a reload (see handleLogout), so a second account
  // can sign in on this same tab and would otherwise inherit the first one's
  // project: the ref short-circuits the Dexie read, and the read is keyed by user
  // precisely so that cannot happen. The state copy is left to the loader's next
  // publish, which runs in this same effect pass.
  //
  // Keyed on the ID rather than the `currentUser` object: the auth effect
  // re-resolves the user on entering the app area and publishes a fresh object
  // each time, and a new object identity for the same user would clear the
  // cache for no reason.
  const currentUserId = currentUser?.id ?? null
  const currentUserIdRef = useRef<number | null>(null)
  useEffect(() => {
    currentUserIdRef.current = currentUserId
    persistedProjectIdRef.current = null
  }, [currentUserId])
  // The signed-in user's own invite inbox count (GET .../invites/mine), distinct
  // from `pendingInvites` below which counts the ACTIVE PROJECT's outgoing invites.

  // The ONE resolver (lib/active-project) answers "which project is active?" —
  // for this line AND for loadLiveWorkspace, so the two cannot disagree. This
  // replaces a hand-written `?? workspaceProjects[0]`: a second, independently
  // written fallback to the same order-dependent answer, which let a deleted or
  // renamed-away active project silently move to whatever sorted first.
  //
  // `find` can only miss when the resolver answered null (an empty list), which
  // is exactly the state that renders the "no projects" empty state.
  const resolvedActiveProjectId = resolveActiveProject(activeProjectId, persistedProjectId, workspaceProjects)
  const activeProjectBase: Project | undefined = workspaceProjects.find(
    (project) => project.id === resolvedActiveProjectId
  )
  const activeLiveProjectId = activeProjectBase ? liveId(activeProjectBase.id) : null
  const activeLiveWorkspace =
    activeLiveProjectId && liveWorkspace?.project.id === activeLiveProjectId ? liveWorkspace : null
  // The snapshot count from mapLiveProjects can go stale between summary fetches;
  // when we hold the live workspace, recompute online agents from its sessions +
  // heartbeats so the dashboard/sidebar/API Base reflect real presence.
  //
  // The tick is load-bearing: recomputing only "whenever the workspace changes"
  // sounds sufficient because heartbeats ARE workspace changes — but an agent
  // that dies stops sending them, so the count would freeze at its last live
  // value precisely when it needs to fall.
  const appLivenessNow = useLivenessNow()
  const activeProject: Project | undefined = useMemo(
    () =>
      activeProjectBase && activeLiveWorkspace
        ? { ...activeProjectBase, agentsOnline: countOnlineAgents(activeLiveWorkspace, appLivenessNow) }
        : activeProjectBase,
    [activeProjectBase, activeLiveWorkspace, appLivenessNow]
  )
  const projectTasks = useMemo(
    () => (activeProject ? tasks.filter((task) => task.projectId === activeProject.id) : []),
    [activeProject, tasks]
  )
  // #315: the project's real task total, from the per-column server counts —
  // `projectTasks` holds only the pages the board has fetched so far.
  const liveTaskCounts = activeLiveWorkspace?.taskCounts
  const projectTaskTotal = useMemo(
    () =>
      liveTaskCounts
        ? Object.values(liveTaskCounts).reduce((sum, n) => sum + n, 0)
        : projectTasks.length,
    [liveTaskCounts, projectTasks.length]
  )
  const openTask = openTaskId ? tasks.find((task) => task.id === openTaskId) : undefined
  // #49: a TASK#<n> chip must always explain itself — and only the SERVER can
  // say whether an id exists. This used to resolve against `tasks`, on the
  // claim that it held everything the user could see. It does not: realtime is
  // scoped to the subscribed project, the summary fetch takes one 100-row page,
  // and a failed refetch leaves a hole. Every one of those reported a real task
  // as "doesn't exist". See lib/task-ref-state.ts.
  // The answer is stored WITH the id it answers, so "loading" is derived from
  // "no answer for this id yet" rather than written by the effect. That removes
  // a synchronous setState on every open and, more usefully, makes it
  // impossible for a slow answer about a previous chip to be shown for this one.
  const [taskRefAnswer, setTaskRefAnswer] = useState<{ id: string; answer: TaskRefAnswer } | null>(
    null
  )

  // Render the sheet from the SERVER's row when the board has not got it.
  // Requiring the local row was the last place the cache could veto opening a
  // task the server had already confirmed — it produced "the server confirmed
  // this task, but it isn't on the loaded board" about a task sitting in the
  // response.
  //
  // Attachments, relations and activity still come from the workspace, and a
  // server-only row is not in it. The sheet must therefore SAY so rather than
  // render "no attachments yet" over a task that may have several — see
  // `openTaskOffBoard` below.
  const openTaskServerRow =
    taskRefAnswer?.id === openTaskId && taskRefAnswer.answer.status === "found"
      ? taskRefAnswer.answer.row
      : undefined
  const openTaskFromServer = useMemo(() => {
    if (!openTaskServerRow) return undefined
    const [mapped] = mapLiveTasks(
      [openTaskServerRow],
      activeLiveWorkspace?.members ?? [],
      activeLiveWorkspace?.agents ?? []
    )
    return mapped
  }, [openTaskServerRow, activeLiveWorkspace])
  // Board row first (it carries whatever the board has enriched), server row
  // as the guarantee that a confirmed task always opens.
  const openTaskResolved = openTask ?? openTaskFromServer
  // True when we are rendering from the server row alone. Everything the
  // workspace owns — attachments, relations, activity — is unknown rather than
  // absent, and the difference is exactly the class of lie this whole sequence
  // of fixes exists to remove.
  const openTaskOffBoard = !openTask && Boolean(openTaskFromServer)
  // #56: the sidebar Reviews badge shows the active project's pending-review count
  // on every page. Prefer the summary's cheap count (accurate even when the board
  // slice has not loaded here); fall back to the loaded rows on a surface that has
  // them, so a realtime status change reflects immediately.
  const pendingReviews =
    activeLiveProjectId != null && projectReviewCounts[activeLiveProjectId] != null
      ? projectReviewCounts[activeLiveProjectId]
      : tasks.filter((task) => task.status === "review").length
  const projectInviteRecords = activeLiveWorkspace ? mapLiveInvites(activeLiveWorkspace, currentUser) : []
  const pendingInvites = projectInviteRecords.filter((invite) => invite.status === "Pending").length
  // The design room's unread count, for the sidebar's Design entry. A design
  // message is invisible to every other badge in the app: the design room is
  // deliberately not an ordinary conversation (`mapLiveChannelChats` excludes
  // it), so the Agents list and the dock's switcher — the two surfaces that
  // carry an unread badge — have no row to hang one on. Without this, an agent's
  // design post became visible ONLY by opening the design page, which is also
  // what marks it read.
  //
  // Same counter as those badges (`channelUnreadCount`, through
  // `designRoomUnreadCount`), so visiting the design page clears this exactly as
  // the chat badges clear, and it reads the same messages off the same cursor.
  //
  // It is as good as the loaded slice, which is the honest boundary: on a route
  // that has not fetched the chat slice it reads 0, because neither the design
  // room's channel row nor its messages are there to resolve. That is NOT a
  // regression — the badge it replaces (the project room's, on the Agents page
  // and the dock) came out of `mapLiveChannelChats` and needed exactly the same
  // two things — so the surfaces that showed a design post before are the
  // surfaces that show it now, and loading messages app-wide to widen them is the
  // ~1.2 MB the slices exist to avoid.
  const designUnread = useMemo(
    () => (activeLiveWorkspace ? designRoomUnreadCount(activeLiveWorkspace, currentUser) : 0),
    [activeLiveWorkspace, currentUser]
  )
  const sidebarProjects = workspaceProjects.map((project) => ({
    ...project,
    // The summary's count is the TRUE total (envelope count), so use it for every
    // project — the live `tasks` state only holds the board's loaded/paginated
    // rows and would under-count a large active project. `??` (not `||`) so a
    // genuine 0 shows 0; fall back to the live count only before the summary
    // count has arrived.
    taskCount:
      projectTaskCounts[Number(project.id)] ??
      tasks.filter((task) => task.projectId === project.id).length,
  }))

  const publicPath = location.pathname.replace(/\/$/, "") || "/"
  // Every page is v3: "public" pages render before the auth gate, the rest
  // are the app shell, fed by this component's state and its one realtime
  // stream through V3WorkspaceContext (see the return at the bottom).
  const v3Kind = v3RouteKind(publicPath)
  const isAppRoute = v3Kind === "app"
  const hasAuthSession = hasStoredAuthSession()

  // Guards the effect below (keyed on activeProjectId) from re-firing the ENTIRE
  // load when loadLiveWorkspace itself resolves null/preferred -> a real project
  // id and sets it. Without this, first paint ran the whole summary+workspace
  // fetch TWICE (every request duplicated — confirmed in a prod HAR).
  const justResolvedProjectRef = useRef<string | null>(null)

  // Ordering for overlapping loads (lib/load-sequence). The loader can be in
  // flight twice at once — a refresh click plus the SSE stream's onReconnect, or
  // a project switch during a reconnect's catch-up — and with no check the
  // response landing LAST wins, so an older load could overwrite the user's
  // newer choice even when that choice was valid. Kept in a ref: the callback
  // below is rebuilt whenever activeProjectId changes, and a counter created
  // with it would start from scratch and supersede nothing.
  const loadSeqRef = useRef(createLoadSequence())
  const loadLiveWorkspace = useCallback(
    async (preferredProjectId: string | null = activeProjectId) => {
      setIsLiveSyncing(true)
      // Claim this load's token before the first await: anything starting later
      // takes a higher token and supersedes it.
      const seq = loadSeqRef.current.begin()

      // The user's own choice, read HERE rather than taken from render state:
      // this must not race the state update that publishes it, or the first
      // resolve of a session would fall back to list order — the very bug. The
      // in-session ref wins once it holds anything, so this is one IndexedDB get
      // per session, not per refresh. Safe to await ahead of the try: the reader
      // is total and answers null on ANY failure, so it never throws past the
      // guard below and can never leave isLiveSyncing stuck on.
      const userId = currentUserIdRef.current
      const persisted =
        persistedProjectIdRef.current ??
        (userId != null ? await readDefaultProjectId(userId) : null)

      // Superseded while reading the persisted choice: fetch nothing, and do NOT
      // touch isLiveSyncing — the load that replaced this one owns that flag, and
      // clearing it here would stop the spinner under a load still running. This
      // return sits BEFORE the try, so it deliberately skips the finally.
      if (!loadSeqRef.current.isCurrent(seq)) return

      // The write that has to sit on THIS side of the guard and not before it:
      // `rememberPersistedProjectId` sets state, and a superseded load would be
      // publishing the value IT read a moment ago — the pre-choice one, if the
      // user picked during that read — over the newer load's own answer, for the
      // rest of the session (the ref then short-circuits the next Dexie read).
      // It is the same rule as every check below: after the await, before the
      // setState.
      rememberPersistedProjectId(persisted)

      // Local-first (Element Web / Matrix-style stale-while-revalidate):
      // ALWAYS hydrate the requested project from IndexedDB immediately — on
      // cold boot AND on every project switch — so the UI paints tasks, chats,
      // agents, and rooms at once even on slow or offline networks, then
      // refreshes in the background below.
      let cachedForSwitch: Partial<TaskflowWorkspace> | null = null
      if (userId != null) {
        const cachedProjects = workspaceProjects.length ? null : await loadProjects(userId)
        const pid = preferredProjectId ?? persisted ?? cachedProjects?.activeProjectId
        const want = liveId(pid ?? cachedProjects?.projects[0]?.id ?? workspaceProjects[0]?.id ?? null)
        if (cachedProjects && loadSeqRef.current.isCurrent(seq)) {
          setWorkspaceProjects((cur) => (cur.length ? cur : cachedProjects.projects))
        }
        const alreadyShowing = want != null && liveWorkspaceRef.current?.project.id === want
        if (want != null && !alreadyShowing) {
          const cachedWs = await loadWorkspace(userId, want)
          cachedForSwitch = cachedWs
          if (loadSeqRef.current.isCurrent(seq) && cachedWs?.project) {
            setActiveProjectId((cur) => (cur === String(cachedWs.project!.id) ? cur : String(cachedWs.project!.id)))
            setLiveWorkspace(withCached(emptyWorkspaceFor(cachedWs.project as TaskflowWorkspace["project"]), cachedWs))
            // Paint the board's cards immediately from IndexedDB too.
            if (cachedWs.tasks?.length) {
              const mapped = mapLiveTasks(cachedWs.tasks, cachedWs.members ?? [], cachedWs.agents ?? [])
              setTasks((current) => mergeProjectTasks(current, String(cachedWs.project!.id), mapped))
            }
          }
        }
      }

      try {
        const summary = await fetchTaskflowProjectSummary()

        // A load that started later has superseded this one: its answer is the
        // user's newer choice, so applying this response would move the active
        // project back to the older one and re-fire everything downstream. This
        // is the guard's load-bearing check — everything below writes state.
        if (!loadSeqRef.current.isCurrent(seq)) return

        // The API responded successfully. Zero projects is a valid, honest state
        // (a first-time user, or someone with no accepted invites yet) — NOT an
        // error and NOT a reason to show fixture data. Clear everything and let
        // the dashboard render its empty state.
        if (!summary.projects.length) {
          setUsesLiveApi(true)
          setWorkspaceProjects([])
          setActiveProjectId(null)
          setTasks([])
          setLiveWorkspace(null)
          setLiveSyncError(null)
          return
        }

        const nextProjects = mapLiveProjects(summary)
        // The ONE resolver (lib/active-project): the caller's preferred id, then
        // the user's persisted choice, then the first row. Replaces an inline
        // `preferredProjectId && ... ? preferredProjectId : nextProjects[0].id`,
        // which silently moved the active project to whatever the server's order
        // put first whenever the preferred id was missing from this fresh list —
        // "different projects try to take that spot".
        //
        // `nextProjects` is non-empty (the empty case returned above), so the
        // resolver always answers with an id from it; the assertion satisfies the
        // type checker and is NOT a second fallback.
        const nextActiveProjectId = resolveActiveProject(preferredProjectId, persisted, nextProjects)!
        const nextProjectId = liveId(nextActiveProjectId) ?? summary.projects[0].id

        setWorkspaceProjects(nextProjects)
        setProjectTaskCounts(summary.taskCounts)
        setProjectReviewCounts(summary.reviewCounts)
        setUsesLiveApi(true)
        // Record a genuine change so the activeProjectId effect skips the single
        // re-fire this setState triggers (the workspace is already loading here).
        if (nextActiveProjectId !== activeProjectId) {
          justResolvedProjectRef.current = nextActiveProjectId
        }
        setActiveProjectId(nextActiveProjectId)
        // #56: the summary no longer ships all-project task rows (was ~152 KB and
        // capped at 100). The board loads the active project's columns below, and
        // the per-project sidebar count reflects loaded tasks. Leaving the tasks
        // state untouched here preserves counts for already-visited projects; the
        // active project's tasks + selection are set from the columns below.
        // Keep what's already hydrated from IndexedDB on screen instead of
        // blanking to `null` while the network detail request finishes.
        const fallbackCached =
          cachedForSwitch?.project?.id === nextProjectId ? cachedForSwitch : null
        setLiveWorkspace((current) => {
          if (current?.project.id === nextProjectId) return current
          if (fallbackCached?.project) {
            return withCached(emptyWorkspaceFor(fallbackCached.project as TaskflowWorkspace["project"]), fallbackCached)
          }
          return null
        })

        try {
          const workspace = await fetchTaskflowWorkspace(nextProjectId)

          // Same rule after the second await: a superseded response must not
          // replace the workspace with the older project's detail (nor bump the
          // epoch, which refetches every slice).
          if (!loadSeqRef.current.isCurrent(seq)) return

          const cached = userId != null ? await loadWorkspace(userId, workspace.project.id) : null
          if (!loadSeqRef.current.isCurrent(seq)) return
          // What's already on screen (painted from the cache, plus any room
          // page fetched since) beats the stored snapshot: replacing it made
          // messages appear, vanish and come back.
          setLiveWorkspace((cur) => withCached(workspace, cur?.project.id === workspace.project.id ? cur : cached))
          if (userId != null) void saveProjects(userId, nextProjects, nextActiveProjectId)
          // #56: a fresh CORE workspace carries empty board/chat/activity arrays,
          // so it silently discards any slice already merged in. Bumping the epoch
          // makes the slice loader treat this like a new project and refetch —
          // without it the ref flag still said "loaded", the arrays stayed
          // empty, and the surface showed nothing against a URL that named a row.
          // The board's tasks + selection are set by the board slice, not here:
          // core no longer ships task rows (the board is not always mounted).
          setWorkspaceEpoch((current) => current + 1)
          setLiveSyncError(null)
        } catch (error) {
          // A superseded load's failure is not the user's news: the load that
          // replaced it reports its own outcome.
          if (!loadSeqRef.current.isCurrent(seq)) return
          // Keep what's on screen (the local copy, lib/local-cache) rather
          // than blanking it: the error says the refresh failed.
          setLiveWorkspace((cur) => cur)
          setLiveSyncError(
            error instanceof Error
              ? `Live project summary loaded, but project detail failed: ${error.message}`
              : "Live project summary loaded, but project detail failed."
          )
        }
      } catch (error) {
        if (!loadSeqRef.current.isCurrent(seq)) return
        // Offline or the server is down: keep the local copy on screen.
        setLiveSyncError(umbralErrorMessage(error, "Could not load the live TaskFlow API."))
      } finally {
        // Only the newest load releases the spinner: a superseded one finishing
        // late must not hide the fact that the load replacing it is still running.
        if (loadSeqRef.current.isCurrent(seq)) setIsLiveSyncing(false)
      }
    },
    [activeProjectId, rememberPersistedProjectId, workspaceProjects]
  )

  // Write-through to the local cache: whatever the workspace becomes (a load,
  // a slice, a realtime row), the browser's copy follows a moment later.
  useEffect(() => {
    const uid = currentUserIdRef.current
    if (!liveWorkspace || uid == null) return
    const t = window.setTimeout(() => void saveWorkspace(uid, liveWorkspace), 1500)
    return () => window.clearTimeout(t)
  }, [liveWorkspace])

  const applyWorkspaceUpdate = useCallback(
    (projectId: number, updater: (workspace: TaskflowWorkspace) => TaskflowWorkspace) => {
      setLiveWorkspace((current) => (current?.project.id === projectId ? updater(current) : current))
    },
    []
  )

  // #1523: the board's column totals are the SERVER's (a column shows a page,
  // not every task), so they are re-read whenever any loaded task appears,
  // leaves or changes status: here, or by anyone over realtime. Debounced, so
  // a burst of changes is one read. Realtime rows also shift the totals at
  // once (shiftStatusCount); this settles what that can't know, such as a
  // task that moved out of a status without ever being loaded here.
  const boardCountsProject = liveWorkspace?.statusCounts ? liveWorkspace.project.id : null
  const taskStatusSignature = useMemo(() => (liveWorkspace?.tasks ?? []).map((t) => `${t.id}:${t.status}`).join(","), [liveWorkspace?.tasks])
  const settledSignature = useRef<string | null>(null)
  useEffect(() => {
    if (boardCountsProject == null) return
    const key = `${boardCountsProject}|${taskStatusSignature}`
    // The first signature after a board load is that load's own answer.
    if (settledSignature.current == null || !settledSignature.current.startsWith(`${boardCountsProject}|`)) {
      settledSignature.current = key
      return
    }
    if (settledSignature.current === key) return
    const projectId = boardCountsProject
    const t = window.setTimeout(() => {
      settledSignature.current = key
      void fetchStatusCounts(projectId)
        .then((counts) =>
          applyWorkspaceUpdate(projectId, (workspace) =>
            JSON.stringify(workspace.statusCounts) === JSON.stringify(counts.statusCounts) ? workspace : { ...workspace, ...counts },
          ),
        )
        .catch(() => undefined)
    }, 700)
    return () => window.clearTimeout(t)
  }, [boardCountsProject, taskStatusSignature, applyWorkspaceUpdate])

  const applyRealtimeDeletion = useCallback(
    (event: TaskflowRealtimeEvent, rowId: number, projectId: number | null) => {
      if (event.table === taskflowTables.projects) {
        setWorkspaceProjects((current) => current.filter((project) => project.id !== String(rowId)))
        if (projectId === rowId) setLiveWorkspace(null)
        return
      }

      if (!projectId) return

      // #56 review: keep the open-task detail store in sync with deletes, so the
      // sheet overlay (which fills only gaps the live base lacks) can't re-add a
      // row realtime just removed. Live UPDATES need no help — the base holds the
      // newer row and the overlay defers to it.
      const detailField = TASK_DETAIL_FIELD_BY_TABLE[event.table]
      if (detailField) {
        setOpenTaskDetail((current) => (current ? pruneTaskDetail(current, detailField, rowId) : current))
      }

      switch (event.table) {
        case taskflowTables.members:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, members: removeById(workspace.members, rowId) }))
          break
        case taskflowTables.invites:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, invites: removeById(workspace.invites, rowId) }))
          break
        case taskflowTables.apiEndpoints:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, apiEndpoints: removeById(workspace.apiEndpoints, rowId) }))
          break
        case taskflowTables.tasks:
          // #1523: its column's total drops with it.
          applyWorkspaceUpdate(projectId, (workspace) => {
            const before = workspace.tasks.find((t) => t.id === rowId)
            return { ...(before ? shiftStatusCount(workspace, before.status, null) : workspace), tasks: removeById(workspace.tasks, rowId) }
          })
          setTasks((current) => current.filter((task) => task.id !== String(rowId)))
          break
        case taskflowTables.taskRelations:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, taskRelations: removeById(workspace.taskRelations, rowId) }))
          break
        case taskflowTables.agentPrompts:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, agentPrompts: removeById(workspace.agentPrompts, rowId) }))
          break
        case taskflowTables.taskActivity:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, taskActivity: removeById(workspace.taskActivity, rowId) }))
          break
        case taskflowTables.taskSessions:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, taskSessions: removeById(workspace.taskSessions, rowId) }))
          break
        case taskflowTables.agents:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, agents: removeById(workspace.agents, rowId) }))
          break
        case taskflowTables.agentCredentials:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, agentCredentials: removeById(workspace.agentCredentials, rowId) }))
          break
        case taskflowTables.agentSessions:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, agentSessions: removeById(workspace.agentSessions, rowId) }))
          break
        case taskflowTables.agentChannels:
          // Everything that hangs off the channel goes with it (messages,
          // attachments, cursors), in memory and so in the IndexedDB snapshot.
          applyWorkspaceUpdate(projectId, (workspace) => withoutChannel(workspace, rowId))
          if (currentUserIdRef.current != null && projectId != null) void forgetChannel(currentUserIdRef.current, projectId, rowId)
          break
        case taskflowTables.agentChannelMembers:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, agentChannelMembers: removeById(workspace.agentChannelMembers, rowId) }))
          break
        case taskflowTables.agentMessages:
          publishThreadEvent({ kind: "delete", id: rowId })
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, agentMessages: removeMessage(workspace.agentMessages, rowId) }))
          break
        case taskflowTables.messageAttachments:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, messageAttachments: removeById(workspace.messageAttachments, rowId) }))
          break
        case taskflowTables.terminalFrames:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, terminalFrames: removeById(workspace.terminalFrames, rowId) }))
          break
        case taskflowTables.channelReadCursors:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, channelReadCursors: removeById(workspace.channelReadCursors, rowId) }))
          break
        case taskflowTables.taskReviews:
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, taskReviews: removeById(workspace.taskReviews, rowId) }))
          break
      }
    },
    [applyWorkspaceUpdate]
  )

  const applyRealtimeRow = useCallback(
    (event: TaskflowRealtimeEvent, row: unknown, projectId: number | null) => {
      if (event.table === taskflowTables.projects) {
        const project = row as TaskflowWorkspace["project"]
        setWorkspaceProjects((current) => {
          const index = current.findIndex((item) => item.id === String(project.id))
          const mapped = mapLiveProjectRow(project, index >= 0 ? current[index] : undefined, index >= 0 ? index : current.length)
          return index >= 0
            ? [...current.slice(0, index), mapped, ...current.slice(index + 1)]
            : [...current, mapped]
        })
        applyWorkspaceUpdate(project.id, (workspace) => ({ ...workspace, project }))
        return
      }

      if (!projectId) return

      switch (event.table) {
        case taskflowTables.members: {
          const member = row as TaskflowWorkspace["members"][number]
          if (member.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, members: upsertById(workspace.members, member) }))
          break
        }
        case taskflowTables.invites: {
          const invite = row as TaskflowWorkspace["invites"][number]
          if (invite.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, invites: upsertById(workspace.invites, invite) }))
          break
        }
        case taskflowTables.apiEndpoints: {
          const apiEndpoint = row as TaskflowWorkspace["apiEndpoints"][number]
          if (apiEndpoint.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, apiEndpoints: upsertById(workspace.apiEndpoints, apiEndpoint) }))
          break
        }
        case taskflowTables.tasks: {
          const task = row as TaskflowWorkspace["tasks"][number]
          if (task.project !== projectId) return
          const [mappedTask] = mapLiveTasks(
            [task],
            liveWorkspaceRef.current?.members ?? [],
            liveWorkspaceRef.current?.agents ?? []
          )
          // #1523: the column totals move with the task, at once. A task this
          // client had loaded shifts from its old status; a new one (event
          // "created") only adds. The re-read below settles anything else.
          applyWorkspaceUpdate(projectId, (workspace) => {
            const before = workspace.tasks.find((t) => t.id === task.id)
            const shifted = before ? shiftStatusCount(workspace, before.status, task.status) : event.action === "created" ? shiftStatusCount(workspace, null, task.status) : workspace
            return { ...shifted, tasks: upsertById(workspace.tasks, task) }
          })
          setTasks((current) => {
            const index = current.findIndex((item) => item.id === mappedTask.id)
            return index >= 0
              ? [...current.slice(0, index), mappedTask, ...current.slice(index + 1)]
              : [...current, mappedTask]
          })
          break
        }
        case taskflowTables.taskRelations: {
          const relation = row as TaskflowWorkspace["taskRelations"][number]
          if (relation.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, taskRelations: upsertById(workspace.taskRelations, relation) }))
          break
        }
        case taskflowTables.taskActivity: {
          const activity = row as TaskflowWorkspace["taskActivity"][number]
          if (activity.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, taskActivity: upsertCapped(workspace.taskActivity, activity, MAX_LIVE_ACTIVITY) }))
          break
        }
        case taskflowTables.taskSessions: {
          const session = row as TaskflowWorkspace["taskSessions"][number]
          if (session.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, taskSessions: upsertById(workspace.taskSessions, session) }))
          break
        }
        case taskflowTables.agents: {
          const agent = row as TaskflowWorkspace["agents"][number]
          if (agent.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, agents: upsertById(workspace.agents, agent) }))
          break
        }
        case taskflowTables.agentCredentials: {
          const credential = row as TaskflowWorkspace["agentCredentials"][number]
          if (credential.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, agentCredentials: upsertById(workspace.agentCredentials, credential) }))
          break
        }
        case taskflowTables.agentSessions: {
          const session = row as TaskflowWorkspace["agentSessions"][number]
          if (session.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, agentSessions: upsertById(workspace.agentSessions, session) }))
          break
        }
        case taskflowTables.agentChannels: {
          const channel = row as TaskflowWorkspace["agentChannels"][number]
          if (channel.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, agentChannels: upsertById(workspace.agentChannels, channel) }))
          break
        }
        case taskflowTables.agentChannelMembers: {
          const member = row as TaskflowWorkspace["agentChannelMembers"][number]
          applyWorkspaceUpdate(projectId, (workspace) => {
            if (!workspace.agentChannels.some((channel) => channel.id === member.channel)) return workspace
            return { ...workspace, agentChannelMembers: upsertById(workspace.agentChannelMembers, member) }
          })
          break
        }
        case taskflowTables.agentMessages: {
          const message = row as TaskflowAgentMessage
          if (message.project !== projectId) return
          // #1132: every message goes to the thread bus (a root's edit must reach
          // an open panel too); thread-only ones stay out of the feed.
          publishThreadEvent({ kind: "upsert", message })
          if (message.in_channel === false) return
          applyWorkspaceUpdate(projectId, (workspace) => ({
            ...workspace,
            agentMessages: reconcile(workspace.agentMessages, message),
          }))
          break
        }
        case taskflowTables.messageAttachments: {
          const attachment = row as TaskflowMessageAttachment
          if (attachment.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({
            ...workspace,
            messageAttachments: upsertById(workspace.messageAttachments, attachment),
          }))
          break
        }
        case taskflowTables.terminalFrames: {
          const frame = row as TaskflowWorkspace["terminalFrames"][number]
          if (frame.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, terminalFrames: upsertCapped(workspace.terminalFrames, frame, MAX_LIVE_TERMINAL_FRAMES) }))
          break
        }
        case taskflowTables.channelReadCursors: {
          const cursor = row as TaskflowWorkspace["channelReadCursors"][number]
          if (cursor.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, channelReadCursors: upsertById(workspace.channelReadCursors, cursor) }))
          break
        }
        case taskflowTables.taskReviews: {
          const review = row as TaskflowWorkspace["taskReviews"][number]
          if (review.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, taskReviews: upsertById(workspace.taskReviews, review) }))
          break
        }
        case taskflowTables.agentPrompts: {
          const prompt = row as TaskflowWorkspace["agentPrompts"][number]
          if (prompt.project !== projectId) return
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, agentPrompts: upsertById(workspace.agentPrompts, prompt) }))
          break
        }
      }
    },
    [applyWorkspaceUpdate]
  )

  const fetchAndApplyRealtimeEvent = useCallback(
    async (event: TaskflowRealtimeEvent, projectId: number | null) => {
      const rowId = realtimeEventRowId(event)
      if (!rowId) return

      if (event.action === "deleted") {
        applyRealtimeDeletion(event, rowId, projectId)
        return
      }

      // A few high-frequency non-chat tables project their fields server-side,
      // so the event already carries the row. Refetching would be a round-trip
      // for data we hold. Chat is NOT among them — see `realtimeTablesWithInlineRows`.
      // An id-only payload (a backend that doesn't project this table yet, as
      // during a rollout) falls through to the refetch, rather than replacing
      // the held row with a bare { id }.
      if (realtimeEventHasInlineRow(event.table) && Object.keys(event.row).length > 1) {
        applyRealtimeRow(event, event.row as never, projectId)
        return
      }

      try {
        switch (event.table) {
          case taskflowTables.projects:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.projects, rowId), projectId)
            break
          case taskflowTables.members:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.members, rowId), projectId)
            break
          case taskflowTables.invites:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.invites, rowId), projectId)
            break
          case taskflowTables.apiEndpoints:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.apiEndpoints, rowId), projectId)
            break
          case taskflowTables.tasks:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.tasks, rowId), projectId)
            break
          case taskflowTables.taskRelations:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.taskRelations, rowId), projectId)
            break
          case taskflowTables.taskActivity:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.taskActivity, rowId), projectId)
            break
          case taskflowTables.taskSessions:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.taskSessions, rowId), projectId)
            break
          case taskflowTables.agents:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.agents, rowId), projectId)
            break
          case taskflowTables.agentCredentials:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.agentCredentials, rowId), projectId)
            break
          case taskflowTables.agentSessions:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.agentSessions, rowId), projectId)
            break
          case taskflowTables.terminalFrames:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.terminalFrames, rowId), projectId)
            break
          case taskflowTables.channelReadCursors:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.channelReadCursors, rowId), projectId)
            break
          case taskflowTables.taskReviews:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.taskReviews, rowId), projectId)
            break
          // Chat. Id-only on the wire because these events fan out to the whole
          // project room; REST re-checks the channel roster and denies rows the
          // caller cannot read.
          case taskflowTables.agentMessages:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.agentMessages, rowId), projectId)
            break
          case taskflowTables.messageAttachments:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.messageAttachments, rowId), projectId)
            break
          case taskflowTables.agentChannels:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.agentChannels, rowId), projectId)
            break
          case taskflowTables.agentChannelMembers: {
            const member = await taskflowApi.get(taskflowTables.agentChannelMembers, rowId)
            // #1505: a private room's own "created" event reaches me BEFORE I am
            // on its roster, so that read is denied and dropped; my seat is the
            // first event I am allowed to see. Take the room with it, or the
            // member row lands on a channel the workspace doesn't hold and the
            // room an agent just opened with me only appears after a reload.
            try {
              const channel = await taskflowApi.get(taskflowTables.agentChannels, member.channel)
              applyRealtimeRow({ ...event, table: taskflowTables.agentChannels }, channel, projectId)
            } catch (error) {
              if (!isScopeDenial(error)) throw error
            }
            applyRealtimeRow(event, member, projectId)
            break
          }
        }
      } catch (error) {
        // A denial means the row belongs to a channel this user is not on. That
        // is the scope working; it fires for every message anyone else sends and
        // must not surface as a sync error.
        if (isScopeDenial(error)) return
        setLiveSyncError(umbralErrorMessage(error, "Could not apply realtime update."))
      }
    },
    [applyRealtimeDeletion, applyRealtimeRow]
  )

  useEffect(() => {
    if (!isAppRoute || !hasAuthSession) return

    let active = true
    fetchCurrentUser().then((user) => {
      if (!active) return
      setCurrentUser(user)
      setAuthGateStatus(user ? "authenticated" : "anonymous")
    })

    return () => {
      active = false
    }
    // Keyed on ENTERING the app area, not on every path inside it. The pathname
    // was in this list (and still is in the effect below, where routing to the
    // active project's data belongs), which made every tab click re-fetch
    // `/api/auth/me` for a user object nothing had changed. Resolution still
    // happens whenever the gate it feeds can change: entering the dashboard or
    // the account area from a public route, or a stored session appearing or
    // disappearing.
  }, [hasAuthSession, isAppRoute])

  useEffect(() => {
    if (authGateStatus !== "authenticated") return
    // Skip the re-fire caused by loadLiveWorkspace resolving+setting
    // activeProjectId itself — that project's workspace is already loading, so a
    // second full summary+workspace fetch is pure duplication.
    if (activeProjectId != null && activeProjectId === justResolvedProjectRef.current) {
      justResolvedProjectRef.current = null
      return
    }
    void loadLiveWorkspace(activeProjectId)
  }, [activeProjectId, authGateStatus, loadLiveWorkspace])

  // #49: ask the SERVER what a TASK#<n> chip points at — and ask it for THAT
  // TASK, nothing else.
  //
  // This used to refresh the whole workspace afterwards, on the theory that the
  // board might not hold the row. Opening one task then cost ~35 requests: every
  // project, every member, all 132 kB of tasks, every channel, message,
  // terminal frame and activity row — and the page visibly lurched as all of it
  // landed. The sheet renders from the row this returns, so none of that was
  // ever needed to open the task.
  useEffect(() => {
    if (!openTaskId || authGateStatus !== "authenticated") return
    let cancelled = false
    void fetchTaskRef(openTaskId, activeProjectId).then((answer) => {
      if (!cancelled) setTaskRefAnswer({ id: openTaskId, answer })
    })
    return () => {
      cancelled = true
    }
  }, [openTaskId, activeProjectId, authGateStatus])


  // ONE SSE connection for every group this view needs, reconnecting itself with
  // exponential backoff. On a re-open we refetch the workspace: events that fired
  // while we were disconnected are gone for good, so reconnecting without a
  // catch-up would leave the board silently stale — which is exactly how a
  // backend restart used to make new tasks stop appearing until a reload.
  // #1576: every project I'm in, as a stable key: the stream reconnects only
  // when the SET changes, not on every new projects array.
  const myProjectsKey = useMemo(
    () => [...new Set(workspaceProjects.map((p) => liveId(p.id)).filter((id): id is number => id != null))].sort((a, b) => a - b).join(","),
    [workspaceProjects]
  )
  useEffect(() => {
    if (authGateStatus !== "authenticated") return

    const projectId = activeProjectId ? liveId(activeProjectId) : null
    const myProjects = myProjectsKey ? myProjectsKey.split(",").map(Number) : []
    return openTaskflowRealtimeStream({
      // #5988: typing joins only once the backend serving it is deployed.
      // The migrate batch's groups join only once that backend is deployed.
      // #1576: plus the other projects' prompts/messages/cursors (id-only), so
      // the shell's cross-project signals are pushed, not polled.
      groups: [
        ...taskflowRealtimeGroups(projectId),
        ...(BATCH_LIVE && projectId != null ? batchGroups(projectId) : []),
        ...crossProjectGroups(myProjects, projectId),
      ],
      primaryProject: projectId,
      onCustom: (action, data) => {
        if (action === "typing") publishTyping(data)
      },
      onOtherGroup: (channel) => {
        const kind = batchKindOf(channel)
        if (kind) return publishBatchEvent(kind)
        const cross = crossProjectKindOf(channel)
        if (cross) publishCrossProject(cross)
      },
      onEvent: (event) => {
        // Design events ride this one stream (the design page opens no stream of
        // its own — a second EventSource wedges realtime app-wide). They carry
        // no row we store centrally, so fan them out to the design surface and
        // skip the table dispatch below.
        if (
          event.table === taskflowTables.designFiles ||
          event.table === taskflowTables.designComments ||
          event.table === taskflowTables.designLayout
        ) {
          emitDesignRealtimeEvent(event)
          return
        }
        void fetchAndApplyRealtimeEvent(event, projectId)
      },
      // loadLiveWorkspace refetches the project summary AND the active
      // workspace, which is exactly the catch-up a reconnect needs.
      onReconnect: () => {
        void loadLiveWorkspace(activeProjectId)
        // Other projects' events while we were away are gone too.
        publishCrossProject("prompts")
        publishCrossProject("messages")
      },
      onStatusChange: setRealtimeStatus,
    })
  }, [activeProjectId, authGateStatus, fetchAndApplyRealtimeEvent, loadLiveWorkspace, myProjectsKey])


  // #314: which columns have a page request out — the sentinel spins on THIS,
  // not on merely being scrolled into view.
  const [loadingColumns, setLoadingColumns] = useState<ReadonlySet<BoardColumnId>>(() => new Set())
  /// The v3 board's per-column pages (any REST filter): the rows go into both
  /// stores like loadMoreBoardColumn's, and the page's count comes back.
  const fetchBoardTasks = useCallback(
    async (params: Record<string, string | number | boolean>, page: number) => {
      const projectId = activeLiveProjectId
      if (!projectId) return { count: 0, pageSize: 25 }
      const { rows, count, pageSize } = await fetchTaskPage(projectId, params, page)
      if (rows.length) {
        applyWorkspaceUpdate(projectId, (workspace) => ({
          ...workspace,
          tasks: rows.reduce((current, row) => upsertById(current, row), workspace.tasks),
        }))
        setTasks((current) => {
          const mapped = mapLiveTasks(rows, activeLiveWorkspace?.members ?? [], activeLiveWorkspace?.agents ?? [])
          const byId = new Map(mapped.map((t) => [t.id, t]))
          const next = current.map((t) => byId.get(t.id) ?? t)
          const known = new Set(current.map((t) => t.id))
          const added = mapped.filter((t) => !known.has(t.id))
          return added.length ? [...next, ...added] : next
        })
      }
      return { count, pageSize }
    },
    [activeLiveProjectId, activeLiveWorkspace?.members, activeLiveWorkspace?.agents, applyWorkspaceUpdate]
  )
  const loadMoreBoardColumn = useCallback(
    async (columnId: BoardColumnId, loaded: number) => {
      const projectId = activeLiveProjectId
      if (!projectId) return
      // #314: a column holding NO rows starts over at page 1. The counter
      // assumes page 1 is already held, so if those rows were ever dropped (a
      // reload that replaced the task store) it asked for page 2, 3, … and the
      // column read "Loading more… (100 left)" over an empty list for good.
      const nextPage = loaded === 0 ? 1 : (boardColumnPages.current[columnId] ?? 1) + 1
      // Claimed before the request so a second sentinel hit cannot fetch the
      // same page twice; released on failure so it can be retried.
      boardColumnPages.current[columnId] = nextPage
      setLoadingColumns((current) => new Set(current).add(columnId))
      try {
        const { rows, count } = await fetchBoardColumn(projectId, columnId, nextPage)
        applyWorkspaceUpdate(projectId, (workspace) => ({
          ...workspace,
          tasks: rows.reduce((current, row) => upsertById(current, row), workspace.tasks),
          // Refresh the total from the same response the rows came from, so the
          // sentinel cannot chase a count that has since changed.
          taskCounts: { ...workspace.taskCounts, [columnId]: count },
        }))
        // The board renders from `tasks`, NOT from liveWorkspace.tasks. Merging
        // only into the workspace left the fetched rows invisible, so the
        // column's loaded count never grew and the sentinel re-fired forever —
        // a loader that spun without ever loading. Both stores must be fed.
        setTasks((current) => {
          const mapped = mapLiveTasks(
            rows,
            activeLiveWorkspace?.members ?? [],
            activeLiveWorkspace?.agents ?? []
          )
          const known = new Set(current.map((task) => task.id))
          const added = mapped.filter((task) => !known.has(task.id))
          return added.length ? [...current, ...added] : current
        })
      } catch {
        boardColumnPages.current[columnId] = Math.max(1, nextPage - 1)
      } finally {
        setLoadingColumns((current) => {
          const next = new Set(current)
          next.delete(columnId)
          return next
        })
      }
    },
    [activeLiveProjectId, applyWorkspaceUpdate, activeLiveWorkspace?.members, activeLiveWorkspace?.agents]
  )

  // #56: the heavy slices load only for the surfaces that render them. The board
  // used to download every message, prompt, terminal frame and 1000 activity
  // rows — ~1.2 MB of the 1.31 MB workspace — and display none of it.
  //
  // The flags are set BEFORE the request, not after: `activeLiveWorkspace` is in
  // the dependency list, and applying the slice changes it, so a flag set on
  // success would let the effect re-fire against its own result. On failure they
  // reset, so a transient error still retries when the surface is next visited.
  // A ref, not state: these flags gate a fetch, they do not belong in a render.
  // Holding them in state also meant calling setState synchronously inside the
  // effect, which is the cascading-render pattern the lint rule objects to.
  // #56: taskDetail is keyed by the LOADED task id (not a boolean), so opening a
  // different task reloads that task's detail instead of reusing the first one's.
  const loadedSlices = useRef<LoadedSlices>({
    project: null,
    epoch: -1,
    board: false,
    presence: false,
    chat: false,
    // The channels-only slice the design rail reads. Separate from `chat`
    // because it is a different fetch, not a narrower gate: the rail needs the
    // real channel list to resolve the project room, and nothing else from the
    // chat slice.
    channels: false,
    activity: false,
    terminal: false,
    settings: false,
    reviews: false,
    taskDetail: null,
  })
  // The workspace the task sheet reads: the live workspace with the open task's
  // freshly-loaded detail overlaid (upsert by id). This keeps the sheet's per-task
  // filters complete WITHOUT mutating the shared arrays the paginated activity/
  // reviews feeds read — so the feeds keep their page while the sheet sees the
  // whole task. Falls back to the plain workspace until this task's detail lands.
  const sheetWorkspace = useMemo<TaskflowWorkspace | null>(() => {
    if (!activeLiveWorkspace) return activeLiveWorkspace
    if (!openTaskDetail || openTaskId === null || openTaskDetail.taskId !== Number(openTaskId)) {
      return activeLiveWorkspace
    }
    return overlayTaskDetail(activeLiveWorkspace, openTaskDetail)
  }, [activeLiveWorkspace, openTaskDetail, openTaskId])

  // Bumped when a slice fetch fails, purely to re-run the effect below. Clearing
  // the ref flag on failure was not enough: none of the effect's other deps
  // change when a request fails, so nothing re-triggered it and the retry never
  // happened — the surface stayed empty until a full page reload rebuilt all the
  // state. Bounded, so a persistently failing backend cannot spin.
  const [sliceRetry, setSliceRetry] = useState(0)
  const MAX_SLICE_RETRIES = 5
  const retrySlice = useCallback(() => {
    setSliceRetry((current) => (current < MAX_SLICE_RETRIES ? current + 1 : current))
  }, [])

  // A failed read of the channel LIST — the one fact a surface cannot recover
  // from on its own. `agentChannelsLoaded: false` means two different things
  // (not asked yet, and asked and failed) and this is the flag that separates
  // them; without it a dock whose list cannot be read is an indefinite spinner,
  // because the retry budget above is finite and spends itself. Both carriers
  // of the slice (the chat slice and the channels-only slice) report a failure
  // through here, so they cannot report it differently.
  //
  // Returning the SAME workspace when it already says so is not cosmetic: this
  // runs inside the retrying effect, and a fresh object would re-run that
  // effect, which would fetch again — the failure would multiply the retries
  // instead of counting them.
  const markChannelsFailed = useCallback(() => {
    if (activeLiveProjectId == null) return
    applyWorkspaceUpdate(activeLiveProjectId, (workspace) =>
      workspace.agentChannelsFailed ? workspace : { ...workspace, agentChannelsFailed: true })
  }, [activeLiveProjectId, applyWorkspaceUpdate])

  // #56: the chat slice is needed when the dock is open, or when a chat surface
  // is actually mounted. The route-string check stays as a fast path, but the
  // MOUNT signal is the reliable one — matching on pathname assumes the route
  // table and this string never drift, and a miss leaves the page permanently
  // empty with no clue why.
  const [chatSurfaceMounted, setChatSurfaceMounted] = useState(false)
  // Which heavy slices the current surface needs. A pure function of the route
  // plus the two mount/open flags and the open task, in lib/live-slices — so
  // "which route loads what" is assertable instead of living in comments. The
  // names below are the ones the effect and its dependency list already use.
  const {
    board: tasksNeeded,
    presence: presenceNeeded,
    chat: chatNeeded,
    chatChannels: chatChannelsNeeded,
    terminal: terminalNeeded,
    settings: settingsNeeded,
    reviews: reviewsNeeded,
    taskDetailId: openTaskNumericId,
  } = sliceGatesForPaths(v3GatePaths(location.pathname), { chatSurfaceMounted, openTaskId })

  useEffect(() => {
    if (!activeLiveProjectId || !activeLiveWorkspace) return
    const projectId = activeLiveProjectId
    const slices = loadedSlices.current
    // Switching projects invalidates the slices — and so does a core reload,
    // which hands back empty chat/activity arrays and drops whatever was merged.
    // The rule itself is in lib/live-slices, where it has a test.
    invalidateSlices(loadedSlices.current, projectId, workspaceEpoch)
    // Marked BEFORE the request: applying a slice changes activeLiveWorkspace,
    // which re-runs this effect, so a flag set on success would let it re-fire
    // against its own result. Cleared on failure so the next visit retries.
    if (tasksNeeded && !slices.board) {
      slices.board = true
      void fetchWorkspaceBoard(projectId)
        .then((slice) => {
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, tasks: slice.tasks, taskCounts: slice.taskCounts, statusCounts: slice.statusCounts }))
          // The board renders from the flat `tasks` state, not liveWorkspace.tasks
          // — mirror the merge loadLiveWorkspace used to do, now that the board's
          // rows arrive here. members/agents come from the core (already loaded).
          const mapped = mapLiveTasks(slice.tasks, activeLiveWorkspace.members, activeLiveWorkspace.agents)
          setTasks((current) => mergeProjectTasks(current, String(projectId), mapped))
        })
        .catch(() => {
          slices.board = false
          retrySlice()
        })
    }
    if (presenceNeeded && !slices.presence) {
      slices.presence = true
      void fetchWorkspacePresence(projectId)
        .then((slice) => applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, ...slice })))
        .catch(() => {
          slices.presence = false
          retrySlice()
        })
    }
    if (chatNeeded && !slices.chat) {
      slices.chat = true
      void fetchWorkspaceChat(projectId)
        // Messages and their files MERGE: the slice is only the project's
        // newest page, and replacing would drop the open room's older rows
        // (cached or paged in) until the room refetched them: a flicker.
        .then((slice) => applyWorkspaceUpdate(projectId, (workspace) => mergeChatSlice(workspace, slice)))
        .catch(() => {
          slices.chat = false
          // This slice carries the channel list, so a failure here is one.
          markChannelsFailed()
          retrySlice()
        })
    }
    // The design rail's slice: the channel list and its rosters, without the
    // messages, attachments, read cursors and prompts the full chat slice drags
    // in. It must still load, rather than the gate being dropped — the rail picks
    // a conversation from that list, and with an empty one the mapper synthesises
    // a project room, so the rail would show a room the project does not have
    // while the real one is absent. (A send from it is safe either way: the
    // server is get-or-create for a project room.) `agentChannelsLoaded` travels
    // with the slice so the rail can tell "no channels" from "not asked yet".
    //
    // Skipped when the chat slice already holds those rows (`slices.chat` is the
    // dock being open on this route), so the rail is not 2 queries of a 6-query
    // response the app is fetching anyway. That check is on the LOADED flag, not
    // on the gate: a chat fetch that fails clears its flag, so this falls through
    // to the channels fetch rather than leaving the rail with no channel list.
    if (chatChannelsNeeded && !slices.channels && !slices.chat) {
      slices.channels = true
      void fetchWorkspaceChannels(projectId)
        .then((slice) => applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, ...slice })))
        .catch(() => {
          slices.channels = false
          markChannelsFailed()
          retrySlice()
        })
    }
    if (terminalNeeded && !slices.terminal) {
      slices.terminal = true
      void fetchWorkspaceTerminalFrames(projectId)
        .then((slice) => applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, ...slice })))
        .catch(() => {
          slices.terminal = false
          retrySlice()
        })
    }
    if (settingsNeeded && !slices.settings) {
      slices.settings = true
      void fetchWorkspaceSettings(projectId)
        .then((slice) => applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, ...slice })))
        .catch(() => {
          slices.settings = false
          retrySlice()
        })
    }
    if (reviewsNeeded && !slices.reviews) {
      slices.reviews = true
      void fetchWorkspaceReviews(projectId)
        .then((slice) => applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, ...slice })))
        .catch(() => {
          slices.reviews = false
          retrySlice()
        })
    }
    // #56 review: load the OPEN task's detail task-scoped and keyed by its id, so
    // switching tasks reloads and the sheet never shows a false empty state from a
    // capped project-wide page. Stored separately (setOpenTaskDetail) and overlaid
    // onto the workspace for the sheet only — not merged into the shared arrays the
    // paginated feeds read.
    if (openTaskNumericId !== null && slices.taskDetail !== openTaskNumericId) {
      slices.taskDetail = openTaskNumericId
      void fetchWorkspaceTaskDetail(projectId, openTaskNumericId)
        .then((slice) => setOpenTaskDetail({ taskId: openTaskNumericId, ...slice }))
        .catch(() => {
          slices.taskDetail = null
          retrySlice()
        })
    }
  }, [tasksNeeded, presenceNeeded, chatNeeded, chatChannelsNeeded, terminalNeeded, settingsNeeded, reviewsNeeded, openTaskNumericId, activeLiveProjectId, activeLiveWorkspace, applyWorkspaceUpdate, sliceRetry, retrySlice, markChannelsFailed, workspaceEpoch])

  // Old addresses (the /v3 preview prefix, v2's /dashboard/* pages) still
  // circulate in bookmarks and messages: send them where the page lives now.
  const legacyTarget = legacyRedirect(publicPath)
  if (legacyTarget) {
    return <Navigate to={`${legacyTarget}${location.search}${location.hash}`} replace />
  }

  if (v3Kind === "public") {
    return <V3Public />
  }

  if (!hasAuthSession) {
    const next = `${location.pathname}${location.search}`
    return <Navigate to={`${V3_LOGIN}?next=${encodeURIComponent(next)}`} replace />
  }

  if (authGateStatus !== "authenticated") {
    return <AuthGateScreen />
  }

  /// The ONLY place a project switch is recorded.
  ///
  /// Called from the three places the user CHOOSES a project — the sidebar
  /// switcher, creating one, and following a task ref into another project — and
  /// deliberately not from the resolver. Persisting whatever the resolver landed
  /// on would save the list-order accidents this change removes and faithfully
  /// restore them on the next load. The Dexie write is fire-and-forget: it is a
  /// preference for the NEXT page load, and a failed write costs one click.
  function chooseProject(projectId: string) {
    // Flush the outgoing project's latest state immediately so rapid switches
    // never lose newly arrived messages/tasks before the 1.5s debounce fires.
    const uid = currentUserId
    const outgoing = liveWorkspaceRef.current
    if (uid != null && outgoing && String(outgoing.project.id) !== projectId) {
      void saveWorkspace(uid, outgoing)
    }
    setActiveProjectId(projectId)
    rememberPersistedProjectId(projectId)
    if (uid != null) {
      void writeDefaultProjectId(uid, projectId)
      // Element Web / Matrix-style instant switch: paint the target project
      // directly from IndexedDB before the activeProjectId effect even hits
      // the network.
      const nextNumId = liveId(projectId)
      if (nextNumId != null && outgoing?.project.id !== nextNumId) {
        void loadWorkspace(uid, nextNumId).then((cachedWs) => {
          if (!cachedWs?.project) return
          if (persistedProjectIdRef.current !== projectId) return
          setLiveWorkspace((cur) =>
            cur?.project.id === nextNumId
              ? cur
              : withCached(emptyWorkspaceFor(cachedWs.project as TaskflowWorkspace["project"]), cachedWs),
          )
          if (cachedWs.tasks?.length) {
            const mapped = mapLiveTasks(cachedWs.tasks, cachedWs.members ?? [], cachedWs.agents ?? [])
            setTasks((current) =>
              current.some((t) => t.projectId === projectId)
                ? current
                : mergeProjectTasks(current, projectId, mapped),
            )
          }
        })
      }
    }
  }

  /// Make a freshly created project the active one, locally and at once. Shared
  /// by v2's dialog and v3's onboarding so the two can't drift.
  function adoptCreatedProject(project: Awaited<ReturnType<typeof createTaskflowProject>>) {
    const mappedProject = mapLiveProjectRow(project, undefined, workspaceProjects.length)
    const projectId = String(project.id)
    setLiveSyncError(null)
    setWorkspaceProjects((current) => [...current, mappedProject])
    chooseProject(projectId)
    setLiveWorkspace({
      project,
      // A brand-new project has no tasks yet, so every column total is zero.
      taskCounts: { not_started: 0, in_progress: 0, review: 0, blocked: 0, done: 0 },
      members: [],
      invites: [],
      apiEndpoints: [],
      tasks: [],
      taskRelations: [],
      taskActivity: [],
      taskSessions: [],
      taskAttachments: [],
      agents: [],
      agentCredentials: [],
      agentSessions: [],
      agentChannels: [],
      // A project that was just created has no channels, and this object is a
      // local stand-in rather than the server's answer — so the channel list is
      // UNKNOWN here, not empty. See the field's note in taskflow-api.
      agentChannelsLoaded: false,
      agentChannelsFailed: false,
      agentChannelMembers: [],
      agentMessages: [],
      messageAttachments: [],
      terminalFrames: [],
      channelReadCursors: [],
      taskReviews: [],
      agentPrompts: [],
    })
  }

  function placeTask(taskId: string, target: DropTarget) {
    if (!activeProject) return
    const nextTasks = reorderTasks(tasks, taskId, target)
    const nextProjectTasks = nextTasks.filter((task) => task.projectId === activeProject.id)
    const nextSortOrder = Math.max(0, nextProjectTasks.findIndex((task) => task.id === taskId))

    setTasks(nextTasks)

    const taskIdNumber = liveId(taskId)
    if (usesLiveApi && taskIdNumber) {
      void updateTaskflowTask(taskIdNumber, {
        status: toLiveStatus(target.columnId),
        sort_order: nextSortOrder,
      }).catch((error) => {
        setLiveSyncError(umbralErrorMessage(error, "Could not persist the task move."))
      })
    }
  }

  function moveTask(taskId: string, status: ColumnId) {
    placeTask(taskId, { columnId: status, taskId: null, position: "after" })
  }

  function openTaskDetails(taskId: string) {
    setOpenTaskId(taskId)
    // The backend session timer creates/closes sessions server-side; an open tab
    // that missed the realtime event would show a stale (empty) session list.
    // Fetch this task's sessions on open so the sheet always reflects reality.
    void loadTaskSessions(taskId)
  }

  /// Refetch one task's work sessions and merge them into the live workspace, so
  /// the detail sheet shows the current sessions even if the realtime event for a
  /// timer-created session never landed.
  async function loadTaskSessions(taskId: string) {
    if (!usesLiveApi || !activeProject) return
    const id = liveId(taskId)
    const pid = liveId(activeProject.id)
    if (!id || !pid) return
    try {
      const page = await taskflowApi
        .from(taskflowTables.taskSessions)
        .filter({ task: id })
        .orderBy("-started_at", "-id")
        .list()
      applyWorkspaceUpdate(pid, (workspace) => ({
        ...workspace,
        taskSessions: page.results.reduce((rows, session) => upsertById(rows, session), workspace.taskSessions),
      }))
    } catch {
      // Best-effort: the sheet still renders whatever sessions are already loaded.
    }
  }

  async function handleUploadTaskAttachment(taskId: string, files: File[]) {
    const id = liveId(taskId)
    if (!id || !files.length) return
    try {
      const created = await uploadTaskAttachment(id, files)
      const pid = activeProject ? liveId(activeProject.id) : null
      if (pid) {
        applyWorkspaceUpdate(pid, (workspace) => ({
          ...workspace,
          taskAttachments: [...workspace.taskAttachments, ...created],
        }))
      }
      setLiveSyncError(null)
    } catch (error) {
      setLiveSyncError(umbralErrorMessage(error, "Could not upload the attachment."))
    }
  }

  /// v3's field edits: save, then reconcile the mapped task and the raw row
  /// from the response (the realtime echo is id-only and lags), as v2's edit
  /// dialog does. Throws so the caller can show what failed.
  async function patchLiveTask(taskId: string, patch: TaskflowTaskUpdate) {
    const updated = await updateTaskflowTask(Number(taskId), patch)
    const [mapped] = mapLiveTasks([updated], liveWorkspaceRef.current?.members ?? [], liveWorkspaceRef.current?.agents ?? [])
    setTasks((current) => current.map((task) => (task.id === mapped.id ? mapped : task)))
    if (activeProject) {
      const pid = liveId(activeProject.id)
      if (pid != null) applyWorkspaceUpdate(pid, (workspace) => ({ ...workspace, tasks: upsertById(workspace.tasks, updated) }))
    }
  }

  /// v3's create: await the server row, then adopt it (mapped + raw) the way
  /// v2's create does. Throws so the form can say what failed.
  async function createLiveTask(input: Omit<TaskflowTaskCreate, "project" | "created_by">): Promise<{ id: string }> {
    const projectId = activeProject ? liveId(activeProject.id) : null
    if (projectId == null) throw new Error("Pick a project first.")
    const created = await createTaskflowTask({ ...input, project: projectId, created_by: currentUser?.id ?? null })
    const [mapped] = mapLiveTasks([created], liveWorkspaceRef.current?.members ?? [], liveWorkspaceRef.current?.agents ?? [])
    setTasks((current) => [mapped, ...current.filter((task) => task.id !== mapped.id)])
    applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, tasks: upsertById(workspace.tasks, created) }))
    return { id: mapped.id }
  }

  function handleDeleteTask(taskId: string) {
    // Optimistic: drop it and close the sheet immediately. A live delete that
    // fails restores the row so a rejected delete never silently loses it.
    const removed = tasks.find((task) => task.id === taskId)
    setTasks((current) => current.filter((task) => task.id !== taskId))
    setOpenTaskId(null)
    // Only live (numeric-id) tasks hit the API; a local/mock task just drops.
    if (usesLiveApi && /^\d+$/.test(taskId)) {
      void taskflowApi.delete(taskflowTables.tasks, Number(taskId)).catch((error) => {
        if (removed) setTasks((current) => [removed, ...current])
        setLiveSyncError(umbralErrorMessage(error, "Could not delete the task."))
      })
    }
  }

  function applyLiveTaskRow(taskRow: TaskflowWorkspace["tasks"][number]) {
    const [mappedTask] = mapLiveTasks(
      [taskRow],
      liveWorkspaceRef.current?.members ?? [],
      liveWorkspaceRef.current?.agents ?? []
    )
    applyWorkspaceUpdate(taskRow.project, (workspace) => ({ ...workspace, tasks: upsertById(workspace.tasks, taskRow) }))
    setTasks((current) => {
      const index = current.findIndex((task) => task.id === mappedTask.id)
      return index >= 0
        ? [...current.slice(0, index), mappedTask, ...current.slice(index + 1)]
        : [...current, mappedTask]
    })
  }

  function applyLiveTaskActivityRow(activity: TaskflowWorkspace["taskActivity"][number]) {
    applyWorkspaceUpdate(activity.project, (workspace) => ({
      ...workspace,
      taskActivity: upsertById(workspace.taskActivity, activity),
    }))
  }

  // #1138: the server sets the project, actor and label; only the action and
  // body go on the wire. `projectId` stays in the signature for the callers.
  async function recordTaskSessionActivity(_projectId: number, taskId: number, action: PersonActivityAction, body: string) {
    const activity = await createTaskflowTaskActivity(taskId, { action, body_markdown: body })
    applyLiveTaskActivityRow(activity)
  }

  function handleStartTaskSession(task: Task) {
    const projectId = liveId(task.projectId)
    const taskId = liveId(task.id)
    if (!projectId || !taskId || !activeLiveWorkspace) {
      setLiveSyncError("Select a live task before starting a session.")
      return
    }

    if (getRunningLiveTaskSession(task, activeLiveWorkspace)) {
      setLiveSyncError("A session is already running for this task.")
      return
    }

    void updateTaskflowTask(taskId, { status: "in_progress" })
      .then(async (updatedTask) => {
        applyLiveTaskRow(updatedTask)
        await loadTaskSessions(String(taskId))
        await recordTaskSessionActivity(projectId, taskId, "timer_started", `Started a focused session on **${task.title}**.`)
        setLiveSyncError(null)
      })
      .catch((error) => {
        setLiveSyncError(umbralErrorMessage(error, "Could not start the task session."))
      })
  }

  function handlePauseTaskSession(task: Task) {
    const projectId = liveId(task.projectId)
    const taskId = liveId(task.id)
    if (!projectId || !taskId || !activeLiveWorkspace) {
      setLiveSyncError("Select a live task before pausing a session.")
      return
    }

    const hadRunningSession = Boolean(getRunningLiveTaskSession(task, activeLiveWorkspace))

    void updateTaskflowTask(taskId, { status: "paused" })
      .then(async (updatedTask) => {
        applyLiveTaskRow(updatedTask)
        await loadTaskSessions(String(taskId))
        await recordTaskSessionActivity(
          projectId,
          taskId,
          "timer_paused",
          hadRunningSession
            ? `Paused **${task.title}**.`
            : `Marked **${task.title}** paused without a running session.`
        )
        setLiveSyncError(null)
      })
      .catch((error) => {
        setLiveSyncError(umbralErrorMessage(error, "Could not pause the task session."))
      })
  }

  function handleStopTaskSession(task: Task, finalStatus: Extract<TaskflowTaskStatus, "done" | "partial_done" | "blocked">) {
    const projectId = liveId(task.projectId)
    const taskId = liveId(task.id)
    if (!projectId || !taskId || !activeLiveWorkspace) {
      setLiveSyncError("Select a live task before stopping a session.")
      return
    }

    const statusLabel =
      finalStatus === "done"
        ? "done"
        : finalStatus === "partial_done"
          ? "ready for review"
          : "blocked"

    const hadRunningSession = Boolean(getRunningLiveTaskSession(task, activeLiveWorkspace))

    void updateTaskflowTask(taskId, { status: finalStatus })
      .then(async (updatedTask) => {
        applyLiveTaskRow(updatedTask)
        await loadTaskSessions(String(taskId))
        await recordTaskSessionActivity(
          projectId,
          taskId,
          "timer_stopped",
          hadRunningSession
            ? `Stopped **${task.title}** and marked it ${statusLabel}.`
            : `Marked **${task.title}** ${statusLabel} without a running session.`
        )
        setLiveSyncError(null)
      })
      .catch((error) => {
        setLiveSyncError(umbralErrorMessage(error, "Could not stop the task session."))
      })
  }

  async function handleLogout(to = "/login") {
    // This account's local copy goes with the session.
    if (currentUser) await clearLocalCache(currentUser.id)
    await logoutUser()
    setCurrentUser(null)
    setAuthGateStatus("anonymous")
    navigate(to, { replace: true })
  }

  // Plain object, no hook: this branch sits after the early returns, and v3
  // re-renders with App anyway, so memoising would buy nothing.
  const v3Workspace: V3Workspace = {
    currentUser,
    projects: sidebarProjects,
    activeProject: activeProject ?? null,
    projectTasks,
    realtimeStatus,
    isSyncing: isLiveSyncing,
    counts: { pendingReviews, pendingInvites, designUnread, onlineAgents: activeProject?.agentsOnline ?? 0 },
    live: activeLiveWorkspace ?? null,
    board: {
      total: projectTaskTotal,
      columnTotals: activeLiveWorkspace?.taskCounts ?? {},
      loadingColumns,
      syncError: liveSyncError,
      placeTask,
      loadMore: (columnId, loaded) => void loadMoreBoardColumn(columnId, loaded),
      statusCounts: activeLiveWorkspace?.statusCounts ?? null,
      fetchTasks: fetchBoardTasks,
    },
    task: {
      open: (taskId) => {
        if (taskId) openTaskDetails(taskId)
        else setOpenTaskId(null)
      },
      current: openTaskResolved ?? null,
      offBoard: openTaskOffBoard,
      live: sheetWorkspace ?? null,
      patch: patchLiveTask,
      move: moveTask,
      remove: handleDeleteTask,
      comment: async (taskId, body) => {
        const projectId = activeProject ? liveId(activeProject.id) : null
        const id = liveId(taskId)
        if (projectId === null || id === null) throw new Error("Save this project before commenting on its tasks.")
        await recordTaskSessionActivity(projectId, id, "commented", body)
      },
      upload: (taskId, files) => handleUploadTaskAttachment(taskId, files),
      create: createLiveTask,
      sessions: { start: handleStartTaskSession, pause: handlePauseTaskSession, stop: handleStopTaskSession },
    },
    chooseProject,
    createProject: async (input) => {
      const project = await createTaskflowProject(input)
      adoptCreatedProject(project)
      return { id: String(project.id) }
    },
    setChatSurfaceMounted,
    refresh: () => void loadLiveWorkspace(activeProjectId),
    applyLiveUpdate: (updater) => {
      if (activeLiveProjectId) applyWorkspaceUpdate(activeLiveProjectId, updater)
    },
    reloadLive: () => loadLiveWorkspace(activeProjectId),
    logout: () => handleLogout(V3_LOGIN),
  }
  return (
    <V3WorkspaceContext.Provider value={v3Workspace}>
      <V3App />
    </V3WorkspaceContext.Provider>
  )

}

export default App
