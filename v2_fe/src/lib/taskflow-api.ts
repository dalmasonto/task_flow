import { Umbral, UmbralError } from "@/api/client"
import type {
  TaskflowTaskStatus,
  TaskflowAgent,
  TaskflowAgentChannel,
  TaskflowAgentChannelMember,
  TaskflowAgentCredential,
  TaskflowAgentMessage,
  TaskflowAgentPrompt,
  TaskflowAgentSession,
  TaskflowAgentTerminalFrame,
  TaskflowChannelReadCursor,
  TaskflowMessageAttachment,
  TaskflowProject,
  TaskflowProjectApiEndpoint,
  TaskflowProjectInvite,
  TaskflowProjectMember,
  TaskflowProjectUpdate,
  TaskflowTask,
  TaskflowTaskActivity,
  TaskflowTaskCreate,
  TaskflowTaskAttachment,
  TaskflowTaskRelation,
  TaskflowTaskRelationCreate,
  TaskflowTaskReview,
  TaskflowTaskSession,
  TaskflowTaskUpdate,
  TaskflowUserSettings,
  TaskflowUserSettingsTheme,
  TaskflowWorkflow,
} from "@/api/client"
import { API_BASE_URL, getStoredToken, readJson } from "@/lib/auth-api"
import { normalizeInstructions, type InstructionsBlock } from "@/lib/agent-instructions"
import { BOARD_COLUMN_IDS, columnStatuses, type BoardColumnId } from "@/lib/board-columns"
import type { ChannelAttachmentRow } from "@/lib/chat-files"
import { fetchAllReferencePages } from "@/lib/reference-pages"
import type { ChatMessage } from "@/lib/message-store"

export const taskflowTables = {
  projects: "taskflow_project",
  members: "taskflow_project_member",
  invites: "taskflow_project_invite",
  apiEndpoints: "taskflow_project_api_endpoint",
  tasks: "taskflow_task",
  taskRelations: "taskflow_task_relation",
  taskActivity: "taskflow_task_activity",
  taskSessions: "taskflow_task_session",
  taskAttachments: "taskflow_task_attachment",
  agents: "taskflow_agent",
  agentCredentials: "taskflow_agent_credential",
  agentSessions: "taskflow_agent_session",
  agentChannels: "taskflow_agent_channel",
  agentChannelMembers: "taskflow_agent_channel_member",
  agentMessages: "taskflow_agent_message",
  messageAttachments: "taskflow_message_attachment",
  terminalFrames: "taskflow_agent_terminal_frame",
  channelReadCursors: "taskflow_channel_read_cursor",
  taskReviews: "taskflow_task_review",
  agentPrompts: "taskflow_agent_prompt",
  // Design Surface rows live in their own tables and ride their own groups;
  // the design page listens for these three directly.
  designFiles: "design_file",
  designComments: "design_comment",
  designLayout: "design_layout",
} as const

/// Group suffixes are a contract with backend/src/realtime.rs — short labels,
/// not table names. A mismatch fails silently: the subscription opens and
/// simply never fires.
const realtimeGroupSuffixes = {
  [taskflowTables.members]: "project_members",
  [taskflowTables.invites]: "project_invites",
  [taskflowTables.apiEndpoints]: "api_endpoints",
  [taskflowTables.tasks]: "tasks",
  [taskflowTables.taskRelations]: "task_relations",
  [taskflowTables.taskActivity]: "task_activity",
  [taskflowTables.taskSessions]: "task_sessions",
  [taskflowTables.agents]: "agents",
  [taskflowTables.agentCredentials]: "agent_credentials",
  [taskflowTables.agentSessions]: "agent_sessions",
  [taskflowTables.agentChannels]: "channels",
  [taskflowTables.agentChannelMembers]: "channel_members",
  [taskflowTables.agentMessages]: "messages",
  [taskflowTables.messageAttachments]: "message_attachments",
  [taskflowTables.terminalFrames]: "terminal_frames",
  [taskflowTables.channelReadCursors]: "read_cursors",
  [taskflowTables.taskReviews]: "task_reviews",
  [taskflowTables.agentPrompts]: "prompts",
  [taskflowTables.designFiles]: "design_files",
  [taskflowTables.designComments]: "design_comments",
  [taskflowTables.designLayout]: "design_layout",
} as const satisfies Record<Exclude<RealtimeTableName, typeof taskflowTables.projects>, string>

export const taskflowGroups = {
  projects: "taskflow:projects",
  presence: (projectId: number | string) => `project:${projectId}:presence`,
  forTable: (table: keyof typeof realtimeGroupSuffixes, projectId: number | string) =>
    `project:${projectId}:${realtimeGroupSuffixes[table]}`,
} as const

export const taskflowApi = new Umbral(API_BASE_URL, {
  credentials: "include",
  realtimePath: "/realtime",
  getAuthHeaders: () => {
    const token = getStoredToken()
    const headers: Record<string, string> = {}
    if (token) headers.Authorization = `Bearer ${token}`
    return headers
  },
})

export type TaskflowWorkspace = {
  project: TaskflowProject
  members: TaskflowProjectMember[]
  invites: TaskflowProjectInvite[]
  apiEndpoints: TaskflowProjectApiEndpoint[]
  tasks: TaskflowTask[]
  taskRelations: TaskflowTaskRelation[]
  /// #56: total rows per board column, from the paginated envelope's `count`.
  /// The board needs it to know whether another page exists — `loaded < count`.
  taskCounts: Record<BoardColumnId, number>
  /// Total rows per flat status (the v3 board's columns), when the board
  /// slice loaded per status. Absent on older snapshots.
  statusCounts?: Partial<Record<TaskflowTaskStatus, number>>
  taskActivity: TaskflowTaskActivity[]
  taskSessions: TaskflowTaskSession[]
  taskAttachments: TaskflowTaskAttachment[]
  agents: TaskflowAgent[]
  agentCredentials: TaskflowAgentCredential[]
  agentSessions: TaskflowAgentSession[]
  agentChannels: TaskflowAgentChannel[]
  agentChannelMembers: TaskflowAgentChannelMember[]
  /// Whether `agentChannels` is the SERVER'S answer for this project, rather than
  /// the empty array the core workspace starts it at.
  ///
  /// The two states are not the same fact, and this repo has been bitten by
  /// treating them as one before: `mapLiveChannelChats` synthesises a project
  /// room when the list is EMPTY, so a surface that acts on that list before the
  /// slice lands is acting on a room that does not exist. It is a rendering
  /// question — "which conversation am I in" must not be answered from a
  /// placeholder — which is why the flag travels with the workspace rather than
  /// being inferred from `length`.
  agentChannelsLoaded: boolean
  /// Whether the last COMPLETED read of `agentChannels` FAILED.
  ///
  /// `agentChannelsLoaded: false` covers two states that need different
  /// surfaces — "not asked yet" and "asked and failed" — and they are not
  /// interchangeable: a surface that cannot tell them apart draws an honest
  /// spinner that nothing will ever end, because once the slice retry budget is
  /// spent (App.tsx's `MAX_SLICE_RETRIES`) nothing re-asks. This flag is that
  /// difference, and it is what lets a surface say so and offer a way out.
  ///
  /// The code that catches the failure sets it; only a loader ANSWERING clears
  /// it. An in-flight retry therefore leaves it set and it keeps reporting the
  /// last completed attempt, which is what it claims to be.
  agentChannelsFailed: boolean
  agentMessages: ChatMessage[]
  messageAttachments: TaskflowMessageAttachment[]
  terminalFrames: TaskflowAgentTerminalFrame[]
  channelReadCursors: TaskflowChannelReadCursor[]
  taskReviews: TaskflowTaskReview[]
  agentPrompts: TaskflowAgentPrompt[]
}

export type TaskflowProjectSummary = {
  projects: TaskflowProject[]
  members: TaskflowProjectMember[]
  agents: TaskflowAgent[]
  // #56: NO agent sessions here. The summary runs on EVERY dashboard route (it
  // is the sidebar's data source), and the sessions list is presence detail that
  // only the API-Base page and the task sheet render. Sidebar online counts fall
  // back to the agent roster's own heartbeat (isAgentOnline), which the summary
  // already loads — see mapLiveProjects. Sessions load as a slice on their surface.
  // Per-project counts (keyed by project id) for the always-visible sidebar —
  // cheap page_size=1 count queries, not the full task rows.
  taskCounts: Record<number, number>
  // Pending-review count (stored status partial_done) per project, for the
  // sidebar's Reviews badge — honest on every page without loading the board.
  reviewCounts: Record<number, number>
}

export type TaskflowRealtimeAction = "created" | "updated" | "deleted"

type RealtimeTableName =
  | typeof taskflowTables.projects
  | typeof taskflowTables.members
  | typeof taskflowTables.invites
  | typeof taskflowTables.apiEndpoints
  | typeof taskflowTables.tasks
  | typeof taskflowTables.taskRelations
  | typeof taskflowTables.taskActivity
  | typeof taskflowTables.taskSessions
  | typeof taskflowTables.agents
  | typeof taskflowTables.agentCredentials
  | typeof taskflowTables.agentSessions
  | typeof taskflowTables.agentChannels
  | typeof taskflowTables.agentChannelMembers
  | typeof taskflowTables.agentMessages
  | typeof taskflowTables.messageAttachments
  | typeof taskflowTables.terminalFrames
  | typeof taskflowTables.channelReadCursors
  | typeof taskflowTables.taskReviews
  | typeof taskflowTables.agentPrompts
  | typeof taskflowTables.designFiles
  | typeof taskflowTables.designComments
  | typeof taskflowTables.designLayout

export type TaskflowRealtimeEvent = {
  table: RealtimeTableName
  action: TaskflowRealtimeAction
  row: Record<string, unknown>
}

const projectScopedRealtimeTables = [
  taskflowTables.members,
  taskflowTables.invites,
  taskflowTables.apiEndpoints,
  taskflowTables.tasks,
  taskflowTables.taskRelations,
  taskflowTables.taskActivity,
  taskflowTables.taskSessions,
  taskflowTables.agents,
  taskflowTables.agentCredentials,
  taskflowTables.agentSessions,
  taskflowTables.agentChannels,
  taskflowTables.agentChannelMembers,
  taskflowTables.agentMessages,
  taskflowTables.messageAttachments,
  taskflowTables.terminalFrames,
  taskflowTables.channelReadCursors,
  taskflowTables.taskReviews,
  taskflowTables.agentPrompts,
  // Design surface: carried on the ONE app-level stream so the design page does
  // not open a second EventSource (which would wedge realtime app-wide — see
  // ProfilePage.tsx). App.tsx forwards these to the design-realtime bus; there
  // is no `fetchAndApplyRealtimeEvent` case for them (consumers read only the
  // table, no row refetch).
  taskflowTables.designFiles,
  taskflowTables.designComments,
  taskflowTables.designLayout,
] satisfies RealtimeTableName[]

/// Tables whose events carry the whole row (projected in backend/src/realtime.rs)
/// and therefore need no refetch. Everything else is id-only.
///
/// MUST match the `.fields(...)` list on the backend: a table projected there but
/// missing here silently costs a REST round-trip per event — which for
/// agentSessions meant one request per streamed terminal frame, indistinguishable
/// from the UI polling.
///
/// The four CHAT tables are deliberately absent, and adding one back is a
/// privacy bug, not a performance win. Chat events route to a project-wide group
/// while the rows themselves are channel-scoped, so anything projected there is
/// broadcast to people who cannot read the channel. They are id-only on the
/// backend for that reason; we refetch and let REST decide. See
/// `backend/tests/realtime_dm_privacy.rs`.
export const realtimeTablesWithInlineRows = [
  taskflowTables.terminalFrames,
  taskflowTables.agentSessions,
  // #1576: every heartbeat saves the agent row; id-only, each one was a
  // GET /taskflow_agent/{id} from every open tab.
  taskflowTables.agents,
  taskflowTables.agentPrompts,
  taskflowTables.taskActivity,
] as const satisfies readonly RealtimeTableName[]

export function realtimeEventHasInlineRow(table: RealtimeTableName): boolean {
  return (realtimeTablesWithInlineRows as readonly string[]).includes(table)
}

/// Was a refetch refused because the caller cannot see that row?
///
/// Chat events are delivered to the whole project room, but the rows behind them
/// are channel-scoped, so a member who is not on a DM's roster is told "row N
/// changed" and then denied the row. That is the access control working, not a
/// sync failure, and it happens every time anyone else exchanges a message —
/// surfacing it would keep an error banner permanently lit.
///
/// A scope-filtered row is absent from the queryset, so `retrieve` answers 404;
/// 403 covers a gate that refuses earlier. 401 is deliberately NOT included: an
/// expired session must still surface, or the UI looks connected while silently
/// receiving nothing.
export function isScopeDenial(error: unknown): boolean {
  return error instanceof UmbralError && (error.status === 404 || error.status === 403)
}

// --- realtime stream -------------------------------------------------------
//
// We open the SSE connection ourselves instead of using the runtime's
// `subscribe()`. EventSource DOES reconnect on its own, but only when the socket
// drops: per spec it fails PERMANENTLY when the server answers with an HTTP
// error, which is exactly what a dev-server restart looks like through the vite
// proxy (502). The runtime never handles `onerror`, so that failure is silent and
// terminal — the page looks connected and simply stops receiving anything until a
// reload. Owning the connection lets us see the error and back off properly.

/// Reverse of `realtimeGroupSuffixes`: the wire carries a channel, not a table.
const realtimeTableForSuffix: Record<string, RealtimeTableName> = Object.fromEntries(
  Object.entries(realtimeGroupSuffixes).map(([table, suffix]) => [suffix, table as RealtimeTableName])
)

/// `project:{id}:{suffix}` → table, plus the unscoped projects channel.
function realtimeTableForChannel(channel: string): RealtimeTableName | null {
  if (channel === taskflowGroups.projects) return taskflowTables.projects
  const suffix = channel.slice(channel.lastIndexOf(":") + 1)
  return realtimeTableForSuffix[suffix] ?? null
}

/// Backoff schedule: retry fast once (a proxy blip or a quick restart is usually
/// over in under a second), then double — 1, 2, 4, 8, 16, capped at 30s. Full
/// jitter spreads reconnects so many tabs don't stampede a backend that has just
/// come back.
const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 30_000
/// How long a connection must last before it counts as healthy enough to reset
/// the backoff.
const HEALTHY_CONNECTION_MS = 10_000

function reconnectDelay(attempt: number): number {
  const ceiling = Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS)
  return Math.round(ceiling / 2 + Math.random() * (ceiling / 2))
}

/// The live feed's health, for a visible indicator. `connecting` is the first
/// open before any event; `live` is an open stream; `reconnecting` is a dropped
/// stream that is backing off and retrying. Without surfacing this, a dead feed
/// looks identical to a quiet one — the page seems connected while it isn't.
export type RealtimeStatus = "connecting" | "live" | "reconnecting"

