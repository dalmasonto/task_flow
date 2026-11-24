/// The v3 Database page (#1148), from the design's database.html,
/// database--data.html and database--model.html, on the #885 backend.
///
/// The project's data model as its agents wrote it (`db_write_model`) and a
/// person edited it: the database room's chat on the left, the schema map (or
/// a model's sample rows) in the middle, and the models list on the right,
/// which the model editor takes over while a model is open. A field a person
/// changes becomes theirs and locked; agents must ask before touching it.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { Background, Controls, type Edge, MarkerType, MiniMap, type Node, type NodeChange, ReactFlow, ReactFlowProvider, type Viewport, applyNodeChanges, useOnViewportChange, useReactFlow, useViewport } from "@xyflow/react"
import { readViewportRow, writeViewportRow } from "@/pages/design/design-ui-state"
import "@xyflow/react/dist/style.css"
import { DatabaseIcon, GitBranchIcon, HashIcon, HistoryIcon, LayoutGridIcon, MessageSquareIcon, MinusIcon, MousePointerClickIcon, PlusIcon, RefreshCwIcon, TableIcon, WorkflowIcon, XIcon } from "lucide-react"

import { useAgentChat } from "@/components/chat/use-agent-chat"
import { Button } from "@/components/ui/button"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { DB_CHAT_PANEL, DB_SIDE_PANEL, usePanelOpen } from "@/components/panels/panel-width"
import { ResizeHandle } from "@/components/panels/resize-handle"
import { useSidePanels } from "@/components/panels/use-side-panels"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import {
  DbSaveError,
  fetchDbRoom,
  fetchDbSchema,
  fetchDbVersions,
  restoreDbVersion,
  saveDbSchema,
  type DbModel,
  type DbSchema,
  type DbSchemaDoc,
  type DbVersionSummary,
} from "@/lib/db-api"
import { liveId } from "@/lib/live-mappers"
import { cn } from "@/lib/utils"
import type { Project } from "@/lib/workspace-view"

import { timeAgo } from "../lib/time"
import { useDetail } from "../lib/use-detail"
import { seedTaskFrom } from "../tasks/task-seed"
import { V3Shell } from "../shell/V3Shell"
import { useWorkspace } from "../workspace"
import { DataTab } from "./data-tab"
import { cardinality, facingSides, fkEdges, layoutModels, relatedModels, sourceHandle, targetHandle, toneFor, withModel } from "./db-graph"
import { DbTableNode } from "./db-table-node"
import { addRelation, deleteGroup, effectiveGroups, groupTone, modelTone, upsertGroup } from "./db-groups"
import { GroupDialog } from "./group-dialog"
import { ModelEditor } from "./model-editor"
import { ModelsPanel } from "./models-panel"
import { RoomConversation } from "../chat/RoomConversation"

const NODE_TYPES = { table: DbTableNode }
const REFRESH_MS = 10_000

type SaveState = { message: string; errors: string[]; stale: boolean } | null

