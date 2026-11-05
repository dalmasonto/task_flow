/// The Database page (#885): the data model of the project being built, as
/// agents wrote it and the person edited it.
///
/// Layout (matches the approved mocks, panels as on Design): the database room's
/// chat on the LEFT, the diagram (or the Data tab) in the middle, the models list
/// on the RIGHT — which the model editor takes over while a model is open, so the
/// diagram stays visible with the open model's related tables highlighted.

import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Background,
  type Edge,
  type Node,
  type NodeChange,
  ReactFlow,
  applyNodeChanges,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { DatabaseIcon, GitBranchIcon, HistoryIcon, MessageSquareIcon, PlusIcon, TableIcon } from "lucide-react"

import { AgentsConversationView } from "@/components/chat/conversation-view"
import { useAgentChat } from "@/components/chat/use-agent-chat"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { type AuthUser } from "@/lib/auth-api"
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
import { type TaskflowWorkspace } from "@/lib/taskflow-api"
import { cn } from "@/lib/utils"
import { type Project } from "@/lib/workspace-view"

import { ResizeHandle } from "../design/resize-handle"
import { fitPanels, usePanelWidth, type PanelSpec } from "../design/panel-resize"
import { DataTab } from "./data-tab"
import { fkEdges, groupsOf, layoutModels, relatedModels, toneFor, withModel } from "./db-graph"
import { DbTableNode } from "./db-table-node"
import { ModelEditor } from "./model-editor"

const DB_CHAT_PANEL: PanelSpec = { key: "db.chat", min: 280, max: 640, initial: 360 }
const DB_SIDE_PANEL: PanelSpec = { key: "db.side", min: 260, max: 720, initial: 300 }
const NODE_TYPES = { table: DbTableNode }

type SaveState = { message: string; errors: string[]; stale: boolean } | null