export type RealtimeStreamOptions = {
  groups: readonly string[]
  onEvent: (event: TaskflowRealtimeEvent) => void
  /// Called after the stream comes back from a drop. Events that happened while
  /// we were disconnected are gone, so the caller must refetch to catch up —
  /// reconnecting alone would leave the UI silently stale.
  onReconnect?: () => void
  /// Called on every health transition so the UI can show a "reconnecting…"
  /// hint instead of silently freezing.
  onStatusChange?: (status: RealtimeStatus) => void
  /// Server-sent events that aren't row changes (#5988 `typing`), by name.
  onCustom?: (action: string, data: unknown, channel: string) => void
  /// Row changes on a group with no table here (the batch's id-only groups),
  /// and #1576 any row change on ANOTHER project's group.
  onOtherGroup?: (channel: string, action: TaskflowRealtimeAction, row: unknown) => void
  /// #1576: the open project. A `project:{id}:…` event for any other id is not
  /// this workspace's row: it goes to `onOtherGroup`, never to `onEvent`.
  primaryProject?: number | null
}

/// Open one SSE connection for every group and keep it alive. Returns a closer.
/// #43: a high-entropy one-time ticket for the realtime SSE handshake — 32 bytes
/// of CSPRNG randomness, hex-encoded (URL- and header-safe). Client-generated
/// like a message `client_nonce`; the server stores only its hash.
function randomTicket(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

/// How long to wait for the mint POST before giving up. A backend that accepts
/// the socket but never responds would otherwise hang `connect()` forever — no
/// EventSource, no error, no retry — so the live feed dies silently. On timeout
/// we abort and fall back to `?access_token=`, keeping the reconnect loop alive.
const MINT_TIMEOUT_MS = 8_000

/// Mint an SSE ticket bound to the caller. POSTs a fresh random value (authed by
/// the bearer token) and returns that value to present on connect. Throws if the
/// endpoint is unavailable OR the caller's `signal` aborts (timeout/teardown), so
/// the caller can fall back to `?access_token=` or stop cleanly.
async function mintRealtimeTicket(signal: AbortSignal): Promise<string> {
  const ticket = randomTicket()
  const token = getStoredToken()
  const response = await fetch(`${API_BASE_URL}/api/taskflow/realtime/ticket`, {
    method: "POST",
    credentials: "include",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ ticket }),
    signal,
  })
  if (!response.ok) throw new Error(`Could not mint a realtime ticket (${response.status}).`)
  return ticket
}

export function openTaskflowRealtimeStream(options: RealtimeStreamOptions): () => void {
  const groups = [...options.groups].filter(Boolean)
  if (!groups.length || typeof EventSource === "undefined") return () => {}

  const groupsParam = encodeURIComponent(groups.join(","))
  let source: EventSource | null = null
  let retryTimer: number | undefined
  /// The in-flight mint's aborter, so teardown can cancel a pending POST instead
  /// of leaking it. Reassigned each connect; connects never overlap (a retry is
  /// only scheduled from a failed source's onerror), so no in-flight is orphaned.
  let mintAbort: AbortController | null = null
  let attempt = 0
  let everConnected = false
  let closed = false
  /// When the current connection opened, so a connection that dies immediately
  /// is not mistaken for a healthy one.
  let openedAt = 0

  const connect = async () => {
    if (closed) return
    // #43: EventSource can't send an Authorization header, so mint a fresh
    // one-time ticket and pass it as `?ticket=` — a backend middleware promotes
    // it to a header the realtime resolver validates + consumes. The durable
    // token never rides in the URL. If minting fails (e.g. an older backend
    // without the endpoint), fall back to the #41 `?access_token=` path so
    // realtime still works. A fresh ticket is minted on every (re)connect.
    let auth = ""
    mintAbort = new AbortController()
    const mintTimeout = window.setTimeout(() => mintAbort?.abort(), MINT_TIMEOUT_MS)
    try {
      const ticket = await mintRealtimeTicket(mintAbort.signal)
      auth = `&ticket=${encodeURIComponent(ticket)}`
    } catch {
      const token = getStoredToken()
      if (token) auth = `&access_token=${encodeURIComponent(token)}`
    } finally {
      window.clearTimeout(mintTimeout)
    }
    if (closed) return
    const url = `${API_BASE_URL}/realtime/sse?groups=${groupsParam}${auth}`
    const es = new EventSource(url, { withCredentials: true })
    source = es

    es.onopen = () => {
      openedAt = Date.now()
      // Only a RE-open needs a catch-up refetch; the first open is already
      // paired with the caller's initial load.
      if (everConnected) options.onReconnect?.()
      everConnected = true
      options.onStatusChange?.("live")
    }

    es.addEventListener("u", (event) => {
      let envelope: { c?: string; e?: string; d?: unknown }
      try {
        envelope = JSON.parse((event as MessageEvent<string>).data)
      } catch {
        return
      }
      const { c: channel, e: action, d: row } = envelope
      if (!channel || !action) return
      if (action !== "created" && action !== "updated" && action !== "deleted") {
        options.onCustom?.(action, row, channel)
        return
      }
      const scoped = /^project:(\d+):/.exec(channel)
      if (scoped && Number(scoped[1]) !== (options.primaryProject ?? null)) {
        options.onOtherGroup?.(channel, action, row)
        return
      }
      const table = realtimeTableForChannel(channel)
      if (!table) {
        options.onOtherGroup?.(channel, action, row)
        return
      }
      options.onEvent({ table, action, row: row as Record<string, unknown> })
    })

    es.onerror = () => {
      // Do NOT trust the browser to retry: on an HTTP error it has already given
      // up for good. Close and schedule our own attempt.
      es.close()
      if (closed || source !== es) return
      source = null
      // Reset the backoff only for a connection that actually SURVIVED a while.
      // Resetting on open (the obvious place) means a stream that opens and
      // immediately fails — a 500 on the endpoint, say — retries at the base
      // delay forever, and every reconnect drags a full workspace refetch with
      // it. That is a hot loop wearing a backoff's clothes.
      if (openedAt && Date.now() - openedAt >= HEALTHY_CONNECTION_MS) attempt = 0
      openedAt = 0
      options.onStatusChange?.("reconnecting")
      retryTimer = window.setTimeout(connect, reconnectDelay(attempt))
      attempt += 1
    }
  }

  options.onStatusChange?.("connecting")
  connect()

  return () => {
    closed = true
    if (retryTimer !== undefined) window.clearTimeout(retryTimer)
    mintAbort?.abort()
    source?.close()
    source = null
  }
}

/// Every group the app needs for one project, plus the global projects channel.
export function taskflowRealtimeGroups(projectId: number | null): string[] {
  const groups: string[] = [taskflowGroups.projects]
  if (projectId != null) {
    for (const table of projectScopedRealtimeTables) {
      groups.push(taskflowGroups.forTable(table, projectId))
    }
  }
  return groups
}

