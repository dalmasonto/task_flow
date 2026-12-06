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
import { Button } from "@/components/ui/button"
import { SecurityPage } from "@/pages/account/SecurityPage"
import { InvitationsPage } from "@/pages/account/InvitationsPage"
import { SettingsPage } from "@/pages/account/SettingsPage"
import { AgentNewPage } from "@/pages/agent-new"
import { ProfilePage } from "@/pages/account/ProfilePage"
import { AccountLayout } from "@/pages/account/AccountLayout"
import { MediaPage } from "@/pages/dashboard/MediaPage"
import { OverviewPage } from "@/pages/dashboard/OverviewPage"
import { taskRefState } from "@/lib/task-ref-state"
import { type TaskRefState } from "@/lib/task-ref-state"
import { type TaskRefAnswer } from "@/lib/task-ref-state"
import { messageToTask } from "@/lib/message-to-task"
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom"
import { ActivityIcon, BellIcon, FileTextIcon, GitBranchIcon, KanbanSquareIcon, MessageSquareIcon, PlayIcon, PlusIcon, SearchIcon, UserRoundPlusIcon } from "lucide-react"

import { AppSidebar } from "@/components/app-sidebar"
import { TaskChipContext, GithubRepoContext, ChatDockContext } from "@/lib/markdown-contexts"
import { invalidateSlices, sliceGatesForPaths, type LoadedSlices } from "@/lib/live-slices"
import { loadDockChatId, saveDockState } from "@/lib/chat-dock-state"
import { resolveActiveProject } from "@/lib/active-project"
import { createLoadSequence } from "@/lib/load-sequence"
import { readDefaultProjectId, writeDefaultProjectId } from "@/lib/site-config"
import { type BoardColumnId } from "@/lib/board-columns"
import { Input } from "@/components/ui/input"
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar"
import { clearLocalCache, loadProjects, loadWorkspace, mergeChatSlice, saveProjects, saveWorkspace, withCached } from "@/lib/local-cache"
import { fetchCurrentUser, hasStoredAuthSession, getStoredUser, logoutUser, type AuthUser } from "@/lib/auth-api"
import type { TaskflowAgentMessage, TaskflowMessageAttachment, TaskflowProjectUpdate, TaskflowTaskCreate, TaskflowTaskStatus, TaskflowTaskUpdate } from "@/api/client"
import { emitDesignRealtimeEvent } from "@/lib/design-realtime"
import { publishThreadEvent } from "@/lib/thread-bus"
import { publishTyping } from "@/lib/typing"
import { BATCH_LIVE, batchGroups, batchKindOf, publishBatchEvent } from "@/lib/batch-live"
import { emptyWorkspaceFor, archiveTaskflowProject, deleteProject, createTaskflowChannel, createTaskflowProjectInvite, createTaskflowTaskActivity, createTaskflowTask, createTaskflowProject, fetchMyInvites, fetchTaskflowProjectSummary, fetchTaskflowWorkspace, fetchBoardColumn, fetchTaskPage, fetchWorkspaceBoard, fetchWorkspacePresence, fetchWorkspaceChat, fetchWorkspaceChannels, fetchTaskTitles, fetchWorkspaceTerminalFrames, fetchWorkspaceSettings, fetchWorkspaceReviews, fetchWorkspaceTaskDetail, fetchWorkspaceActivity, fetchActivityActions, openTaskflowRealtimeStream, taskflowRealtimeGroups, isScopeDenial, realtimeEventHasInlineRow, reviewTask as submitTaskReview, revokeTaskflowProjectInvite, taskflowApi, taskflowTables, updateTaskflowProject, updateTaskflowTask, uploadTaskAttachment, umbralErrorMessage, type RealtimeStatus, type TaskflowRealtimeEvent, type TaskflowTaskTitle, type TaskflowWorkspace, type WorkspaceTaskDetailSlice, type PersonActivityAction } from "@/lib/taskflow-api"
import { reconcile, removeMessage } from "@/lib/message-store"
import { cn } from "@/lib/utils"
import { formatEstimateMinutes, parseEstimateMinutes } from "@/lib/tasks"
import { isoToDatetimeLocalInput, datetimeLocalInputToIso } from "@/lib/datetime"
import { ALL_TOOLS } from "@/lib/activity-filter"