export function DatabasePage({
  projectId,
  project,
  liveWorkspace,
  currentUser,
  onWorkspaceUpdate,
  onRefreshWorkspace,
  onComposeTask,
}: {
  projectId: number | null
  project: Project | null
  liveWorkspace: TaskflowWorkspace | null
  currentUser: AuthUser | null
  onWorkspaceUpdate: (updater: (workspace: TaskflowWorkspace) => TaskflowWorkspace) => void
  onRefreshWorkspace: () => Promise<void>
  onComposeTask: (body: string) => void
}) {
  const [schema, setSchema] = useState<DbSchema | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [tab, setTab] = useState<"schema" | "data">("schema")
  const [selected, setSelected] = useState<string | null>(null)
  const [draftNew, setDraftNew] = useState<DbModel | null>(null)
  const [busy, setBusy] = useState(false)
  const [saveError, setSaveError] = useState<SaveState>(null)
  const [versionsOpen, setVersionsOpen] = useState(false)
  const [chatOpen, setChatOpen] = useState(true)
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
      setLoadError(err instanceof Error ? err.message : "Could not load the schema.")
    }
  }, [projectId])

  // First load, then a quiet refresh every 10 s while the tab is visible, so a
  // model an agent writes shows up without a reload.
  useEffect(() => {
    const first = setTimeout(() => void load(), 0)
    const tick = setInterval(() => {
      if (document.visibilityState === "visible") void load()
    }, 10_000)
    return () => {
      clearTimeout(first)
      clearInterval(tick)
    }
  }, [load])

  const doc: DbSchemaDoc = useMemo(() => schema?.doc ?? { models: [] }, [schema])
  const version = schema?.version ?? 0
  const openModel = draftNew ?? doc.models.find((m) => m.name === selected) ?? null

  // Positions: the automatic layout, overridden by wherever the person dragged.
  const layout = useMemo(() => layoutModels(doc), [doc])
  const related = useMemo(() => (openModel ? relatedModels(doc, openModel.name) : null), [doc, openModel])
  const nodes: Node[] = useMemo(
    () =>
      doc.models.map((m) => ({
        id: m.name,
        type: "table",
        position: positions.get(m.name) ?? layout.get(m.name) ?? { x: 0, y: 0 },
        measured: measured.get(m.name),
        data: {
          model: m,
          dot: toneFor(doc, m.group).dot,
          faded: related ? !related.has(m.name) : false,
          selected: openModel?.name === m.name,
        },
      })),
    [doc, layout, positions, measured, related, openModel],
  )
  const edges: Edge[] = useMemo(
    () =>
      fkEdges(doc).map((e) => {
        const target = doc.models.find((m) => m.name === e.target)
        const stroke = toneFor(doc, target?.group).line
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          label: e.field,
          animated: false,
          style: { stroke, strokeWidth: 2, strokeDasharray: e.selfJoin ? "6 4" : undefined, opacity: related && !(related.has(e.source) && related.has(e.target)) ? 0.25 : 1 },
          labelStyle: { fontSize: 10 },
        }
      }),
    [doc, related],
  )
  const onNodesChange = useCallback(
    (changes: NodeChange[]) => {
      const next = applyNodeChanges(changes, nodes)
      if (changes.some((c) => c.type === "position")) setPositions(new Map(next.map((n) => [n.id, n.position])))
      if (changes.some((c) => c.type === "dimensions")) setMeasured(new Map(next.map((n) => [n.id, n.measured ?? {}])))
    },
    [nodes],
  )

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
        setSaveError({ message: err instanceof Error ? err.message : "Save failed.", errors: [], stale: false })
      }
      return false
    } finally {
      setBusy(false)
    }
  }

  // Panels (#1083): resizable, re-fitted every render so the diagram keeps its minimum.
  const rowRef = useRef<HTMLDivElement>(null)
  const [rowW, setRowW] = useState(0)
  useEffect(() => {
    const el = rowRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setRowW(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [projectId])
  const [chatStored, setChatStored] = usePanelWidth(DB_CHAT_PANEL)
  const [sideStored, setSideStored] = usePanelWidth(DB_SIDE_PANEL)
  const [lastDragged, setLastDragged] = useState<"a" | "b">("b")
  const [chatW, sideW] = fitPanels(
    rowW,
    { stored: chatStored, spec: DB_CHAT_PANEL, open: chatOpen },
    { stored: sideStored, spec: DB_SIDE_PANEL, open: true },
    lastDragged,
  )
  const rowWidth = useCallback(() => rowRef.current?.clientWidth ?? 0, [])

  if (!projectId || !project) {
    return <p className="p-8 text-sm text-muted-foreground">Pick a project first: the Database page shows one project's data model.</p>
  }

  return (
    <section className="flex h-full min-h-0 flex-col bg-background">
      {/* Toolbar */}
      <header className="flex h-12 shrink-0 items-center gap-2 overflow-x-auto border-b px-2 sm:px-3 [&>*]:shrink-0">
        <Button variant={chatOpen ? "secondary" : "ghost"} size="sm" className="gap-1.5" aria-pressed={chatOpen} onClick={() => setChatOpen((o) => !o)}>
          <MessageSquareIcon className="size-4" />
          Chat
        </Button>
        <span className="h-5 w-px bg-border" />
        <div className="inline-flex rounded-md border p-0.5 text-sm" role="tablist" aria-label="Database view">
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
              className={cn("inline-flex h-7 items-center gap-1.5 rounded px-2.5", tab === id ? "bg-accent font-medium" : "text-muted-foreground hover:text-foreground")}
            >
              <Icon className="size-3.5" />
              {label}
            </button>
          ))}
        </div>
        <span className="hidden text-xs text-muted-foreground md:inline">
          {version === 0 ? "No models yet" : `Schema v${version} by ${schema?.updated_by_label}`}
        </span>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="outline" size="sm" className="gap-1.5" disabled={version === 0} onClick={() => setVersionsOpen(true)}>
            <HistoryIcon className="size-4" />
            <span className="hidden sm:inline">Versions</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="gap-1.5"
            onClick={() => {
              setDraftNew({ name: "NewModel", fields: [{ name: "id", type: "i64", primary_key: true }] })
              setSelected(null)
              setSaveError(null)
            }}
          >
            <PlusIcon className="size-4" />
            <span className="hidden sm:inline">New model</span>
          </Button>
        </div>
      </header>

      <div ref={rowRef} className="relative flex min-h-0 flex-1">
        {/* LEFT: the database room */}
        <aside
          className={cn(
            "min-h-0 flex-col border-r bg-background",
            "absolute inset-y-0 left-0 z-30 w-[min(360px,100%)] shadow-2xl lg:relative lg:z-auto lg:w-(--panel-w) lg:shrink-0 lg:shadow-none",
            chatOpen ? "flex" : "hidden",
          )}
          style={{ "--panel-w": `${chatW || chatStored}px` } as CSSProperties}
        >
          <ResizeHandle
            edge="right"
            width={chatW || chatStored}
            spec={DB_CHAT_PANEL}
            otherWidth={sideW}
            rowWidth={rowWidth}
            onChange={(w, persist) => {
              setLastDragged("a")
              setChatStored(w, persist)
            }}
            label="Resize the database chat"
          />
          <DbChatRail
            projectId={projectId}
            project={project}
            liveWorkspace={liveWorkspace}
            currentUser={currentUser}
            onWorkspaceUpdate={onWorkspaceUpdate}
            onRefreshWorkspace={onRefreshWorkspace}
            onComposeTask={onComposeTask}
          />
        </aside>

        {/* MIDDLE: the diagram, or the selected model's rows */}
        <main className="relative min-w-0 flex-1 bg-muted/30">
          {loadError ? (
            <p className="p-8 text-sm text-destructive">{loadError}</p>
          ) : tab === "schema" ? (
            doc.models.length === 0 && !draftNew ? (
              <div className="grid h-full place-items-center p-8 text-center">
                <div className="max-w-sm space-y-2">
                  <DatabaseIcon className="mx-auto size-8 text-muted-foreground" />
                  <p className="font-medium">No models yet</p>
                  <p className="text-sm text-muted-foreground">
                    Agents write this project's models with <code>db_write_model</code> as they build. Ask one in the chat on the left,
                    or add a model yourself.
                  </p>
                </div>
              </div>
            ) : (
              <ReactFlow
                nodes={nodes}
                edges={edges}
                nodeTypes={NODE_TYPES}
                onNodesChange={onNodesChange}
                onNodeClick={(_, node) => {
                  setDraftNew(null)
                  setSaveError(null)
                  setSelected(node.id)
                }}
                onPaneClick={() => setSelected(null)}
                fitView
                minZoom={0.2}
                proOptions={{ hideAttribution: true }}
                nodesConnectable={false}
              >
                <Background gap={20} size={1} />
              </ReactFlow>
            )
          ) : openModel && !draftNew ? (
            <DataTab
              key={`${openModel.name}@${version}`}
              model={openModel}
              busy={busy}
              onSave={(rows) => void commit(withModel(doc, { ...openModel, samples: rows }))}
            />
          ) : (
            <p className="p-8 text-sm text-muted-foreground">Pick a model on the right to see and edit its sample rows.</p>
          )}
        </main>

        {/* RIGHT: the models list, or the editor for the open model */}
        <aside
          className="relative hidden min-h-0 flex-col border-l bg-background md:flex md:w-(--panel-w) md:shrink-0"
          style={{ "--panel-w": `${sideW || sideStored}px` } as CSSProperties}
        >
          <ResizeHandle
            edge="left"
            width={sideW || sideStored}
            spec={DB_SIDE_PANEL}
            otherWidth={chatW}
            rowWidth={rowWidth}
            onChange={(w, persist) => {
              setLastDragged("b")
              setSideStored(w, persist)
            }}
            label="Resize the models panel"
          />
          {openModel ? (
            <ModelEditor
              key={`${draftNew ? "new" : openModel.name}@${version}`}
              doc={doc}
              model={openModel}
              isNew={!!draftNew}
              version={version}
              busy={busy}
              error={saveError}
              onClose={() => {
                setSelected(null)
                setDraftNew(null)
                setSaveError(null)
              }}
              onSave={async (model, previousName) => {
                if (await commit(withModel(doc, model, previousName))) {
                  setDraftNew(null)
                  setSelected(model.name)
                }
              }}
              onDelete={async () => {
                if (!window.confirm(`Delete ${openModel.name}? Versions can bring it back.`)) return
                if (await commit({ ...doc, models: doc.models.filter((m) => m.name !== openModel.name) })) setSelected(null)
              }}
            />
          ) : (
            <ModelsList doc={doc} selected={selected} onSelect={(n) => { setDraftNew(null); setSelected(n) }} />
          )}
        </aside>
      </div>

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
    </section>
  )
}