/// #706: every project's `{tasks, reviews}` totals in ONE request — what the
/// sidebar badges read. Backed by `GET /api/taskflow/projects/counts`, one
/// grouped count scoped to the caller's projects (a project they cannot see is
/// absent, never zeroed).
export async function fetchProjectCounts(): Promise<Record<number, { tasks: number; reviews: number }>> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/projects/counts`, {
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) {
    throw new Error(await readErrorDetail(response, `Could not load the project counts (${response.status}).`))
  }
  const body = (await response.json()) as { counts?: Record<string, { tasks: number; reviews: number }> }
  const out: Record<number, { tasks: number; reviews: number }> = {}
  for (const [id, value] of Object.entries(body.counts ?? {})) {
    out[Number(id)] = value
  }
  return out
}

export async function fetchTaskflowProjectSummary(): Promise<TaskflowProjectSummary> {
  // #56: no all-project task rows here — the board loads the active project's
  // columns (fetchTaskflowWorkspace), so pulling every project's tasks (~152 KB,
  // and capped at 100 anyway) just to seed a sidebar count was pure waste.
  // #56: no agent sessions — presence detail loads on its own surface. The agent
  // ROSTER stays (small, and the sidebar's online counts read its heartbeat).
  const [projects, members, agents] = await Promise.all([
    taskflowApi.from(taskflowTables.projects).orderBy("name", "id").param("page_size", REFERENCE_PAGE_SIZE).list(),
    taskflowApi.from(taskflowTables.members).orderBy("project", "display_name").param("page_size", REFERENCE_PAGE_SIZE).list(),
    taskflowApi.from(taskflowTables.agents).orderBy("project", "display_name").param("page_size", REFERENCE_PAGE_SIZE).list(),
  ])

  // #706: the sidebar shows a per-project task count AND a Reviews badge. This
  // used to be two `page_size=1` count queries PER PROJECT — 30 requests on a
  // 15-project account, all fired at once on every load. A HAR showed what that
  // costs when the server hiccups: every one of them waiting ~3.1s, because the
  // fan-out multiplies whatever the slowest request costs by its width.
  //
  // One endpoint answers all of them from a single grouped count, scoped to the
  // caller's projects. A project with no tasks is absent rather than zero, so
  // the client defaults it here.
  // A failed counts call must not take the dashboard down with it: the badges
  // are a convenience, the project list and the active project are not. Zero is
  // the honest fallback for "unknown" on a badge, and the next summary load
  // corrects it.
  const counts = await fetchProjectCounts().catch(() => ({} as Awaited<ReturnType<typeof fetchProjectCounts>>))

  return {
    projects: projects.results,
    members: members.results,
    agents: agents.results,
    taskCounts: Object.fromEntries(
      projects.results.map((project) => [project.id, counts[project.id]?.tasks ?? 0])
    ) as Record<number, number>,
    reviewCounts: Object.fromEntries(
      projects.results.map((project) => [project.id, counts[project.id]?.reviews ?? 0])
    ) as Record<number, number>,
  }
}

/// #56: one page of ONE board column.
///
/// `status__in` is the raw-param escape hatch: a column is not always a single
/// stored status (`review` is the board's name for `partial_done`), so the
/// column id cannot be handed to the API directly — see lib/board-columns.
/// #56: reference lists — rosters, channels, endpoints — are read whole by the
/// surfaces that use them, so they take ONE page sized to that use rather than a
/// default 25 that would silently hide the rest. 100 is umbral's ceiling
/// (`PageNumberPagination::new(25)` in backend/src/main.rs sets
/// `max_page_size = page_size * 4`), which is why it cannot simply be raised.
///
/// A ceiling is not a target: `fetchReferenceList` below walks past this page
/// until the list is complete, because reading page 1 and calling it the list
/// showed a prefix of every roster, room list and settings list over 100 rows —
/// in production, the case this work exists for. The page size stays at the
/// ceiling so the walk costs one request per 100 rows and none for a list that
/// fits.
const REFERENCE_PAGE_SIZE = 100

/// One reference list, walked to completion (see lib/reference-pages).
///
/// `build` must return a FRESH query for each page: the client's builder mutates
/// the query it is called on, so a shared query would carry page 1's `page` param
/// into every later request and re-fetch the same page forever.
async function fetchReferenceList<T>(
  label: string,
  build: (page: number) => Promise<{ results: T[]; count: number }>
): Promise<T[]> {
  return fetchAllReferencePages(build, label)
}

/// One page of a paginated surface, as the SERVER paged it.
///
/// The paged surfaces (board columns, chat pages, the activity feed) send no
/// `page_size` at all: the backend's paginator (`PageNumberPagination::new(25)`
/// in backend/src/main.rs) decides, and every piece of page math on this side —
/// pager counts, "load more" labels, windows — reads the envelope's
/// `page_size` / `total_pages` instead of a frontend constant. Two constants
/// (40 here, 25 there) once disagreed about the activity feed's page count;
/// carrying the server's own numbers makes that drift impossible.
export type ServerPage<T> = {
  rows: T[]
  count: number
  /// Rows per page, as the server actually paged this response.
  pageSize: number
  /// Total pages at that size, straight from the envelope.
  totalPages: number
}

export async function fetchBoardColumn(
  projectId: number,
  column: BoardColumnId,
  page = 1
): Promise<ServerPage<TaskflowTask>> {
  const res = await taskflowApi
    .from(taskflowTables.tasks)
    .filter({ project: projectId })
    .param("status__in", columnStatuses(column).join(","))
    // Newest first, so a task created now lands at the top of page 1 rather than
    // on some page the user has not scrolled to.
    .orderBy("-id")
    .param("page", page)
    .list()
  return { rows: res.results, count: res.count, pageSize: res.page_size, totalPages: res.total_pages }
}

/// #56: one page of ONE channel's messages, newest first.
///
/// Scrolling to the top of a thread asks for the next page. Filtering by channel
/// (not project) is what makes "older in THIS conversation" meaningful — a
/// project-wide page would interleave other channels and exhaust itself long
/// before this thread ran out.
///
/// There is deliberately no `is_design` narrowing to opt into. The design
/// conversation lives in its own room now, so the CHANNEL is the filter, and a
/// `is_design = true` clause here would be worse than redundant: it would drop
/// every message that is legitimately in the design room while its own flag
/// disagreed — the flag is derived from the destination, so a row written before
/// that derivation existed (or by an older writer) can sit in the room with
/// `is_design = false`, and it is still a design message by virtue of where it is.
export async function fetchChannelMessages(channelId: number, page = 1): Promise<ServerPage<TaskflowAgentMessage>> {
  const res = await taskflowApi
    .from(taskflowTables.agentMessages)
    // #1132: the feed pages on in_channel, so thread-only replies never eat a page.
    .filter({ channel: channelId, in_channel: true })
    .orderBy("-created_at", "-id")
    .param("page", page)
    .list()
  return { rows: res.results, count: res.count, pageSize: res.page_size, totalPages: res.total_pages }
}

/// #56: every distinct `action` in a project's activity feed.
///
/// The tool filter is applied server-side, so the rows it returns depend on the
/// filter — a dropdown derived from those rows narrows to its own selection and
/// shifts as you page. Options must come from a source the filter does not
/// affect. Fetched once per project.
export async function fetchActivityActions(projectId: number): Promise<string[]> {
  const res = await fetch(`${API_BASE_URL}/api/taskflow/projects/${projectId}/activity/actions`, {
    credentials: "include",
    headers: { ...(getStoredToken() ? { Authorization: `Bearer ${getStoredToken()}` } : {}) },
  })
  if (!res.ok) throw new Error(`Could not load activity tools (${res.status})`)
  const body = await readJson<{ actions?: string[] }>(res)
  return Array.isArray(body.actions) ? body.actions : []
}

/// #56: the CORE workspace — what a board needs and nothing else.
///
/// This used to fetch all ~20 tables at once, so opening the board downloaded
/// every chat message, prompt, terminal frame and 1000 activity rows that the
/// board never renders (~1.2 MB of the 1.31 MB total). The heavy slices now load
/// on demand via fetchWorkspaceChat / fetchWorkspaceActivity, and start empty
/// here so every existing consumer keeps reading the same shape.
/// A workspace with nothing loaded yet: the shape surfaces expect, for a
/// project known only by its row (the local cache fills it in, lib/local-cache).
export function emptyWorkspaceFor(project: TaskflowProject): TaskflowWorkspace {
  return {
    project,
    tasks: [],
    taskCounts: EMPTY_TASK_COUNTS,
    members: [],
    invites: [],
    taskSessions: [],
    agents: [],
    agentSessions: [],
    apiEndpoints: [],
    agentCredentials: [],
    taskReviews: [],
    taskRelations: [],
    taskAttachments: [],
    taskActivity: [],
    agentChannels: [],
    agentChannelsLoaded: false,
    agentChannelsFailed: false,
    agentChannelMembers: [],
    agentMessages: [],
    messageAttachments: [],
    terminalFrames: [],
    channelReadCursors: [],
    agentPrompts: [],
  }
}

export async function fetchTaskflowWorkspace(projectId: number): Promise<TaskflowWorkspace> {
  // #56: the CORE workspace loads only what is needed on EVERY dashboard route,
  // regardless of which page component is mounted: the project, its member roster,
  // its agent roster, invites (the always-visible sidebar pending-invites badge)
  // and task sessions (the global running-timer dock, persistent across pages).
  //
  // NOT here anymore, because react-router mounts one page at a time and these
  // are page-specific — they load as slices when their surface is up:
  //   - board task columns  -> fetchWorkspaceBoard (board/reviews/open task)
  //   - agent SESSIONS       -> fetchWorkspacePresence (API-Base page / task sheet)
  //   - chat channels        -> fetchWorkspaceChannels (the design rail)
  // plus the existing slices (chat, terminal, settings, reviews, task detail,
  // activity). See the slice loaders below and lib/live-slices, which is where
  // the route → slice decision now lives.
  const [
    project,
    members,
    invites,
    taskSessions,
    agents,
  ] = await Promise.all([
    taskflowApi.get(taskflowTables.projects, projectId),
    // The four lists below are walked, not paged-by-100: each is rendered (or
    // counted) by a surface that treats it as the WHOLE set — the member and
    // agent rosters feed the owner/operator selects and the online counts, the
    // invites list feeds the sidebar's badge, and the session list feeds the
    // global timer dock, where a still-running session older than the newest 100
    // rows would simply vanish. See lib/reference-pages.
    fetchReferenceList(taskflowTables.members, (page) => taskflowApi.from(taskflowTables.members).filter({ project: projectId }).orderBy("display_name", "id").param("page_size", REFERENCE_PAGE_SIZE).param("page", page).list()),
    // invites are core, not a settings slice: the ALWAYS-visible sidebar renders
    // a per-project pending-invites badge, so it must be loaded on every surface.
    fetchReferenceList(taskflowTables.invites, (page) => taskflowApi.from(taskflowTables.invites).filter({ project: projectId }).orderBy("-created_at", "-id").param("page_size", REFERENCE_PAGE_SIZE).param("page", page).list()),
    fetchReferenceList(taskflowTables.taskSessions, (page) => taskflowApi.from(taskflowTables.taskSessions).filter({ project: projectId }).orderBy("-started_at", "-id").param("page_size", REFERENCE_PAGE_SIZE).param("page", page).list()),
    fetchReferenceList(taskflowTables.agents, (page) => taskflowApi.from(taskflowTables.agents).filter({ project: projectId }).orderBy("display_name", "id").param("page_size", REFERENCE_PAGE_SIZE).param("page", page).list()),
  ])

  return {
    project,
    // Board columns are a slice now (fetchWorkspaceBoard) — the board is not
    // always mounted, so its five column queries must not fire on every route.
    tasks: [],
    taskCounts: EMPTY_TASK_COUNTS,
    members,
    invites,
    taskSessions,
    agents,
    // Presence detail is a slice now (fetchWorkspacePresence).
    agentSessions: [],
    // Deferred slices — loaded by the surface that renders them:
    // board (fetchWorkspaceBoard), presence (fetchWorkspacePresence),
    // settings (fetchWorkspaceSettings), reviews (fetchWorkspaceReviews),
    // task detail (fetchWorkspaceTaskDetail), chat (fetchWorkspaceChat),
    // terminal (fetchWorkspaceTerminalFrames), activity (fetchWorkspaceActivity).
    apiEndpoints: [],
    agentCredentials: [],
    taskReviews: [],
    taskRelations: [],
    taskAttachments: [],
    taskActivity: [],
    agentChannels: [],
    agentChannelsLoaded: false,
    // Not a failure: the core workspace has not asked. The slice that does ask
    // is what reports one.
    agentChannelsFailed: false,
    agentChannelMembers: [],
    agentMessages: [],
    messageAttachments: [],
    terminalFrames: [],
    channelReadCursors: [],
    agentPrompts: [],
  }
}

/// Empty per-column counts — the shape board consumers read before the board
/// slice fills it in. Kept in one place so the default matches BOARD_COLUMN_IDS.
const EMPTY_TASK_COUNTS = Object.fromEntries(
  BOARD_COLUMN_IDS.map((column) => [column, 0])
) as Record<BoardColumnId, number>

/// #56: the board slice — the five column pages + their totals.
///
/// The board is ONE route among many, so its task loads belong to the board
/// surface, not the core workspace. `tasks` is also the app's task-lookup table
/// for the surfaces that RENDER task rows: the reviews queue draws its
/// pending-decision table from them, and the task sheet reads the open task. So
/// this slice loads for those too — see the `board` gate in lib/live-slices.
///
/// The activity feed is deliberately NOT one of them any more. It renders no
/// task row and needs only a title, which it now fetches by id
/// (`fetchTaskTitles`) instead of paying for five column queries of the fattest
/// row in the app twice over.
export type WorkspaceBoardSlice = Pick<TaskflowWorkspace, "tasks" | "taskCounts" | "statusCounts">

/// The flat statuses, in board order.
const BOARD_STATUSES: TaskflowTaskStatus[] = BOARD_COLUMN_IDS.flatMap((c) => columnStatuses(c))

export async function fetchWorkspaceBoard(projectId: number): Promise<WorkspaceBoardSlice> {
  // ONE page per STATUS, not per v2 group: a group page mixes paused with
  // blocked and archived with done, so a column could read "4" over an empty
  // list until "load more" paged the other status out of the way. v2's group
  // totals are the sums.
  const pages = await Promise.all(BOARD_STATUSES.map(async (status) => ({ status, page: await fetchTaskPage(projectId, { status }) })))
  const statusCounts = Object.fromEntries(pages.map(({ status, page }) => [status, page.count])) as Record<TaskflowTaskStatus, number>
  const taskCounts = Object.fromEntries(
    BOARD_COLUMN_IDS.map((c) => [c, columnStatuses(c).reduce((n, st) => n + (statusCounts[st] ?? 0), 0)])
  ) as Record<BoardColumnId, number>
  return { tasks: pages.flatMap(({ page }) => page.rows), taskCounts, statusCounts }
}

/// One server page of a project's tasks under any filter the REST layer takes
/// (`status`, `priority__in`, `assigned_user`, `title__icontains`, …), newest
/// first. The v3 board pages each column through this.
/// #1523: the per-status task totals alone (one row per status is asked for;
/// only its `count` is read), plus the v2 group totals summed from them. The
/// board's headers and "N left" follow these, so they are re-read whenever a
/// task is created, moved, closed or deleted.
export async function fetchStatusCounts(projectId: number): Promise<Pick<TaskflowWorkspace, "taskCounts" | "statusCounts">> {
  const counts = await Promise.all(BOARD_STATUSES.map(async (status) => [status, (await fetchTaskPage(projectId, { status, page_size: 1 })).count] as const))
  const statusCounts = Object.fromEntries(counts) as Record<TaskflowTaskStatus, number>
  return { statusCounts, taskCounts: groupCounts(statusCounts) }
}

/// The v2 column-group totals: each group is the sum of its statuses.
export function groupCounts(statusCounts: Partial<Record<TaskflowTaskStatus, number>>): Record<BoardColumnId, number> {
  return Object.fromEntries(BOARD_COLUMN_IDS.map((c) => [c, columnStatuses(c).reduce((n, st) => n + (statusCounts[st] ?? 0), 0)])) as Record<BoardColumnId, number>
}

/// #1523: move one task between status totals at once (before the server's
/// totals are re-read): `from` loses one, `to` gains one. A side that is
/// unknown (a task this client never loaded) is left alone; the re-read
/// settles it. Returns the same object when nothing changes.
export function shiftStatusCount<W extends Pick<TaskflowWorkspace, "taskCounts" | "statusCounts">>(ws: W, from: TaskflowTaskStatus | null, to: TaskflowTaskStatus | null): W {
  if (!ws.statusCounts || from === to) return ws
  const next = { ...ws.statusCounts }
  if (from != null && next[from] != null) next[from] = Math.max(0, next[from]! - 1)
  if (to != null && next[to] != null) next[to] = next[to]! + 1
  return { ...ws, statusCounts: next, taskCounts: groupCounts(next) }
}

export async function fetchTaskPage(
  projectId: number,
  params: Record<string, string | number | boolean>,
  page = 1
): Promise<ServerPage<TaskflowTask>> {
  let q = taskflowApi.from(taskflowTables.tasks).filter({ project: projectId }).orderBy("-id")
  for (const [k, v] of Object.entries(params)) q = q.param(k, String(v))
  const res = await q.param("page", page).list()
  return { rows: res.results, count: res.count, pageSize: res.page_size, totalPages: res.total_pages }
}

/// #56: the presence slice — agent SESSIONS (heartbeat rows).
///
/// Only the API-Base page and the task sheet render session detail; every other
/// surface's "online" state falls back to the agent roster's own heartbeat
/// (isAgentOnline), which the core already loads — `countOnlineAgents` reads the
/// roster alone for exactly that reason. So sessions load only where a surface
/// shows them: the `presence` gate in lib/live-slices.
export type WorkspacePresenceSlice = Pick<TaskflowWorkspace, "agentSessions">

export async function fetchWorkspacePresence(projectId: number): Promise<WorkspacePresenceSlice> {
  const agentSessions = await taskflowApi
    .from(taskflowTables.agentSessions)
    .filter({ project: projectId })
    .orderBy("-last_seen_at", "-id")
    .param("page_size", REFERENCE_PAGE_SIZE)
    .list()
  return { agentSessions: agentSessions.results }
}

/// The chat slice: loaded when the Agents page or the chat dock is actually on
/// screen — not when a board is. The design page's rail takes
/// `fetchWorkspaceChannels` instead: it needs the conversation list, not six
/// queries' worth of content. Terminal frames load separately (they render only
/// on the agents surface).
export type WorkspaceChatSlice = Pick<
  TaskflowWorkspace,
  | "agentChannels"
  | "agentChannelMembers"
  | "agentChannelsLoaded"
  | "agentChannelsFailed"
  | "agentMessages"
  | "messageAttachments"
  | "channelReadCursors"
  | "agentPrompts"
>

/// The channels-only slice: the conversation LIST, without any of its content.
///
/// The design page's left rail is a full `useAgentChat` instance, but it is
/// pointed at one conversation (the project room) and renders that thread — its
/// messages arrive from the per-channel page-1 fetch, its prompts are never
/// rendered (a prompt card needs an agent DM and the rail is always a channel).
/// All it needs from the slice is the real channel list with rosters.
///
/// The realness is load-bearing, which is why this is a slice rather than a
/// narrower gate: `mapLiveChannelChats` synthesises a project room when it has
/// no channels, so a rail given an empty list renders a room that does not
/// exist, with a composer attached to it. Nothing is corrupted by that — the
/// server's `create_channel` is get-or-create for a project room
/// (`find_project_room`, taskflow-agents/views.rs), so a send from a synthesised
/// room lands in the canonical one — but the rail is then showing a conversation
/// the project does not have, and the room the user is actually in is not in the
/// list. That is the whole reason the surface loads its channels.
export type WorkspaceChannelsSlice = Pick<
  TaskflowWorkspace,
  "agentChannels" | "agentChannelMembers" | "agentChannelsLoaded" | "agentChannelsFailed"
>

export async function fetchWorkspaceChannels(projectId: number): Promise<WorkspaceChannelsSlice> {
  const [agentChannels, agentChannelMembers] = await Promise.all([
    fetchReferenceList(taskflowTables.agentChannels, (page) => taskflowApi.from(taskflowTables.agentChannels).filter({ project: projectId }).orderBy("title", "id").param("page_size", REFERENCE_PAGE_SIZE).param("page", page).list()),
    // #56 review: filter by the denormalized `project` BEFORE the page cap.
    // Without it, channel-member rows from other projects could fill the page and
    // truncate THIS project's roster, leaving chat labels/participants
    // incomplete. The channel-id filter below is now a within-project refinement,
    // not the only scope.
    fetchReferenceList(taskflowTables.agentChannelMembers, (page) => taskflowApi.from(taskflowTables.agentChannelMembers).filter({ project: projectId }).orderBy("channel", "display_name").param("page_size", REFERENCE_PAGE_SIZE).param("page", page).list()),
  ])
  const channelIds = new Set(agentChannels.map((channel) => channel.id))
  return {
    agentChannels,
    agentChannelMembers: agentChannelMembers.filter((member) => channelIds.has(member.channel)),
    // The list below is the server's answer, empty or not.
    agentChannelsLoaded: true,
    agentChannelsFailed: false,
  }
}

export async function fetchWorkspaceChat(projectId: number): Promise<WorkspaceChatSlice> {
  const [
    agentChannels,
    agentChannelMembers,
    agentMessages,
    messageAttachments,
    channelReadCursors,
    agentPrompts,
  ] = await Promise.all([
    // Rooms and their rosters are walked: a chat list that is missing rooms is
    // missing conversations, not showing fewer of them. (`agentChannels` holds
    // direct rooms too, so this list grows with every DM.)
    fetchReferenceList(taskflowTables.agentChannels, (page) => taskflowApi.from(taskflowTables.agentChannels).filter({ project: projectId }).orderBy("title", "id").param("page_size", REFERENCE_PAGE_SIZE).param("page", page).list()),
    fetchReferenceList(taskflowTables.agentChannelMembers, (page) => taskflowApi.from(taskflowTables.agentChannelMembers).filter({ project: projectId }).orderBy("channel", "display_name").param("page_size", REFERENCE_PAGE_SIZE).param("page", page).list()),
    // Messages: ONE server page of the project's newest, no page_size sent —
    // this feeds the chat LIST (last-message previews, unread badges), not a
    // thread. The open conversation loads its own first page per channel (see
    // useAgentChat's page-1 loader) and older pages on scroll-up, so bulk-
    // loading 100 here was paying for messages nobody was reading.
    // #1132: thread-only replies live in their thread, not the feed.
    taskflowApi.from(taskflowTables.agentMessages).filter({ project: projectId, in_channel: true }).orderBy("-created_at", "-id").list(),
    // Newest-first so the attachments that ride along belong to the messages
    // fetched above, not to the oldest rows in the project.
    taskflowApi.from(taskflowTables.messageAttachments).filter({ project: projectId }).orderBy("-created_at", "-id").list(),
    // Read cursors are walked: the current user's own cursor is what turns a
    // channel's unread badge into a count, and a missing cursor does not read as
    // "unknown" — it reads as "you have read nothing", so the badge OVERSTATES.
    fetchReferenceList(taskflowTables.channelReadCursors, (page) => taskflowApi.from(taskflowTables.channelReadCursors).filter({ project: projectId }).orderBy("channel", "id").param("page_size", REFERENCE_PAGE_SIZE).param("page", page).list()),
    // Prompts are NOT walked, and page 1 is the right page: the only consumer
    // takes the newest pending prompt for one agent (use-agent-chat), and this
    // list is ordered newest-first to match.
    taskflowApi.from(taskflowTables.agentPrompts).filter({ project: projectId }).orderBy("-created_at", "-id").param("page_size", REFERENCE_PAGE_SIZE).list(),
  ])

  const channelIds = new Set(agentChannels.map((channel) => channel.id))

  return {
    agentChannels,
    agentChannelMembers: agentChannelMembers.filter((member) => channelIds.has(member.channel)),
    agentMessages: agentMessages.results,
    messageAttachments: messageAttachments.results,
    channelReadCursors,
    agentPrompts: agentPrompts.results,
    // The channel list is the server's answer now, whether or not it is empty.
    agentChannelsLoaded: true,
    agentChannelsFailed: false,
  }
}

export type WorkspaceTerminalSlice = Pick<TaskflowWorkspace, "terminalFrames">

// #56: terminal frames are heavy raw capture (~100 rows / 96 KB measured) and
// ONLY the terminal surface renders them — split out of the chat slice so the
// chat dock and the board don't pay for them. Loaded when a terminal surface is
// mounted; realtime appends live frames on top.
//
// #1493: the NEWEST page, not the oldest — ordering ascending handed every
// session its first 100 frames forever and hid everything after them. Older
// history for the session being watched pages in on demand
// (`fetchEarlierTerminalFrames`).
export async function fetchWorkspaceTerminalFrames(projectId: number): Promise<WorkspaceTerminalSlice> {
  const terminalFrames = await taskflowApi
    .from(taskflowTables.terminalFrames)
    .filter({ project: projectId })
    .orderBy("-id")
    .param("page_size", REFERENCE_PAGE_SIZE)
    .list()
  return { terminalFrames: terminalFrames.results }
}

/// #1493: one page of a session's HISTORY rows (never its replaceable
/// snapshots), newest first, strictly older than `beforeSequence` (or the
/// newest page when null). `hasMore` says whether an older page exists.
export async function fetchEarlierTerminalFrames(
  sessionId: number,
  beforeSequence: number | null,
): Promise<{ frames: TaskflowWorkspace["terminalFrames"]; hasMore: boolean }> {
  const page = await taskflowApi
    .from(taskflowTables.terminalFrames)
    .filter({ session: sessionId, stream__ne: "snapshot", ...(beforeSequence != null ? { sequence__lt: beforeSequence } : {}) })
    .orderBy("-sequence")
    .param("page_size", REFERENCE_PAGE_SIZE)
    .list()
  return { frames: page.results, hasMore: page.next != null }
}

export type WorkspaceSettingsSlice = Pick<TaskflowWorkspace, "apiEndpoints" | "agentCredentials">

// #56: API endpoints + agent credentials render ONLY on the API Base surface, so
// they load with it. (invites are core — the always-visible sidebar badge needs
// them on every surface.) Both are walked: the page renders them as the
// project's complete set of endpoints and credentials.
export async function fetchWorkspaceSettings(projectId: number): Promise<WorkspaceSettingsSlice> {
  const [apiEndpoints, agentCredentials] = await Promise.all([
    fetchReferenceList(taskflowTables.apiEndpoints, (page) => taskflowApi.from(taskflowTables.apiEndpoints).filter({ project: projectId }).orderBy("environment", "label").param("page_size", REFERENCE_PAGE_SIZE).param("page", page).list()),
    fetchReferenceList(taskflowTables.agentCredentials, (page) => taskflowApi.from(taskflowTables.agentCredentials).filter({ project: projectId }).orderBy("-created_at", "-id").param("page_size", REFERENCE_PAGE_SIZE).param("page", page).list()),
  ])
  return { apiEndpoints, agentCredentials }
}

export type WorkspaceReviewsSlice = Pick<TaskflowWorkspace, "taskReviews">

// #56: reviews (the biggest tail item, ~15 KB) render on the Reviews feed and
// per-task in the task sheet — the board's "review" column is status-based, so it
// never needs them.
export async function fetchWorkspaceReviews(projectId: number): Promise<WorkspaceReviewsSlice> {
  const taskReviews = await taskflowApi
    .from(taskflowTables.taskReviews)
    .filter({ project: projectId })
    .orderBy("-created_at", "-id")
    .param("page_size", REFERENCE_PAGE_SIZE)
    .list()
  return { taskReviews: taskReviews.results }
}

export type WorkspaceTaskDetailSlice = Pick<
  TaskflowWorkspace,
  "taskAttachments" | "taskRelations" | "taskReviews" | "taskActivity" | "taskSessions"
>

// #56 review: load THE OPEN TASK's detail specifically, not a project-wide capped
// page. The task sheet renders definitive "No X yet" empty states, so a partial
// project-wide array (a task's rows past the 100-row cap, or its activity not on
// the feed's page 1) made the opened sheet lie. Everything here is filtered to
// `taskId`; relations are fetched in BOTH directions (source_task / target_task)
// and merged, since a relation can name this task either way. Keyed by task id in
// App.tsx so switching tasks reloads, and overlaid onto the workspace for the
// sheet only — the project-wide activity/reviews FEEDS keep their own paged loads.
export async function fetchWorkspaceTaskDetail(
  projectId: number,
  taskId: number
): Promise<WorkspaceTaskDetailSlice> {
  const [attachments, relSource, relTarget, reviews, activity, sessions] = await Promise.all([
    taskflowApi.from(taskflowTables.taskAttachments).filter({ project: projectId, task: taskId }).orderBy("id").param("page_size", REFERENCE_PAGE_SIZE).list(),
    taskflowApi.from(taskflowTables.taskRelations).filter({ project: projectId, source_task: taskId }).orderBy("kind", "id").param("page_size", REFERENCE_PAGE_SIZE).list(),
    taskflowApi.from(taskflowTables.taskRelations).filter({ project: projectId, target_task: taskId }).orderBy("kind", "id").param("page_size", REFERENCE_PAGE_SIZE).list(),
    taskflowApi.from(taskflowTables.taskReviews).filter({ project: projectId, task: taskId }).orderBy("-created_at", "-id").param("page_size", REFERENCE_PAGE_SIZE).list(),
    taskflowApi.from(taskflowTables.taskActivity).filter({ project: projectId, task: taskId }).orderBy("-created_at", "-id").param("page_size", REFERENCE_PAGE_SIZE).list(),
    taskflowApi.from(taskflowTables.taskSessions).filter({ project: projectId, task: taskId }).orderBy("-started_at", "-id").param("page_size", REFERENCE_PAGE_SIZE).list(),
  ])
  // A relation can name this task as source OR target; merge both, unique by id.
  const relations = new Map<number, (typeof relSource.results)[number]>()
  for (const r of [...relSource.results, ...relTarget.results]) relations.set(r.id, r)
  return {
    taskAttachments: attachments.results,
    taskRelations: [...relations.values()],
    taskReviews: reviews.results,
    taskActivity: activity.results,
    taskSessions: sessions.results,
  }
}

/// The attachments belonging to EXACTLY these messages — fetched alongside a
/// page of channel messages so their bubbles render complete. Id-scoped, not
/// paged: the list is bounded by the message page that produced it.
export async function fetchAttachmentsForMessages(
  messageIds: number[]
): Promise<TaskflowMessageAttachment[]> {
  if (!messageIds.length) return []
  const res = await taskflowApi
    .from(taskflowTables.messageAttachments)
    .param("message__in", messageIds.join(","))
    .orderBy("message", "id")
    .list()
  return res.results
}

/// #660: one page of a conversation's files, newest first — what the Files tab
/// loads. `cursor` is the previous page's `nextCursor` (the last attachment id
/// of that page); a keyset, not an offset, so a file arriving between two
/// requests neither shifts nor repeats a row. The caller loads page 1 when the
/// tab opens, then one page per "Load more".
export const CHAT_FILES_PAGE_SIZE = 50

export async function fetchChannelAttachments(
  channelId: number,
  cursor?: number | null
): Promise<{ rows: ChannelAttachmentRow[]; nextCursor: number | null }> {
  const params = new URLSearchParams({ limit: String(CHAT_FILES_PAGE_SIZE) })
  if (cursor != null) params.set("cursor", String(cursor))
  const response = await fetch(
    `${API_BASE_URL}/api/taskflow/channels/${channelId}/attachments?${params}`,
    { credentials: "include", headers: bearerHeaders() }
  )
  if (!response.ok) {
    throw new Error(
      await readErrorDetail(response, `Could not load this conversation's files (${response.status}).`)
    )
  }
  const body = await readJson<{ attachments?: ChannelAttachmentRow[]; next_cursor?: number | null }>(response)
  return { rows: body.attachments ?? [], nextCursor: body.next_cursor ?? null }
}