/// The shared room every project gets. Named in one place so the auto-open
/// preference and the create path cannot drift apart.
import { ActivityLogPage } from "@/pages/activity"
import { DesignSurfacePage } from "@/pages/design/DesignSurfacePage"
import { ToolboxPage } from "@/pages/toolbox"
import { AgentsConversationEmpty, AgentsConversationRoute, AgentsPage } from "@/pages/agents"
import { ApiBasePage } from "@/pages/api-base"
import { AuthGateScreen, AuthPage } from "@/pages/auth"
import { TaskRefNotice } from "@/components/board"
import { TaskBoard } from "@/components/task-board"
import { BoardDialog } from "@/components/board-dialog"
import { isBoardChord, isBoardShortcut } from "@/lib/board-shortcut"
import { ChatDock } from "@/components/chat/chat-dock"
import { GithubHeaderButton, NoProjectEmptyState } from "@/components/layout"
import { TaskDetailSheet } from "@/components/task-sheet"
import { overlayTaskDetail, pruneTaskDetail } from "@/lib/task-detail-overlay"
import { InvitesPage } from "@/pages/invites"
import { LandingPage } from "@/pages/landing"
import { MAX_LIVE_ACTIVITY, MAX_LIVE_TERMINAL_FRAMES, PROJECT_ROOM_PLACEHOLDER_ID, countOnlineAgents, designRoomUnreadCount, formatLiveDate, getRunningLiveTaskSession, liveId, mapLiveActivityEvents, mapLiveDirectChats, mapLiveInvites, mapLivePriority, mapLiveProjectRow, mapLiveProjects, mapLiveReviews, mapLiveStatus, mapLiveTasks, mergeProjectTasks, realtimeEventRowId, removeById, reorderTasks, slugifyProjectName, toLiveInviteRole, toLivePriority, toLiveStatus, upsertById, upsertCapped, type ReviewFeedItem } from "@/lib/live-mappers"
import { ReviewsPage, type ReviewChoice } from "@/pages/reviews"
import { TaskSessionDock } from "@/components/session-dock"
import { WorkspaceDialog } from "@/components/workspace-dialog"
import { type ActivityEvent, type AuthGateStatus, type ColumnId, type DialogMode, type DropTarget, type Priority, type Project, type Task } from "@/lib/workspace-view"
import { useStableCallback } from "@/hooks/use-stable-callback"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { V3App } from "@/v3/V3App"
import { V3Public } from "@/v3/V3Public"
import { V3WorkspaceContext, type V3Workspace } from "@/v3/workspace"
import { V3_DEFAULT, V3_LOGIN, v3GatePaths, v3RouteKind } from "@/v3/routes"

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

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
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
  const [dialogMode, setDialogMode] = useState<DialogMode>(null)
  // #662: the board as a dialog over ANY page — the design page first. Same
  // store and same components as the board route; the gate below loads its rows.
  const [boardDialogOpen, setBoardDialogOpen] = useState(false)
  // Read by the keyboard listener, which is registered once: a listener that
  // closed over the state would either re-register per render or go stale.
  const boardDialogOpenRef = useRef(boardDialogOpen)
  boardDialogOpenRef.current = boardDialogOpen
  const [reviewTaskId, setReviewTaskId] = useState<string | null>(null)
  // The task.id being edited; the edit dialog reuses the Create Task form.
  const [editTaskId, setEditTaskId] = useState<string | null>(null)
  // Controlled state for the Create Task dialog's owner/operator/due fields.
  // shadcn Select and datetime-local are controlled, and handleCreateTask reads
  // these from state (not FormData); the rest of the form stays uncontrolled.
  // #50: a message being turned into a task seeds the NEW TASK dialog rather
  // than creating anything. The point is to add context — images, a due date,
  // an owner — before saving, so a silent create was the wrong shape.
  const [composeSeed, setComposeSeed] = useState<{ title: string; description: string; nonce: number } | null>(null)
  const composeTaskFromMessage = useCallback((body: string) => {
    const parsed = messageToTask(body)
    if (!parsed) return
    // The nonce keys the dialog: defaultValue only applies on mount, so opening
    // it a second time with different text would otherwise show the first seed.
    setComposeSeed({ ...parsed, nonce: Date.now() })
    setDialogMode("new-task")
  }, [])

  const [newTaskOwner, setNewTaskOwner] = useState<{ id: number; label: string } | null>(null)
  const [newTaskOperator, setNewTaskOperator] = useState<string>("") // "" | "user:N" | "agent:N"
  const [newTaskDue, setNewTaskDue] = useState<string>("") // datetime-local value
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
  const [myInviteCount, setMyInviteCount] = useState(0)
  const refreshMyInviteCount = useCallback(async () => {
    try {
      const rows = await fetchMyInvites()
      setMyInviteCount(rows.length)
    } catch {
      // Transient failure — keep showing the last known count.
    }
  }, [])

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
  // id -> title for the Media page's source chips ("#general" etc). Falls back
  // to `#${id}` for a channel that isn't (yet) in the live workspace snapshot.
  const liveChannelTitles = useMemo(() => {
    const map = new Map<number, string>()
    for (const channel of activeLiveWorkspace?.agentChannels ?? []) {
      map.set(channel.id, channel.title)
    }
    return map
  }, [activeLiveWorkspace])
  const mediaChannelName = useCallback(
    (channelId: number | null) => (channelId != null ? liveChannelTitles.get(channelId) ?? `#${channelId}` : "Chat"),
    [liveChannelTitles]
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
  const selectedTask =
    projectTasks.find((task) => task.id === selectedTaskId) ?? projectTasks[0]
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
  const openTaskRef: TaskRefState | null = !openTaskId
    ? null
    : taskRefAnswer?.id === openTaskId
      ? taskRefState(taskRefAnswer.answer, activeProject?.id ?? null)
      : openTask && activeProject
        ? // A cache HIT is not a veto — it is the server's own earlier answer,
          // so open immediately and let the request refine it. Only a cache MISS
          // has to wait, because none of the ways the board goes stale (realtime
          // scoping, the 100-row summary page, a failed refetch) can invent a
          // task that is not there. Without this, every board-card click dimmed
          // the screen behind a modal spinner for one round trip.
          { kind: "ready", taskId: openTaskId }
        : taskRefState({ status: "loading" }, activeProject?.id ?? null)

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
  const reviewTask = reviewTaskId ? tasks.find((task) => task.id === reviewTaskId) : selectedTask
  // Pre-fill the edit dialog from the LIVE task row (it keeps the raw ids/columns
  // that mapLiveTasks drops), converting live enums back into form values.
  const editTaskRow = editTaskId ? activeLiveWorkspace?.tasks.find((task) => String(task.id) === editTaskId) : undefined
  const editTaskSeed = editTaskRow
    ? {
        title: editTaskRow.title,
        status: mapLiveStatus(editTaskRow.status),
        priority: mapLivePriority(editTaskRow.priority),
        estimate: editTaskRow.estimate_minutes != null ? String(editTaskRow.estimate_minutes) : "",
        description: editTaskRow.description_markdown ?? "",
        notes: editTaskRow.notes_markdown ?? "",
        review: editTaskRow.review_gate ?? "",
      }
    : undefined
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
  // #38: the activity feed is capped at 1000 by the server (umbral NoPagination).
  // These hold older windows fetched by id cursor so history beyond the newest
  // 1000 can be walked in, on demand, rather than being silently truncated.
  // #56: the activity feed is TRUE pagination — one page held at a time, chosen
  // from a page list. The old accumulate-and-append path (olderActivity,
  // dedupeById, olderExhausted) is gone: it existed to walk past the 1000-row
  // cap, and holding every page defeats the point of paging.
  const [activityPage, setActivityPage] = useState(1)
  const [activityTotal, setActivityTotal] = useState(0)
  // From the response envelope, never derived: the SERVER pages the feed
  // (PageNumberPagination in backend/src/main.rs), so only the server knows how
  // many pages there are. A frontend ceil(count / OWN_CONSTANT) is how the
  // pager once claimed 40-row pages over an API serving 25.
  const [activityTotalPages, setActivityTotalPages] = useState(1)
  const [loadingOlder, setLoadingOlder] = useState(false)
  // Server-side, so the tool filter applies to the WHOLE feed rather than to
  // whichever page happens to be loaded. Lifted out of ActivityLogPage for that
  // reason. Free-text search stays in the page — see the note on
  // fetchWorkspaceActivity for why it cannot go server-side.
  const [activityTool, setActivityTool] = useState<string>(ALL_TOOLS)
  // The COMPLETE option list, from an endpoint the filter does not affect.
  const [activityToolOptions, setActivityToolOptions] = useState<string[]>([])
  // Titles for the tasks the activity feed names, keyed by numeric id. The feed
  // renders no task ROW — it renders a title — so the board's five column
  // queries used to be what supplied them, on a route that shows none of their
  // fields. This is the replacement: `fetchTaskTitles` asks for exactly the ids
  // the loaded page references, `fields=id,title`.
  //
  // Additive and never cleared by a page change: realtime appends events for
  // tasks an earlier page already named, and dropping the map would send those
  // rows back to `Task #<id>`. It IS cleared on a project switch, because the
  // ids in it belong to a project the user has left (and a task can be renamed).
  const [activityTaskTitles, setActivityTaskTitles] = useState<Record<number, string>>({})
  // Mirrored in a ref for the same reason as `persistedProjectId` above:
  // `loadActivityPage` asks which ids are still untitled, and taking a reactive
  // dependency on the map would rebuild that callback on every title fetch for
  // an answer it can read without one. Both copies are written only through
  // rememberActivityTaskTitles.
  const activityTaskTitlesRef = useRef<Record<number, string>>({})
  const rememberActivityTaskTitles = useCallback((titles: TaskflowTaskTitle[]) => {
    if (!titles.length) return
    // Built from the ref, not from a `setState` updater: the ref is the copy the
    // loader reads, the two are always written together, and an updater that
    // also wrote the ref would be a side effect inside a function React is free
    // to call twice.
    const next = { ...activityTaskTitlesRef.current }
    for (const title of titles) next[title.id] = title.title
    activityTaskTitlesRef.current = next
    setActivityTaskTitles(next)
  }, [])
  /// Fetch the titles this page of events names, skipping ids already titled.
  /// Shared by the slice's first load and every paged load after it — both paths
  /// put rows in front of the feed, and the feed renders titles.
  ///
  /// Never rejects: a title we could not fetch is a title the feed already knows
  /// how to show as unknown (`Task #<id>`), and both call sites fire this without
  /// awaiting, so a 400 here would surface as an unhandled rejection instead of
  /// the honest fallback it is.
  const rememberActivityRowTitles = useCallback(
    async (rows: TaskflowWorkspace["taskActivity"]) => {
      const ids = rows.map((row) => row.task).filter((task): task is number => task != null)
      const missing = [...new Set(ids)].filter((id) => activityTaskTitlesRef.current[id] == null)
      if (!missing.length) return
      try {
        rememberActivityTaskTitles(await fetchTaskTitles(missing))
      } catch {
        // Left untitled on purpose — see above.
      }
    },
    [rememberActivityTaskTitles]
  )

  useEffect(() => {
    setActivityPage(1)
    setActivityTotal(0)
    setActivityTotalPages(1)
    setActivityTool(ALL_TOOLS)
    setActivityToolOptions([])
    activityTaskTitlesRef.current = {}
    setActivityTaskTitles({})
  }, [activeProjectId])

  const activityEvents = useMemo<ActivityEvent[]>(
    () =>
      activeLiveWorkspace
        ? mapLiveActivityEvents(activeLiveWorkspace, projectTasks, activityTaskTitles)
        : [],
    [activeLiveWorkspace, projectTasks, activityTaskTitles]
  )



  // #56: activity loads ONLY when the user asks for the next page.
  //
  // #38's auto-loader is gone. It existed to work around the 1000-row
  // NoPagination cap — walking older windows so the count reflected the true
  // total instead of the cap. With real pagination the server reports that total
  // directly, so the loop had nothing left to discover and simply pulled pages
  // nobody had asked for, defeating the point of paging at all.
  const reviewFeed = useMemo<ReviewFeedItem[]>(
    () => (activeLiveWorkspace ? mapLiveReviews(activeLiveWorkspace, projectTasks) : []),
    [activeLiveWorkspace, projectTasks]
  )
  const publicPath = location.pathname.replace(/\/$/, "") || "/"
  const authMode =
    publicPath === "/login"
      ? "login"
      : publicPath === "/signup"
        ? "signup"
        : publicPath === "/reset-password"
          ? "reset"
          : publicPath.startsWith("/confirm-password")
            ? "confirm"
          : null
  const legacyDashboardRoutes: Record<string, string> = {
    "/board": "/dashboard/board",
    "/agents": "/dashboard/agents",
    "/reviews": "/dashboard/reviews",
    "/history": "/dashboard/activity",
    "/activity": "/dashboard/activity",
    "/invites": "/dashboard/invites",
    "/settings": "/dashboard/api",
    "/api": "/dashboard/api",
  }
  const isDashboardRoute = publicPath.startsWith("/dashboard")
  const isAccountRoute = publicPath.startsWith("/account")
  // Both areas live inside the authenticated dashboard shell and share the same
  // auth gate and current-user fetch.
  // v3 (#TSK1100): its own shell under /v3, fed by this component's state and
  // its one realtime stream through V3WorkspaceContext (see the branch above the
  // v2 return). "public" pages render before the auth gate.
  const v3Kind = v3RouteKind(publicPath)
  const isAppRoute = isDashboardRoute || isAccountRoute || v3Kind === "app"
  const hasAuthSession = hasStoredAuthSession()
  const accountProjects = useMemo(
    () =>
      workspaceProjects
        .map((project) => {
          const id = liveId(project.id)
          return id ? { id, name: project.name } : null
        })
        .filter((project): project is { id: number; name: string } => project !== null),
    [workspaceProjects]
  )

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

      // Local-first (lib/local-cache): paint the last copy this browser has of
      // the projects and this project's workspace right away, so a reload (or
      // a slow or missing connection) shows real data, then refresh below.
      if (userId != null && !liveWorkspaceRef.current) {
        const cachedProjects = await loadProjects(userId)
        if (cachedProjects && loadSeqRef.current.isCurrent(seq)) {
          const pid = preferredProjectId ?? persisted ?? cachedProjects.activeProjectId
          const want = liveId(pid ?? cachedProjects.projects[0]?.id ?? null)
          const cachedWs = want != null ? await loadWorkspace(userId, want) : null
          if (loadSeqRef.current.isCurrent(seq) && !liveWorkspaceRef.current) {
            setWorkspaceProjects((cur) => (cur.length ? cur : cachedProjects.projects))
            if (cachedWs?.project) {
              setActiveProjectId((cur) => cur ?? String(cachedWs.project!.id))
              setLiveWorkspace(withCached(emptyWorkspaceFor(cachedWs.project as TaskflowWorkspace["project"]), cachedWs))
              // The board too: its cards render from the mapped task list.
              if (cachedWs.tasks?.length) {
                const mapped = mapLiveTasks(cachedWs.tasks, cachedWs.members ?? [], cachedWs.agents ?? [])
                setTasks((current) => (current.some((t) => t.projectId === String(cachedWs.project!.id)) ? current : mergeProjectTasks(current, String(cachedWs.project!.id), mapped)))
              }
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
          setSelectedTaskId(null)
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
        setLiveWorkspace((current) => (current?.project.id === nextProjectId ? current : null))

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
    [activeProjectId, rememberPersistedProjectId]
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
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, tasks: removeById(workspace.tasks, rowId) }))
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
          applyWorkspaceUpdate(projectId, (workspace) => ({
            ...workspace,
            agentChannels: removeById(workspace.agentChannels, rowId),
            agentMessages: workspace.agentMessages.filter((message) => message.channel !== rowId),
            agentChannelMembers: workspace.agentChannelMembers.filter((member) => member.channel !== rowId),
          }))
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
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, tasks: upsertById(workspace.tasks, task) }))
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

  // #662: ⌘/Ctrl+B toggles the board dialog. OPENING stays out of text fields
  // (the chord means bold there, and a chat draft must not summon a board);
  // CLOSING accepts the chord from anywhere, because once the board is up its
  // own search box has the focus and the same shortcut has to put it away.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const handle = boardDialogOpenRef.current ? isBoardChord(event) : isBoardShortcut(event)
      if (!handle) return
      event.preventDefault()
      setBoardDialogOpen((open) => !open)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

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
      if (realtimeEventHasInlineRow(event.table)) {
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
          case taskflowTables.agentChannelMembers:
            applyRealtimeRow(event, await taskflowApi.get(taskflowTables.agentChannelMembers, rowId), projectId)
            break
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

  useEffect(() => {
    if (authGateStatus !== "authenticated") return
    let active = true
    fetchMyInvites()
      .then((rows) => {
        if (active) setMyInviteCount(rows.length)
      })
      .catch(() => {
        // Transient failure — keep showing the last known count.
      })
    return () => {
      active = false
    }
  }, [authGateStatus])

  // ONE SSE connection for every group this view needs, reconnecting itself with
  // exponential backoff. On a re-open we refetch the workspace: events that fired
  // while we were disconnected are gone for good, so reconnecting without a
  // catch-up would leave the board silently stale — which is exactly how a
  // backend restart used to make new tasks stop appearing until a reload.
  useEffect(() => {
    if (authGateStatus !== "authenticated") return

    const projectId = activeProjectId ? liveId(activeProjectId) : null
    return openTaskflowRealtimeStream({
      // #5988: typing joins only once the backend serving it is deployed.
      // The migrate batch's groups join only once that backend is deployed.
      groups: [...taskflowRealtimeGroups(projectId), ...(BATCH_LIVE && projectId != null ? batchGroups(projectId) : [])],
      onCustom: (action, data) => {
        if (action === "typing") publishTyping(data)
      },
      onOtherGroup: (channel) => {
        const kind = batchKindOf(channel)
        if (kind) publishBatchEvent(kind)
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
      },
      onStatusChange: setRealtimeStatus,
    })
  }, [activeProjectId, authGateStatus, fetchAndApplyRealtimeEvent, loadLiveWorkspace])

  // Stable opener for TASK#<n> chips (see TaskChipContext). MUST live above the
  // early returns below — it is a hook, so it has to run on every render in the
  // same order. Only calls stable state setters, so the context value never
  // churns and doesn't re-render every MarkdownRenderer.
  const openTaskById = useCallback((taskId: number) => {
    setSelectedTaskId(String(taskId))
    setOpenTaskId(String(taskId))
  }, [])

  // #55: the docked chat's own state. It is deliberately NOT route-driven — the
  // dock exists so you can message someone without navigating away, so putting
  // it in the URL would defeat the point. The CONVERSATION is persisted so it
  // survives a reload.
  //
  // The OPEN flag is deliberately NOT restored from that record. It used to be,
  // and this state is the `dockOpen` gate input, so restoring it meant that once
  // a user had ever opened the dock, every dashboard route for the rest of that
  // browser's life fetched the project's channels, members, newest message page,
  // newest attachment page, read cursors and prompts — before opening a chat and
  // whether or not one was on screen. A stored preference is not a statement
  // that a surface is showing now; only the latter justifies a fetch, and the
  // Chat launcher below is what states it.
  const [dockOpen, setDockOpen] = useState(false)
  const [dockChatId, setDockChatId] = useState<string | null>(() => loadDockChatId())
  useEffect(() => {
    // The synthesised project room is not a conversation anyone was in: it stands
    // for "this project's channel list is empty or not loaded yet". Persisting it
    // would replace a real stored conversation with an id that can only resolve
    // while the list stays empty — so it is skipped, and the dock's own effect
    // (which now waits for the channel list) is what picks a real room.
    if (dockChatId === PROJECT_ROOM_PLACEHOLDER_ID) return
    saveDockState(dockChatId)
  }, [dockChatId])
  const openDockChat = useCallback((chatId: string) => {
    setDockChatId(chatId)
    setDockOpen(true)
  }, [])

  /// Open the DM with an agent, creating it if this is the first message.
  ///
  /// Direct rooms are membership-driven and never invented as placeholders, so
  /// an agent you have not DM'd before simply has no chat to open. The server
  /// dedups DMs by roster, so creating one you already have just returns it —
  /// which is why this can create unconditionally when the lookup misses.
  const openAgentChat = useCallback(
    (agentId: number) => {
      const workspace = activeLiveWorkspace
      if (!workspace) return
      // Reuse the same mapper the chat list is built from, rather than
      // re-deriving "which room is the DM with this agent" a second way.
      const existing = mapLiveDirectChats(workspace, currentUser, Date.now()).find(
        (chat) => chat.liveAgentId === agentId
      )
      if (existing) {
        openDockChat(existing.id)
        return
      }
      const projectId = activeLiveProjectId
      if (!projectId) return
      void createTaskflowChannel({
        project: projectId,
        kind: "direct",
        title: workspace.agents.find((agent) => agent.id === agentId)?.display_name ?? "Direct message",
        members: [{ kind: "agent", agent: agentId }],
      })
        .then((channel) => {
          applyWorkspaceUpdate(projectId, (current) => ({
            ...current,
            agentChannels: upsertById(current.agentChannels, channel),
            agentChannelMembers: channel.members.reduce(
              (rows, member) => upsertById(rows, member),
              current.agentChannelMembers
            ),
          }))
          openDockChat(`live:direct:${channel.id}`)
        })
        .catch(() => {
          // Opening a chat is not worth an error dialog over; the dock simply
          // does not open and the agent stays reachable from the Agents page.
        })
    },
    [activeLiveWorkspace, currentUser, activeLiveProjectId, applyWorkspaceUpdate, openDockChat]
  )
  const chatDockApi = useMemo(
    () => ({ openChat: openDockChat, openAgentChat }),
    [openDockChat, openAgentChat]
  )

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
  // #1093: the board is memoised, so everything it gets must keep its identity
  // across a chat or realtime update: stable handlers (always the newest code)
  // and header buttons rebuilt only when what they call changes.
  const onBoardOpenTask = useStableCallback((taskId: string) => openTaskDetails(taskId))
  const onBoardPlaceTask = useStableCallback((taskId: string, target: DropTarget) => placeTask(taskId, target))
  const onBoardLoadMore = useStableCallback((columnId: BoardColumnId, loaded: number) => void loadMoreBoardColumn(columnId, loaded))
  const boardHeaderActions = useMemo(
    () => (
      <>
        <Button variant="outline" size="sm" onClick={() => navigate("/dashboard/activity")}>
          <ActivityIcon />
          Activity
        </Button>
        <Button variant="outline" size="sm" onClick={() => setDialogMode("invite")}>
          <UserRoundPlusIcon />
          Invite
        </Button>
        <Button variant="outline" size="sm" onClick={() => setDialogMode("edit-project")}>
          <FileTextIcon />
          Edit
        </Button>
        <Button variant="outline" size="sm" onClick={() => setDialogMode("api-contract")}>
          <GitBranchIcon />
          API
        </Button>
        <Button variant="outline" size="sm" onClick={() => { setComposeSeed(null); setDialogMode("new-task") }}>
          <PlusIcon />
          Task
        </Button>
        <Button size="sm" onClick={() => navigate("/dashboard/agents")}>
          <PlayIcon />
          Chat
        </Button>
      </>
    ),
    [navigate]
  )
  const boardDialogHeaderActions = useMemo(
    () => (
      <Button variant="outline" size="sm" onClick={() => { setComposeSeed(null); setDialogMode("new-task") }}>
        <PlusIcon />
        New task
      </Button>
    ),
    []
  )
  /// Load one page, REPLACING the held rows. Changing the tool resets to page 1
  /// because page 3 of an unfiltered feed is not page 3 of a filtered one.
  const loadActivityPage = useCallback(
    async (page: number, tool: string) => {
      const projectId = activeLiveProjectId
      if (!projectId) return
      setLoadingOlder(true)
      try {
        const { rows, count, totalPages } = await fetchWorkspaceActivity(
          projectId,
          page,
          tool === ALL_TOOLS ? undefined : tool
        )
        setActivityTotal(count)
        setActivityTotalPages(totalPages)
        setActivityPage(page)
        setActivityTool(tool)
        applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, taskActivity: rows }))
        // The titles for exactly the tasks this page names.
        void rememberActivityRowTitles(rows)
      } catch {
        // Leave the current page in place; the controls stay live for a retry.
      } finally {
        setLoadingOlder(false)
      }
    },
    [activeLiveProjectId, applyWorkspaceUpdate, rememberActivityRowTitles]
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
    activity: activityNeeded,
    taskDetailId: openTaskNumericId,
  } = sliceGatesForPaths(v3GatePaths(location.pathname), { chatSurfaceMounted, dockOpen, openTaskId, boardDialogOpen })

  /// #663: whether the floating Chat launcher owns the bottom-right corner.
  /// Hoisted from its JSX so the sessions dock (rendered above this line) can
  /// stack ABOVE the launcher instead of over it — one condition, one owner.
  /// The Agents page is excluded because it already IS the chat.
  const showChatLauncher =
    Boolean(activeProject) &&
    !dockOpen &&
    !chatSurfaceMounted &&
    !location.pathname.startsWith("/dashboard/agents")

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
          setSelectedTaskId((current) => (mapped.some((task) => task.id === current) ? current : mapped[0]?.id ?? current))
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
    if (activityNeeded && !slices.activity) {
      slices.activity = true
      void fetchActivityActions(projectId)
        .then(setActivityToolOptions)
        .catch(() => setActivityToolOptions([]))
      void fetchWorkspaceActivity(projectId)
        .then(({ rows, count, totalPages }) => {
          setActivityTotal(count)
          setActivityTotalPages(totalPages)
          applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, taskActivity: rows }))
          // The first page's titles. Same reason as the paged path below: this
          // route renders titles, not task rows, and it no longer loads the
          // board's task columns to resolve them.
          void rememberActivityRowTitles(rows)
        })
        .catch(() => {
          slices.activity = false
          retrySlice()
        })
    }
  }, [tasksNeeded, presenceNeeded, chatNeeded, chatChannelsNeeded, activityNeeded, terminalNeeded, settingsNeeded, reviewsNeeded, openTaskNumericId, activeLiveProjectId, activeLiveWorkspace, applyWorkspaceUpdate, rememberActivityRowTitles, sliceRetry, retrySlice, markChannelsFailed, workspaceEpoch])

  if (v3Kind === "public") {
    return <V3Public />
  }

  if (publicPath === "/") {
    // V3_DEFAULT (off until board, task and chat are ported) makes v3 home.
    return V3_DEFAULT ? <Navigate to="/v3" replace /> : <LandingPage />
  }

  if (authMode) {
    return <AuthPage mode={authMode} />
  }

  if (legacyDashboardRoutes[publicPath]) {
    return <Navigate to={legacyDashboardRoutes[publicPath]} replace />
  }

  if (!isAppRoute) {
    return <Navigate to="/" replace />
  }

  if (!hasAuthSession) {
    const next = `${location.pathname}${location.search}`
    return <Navigate to={`${v3Kind === "app" ? V3_LOGIN : "/login"}?next=${encodeURIComponent(next)}`} replace />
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
    setActiveProjectId(projectId)
    rememberPersistedProjectId(projectId)
    if (currentUserId != null) void writeDefaultProjectId(currentUserId, projectId)
  }

  function handleProjectChange(projectId: string) {
    const firstTask = tasks.find((task) => task.projectId === projectId)
    chooseProject(projectId)
    if (firstTask) {
      setSelectedTaskId(firstTask.id)
    }
    setOpenTaskId(null)
  }

  // Returns a promise that resolves once the project is created and applied to
  // local state, and REJECTS (with a ProjectFormError carrying field errors) on
  // failure so the dialog can show errors inline and stay open. It does NOT
  // close the dialog — the dialog closes itself on success. The creator is now
  // an active OWNER member, so the follow-up loadLiveWorkspace re-adds (not
  // drops) the project when activeProjectId changes.
  async function handleCreateProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const formData = new FormData(event.currentTarget)
    const name = String(formData.get("name") ?? "").trim()
    if (!name) return

    const slug = String(formData.get("slug") ?? "").trim() || slugifyProjectName(name)
    const description = String(formData.get("description_markdown") ?? "").trim() || "### Project\nDescribe the project mission, constraints, and operating rhythm."
    const repositoryUrl = String(formData.get("repository_url") ?? "").trim()

    const project = await createTaskflowProject({
      name,
      slug,
      description_markdown: description,
      repository_url: repositoryUrl || null,
    })
    adoptCreatedProject(project)
  }

  /// Make a freshly created project the active one, locally and at once. Shared
  /// by v2's dialog and v3's onboarding so the two can't drift.
  function adoptCreatedProject(project: Awaited<ReturnType<typeof createTaskflowProject>>) {
    const mappedProject = mapLiveProjectRow(project, undefined, workspaceProjects.length)
    const projectId = String(project.id)
    setLiveSyncError(null)
    setWorkspaceProjects((current) => [...current, mappedProject])
    chooseProject(projectId)
    setSelectedTaskId((current) => tasks.find((task) => task.projectId === projectId)?.id ?? current)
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

  /// Delete the active project (owner-only server-side; a 403 surfaces in the
  /// confirm dialog). Drops it locally at once, then reloads so the resolver
  /// lands on another project — the deleted id is no longer in the list, so the
  /// persisted choice falls through to the first remaining one.
  async function handleDeleteProject() {
    if (!activeProject) return
    const projectId = liveId(activeProject.id)
    if (!projectId) return
    await deleteProject(projectId)
    const deletedId = activeProject.id
    setWorkspaceProjects((current) => current.filter((project) => project.id !== deletedId))
    setTasks((current) => current.filter((task) => task.projectId !== deletedId))
    setSelectedTaskId(null)
    setLiveWorkspace(null)
    rememberPersistedProjectId(null)
    setDialogMode(null)
    navigate("/dashboard/board")
    void loadLiveWorkspace(null)
  }

  function handleUpdateProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!activeProject) return
    const projectId = liveId(activeProject.id)
    if (!projectId) {
      setLiveSyncError("This project is seeded demo data. Create or select a live project before saving changes.")
      return
    }

    const formData = new FormData(event.currentTarget)
    const updates: TaskflowProjectUpdate = {}

    if (formData.has("name")) {
      const name = String(formData.get("name") ?? "").trim()
      if (name) updates.name = name
    }

    if (formData.has("slug")) {
      const slug = String(formData.get("slug") ?? "").trim()
      if (slug) updates.slug = slugifyProjectName(slug)
    }

    if (formData.has("description_markdown")) {
      updates.description_markdown = String(formData.get("description_markdown") ?? "").trim()
    }

    if (formData.has("repository_url")) {
      const repositoryUrl = String(formData.get("repository_url") ?? "").trim()
      updates.repository_url = repositoryUrl || null
    }

    if (formData.has("default_api_base_url")) {
      const apiBase = String(formData.get("default_api_base_url") ?? "").trim()
      updates.default_api_base_url = apiBase || null
    }

    if (formData.has("status")) {
      const status = String(formData.get("status") ?? "active")
      if (status === "active" || status === "paused" || status === "archived") {
        updates.status = status
      }
    }

    void updateTaskflowProject(projectId, updates)
      .then((project) => {
        setDialogMode(null)
        setLiveSyncError(null)
        setWorkspaceProjects((current) => {
          const index = current.findIndex((item) => item.id === String(project.id))
          const mapped = mapLiveProjectRow(project, index >= 0 ? current[index] : undefined, index >= 0 ? index : current.length)
          return index >= 0 ? [...current.slice(0, index), mapped, ...current.slice(index + 1)] : [...current, mapped]
        })
        applyWorkspaceUpdate(project.id, (workspace) => ({ ...workspace, project }))
      })
      .catch((error) => {
        setLiveSyncError(umbralErrorMessage(error, "Could not update the project."))
      })
  }

  // Async + throwing so the dialog can surface the error inline and stay open;
  // the dialog closes itself on success.
  async function handleCreateInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!activeProject) return
    const projectId = liveId(activeProject.id)
    if (!projectId) {
      throw new Error("Select a live project before sending invites.")
    }

    const formData = new FormData(event.currentTarget)
    const recipient = String(formData.get("recipient") ?? "").trim()
    if (!recipient) return

    const role = String(formData.get("role") ?? "developer")
    const email = recipient.toLowerCase()
    const displayName = String(formData.get("display_name") ?? "").trim() || recipient.split("@")[0] || recipient

    const invite = await createTaskflowProjectInvite(projectId, {
      email,
      display_name: displayName,
      role: toLiveInviteRole(role),
    })
    setLiveSyncError(null)
    applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, invites: upsertById(workspace.invites, invite) }))
  }

  function handleArchiveProject(projectId: string) {
    const liveProjectId = liveId(projectId)
    if (!liveProjectId) {
      setLiveSyncError("This project is seeded demo data. Live archive actions require a project from /api/taskflow_project/.")
      return
    }

    void archiveTaskflowProject(liveProjectId)
      .then((project) => {
        setLiveSyncError(null)
        setWorkspaceProjects((current) => {
          const index = current.findIndex((item) => item.id === String(project.id))
          const mapped = mapLiveProjectRow(project, index >= 0 ? current[index] : undefined, index >= 0 ? index : current.length)
          return index >= 0 ? [...current.slice(0, index), mapped, ...current.slice(index + 1)] : [...current, mapped]
        })
        applyWorkspaceUpdate(project.id, (workspace) => ({ ...workspace, project }))
      })
      .catch((error) => {
        setLiveSyncError(umbralErrorMessage(error, "Could not archive the project."))
      })
  }

  function placeTask(taskId: string, target: DropTarget) {
    if (!activeProject) return
    const nextTasks = reorderTasks(tasks, taskId, target)
    const nextProjectTasks = nextTasks.filter((task) => task.projectId === activeProject.id)
    const nextSortOrder = Math.max(0, nextProjectTasks.findIndex((task) => task.id === taskId))

    setTasks(nextTasks)
    setSelectedTaskId(taskId)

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
    setSelectedTaskId(taskId)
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
    setSelectedTaskId(null)
    // Only live (numeric-id) tasks hit the API; a local/mock task just drops.
    if (usesLiveApi && /^\d+$/.test(taskId)) {
      void taskflowApi.delete(taskflowTables.tasks, Number(taskId)).catch((error) => {
        if (removed) setTasks((current) => [removed, ...current])
        setLiveSyncError(umbralErrorMessage(error, "Could not delete the task."))
      })
    }
  }

  function handleCreateTask(event: FormEvent<HTMLFormElement>, files: File[] = []) {
    event.preventDefault()
    if (!activeProject) return
    const formData = new FormData(event.currentTarget)
    const title = String(formData.get("title") ?? "").trim()
    if (!title) return

    const status = String(formData.get("status") ?? "not_started") as ColumnId
    const priority = String(formData.get("priority") ?? "high") as Priority
    // Owner/operator/due come from controlled state, not FormData.
    const owner = newTaskOwner?.label || "Unassigned"
    const [opKind, opId] = newTaskOperator.split(":")
    const operatorUserId = opKind === "user" ? Number(opId) : null
    const operatorAgentId = opKind === "agent" ? Number(opId) : null
    const members = liveWorkspaceRef.current?.members ?? []
    const agents = liveWorkspaceRef.current?.agents ?? []
    const operatorName =
      operatorUserId != null
        ? members.find((m) => m.user === operatorUserId)?.display_name ?? `User #${operatorUserId}`
        : operatorAgentId != null
          ? agents.find((a) => a.id === operatorAgentId)?.display_name ?? `Agent #${operatorAgentId}`
          : "human"
    const dueIso = datetimeLocalInputToIso(newTaskDue)
    const due = newTaskDue ? formatLiveDate(dueIso, "Unscheduled") : "Unscheduled"
    const estimate = String(formData.get("estimate") ?? "").trim()
    const description = String(formData.get("description") ?? "").trim()
    const notes = String(formData.get("notes") ?? "").trim()
    const review = String(formData.get("review") ?? "No review gate defined.").trim() || "No review gate defined."
    const tags = String(formData.get("tags") ?? "")
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean)

    // Edit mode reuses this form: same fields, same controlled owner/operator/due
    // state. Patch the existing task instead of creating a new one.
    if (editTaskId) {
      const ownerInitials =
        owner
          .split(" ")
          .map((part) => part[0])
          .join("")
          .slice(0, 2)
          .toUpperCase() || "UN"
      // Optimistically patch the edited fields; a live save reconciles below.
      setTasks((currentTasks) =>
        currentTasks.map((task) =>
          task.id === editTaskId
            ? {
                ...task,
                title,
                description,
                notes,
                status,
                priority,
                owner,
                ownerInitials,
                operator: operatorAgentId != null ? "agent" : newTaskOwner ? "human" : "pair",
                operatorName,
                estimate: formatEstimateMinutes(parseEstimateMinutes(estimate)),
                due,
                review,
                updated: "Just now",
              }
            : task
        )
      )
      setSelectedTaskId(editTaskId)
      setOpenTaskId(editTaskId)
      setDialogMode(null)
      setNewTaskOwner(null)
      setNewTaskOperator("")
      setNewTaskDue("")
      const savedEditId = editTaskId
      setEditTaskId(null)

      if (usesLiveApi && /^\d+$/.test(savedEditId)) {
        void updateTaskflowTask(Number(savedEditId), {
          title,
          description_markdown: description || `### Outcome\n${review}`,
          notes_markdown: notes || null,
          status: toLiveStatus(status),
          priority: toLivePriority(priority),
          assigned_user: newTaskOwner?.id ?? null,
          assignee_label: owner,
          operator_user: operatorUserId,
          operator_agent_id: operatorAgentId,
          due_at: dueIso,
          estimate_minutes: parseEstimateMinutes(estimate),
          review_gate: review || null,
        })
          .then((updatedTask) => {
            const [mappedTask] = mapLiveTasks([updatedTask], members, agents)
            setTasks((currentTasks) =>
              currentTasks.map((task) => (task.id === mappedTask.id ? mappedTask : task))
            )
            // Refresh the RAW row store immediately. The realtime task event is
            // id-only and lags behind a refetch, so a quick second Edit would
            // otherwise pre-fill from the stale pre-edit row.
            const pid = liveId(activeProject.id)
            if (pid != null) {
              applyWorkspaceUpdate(pid, (workspace) => ({
                ...workspace,
                tasks: upsertById(workspace.tasks, updatedTask),
              }))
            }
            if (files.length) void handleUploadTaskAttachment(String(updatedTask.id), files)
          })
          .catch((error) => {
            setLiveSyncError(umbralErrorMessage(error, "Could not save the task changes."))
          })
      }
      return
    }

    const newTask: Task = {
      id: `task-${Math.floor(Date.now() / 1000)}`,
      projectId: activeProject.id,
      title,
      description,
      notes,
      status,
      priority,
      owner,
      ownerInitials: owner
        .split(" ")
        .map((part) => part[0])
        .join("")
        .slice(0, 2)
        .toUpperCase() || "UN",
      operator: operatorAgentId != null ? "agent" : newTaskOwner ? "human" : "pair",
      operatorName,
      createdBy:
        members.find((m) => m.user === currentUser?.id)?.display_name ??
        currentUser?.username ??
        currentUser?.email ??
        "You",
      estimate: formatEstimateMinutes(parseEstimateMinutes(estimate)),
      updated: "Just now",
      due,
      tags: tags.length ? tags : ["planning"],
      blockers: [],
      review,
      history: ["Task created from the project workspace form."],
    }

    setTasks((currentTasks) => [newTask, ...currentTasks])
    setSelectedTaskId(newTask.id)
    setOpenTaskId(newTask.id)
    setDialogMode(null)
    setNewTaskOwner(null)
    setNewTaskOperator("")
    setNewTaskDue("")

    const projectId = liveId(activeProject.id)
    if (usesLiveApi && projectId) {
      void createTaskflowTask({
        project: projectId,
        title,
        description_markdown: description || `### Outcome\n${review}`,
        notes_markdown: notes || null,
        status: toLiveStatus(status),
        priority: toLivePriority(priority),
        sort_order: projectTasks.length,
        assigned_user: newTaskOwner?.id ?? null,
        assignee_label: owner,
        operator_user: operatorUserId,
        operator_agent_id: operatorAgentId,
        due_at: dueIso,
        estimate_minutes: parseEstimateMinutes(estimate),
        review_gate: review || null,
        created_by: currentUser?.id ?? null,
      })
        .then((createdTask) => {
          const [mappedTask] = mapLiveTasks(
            [createdTask],
            liveWorkspaceRef.current?.members ?? [],
            liveWorkspaceRef.current?.agents ?? []
          )
          setTasks((currentTasks) => [mappedTask, ...currentTasks.filter((task) => task.id !== newTask.id)])
          setSelectedTaskId(mappedTask.id)
          setOpenTaskId(mappedTask.id)
          // Add the new raw row so a follow-up Edit pre-fills correctly without
          // waiting for the realtime create event to round-trip.
          if (projectId != null) {
            applyWorkspaceUpdate(projectId, (workspace) => ({
              ...workspace,
              tasks: upsertById(workspace.tasks, createdTask),
            }))
          }
          if (files.length) void handleUploadTaskAttachment(String(createdTask.id), files)
        })
        .catch((error) => {
          setLiveSyncError(umbralErrorMessage(error, "Could not create the live task."))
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

  function handleReviewDecision(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!reviewTask) return
    const formData = new FormData(event.currentTarget)
    // A failure is already surfaced as the sync error; nothing more to do here.
    decideReview(reviewTask.id, String(formData.get("decision") ?? "approve") as ReviewChoice, String(formData.get("note") ?? "")).catch(() => {})
    setDialogMode(null)
    setReviewTaskId(null)
  }

  /// Record a human review decision on a task — from the decision dialog or
  /// the Reviews page's sheet. Resolves once the server has it, and rejects
  /// with the reason when it could not be saved, so a caller can say so.
  async function decideReview(taskId: string, decision: ReviewChoice, rawNote: string): Promise<void> {
    const note = rawNote.trim()
    const next = decision === "approve" ? "done" : decision === "changes" ? "in_progress" : "blocked"

    setTasks((currentTasks) =>
      currentTasks.map((task) =>
        task.id === taskId
          ? {
              ...task,
              status: next,
              updated: "Just now",
              history: [
                `Human review ${decision === "approve" ? "approved" : decision === "changes" ? "requested changes" : "blocked"}${note ? `: ${note}` : "."}`,
                ...task.history,
              ],
            }
          : task
      )
    )
    const reviewTaskIdNumber = liveId(taskId)
    if (usesLiveApi && reviewTaskIdNumber) {
      try {
        // approve/changes are real review DECISIONS: the review endpoint records the
        // review row, transitions the task, and posts the report-back to the agent.
        // "blocked" is a plain status change, not a review — keep the direct update.
        if (decision === "approve" || decision === "changes") {
          await submitTaskReview(
            reviewTaskIdNumber,
            decision === "approve" ? "approved" : "changes_requested",
            note || undefined
          )
        } else {
          await updateTaskflowTask(reviewTaskIdNumber, { status: toLiveStatus(next) })
        }
      } catch (error) {
        const message = umbralErrorMessage(error, "Could not persist the review decision.")
        setLiveSyncError(message)
        throw new Error(message, { cause: error })
      }
    }
  }

  async function handleLogout(to = "/login") {
    // This account's local copy goes with the session.
    if (currentUser) await clearLocalCache(currentUser.id)
    await logoutUser()
    setCurrentUser(null)
    setAuthGateStatus("anonymous")
    navigate(to, { replace: true })
  }

  if (v3Kind === "app") {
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

  return (
    <TaskChipContext.Provider value={openTaskById}>
     <GithubRepoContext.Provider value={activeLiveWorkspace?.project.github_repo ?? null}>
     <ChatDockContext.Provider value={chatDockApi}>
    <SidebarProvider className="h-svh overflow-hidden">
      <AppSidebar
        projects={sidebarProjects}
        activeProjectId={activeProject?.id ?? ""}
        currentUser={currentUser}
        pendingReviews={pendingReviews}
        pendingInvites={pendingInvites}
        designUnread={designUnread}
        myInviteCount={myInviteCount}
        onlineAgents={activeProject?.agentsOnline ?? 0}
        onProjectChange={handleProjectChange}
        onNewProject={() => setDialogMode("new-project")}
        onInviteProject={(projectId) => {
          handleProjectChange(projectId)
          setDialogMode("invite")
        }}
        onArchiveProject={handleArchiveProject}
        onNavigate={(to) => navigate(to)}
        onLogout={() => void handleLogout()}
      />
      <SidebarInset className="h-svh min-w-0 overflow-hidden">
        <header className="sticky top-0 z-50 flex h-14 shrink-0 items-center gap-3 border-b border-border/70 bg-background/95 px-4 backdrop-blur sm:px-6 lg:px-8">
          <SidebarTrigger />
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="hidden min-w-0 items-center gap-2 text-sm text-muted-foreground sm:flex">
              <KanbanSquareIcon className="size-4" />
              <span>TaskFlow</span>
              <span>/</span>
              <span className="truncate font-medium text-foreground">{activeProject?.name ?? "No project"}</span>
            </div>
            <div className="relative ml-auto hidden w-full max-w-80 md:block">
              <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input className="h-9 pl-8" placeholder="Search tasks, agents, activity" />
            </div>
          </div>
          {usesLiveApi ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void loadLiveWorkspace(activeProjectId)}
              disabled={isLiveSyncing}
              title={
                realtimeStatus === "reconnecting"
                  ? "The live feed dropped and is reconnecting. Click to refetch now."
                  : "Live realtime feed"
              }
              className={cn(realtimeStatus === "reconnecting" && "border-amber-300 text-amber-800")}
            >
              {/* A truthful status dot: green when live, amber+pulse while
                  reconnecting, so a dead feed is visible instead of silently stale. */}
              <span
                className={cn(
                  "size-2 rounded-full",
                  isLiveSyncing || realtimeStatus === "connecting"
                    ? "animate-pulse bg-muted-foreground"
                    : realtimeStatus === "reconnecting"
                      ? "animate-pulse bg-amber-500"
                      : "bg-emerald-500"
                )}
              />
              {isLiveSyncing
                ? "Syncing"
                : realtimeStatus === "reconnecting"
                  ? "Reconnecting"
                  : realtimeStatus === "connecting"
                    ? "Connecting"
                    : "Live"}
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={() => void loadLiveWorkspace(activeProjectId)} disabled={isLiveSyncing}>
              <BellIcon />
              Sync
            </Button>
          )}
          {activeProject ? <GithubHeaderButton project={activeProject} /> : null}
          {activeProject ? (
            <Button size="sm" onClick={() => { setComposeSeed(null); setDialogMode("new-task") }}>
              <PlusIcon />
              New Task
            </Button>
          ) : null}
        </header>

        <main className="h-[calc(100svh-3.5rem)] min-h-0 flex-1 overflow-y-auto bg-background">
          <Routes>
            <Route path="/dashboard" element={<Navigate to="/dashboard/board" replace />} />
            <Route
              path="/dashboard/overview"
              element={
                <OverviewPage
                  projectId={activeProject ? liveId(activeProject.id) : null}
                  currentUserId={currentUser?.id ?? null}
                />
              }
            />
            <Route
              path="/dashboard/media"
              element={
                <MediaPage
                  projectId={activeProject ? liveId(activeProject.id) : null}
                  channelName={mediaChannelName}
                  onOpenTask={(taskId) => {
                    navigate("/dashboard/board")
                    setOpenTaskId(String(taskId))
                  }}
                  onOpenChannel={() => navigate("/dashboard/agents")}
                />
              }
            />
            <Route path="/dashboard/board" element={!activeProject ? (
          <NoProjectEmptyState onNewProject={() => setDialogMode("new-project")} syncing={isLiveSyncing} />
        ) : (
          <TaskBoard
            tasks={projectTasks}
            total={projectTaskTotal}
            selectedTaskId={selectedTask?.id ?? null}
            loadingColumns={loadingColumns}
            columnTotals={activeLiveWorkspace?.taskCounts}
            syncError={liveSyncError}
            onOpenTask={onBoardOpenTask}
            onPlaceTask={onBoardPlaceTask}
            onLoadMore={onBoardLoadMore}
            headerActions={boardHeaderActions}
          />
        )} />
            <Route
              path="/dashboard/agents"
              element={
                activeProject ? (
                  <AgentsPage
                    project={activeProject}
                    liveWorkspace={activeLiveWorkspace}
                    currentUser={currentUser}
                    onWorkspaceUpdate={(updater) => {
                      if (activeLiveProjectId) applyWorkspaceUpdate(activeLiveProjectId, updater)
                    }}
                    onRefreshWorkspace={() => loadLiveWorkspace(activeProjectId)}
                    onActive={setChatSurfaceMounted}
                    onComposeTask={composeTaskFromMessage}
                  />
                ) : (
                  <NoProjectEmptyState onNewProject={() => setDialogMode("new-project")} syncing={isLiveSyncing} />
                )
              }
            >
              <Route index element={<AgentsConversationEmpty />} />
              <Route path=":conversationId" element={<AgentsConversationRoute />} />
            </Route>
            <Route
              path="/dashboard/toolbox"
              element={
                activeProject ? (
                  <ToolboxPage projectId={activeProject ? Number(liveId(activeProject.id)) : null} />
                ) : (
                  <NoProjectEmptyState onNewProject={() => setDialogMode("new-project")} syncing={isLiveSyncing} />
                )
              }
            />
            <Route
              path="/dashboard/reviews"
              element={
                activeProject ? (
                  <ReviewsPage
                    tasks={projectTasks.filter((task) => task.status === "review")}
                    allTasks={projectTasks}
                    reviews={reviewFeed}
                    onDecide={decideReview}
                    onOpenTask={(taskId) => {
                      const id = liveId(taskId)
                      if (id) openTaskById(id)
                    }}
                  />
                ) : (
                  <NoProjectEmptyState onNewProject={() => setDialogMode("new-project")} syncing={isLiveSyncing} />
                )
              }
            />
            <Route path="/dashboard/history" element={<Navigate to="/dashboard/activity" replace />} />
            <Route
              path="/dashboard/activity"
              element={
                activeProject ? (
                  <ActivityLogPage
                    title="Activity"
                    events={activityEvents}
                    page={activityPage}
                    totalPages={activityTotalPages}
                    totalCount={activityTotal}
                    tool={activityTool}
                    tools={activityToolOptions}
                    loading={loadingOlder}
                    onPageChange={(next) => void loadActivityPage(next, activityTool)}
                    onToolChange={(next) => void loadActivityPage(1, next)}
                  />
                ) : (
                  <NoProjectEmptyState onNewProject={() => setDialogMode("new-project")} syncing={isLiveSyncing} />
                )
              }
            />
            <Route
              path="/dashboard/invites"
              element={
                activeProject ? (
                  <InvitesPage
                    project={activeProject}
                    members={activeLiveWorkspace?.members ?? []}
                    invites={projectInviteRecords}
                    currentUser={currentUser}
                    onInvite={() => setDialogMode("invite")}
                    onRevoke={async (inviteId) => {
                      const projectId = liveId(activeProject.id)
                      if (!projectId) return
                      const invite = await revokeTaskflowProjectInvite(projectId, Number(inviteId))
                      applyWorkspaceUpdate(projectId, (workspace) => ({ ...workspace, invites: upsertById(workspace.invites, invite) }))
                    }}
                  />
                ) : (
                  <NoProjectEmptyState onNewProject={() => setDialogMode("new-project")} syncing={isLiveSyncing} />
                )
              }
            />
            <Route path="/dashboard/settings" element={<Navigate to="/dashboard/api" replace />} />
            <Route
              path="/dashboard/design"
              element={
                <DesignSurfacePage
                  projectId={activeProject ? Number(liveId(activeProject.id)) : null}
                  // `?? null`, not a bare `activeProject`: the resolver answers
                  // null for an empty list, and the type now says so honestly.
                  // Before, `workspaceProjects[0]` was *typed* Project while
                  // being undefined on an empty array.
                  project={activeProject ?? null}
                  liveWorkspace={activeLiveWorkspace}
                  currentUser={currentUser}
                  onWorkspaceUpdate={(updater) => {
                    if (activeLiveProjectId) applyWorkspaceUpdate(activeLiveProjectId, updater)
                  }}
                  onRefreshWorkspace={() => loadLiveWorkspace(activeProjectId)}
                  onComposeTask={composeTaskFromMessage}
                  // #662: the toolbar's Board button — the board as a dialog,
                  // without leaving the design page.
                  onOpenBoard={() => setBoardDialogOpen(true)}
                />
              }
            />
            <Route
              path="/dashboard/api/new"
              element={
                activeProject ? (
                  <AgentNewPage
                    project={activeProject}
                    workspace={activeLiveWorkspace}
                    currentUser={currentUser}
                    onWorkspaceUpdate={applyWorkspaceUpdate}
                  />
                ) : (
                  <NoProjectEmptyState onNewProject={() => setDialogMode("new-project")} syncing={isLiveSyncing} />
                )
              }
            />
            <Route
              path="/dashboard/api"
              element={
                activeProject ? (
                  <ApiBasePage
                    project={activeProject}
                    workspace={activeLiveWorkspace}
                    currentUser={currentUser}
                    onContract={() => setDialogMode("api-contract")}
                    onUpdateProject={handleUpdateProject}
                    onWorkspaceUpdate={applyWorkspaceUpdate}
                  />
                ) : (
                  <NoProjectEmptyState onNewProject={() => setDialogMode("new-project")} syncing={isLiveSyncing} />
                )
              }
            />
            <Route path="/dashboard/*" element={<Navigate to="/dashboard/board" replace />} />
            <Route path="/account" element={<AccountLayout pendingInvites={myInviteCount} />}>
              <Route index element={<Navigate to="/account/profile" replace />} />
              <Route path="profile" element={<ProfilePage currentUser={currentUser} projects={accountProjects} />} />
              <Route path="settings" element={<SettingsPage projects={accountProjects} />} />
              <Route
                path="invitations"
                element={
                  <InvitationsPage
                    onAccepted={() => {
                      void loadLiveWorkspace(activeProjectId)
                      void refreshMyInviteCount()
                    }}
                    onDeclined={() => void refreshMyInviteCount()}
                  />
                }
              />
              <Route path="security" element={<SecurityPage />} />
              <Route path="*" element={<Navigate to="/account/profile" replace />} />
            </Route>
          </Routes>

          {/* #662: the board dialog. Renders the SAME TaskBoard the board route
              does, so cards, drag-and-drop, filters and pagination behave
              identically; the task sheet it opens stacks on top, because that
              sheet is App's own. */}
          <BoardDialog
            open={boardDialogOpen}
            onOpenChange={setBoardDialogOpen}
            tasks={projectTasks}
            total={projectTaskTotal}
            selectedTaskId={selectedTask?.id ?? null}
            loadingColumns={loadingColumns}
            columnTotals={activeLiveWorkspace?.taskCounts}
            syncError={liveSyncError}
            onOpenTask={onBoardOpenTask}
            onPlaceTask={onBoardPlaceTask}
            onLoadMore={onBoardLoadMore}
            // The task sheet opened from this board is the top layer; Escape
            // closes it first (see the sheet's own Escape handling).
            blockEscape={openTaskResolved != null}
            headerActions={boardDialogHeaderActions}
          />
        </main>
      </SidebarInset>
      {openTaskRef && openTaskRef.kind !== "ready" ? (
        <TaskRefNotice
          state={openTaskRef}
          onClose={() => setOpenTaskId(null)}
          onSwitchProject={(projectId) => {
            // Keep openTaskId set: once the new project's tasks land the
            // resolver flips to "ready" and the sheet opens on its own.
            chooseProject(projectId)
          }}
        />
      ) : null}
      {openTaskRef?.kind === "ready" && openTaskResolved && activeProject ? (
        <TaskDetailSheet
          // Keyed on the task id so opening a DIFFERENT task remounts the
          // subtree. Without it, `MessageAttachments` keeps its `activeIndex`
          // while its `attachments` prop is swapped underneath — so a TASK#n
          // chip clicked inside an open preview silently retargets the preview
          // at the new task's attachment at that index, or unmounts it when the
          // new task has none. Either way the reader loses the document they
          // were reading, which is the failure 32da9af exists to prevent.
          key={openTaskResolved.id}
          task={openTaskResolved}
          offBoard={openTaskOffBoard}
          project={activeProject}
          projectTasks={projectTasks}
          // #56: the sheet reads the workspace with THIS task's task-scoped detail
          // overlaid, so its "No X yet" states reflect the whole task, not a
          // capped project-wide page.
          liveWorkspace={sheetWorkspace}
          onClose={() => setOpenTaskId(null)}
          onEdit={() => {
            const row = activeLiveWorkspace?.tasks.find((task) => String(task.id) === openTaskResolved.id)
            if (!row) return
            const editMembers = activeLiveWorkspace?.members ?? []
            setNewTaskOwner(
              row.assigned_user != null
                ? {
                    id: row.assigned_user,
                    label:
                      editMembers.find((member) => member.user === row.assigned_user)?.display_name ??
                      `User #${row.assigned_user}`,
                  }
                : null
            )
            setNewTaskOperator(
              row.operator_user != null
                ? `user:${row.operator_user}`
                : row.operator_agent_id != null
                  ? `agent:${row.operator_agent_id}`
                  : ""
            )
            setNewTaskDue(row.due_at ? isoToDatetimeLocalInput(row.due_at) : "")
            setEditTaskId(openTaskResolved.id)
            setDialogMode("edit-task")
          }}
          onDelete={() => handleDeleteTask(openTaskResolved.id)}
          onMove={(status) => moveTask(openTaskResolved.id, status)}
          onOpenTask={(taskId) => openTaskDetails(taskId)}
          onOpenReview={() => {
            setReviewTaskId(openTaskResolved.id)
            setDialogMode("review-decision")
          }}
          onOpenMessage={() => navigate("/dashboard/agents")}
          onStartSession={handleStartTaskSession}
          onPauseSession={handlePauseTaskSession}
          onStopSession={handleStopTaskSession}
          onUploadAttachment={(files) => void handleUploadTaskAttachment(openTaskResolved.id, files)}
          onAddComment={async (body) => {
            const projectId = liveId(activeProject.id)
            const taskId = liveId(openTaskResolved.id)
            if (projectId === null || taskId === null) {
              throw new Error("Save this project before commenting on its tasks.")
            }
            await recordTaskSessionActivity(projectId, taskId, "commented", body)
          }}
        />
      ) : null}
      <TaskSessionDock
        tasks={projectTasks}
        liveWorkspace={activeLiveWorkspace}
        // #663: the launcher below occupies the same corner while it shows.
        stackedAbove={showChatLauncher}
        besideDock={Boolean(activeProject) && dockOpen}
        onOpenTask={onBoardOpenTask}
        onStartSession={handleStartTaskSession}
        onPauseSession={handlePauseTaskSession}
        onStopSession={handleStopTaskSession}
      />
      <WorkspaceDialog
        key={dialogMode === "new-task" && composeSeed ? `new-task-${composeSeed.nonce}` : (dialogMode ?? "closed")}
        mode={dialogMode}
        activeProject={activeProject}
        reviewTask={reviewTask}
        editTask={
          dialogMode === "new-task"
            ? composeSeed
              ? {
                  title: composeSeed.title,
                  status: "not_started" as ColumnId,
                  priority: "high" as Priority,
                  estimate: "",
                  description: composeSeed.description,
                  notes: "",
                  review: "",
                }
              : undefined
            : editTaskSeed
        }
        members={activeLiveWorkspace?.members ?? []}
        agents={activeLiveWorkspace?.agents ?? []}
        taskOwner={newTaskOwner}
        onTaskOwnerChange={setNewTaskOwner}
        taskOperator={newTaskOperator}
        onTaskOperatorChange={setNewTaskOperator}
        taskDue={newTaskDue}
        onTaskDueChange={setNewTaskDue}
        onClose={() => {
          setDialogMode(null)
          setReviewTaskId(null)
          setEditTaskId(null)
        }}
        onEditProject={() => setDialogMode("edit-project")}
        onCreateTask={handleCreateTask}
        onCreateProject={handleCreateProject}
        onUpdateProject={handleUpdateProject}
        onDeleteProject={handleDeleteProject}
        onCreateInvite={handleCreateInvite}
        onReviewDecision={handleReviewDecision}
      />
      {/* #55: chat lives over the page, not on a route of its own — the whole
          point is not losing your place on the board to send one message. */}
      {activeProject && dockOpen ? (
        <ChatDock
          project={activeProject}
          liveWorkspace={activeLiveWorkspace}
          currentUser={currentUser}
          onWorkspaceUpdate={(updater) => {
            if (activeLiveProjectId) applyWorkspaceUpdate(activeLiveProjectId, updater)
          }}
          onRefreshWorkspace={() => loadLiveWorkspace(activeProjectId)}
          chatId={dockChatId}
          onChangeChat={setDockChatId}
          onComposeTask={composeTaskFromMessage}
          onClose={() => setDockOpen(false)}
        />
      ) : null}
      {/* No launcher on the Agents page: it already IS the chat, so a floating
          button to open a smaller copy of it is just clutter. Keyed on the same
          signals the `chat` gate reads — the mount is the honest one, the path
          check covers the frame before it mounts. This click is also what loads
          the chat slice now, so the button is the dock's own fetch trigger. */}
      {showChatLauncher ? (
        <button
          type="button"
          className="fixed bottom-4 right-4 z-[60] flex cursor-pointer items-center gap-1.5 rounded-3xl bg-primary px-3 py-3.5 text-sm font-medium text-primary-foreground shadow-lg transition hover:opacity-90"
          onClick={() => setDockOpen(true)}
          title="Open chat"
        >
          <MessageSquareIcon className="size-4" />
          Chat
        </button>
      ) : null}
    </SidebarProvider>
     </ChatDockContext.Provider>
     </GithubRepoContext.Provider>
    </TaskChipContext.Provider>
  )
}


export default App