function ModelsList({ doc, selected, onSelect }: { doc: DbSchemaDoc; selected: string | null; onSelect: (name: string) => void }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3">
      <ul className="space-y-4 text-sm">
        {groupsOf(doc).map((g) => {
          const models = doc.models.filter((m) => (m.group ?? "") === g)
          return (
            <li key={g || "_"}>
              <p className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                <span className={cn("size-2 rounded-sm", toneFor(doc, g || undefined).dot)} />
                {g || "Other"}
                <span className="ml-auto tabular-nums">{models.length}</span>
              </p>
              <ul className="mt-1 space-y-0.5 font-mono text-xs">
                {models.map((m) => (
                  <li key={m.name}>
                    <button
                      type="button"
                      onClick={() => onSelect(m.name)}
                      className={cn("flex w-full items-center rounded px-2 py-1 text-left hover:bg-accent", selected === m.name && "bg-accent font-semibold")}
                    >
                      <span className="truncate">{m.name}</span>
                      <span className="ml-auto pl-2 text-muted-foreground">{m.fields.length}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </li>
          )
        })}
      </ul>
      {doc.models.length ? <p className="mt-6 text-xs text-muted-foreground">Click a table or a name to edit it.</p> : null}
    </div>
  )
}

function VersionsDialog({
  projectId,
  current,
  onClose,
  onRestored,
}: {
  projectId: number
  current: number
  onClose: () => void
  onRestored: (next: DbSchema) => void
}) {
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
        <ul className="divide-y text-sm">
          {(versions ?? []).map((v) => (
            <li key={v.version} className="flex items-center gap-3 py-2">
              <span className="w-10 font-mono text-xs text-muted-foreground">v{v.version}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate">{v.note}</span>
                <span className="text-xs text-muted-foreground">{v.created_at ? new Date(v.created_at).toLocaleString() : ""}</span>
              </span>
              {v.version === current ? (
                <span className="text-xs text-muted-foreground">current</span>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    try {
                      onRestored(await restoreDbVersion(projectId, v.version, current))
                    } catch (e) {
                      setError(e instanceof Error ? e.message : "Restore failed.")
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

/// The database room, selected by the id the backend gives for it (not by
/// title). The room is created on first use, so a project that just got one
/// refreshes its channel list once to see it.
function DbChatRail({
  projectId,
  project,
  liveWorkspace,
  currentUser,
  onWorkspaceUpdate,
  onRefreshWorkspace,
  onComposeTask,
}: {
  projectId: number
  project: Project
  liveWorkspace: TaskflowWorkspace | null
  currentUser: AuthUser | null
  onWorkspaceUpdate: (updater: (workspace: TaskflowWorkspace) => TaskflowWorkspace) => void
  onRefreshWorkspace: () => Promise<void>
  onComposeTask: (body: string) => void
}) {
  const [roomId, setRoomId] = useState<number | null>(null)
  const refreshed = useRef(false)
  useEffect(() => {
    let cancelled = false
    fetchDbRoom(projectId)
      .then((r) => !cancelled && setRoomId(r.channel_id))
      .catch(() => null)
    return () => {
      cancelled = true
    }
  }, [projectId])
  const known = !!roomId && !!liveWorkspace?.agentChannels?.some((c: { id: number }) => c.id === roomId)
  useEffect(() => {
    if (roomId && liveWorkspace?.agentChannelsLoaded && !known && !refreshed.current) {
      refreshed.current = true
      void onRefreshWorkspace()
    }
  }, [roomId, known, liveWorkspace?.agentChannelsLoaded, onRefreshWorkspace])

  const { outletContext } = useAgentChat({
    project,
    liveWorkspace,
    currentUser,
    onWorkspaceUpdate,
    onRefreshWorkspace,
    selectedChatId: roomId ? `live:channel:${roomId}` : null,
    onComposeTask,
  })
  const chat = outletContext.selectedChat
  if (!chat || chat.id !== `live:channel:${roomId}`) {
    return <p className="p-4 text-sm text-muted-foreground">Opening the database room…</p>
  }
  return <AgentsConversationView {...outletContext} selectedChat={chat} />
}
