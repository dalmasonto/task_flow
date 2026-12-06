/// The Design Surface (§9.1): toolbar, left panel, infinite canvas, right
/// panel. The canvas is the hero — everything else stays quiet and collapsible.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { DESIGN_CHAT_PANEL, DESIGN_SIDE_PANEL, usePanelOpen } from "@/components/panels/panel-width"
import { ResizeHandle } from "@/components/panels/resize-handle"
import { useSidePanels } from "@/components/panels/use-side-panels"
import { RoomConversation } from "@/v3/chat/RoomConversation"

import { sandboxTokenIsFresh, sandboxTokenSource } from "@/lib/sandbox-token"
import {
  ChevronDownIcon,
  ColumnsIcon,
  KanbanSquareIcon,
  MessageSquarePlusIcon,
  EyeIcon,
  EyeOffIcon,
  DownloadIcon,
  HandIcon,
  LayoutGridIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  SmartphoneIcon,
  TabletSmartphoneIcon,
  MonitorSmartphoneIcon,
  MoreHorizontalIcon,
  HistoryIcon,
  MousePointer2Icon,
  RowsIcon,
  ScanIcon,
  WorkflowIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react"

import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { ThemeSwitcher } from "./theme-switcher"
import { manifestThemes, resolveActiveTheme, themeAppearance, themeBackground } from "./theme-options"
import { ExportDialog } from "./export/export-dialog"
import { exportDress } from "./export/export-plan"
import { setCanvasFrameMode, type CanvasFrameMode } from "@/lib/design-frames"
import { flowPositions, type FlowDoc } from "./flow/flow-layout"
import {
  fetchDesignComments,
  fetchDesignAgents,
  fetchDesignFiles,
  type DesignFileSummary,
  dispatchDesignComments,
  type DesignAgent,
  fetchDesignManifest,
  fetchDesignTrash,
  fetchLayout,
  fetchSandboxToken,
  restoreDesignFile,
  saveLayout,
  trashDesignPage,
  type ComponentEntry,
  type DesignComment,
  type DesignManifest,
  type TrashedDesignFile,
  sandboxUrl,
} from "@/lib/design-api"
import { ResourceEditor } from "@/pages/design/resource-editor"
import { TokenEditor } from "@/pages/design/token-editor"
import { taskflowTables, type TaskflowWorkspace } from "@/lib/taskflow-api"
import { onDesignRealtimeEvent } from "@/lib/design-realtime"
import { useAgentChat } from "@/components/chat/use-agent-chat"
import { findDesignRoomChat, isAgentOnline } from "@/lib/live-mappers"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { type AgentMessage, type Project } from "@/lib/workspace-view"
import { type AuthUser } from "@/lib/auth-api"
import { type DesignRef } from "@/lib/design-ref"
import {
  DEFAULT_DEVICE_ID,
  DEVICE_PRESETS,
  DEVICE_GROUP_LABELS,
  HEADER_H,
  RESPONSIVE_REVIEW_DEVICES,
  artboardKey,
  boardsForView,
  boardContentOrigin,
  deviceById,
  type Artboard,
  type DeviceGroup,
  boardWidth,
  boardHeight,
} from "@/lib/design-devices"
import {
  CANVAS_VIEWS,
  DEFAULT_LAYOUT,
  filterRouteOrder,
  pageLabel,
  resolveRouteOrder,
  type CanvasView,
  type LayoutDoc,
} from "@/lib/design-layout"
import { appOfRoute, appsOf, appHome, isAppSlug, layoutForApp, mergeAppLayout, routesInApp } from "@/lib/design-apps"
import { AppSwitcher } from "./app-switcher"
import {
  DesignCanvas,
  FOCUS_BOARD_EVENT,
  MAX_SCALE,
  MIN_SCALE,
  ZOOM_STEP,
  type CanvasTransform,
} from "./design-canvas"
import { fitTransform } from "./canvas-view"
import { toolForKey, type CanvasTool } from "./canvas-tools"
import { CommentPins, DesignInspector } from "./design-inspector"
import { CommentPopover, CommentsPanel, DispatchCards, PinThread } from "./comments-panel"
import { useCommentAgent } from "./use-comment-agent"
import { bucketCounts, parseDesignReview, pinLabels } from "./comment-flow-logic"
import { beingEdited, commentCountsByRoute } from "./pages-filter-logic"
import { boardForComment, commentRoute } from "./design-comments"
import { sanitizeSelection, widenSelection, pinNumber, type SelectionState } from "./design-selection"
import {
  addSelection,
  removeSelection,
  replaceSelection,
  type SelectionList,
} from "./selection-list"
import { CommandPalette, type PaletteItem } from "./design-palette"
import { nextDesignTab, type DesignTab } from "./design-tabs"
import { readUIState, writeUIState } from "./design-ui-state"
import { dropMissingRoutes, shouldSeedRoutes } from "./design-view"
import { ComponentDialog } from "./component-dialog"
import { VersionHistoryDialog } from "./version-history-dialog"
import { CompareDrawer } from "./compare-drawer"
import { PagesPanel } from "./pages-panel"
import { createContentEpoch, eventAffectedRoutes, invalidatedBoardKeys } from "./content-epoch"
import { invalidateRoutes, routeVisualStamps } from "./design-snapshots"
import { readCachedManifest, writeCachedManifest } from "./design-cache"

/** A selection plus the board it was captured on — the key the canvas overlay
 *  draws its rect against and the frame `design:flash` posts into. */
type PickedSelection = SelectionState & { boardKey: string }

const FRAME_MODE_KEY = "taskflow.design.frame-mode"

/// The viewer's saved frame mode. The older on/off setting still counts: a
/// viewer who had turned frames off keeps the plain outline.
function readFrameMode(): CanvasFrameMode {
  try {
    const saved = window.localStorage.getItem(FRAME_MODE_KEY)
    if (saved === "device" || saved === "classic" || saved === "outline") return saved
    return window.localStorage.getItem("taskflow.design.frames") === "0" ? "outline" : "device"
  } catch {
    return "device"
  }
}

const NO_COMMENTS: DesignComment[] = []

export function DesignSurfacePage({
  projectId,
  project,
  liveWorkspace,
  currentUser,
  onWorkspaceUpdate,
  onRefreshWorkspace,
  onComposeTask,
  onOpenBoard,
}: {
  projectId: number | null
  project: Project | null
  liveWorkspace: TaskflowWorkspace | null
  currentUser: AuthUser | null
  onWorkspaceUpdate: (updater: (workspace: TaskflowWorkspace) => TaskflowWorkspace) => void
  onRefreshWorkspace: () => Promise<void>
  onComposeTask: (body: string) => void
  /// #662: open the project board as a dialog, without leaving this page.
  onOpenBoard?: () => void
}) {
  const [fullManifest, setManifest] = useState<DesignManifest | null>(null)
  // #1061: the app on screen (null: the default app). Everything below that
  // reads `manifest` sees only this app's pages; `fullManifest` is the project.
  const [currentApp, setCurrentAppState] = useState<string | null>(null)
  const manifest = useMemo(
    () => (fullManifest ? { ...fullManifest, routes: routesInApp(fullManifest.routes, currentApp) } : null),
    [fullManifest, currentApp],
  )
  const appRouteSet = useMemo(() => new Set((manifest?.routes ?? []).map((r) => r.path)), [manifest])
  // Remembered per project in this browser: you come back to the app you left.
  const setCurrentApp = useCallback(
    (app: string | null) => {
      setCurrentAppState(app)
      if (!projectId) return
      try {
        if (app) localStorage.setItem(`taskflow.design.app.${projectId}`, app)
        else localStorage.removeItem(`taskflow.design.app.${projectId}`)
      } catch {
        // Private window: remembered for this visit only.
      }
    },
    [projectId],
  )
  // On a project change, the app you last had open there (adjusting state
  // while rendering, React's pattern for state that follows a prop).
  const [appFor, setAppFor] = useState<number | null>(null)
  if (appFor !== projectId) {
    setAppFor(projectId)
    setCurrentAppState(storedApp(projectId))
  }
  /** #520: which page's version history is open, by route (null = closed). */
  const [historyRoute, setHistoryRoute] = useState<string | null>(null)
  /** #665: per-route snapshot stamps — the versions a cached board image must
   *  still match to be shown (see `design-snapshots.ts`). Recomputed with the
   *  manifest; an empty map while it loads means boards capture but never
   *  present a stale image. */
  const snapshotStamps = useMemo(
    () => (manifest ? routeVisualStamps(manifest) : new Map<string, string>()),
    [manifest],
  )
  // #501: the project's trashed PAGES, for the Pages panel's Trash section.
  // Keyed by project so a list read for the previous project is never shown.
  const [trashState, setTrashState] = useState<{ project: number; files: TrashedDesignFile[] } | null>(null)
  const trash = trashState && trashState.project === projectId ? trashState.files : []
  const [sandboxToken, setSandboxToken] = useState<string | null>(null)
  // The ONE place a token is minted. A token lives ten minutes
  // (`lib/sandbox-token.ts`), and a canvas left open, an export of a hundred
  // screens or a single download near the end of that window all outlive
  // one — so everything that composes a sandbox URL asks the source, which
  // answers the token it has while that is fresh and mints ahead of the
  // expiry otherwise. Every mint lands in state, and the boards remount onto
  // it (an expected remount: see `design-route.ts` on `frameSrc`).
  const tokenSource = useMemo(
    () => (projectId ? sandboxTokenSource(null, () => fetchSandboxToken(projectId), undefined, setSandboxToken) : null),
    [projectId],
  )
  const getSandboxToken = useCallback(
    () => (tokenSource ? tokenSource() : Promise.reject(new Error("No project is open."))),
    [tokenSource],
  )
  // Keep the canvas's own token ahead of its expiry, so a board's links keep
  // answering through a long sitting. Checked on a short tick and whenever the
  // tab comes back into view — a tab left in the background for an hour has a
  // token long dead by the time anyone looks at it.
  useEffect(() => {
    if (!tokenSource) return
    const check = () => {
      if (document.visibilityState !== "visible") return
      if (sandboxToken && !sandboxTokenIsFresh(sandboxToken)) void tokenSource().catch(() => null)
    }
    const timer = window.setInterval(check, 30_000)
    document.addEventListener("visibilitychange", check)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", check)
    }
  }, [tokenSource, sandboxToken])
  const [error, setError] = useState<string | null>(null)
  const [transform, setTransform] = useState<CanvasTransform>({ x: 40, y: 40, scale: 0.6 })
  const [deviceIds, setDeviceIds] = useState<string[]>([DEFAULT_DEVICE_ID])
  const [picking, setPicking] = useState(false)
  // #5945: the Comment tool (C). On, each pick opens the comment box at the
  // element; it stays on until Esc or another tool, as designed.
  const [commentMode, setCommentMode] = useState(false)
  const commentModeRef = useRef(false)
  useEffect(() => {
    commentModeRef.current = commentMode
  })
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [threadFor, setThreadFor] = useState<number | null>(null)
  // Comments queued with "Add to batch", sent together from the toolbar.
  const [batch, setBatch] = useState<number[]>([])
  const [canvasTool, setCanvasTool] = useState<CanvasTool>("select")
  const [theme, setTheme] = useState("light")
  // #619: the project's themes (light first) come from the manifest, so a
  // token save updates the switcher live. `theme` stays the user's choice (and
  // is what gets persisted); what renders is that choice while it exists, else light.
  const themeOptions = useMemo(() => manifestThemes(manifest), [manifest])
  const activeTheme = resolveActiveTheme(theme, themeOptions)
  // #626: what the device frames colour their status bar and color-scheme by.
  const activeAppearance = themeAppearance(themeOptions, activeTheme)
  const activeThemeBackground = themeBackground(themeOptions, activeTheme)
  /** The canvas's content invalidation, committed once per burst of server-side
   *  file changes. A SCOPED change (`routes`) bumps only the boards of the
   *  routes it names — layered on `boardEpochs` below, the same per-board
   *  counters a Reload uses — while an unscoped one (`routes: null`: tokens
   *  when the backend cannot enumerate, an older backend, a payload this build
   *  cannot read) moves this global epoch and remounts everything. It is part
   *  of EVERY frame's key, which is why nothing here writes it directly: a
   *  burst of writes must reach it ONCE. All writers below go through
   *  `contentEpochGate`, whose trailing-edge settle is `settle-gate` (the
   *  canvas's pan/zoom gate, imported rather than reimplemented — see
   *  `content-epoch.ts` for the full mechanism, including how a burst's routes
   *  are UNIONED before the gate's replace semantics can drop them). */
  const [contentEpoch, setContentEpoch] = useState(0)
  const [contentEpochGate] = useState(() => createContentEpoch())
  /** The viewport a scoped commit resolves against — which routes are open, at
   *  which devices. Held in a REF rather than read from the commit's closure
   *  because the commit fires from a TIMER that outlives the render which
   *  armed the gate: by commit time the human may have opened or closed routes
   *  (or switched devices), and the bump must land on the boards open NOW.
   *  Synced after every render by the effect below. */
  const scopedInvalidationRef = useRef<{ openRoutes: string[]; deviceIds: string[] }>({
    openRoutes: [],
    deviceIds: [],
  })
  // Set ONCE, not per render — unlike the canvas's transform gate, whose commit
  // is a PROP and can change identity. The commit closes over `setContentEpoch`
  // (a `useState` setter, stable for the life of the component) plus a ref, so
  // a later render cannot leave a stale callback behind. A LAYOUT effect, so
  // the commit is in place before the subscription below (a passive effect,
  // therefore later) can deliver an event: a settle that fires with no commit
  // set throws rather than dropping the bump.
  /** Per-board remount epochs (see the note further down). Declared before
   *  the settle gate below, which bumps it. */
  const [boardEpochs, setBoardEpochs] = useState<Map<string, number>>(new Map())
  useLayoutEffect(() => {
    contentEpochGate.setCommit((change) => {
      if (change.routes === null) {
        setContentEpoch(change.epoch)
        return
      }
      const { openRoutes: open, deviceIds: devices } = scopedInvalidationRef.current
      const keys = invalidatedBoardKeys(change.routes, open, devices)
      if (keys.length === 0) return
      setBoardEpochs((current) => {
        const next = new Map(current)
        for (const key of keys) next.set(key, (next.get(key) ?? 0) + 1)
        return next
      })
    })
  }, [contentEpochGate])
  // A pending bump must not outlive its subscriber: committing after this page
  // has gone (or after a project switch) would remount a canvas nobody is
  // looking at. Mirrors the canvas's own gate cleanup, with one difference —
  // `projectId` is in the dep list because THIS component survives a switch
  // (the design route is a static path with no `key`, so only the prop changes):
  // without it the cleanup runs on unmount alone, and a file event landing
  // inside the settle window of a switch would remount every board on the
  // project the user just arrived at, right after those frames mounted.
  useEffect(() => () => contentEpochGate.cancel(), [contentEpochGate, projectId])
  /** One counter per board, layered ON TOP of the global `contentEpoch` above.
   *  A server-side file change remounts everything (that epoch), while a single
   *  board's Reload must remount only that board — without this overlay, one
   *  click would reload every frame on the canvas. The state lives HERE, on the
   *  surface, because the surface owns the actions. */
  // (boardEpochs is declared above the settle gate, which bumps it.)
  const [comments, setComments] = useState<DesignComment[]>([])
  /** Every selection on the canvas, plus which row of them is active. The
   *  ACTIVE one is "the selection" for every other surface in this file — the
   *  canvas overlay, the chat rail's context chip, the Inspector's breadcrumb
   *  and its comment form — and the list operations that maintain it (the
   *  dedupe, a removal, and the active index after either) live in
   *  `selection-list`, where they are unit-tested.
   *
   *  A selection can be captured on ANY page open on the canvas, so the board it
   *  came from travels with it: the overlay rect is drawn in that board's
   *  coordinates, and `design:flash` resolves the path inside that frame. It is
   *  not re-derivable from the route, which is open on several devices at once. */
  const [selections, setSelections] = useState<SelectionList<PickedSelection>>({
    list: [],
    active: -1,
  })
  // The active row, or nothing to inspect. `-1` is the empty list's active
  // index (see `selection-list`), and this line is the only place it is read.
  const selection = selections.active >= 0 ? (selections.list[selections.active] ?? null) : null
  const canvasContainerRef = useRef<HTMLDivElement>(null)
  // Which pages are open on the canvas — one ROW per open route. Seeded to
  // every route once per project (see the hydration effect below); after that,
  // purely user-driven (PagesPanel / row close button).
  //
  // It is kept in MANIFEST order, and that still matters now that the boards are
  // drawn in the document's FLOW: `resolveRouteOrder` appends the pages the flow
  // does not name in the order it is handed, so this list is what gives them
  // their order. It is deliberately NOT the flow itself — the flow is shared
  // (`layout`), and this is per-user viewport state.
  // #1061: which boards are open, across ALL apps (persisted as one list);
  // `openRoutes` is the slice for the app on screen, and its setter only
  // rewrites that slice, so switching apps never closes another app's boards.
  const [allOpenRoutes, setAllOpenRoutes] = useState<string[]>([])
  const openRoutes = useMemo(() => allOpenRoutes.filter((r) => appRouteSet.has(r)), [allOpenRoutes, appRouteSet])
  const setOpenRoutes = useCallback(
    (next: string[] | ((current: string[]) => string[])) =>
      setAllOpenRoutes((all) => {
        const slice = all.filter((r) => appRouteSet.has(r))
        const nextSlice = (typeof next === "function" ? next(slice) : next).filter((r) => appRouteSet.has(r))
        if (nextSlice.length === slice.length && nextSlice.every((r, i) => r === slice[i])) return all
        return [...all.filter((r) => !appRouteSet.has(r)), ...nextSlice]
      }),
    [appRouteSet],
  )
  // No dep array on purpose: `openRoutes` and `deviceIds` are read fresh every
  // render, and a scoped commit firing from a timer (see the gate's commit
  // above) must resolve against THIS render's viewport, not the one that armed
  // the gate. A dependency array of `[openRoutes, deviceIds]` would be
  // equivalent but easy to under-specify the day a third input joins.
  useEffect(() => {
    scopedInvalidationRef.current = { openRoutes, deviceIds }
  })
  const seededProjectRef = useRef<number | null>(null)
  /** The SHARED arrangement (view + groups + page labels). Server-owned; see
   *  `design-layout`. */
  const [fullLayout, setLayout] = useState<LayoutDoc>(DEFAULT_LAYOUT)
  // #1061: the arrangement as this app's screens see it (other apps' groups
  // left out); every save is merged back into `fullLayout` by `updateLayout`.
  const layout = useMemo(() => layoutForApp(fullLayout, [...appRouteSet]), [fullLayout, appRouteSet])
  const appsList = useMemo(() => appsOf(fullManifest?.routes ?? [], fullLayout.apps), [fullManifest, fullLayout.apps])
  /** False until the per-user viewport has been read from Dexie. Writes are
   *  suppressed until then so a blank first render cannot overwrite it. */
  const hydratedRef = useRef(false)
  /** Which project that read was for. The id survives a manifest refetch (so
   *  hydration stays once-per-project) while `hydratedRef` only flips once the
   *  read FINISHED — together they are the hydration guard and the write gate,
   *  and both are cleared on a project change (see the manifest-load effect). */
  const hydratedProjectRef = useRef<number | null>(null)
  // Artboards are DERIVED, never stored: `boardsForView` is pure, so the same
  // (layout, openRoutes, deviceIds) always produces the same boards in the same
  // `route@device`-keyed shape DesignCanvas/selection/pins already expect.
  // `layout` carries the flow, so an explicit reorder is in these deps and
  // redraws the boards in the new sequence — which is the point of the feature,
  // and the one edit allowed to move them (see `boardsForView`).
  // What each board wears (the toolbar's Frames / Classic toggles), per
  // viewer. Set into the board-size rules BEFORE the boards are derived, and
  // listed in their deps, so a change re-lays the canvas at the new sizes.
  const [frameMode, setFrameMode] = useState<CanvasFrameMode>(readFrameMode)
  setCanvasFrameMode(frameMode)
  // Frames and Classic are exclusive: turning one on turns the other off, and
  // turning the lit one off leaves the plain outline.
  const toggleFrameMode = (mode: Exclude<CanvasFrameMode, "outline">) => {
    setFrameMode((current) => {
      const next: CanvasFrameMode = current === mode ? "outline" : mode
      try {
        window.localStorage.setItem(FRAME_MODE_KEY, next)
      } catch {
        /* a convenience — the toggle still works for this visit */
      }
      return next
    })
  }

  const artboards = useMemo(
    () =>
      layout.view === "flow"
        ? flowBoards(layout, openRoutes, deviceIds[0] ?? DEFAULT_DEVICE_ID)
        : boardsForView(layout, openRoutes, deviceIds),
    // `frameMode` is read through `setCanvasFrameMode`, not in this body, so
    // the hooks lint cannot see why it is here: it changes every board's size.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layout, openRoutes, deviceIds, frameMode],
  )

  /// #520: the manifest entry for the page whose history is open — its `file`
  /// is what the versions endpoints are keyed by. Null when the route has no
  /// entry (never for an open board, but a stale route must not crash the
  /// dialog).
  const historyEntry = useMemo(
    () => (historyRoute ? (manifest?.routes.find((r) => r.path === historyRoute) ?? null) : null),
    [historyRoute, manifest],
  )
  /// A restore already broadcasts on the realtime feed (this browser included),
  /// so this only keeps the panel's own reads current without waiting for the
  /// echo.
  const refreshManifestNow = useCallback(() => {
    if (projectId === null) return
    void fetchDesignManifest(projectId)
      .then((m) => setManifest(m))
      .catch(() => null)
  }, [projectId])

  const refreshComments = useCallback(() => {
    if (!projectId) return
    fetchDesignComments(projectId).then(setComments).catch(() => null)
  }, [projectId])

  useEffect(() => {
    refreshComments()
  }, [refreshComments])

  // #5945: who comments can go to, and whether each is online.
  const [designAgents, setDesignAgents] = useState<DesignAgent[]>([])
  useEffect(() => {
    if (!projectId) return
    let live = true
    fetchDesignAgents(projectId)
      .then((rows) => live && setDesignAgents(rows))
      .catch(() => null)
    return () => {
      live = false
    }
  }, [projectId])
  const livenessNow = useLivenessNow()
  const agentInfo = useCallback(
    (id: number | null) => {
      if (id == null) return null
      const name = designAgents.find((a) => a.id === id)?.display_name ?? liveWorkspace?.agents.find((a) => a.id === id)?.display_name
      if (!name) return null
      const online = liveWorkspace ? isAgentOnline(id, liveWorkspace.agents, liveWorkspace.agentSessions, livenessNow) : false
      return { name, online }
    },
    [designAgents, liveWorkspace, livenessNow],
  )
  const [batchAgent] = useCommentAgent(designAgents)
  const commentLabels = useMemo(() => pinLabels(comments), [comments])
  const commentCounts = useMemo(() => bucketCounts(comments), [comments])
  // #5945: the Pages tab's "With comments" and "Being edited" filters. Files
  // are re-read whenever the manifest's revision moves (every design write).
  const [pagesFilter, setPagesFilter] = useState<"all" | "comments" | "editing">("all")
  const [designFiles, setDesignFiles] = useState<DesignFileSummary[]>([])
  const manifestRevision = manifest?.revision
  useEffect(() => {
    if (!projectId) return
    let live = true
    fetchDesignFiles(projectId)
      .then((f) => live && setDesignFiles(f))
      .catch(() => null)
    return () => {
      live = false
    }
  }, [projectId, manifestRevision])
  const pagesWithComments = useMemo(() => commentCountsByRoute(comments), [comments])
  const agentNameSet = useMemo(() => new Set((liveWorkspace?.agents ?? []).map((a) => a.display_name)), [liveWorkspace?.agents])
  const pagesBeingEdited = useMemo(() => beingEdited(manifest?.routes ?? [], designFiles, agentNameSet, livenessNow), [manifest?.routes, designFiles, agentNameSet, livenessNow])
  const sendBatch = async () => {
    if (!projectId || !batch.length) return
    if (batchAgent == null) {
      setCanvasNotice({ text: "Link an agent to this project to send comments.", tone: "error" })
      return
    }
    try {
      const { sent_comment_ids } = await dispatchDesignComments(projectId, batch, batchAgent)
      setCanvasNotice({ text: `Sent ${sent_comment_ids.length} ${sent_comment_ids.length === 1 ? "comment" : "comments"} to ${designAgents.find((a) => a.id === batchAgent)?.display_name ?? "the agent"}.`, tone: "info" })
      setBatch([])
    } catch (e) {
      setCanvasNotice({ text: e instanceof Error ? e.message : "Couldn't send the batch.", tone: "error" })
      setBatch([])
    }
    refreshComments()
  }

  // Design realtime: file writes remount artboards; comment updates refresh
  // pins; a layout change means another viewer re-arranged the canvas. These
  // ride the ONE app-level SSE stream (App.tsx) and are fanned out here via the
  // design-realtime bus. Opening a second EventSource for this page would hold
  // an HTTP/1.1 slot for its whole life and wedge realtime app-wide (see
  // ProfilePage.tsx) — which is exactly why chat stopped autoloading here.
  useEffect(() => {
    if (!projectId) return
    // #501: a file write can ADD a page (`design_write_page` creates the route),
    // and the Pages panel lists the manifest, which was read once per project.
    // Re-read it on file events, trailing-debounced so an agent's burst of
    // writes is one request. `cancelled` drops a read that lands after a
    // project switch.
    let cancelled = false
    let manifestTimer: ReturnType<typeof setTimeout> | null = null
    const refreshManifest = () => {
      if (manifestTimer) clearTimeout(manifestTimer)
      manifestTimer = setTimeout(() => {
        manifestTimer = null
        void fetchDesignManifest(projectId)
          .then((m) => {
            if (!cancelled) setManifest(m)
          })
          .catch(() => null)
        // A trash or a restore is a file event too, and the Trash section
        // lists exactly what the manifest stopped (or started) listing.
        void fetchDesignTrash(projectId)
          .then((files) => {
            if (!cancelled) setTrashState({ project: projectId, files: files.filter((file) => file.route != null) })
          })
          .catch(() => null)
      }, 300)
    }
    const unsubscribe = onDesignRealtimeEvent((event) => {
      if (event.table === taskflowTables.designFiles) {
        refreshManifest()
        // The widened payload (#665) names the routes whose render changed, so
        // only their boards remount. `eventAffectedRoutes` answers null for an
        // id-only event (an older backend, a payload this build cannot read) —
        // the gate then widens the burst to the whole canvas, the behavior
        // every design-file event produced before the widening. Either way the
        // burst is ONE commit: an agent's edits land as one remount of their
        // routes, not one remount per write.
        const affected = eventAffectedRoutes(event)
        contentEpochGate.fileChanged(affected)
        // #665: cached board snapshots of the same routes are stale the moment
        // this event arrives — dropped here rather than left to the stamp,
        // because the stamp cannot move until the refreshed manifest lands,
        // and a just-written page showing its old picture in that window is
        // exactly the "stale but pretty" failure the cache must not have.
        // (null = the event could not be scoped: drop the whole project's.)
        invalidateRoutes(projectId, affected)
      } else if (event.table === taskflowTables.designComments) {
        refreshComments()
      } else if (event.table === taskflowTables.designLayout) {
        // The arrangement is SHARED (view + groups), so adopt the other
        // viewer's copy. Only `layout` is replaced: the viewport half of the
        // state — open pages, devices, transform, tool, tab, theme — is
        // per-user and deliberately left alone. Last write wins, matching
        // `PUT .../layout`; a failed read leaves the current arrangement up
        // rather than blanking the canvas.
        void fetchLayout(projectId).then(setLayout).catch(() => null)
      }
    })
    return () => {
      cancelled = true
      if (manifestTimer) clearTimeout(manifestTimer)
      unsubscribe()
    }
  }, [projectId, refreshComments, contentEpochGate])

  // --- load manifest + token + shared layout --------------------------------
  useEffect(() => {
    if (!projectId) return
    // Nothing has been read or seeded for a freshly-loaded project, and the
    // write gate starts shut. Clearing that state HERE — this effect is
    // declared above the hydration and persistence effects, so the clears land
    // before either of them runs in this same commit — is what keeps an A→B
    // switch from writing A's viewport into B's record.
    hydratedRef.current = false
    hydratedProjectRef.current = null
    let cancelled = false
    // #665: paint the last-known manifest from IndexedDB FIRST — at 500 files
    // it is the one document that makes opening the design page wait on the
    // network — then let the fetch below replace it. Guarded on the manifest's
    // own project id so a record from the project we just left can never be
    // painted over the one we arrived at.
    void readCachedManifest(projectId).then((cached) => {
      if (cancelled || !cached || cached.manifest.project !== projectId) return
      setManifest((current) => (current && current.project === projectId ? current : cached.manifest))
    })
    Promise.all([
      fetchDesignManifest(projectId),
      getSandboxToken(),
      fetchLayout(projectId),
    ])
      .then(([m, token, doc]) => {
        if (cancelled) return
        setManifest(m)
        // Revalidate the cache with what the server actually has. Fire and
        // forget: a manifest that cannot be cached is a slower next visit.
        void writeCachedManifest(projectId, m.revision, m)
        setSandboxToken(token)
        setLayout(doc)
        setError(null)
      })
      .catch((err: Error) => !cancelled && setError(err.message))
    // #501: best-effort — a trash that cannot load is an empty section, not a
    // broken canvas.
    void fetchDesignTrash(projectId)
      .then((files) => {
        if (!cancelled) setTrashState({ project: projectId, files: files.filter((file) => file.route != null) })
      })
      .catch(() => null)
    return () => {
      cancelled = true
    }
  }, [projectId, getSandboxToken])

  const [paletteOpen, setPaletteOpen] = useState(false)
  // #507: the export dialog.
  const [exportOpen, setExportOpen] = useState(false)
  // #523: the Compare drawer — unsaved token variants rendered as one grid.
  const [compareOpen, setCompareOpen] = useState(false)
  // A short status over the canvas (a single-screen download in progress, or
  // why it failed). Cleared by the action that set it, or dismissed.
  const [canvasNotice, setCanvasNotice] = useState<{ text: string; tone: "info" | "error" } | null>(null)

  // #509: the chat rail and the right panel can be closed. Wide screens start
  // with both open, beside the canvas; below `lg` they start closed and open
  // as overlays over the canvas, one at a time. The choice is a per-viewer
  // convenience, so it lives in localStorage (per breakpoint class), never in
  // the shared UI-state record.
  // Remembered per user in IndexedDB (taskflow_design_ui.panelPrefs), per
  // breakpoint class, with a localStorage mirror for the first paint.
  const screenClass = isWideScreen() ? "wide" : "narrow"
  const [chatOpen, setChatOpen] = usePanelOpen(`design.chat.${screenClass}`, currentUser?.id ?? null, screenClass === "wide")
  const [panelOpen, setPanelOpen] = usePanelOpen(`design.panel.${screenClass}`, currentUser?.id ?? null, screenClass === "wide")
  const [showPins, setShowPins] = usePanelOpen("design.commentPins", currentUser?.id ?? null, true)
  // #1083: both side panels resizable (same default width, remembered per
  // user with the canvas settings in taskflow_design_ui).
  const { rowRef: panelRow, leftWidth: chatWidth, rightWidth: sideWidth, leftHandle: chatHandle, rightHandle: sideHandle } = useSidePanels(
    DESIGN_CHAT_PANEL,
    DESIGN_SIDE_PANEL,
    currentUser?.id ?? null,
    { left: chatOpen, right: panelOpen },
  )
  const togglePanel = (which: "chat" | "panel") => {
    const set = which === "chat" ? setChatOpen : setPanelOpen
    const other = which === "chat" ? setPanelOpen : setChatOpen
    set((open) => {
      const next = !open
      // Two overlays would cover the whole canvas on a phone.
      if (next && !isWideScreen()) other(false)
      return next
    })
  }

  // Right panel tab: defaults to Pages, and auto-switches to Inspect the
  // moment an element is picked on the canvas (a newly-appeared selection) —
  // see `nextDesignTab`. `hadSelectionRef` tracks the previous render's
  // selection presence so the effect can tell "just appeared" apart from
  // "already there" without re-running on every unrelated selection field.
  const [rightTab, setRightTab] = useState<DesignTab>(() => nextDesignTab(false, "", false) as DesignTab)
  const hadSelectionRef = useRef(false)
  useEffect(() => {
    const hasSelection = selection != null
    setRightTab((current) => nextDesignTab(hadSelectionRef.current, current, hasSelection) as DesignTab)
    hadSelectionRef.current = hasSelection
  }, [selection])

  // #5907 item 7 / #5945: the Comment tool. Turning it on shows the Inspect
  // tab straight away (on a wide screen the side panel opens too; on a phone
  // it would cover the canvas), and arms picking: each element clicked opens
  // the comment box there. Off again with C, Esc or another tool.
  const togglePick = () => {
    if (!commentMode) {
      setRightTab("inspect")
      if (isWideScreen()) {
        setPanelOpen(true)
      }
      setCommentMode(true)
      setPicking(true)
    } else {
      setCommentMode(false)
      setPicking(false)
      setPopoverOpen(false)
    }
  }
  const closePopover = () => {
    setPopoverOpen(false)
    // The tool stays on: arm the next pick.
    if (commentMode) setPicking(true)
  }
  // The keyboard listener is bound once, so it calls the latest toggle by ref.
  const togglePickRef = useRef(togglePick)
  useEffect(() => {
    togglePickRef.current = togglePick
  })

  // --- hydrate the per-user viewport, then seed if nothing was stored -------
  // Runs at most ONCE per project. Without the guard the effect would re-run
  // whenever `manifest` changes identity and overwrite the user's live edits
  // with the (debounced, therefore stale) stored copy.
  useEffect(() => {
    if (!projectId || !currentUser || !fullManifest) return
    // The fullManifest can be one project behind: a switch renders once with the
    // previous project's fullManifest still in state, and seeding from THAT would
    // open the wrong project's pages under the new project's id.
    if (fullManifest.project !== projectId) return
    if (hydratedProjectRef.current === projectId) return
    hydratedProjectRef.current = projectId
    let cancelled = false
    ;(async () => {
      const stored = await readUIState(currentUser.id, projectId)
      if (cancelled) return

      if (stored) {
        // `openRoutes` is restored AS STORED, and it must be in MANIFEST order —
        // the invariant every writer here that ESTABLISHES the order maintains
        // deliberately: the seed below and `openRoute` both rebuild from
        // `fullManifest.routes`, the Pages panel filters the fullManifest, and
        // `selectAllState.next` is the fullManifest's paths. The rest of the
        // inventory is not a counterexample: the two close paths
        // (`toggleRouteFromPanel`'s `else` and `closeRoute`) only `filter`, so
        // they carry whatever order they are handed through and cannot introduce
        // a divergent one. This line is the one writer that does not check, and
        // what it would break is not the boards' order but the TAIL of it:
        // `resolveRouteOrder` appends the pages the flow does not name in the
        // order the open list arrives in, while the panel resolves the same tail
        // against the fullManifest, so a list in some other order would make the two
        // disagree about pages the user never moved.
        //
        // Latent rather than broken today, and not reconciled here for that
        // reason: the fullManifest the server serves is sorted by path
        // (`fullManifest.rs:206`), so a list stored from it reads back in fullManifest
        // order. Reconciling would mean filtering and re-sorting persisted state
        // against a fullManifest that may itself be a project behind — the guard
        // above — for a divergence that cannot currently arise.
        setAllOpenRoutes(dropMissingRoutes(stored.openRoutes, fullManifest.routes.map((r) => r.path)))
        setDeviceIds(stored.deviceIds)
        setTransform(stored.transform)
        setCanvasTool(stored.canvasTool)
        setRightTab(stored.rightTab)
        setTheme(stored.theme)
      }
      // "Already seeded" is per PROJECT, not a global flag — switching projects
      // must seed the new project's fullManifest rather than read the old one's.
      const alreadySeeded = seededProjectRef.current === projectId
      if (shouldSeedRoutes(stored, alreadySeeded)) {
        setAllOpenRoutes(fullManifest.routes.map((r) => r.path))
      }
      seededProjectRef.current = projectId
      hydratedRef.current = true
    })()
    return () => {
      cancelled = true
    }
  }, [projectId, currentUser, fullManifest])

  // #1061: the first time an app with pages has nothing open on this visit
  // (just switched to it, or an agent wrote its first pages), open all of its
  // pages. Once per app per visit: closing every board yourself sticks.
  const seededAppsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!manifest || manifest.project !== projectId || !hydratedRef.current || seededProjectRef.current !== projectId) return
    const key = `${projectId}:${currentApp ?? ""}`
    if (seededAppsRef.current.has(key) || manifest.routes.length === 0) return
    seededAppsRef.current.add(key)
    const pages = manifest.routes.map((r) => r.path)
    setAllOpenRoutes((all) => (all.some((r) => appRouteSet.has(r)) ? all : [...all, ...pages]))
  }, [manifest, projectId, currentApp, appRouteSet])

  // #681: a page deleted while its board is open takes the board with it —
  // whoever deleted it (this viewer, an agent, the trash panel) and however
  // this browser hears about it, which is a manifest refresh. Runs on every
  // manifest MOVE, not on every refetch of the same content: when nothing is
  // missing `dropMissingRoutes` returns the array it was handed and React
  // skips the update. Gated on the manifest belonging to THIS project and on
  // hydration having finished, so neither a stale manifest nor the async
  // stored-state restore can be read as a deletion.
  useEffect(() => {
    if (!fullManifest || fullManifest.project !== projectId || !hydratedRef.current || seededProjectRef.current !== projectId) return
    // #1061: the whole project's pages, so another app's open boards are not
    // mistaken for deleted ones.
    setAllOpenRoutes((current) => dropMissingRoutes(current, fullManifest.routes.map((r) => r.path)))
  }, [fullManifest, projectId])

  // --- persist the viewport (debounced: panning fires on every pointermove) --
  useEffect(() => {
    // Only once THIS project's stored state is restored: on a project switch
    // the previous project's open pages are still in state for a render or
    // two, and writing them under the new project's id overwrote its saved
    // selection (the "pages not kept per project" bug).
    if (!projectId || !currentUser || !hydratedRef.current || seededProjectRef.current !== projectId) return
    const timer = window.setTimeout(() => {
      void writeUIState({
        userId: currentUser.id,
        projectId,
        // #1061: every app's open boards, not just the one on screen.
        openRoutes: allOpenRoutes,
        deviceIds,
        transform,
        canvasTool,
        rightTab,
        theme,
        updatedAt: Date.now(),
      })
    }, 400)
    return () => window.clearTimeout(timer)
  }, [projectId, currentUser, allOpenRoutes, deviceIds, transform, canvasTool, rightTab, theme])

  // The server decides validity, so a rejected save is surfaced rather than
  // swallowed — otherwise the toolbar would show a view the project does not
  // actually have.
  //
  // The stored flow is FILTERED against the manifest first, and that is what
  // keeps every later save possible: the document goes back whole, so a
  // `routeOrder` naming a page the project no longer has is refused with a 400
  // on the next save of ANYTHING — a rename, a group — not merely on the edit
  // that left it there. The manifest is re-read on design-file events, but
  // that is debounced and best-effort, so the flow in hand can still name a
  // route the server no longer has; `filterRouteOrder` drops exactly those,
  // and the pages it keeps are the ones the user ordered.
  //
  // `manifest.project === projectId` is the guard the manifest itself needs: on
  // a project switch the previous project's manifest is still in state for one
  // render, and filtering a project's flow against a DIFFERENT project's pages
  // would delete entries the user set. When the manifest is not this project's
  // (or has not arrived), `filterRouteOrder` is handed `null` and drops nothing.
  const updateLayout = useCallback(
    (next: LayoutDoc) => {
      const previous = fullLayout
      // #1061: the edit was made on this app's view; merge it back so the other
      // apps' order, groups, labels and arrows stay as they were.
      const allRoutes = fullManifest?.project === projectId ? fullManifest.routes.map((route) => route.path) : null
      const merged = allRoutes ? mergeAppLayout(fullLayout, next, [...appRouteSet], allRoutes) : next
      const safe = filterRouteOrder(merged, allRoutes)
      setLayout(safe)
      if (!projectId) return
      saveLayout(projectId, safe).catch((err: Error) => {
        setLayout(previous)
        setError(err.message)
      })
    },
    [fullLayout, projectId, fullManifest, appRouteSet],
  )

  // #508: what the canvas's Flow view edits — the layout itself, saved the
  // way every layout edit is.
  const flowEditor = useMemo(
    () => ({ doc: layout, onDocChange: (next: FlowDoc) => updateLayout(next as LayoutDoc) }),
    [layout, updateLayout],
  )

  // --- keyboard shortcuts (§9.7) --------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      const typing =
        target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable
      if (!typing) {
        if (e.key.toLowerCase() === "c") togglePickRef.current()
        if (e.key === "Escape") {
          setPicking(false)
          setCommentMode(false)
          setPopoverOpen(false)
        }
        const tool = toolForKey(e.key)
        if (tool) setCanvasTool(tool)
        if (e.key === "+" || e.key === "=")
          setTransform((t) => ({ ...t, scale: Math.min(MAX_SCALE, t.scale * ZOOM_STEP) }))
        if (e.key === "-")
          setTransform((t) => ({ ...t, scale: Math.max(MIN_SCALE, t.scale / ZOOM_STEP) }))
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        setPaletteOpen(true)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  // Open a route (idempotent), keeping the open list in the MANIFEST's route
  // order. That order is no longer what POSITIONS a row — `boardsForView`
  // resolves the presentation order from the document's flow — but it is the
  // order the flow does not name, since `resolveRouteOrder` appends those in the
  // order it is handed. Rebuilding from the manifest (rather than appending the
  // clicked route) is what keeps that tail canonical however the user clicks.
  // The page you last went to on purpose (Pages panel, a chat page chip, the
  // palette). "This page" for Versions and the comments filter, after a live
  // canvas selection; without it, they fell back to the first open board,
  // which is rarely the one you are looking at.
  const [focusedRoute, setFocusedRoute] = useState<string | null>(null)
  const openRoute = useCallback(
    (route: string) => {
      setFocusedRoute(route)
      // #1061: a page of another app (a chat chip, the palette) takes you to
      // that app, rather than opening a board you could not see.
      const app = appOfRoute(route)
      if (app !== currentApp) setCurrentApp(app)
      setAllOpenRoutes((current) => {
        if (current.includes(route)) return current
        const set = new Set([...current, route])
        return (fullManifest?.routes ?? [])
          .map((r) => r.path)
          .filter((path) => set.has(path))
      })
    },
    [fullManifest, currentApp, setCurrentApp],
  )

  // Toggle a route open/closed from the Pages panel, focusing the row when it
  // just opened (closing needs no focus — there's nothing left to look at).
  const pageInView: string | null =
    selection?.route ?? (focusedRoute && openRoutes.includes(focusedRoute) ? focusedRoute : null) ?? openRoutes[0] ?? null
  const toggleRouteFromPanel = useCallback(
    (route: string) => {
      const willOpen = !openRoutes.includes(route)
      if (willOpen) openRoute(route)
      else setOpenRoutes((current) => current.filter((r) => r !== route))
      if (willOpen) focusBoard(artboardKey(route, deviceIds[0] ?? DEFAULT_DEVICE_ID), transform)
    },
    [openRoutes, openRoute, setOpenRoutes, deviceIds, transform],
  )

  // #501: trash a page from the panel. The board closes at once (its page is
  // about to stop rendering); the manifest and the Trash section follow from
  // the file event the server sends, so nothing is patched in by hand.
  const trashPage = useCallback(
    (route: string) => {
      if (!projectId) return
      setOpenRoutes((current) => current.filter((r) => r !== route))
      trashDesignPage(projectId, route).catch((err: Error) => setError(err.message))
    },
    [projectId, setOpenRoutes],
  )

  // #1059: trash the whole selection. One request per page, in order: a
  // failure keeps going and names every page that didn't move, so a partial
  // trash is never silent. The boards close at once, like the single trash.
  const trashPages = useCallback(
    (routes: string[]) => {
      if (!projectId || !routes.length) return
      const gone = new Set(routes)
      setOpenRoutes((current) => current.filter((r) => !gone.has(r)))
      void (async () => {
        const failed: string[] = []
        for (const route of routes) {
          try {
            await trashDesignPage(projectId, route)
          } catch {
            failed.push(route)
          }
        }
        if (failed.length) setError(`Could not move ${failed.join(", ")} to the trash. Try again from the Pages panel.`)
      })()
    },
    [projectId, setOpenRoutes],
  )

  // One board's screen as a PNG, from the board's ⋯ menu — the export
  // pipeline for a single page, loaded only when first used.
  const downloadBoardImage = useCallback(
    (route: string, label: string, deviceId: string, withFrame: boolean, fullPage: boolean) => {
      if (!sandboxToken || projectId === null) return
      setCanvasNotice({ text: `Preparing ${label}…`, tone: "info" })
      void import("./export/export-run")
        .then(({ downloadScreen }) =>
          downloadScreen({
            route,
            label,
            device: deviceById(deviceId),
            projectId,
            getSandboxToken,
            theme: activeTheme,
            // #632: the strip's ink and fallback fill, as the canvas resolves them.
            appearance: activeAppearance,
            themeBackground: activeThemeBackground,
            // "Download w Frame" wears what the canvas shows: the classic
            // bezel when Classic is on, the device frame otherwise.
            dress: exportDress(deviceId, !withFrame ? "none" : frameMode === "classic" ? "classic" : "device"),
            fullPage,
          }),
        )
        .then(() => setCanvasNotice(null))
        // NOT `setError`: that replaces the whole canvas, which is far too much
        // for one failed download.
        .catch((err: Error) => setCanvasNotice({ text: err.message, tone: "error" }))
    },
    [sandboxToken, projectId, getSandboxToken, activeTheme, activeAppearance, activeThemeBackground, frameMode],
  )

  const restorePage = useCallback(
    (path: string) => {
      if (!projectId) return
      restoreDesignFile(projectId, path).catch((err: Error) => setError(err.message))
    },
    [projectId],
  )

  const closeRoute = useCallback((route: string) => {
    setOpenRoutes((current) => current.filter((r) => r !== route))
  }, [setOpenRoutes])

  // --- per-board actions (the ⋯ menu on every artboard header) ---------------
  const handleReloadBoard = useCallback((key: string) => {
    setBoardEpochs((current) => new Map(current).set(key, (current.get(key) ?? 0) + 1))
  }, [setBoardEpochs])

  const handleOpenBoard = useCallback(
    (key: string) => {
      if (!sandboxToken) return
      const board = artboards.find((b) => b.key === key)
      if (!board) return
      // The sandbox URL is the same origin-isolated render the frame shows.
      // A fresh token first: the one in state may be minutes from dead, and
      // the tab would open on an empty 404. The source answers in a microtask
      // when the token is fresh, and a quick mint otherwise — both inside the
      // click's activation window, so the popup is not blocked.
      void getSandboxToken().then((token) => window.open(sandboxUrl(token, board.route), "_blank", "noopener"))
    },
    [sandboxToken, getSandboxToken, artboards],
  )

  const handleDuplicateBoard = useCallback(
    (key: string, deviceId: string) => {
      const board = artboards.find((b) => b.key === key)
      if (!board) return
      setDeviceIds((current) =>
        current.includes(deviceId) ? current : [...current, deviceId],
      )
    },
    [artboards],
  )

  const handleRemoveBoard = useCallback((route: string) => closeRoute(route), [closeRoute])

  // Swap in the three review devices for whatever pages are already open, and
  // fit the new (wider) grid into view. Fits the arrangement actually on
  // screen — fitting a rows-shaped box while the canvas shows bands or groups
  // would frame the wrong thing.
  const responsiveReview = useCallback(() => {
    if (!openRoutes.length) return
    const nextDeviceIds = [...RESPONSIVE_REVIEW_DEVICES]
    setDeviceIds(nextDeviceIds)
    const el = canvasContainerRef.current
    const viewport = el ? { w: el.clientWidth, h: el.clientHeight } : { w: 1200, h: 800 }
    setTransform(fitTransform(boardsForView(layout, openRoutes, nextDeviceIds), viewport))
  }, [openRoutes, layout])

  const handleSelect = useCallback(
    (raw: Record<string, unknown>, board: Artboard) => {
      const clean = sanitizeSelection(raw, board.route, deviceById(board.deviceId).id)
      if (!clean) return
      // A second click on an element that is already selected re-activates its
      // row instead of adding a twin (`addSelection` decides which).
      setSelections((current) => addSelection(current.list, { ...clean, boardKey: board.key }))
      setPicking(false)
      if (commentModeRef.current) setPopoverOpen(true)
    },
    [],
  )

  const selectionOverlay = useMemo(() => {
    if (!selection) return null
    return { rect: selection.rect, boardKey: selection.boardKey }
  }, [selection])

  // Re-anchor the ACTIVE selection to a breadcrumb crumb (`widenSelection`
  // decides what that means; index 0 is the outermost ancestor). The board is
  // kept deliberately: the crumb's path is only resolvable inside the frame it
  // was captured in — it is the selector `design:flash` queries and the anchor
  // the comment saves — so widening must not move the comment to another board.
  // `replaceSelection` keeps the row where it is in the list, and drops the row
  // it now duplicates rather than leaving two rows for one element.
  const handleWiden = useCallback((crumb: number) => {
    setSelections((current) => {
      const row = current.list[current.active]
      if (!row) return current
      const widened = widenSelection(row, crumb)
      if (!widened) return current
      return replaceSelection(current.list, current.active, { ...widened, boardKey: row.boardKey })
    })
  }, [])

  // Make a row from the Inspector's list the active one. This is the same
  // operation a canvas click is — an equivalent row is re-activated, never
  // duplicated — and the canvas follows it: the overlay rect is drawn from the
  // ACTIVE selection, so switching to a row captured on another page without
  // going there would put the mark where the human cannot see it.
  const handleActivateSelection = useCallback(
    (index: number) => {
      setSelections((current) => {
        const row = current.list[index]
        return row ? addSelection(current.list, row) : current
      })
      const row = selections.list[index]
      if (row) focusBoard(row.boardKey, transform)
    },
    [selections, transform],
  )

  const handleRemoveSelection = useCallback((index: number) => {
    setSelections((current) => removeSelection(current, index))
  }, [])

  const handleClearSelections = useCallback(() => setSelections({ list: [], active: -1 }), [])

  // "Take me there" for a comment row or a palette entry: one function, so the
  // two surfaces cannot drift into focusing different boards. (The pin has its
  // own handler because it also flashes the element inside the frame.)
  const focusComment = useCallback(
    (comment: DesignComment) => {
      const board = boardForComment(artboards, comment)
      if (board) focusBoard(board.key, transform)
    },
    [artboards, transform],
  )

  // The inspected element rides into the design rail's composer as a context
  // chip; the conversation view encodes it as a design-ref block on send. Map
  // the sandbox SelectionState fields onto the DesignRef shape (nulls → absent).
  const contextChip = useMemo<{ label: string; ref: DesignRef } | null>(() => {
    if (!selection) return null
    return {
      label: selection.component ?? selection.route ?? "Selected element",
      ref: {
        pagePath: selection.route,
        componentName: selection.component ?? undefined,
        elementPath: selection.elementPath,
        srcRef: selection.srcRef ?? undefined,
        viewport: selection.viewport,
      },
    }
  }, [selection])

  // `transform` is a dependency because `focusBoard` reads it, so this element
  // is rebuilt on every pan/zoom COMMIT. Harmless today — `transform` is already
  // a `DesignCanvas` prop, so that commit re-renders the canvas regardless, and
  // each board is saved by `ArtboardCard`'s own memo one level down — but it is
  // why `memo(DesignCanvas)` can never help on a transform change: `pinLayer`
  // changes identity with it. If `transform` ever goes back to per-event updates,
  // this dep list is where the pins subtree would rebuild per event.
  const pins = useMemo(
    () => (
      <CommentPins
        comments={showPins ? comments : NO_COMMENTS}
        boards={artboards}
        selectedPinId={null}
        onSelectPin={(comment) => {
          // #5945: a pin opens its thread, as designed.
          setThreadFor(comment.id)
          // Zoom to the pin's artboard and flash the element inside the frame.
          const board = boardForComment(artboards, comment)
          if (board) {
            focusBoard(board.key, transform)
            const frame = document.querySelector<HTMLIFrameElement>(
              `iframe[data-board-key="${CSS.escape(board.key)}"]`,
            )
            frame?.contentWindow?.postMessage({ type: "design:flash", selector: comment.element_path }, "*")
          }
        }}
      />
    ),
    [comments, artboards, transform, showPins],
  )

  // The display name for a page, resolved ONCE for both places this file draws
  // one: the row-header overlay below, and the per-board header inside
  // DesignCanvas (handed over as `labelFor`). `pageLabel` is the single
  // resolver — a label if the document has one, else the manifest's own title,
  // else the raw route — so a renamed page cannot show one name in the row
  // header and another on the artboard.
  const labelFor = useMemo(() => {
    const titles = new Map((manifest?.routes ?? []).map((r) => [r.path, r.title]))
    return (route: string) => pageLabel(layout, route, titles.get(route) ?? route)
  }, [layout, manifest])

  // A small header per ROW (not per artboard — `ArtboardHeader` inside
  // DesignCanvas already labels each device column): the page's name plus a
  // close button, sitting at the row's origin. Row `y` comes straight out of
  // `artboards` (every board in a row shares it) rather than recomputing the
  // gutter math here, so it can never drift from what actually rendered.
  //
  // ROWS ONLY. The overlay anchors at the arrangement's origin (`left: 0`) and
  // puts each page at its row's `y` — a thing that only exists in `rows`, where
  // every page is a row of its own. In `bands`/`groups` every page's first
  // board shares the FIRST band's `y`, so the whole set would land on one point
  // and draw on top of itself, leaving only the topmost close button hittable.
  // Nothing is lost by hiding it: `ArtboardHeader` already labels each board
  // with its route, and the Pages panel carries the same close affordance.
  const rowHeaders = useMemo(() => {
    if (layout.view !== "rows") return null
    const rowY = new Map<string, number>()
    for (const b of artboards) if (!rowY.has(b.route)) rowY.set(b.route, b.y)
    return (
      <>
        {openRoutes.map((route) => {
          const y = rowY.get(route)
          if (y == null) return null
          return (
            <div
              key={`row-header:${route}`}
              className="absolute flex items-center gap-2 text-xs text-zinc-300"
              style={{ left: 0, top: y - HEADER_H }}
            >
              <span className="font-semibold text-zinc-100">{labelFor(route)}</span>
              <span className="font-mono text-[11px] text-zinc-500">{route}</span>
              <button
                type="button"
                className="rounded p-0.5 hover:bg-zinc-800"
                title={`Close ${route}`}
                onClick={() => closeRoute(route)}
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
          )
        })}
      </>
    )
  }, [artboards, openRoutes, labelFor, closeRoute, layout.view])

  // The canvas's overlay layer: the two memoised halves above, wrapped once.
  // The wrapper is the point. Written inline at the call site — `pins={<>
  // {rowHeaders}{pins}</>}` — it is a FRESH element on every render of this
  // page, which silently defeats `DesignCanvas`'s `memo`: the child re-renders
  // (and re-renders every board under it) for a toolbar toggle, a panel switch,
  // a selection change, anything. Memoising the wrapper makes the canvas
  // re-render exactly when the overlays themselves change.
  // #5945: the comment box sits in world space under the picked element, and
  // is scaled back so it reads at 100% at any zoom.
  const popoverBoard = popoverOpen && selection ? artboards.find((b) => b.key === selection.boardKey) : undefined
  const popover =
    popoverOpen && selection && popoverBoard && projectId ? (
      <CommentPopover
        key={`${selection.boardKey}|${selection.elementPath}`}
        projectId={projectId}
        selection={selection}
        manifest={manifest}
        agents={designAgents}
        // Screen space over the canvas (the boards' iframes would sit above
        // anything drawn in the world layer and swallow its clicks).
        left={transform.x + (popoverBoard.x + boardContentOrigin(deviceById(popoverBoard.deviceId)).x + selection.rect.x) * transform.scale}
        top={transform.y + (popoverBoard.y + boardContentOrigin(deviceById(popoverBoard.deviceId)).y + selection.rect.y + selection.rect.h) * transform.scale + 8}
        onClose={closePopover}
        onCreated={refreshComments}
        onQueue={(id) => setBatch((b) => [...b, id])}
      />
    ) : null
  const pinLayer = (
    <>
      {rowHeaders}
      {pins}
    </>
  )

  const paletteItems: PaletteItem[] = useMemo(() => {
    if (!manifest) return []
    const routeItems: PaletteItem[] = manifest.routes.map((r) => ({
      key: `route:${r.path}`,
      // The palette renders this as the item's text, so it shows the page's
      // display name — and searches it too: matching on a name that appears
      // nowhere else on screen would hide a renamed page from its own name.
      // The route itself stays visible in the hint.
      label: labelFor(r.path),
      hint: r.path,
      group: "Routes",
      run: () => {
        openRoute(r.path)
        focusBoard(artboardKey(r.path, deviceIds[0] ?? DEFAULT_DEVICE_ID), transform)
      },
    }))
    const componentItems: PaletteItem[] = manifest.components.map((c) => ({
      key: `comp:${c.name}`,
      label: c.name,
      hint: `${c.usageCount} use(s)`,
      group: "Components",
      run: () => {
        setRightTab("components")
      },
    }))
    const commentItems: PaletteItem[] = comments.map((c) => ({
      key: `comment:${c.id}`,
      label: c.body.slice(0, 60),
      // The pin letter is the ONLY thing tying a palette entry to the badge on
      // the canvas — without it the two lists are unrelatable.
      hint: `${pinNumber(c.id)} · ${commentRoute(c)}`,
      group: "Comments",
      run: () => focusComment(c),
    }))
    return [...routeItems, ...componentItems, ...commentItems]
  }, [manifest, comments, transform, deviceIds, openRoute, labelFor, focusComment])

  if (!projectId) {
    return (
      <EmptyCanvas message="Pick a project first — the design surface hangs off a project workspace." />
    )
  }

  return (
    <section className="flex h-full min-h-0 flex-col bg-background">
      {/* Toolbar */}
      {/* The toolbar scrolls sideways rather than wrapping or clipping on a
          narrow screen; every control keeps its size (`*:shrink-0`). */}
      <header className="scrollbar-none flex h-14 shrink-0 items-center gap-3 overflow-x-auto border-b px-2 sm:px-4 [&>*]:shrink-0">
        <Button
          variant={chatOpen ? "secondary" : "ghost"}
          size="icon"
          title={chatOpen ? "Hide design chat" : "Show design chat"}
          aria-label={chatOpen ? "Hide design chat" : "Show design chat"}
          aria-pressed={chatOpen}
          onClick={() => togglePanel("chat")}
        >
          {chatOpen ? <PanelLeftCloseIcon className="size-4" /> : <PanelLeftOpenIcon className="size-4" />}
        </Button>
        <AppSwitcher
          apps={appsList}
          current={currentApp}
          onChange={setCurrentApp}
          onCreate={(app) => {
            updateLayout({ ...layout, apps: [...(fullLayout.apps ?? []), app] })
            setCurrentApp(app.slug)
          }}
        />
        <DevicePicker deviceIds={deviceIds} onChange={setDeviceIds} />

        <div className="flex items-center gap-0.5">
          <Button
            variant={frameMode === "device" ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={frameMode === "device"}
            title={frameMode === "device" ? "Showing device frames — click for plain outlines" : "Show realistic device frames"}
            onClick={() => toggleFrameMode("device")}
          >
            <SmartphoneIcon className="size-4" />
            Frames
          </Button>
          <Button
            variant={frameMode === "classic" ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={frameMode === "classic"}
            title={frameMode === "classic" ? "Showing the classic frame — click for plain outlines" : "Show the simple classic frame"}
            onClick={() => toggleFrameMode("classic")}
          >
            <TabletSmartphoneIcon className="size-4" />
            Classic
          </Button>
        </div>

        <ViewPicker view={layout.view} onChange={(view) => updateLayout({ ...layout, view })} />

        <ZoomControl
          transform={transform}
          onChange={setTransform}
          boards={artboards}
          viewportRef={canvasContainerRef}
        />

        {/* #5945: the canvas tools as designed: Select, Pan, Comment. */}
        <div role="group" aria-label="Canvas tool" className="flex items-center gap-0.5 rounded-md border p-0.5">
          <Button
            variant={canvasTool === "select" && !commentMode ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={canvasTool === "select" && !commentMode}
            title="Select (V)"
            onClick={() => {
              if (commentMode) togglePick()
              setCanvasTool("select")
            }}
          >
            <MousePointer2Icon className="size-4" />
            <span className="hidden xl:inline">Select</span>
          </Button>
          <Button
            variant={canvasTool === "pan" && !commentMode ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={canvasTool === "pan" && !commentMode}
            title="Pan (H)"
            onClick={() => {
              if (commentMode) togglePick()
              setCanvasTool("pan")
            }}
          >
            <HandIcon className="size-4" />
            <span className="hidden xl:inline">Pan</span>
          </Button>
          <Button
            variant={commentMode ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={commentMode}
            title="Comment on an element (C)"
            onClick={() => {
              setCanvasTool("select")
              togglePick()
            }}
          >
            <MessageSquarePlusIcon className="size-4" />
            Comment
          </Button>
          {/* Show or hide the numbered comment markers on the boards
              (remembered per user in IndexedDB). */}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-pressed={!showPins}
            title={showPins ? "Hide comment markers" : "Show comment markers"}
            aria-label={showPins ? "Hide comment markers" : "Show comment markers"}
            onClick={() => setShowPins((v) => !v)}
          >
            {showPins ? <EyeIcon className="size-4" /> : <EyeOffIcon className="size-4" />}
          </Button>
        </div>
        {batch.length ? (
          <span className="inline-flex h-8 items-center gap-1 rounded-md border border-blocked/50 bg-blocked/10 pr-0.5 pl-2 text-sm">
            {batch.length} queued
            <Button size="xs" onClick={() => void sendBatch()} title={`Send to ${designAgents.find((a) => a.id === batchAgent)?.display_name ?? "an agent"}`}>
              Send
            </Button>
          </span>
        ) : null}

        <div className="ml-auto flex items-center gap-2">
          {/* #662: the board as a dialog over the canvas — check a task without
              leaving the design page (the canvas, chat and scroll stay put). */}
          {onOpenBoard ? (
            <Button variant="outline" size="sm" title="Open the task board (⌘/Ctrl+B)" onClick={onOpenBoard}>
              <KanbanSquareIcon className="size-4" />
              Board
            </Button>
          ) : null}
          {/* Versions in plain sight (Dalmas, 2026-12-06), not only under More. */}
          <Button
            variant="ghost"
            size="icon"
            disabled={!(pageInView)}
            onClick={() => setHistoryRoute(pageInView ?? null)}
            aria-label={`Versions of ${labelFor(pageInView ?? "/")}`}
            title={`Versions of ${labelFor(pageInView ?? "/")}`}
          >
            <HistoryIcon className="size-4" />
          </Button>
          <ThemeSwitcher themes={themeOptions} value={activeTheme} onChange={setTheme} />
          {/* #5945: as designed, the less-used actions live under More. */}
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="More: Versions, Export, Compare, Responsive review" title="More" />}>
              <MoreHorizontalIcon className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56">
              <DropdownMenuItem disabled={!(pageInView)} onClick={() => setHistoryRoute(pageInView ?? null)}>
                <HistoryIcon className="size-4" />
                Versions of {labelFor(pageInView ?? "/")}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!manifest || manifest.routes.length === 0} onClick={() => setExportOpen(true)}>
                <DownloadIcon className="size-4" />
                Export as PDF, images or HTML
              </DropdownMenuItem>
              {/* #523: unsaved token variants beside the artboard, the same grid agents get from design_compare. */}
              <DropdownMenuItem disabled={!manifest || manifest.routes.length === 0} onClick={() => setCompareOpen((open) => !open)}>
                <ColumnsIcon className="size-4" />
                {compareOpen ? "Close Compare" : "Compare token variants"}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={responsiveReview}>
                <MonitorSmartphoneIcon className="size-4" />
                Responsive review
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant={panelOpen ? "secondary" : "ghost"}
            size="icon"
            title={panelOpen ? "Hide side panel" : "Show side panel"}
            aria-label={panelOpen ? "Hide side panel" : "Show side panel"}
            aria-pressed={panelOpen}
            onClick={() => togglePanel("panel")}
          >
            {panelOpen ? <PanelRightCloseIcon className="size-4" /> : <PanelRightOpenIcon className="size-4" />}
          </Button>
        </div>
      </header>

      <div ref={panelRow} className="relative flex min-h-0 flex-1">
        {/* LEFT: the design chat rail — the reusable chat, filtered to design.
            Beside the canvas on wide screens; an overlay below `lg`. */}
        <aside
          className={cn(
            "min-h-0 flex-col border-r bg-background",
            "absolute inset-y-0 left-0 z-30 w-[min(380px,100%)] shadow-2xl lg:relative lg:z-auto lg:w-(--panel-w) lg:shrink-0 lg:shadow-none",
            chatOpen ? "flex" : "hidden",
          )}
          style={{ "--panel-w": `${chatWidth}px` } as CSSProperties}
        >
          <ResizeHandle {...chatHandle} label="Resize the design chat" />
          {/* #509: an overlay needs its own way out — the toolbar toggle can
              be scrolled out of view on a phone. */}
          <div className="flex shrink-0 items-center justify-between border-b px-3 py-1 lg:hidden">
            <span className="text-xs font-medium text-muted-foreground">Design chat</span>
            <Button variant="ghost" size="icon-sm" aria-label="Close design chat" onClick={() => togglePanel("chat")}>
              <XIcon className="size-4" />
            </Button>
          </div>
          {project ? (
            <div data-design-chat className="flex min-h-0 flex-1 flex-col">
            <DesignChatRail
              renderBody={(m) => {
                // Only a real dispatch becomes cards: every id must be a comment
                // this page knows, and an agent can't send one (reviewer, #5971).
                // Anything else, such as someone typing the prefix, stays text.
                const items = parseDesignReview(m.body)
                const real = items && items.every((it) => comments.some((c) => c.id === it.id)) && !liveWorkspace?.agents.some((a) => a.display_name === m.from)
                return items && real ? <DispatchCards items={items} comments={comments} labels={commentLabels} onOpen={(id) => setThreadFor(id)} /> : null
              }}
              project={project}
              liveWorkspace={liveWorkspace}
              currentUser={currentUser}
              onWorkspaceUpdate={onWorkspaceUpdate}
              onRefreshWorkspace={onRefreshWorkspace}
              onComposeTask={onComposeTask}
              contextChip={contextChip}
              // The chip carries the ACTIVE selection, so its ✕ drops that one
              // row and leaves the rest of the list standing — clearing every
              // selection from a control that names one would lose picks the
              // human never asked to lose.
              onClearContextChip={() => handleRemoveSelection(selections.active)}
              pageMentions={(manifest?.routes ?? []).map((r) => ({ route: r.path, label: labelFor(r.path) }))}
              onOpenPage={(route) => {
                // #506: a page chip in the design chat opens that page's board.
                openRoute(route)
                focusBoard(artboardKey(route, deviceIds[0] ?? DEFAULT_DEVICE_ID), transform)
              }}
            />
            </div>
          ) : (
            <EmptyCanvas message={"Loading design conversation…"} />
          )}
        </aside>

        {/* MIDDLE: the canvas (unchanged). */}
        <main ref={canvasContainerRef} className="relative min-w-0 flex-1">
          {popover}
          {commentMode ? (
            <p className="pointer-events-none absolute top-3 left-3 z-20 flex items-center gap-2 rounded-lg border bg-background/95 px-3 py-1.5 text-xs shadow-sm">
              <MessageSquarePlusIcon className="size-3.5" aria-hidden />
              <span className="font-medium">Comment tool.</span>
              <span className="text-muted-foreground">Click any element. Esc to stop.</span>
            </p>
          ) : null}
          {comments.length ? (
            <p className="pointer-events-none absolute bottom-3 left-3 z-20 flex items-center gap-3 rounded-lg bg-background/80 px-2 py-1 text-xs text-muted-foreground" aria-label="Pin colours">
              <span className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full bg-primary" />open</span>
              <span className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full bg-link" />sent to an agent</span>
              <span className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full bg-running" />done</span>
            </p>
          ) : null}
          {canvasNotice ? (
            <div
              role="status"
              className={cn(
                "absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border bg-background/95 px-4 py-1.5 text-xs shadow-lg",
                canvasNotice.tone === "error" && "border-rose-300 text-rose-700 dark:text-rose-300",
              )}
            >
              {canvasNotice.text}
              <button type="button" aria-label="Dismiss" className="text-muted-foreground hover:text-foreground" onClick={() => setCanvasNotice(null)}>
                <XIcon className="size-3.5" />
              </button>
            </div>
          ) : null}
          {error ? (
            <EmptyCanvas message={error} />
          ) : manifest && manifest.routes.length === 0 ? (
            <EmptyCanvas
              message={
                currentApp
                  ? `No pages in ${appsList.find((a) => a.slug === currentApp)?.name ?? currentApp} yet.\nPrompt an agent: “design_write_page('${appHome(currentApp)}') for its home, then '${appHome(currentApp)}<page>'” (design_guide topic “apps”).`
                  : "No pages yet.\nPrompt an agent: “design_get_tokens, then design_write_page('/')" +
                    " — or write styles/tokens.css and pages/index.html by hand."
              }
            />
          ) : (
            <DesignCanvas
              artboards={artboards}
              transform={transform}
              onTransformChange={setTransform}
              picking={picking}
              canvasTool={canvasTool}
              theme={activeTheme}
              appearance={activeAppearance}
              themeBackground={activeThemeBackground}
              projectId={projectId}
              labelFor={labelFor}
              sandboxToken={sandboxToken}
              contentEpoch={contentEpoch}
              boardEpochs={boardEpochs}
              deviceIds={deviceIds}
              onReloadBoard={handleReloadBoard}
              onOpenBoard={handleOpenBoard}
              onDuplicateBoard={handleDuplicateBoard}
              onRemoveBoard={handleRemoveBoard}
              onDownloadImage={downloadBoardImage}
              onDeletePage={trashPage}
              onVersionHistory={setHistoryRoute}
              // The Flow view: links between screens, draggable screens. Every
              // edit is a layout edit — the same save, realtime echo and
              // deleted-page filter as any other.
              flow={layout.view === "flow" ? flowEditor : undefined}
              selection={selectionOverlay}
              pins={pinLayer}
              onSelect={handleSelect}
              snapshotStamps={snapshotStamps}
              getSandboxToken={getSandboxToken}
            />
          )}
          {/* #523: the Compare drawer, over the canvas on the right. The
              artboard stays visible on its left; nothing it renders is stored
              until a column is Applied. */}
          {compareOpen && projectId !== null && manifest ? (
            <CompareDrawer
              projectId={projectId}
              routes={manifest.routes.map((entry) => ({ path: entry.path, title: entry.title }))}
              labelFor={labelFor}
              groups={layout.groups}
              themes={themeOptions.map((option) => ({ name: option.name, label: option.label }))}
              activeTheme={activeTheme}
              viewport={deviceIds[0] ?? DEFAULT_DEVICE_ID}
              onClose={() => setCompareOpen(false)}
              onApplied={() => contentEpochGate.fileChanged()}
            />
          ) : null}
        </main>

        {/* RIGHT: Inspect / Components / Tokens / Pages — one panel, four
            tabs. Auto-switches to Inspect when an element is picked on the
            canvas (see the `rightTab` effect above); otherwise the human's
            chosen tab is never fought over. */}
        <aside
          className={cn(
            "min-h-0 flex-col border-l bg-background",
            "absolute inset-y-0 right-0 z-30 w-[min(380px,100%)] shadow-2xl lg:relative lg:z-auto lg:w-(--panel-w) lg:shrink-0 lg:shadow-none",
            panelOpen ? "flex" : "hidden",
          )}
          style={{ "--panel-w": `${sideWidth}px` } as CSSProperties}
        >
          <ResizeHandle {...sideHandle} label="Resize the side panel" />
          <div className="flex shrink-0 justify-end border-b px-2 py-1 lg:hidden">
            <Button variant="ghost" size="icon-sm" aria-label="Close side panel" onClick={() => togglePanel("panel")}>
              <XIcon className="size-4" />
            </Button>
          </div>
          <Tabs
            value={rightTab}
            onValueChange={(value) => setRightTab(value as DesignTab)}
            className="h-full min-h-0 min-w-0"
          >
            {/* The five tabs scroll sideways on their own (scrollbar hidden)
                instead of widening the panel when it's narrow. */}
            <div className="max-w-full shrink-0 overflow-x-auto overflow-y-hidden border-b [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <TabsList className="w-max border-b-0 [&>*]:shrink-0">
              <TabsTrigger value="inspect">Inspect</TabsTrigger>
              <TabsTrigger value="comments">
                Comments
                {commentCounts.open + commentCounts.sent ? (
                  <span className="ml-1 rounded-full bg-muted px-1.5 text-[10px] tabular-nums">{commentCounts.open + commentCounts.sent}</span>
                ) : null}
              </TabsTrigger>
              <TabsTrigger value="pages">Pages</TabsTrigger>
              <TabsTrigger value="tokens">Tokens</TabsTrigger>
              <TabsTrigger value="components">Components</TabsTrigger>
            </TabsList>
            </div>

            <TabsContent value="comments" className="min-h-0">
              {projectId ? (
                <CommentsPanel
                  projectId={projectId}
                  comments={comments}
                  labels={commentLabels}
                  agents={designAgents}
                  agentInfo={agentInfo}
                  currentRoute={pageInView ?? null}
                  onFocus={focusComment}
                  onOpenThread={(c) => setThreadFor(c.id)}
                  onChanged={refreshComments}
                />
              ) : null}
            </TabsContent>

            <TabsContent value="inspect">
              <DesignInspector
                selections={selections.list}
                activeIndex={selections.active}
                manifest={manifest}
                projectId={projectId}
                labelFor={labelFor}
                // The live list (SSE + a refetch on create). ONE list for the
                // panel: the per-row "already commented" badges are counted from
                // it, and the Comments section below them is drawn from it —
                // which is why the section takes it as a prop rather than
                // fetching its own copy that would go stale on the next comment.
                comments={comments}
                onActivate={handleActivateSelection}
                onRemove={handleRemoveSelection}
                onClear={handleClearSelections}
                onCommentsChanged={refreshComments}
                onWiden={handleWiden}
                onFocusComment={focusComment}
                labels={commentLabels}
                onComment={() => setPopoverOpen(true)}
                onAsk={() => {
                  // The element rides along as the chat's context chip.
                  if (!chatOpen) togglePanel("chat")
                  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("[data-design-chat] textarea")?.focus())
                }}
                onOpenThread={(c) => setThreadFor(c.id)}
              />
            </TabsContent>

            <TabsContent value="components">
              <ComponentsPanel manifest={manifest} sandboxToken={sandboxToken} />
            </TabsContent>

            <TabsContent value="tokens">
              {/* Give the token editor room — it was cramped in the old
                  260px left-panel slot. The resource editor sits below it,
                  not in a tab of its own: both answer "how does this project
                  look", and a font is only useful next to the colors it
                  renders in. */}
              {projectId ? (
                <>
                  {/* The editors' own saves go through the same gate as the
                      server's echo of them: the write AND its realtime event
                      are one change, and bumping on each would remount every
                      board twice for one click. The settle is invisible next to
                      the frame reload that follows it. */}
                  <TokenEditor projectId={projectId} onSaved={contentEpochGate.fileChanged} />
                  <ResourceEditor projectId={projectId} onSaved={contentEpochGate.fileChanged} />
                </>
              ) : null}
            </TabsContent>

            <TabsContent value="pages">
              {/* #5945: quick filters, as designed. */}
              <div className="flex flex-wrap gap-1.5 px-3 pt-3" role="tablist" aria-label="Filter pages">
                {(
                  [
                    ["all", `All ${manifest?.routes.length ?? 0}`],
                    ["comments", `With comments ${pagesWithComments.size}`],
                    ["editing", `Being edited ${pagesBeingEdited.size}`],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={pagesFilter === id}
                    onClick={() => setPagesFilter(id)}
                    className={cn("h-7 rounded-full border px-3 text-xs", pagesFilter === id ? "border-foreground bg-foreground font-medium text-background" : "border-border text-muted-foreground hover:text-foreground")}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {pagesFilter !== "all" ? (
                <ul className="grid gap-1 p-3">
                  {(manifest?.routes ?? [])
                    .filter((r) => (pagesFilter === "comments" ? pagesWithComments.has(r.path) : pagesBeingEdited.has(r.path)))
                    .map((r) => (
                      <li key={r.path}>
                        <button
                          type="button"
                          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted"
                          onClick={() => {
                            openRoute(r.path)
                            focusBoard(artboardKey(r.path, deviceIds[0] ?? DEFAULT_DEVICE_ID), transform)
                          }}
                        >
                          <span className="min-w-0 flex-1 truncate">{labelFor(r.path)}</span>
                          <span className="font-mono text-xs text-muted-foreground">{r.path}</span>
                          {pagesFilter === "comments" ? (
                            <span className="rounded-full bg-primary px-1.5 text-[10px] font-semibold text-primary-foreground tabular-nums">{pagesWithComments.get(r.path)}</span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-xs text-running">
                              <span className="size-1.5 animate-pulse rounded-full bg-running" aria-hidden />
                              {pagesBeingEdited.get(r.path)}
                            </span>
                          )}
                        </button>
                      </li>
                    ))}
                  {(pagesFilter === "comments" ? pagesWithComments.size : pagesBeingEdited.size) === 0 ? (
                    <li className="py-6 text-center text-sm text-muted-foreground">{pagesFilter === "comments" ? "No page has comments waiting." : "No agent is writing a page right now."}</li>
                  ) : null}
                </ul>
              ) : (
              <PagesPanel
                manifest={manifest}
                openRoutes={openRoutes}
                onToggleRoute={toggleRouteFromPanel}
                // The panel's Select all / Deselect writes the whole list, so
                // it takes the setter itself rather than the per-row toggle —
                // the same one the Pages panel's bulk control writes through.
                // (No focus: `toggleRouteFromPanel` focuses the board a row
                // just opened, and a bulk open has no single board to focus.)
                onOpenRoutesChange={setOpenRoutes}
                layout={layout}
                onLayoutChange={updateLayout}
                onTrashPage={trashPage}
                onTrashPages={trashPages}
                trash={trash}
                onRestore={restorePage}
              />
              )}
            </TabsContent>
          </Tabs>
        </aside>
      </div>

      {threadFor != null && projectId ? (() => {
        const c = comments.find((x) => x.id === threadFor)
        return c ? (
          <PinThread
            key={c.id}
            projectId={projectId}
            comment={c}
            label={commentLabels.get(c.id) ?? "?"}
            agents={designAgents}
            agentInfo={agentInfo}
            onClose={() => setThreadFor(null)}
            onShowPin={() => {
              setThreadFor(null)
              focusComment(c)
            }}
            onChanged={refreshComments}
          />
        ) : null
      })() : null}
      {paletteOpen ? (
        <CommandPalette onClose={() => setPaletteOpen(false)} items={paletteItems} />
      ) : null}
      <ExportDialog
        open={exportOpen}
        onOpenChange={setExportOpen}
        manifest={manifest}
        layout={layout}
        openRoutes={openRoutes}
        labelFor={labelFor}
        projectId={projectId}
        sandboxToken={sandboxToken}
        getSandboxToken={getSandboxToken}
        projectName={project?.name ?? "Design"}
        theme={activeTheme}
        appearance={activeAppearance}
        themeBackground={activeThemeBackground}
        defaultDeviceId={deviceIds[0] ?? DEFAULT_DEVICE_ID}
        defaultDress={frameMode === "outline" ? "none" : frameMode}
      />
      {/* #520: the open page's version history. Closed unless a board's ⋯ menu
          asked, and keyed to the route — the dialog loads its own versions. */}
      {historyRoute && projectId !== null && historyEntry ? (
        <VersionHistoryDialog
          key={historyEntry.file}
          open
          onOpenChange={(next) => {
            if (!next) setHistoryRoute(null)
          }}
          projectId={projectId}
          route={historyRoute}
          path={historyEntry.file}
          label={labelFor(historyRoute)}
          getSandboxToken={getSandboxToken}
          onRestored={refreshManifestNow}
          pages={(manifest?.routes ?? []).map((r) => ({ route: r.path, label: labelFor(r.path) }))}
          onPickPage={setHistoryRoute}
        />
      ) : null}
    </section>
  )
}

function focusBoard(key: string, transform: CanvasTransform) {
  // The canvas owns the viewport (React Flow); ask it to frame the board.
  // A frame later, so a board opened in the same click has mounted.
  requestAnimationFrame(() => window.dispatchEvent(new CustomEvent(FOCUS_BOARD_EVENT, { detail: key })))
  void transform
}

/// #508: the Flow view's boards — each open page ONCE, at the first selected
/// device (links join pages, not sizes), placed where the flow says.
function flowBoards(layout: LayoutDoc, openRoutes: string[], deviceId: string): Artboard[] {
  const device = deviceById(deviceId)
  const routes = resolveRouteOrder(layout, openRoutes)
  const at = flowPositions(routes, layout, { w: boardWidth(device), h: HEADER_H + boardHeight(device) })
  return routes.map((route) => ({ key: artboardKey(route, deviceId), route, deviceId, x: at[route].x, y: at[route].y }))
}

// ---------------------------------------------------------------------------
// The design chat rail
// ---------------------------------------------------------------------------

/// The left rail is the SAME `useAgentChat` + `RoomConversation` (#1154) the
/// Agents page and the dock use, so @mentions, attachments, prompt cards and the
/// media lightbox all work here for free. What makes it design-specific:
///   1. It is pointed at THE design room — the channel marked `is_design` — and
///      that room is what separates design from ordinary chat. The flag on a
///      message no longer filters anything here.
///   2. Its `useAgentChat` instance is the one that keeps the design room in its
///      chat list (`isDesign`), which is what lets `selectedChatId` resolve and
///      what keeps the room out of the Agents page and the dock switcher.
/// It opens no SSE of its own: realtime feeds the shared `liveWorkspace` at the
/// app level, and this instance only reads it and fetches pages.
function DesignChatRail({
  project,
  liveWorkspace,
  currentUser,
  onWorkspaceUpdate,
  onRefreshWorkspace,
  onComposeTask,
  contextChip,
  onClearContextChip,
  pageMentions,
  onOpenPage,
  renderBody,
}: {
  project: Project
  liveWorkspace: TaskflowWorkspace | null
  currentUser: AuthUser | null
  onWorkspaceUpdate: (updater: (workspace: TaskflowWorkspace) => TaskflowWorkspace) => void
  onRefreshWorkspace: () => Promise<void>
  onComposeTask: (body: string) => void
  contextChip: { label: string; ref: DesignRef } | null
  onClearContextChip: () => void
  /// #506: the pages `@page:` offers, and how a page chip opens one.
  pageMentions: { route: string; label: string }[]
  onOpenPage: (route: string) => void
  /// #5945: dispatched comments drawn as cards.
  renderBody?: (message: AgentMessage) => ReactNode | null
}) {
  // The design room, SELECTED BY MARKER — never by the title "Design room", and
  // never by position. A project may hold any number of user-created rooms, and
  // channels arrive ordered by title, so a title match picks whatever room a
  // human happened to name and `chats[0]` picks the alphabetically first one.
  //
  // Null in two situations that are NOT the same and are worded differently
  // below: the channel list is not yet a real answer, or this project has no
  // design room. Nothing is substituted for either. Pointing the rail at some
  // other room would show a conversation that is not the design one, with a
  // composer attached — a send that would land in ordinary chat as design work.
  const designRoomChatId = useMemo(() => {
    if (!liveWorkspace?.agentChannelsLoaded) return null
    return findDesignRoomChat(liveWorkspace, currentUser)?.id ?? null
  }, [liveWorkspace, currentUser])

  const { outletContext } = useAgentChat({
    project,
    liveWorkspace,
    currentUser,
    onWorkspaceUpdate,
    onRefreshWorkspace,
    selectedChatId: designRoomChatId,
    onComposeTask,
    isDesign: true,
  })

  // The rail renders the design room WHOLE. The `is_design` filter that used to
  // sit here is gone along with the flag-scoped fetch: the room is the filter, so
  // a message sitting in it renders whether or not its own flag agrees — and a
  // message in ordinary chat can no longer reach this rail at all.
  const designChat = outletContext.selectedChat
  // #5988: "X is writing" in the design room's captions (a shared room).
  const roomId = designChat?.liveChannelId ?? null

  if (!designChat) {
    return <EmptyCanvas message={noDesignRoomMessage(liveWorkspace)} />
  }

  // #1154: the same conversation as the Chat page and the Database room,
  // plus the design room's own extras (comment cards, the selection chip,
  // page mentions).
  return (
    <RoomConversation
      context={{ ...outletContext, selectedChat: designChat }}
      channelId={roomId}
      onShowActor="none"
      viewProps={{
        variant: "design",
        showDesignBadge: false,
        renderBody,
        contextChip,
        onClearContextChip,
        pageMentions,
        onOpenPage,
      }}
    />
  )
}

/// What the rail says while it has no design room to show. Three states, because
/// only the middle one is a fault: "not asked yet", "asked and the read failed",
/// and "asked, and this project has no design room".
///
/// The last one is a real state rather than a bug: the backend creates both rooms
/// with the project, on `link_agent`, and in a boot backfill, so a project can be
/// mid-flight without one. Saying so is the honest answer — the alternative is
/// pointing the rail at whichever room IS there.
function noDesignRoomMessage(workspace: TaskflowWorkspace | null): string {
  if (!workspace?.agentChannelsLoaded) {
    return workspace?.agentChannelsFailed
      ? "Could not read this project's rooms, so the design conversation is unknown rather than missing. Reload to try again."
      : "Loading design conversation…"
  }
  return "This project has no design room yet. Both rooms are created with the project — reload in a moment."
}

// ---------------------------------------------------------------------------
// Toolbar pieces
// ---------------------------------------------------------------------------

function DevicePicker({
  deviceIds,
  onChange,
}: {
  deviceIds: string[]
  onChange: (ids: string[]) => void
}) {
  const grouped = useMemo(() => {
    const groups = new Map<DeviceGroup, typeof DEVICE_PRESETS>()
    for (const d of DEVICE_PRESETS) {
      const list = groups.get(d.group) ?? []
      list.push(d)
      groups.set(d.group, list)
    }
    return groups
  }, [])

  // Multi-select via checkbox items; the last remaining device can never be
  // unchecked — a canvas with zero artboard sizes has nothing to render.
  const toggle = (id: string, next: boolean) => {
    if (!next && deviceIds.length === 1) return
    const set = new Set(deviceIds)
    if (next) set.add(id)
    else set.delete(id)
    // Preserve the preset table's order for stable layout math.
    onChange(DEVICE_PRESETS.filter((d) => set.has(d.id)).map((d) => d.id))
  }

  const triggerLabel =
    deviceIds.length === 1
      ? deviceById(deviceIds[0]).label
      : `${deviceById(deviceIds[0]).label} +${deviceIds.length - 1}`

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="outline" size="sm" className="max-w-44 gap-1 font-normal" />}
      >
        <MonitorSmartphoneIcon className="size-3.5 opacity-70" />
        <span className="truncate">{triggerLabel}</span>
        <ChevronDownIcon className="size-3.5 opacity-70" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-96 w-56 overflow-y-auto">
        {[...grouped.entries()].map(([group, presets]) => (
          <DropdownMenuGroup key={group}>
            <DropdownMenuLabel>{DEVICE_GROUP_LABELS[group]}</DropdownMenuLabel>
            {presets.map((d) => (
              <DropdownMenuCheckboxItem
                key={d.id}
                checked={deviceIds.includes(d.id)}
                onCheckedChange={(checked) => toggle(d.id, checked === true)}
                closeOnClick={false}
              >
                <span className="flex-1">{d.label}</span>
                <span className="font-mono text-[10px] text-muted-foreground">
                  {d.width}×{d.height}
                </span>
              </DropdownMenuCheckboxItem>
            ))}
            <DropdownMenuSeparator />
          </DropdownMenuGroup>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/// Which arrangement the canvas renders. The pick is SHARED (it is a fact about
/// the project, not about this browser), so it goes through `updateLayout` and
/// the server rather than the per-user viewport record.
function ViewPicker({ view, onChange }: { view: CanvasView; onChange: (v: CanvasView) => void }) {
  return (
    <div className="flex items-center gap-0.5 rounded-md border p-0.5">
      {CANVAS_VIEWS.map((v) => (
        <Button
          key={v.id}
          variant={view === v.id ? "default" : "ghost"}
          size="icon-sm"
          title={`${v.label} — ${v.hint}`}
          aria-label={v.label}
          aria-pressed={view === v.id}
          onClick={() => onChange(v.id)}
        >
          {v.id === "rows" ? (
            <RowsIcon className="size-3.5" />
          ) : v.id === "bands" ? (
            <ColumnsIcon className="size-3.5" />
          ) : v.id === "flow" ? (
            <WorkflowIcon className="size-3.5" />
          ) : (
            <LayoutGridIcon className="size-3.5" />
          )}
        </Button>
      ))}
    </div>
  )
}

function ZoomControl({
  transform,
  onChange,
  boards,
  viewportRef,
}: {
  transform: CanvasTransform
  onChange: (t: CanvasTransform) => void
  boards: Artboard[]
  /** The canvas container to measure for the Fit button's viewport. */
  viewportRef: React.RefObject<HTMLElement | null>
}) {
  const handleFit = () => {
    const el = viewportRef.current
    const viewport = el
      ? { w: el.clientWidth, h: el.clientHeight }
      : { w: 1200, h: 800 }
    onChange(fitTransform(boards, viewport))
  }

  return (
    <div className="flex items-center gap-0.5 rounded-lg border p-0.5">
      <Button
        variant="ghost"
        size="icon-sm"
        title="Zoom out (-)"
        onClick={() =>
          onChange({ ...transform, scale: Math.max(MIN_SCALE, transform.scale / ZOOM_STEP) })
        }
      >
        <ZoomOutIcon className="size-3.5" />
      </Button>
      <span className="w-11 text-center font-mono text-xs text-muted-foreground">
        {Math.round(transform.scale * 100)}%
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        title="Zoom in (+)"
        onClick={() =>
          onChange({ ...transform, scale: Math.min(MAX_SCALE, transform.scale * ZOOM_STEP) })
        }
      >
        <ZoomInIcon className="size-3.5" />
      </Button>
      <div className="mx-0.5 h-4 w-px bg-border" aria-hidden />
      <Button
        variant="ghost"
        size="icon-sm"
        title="Fit to view"
        onClick={handleFit}
      >
        <ScanIcon className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="xs"
        title="Reset to 100%"
        onClick={() => onChange({ ...transform, scale: 1 })}
      >
        100%
      </Button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Right-panel tabs: Components (Pages lives in pages-panel.tsx, Inspect in
// design-inspector.tsx, Tokens is the standalone TokenEditor mounted above).
// ---------------------------------------------------------------------------

/// The component registry list with a per-component live sandbox preview —
/// the real component rendered against the project's real tokens, not a mock.
/// Clicking a row opens `ComponentDialog`, the same sandbox render at a usable
/// size (§Task 9). Dialog/selected-component state lives HERE rather than on
/// the page: `TabsContent` is not `keepMounted`, so this state only needs to
/// survive while the Components tab itself is mounted, which it does either
/// way.
function ComponentsPanel({
  manifest,
  sandboxToken,
}: {
  manifest: DesignManifest | null
  sandboxToken: string | null
}) {
  const [selected, setSelected] = useState<ComponentEntry | null>(null)

  return (
    <>
      <div className="flex flex-col py-1">
        {(manifest?.components ?? []).map((c: ComponentEntry) => (
          <div
            key={c.name}
            role="button"
            tabIndex={0}
            className="cursor-pointer border-b px-3 py-2 outline-none last:border-b-0 hover:bg-muted/60 focus-visible:bg-muted/60"
            onClick={() => setSelected(c)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault()
                setSelected(c)
              }
            }}
          >
            <div className="flex items-center justify-between">
              <span className="font-mono text-xs">{c.name}</span>
              <span
                className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
                title={`Used on ${c.usedOn.length} route(s)`}
              >
                ×{c.usageCount}
              </span>
            </div>
            {/* Live preview: the real component in the real sandbox against
                the project's tokens — not a mock rendering. Pointer events are
                dropped so a click anywhere on the row — thumbnail included —
                opens the dialog instead of reaching into the iframe. */}
            {sandboxToken ? (
              <div className="mt-1 overflow-hidden rounded border bg-zinc-50">
                <iframe
                  src={`${sandboxUrl(sandboxToken, `/preview/${c.name}`)}?preview=1`}
                  title={`Preview of ${c.name}`}
                  sandbox="allow-scripts allow-same-origin"
                  tabIndex={-1}
                  className="pointer-events-none h-14 w-[452px] origin-top-left scale-50 border-0"
                  loading="lazy"
                />
              </div>
            ) : null}
            {c.attrs.length ? (
              <div className="mt-1 flex flex-wrap gap-1">
                {c.attrs.map((a) => (
                  <span key={a} className="rounded bg-muted px-1 py-0.5 font-mono text-[9px] text-muted-foreground">
                    {a}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ))}
        {!manifest?.components.length && (
          <p className="px-3 py-2 text-xs text-muted-foreground">Registry is empty.</p>
        )}
      </div>

      <ComponentDialog
        component={selected}
        sandboxToken={sandboxToken}
        themes={manifestThemes(manifest)}
        open={selected !== null}
        onClose={() => setSelected(null)}
      />
    </>
  )
}

function EmptyCanvas({ message }: { message: string }) {
  return (
    <div className="flex h-full items-center justify-center p-10">
      <div className="max-w-md text-center">
        <p className="whitespace-pre-line text-sm text-muted-foreground">{message}</p>
      </div>
    </div>
  )
}


/// #509: the `lg` breakpoint, where the side panels stop being overlays.
function isWideScreen(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(min-width: 1024px)").matches === true
}

/// #509: the stored open/closed choice for a side panel, per breakpoint class,
/// defaulting to open on a wide screen and closed on a narrow one. Storage can
/// throw (private mode, blocked site data) and must never break the page.

/// #1061: the app last open on this project in this browser, if still valid.
function storedApp(projectId: number | null): string | null {
  if (!projectId) return null
  try {
    const stored = localStorage.getItem(`taskflow.design.app.${projectId}`)
    return stored && isAppSlug(stored) ? stored : null
  } catch {
    return null
  }
}