/// All attachments the caller can see in a project, from both chat + tasks.
/// Channel-private chat attachments are excluded by the REST scope.
export async function fetchProjectMedia(projectId: number): Promise<{
  chat: TaskflowMessageAttachment[]
  task: TaskflowTaskAttachment[]
}> {
  const [chat, task] = await Promise.all([
    taskflowApi.from(taskflowTables.messageAttachments).filter({ project: projectId }).orderBy("-created_at", "-id").param("page_size", REFERENCE_PAGE_SIZE).list(),
    taskflowApi.from(taskflowTables.taskAttachments).filter({ project: projectId }).orderBy("-created_at", "-id").param("page_size", REFERENCE_PAGE_SIZE).list(),
  ])
  return {
    chat: chat.results,
    task: task.results,
  }
}

/// One server page of one attachment table, newest first (v3 Media, #5907
/// item 5). `name` narrows by file name on the server. `next` is the next page
/// number, or null when this was the last.
export type MediaSourceKind = "chat" | "task"
export async function fetchMediaPage(
  projectId: number,
  source: MediaSourceKind,
  page: number,
  opts: { pageSize: number; name?: string },
): Promise<{ rows: (TaskflowMessageAttachment | TaskflowTaskAttachment)[]; next: number | null; count: number }> {
  const table = source === "chat" ? taskflowTables.messageAttachments : taskflowTables.taskAttachments
  const filter: Record<string, string | number> = { project: projectId }
  if (opts.name) filter.name__icontains = opts.name
  const res = await taskflowApi.from(table).filter(filter).orderBy("-created_at", "-id").param("page_size", opts.pageSize).param("page", page).list()
  return { rows: res.results as (TaskflowMessageAttachment | TaskflowTaskAttachment)[], next: res.next ?? null, count: res.count }
}

/// The activity slice — 898 KB of the old 1.31 MB, and the board renders none of
/// it. Loaded for the activity feed and the task detail sheet only.
/// #56: ONE page of activity, newest first — sized by the SERVER (see
/// ServerPage). The pager renders the envelope's `total_pages`, so the page
/// count can never disagree with what a page actually holds again.
export async function fetchWorkspaceActivity(
  projectId: number,
  page = 1,
  /// Exact `action` to filter by, or undefined for all. Server-side so the tool
  /// filter applies to the WHOLE feed rather than whichever page is loaded.
  /// Free-text search stays client-side: it ORs across action/actor/detail/
  /// title/task, and the REST layer AND-combines filters with no OR across
  /// fields, so it cannot be expressed here without changing what it means.
  action?: string
): Promise<ServerPage<TaskflowTaskActivity>> {
  const res = await taskflowApi
    .from(taskflowTables.taskActivity)
    .filter(action ? { project: projectId, action } : { project: projectId })
    .orderBy("-created_at", "-id")
    .param("page", page)
    .list()
  return { rows: res.results, count: res.count, pageSize: res.page_size, totalPages: res.total_pages }
}

export type TaskflowTaskTitle = Pick<TaskflowTask, "id" | "title">

/// The titles of EXACTLY these tasks.
///
/// The activity feed names the task each event belongs to, and the board's task
/// rows used to be what turned an id into a title there — five column queries
/// per visit, for a route that renders none of their fields (a task row carries
/// `description_markdown` and `notes_markdown`, the fattest columns in the app).
/// The feed still needs real titles, so it asks for the only column it shows.
///
/// Id-keyed rather than a page of the project's newest tasks: the feed renders
/// ONE page of events, and "the 100 newest tasks" is not the set those events
/// name — a task active today but created long ago would be missing from it and
/// would fall back to `Task #<id>`, which is the regression this replaces rather
/// than a fix for it.
///
/// `fields=id,title` is what keeps this cheap: the request carries no body text
/// at all. Ids are de-duplicated and chunked to the server's page ceiling, so a
/// caller can hand it a whole page of rows without counting.
export async function fetchTaskTitles(taskIds: number[]): Promise<TaskflowTaskTitle[]> {
  const ids = [...new Set(taskIds.filter((id) => Number.isFinite(id)))]
  if (!ids.length) return []
  const chunks: number[][] = []
  for (let i = 0; i < ids.length; i += REFERENCE_PAGE_SIZE) {
    chunks.push(ids.slice(i, i + REFERENCE_PAGE_SIZE))
  }
  const pages = await Promise.all(
    chunks.map((chunk) =>
      taskflowApi
        .from(taskflowTables.tasks)
        // `?id__in=` goes through the raw-param escape hatch because the
        // generated filter type carries no primary-key keys (`TaskflowTaskFilters`
        // has no `id` / `id__in`). The REST layer accepts `__in` on any column and
        // its own suite covers exactly this shape — see
        // backend/vendor/umbral-rest/tests/filtering.rs, `?id__in=1,2,3`.
        .param("id__in", chunk.join(","))
        .fields("id", "title")
        .param("page_size", REFERENCE_PAGE_SIZE)
        .list()
    )
  )
  return pages.flatMap((page) => page.results)
}

/// #1476: delete one PAST version's snapshot (the current version is the
/// entry row itself and is refused server-side).
export type PinnedNote = {
  id: number
  body_markdown: string
  author_kind: string
  author_user: number | null
  author_agent: number | null
  author_label: string
  created_at: string | null
}

/// #1096/#1498: a channel's pinned current state.
export async function fetchChannelState(channelId: number, signal?: AbortSignal): Promise<PinnedNote | null> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/channels/${channelId}/state`, {
    credentials: "include",
    headers: bearerHeaders(),
    signal,
  })
  if (!response.ok) throw new Error(`Couldn't load the room state (${response.status}).`)
  const body = (await readJson(response)) as { current: (PinnedNote & { channel: number }) | null }
  return body.current && body.current.body_markdown.trim() ? body.current : null
}

export async function setChannelState(channelId: number, bodyMarkdown: string): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/channels/${channelId}/state`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ body_markdown: bodyMarkdown }),
  })
  if (!response.ok) throw new Error((await readErrorDetail(response, `Couldn't save the room state (${response.status}).`)) as string)
}

/// #1498: a task's newest structured handoff.
export async function fetchTaskHandoff(taskId: number, signal?: AbortSignal): Promise<PinnedNote | null> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/tasks/${taskId}/handoff`, {
    credentials: "include",
    headers: bearerHeaders(),
    signal,
  })
  if (!response.ok) throw new Error(`Couldn't load the handoff (${response.status}).`)
  const body = (await readJson(response)) as { current: PinnedNote | null }
  return body.current && body.current.body_markdown.trim() ? body.current : null
}

export async function setTaskHandoff(taskId: number, bodyMarkdown: string): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/tasks/${taskId}/handoff`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ body_markdown: bodyMarkdown }),
  })
  if (!response.ok) throw new Error((await readErrorDetail(response, `Couldn't save the handoff (${response.status}).`)) as string)
}