export function DatabasePage() {
  const { activeProject } = useWorkspace()
  const [reload, setReload] = useState(0)
  return (
    <V3Shell
      title="Database"
      flush
      actions={
        <Button variant="outline" size="sm" onClick={() => setReload((n) => n + 1)} title="Fetch the latest schema, with anything agents wrote since">
          <RefreshCwIcon />
          <span className="hidden sm:inline">Read schema again</span>
        </Button>
      }
    >
      {activeProject ? (
        <ReactFlowProvider>
          <DatabaseWorkspace project={activeProject} reload={reload} />
        </ReactFlowProvider>
      ) : (
        <Empty className="mx-auto mt-16 max-w-md rounded-2xl border border-dashed">
          <EmptyHeader>
            <EmptyTitle>No project yet</EmptyTitle>
            <EmptyDescription>A data model belongs to a project. Create one to start.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </V3Shell>
  )
}

function DatabaseWorkspace({ project, reload }: { project: Project; reload: number }) {
  const projectId = liveId(project.id)
  const { currentUser } = useWorkspace()
  const now = useLivenessNow()
  const [schema, setSchema] = useState<DbSchema | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [tab, setTab] = useState<"schema" | "data">("schema")
  const [selected, setSelected] = useState<string | null>(null)
  const [draftNew, setDraftNew] = useState<DbModel | null>(null)
  const [busy, setBusy] = useState(false)
  const [saveError, setSaveError] = useState<SaveState>(null)
  const [versionsOpen, setVersionsOpen] = useState(false)
  // Remembered per user in IndexedDB (taskflow_design_ui.panelPrefs).
  const [chatOpen, setChatOpen] = usePanelOpen("db.chat", currentUser?.id ?? null, true)
  // Map or Grid, remembered per user like the panels.
  const [gridView, setGridView] = usePanelOpen("db.gridView", currentUser?.id ?? null, false)
  // The map's last pan and zoom (per user, per project), mirrored in
  // localStorage so the first paint already uses it.
  const viewKey = `db.${projectId ?? 0}`
  const [savedView] = useState(() => readViewMirror(currentUser?.id ?? null, viewKey))
  // #1083: both sides resizable, the same default width, remembered per user.
  const { rowRef: panelRow, leftWidth, rightWidth, leftHandle, rightHandle } = useSidePanels(DB_CHAT_PANEL, DB_SIDE_PANEL, currentUser?.id ?? null, { left: chatOpen, right: true })
  const [groupDialog, setGroupDialog] = useState<{ slug: string | null } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }>>(new Map())
  // React Flow hides a node until it has measured it; a controlled node list
  // must hand the measurement back or the tables never appear.
  const [measured, setMeasured] = useState<Map<string, { width?: number; height?: number }>>(new Map())

  const load = useCallback(async () => {
    if (!projectId) return
    try {
      const next = await fetchDbSchema(projectId)
      setSchema((cur) => (cur && cur.version === next.version ? cur : next))
      setLoadError(null)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Couldn't load the schema.")
    }
  }, [projectId])

  // First load (and "Read schema again"), then a quiet refresh while the tab
  // is visible, so a model an agent writes shows up without a reload.
  useEffect(() => {
    const first = setTimeout(() => void load(), 0)
    const tick = setInterval(() => {
      if (document.visibilityState === "visible") void load()
    }, REFRESH_MS)
    return () => {
      clearTimeout(first)
      clearInterval(tick)
    }
  }, [load, reload])

  const doc: DbSchemaDoc = useMemo(() => schema?.doc ?? { models: [] }, [schema])
  const version = schema?.version ?? 0
  const openModel = draftNew ?? doc.models.find((m) => m.name === selected) ?? null

  const layout = useMemo(() => layoutModels(doc), [doc])
  const related = useMemo(() => (openModel ? relatedModels(doc, openModel.name) : null), [doc, openModel])
  const nodes: Node[] = useMemo(
    () =>
      doc.models.map((m) => ({
        id: m.name,
        type: "table",
        position: positions.get(m.name) ?? layout.get(m.name) ?? { x: 0, y: 0 },
        measured: measured.get(m.name),
        data: { model: m, dot: modelTone(m).dot, line: modelTone(m).line, groupDot: m.group ? toneFor(doc, m.group).dot : null, faded: related ? !related.has(m.name) : false, selected: openModel?.name === m.name },
      })),
    [doc, layout, positions, measured, related, openModel],
  )
  // Column to column (database.html): from the foreign-key field's row to the
  // target's key row, arrow at the target, in the target group's colour.
  const edges: Edge[] = useMemo(() => {
    // Brackets that share a side lane (same-column relations, self-joins)
    // each get their own offset, so stacked lines stay readable.
    const lane = new Map<string, number>()
    return fkEdges(doc).map((e) => {
        // An arrow wears the colour of the table it starts from (the one
        // holding the foreign key), so you can follow each table's lines.
        const from = doc.models.find((m) => m.name === e.source)
        const colour = from ? modelTone(from).line : "var(--muted-foreground)"
        const dim = related && !(related.has(e.source) && related.has(e.target))
        const at = (name: string) => (positions.get(name) ?? layout.get(name) ?? { x: 0 }).x
        const sides = facingSides(at(e.source), at(e.target), e.selfJoin)
        const laneKey = sides.from === sides.to ? `${Math.round(at(e.source))}:${sides.from}` : ""
        const nth = laneKey ? (lane.get(laneKey) ?? 0) : 0
        if (laneKey) lane.set(laneKey, nth + 1)
        const holder = doc.models.find((m) => m.name === e.source)
        const field = holder?.fields.find((f) => f.name === e.field)
        const kind = holder && field ? cardinality(holder, field) : "N:1"
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          sourceHandle: sourceHandle(e.field, sides.from),
          targetHandle: e.targetField ? targetHandle(e.targetField, sides.to) : undefined,
          type: "smoothstep",
          pathOptions: { offset: 18 + nth * 14, borderRadius: 6 },
          markerEnd: { type: MarkerType.ArrowClosed, color: colour, width: 16, height: 16 },
          // N:1 many-to-one, 1:1 one-to-one, M:N half of a join table.
          label: kind,
          labelStyle: { fontSize: 10, fontFamily: "var(--font-mono)", fill: colour, fontWeight: 600 },
          labelBgStyle: { fill: "var(--card)" },
          labelBgPadding: [4, 2] as [number, number],
          labelBgBorderRadius: 4,
          labelShowBg: true,
          style: { stroke: colour, strokeWidth: 1.5, strokeDasharray: e.selfJoin ? "6 4" : undefined, opacity: dim ? 0.2 : 1 },
        }
      })
  }, [doc, related, positions, layout])
  const onNodesChange = useCallback(
    (changes: NodeChange[]) => {
      const next = applyNodeChanges(changes, nodes)
      if (changes.some((c) => c.type === "position")) setPositions(new Map(next.map((n) => [n.id, n.position])))
      if (changes.some((c) => c.type === "dimensions")) setMeasured(new Map(next.map((n) => [n.id, n.measured ?? {}])))
    },
    [nodes],
  )

  const open = (name: string | null) => {
    setDraftNew(null)
    setSaveError(null)
    setSelected(name)
  }

  // Esc goes back to all models (not while typing, or with a dialog open).
  const focused = selected != null || draftNew != null
  useEffect(() => {
    if (!focused) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return
      const t = e.target as HTMLElement | null
      if (t?.closest("input, textarea, select, [contenteditable], [role=dialog]")) return
      setDraftNew(null)
      setSaveError(null)
      setSelected(null)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [focused])

  const commit = async (next: DbSchemaDoc) => {
    if (!projectId) return false
    setBusy(true)
    setSaveError(null)
    try {
      setSchema(await saveDbSchema(projectId, version, next))
      return true
    } catch (err) {
      if (err instanceof DbSaveError) {
        setSaveError({ message: err.message, errors: err.errors, stale: err.code === "version_conflict" })
        if (err.code === "version_conflict") void load()
      } else {
        setSaveError({ message: err instanceof Error ? err.message : "The save didn't go through.", errors: [], stale: false })
      }
      return false
    } finally {
      setBusy(false)
    }
  }

  if (!projectId) return null

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Toolbar (database.html) */}
      <div className="flex h-12 shrink-0 items-center gap-2 overflow-x-auto border-b border-border px-3 [&>*]:shrink-0">
        <Button variant={chatOpen ? "secondary" : "ghost"} size="sm" aria-pressed={chatOpen} onClick={() => setChatOpen((o) => !o)}>
          <MessageSquareIcon />
          Chat
        </Button>
        <span className="h-5 w-px bg-border" aria-hidden />
        <div className="inline-flex rounded-md border border-border p-0.5 text-sm" role="tablist" aria-label="Database view">
          {(
            [
              ["schema", "Schema", GitBranchIcon],
              ["data", "Data", TableIcon],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={cn("inline-flex h-7 items-center gap-1.5 rounded px-2.5", tab === id ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground hover:text-foreground")}
            >
              <Icon className="size-3.5" />
              {label}
            </button>
          ))}
        </div>
        <span className="hidden items-center gap-1.5 text-xs text-muted-foreground md:inline-flex">
          {version === 0 ? (
            "No models yet"
          ) : openModel ? (
            <>
              Schema v{version} by {schema?.updated_by_label}
              {schema?.updated_at ? `, ${timeAgo(schema.updated_at, now)}` : ""}
            </>
          ) : (
            <>
              <MousePointerClickIcon className="size-3.5" />
              Click a table to edit its fields
            </>
          )}
        </span>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={version === 0} onClick={() => setVersionsOpen(true)}>
            <HistoryIcon />
            <span className="hidden sm:inline">Versions</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setDraftNew({ name: "NewModel", fields: [{ name: "id", type: "i64", primary_key: true }] })
              setSelected(null)
              setSaveError(null)
            }}
          >
            <PlusIcon />
            <span className="hidden sm:inline">New model</span>
          </Button>
          {tab === "schema" && doc.models.length ? (
            // Map (the diagram) or Grid (every table as a card, by group).
            <div className="inline-flex rounded-full bg-muted p-0.5 text-xs" role="radiogroup" aria-label="Schema view">
              {([false, true] as const).map((g) => (
                <button key={String(g)} type="button" role="radio" aria-checked={gridView === g} onClick={() => setGridView(g)} className={cn("inline-flex h-7 items-center gap-1.5 rounded-full px-3", gridView === g ? "bg-background font-medium shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                  {g ? <LayoutGridIcon className="size-3.5" /> : <WorkflowIcon className="size-3.5" />}
                  {g ? "Grid" : "Map"}
                </button>
              ))}
            </div>
          ) : null}
          {tab === "schema" && doc.models.length && !gridView ? <ZoomControls /> : null}
        </div>
      </div>

      <div ref={panelRow} className="relative flex min-h-0 flex-1">
        {/* LEFT: the database room */}
        {chatOpen ? (
          <aside
            className="absolute inset-y-0 left-0 z-30 flex w-[min(24rem,100%)] min-h-0 flex-col border-r border-border bg-background shadow-2xl lg:relative lg:z-auto lg:w-(--panel-w) lg:shrink-0 lg:shadow-none"
            style={{ "--panel-w": `${leftWidth}px` } as CSSProperties}
          >
            <ResizeHandle {...leftHandle} label="Resize the database chat" />
            <DbRoom projectId={projectId} project={project} onClose={() => setChatOpen(false)} />
          </aside>
        ) : null}

        {/* MIDDLE: the schema map, or the open model's sample rows */}
        <main className="relative min-w-0 flex-1 bg-muted/30">
          {loadError ? (
            <p className="p-8 text-sm text-destructive">{loadError}</p>
          ) : tab === "schema" ? (
            doc.models.length === 0 && !draftNew ? (
              <Empty className="h-full">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <DatabaseIcon />
                  </EmptyMedia>
                  <EmptyTitle>No models yet</EmptyTitle>
                  <EmptyDescription>
                    Agents write this project&apos;s models with <code>db_write_model</code> as they build. Ask one in the chat, or add a model yourself.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : gridView ? (
              <SchemaGrid doc={doc} selected={openModel?.name ?? null} onOpen={open} />
            ) : (
              <>
                <ReactFlow
                  nodes={nodes}
                  edges={edges}
                  nodeTypes={NODE_TYPES}
                  onNodesChange={onNodesChange}
                  onNodeClick={(_, node) => open(node.id)}
                  onPaneClick={() => open(null)}
                  // The last pan and zoom you left the map at (ViewportMemory);
                  // a first visit fits the whole schema.
                  fitView={!savedView}
                  defaultViewport={savedView ?? undefined}
                  minZoom={0.2}
                  proOptions={{ hideAttribution: true }}
                  nodesConnectable={false}
                  // Pan by dragging the background, zoom with the wheel or a
                  // pinch, Shift-drag to box-select tables (then drag them together).
                  panOnDrag
                  zoomOnScroll
                  selectionKeyCode="Shift"
                  multiSelectionKeyCode={["Meta", "Control"]}
                  className="[--xy-controls-button-background-color:var(--card)] [--xy-controls-button-background-color-hover:var(--accent)] [--xy-controls-button-border-color:var(--border)] [--xy-controls-button-color:var(--foreground)] [--xy-minimap-background-color:var(--card)]"
                >
                  <Background gap={20} size={1} />
                  {openModel && !draftNew ? (
                    // Focused on one model (the rest are faded): say so, with the way back.
                    <div className="absolute top-3 right-3 z-10 flex max-w-[calc(100%-11rem)] items-center gap-2 rounded-full border border-border bg-background/95 py-1 pr-1 pl-3 text-xs whitespace-nowrap shadow-sm" title={`Showing ${openModel.name} and its relations`}>
                      <span className="min-w-0 truncate text-muted-foreground">
                        Focused on <span className="font-mono font-medium text-foreground">{openModel.name}</span>
                      </span>
                      <Button size="sm" variant="secondary" className="h-6 shrink-0 rounded-full px-2.5 text-xs" onClick={() => open(null)}>
                        Show all
                      </Button>
                    </div>
                  ) : null}
                  <ViewportMemory userId={currentUser?.id ?? null} viewKey={viewKey} />
                  {/* Zoom in / out, fit (centre) and lock, bottom right. */}
                  <Controls position="bottom-right" showInteractive aria-label="Map controls" />
                  <MiniMap position="top-left" pannable zoomable nodeColor="var(--muted-foreground)" maskColor="color-mix(in oklab, var(--background) 70%, transparent)" className="!h-24 !w-36 rounded-md border border-border" />
                </ReactFlow>
                <Legend />
              </>
            )
          ) : doc.models.length ? (
            <DataView doc={doc} selected={openModel && !draftNew ? openModel.name : null} version={version} busy={busy} onPick={open} onSave={(model, rows) => void commit(withModel(doc, { ...model, samples: rows }))} />
          ) : (
            <Empty className="h-full">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <TableIcon />
                </EmptyMedia>
                <EmptyTitle>No models yet</EmptyTitle>
                <EmptyDescription>Add a model first; its sample rows are edited here.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </main>

        {/* RIGHT: the models list, or the editor for the open model */}
        <aside
          className="relative hidden min-h-0 w-80 shrink-0 flex-col border-l border-border bg-background md:flex lg:w-(--panel-w)"
          style={{ "--panel-w": `${rightWidth}px` } as CSSProperties}
        >
          <ResizeHandle {...rightHandle} label="Resize the models panel" />
          {openModel ? (
            <ModelEditor
              key={`${draftNew ? "new" : openModel.name}@${version}`}
              doc={doc}
              model={openModel}
              isNew={!!draftNew}
              version={version}
              busy={busy}
              error={saveError}
              onClose={() => open(null)}
              onSave={async (model, previousName) => {
                if (await commit(withModel(doc, model, previousName))) {
                  setDraftNew(null)
                  setSelected(model.name)
                }
              }}
              onDelete={() => setConfirmDelete(openModel.name)}
              onNewGroup={() => setGroupDialog({ slug: null })}
              onCreateJoin={async (target) => {
                const { doc: next, added } = addRelation(doc, openModel.name, target, "many-to-many")
                if (await commit(next)) {
                  setDraftNew(null)
                  setSelected(added.model)
                }
              }}
            />
          ) : (
            <ModelsPanel
              doc={doc}
              schema={schema}
              selected={selected}
              busy={busy}
              onOpen={open}
              onNewModel={(group) => {
                setDraftNew({ name: "NewModel", group, fields: [{ name: "id", type: "i64", primary_key: true }] })
                setSelected(null)
                setSaveError(null)
              }}
              onEditGroup={(slug) => setGroupDialog({ slug })}
              onMoveModel={(name, group) => void commit({ ...doc, models: doc.models.map((m) => (m.name === name ? { ...m, group } : m)) })}
              onDeleteModel={(name) => setConfirmDelete(name)}
            />
          )}
        </aside>
      </div>

      {groupDialog ? (
        <GroupDialog
          doc={doc}
          group={groupDialog.slug ? (effectiveGroups(doc).find((g) => g.slug === groupDialog.slug) ?? null) : null}
          modelCount={groupDialog.slug ? doc.models.filter((m) => m.group === groupDialog.slug).length : 0}
          busy={busy}
          onClose={() => setGroupDialog(null)}
          onSave={async (group, previousSlug) => {
            let next = upsertGroup(doc, group, previousSlug)
            // A group made from the editor becomes the open model's group.
            if (!previousSlug && openModel && !draftNew) next = { ...next, models: next.models.map((m) => (m.name === openModel.name ? { ...m, group: group.slug } : m)) }
            if (!previousSlug && draftNew) setDraftNew({ ...draftNew, group: group.slug })
            if (await commit(next)) setGroupDialog(null)
          }}
          onDelete={
            groupDialog.slug
              ? async () => {
                  if (await commit(deleteGroup(doc, groupDialog.slug!))) setGroupDialog(null)
                }
              : undefined
          }
        />
      ) : null}

      <AlertDialog open={confirmDelete != null} onOpenChange={(o) => !o && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {confirmDelete}?</AlertDialogTitle>
            <AlertDialogDescription>It leaves the schema in a new version. Versions can bring it back.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                const name = confirmDelete
                setConfirmDelete(null)
                if (name && (await commit({ ...doc, models: doc.models.filter((m) => m.name !== name) })) && selected === name) setSelected(null)
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {versionsOpen ? (
        <VersionsDialog
          projectId={projectId}
          current={version}
          onClose={() => setVersionsOpen(false)}
          onRestored={(next) => {
            setSchema(next)
            setVersionsOpen(false)
          }}
        />
      ) : null}
    </div>
  )
}

const viewMirrorKey = (userId: number | null, key: string) => `taskflow.viewport.${userId ?? "anon"}.${key}`

function readViewMirror(userId: number | null, key: string): Viewport | null {
  try {
    const v = JSON.parse(localStorage.getItem(viewMirrorKey(userId, key)) ?? "null") as Viewport | null
    return v && [v.x, v.y, v.zoom].every(Number.isFinite) && v.zoom > 0 ? v : null
  } catch {
    return null
  }
}

/// Remembers the map's pan and zoom when you stop moving it (IndexedDB,
/// taskflow_design_ui.viewports, plus the localStorage mirror), and restores
/// the stored one when this device has no mirror yet.
function ViewportMemory({ userId, viewKey }: { userId: number | null; viewKey: string }) {
  const flow = useReactFlow()
  useEffect(() => {
    if (userId == null || readViewMirror(userId, viewKey)) return
    let cancelled = false
    void readViewportRow(userId, viewKey).then((v) => {
      if (!cancelled && v) void flow.setViewport(v)
    })
    return () => {
      cancelled = true
    }
  }, [userId, viewKey, flow])
  useOnViewportChange({
    onEnd: (v) => {
      try {
        localStorage.setItem(viewMirrorKey(userId, viewKey), JSON.stringify(v))
      } catch {
        /* private mode */
      }
      if (userId != null) void writeViewportRow(userId, viewKey, v)
    },
  })
  return null
}

/// Every table as a card, grouped by group, in a responsive grid: a calmer
/// way to scan a big schema than the map. Cards wear the table's colour.
function SchemaGrid({ doc, selected, onOpen }: { doc: DbSchemaDoc; selected: string | null; onOpen: (name: string) => void }) {
  const groups = effectiveGroups(doc)
  const sections = [
    ...groups.map((g) => ({ key: g.slug, name: g.name, dot: groupTone(doc, g.slug).dot, models: doc.models.filter((m) => m.group === g.slug) })),
    { key: "", name: "No group", dot: "bg-muted-foreground/50", models: doc.models.filter((m) => !m.group || !groups.some((g) => g.slug === m.group)) },
  ].filter((s) => s.models.length)
  return (
    <div className="h-full overflow-y-auto p-4">
      {sections.map((sec) => (
        <section key={sec.key || "none"} className="mb-6">
          <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
            <span className={cn("size-2 rounded-full", sec.dot)} aria-hidden />
            {sec.name}
            <span className="rounded-full bg-muted px-1.5 text-xs font-normal text-muted-foreground tabular-nums">{sec.models.length}</span>
          </h3>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-3">
            {sec.models.map((m) => {
              const tone = modelTone(m)
              const fks = m.fields.filter((f) => f.type === "fk").length
              return (
                <button
                  key={m.name}
                  type="button"
                  onClick={() => onOpen(m.name)}
                  className={cn("flex flex-col overflow-hidden rounded-lg border bg-card text-left text-xs shadow-sm transition hover:shadow-md", selected === m.name && "ring-2 ring-ring")}
                >
                  <span className="flex items-center gap-2 border-b px-3 py-2" style={{ backgroundColor: `color-mix(in oklab, ${tone.line} 10%, transparent)` }}>
                    <span className={cn("size-2.5 rounded-full", tone.dot)} aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-mono text-[13px] font-semibold">{m.name}</span>
                    <span className="text-muted-foreground tabular-nums">{m.fields.length} fields{fks ? ` · ${fks} FK` : ""}</span>
                  </span>
                  <span className="block max-h-48 overflow-hidden">
                    {m.fields.slice(0, 8).map((f) => (
                      <span key={f.name} className="flex items-center gap-2 border-b px-3 py-1 last:border-b-0">
                        <span className="w-5 shrink-0 text-[10px] font-semibold text-muted-foreground">{f.primary_key ? "PK" : f.type === "fk" ? <span className="text-link">FK</span> : ""}</span>
                        <span className="min-w-0 flex-1 truncate font-mono">{f.name}</span>
                        <span className="shrink-0 font-mono text-muted-foreground">{f.type === "fk" ? (f.fk?.model ?? "fk") : f.type}</span>
                      </span>
                    ))}
                    {m.fields.length > 8 ? <span className="block px-3 py-1 text-muted-foreground">+{m.fields.length - 8} more</span> : null}
                  </span>
                </button>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}

/// database.html's "− 100% +" in the toolbar.
function ZoomControls() {
  const flow = useReactFlow()
  const { zoom } = useViewport()
  return (
    <div className="flex items-center rounded-md border border-border">
      <Button variant="ghost" size="icon-sm" aria-label="Zoom out" onClick={() => void flow.zoomOut()}>
        <MinusIcon />
      </Button>
      <button type="button" className="w-12 text-center text-xs tabular-nums" title="Fit the whole schema" onClick={() => void flow.fitView()}>
        {Math.round(zoom * 100)}%
      </button>
      <Button variant="ghost" size="icon-sm" aria-label="Zoom in" onClick={() => void flow.zoomIn()}>
        <PlusIcon />
      </Button>
    </div>
  )
}

function Legend() {
  return (
    <div className="pointer-events-none absolute bottom-3 left-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md bg-background/80 px-2 py-1 text-xs text-muted-foreground backdrop-blur">
      <span className="inline-flex items-center gap-1.5">
        <span className="h-0.5 w-4 bg-chart-1" aria-hidden />
        relation, arrow at the model it points to
      </span>
      <span>
        <b className="font-mono">N:1</b> many-to-one · <b className="font-mono">1:1</b> one-to-one · <b className="font-mono">M:N</b> many-to-many (through a join table)
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="w-4 border-t-2 border-dashed border-chart-1" aria-hidden />
        joins a model to itself
      </span>
      <span>? optional</span>
    </div>
  )
}

/// The Data tab: pick a model (the open one, else the first) and edit its
/// sample rows. These are example rows kept in the schema document (what an
/// app would seed or show), not a live database.
function DataView({ doc, selected, version, busy, onPick, onSave }: { doc: DbSchemaDoc; selected: string | null; version: number; busy: boolean; onPick: (name: string) => void; onSave: (model: DbModel, rows: Record<string, unknown>[]) => void }) {
  const model = doc.models.find((m) => m.name === selected) ?? doc.models[0]
  const items = Object.fromEntries(doc.models.map((m) => [m.name, m.name]))
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border px-3 py-2">
        <Select items={items} value={model.name} onValueChange={(v) => v && onPick(v as string)}>
          <SelectTrigger aria-label="Model" className="h-8 w-56 font-mono text-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {doc.models.map((m) => (
              <SelectItem key={m.name} value={m.name} className="font-mono text-sm">
                <span className={cn("size-2 rounded-full", toneFor(doc, m.group).dot)} aria-hidden />
                {m.name}
                <span className="ml-auto pl-3 text-xs text-muted-foreground">{m.samples?.length ?? 0}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="text-xs text-muted-foreground">Sample rows: example data kept with the schema, for agents and for you to see the model filled in.</span>
      </div>
      <div className="min-h-0 flex-1">
        <DataTab key={`${model.name}@${version}`} model={model} busy={busy} onSave={(rows) => onSave(model, rows)} />
      </div>
    </div>
  )
}

function VersionsDialog({ projectId, current, onClose, onRestored }: { projectId: number; current: number; onClose: () => void; onRestored: (next: DbSchema) => void }) {
  const [versions, setVersions] = useState<DbVersionSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    fetchDbVersions(projectId)
      .then((v) => !cancelled && setVersions(v))
      .catch((e: Error) => !cancelled && setError(e.message))
    return () => {
      cancelled = true
    }
  }, [projectId])
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] w-[min(36rem,calc(100vw-2rem))] overflow-y-auto">
        <DialogTitle>Schema versions</DialogTitle>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        {versions === null && !error ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
        <ul className="divide-y divide-border text-sm">
          {(versions ?? []).map((v) => (
            <li key={v.version} className="flex items-center gap-3 py-2">
              <span className="w-10 font-mono text-xs text-muted-foreground">v{v.version}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate">{v.note}</span>
                <span className="text-xs text-muted-foreground">
                  {v.author_label}
                  {v.created_at ? `, ${new Date(v.created_at).toLocaleString()}` : ""}
                </span>
              </span>
              {v.version === current ? (
                <span className="text-xs text-muted-foreground">Current</span>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    try {
                      onRestored(await restoreDbVersion(projectId, v.version, current))
                    } catch (e) {
                      setError(e instanceof Error ? e.message : "The restore didn't go through.")
                    }
                  }}
                >
                  Restore
                </Button>
              )}
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  )
}

/// The database room, found by the id the backend gives for it (not by
/// title). It is created on first use, so a project that just got one
/// refreshes its channel list once to see it.
function DbRoom({ projectId, project, onClose }: { projectId: number; project: Project; onClose: () => void }) {
  const { live, currentUser, applyLiveUpdate, reloadLive, setChatSurfaceMounted } = useWorkspace()
  const detail = useDetail()
  const [room, setRoom] = useState<{ id: number; title: string } | null>(null)
  const [roomError, setRoomError] = useState<string | null>(null)
  const refreshed = useRef(false)

  // The chat slices (messages, read cursors) load while this room is up.
  useEffect(() => {
    setChatSurfaceMounted(true)
    return () => setChatSurfaceMounted(false)
  }, [setChatSurfaceMounted])

  useEffect(() => {
    let cancelled = false
    fetchDbRoom(projectId)
      .then((r) => !cancelled && setRoom({ id: r.channel_id, title: r.title }))
      .catch((e: Error) => !cancelled && setRoomError(e.message))
    return () => {
      cancelled = true
    }
  }, [projectId])

  const known = !!room && !!live?.agentChannels.some((c) => c.id === room.id)
  useEffect(() => {
    if (room && live?.agentChannelsLoaded && !known && !refreshed.current) {
      refreshed.current = true
      void reloadLive()
    }
  }, [room, known, live?.agentChannelsLoaded, reloadLive])

  const { outletContext } = useAgentChat({
    project,
    liveWorkspace: live,
    currentUser,
    onWorkspaceUpdate: applyLiveUpdate,
    onRefreshWorkspace: reloadLive,
    selectedChatId: room ? `live:channel:${room.id}` : null,
    onComposeTask: (body) => {
      if (seedTaskFrom(body)) detail.open({ kind: "new-task", status: "not_started" })
    },
  })
  const chat = outletContext.selectedChat

  return (
    <>
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
        <HashIcon className="size-4 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{room?.title ?? "Database room"}</span>
        <Button variant="ghost" size="icon-sm" aria-label="Close the chat" onClick={onClose}>
          <XIcon />
        </Button>
      </div>
      {roomError ? (
        <p className="p-4 text-sm text-destructive">{roomError}</p>
      ) : !chat || !room || chat.id !== `live:channel:${room.id}` ? (
        <p className="p-4 text-sm text-muted-foreground">Opening the database room…</p>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <RoomConversation context={{ ...outletContext, selectedChat: chat }} channelId={room.id} onShowActor="none" />
        </div>
      )}
    </>
  )
}