/// #1475: this project's workflow definitions.
export async function fetchWorkflows(projectId: number, signal?: AbortSignal): Promise<TaskflowWorkflow[]> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/projects/${projectId}/workflows`, {
    credentials: "include",
    headers: bearerHeaders(),
    signal,
  })
  if (!response.ok) throw new Error((await readErrorDetail(response, `Couldn't load workflows (${response.status}).`)) as string)
  const body = (await readJson(response)) as { workflows?: TaskflowWorkflow[] }
  return body.workflows ?? []
}

/// #1475: assign a workflow to a task (first step unless `stepKey` given).
export async function assignTaskWorkflow(taskId: number, workflowId: number, stepKey?: string): Promise<TaskflowTask> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/tasks/${taskId}/workflow`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ workflow_id: workflowId, ...(stepKey ? { step_key: stepKey } : {}) }),
  })
  if (!response.ok) throw new Error((await readErrorDetail(response, `Couldn't assign the workflow (${response.status}).`)) as string)
  return readJson<TaskflowTask>(response)
}

/// #1475: advance a task to its next step (or a named one); past the last clears.
export async function advanceTaskWorkflow(taskId: number, toStep?: string): Promise<TaskflowTask> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/tasks/${taskId}/workflow/advance`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify(toStep ? { to_step: toStep } : {}),
  })
  if (!response.ok) throw new Error((await readErrorDetail(response, `Couldn't advance the workflow (${response.status}).`)) as string)
  return readJson<TaskflowTask>(response)
}
/// #1496: active "answering…" claims for a page of messages in a channel
/// (the #1095 claims backend; ids outside the channel are ignored there).
export type MessageClaim = {
  id: number
  message: number
  claimer_kind: string
  claimer_user: number | null
  claimer_agent: number | null
  claimer_label: string
  claimed_at: string | null
  expires_at: string | null
}

export async function fetchChannelClaims(channelId: number, messageIds: readonly number[], signal?: AbortSignal): Promise<MessageClaim[]> {
  if (!messageIds.length) return []
  const response = await fetch(
    `${API_BASE_URL}/api/taskflow/channels/${channelId}/claims?messages=${messageIds.join(",")}`,
    { credentials: "include", headers: bearerHeaders(), signal },
  )
  if (!response.ok) throw new Error(`Couldn't load claims (${response.status}).`)
  const body = (await readJson(response)) as { results?: MessageClaim[] }
  return body.results ?? []
}

/// Advance the current user's read cursor for a channel to `lastReadMessage`.
/// Bearer-authed as the human caller; the backend derives the member identity
/// from the token. Best-effort — callers may swallow errors.
export async function markChannelRead(channelId: number, lastReadMessage: number): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/channels/${channelId}/read`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ last_read_message: lastReadMessage }),
  })
  if (!response.ok) {
    throw new Error(await readErrorDetail(response, `Could not mark the channel read (${response.status}).`))
  }
}

/// Send one key to an agent's terminal (#12). Bearer-authed; the caller must be
/// an active member of the agent's project. `key` is a tmux key NAME from the
/// server allowlist (digits 0-9, Up/Down/Left/Right, Enter, Space, Tab, Escape,
/// BSpace). The agent's MCP mirror types it into the pane.
export async function sendTerminalKey(agentId: number, key: string): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/agents/${agentId}/terminal-input`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ key }),
  })
  if (!response.ok) {
    throw new Error(await readErrorDetail(response, `Could not send the key (${response.status}).`))
  }
}

/// #180: type one line into an agent's terminal and submit it — a `/command`
/// or a prompt, exactly as written, not wrapped as a chat message. Same route
/// and gate as `sendTerminalKey`; the server refuses blank text, text over 1000
/// characters, and any control character.
export async function sendTerminalText(agentId: number, text: string): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/agents/${agentId}/terminal-input`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ text }),
  })
  if (!response.ok) {
    throw new Error(await readErrorDetail(response, `Could not send the command (${response.status}).`))
  }
}

/// Record a human review decision on a task. The backend writes the review row,
/// transitions the task, and posts the report-back message to the agent. Bearer-
/// authed as the human caller. `bodyMarkdown` is the optional review note.
export async function reviewTask(
  taskId: number,
  decision: "approved" | "changes_requested",
  bodyMarkdown?: string
): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/tasks/${taskId}/review`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ decision, ...(bodyMarkdown ? { body_markdown: bodyMarkdown } : {}) }),
  })
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "You are not allowed to review this task."
        : await readErrorDetail(response, `Could not submit the review (${response.status}).`)
    )
  }
}

/// Attach files (usually images) to a task via multipart. Returns the created
/// attachment rows. Bearer-authed; the caller must be an active member of the
/// task's project. No content-type header — the browser sets the multipart
/// boundary. Each row's `file` resolves to `/media/<key>` for display/download.
export async function uploadTaskAttachment(
  taskId: number,
  files: File[]
): Promise<TaskflowTaskAttachment[]> {
  const token = getStoredToken()
  const form = new FormData()
  for (const file of files) form.append("files", file, file.name)
  const response = await fetch(`${API_BASE_URL}/api/taskflow/tasks/${taskId}/attachments`, {
    method: "POST",
    credentials: "include",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: form,
  })
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "You are not allowed to attach files to this task."
        : await readErrorDetail(response, `Could not upload the attachment (${response.status}).`)
    )
  }
  const data = await readJson<{ attachments?: TaskflowTaskAttachment[] }>(response)
  return data.attachments ?? []
}

export function createTaskflowTask(input: TaskflowTaskCreate) {
  return taskflowApi.create(taskflowTables.tasks, input)
}

export function updateTaskflowTask(taskId: number, input: TaskflowTaskUpdate) {
  return taskflowApi.update(taskflowTables.tasks, taskId, input)
}

/// #1126: how long an agent's claim lasts without a heartbeat or an edit.
export async function fetchClaimLease(signal?: AbortSignal): Promise<{ lease_minutes: number }> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/claim-lease`, { credentials: "include", headers: bearerHeaders(), signal })
  if (!response.ok) throw new Error(await readErrorDetail(response, `Could not read the claim lease (${response.status}).`))
  return readJson(response)
}

/// What a person may record on a task (#1138); every other action is a fact
/// the server records itself.
export type PersonActivityAction = "commented" | "timer_started" | "timer_paused" | "timer_stopped"

/// Record a comment or timer event on a task through
/// `POST /api/taskflow/tasks/{task}/activity` (REST is read-only for activity
/// since #1138). Only `{action, body_markdown}` is sent: the server sets the
/// project, the actor (the caller) and its label, so nobody can write a row as
/// someone else. Returns the saved row; realtime delivers it too.
export async function createTaskflowTaskActivity(taskId: number, input: { action: PersonActivityAction; body_markdown?: string | null }): Promise<TaskflowTaskActivity> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/tasks/${taskId}/activity`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ action: input.action, body_markdown: input.body_markdown ?? null }),
  })
  if (!response.ok) {
    const data = (await response.clone().json().catch(() => null)) as { error?: string; detail?: string } | null
    throw new Error(
      data?.error === "invalid" && data.detail
        ? data.detail
        : data?.error === "unknown_action"
          ? "That can't be recorded on a task."
          : response.status === 404
            ? "That task isn't in a project you're in."
            : await readErrorDetail(response, `Could not record that on the task (${response.status}).`)
    )
  }
  return readJson(response)
}

/// #39: link two tasks. `task_relation` is a writable project-scoped table, so
/// this is a plain auto-REST create; realtime echoes the new row back into the
/// workspace so the details sheet updates without a refetch.
export function createTaskflowTaskRelation(input: TaskflowTaskRelationCreate) {
  return taskflowApi.create(taskflowTables.taskRelations, input)
}

/// #1129: the CHECKED relation create the v3 task page uses —
/// `POST /api/taskflow/tasks/{task}/relations`. A `blocks` edge that would
/// close a dependency cycle comes back 400 with the reason in `detail`
/// (surfaced verbatim), a duplicate link 409. The legacy auto-REST create
/// above stays for the old task sheet, which v3 work does not touch.
export async function createTaskflowTaskRelationChecked(
  taskId: number,
  input: { source_task: number; target_task: number; kind: TaskflowTaskRelationCreate["kind"]; detail_markdown?: string | null },
): Promise<TaskflowTaskRelation> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/tasks/${taskId}/relations`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({
      source_task: input.source_task,
      target_task: input.target_task,
      kind: input.kind,
      detail_markdown: input.detail_markdown ?? null,
    }),
  })
  if (!response.ok) {
    const data = (await response.clone().json().catch(() => null)) as { error?: string; detail?: string } | null
    throw new Error(data?.detail ?? (await readErrorDetail(response, `Could not add the link (${response.status}).`)))
  }
  return readJson(response)
}

/// #39: remove a task link by its row id.
export function deleteTaskflowTaskRelation(relationId: number) {
  return taskflowApi.delete(taskflowTables.taskRelations, relationId)
}

/// What the client is allowed to say. sender_kind/sender_user/sender_label and
/// project are derived server-side from the authenticated identity and the
/// channel — the client cannot assert them.
/// #29: one directed target of a message — an agent (routed to its pane) or a
/// user (a mention). Serialized into the backend's `targets` JSON array.
export type MessageTargetInput = { kind: "agent" | "user"; id: number }

export type SendMessageInput = {
  channel: number
  body_markdown: string
  priority?: TaskflowAgentMessage["priority"]
  client_nonce?: string
  /// #29: direct the message to one agent's pane (undefined/null = broadcast).
  /// Superseded by `targets`; kept for back-compat callers.
  target_agent?: number | null
  /// #29: direct the message at several members (agents + users). Empty/undefined
  /// broadcasts to every agent. Authoritative when present.
  targets?: MessageTargetInput[]
  /// Design-rail send (Task 2): true routes the message into the filtered
  /// design view instead of the ordinary project chat.
  is_design?: boolean
  /// #317: the id of the message this one replies to (same channel).
  reply_to?: number | null
  /// #1132: post as a reply inside this root message's thread (same channel).
  thread_root?: number | null
  /// #1132: a thread reply that also shows in the channel feed.
  also_send?: boolean
  /// #1635: ephemeral message delivered directly without persisting to the DB.
  one_off?: boolean
}

/// The send-message response: the saved message row plus the attachments the
/// backend stored for it. A text-only send returns `attachments: []`.
/// When `one_off` is true, `id` is null and `persisted` is false.
export type SendMessageResult = TaskflowAgentMessage & {
  attachments: TaskflowMessageAttachment[]
  one_off?: boolean
  persisted?: boolean
  delivered?: boolean
}

/// Send a chat message. With no files this posts JSON exactly as before; with
/// files it posts `multipart/form-data` (same field names plus each file as a
/// `files` part). We deliberately DON'T set Content-Type for the multipart path
/// — the browser must set it so it can include the boundary. Both paths return
/// `{ ...message, attachments }`.
export async function sendTaskflowAgentMessage(
  input: SendMessageInput,
  files?: File[]
): Promise<SendMessageResult> {
  const token = getStoredToken()
  const authHeader: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {}
  const hasFiles = !!files && files.length > 0

  let body: BodyInit
  const headers: Record<string, string> = { ...authHeader }
  if (hasFiles) {
    const form = new FormData()
    form.append("channel", String(input.channel))
    form.append("body_markdown", input.body_markdown)
    if (input.priority) form.append("priority", input.priority)
    if (input.client_nonce) form.append("client_nonce", input.client_nonce)
    if (input.target_agent != null) form.append("target_agent", String(input.target_agent))
    // The backend parses `targets` as a JSON array of {kind,id}.
    if (input.targets && input.targets.length) form.append("targets", JSON.stringify(input.targets))
    if (input.is_design != null) form.append("is_design", input.is_design ? "true" : "false")
    if (input.reply_to != null) form.append("reply_to", String(input.reply_to))
    if (input.thread_root != null) form.append("thread_root", String(input.thread_root))
    if (input.also_send) form.append("also_send", "true")
    if (input.one_off) form.append("one_off", "true")
    for (const file of files!) form.append("files", file, file.name)
    body = form
    // No content-type header: the browser sets multipart/form-data + boundary.
  } else {
    headers["content-type"] = "application/json"
    body = JSON.stringify(input)
  }

  const response = await fetch(`${API_BASE_URL}/api/taskflow/agents/messages`, {
    method: "POST",
    credentials: "include",
    headers,
    body,
  })
  if (!response.ok) {
    if (response.status === 400 || response.status === 413) {
      throw new Error(await readErrorDetail(response, `Could not send the message (${response.status}).`))
    }
    throw new Error(
      response.status === 403
        ? "You are not a member of this channel."
        : `Could not send the message (${response.status}).`
    )
  }
  return readJson(response)
}

/// Edit YOUR OWN message's body (#107). Authorship is checked server-side; the
/// response is the updated row (same shape as send, attachments included) so
/// the caller can reconcile it in place without waiting for the SSE echo. The
/// backend answers 404 for a message that is not yours — the UI never offers
/// Edit on those, so any 404 here reads as "message gone".
export async function editTaskflowAgentMessage(
  messageId: number,
  bodyMarkdown: string
): Promise<SendMessageResult> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/messages/${messageId}/edit`, {
    method: "POST",
    credentials: "include",
    headers: { ...bearerHeaders(), "content-type": "application/json" },
    body: JSON.stringify({ body_markdown: bodyMarkdown }),
  })
  if (!response.ok) {
    throw new Error(await readErrorDetail(response, `Could not edit the message (${response.status}).`))
  }
  return readJson(response)
}

/// What a human caller sends to link a coding agent to a project. `project` MUST
/// be the numeric project id; membership is checked server-side against the
/// authenticated caller. `profile` is the role key written into `.taskflow.json`
/// (e.g. "main" or "reviewer").
export type LinkAgentInput = {
  project: number
  display_name: string
  profile: string
  project_root?: string
  runtime?: string
  version?: string
  /// #615: optional role instructions. Applied only when the link CREATES the
  /// agent; see `LinkAgentResult.instructions_applied`.
  instructions_markdown?: string
  /// #605: capabilities the new KEY carries (see lib/agent-scopes). Empty or
  /// absent mints an ordinary key; a NON-empty list is an owner/admin-only act
  /// — the server 403s anyone else rather than quietly dropping it.
  scopes?: string[]
  /// #700: default-on capabilities to switch OFF for this key. Same
  /// owner/admin rule as `scopes`.
  denied_scopes?: string[]
  /// #1078: which CLI this agent usually runs under (lib/agent-providers).
  provider?: string
  model?: string
}

/// The link response. `key` (a `tfk_…` string) is returned ONCE and is never
/// recoverable — surface it to the user immediately and don't persist it. The
/// nested `taskflow_profile` is the ready-to-paste profile entry.
export type LinkAgentResult = {
  agent_id: number
  identifier: string
  display_name: string
  project: number
  profile: string
  key: string
  /// #615: false when the identity already existed (a re-link never changes
  /// instructions — only the agent's manager may, via setAgentInstructions).
  instructions_applied?: boolean
  /// #605: the scopes the minted key actually carries (canonical, validated).
  scopes?: string[]
  /// #700: the default-on capabilities it may NOT use.
  denied_scopes?: string[]
  /// #1078: the provider / model labels stored by this call (null on a re-link,
  /// which keeps the identity's own).
  provider?: string | null
  model?: string | null
  /// #700: the EFFECTIVE set — defaults minus denials plus grants. What the key
  /// can actually do; `scopes` alone says nothing about denials.
  capabilities?: string[]
  taskflow_profile: {
    agent_id: number
    key: string
    display_name: string
  }
}

/// Link a coding agent to a project (agent identity Stage 1). Bearer-authed as
/// the human caller. Returns the freshly-minted credential whose raw `key` is
/// shown once. 403 means the caller isn't an active member of the project.
export async function linkAgent(input: LinkAgentInput): Promise<LinkAgentResult> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/agents/link`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const data = (await response.clone().json().catch(() => null)) as { error?: string } | null
    throw new Error(
      data?.error === "not_allowed_to_relink"
        ? "An agent with this name and profile already exists. Only the project's owners and admins, or the person who added it, can give it a new key. Pick another name or profile."
        : data?.error === "rotation_in_progress"
          ? "This agent's key is being changed right now. Try again in a moment."
          : response.status === 403
            ? "Linking an agent needs an active membership; attaching a scope needs a project owner or admin."
            : await readErrorDetail(response, `Could not link the agent (${response.status}).`)
    )
  }
  return readJson(response)
}

/// #1078: rename an agent or say what runs it. Owner/admin or the human who
/// linked it. A rename keeps its id, keys and history; names are unique in a
/// project. `null` clears provider or model.
export type AgentProfileInput = { display_name?: string; provider?: "anthropic" | "openai" | "google" | "other" | null; model?: string | null }

export async function updateAgentProfile(agentId: number, input: AgentProfileInput): Promise<TaskflowAgent> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/agents/${agentId}`, {
    method: "PATCH",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const data = (await response.clone().json().catch(() => null)) as { error?: string; detail?: string } | null
    throw new Error(
      data?.error === "name_taken"
        ? "Someone in this project, an agent or a person, already goes by that name. Pick another."
        : data?.error === "changed"
          ? "Someone renamed it meanwhile. Reload and try again."
          : data?.error === "invalid" && data.detail
            ? data.detail
            : response.status === 403
              ? "Only the project's owners and admins, or the person who added this agent, can change it."
              : await readErrorDetail(response, `Could not save the agent (${response.status}).`)
    )
  }
  return readJson(response)
}

/// The credential fields the key routes return (never the hash).
export type KeySummary = Pick<TaskflowAgentCredential, "id" | "agent" | "name" | "key_prefix" | "status" | "created_at" | "revoked_at">

async function keyRouteError(response: Response, fallback: string): Promise<Error> {
  const data = (await response.clone().json().catch(() => null)) as { error?: string } | null
  if (data?.error === "rotation_in_progress") return new Error("This agent's key is being changed right now. Try again in a moment.")
  if (response.status === 403) return new Error("Only the project's owners and admins, or the person who added this agent, can change its keys.")
  return new Error(await readErrorDetail(response, fallback))
}

/// #1136: stop every active key of the agent and mint one new key, in one
/// step. The raw key comes back ONCE; the new key keeps the agent's
/// capabilities. Owner/admin, or the human who linked the agent.
export async function rotateAgentKey(agentId: number): Promise<{ key: string; credential: KeySummary; revoked: number }> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/agents/${agentId}/rotate-key`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) throw await keyRouteError(response, `Could not make a new key (${response.status}).`)
  return readJson(response)
}

/// #1136: stop one key without deleting the agent (idempotent).
export async function revokeAgentKey(agentId: number, credentialId: number): Promise<{ credential: KeySummary }> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/agents/${agentId}/credentials/${credentialId}/revoke`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) throw await keyRouteError(response, `Could not stop the key (${response.status}).`)
  return readJson(response)
}

async function memberRouteError(response: Response, fallback: string): Promise<Error> {
  const data = (await response.clone().json().catch(() => null)) as { error?: string } | null
  switch (data?.error) {
    case "last_owner":
      return new Error("A project needs an owner. Make someone else owner first.")
    case "owner_only":
      return new Error("Only an owner can make, change or remove an owner.")
    case "above_your_role":
      return new Error("You can't give a role above your own.")
    case "changed":
      return new Error("Their role changed meanwhile. Reload and try again.")
    case "owner_or_admin_only":
      return new Error("Only the project's owners and admins can do that.")
  }
  return new Error(await readErrorDetail(response, fallback))
}

/// #1136: change a member's role (owner/admin; owners only for anything
/// touching an owner; never the last owner).
export async function setMemberRole(projectId: number, userId: number, role: TaskflowProjectMember["role"]): Promise<{ user: number; role: TaskflowProjectMember["role"] }> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/projects/${projectId}/members/${userId}`, {
    method: "PATCH",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ role }),
  })
  if (!response.ok) throw await memberRouteError(response, `Could not change the role (${response.status}).`)
  return readJson(response)
}

/// #1136: remove a member (owner/admin), or leave (yourself). The keys of
/// agents they linked stop; the answer names those agents.
export async function removeMember(projectId: number, userId: number): Promise<{ revoked_agent_keys: number; agents: { id: number; display_name: string }[] }> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/projects/${projectId}/members/${userId}`, {
    method: "DELETE",
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) throw await memberRouteError(response, `Could not remove them (${response.status}).`)
  return readJson(response)
}

/// What `PATCH agents/{id}/scopes` answers: the new stored state of every
/// active key of the agent (#1078).
export type AgentScopesResult = {
  agent_id: number
  scopes: string[]
  denied_scopes: string[]
  capabilities: string[]
  credentials_updated: number
}

/// Change an agent's capabilities without a new key. The body is the whole new
/// state: `scopes` (grants beyond the defaults) and `denied_scopes` (defaults
/// switched off). Owners and admins of the agent's project only; it applies on
/// the agent's next call.
export async function setAgentScopes(agentId: number, input: { scopes: string[]; denied_scopes: string[] }): Promise<AgentScopesResult> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/agents/${agentId}/scopes`, {
    method: "PATCH",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "Only the project's owners and admins can change an agent's capabilities."
        : response.status === 404
          ? "That agent isn't in a project you manage."
          : await readErrorDetail(response, `Could not save the capabilities (${response.status}).`)
    )
  }
  return readJson(response)
}

/// Remove an agent from its project. Its credentials and sessions go with it, so
/// its key stops working at once; its messages and reviews stay, under its name.
/// Allowed for the human who linked it and for project owners/admins.
export async function deleteAgent(agentId: number): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/agents/${agentId}`, {
    method: "DELETE",
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "Only the person who linked this agent, or a project owner/admin, can delete it."
        : await readErrorDetail(response, `Could not delete the agent (${response.status}).`)
    )
  }
}

/// #1078: what `PATCH /api/taskflow/agents/{id}` accepts. Absent keys are left
/// alone; `""` clears a label; `scopes` / `denied_scopes` replace the whole list.
export type UpdateAgentInput = {
  display_name?: string
  provider?: string
  model?: string
  /** #1088: the saved start command (`taskflow start` runs it); ""/null clears. */
  start_command?: string | null
  scopes?: string[]
  denied_scopes?: string[]
}

export type UpdateAgentResult = {
  agent: TaskflowWorkspace["agents"][number]
  scopes: string[]
  denied_scopes: string[]
  capabilities: string[]
  /// False when only labels changed: scopes/denied_scopes are then empty
  /// placeholders, not the agent's policy.
  policyChanged: boolean
}

/// #1078: edit an agent after linking it, keeping its key. v3 serves this as
/// two endpoints: the labels through `PATCH /agents/{id}` (the linker or an
/// owner/admin) and the permissions through `PATCH /agents/{id}/scopes`
/// (owner/admin only, applies on the agent's next call). `provider` is the
/// model vendor (anthropic | openai | google | other; see agentVendorOf).
export async function updateAgent(agentId: number, input: UpdateAgentInput): Promise<UpdateAgentResult> {
  let agent: UpdateAgentResult["agent"] | null = null
  const labels: Record<string, string | null> = {}
  if (input.display_name !== undefined) labels.display_name = input.display_name
  if (input.provider !== undefined) labels.provider = input.provider || null
  if (input.model !== undefined) labels.model = input.model || null
  if (input.start_command !== undefined) labels.start_command = input.start_command || null
  if (Object.keys(labels).length) {
    const response = await fetch(`${API_BASE_URL}/api/taskflow/agents/${agentId}`, {
      method: "PATCH",
      credentials: "include",
      headers: bearerHeaders(),
      body: JSON.stringify(labels),
    })
    if (!response.ok) {
      throw new Error(
        response.status === 403
          ? "Only the person who linked this agent, or a project owner/admin, can edit it."
          : await readErrorDetail(response, `Could not save the agent (${response.status}).`)
      )
    }
    agent = await readJson(response)
  }
  let policy: AgentScopesResult | null = null
  if (input.scopes || input.denied_scopes) {
    policy = await setAgentScopes(agentId, { scopes: input.scopes ?? [], denied_scopes: input.denied_scopes ?? [] })
  }
  return {
    agent: agent ?? ({ id: agentId } as UpdateAgentResult["agent"]),
    scopes: policy?.scopes ?? [],
    denied_scopes: policy?.denied_scopes ?? [],
    capabilities: policy?.capabilities ?? [],
    policyChanged: policy != null,
  }
}

/// #615: replace an agent's role instructions (null or blank clears them; blank
/// is normalised to null here, so no caller can send ""). The agent reads them
/// on its next whoami. Allowed for the human who linked it and for project
/// owners/admins.
export async function setAgentInstructions(
  agentId: number,
  markdown: string | null
): Promise<InstructionsBlock & { agent_id: number }> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/agents/${agentId}/instructions`, {
    method: "PUT",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ markdown: normalizeInstructions(markdown ?? "") }),
  })
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "Only the person who linked this agent, or a project owner/admin, can change its instructions."
        : await readErrorDetail(response, `Could not save the instructions (${response.status}).`)
    )
  }
  return readJson(response)
}

/// #616: replace the instructions every agent in the project reads through
/// whoami (null or blank clears them; blank is normalised to null here). Owners
/// and admins only.
export async function setProjectAgentInstructions(
  projectId: number,
  markdown: string | null
): Promise<InstructionsBlock & { project: number }> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/projects/${projectId}/agent-instructions`, {
    method: "PUT",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ markdown: normalizeInstructions(markdown ?? "") }),
  })
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "Only project owners and admins can change the project's agent instructions."
        : await readErrorDetail(response, `Could not save the project instructions (${response.status}).`)
    )
  }
  return readJson(response)
}

/// Delete a project and everything in it (tasks, chat, agents, design). Owner-only.
export async function deleteProject(projectId: number): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/projects/${projectId}`, {
    method: "DELETE",
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "Only the project owner can delete this project."
        : await readErrorDetail(response, `Could not delete the project (${response.status}).`)
    )
  }
}


/// Answer a question an agent's terminal is blocked on.
///
/// Recording the answer is the whole of it — the agent's own process watches for
/// the row to change and presses the keys. The server never touches a terminal.
/// `choices` carries a multi-select set; a single-select sends one.
/// Answer a prompt: one choice list PER QUESTION, in the order asked.
///
/// A single-question prompt sends the legacy `choice`/`choices` shape so the
/// endpoint keeps accepting answers from clients written before multi-question
/// support; a set sends `answers`.
export async function answerAgentPrompt(
  promptId: number,
  answers: number[][],
  /// "Cancel" on the terminal's review screen. The answers still travel with it
  /// and are still validated: that screen only exists once every question has
  /// been answered, so the agent replays the choices to REACH it and only then
  /// presses cancel.
  cancel = false,
  /// One free-text "Other" value per question, `null` where that question has no
  /// Other pick. Sent only when at least one is present, so plain answers keep
  /// the exact legacy body shape.
  texts: (string | null)[] = []
): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/prompts/${promptId}/answer`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({
      ...(answers.length > 1
        ? { answers }
        : (answers[0] ?? []).length > 1
          ? { choices: answers[0] }
          : { choice: answers[0]?.[0] }),
      ...(cancel ? { cancel: true } : {}),
      ...(texts.some((t) => t != null) ? { texts } : {}),
    }),
  })
  if (!response.ok) {
    throw new Error(
      response.status === 409
        ? "That question was already answered."
        : await readErrorDetail(response, `Could not answer (${response.status}).`)
    )
  }
}

/// Dismiss a prompt whose question the agent's terminal already resolved.
///
/// The counterpart of [`answerAgentPrompt`], and the one that types NOTHING into
/// anybody's terminal: it only clears the row. That matters because the MCP holds
/// every message for an agent while one of its prompts is `pending`
/// (`mcp/src/prompt-gate.ts`, #127) — so a question answered at the keyboard that
/// the agent's own watcher never reported leaves that agent's chat queueing for
/// ever, with no way out from the dashboard. This is that way out.
///
/// The cancel is per-prompt and touches only a prompt still `pending`; a card that
/// went stale before the click is a quiet success server-side, so there is no 409
/// branch here. The agent is un-gated over realtime by the row's own update.
export async function cancelAgentPrompt(promptId: number): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/prompts/${promptId}/cancel`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({}),
  })
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "You must be a member of this project to dismiss the prompt."
        : await readErrorDetail(response, `Could not dismiss the prompt (${response.status}).`)
    )
  }
}

/// Reopen a prompt a person dismissed (within a day): it becomes pending again,
/// the agent's message queue is held again, and the card comes back.
export async function reopenAgentPrompt(promptId: number): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/prompts/${promptId}/reopen`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({}),
  })
  if (!response.ok) throw new Error(await readErrorDetail(response, `Could not reopen the question (${response.status}).`))
}

/// Create a channel and its roster in one authorized call. The caller is added
/// server-side, so `members` lists only the OTHER participants.
///
/// Replaces the create-then-write-members sequence: that was two client calls
/// with no transaction, so a failed member write left a channel nobody could
/// see, and it required the roster table to be client-writable — which is what
/// let anyone POST themselves onto someone else's DM.
export async function createTaskflowChannel(input: {
  project: number
  kind: "direct" | "project" | "task" | "incident" | "group"
  title: string
  topic?: string | null
  task?: number | null
  members: Array<{ kind: "user"; user: number } | { kind: "agent"; agent: number }>
}): Promise<TaskflowAgentChannel & { members: TaskflowAgentChannelMember[] }> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/channels`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    throw new Error(await readErrorDetail(response, `Could not create the channel (${response.status}).`))
  }
  return readJson<TaskflowAgentChannel & {
    members: TaskflowAgentChannelMember[]
  }>(response)
}

/// Pull the first human-readable message out of a DRF-style field-error body
/// like `{"code":"not_a_project_member","user":["That user is not ..."]}`,
/// preferring the `user` field, then `detail`/`error`, then the fallback.
async function readFieldErrorMessage(response: Response, fallback: string): Promise<string> {
  const contentType = response.headers.get("content-type") ?? ""
  if (!contentType.includes("application/json")) return fallback
  try {
    const payload = (await response.json()) as Record<string, unknown>
    const userErrors = payload.user
    if (Array.isArray(userErrors) && typeof userErrors[0] === "string") return userErrors[0]
    if (typeof payload.detail === "string") return payload.detail
    if (typeof payload.error === "string") return payload.error
    return fallback
  } catch {
    return fallback
  }
}

/// Add an existing project member to an agent channel by user id. The backend
/// derives project + membership from the authenticated caller and the channel,
/// so the client only names the channel and the target user. Idempotent: a user
/// who is already on the channel returns 200 with the same row (201 for a new
/// membership). Distinct failures are surfaced with useful messages — 400
/// `not_a_project_member` (that user isn't an active project member), 403 (the
/// caller can't manage this channel / a DM they're not on), 404 (unknown
/// channel).
export async function addChannelMember(
  channelId: number,
  userId: number
): Promise<TaskflowAgentChannelMember> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/channels/${channelId}/members`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ user: userId }),
  })
  if (!response.ok) {
    if (response.status === 400) {
      throw new Error(await readFieldErrorMessage(response, "That user is not an active member of this project."))
    }
    throw new Error(
      response.status === 403
        ? "You can only add members to channels you belong to."
        : response.status === 404
          ? "That channel no longer exists."
          : `Could not add the member (${response.status}).`
    )
  }
  return readJson(response)
}

/// Room admin (#5918, reviewer #5924): rename a room or change its topic,
/// remove a member (or leave), archive or unarchive. The server decides who
/// may (the room's creator, or a project owner/admin; anyone may leave), so
/// these only turn its refusals into sentences.
async function channelAdminError(response: Response, fallback: string): Promise<Error> {
  let code: string | undefined
  let detail: string | undefined
  try {
    const body = (await response.clone().json()) as { error?: string; code?: string; detail?: string }
    code = body.error ?? body.code
    detail = body.detail
  } catch {
    // Not JSON: fall through to the status.
  }
  if (code === "title_taken") return new Error("Another room in this project already has that name.")
  if (code === "last_human") return new Error("A group needs at least one person in it, so the last one can't leave.")
  if (code === "archived") return new Error("This room is archived. Unarchive it first.")
  if (code === "shared_dm") return new Error("This conversation is also someone else's. Archive it to hide it from your list.")
  if (code === "not_direct") return new Error("Only a direct message can be deleted. Archive a room instead.")
  if (response.status === 403) return new Error("Only the room's creator or a project owner or admin can change this.")
  if (response.status === 404) return new Error("That room no longer exists.")
  if (response.status === 400) return new Error(detail ?? (await readFieldErrorMessage(response, fallback)))
  return new Error(`${fallback} (${response.status}).`)
}

/// #5951: add an agent of the room's project to its roster (same who-rule as
/// adding a person). Idempotent: an agent already in the room comes back as is.
export async function addChannelAgent(channelId: number, agentId: number): Promise<TaskflowAgentChannelMember> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/channels/${channelId}/members`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ agent: agentId }),
  })
  if (!response.ok) {
    if (response.status === 400) throw new Error("That agent isn't active in this project.")
    throw await channelAdminError(response, "Couldn't add the agent")
  }
  return readJson(response)
}

export async function updateChannel(channelId: number, patch: { title?: string; topic?: string | null }): Promise<TaskflowAgentChannel> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/channels/${channelId}`, {
    method: "PATCH",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify(patch),
  })
  if (!response.ok) throw await channelAdminError(response, "Couldn't save the room")
  return readJson(response)
}

/// #1478: the room's logo (one image, at most 1 MB; the server re-encodes it).
export async function uploadChannelAvatar(channelId: number, file: File): Promise<TaskflowAgentChannel> {
  const body = new FormData()
  body.append("file", file)
  const token = getStoredToken()
  const response = await fetch(`${API_BASE_URL}/api/taskflow/channels/${channelId}/avatar`, {
    method: "POST",
    credentials: "include",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body,
  })
  if (response.status === 413) throw new Error("That image is over 1 MB. Pick a smaller one.")
  if (!response.ok) throw await channelAdminError(response, "Couldn't upload the logo")
  return readJson(response)
}

export async function removeChannelAvatar(channelId: number): Promise<TaskflowAgentChannel> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/channels/${channelId}/avatar`, {
    method: "DELETE",
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) throw await channelAdminError(response, "Couldn't remove the logo")
  return readJson(response)
}

export async function removeChannelMember(channelId: number, memberId: number): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/channels/${channelId}/members/${memberId}`, {
    method: "DELETE",
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) throw await channelAdminError(response, "Couldn't remove them")
}

/// #1502: delete a DM (with its messages). The server allows it only for a DM
/// the caller shares with agents alone.
export async function deleteDirectChannel(channelId: number): Promise<void> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/channels/${channelId}`, {
    method: "DELETE",
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) throw await channelAdminError(response, "Couldn't delete the conversation")
}

export async function setChannelArchived(channelId: number, archived: boolean): Promise<TaskflowAgentChannel> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/channels/${channelId}/${archived ? "archive" : "unarchive"}`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) throw await channelAdminError(response, archived ? "Couldn't archive the room" : "Couldn't unarchive the room")
  return readJson(response)
}

/// What a client may say when creating an invite. `project` comes from the URL,
/// and `status` / `invite_token` / `invited_by` / `expires_at` are all set
/// server-side — the client cannot assert them. (The `taskflow_project_invite`
/// auto-REST endpoint is read-only; this is the only mint path.)
export type CreateInviteInput = {
  email: string
  role: TaskflowProjectInvite["role"]
  display_name?: string | null
}

/// Withdraw a pending invite (owners and admins only). Returns the updated
/// row; realtime delivers it too.
export async function revokeTaskflowProjectInvite(projectId: number, inviteId: number): Promise<TaskflowProjectInvite> {
  const token = getStoredToken()
  const response = await fetch(`${API_BASE_URL}/api/taskflow/projects/${projectId}/invites/${inviteId}/revoke`, {
    method: "POST",
    credentials: "include",
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "Only the project's owners and admins can revoke invites."
        : response.status === 409
          ? "This invite is no longer pending."
          : `Could not revoke the invite (${response.status}).`
    )
  }
  return readJson(response)
}

export async function createTaskflowProjectInvite(
  projectId: number,
  input: CreateInviteInput
): Promise<TaskflowProjectInvite> {
  const token = getStoredToken()
  const response = await fetch(`${API_BASE_URL}/api/taskflow/projects/${projectId}/invites`, {
    method: "POST",
    credentials: "include",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "You must be an owner or admin of this project to invite members."
        : `Could not create the invite (${response.status}).`
    )
  }
  return readJson(response)
}

/// The caller's invite inbox row: the invite plus the resolved project name the
/// backend flattens onto it (see `my_invites`/`InviteInboxEntry` in views.rs).
export type InviteInboxEntry = TaskflowProjectInvite & {
  project_name: string | null
}

function bearerHeaders(): Record<string, string> {
  const token = getStoredToken()
  return {
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  }
}

async function readErrorDetail(response: Response, fallback: string): Promise<string> {
  const contentType = response.headers.get("content-type") ?? ""
  if (!contentType.includes("application/json")) return fallback
  try {
    // `reason` is the sentence the newer handlers send beside a machine `error`
    // code ({error, field, reason}); prefer it over the bare code.
    const payload = (await response.json()) as { detail?: string; error?: string; reason?: string }
    return payload.detail ?? payload.reason ?? payload.error ?? fallback
  } catch {
    return fallback
  }
}

/// Envelope keys in the REST error body that are not field errors. Everything
/// ELSE in the body is a column name whose value is a list of messages — the
/// server flattens `field_errors` to the top level (umbral-rest's `ApiErrorBody`
/// uses `#[serde(flatten)]`), so there is no `field_errors` key to read.
const ERROR_ENVELOPE_KEYS = new Set([
  "code",
  "non_field_errors",
  "error",
  "detail",
  "hint",
  "available",
  "retry_after",
])

/// A readable message for a failed API call.
///
/// The generated client's `UmbralError` sets its `message` to
/// `"umbral: request failed with status 400"` and keeps the useful part in
/// `body` — which nothing read, so EVERY validation failure reached the operator
/// as that opaque string. A rejected task create is the case that matters: the
/// server answers with the field, the limit, and the actual length, and the form
/// showed "request failed with status 400" instead.
///
/// Field errors are rendered one per line as `field: message`, so a paste of
/// 12,617 characters into a 12,000-character column reads
/// `description_markdown: Must be at most 12000 characters (got 12617).`
///
/// Falls back to `fallback` for a network failure, a non-JSON body, or any
/// error that did not come from the API client.
export function umbralErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof UmbralError)) {
    return error instanceof Error && error.message ? error.message : fallback
  }
  const body = error.body
  if (!body || typeof body !== "object") return fallback

  const parts: string[] = []
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (ERROR_ENVELOPE_KEYS.has(key)) continue
    for (const message of asMessages(value)) parts.push(`${key}: ${message}`)
  }
  // Not tied to a column, but still operator-facing (a whole-form rule).
  for (const message of asMessages((body as Record<string, unknown>).non_field_errors)) {
    parts.push(message)
  }
  if (!parts.length) {
    // 404 / 401 / 403 / 429 carry one message instead of a field map.
    const envelope = body as Record<string, unknown>
    for (const key of ["error", "detail"]) {
      const message = envelope[key]
      if (typeof message === "string" && message) {
        parts.push(message)
        break
      }
    }
  }
  return parts.length ? parts.join("\n") : fallback
}

/// Coerce one error value into its messages. The server sends a list per field;
/// a bare string is accepted too so a hand-written route can't break the render.
function asMessages(value: unknown): string[] {
  if (typeof value === "string") return value ? [value] : []
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string" && item !== "")
}

/// The caller's pending invites (addressed to their account email), each with
/// the project name resolved server-side.
export async function fetchMyInvites(): Promise<InviteInboxEntry[]> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/projects/invites/mine`, {
    method: "GET",
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) {
    throw new Error(await readErrorDetail(response, `Could not load your invitations (${response.status}).`))
  }
  return readJson(response)
}

/// A named error so the UI can react to the terminal invite states distinctly.
export class InviteActionError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = "InviteActionError"
    this.status = status
  }
}

function inviteActionMessage(action: "accept" | "decline", status: number): string {
  switch (status) {
    case 403:
      return "This invitation is addressed to a different account."
    case 404:
      return "This invitation no longer exists."
    case 409:
      return action === "accept"
        ? "This invitation can no longer be accepted (it was already declined, revoked, or expired)."
        : "This invitation can no longer be declined (it was already accepted, revoked, or expired)."
    case 410:
      return "This invitation has expired."
    default:
      return action === "accept"
        ? `Could not accept the invitation (${status}).`
        : `Could not decline the invitation (${status}).`
  }
}

/// Accept an invite by token. On success the backend creates/activates the
/// caller's membership and returns it. Distinct statuses (403/404/409/410) are
/// surfaced via InviteActionError so the inbox can explain what happened.
export async function acceptInvite(token: string): Promise<TaskflowProjectMember> {
  const response = await fetch(
    `${API_BASE_URL}/api/taskflow/projects/invites/${encodeURIComponent(token)}/accept`,
    { method: "POST", credentials: "include", headers: bearerHeaders() }
  )
  if (!response.ok) {
    throw new InviteActionError(inviteActionMessage("accept", response.status), response.status)
  }
  return readJson(response)
}

/// Decline an invite by token. Returns the updated invite row.
export async function declineInvite(token: string): Promise<TaskflowProjectInvite> {
  const response = await fetch(
    `${API_BASE_URL}/api/taskflow/projects/invites/${encodeURIComponent(token)}/decline`,
    { method: "POST", credentials: "include", headers: bearerHeaders() }
  )
  if (!response.ok) {
    throw new InviteActionError(inviteActionMessage("decline", response.status), response.status)
  }
  return readJson(response)
}

/// The caller's own settings row, created with defaults on first read. Keyed on
/// the authenticated identity server-side — no user id is sent.
export async function fetchUserSettings(): Promise<TaskflowUserSettings> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/user/settings`, {
    method: "GET",
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) {
    throw new Error(await readErrorDetail(response, `Could not load your settings (${response.status}).`))
  }
  return readJson(response)
}

/// What the client may change on its own settings. `default_project: null`
/// clears it; omit a field to leave it untouched.
export type UpdateUserSettingsInput = {
  theme?: TaskflowUserSettingsTheme
  email_notifications?: boolean
  default_project?: number | null
  /// #1134: an IANA zone, or null to clear. The server validates it.
  timezone?: string | null
}

export async function updateUserSettings(input: UpdateUserSettingsInput): Promise<TaskflowUserSettings> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/user/settings`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    throw new Error(await readErrorDetail(response, `Could not save your settings (${response.status}).`))
  }
  return readJson(response)
}

/// A named error carrying parsed DRF-style field errors so the create-project
/// dialog can show them inline. `fieldErrors` maps a field name (e.g. "slug")
/// to its messages; `message` is the human-facing form-level summary.
export class ProjectFormError extends Error {
  readonly status: number
  readonly fieldErrors: Record<string, string[]>

  constructor(message: string, status: number, fieldErrors: Record<string, string[]> = {}) {
    super(message)
    this.name = "ProjectFormError"
    this.status = status
    this.fieldErrors = fieldErrors
  }
}

/// Parse a non-2xx project response into a form-level message + per-field
/// errors. Field errors are `{field: ["msg", ...]}` entries (the shape the
/// backend returns for e.g. a duplicate slug: `{"code":"unique_constraint",
/// "slug":["A project with this slug already exists."]}`). `code`/`detail`/
/// `error`/`message` are treated as metadata, and `non_field_errors` becomes
/// the form-level message rather than a field error.
async function parseProjectFormError(
  response: Response
): Promise<{ message: string; fieldErrors: Record<string, string[]> }> {
  const fallback =
    response.status === 409
      ? "A project with that slug already exists."
      : `Could not create the project (${response.status}).`

  const contentType = response.headers.get("content-type") ?? ""
  if (!contentType.includes("application/json")) return { message: fallback, fieldErrors: {} }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    return { message: fallback, fieldErrors: {} }
  }
  if (!payload || typeof payload !== "object") return { message: fallback, fieldErrors: {} }

  const body = payload as Record<string, unknown>
  const metadataKeys = new Set(["code", "detail", "error", "message"])
  const fieldErrors: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(body)) {
    if (metadataKeys.has(key) || key === "non_field_errors") continue
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      fieldErrors[key] = value as string[]
    }
  }

  const nonField = Array.isArray(body.non_field_errors)
    ? (body.non_field_errors.find((item) => typeof item === "string") as string | undefined)
    : undefined
  const detail =
    typeof body.detail === "string"
      ? body.detail
      : typeof body.error === "string"
        ? body.error
        : typeof body.message === "string"
          ? body.message
          : undefined
  const firstFieldMessage = Object.values(fieldErrors)[0]?.[0]

  return { message: detail ?? nonField ?? firstFieldMessage ?? fallback, fieldErrors }
}

/// What a client may say when creating a project — a strict mirror of the
/// backend's `CreateProjectInput`, NOT the generated row-create type.
///
/// `TaskflowProjectCreate` is generated from the table and also offers `status`,
/// `owner` and `updated_at`, none of which this hand-written route reads:
/// `owner` is the authenticated caller and `status` starts at the model default.
/// Serde drops unknown fields silently, so passing them looked like it worked and
/// simply did nothing. Typing the input to what the server actually honours turns
/// that into a compile error instead of a shrug.
export type CreateProjectInput = {
  name: string
  slug?: string
  description_markdown?: string
  repository_url?: string | null
  default_api_base_url?: string | null
}

/// Create a project via the bearer-authed REST route. The backend also makes
/// the caller an active OWNER member, so the new project is immediately visible
/// in the scoped list. On failure a ProjectFormError carries parsed field
/// errors (e.g. a duplicate slug → 409) for inline display in the dialog.
export async function createTaskflowProject(input: CreateProjectInput): Promise<TaskflowProject> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/projects`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const { message, fieldErrors } = await parseProjectFormError(response)
    throw new ProjectFormError(message, response.status, fieldErrors)
  }
  return readJson(response)
}

/// #1139: a project's API environments. Owners and admins only; exactly one
/// default whenever any exist (the first is it; only `/default` moves it), and
/// the project's `default_api_base_url` follows the default. `health` and
/// `last_checked_at` are server-only.
export type EnvironmentInput = {
  label: string
  base_url: string
  environment?: TaskflowProjectApiEndpoint["environment"]
  notes_markdown?: string | null
}

async function environmentError(response: Response, fallback: string): Promise<Error> {
  const data = (await response.clone().json().catch(() => null)) as { error?: string; field?: string; detail?: string } | null
  if (data?.error === "busy") return new Error("The environments are being changed right now. Try again in a moment.")
  if (data?.error === "owner_or_admin_only" || response.status === 403) return new Error("Only the project's owners and admins can change environments.")
  if (data?.error === "invalid" && data.detail) return new Error(data.field === "base_url" ? `Address: ${data.detail}` : data.field === "label" ? `Name: ${data.detail}` : data.detail)
  return new Error(await readErrorDetail(response, fallback))
}

function environmentsUrl(projectId: number, rest = ""): string {
  return `${API_BASE_URL}/api/taskflow/projects/${projectId}/environments${rest}`
}

export async function createEnvironment(projectId: number, input: EnvironmentInput & { is_default?: boolean }): Promise<TaskflowProjectApiEndpoint> {
  const response = await fetch(environmentsUrl(projectId), { method: "POST", credentials: "include", headers: bearerHeaders(), body: JSON.stringify(input) })
  if (!response.ok) throw await environmentError(response, `Could not add the environment (${response.status}).`)
  return readJson(response)
}

export async function updateEnvironment(projectId: number, id: number, input: Partial<EnvironmentInput>): Promise<TaskflowProjectApiEndpoint> {
  const response = await fetch(environmentsUrl(projectId, `/${id}`), { method: "PATCH", credentials: "include", headers: bearerHeaders(), body: JSON.stringify(input) })
  if (!response.ok) throw await environmentError(response, `Could not save the environment (${response.status}).`)
  return readJson(response)
}

export async function deleteEnvironment(projectId: number, id: number): Promise<{ deleted: number; default: number | null }> {
  const response = await fetch(environmentsUrl(projectId, `/${id}`), { method: "DELETE", credentials: "include", headers: bearerHeaders() })
  if (!response.ok) throw await environmentError(response, `Could not remove the environment (${response.status}).`)
  return readJson(response)
}

/// Make one environment the default; answers every environment, default first.
export async function setDefaultEnvironment(projectId: number, id: number): Promise<TaskflowProjectApiEndpoint[]> {
  const response = await fetch(environmentsUrl(projectId, `/${id}/default`), { method: "POST", credentials: "include", headers: bearerHeaders() })
  if (!response.ok) throw await environmentError(response, `Could not change the default (${response.status}).`)
  return readJson(response)
}

/// What a client may change on a project (#1137). The owner/admin handler is
/// the only writer, with `deny_unknown_fields`: `owner` is never client-written,
/// and the `github_*` columns go through the GitHub routes. Archiving, or
/// bringing a project back from archived, needs an owner.
export type ProjectSettingsPatch = Pick<TaskflowProjectUpdate, "name" | "slug" | "description_markdown" | "repository_url" | "default_api_base_url" | "status">

const PROJECT_PATCH_FIELDS = ["name", "slug", "description_markdown", "repository_url", "default_api_base_url", "status"] as const

/// Edit project settings through `PATCH /api/taskflow/projects/{p}` (REST is
/// read-only for projects since #1137). Returns the saved row; realtime
/// delivers it too.
export async function updateTaskflowProject(projectId: number, input: ProjectSettingsPatch): Promise<TaskflowProject> {
  // Only the allowlisted keys go on the wire, so a wider object (a form's
  // whole update) can't 400 on an unknown field.
  const body = Object.fromEntries(PROJECT_PATCH_FIELDS.filter((k) => input[k] !== undefined).map((k) => [k, input[k]]))
  const response = await fetch(`${API_BASE_URL}/api/taskflow/projects/${projectId}`, {
    method: "PATCH",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    const data = (await response.clone().json().catch(() => null)) as { error?: string; detail?: string } | null
    throw new Error(
      data?.error === "slug_taken"
        ? "Another project already uses that short name."
        : data?.error === "owner_only"
          ? "Only an owner can archive a project or bring it back."
          : response.status === 403
            ? "Only the project's owners and admins can change its settings."
            : await readErrorDetail(response, `Could not save the project (${response.status}).`)
    )
  }
  return readJson(response)
}

export function archiveTaskflowProject(projectId: number) {
  return updateTaskflowProject(projectId, { status: "archived" })
}


// --- GitHub integration -----------------------------------------------------
// Wire the taskflow-github plugin endpoints. Mutating calls surface the
// backend's `409 {error:"needs_connect"}` contract as a typed, catchable error
// so every button can route the user into the OAuth connect flow.

export type GithubProjectRepo = { repo: string; is_default: boolean }

export type GithubProjectStatus = {
  user_connected: boolean
  project_linked: boolean
  /// The DEFAULT repo (the legacy shape every reader has always seen).
  github_repo: string | null
  /// #606: every linked repo, default first. Absent from a backend that
  /// predates multiple repos, which is why readers fall back to `github_repo`.
  repos?: GithubProjectRepo[]
  can_publish: boolean
  post_as_me: boolean
  auto_mirror: boolean
}

export class GithubNeedsConnectError extends Error {
  connectUrl: string
  constructor(connectUrl: string) {
    super("Connect your GitHub account to continue.")
    this.name = "GithubNeedsConnectError"
    this.connectUrl = connectUrl
  }
}

/**
 * Full-page connect URL. A relative `/oauth/...` path is proxied to the backend
 * in dev and same-origin in prod. `returnPath` becomes the post-connect landing
 * (must be an allowlisted return URL on the backend; login_redirect is the
 * fallback). Safe under SSR/vitest where `window` is absent.
 */
export function githubConnectUrl(returnPath?: string): string {
  const base = `${API_BASE_URL}/oauth/github/connect`
  if (!returnPath) return base
  const origin = typeof window !== "undefined" ? window.location.origin : ""
  return `${base}?next=${encodeURIComponent(`${origin}${returnPath}`)}`
}

/**
 * Full-page LOGIN url for a social provider — the sign-in counterpart to
 * `githubConnectUrl`. The backend mints a bearer token on a login flow with an
 * allowlisted `next` and returns it in the URL fragment; `returnPath` is where
 * the browser lands (default `/board`).
 *
 * The target must NOT be an auth route: `App.tsx` renders the login form for
 * `/login` BEFORE the auth check, so an already-authenticated user would be
 * stuck there. `/board` is the same landing a password login uses.
 *
 * Safe under SSR/vitest where `window` is absent (origin resolves to "").
 */
export function oauthLoginUrl(provider: string, returnPath = "/board"): string {
  const base = `${API_BASE_URL}/oauth/${provider}/login`
  const origin = typeof window !== "undefined" ? window.location.origin : ""
  return `${base}?next=${encodeURIComponent(`${origin}${returnPath}`)}`
}

/** A social provider the backend has configured, for rendering only real buttons. */
export type OAuthProvider = { key: string; label: string }

/**
 * The providers the backend has actually configured (`GET /oauth/providers`).
 * Used to render a button only for a provider that will work — GitHub today,
 * Google automatically once its env credentials are added. Never throws: a
 * discovery failure must not break the login page, so it degrades to [].
 */
export async function fetchOAuthProviders(): Promise<OAuthProvider[]> {
  try {
    const res = await fetch(`${API_BASE_URL}/oauth/providers`)
    if (!res.ok) return []
    const data = await readJson<
      | { providers?: Array<{ key?: unknown; label?: unknown }> }
      | null
    >(res)
    return (data?.providers ?? [])
      .filter(
        (p): p is { key: string; label: string } =>
          typeof p?.key === "string" && typeof p?.label === "string",
      )
      .map((p) => ({ key: p.key, label: p.label }))
  } catch {
    return []
  }
}

/** "https://github.com/acme/widgets/issues/7" -> "#7"; null if there is none. */
export function issueRefFromUrl(url: string | null): string | null {
  if (!url) return null
  const match = url.match(/\/issues\/(\d+)/)
  return match ? `#${match[1]}` : null
}

async function githubMutate(path: string, body?: unknown): Promise<Response> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: "POST",
    credentials: "include",
    headers: bearerHeaders(),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  if (response.status === 409) {
    const data = (await response
      .clone()
      .json()
      .catch(() => null)) as { error?: string; connect_url?: string } | null
    if (data?.error === "needs_connect") {
      throw new GithubNeedsConnectError(data.connect_url ?? "/oauth/github/connect")
    }
  }
  if (!response.ok) {
    throw new Error(await readErrorDetail(response, `GitHub request failed (${response.status}).`))
  }
  return response
}

/// #1135: the newer server adds who you're connected as and when, and the
/// projects whose issue sync rides on your connection. An older one answers
/// `{connected}` only (no disconnect route either).
export type GithubMe = {
  connected: boolean
  login?: string | null
  connected_at?: string | null
  scopes?: string[] | null
  projects_tracking?: { id: number; name: string }[]
}

export async function fetchGithubMe(): Promise<GithubMe> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/github/me`, {
    credentials: "include",
    headers: bearerHeaders(),
  })
  if (!response.ok) throw new Error(await readErrorDetail(response, "Could not check GitHub status."))
  return readJson(response)
}

export class GithubPasswordRequired extends Error {}

/// #1135: disconnect GitHub. Your password is required: an account made
/// through GitHub has a random one, and disconnecting it would lock you out,
/// so the server refuses (403 `password_required`) until you've set one.
export async function disconnectGithub(password: string): Promise<{ disconnected: boolean; projects_tracking: { id: number; name: string }[] }> {
  const response = await fetch(`${API_BASE_URL}/api/taskflow/github/me`, {
    method: "DELETE",
    credentials: "include",
    headers: bearerHeaders(),
    body: JSON.stringify({ password }),
  })
  if (response.status === 403) {
    const body = (await response.json().catch(() => null)) as { error?: string; detail?: string } | null
    if (body?.error === "password_required") throw new GithubPasswordRequired(body.detail || "That password isn't right. If you've never set one, set a password first, then disconnect.")
  }
  if (response.status === 429) {
    const body = (await response.json().catch(() => null)) as { detail?: string } | null
    throw new Error(body?.detail || "Too many tries. Wait a few minutes and try again.")
  }
  if (!response.ok) throw new Error(await readErrorDetail(response, "Couldn't disconnect GitHub."))
  return readJson(response)
}

export async function fetchGithubProjectStatus(projectId: number): Promise<GithubProjectStatus> {
  const response = await fetch(
    `${API_BASE_URL}/api/taskflow/github/projects/${projectId}/status`,
    { credentials: "include", headers: bearerHeaders() },
  )
  if (!response.ok) throw new Error(await readErrorDetail(response, "Could not load GitHub status."))
  return readJson(response)
}

export async function linkGithubProject(
  projectId: number,
  repo: string,
): Promise<{ github_repo: string }> {
  const response = await githubMutate(`/api/taskflow/github/projects/${projectId}/link`, { repo })
  return readJson(response)
}

// #606: a project may link several repos. The first one added also becomes the
// default (the backend mirrors `TaskflowProject.github_repo`), so "add" is the
// one call the UI needs to link a project at all.
export async function addGithubProjectRepo(
  projectId: number,
  repo: string,
): Promise<{ ok: true; repo: string; is_default: boolean }> {
  const response = await githubMutate(`/api/taskflow/github/projects/${projectId}/repos`, { repo })
  return readJson(response)
}

export async function removeGithubProjectRepo(
  projectId: number,
  repo: string,
): Promise<{ ok: true; removed: string }> {
  const response = await githubMutate(`/api/taskflow/github/projects/${projectId}/repos/remove`, { repo })
  return readJson(response)
}

export async function setDefaultGithubProjectRepo(
  projectId: number,
  repo: string,
): Promise<{ ok: true; repo: string }> {
  const response = await githubMutate(`/api/taskflow/github/projects/${projectId}/repos/default`, { repo })
  return readJson(response)
}

export async function publishTaskAsIssue(
  projectId: number,
  taskId: number,
): Promise<{ issue_number: number; issue_url: string }> {
  const response = await githubMutate(
    `/api/taskflow/github/projects/${projectId}/tasks/${taskId}/publish`,
  )
  return readJson(response)
}

export async function commentOnIssueAsMe(
  projectId: number,
  taskId: number,
  body: string,
): Promise<void> {
  await githubMutate(`/api/taskflow/github/projects/${projectId}/tasks/${taskId}/comment`, { body })
}

export async function setGithubPostAsMe(
  projectId: number,
  postAsMe: boolean,
): Promise<{ post_as_me: boolean }> {
  const response = await githubMutate(`/api/taskflow/github/projects/${projectId}/pref`, {
    post_as_me: postAsMe,
  })
  return readJson(response)
}

/** Owner/admin: toggle per-project auto-mirror of comments to the linked issue. */
export async function setGithubAutoMirror(
  projectId: number,
  enabled: boolean,
): Promise<{ auto_mirror: boolean }> {
  const response = await githubMutate(`/api/taskflow/github/projects/${projectId}/auto-mirror`, {
    enabled,
  })
  return readJson(response)
}

// --- Dashboard stats ---------------------------------------------------------

export type StatsRange = "7d" | "30d" | "90d" | "all"
export type MemberSeconds = { kind: "user" | "agent"; id: number; label: string; seconds: number }
export type MemberCount = { kind: "user" | "agent"; id: number; label: string; count: number }
export type ProjectStats = {
  range: string
  generated_at: string
  worked_per_member: MemberSeconds[]
  tasks_closed_by_day: { day: string; count: number }[]
  activity_by_tool: { tool: string; count: number }[]
  activity_by_member: MemberCount[]
  totals: { closed_in_range: number; open_now: number; active_members: number }
}

/** Project insights for the dashboard. Session-auth; 404 if not a member. */
export async function fetchProjectStats(projectId: number, range: StatsRange): Promise<ProjectStats> {
  const res = await fetch(
    `${API_BASE_URL}/api/taskflow/projects/${projectId}/stats?range=${range}`,
    { headers: bearerHeaders(), credentials: "include" },
  )
  if (!res.ok) throw new Error(`Could not load dashboard stats (${res.status})`)
  return readJson<ProjectStats>(res)
}
