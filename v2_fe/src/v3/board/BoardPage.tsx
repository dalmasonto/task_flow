/// The v3 board (design: board.html, board-filters, board--empty,
/// board--loading). The store operations are v2's tested ones, through the
/// workspace: the optimistic move + write, per-column paging, server totals.
import { useState, type DragEvent, type ReactNode } from "react"
import { Link, useNavigate } from "react-router-dom"
import { ColumnsIcon, EyeIcon, EyeOffIcon, KanbanIcon, ListFilterIcon, ListIcon, PlusIcon, SearchIcon, TimerIcon, TriangleAlertIcon, XIcon } from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectGroup, SelectGroupLabel, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import type { ColumnId, Priority, Task } from "@/lib/workspace-view"
import { usePanelOpen } from "@/components/panels/panel-width"
import { cn } from "@/lib/utils"

import { TaskStatusChip } from "../components/status-chip"
import { pageGroupOf, statusOf, STATUS_ORDER } from "../lib/task-status"
import { useMoveTask } from "../lib/use-move-task"
import { V3Shell } from "../shell/V3Shell"
import { useWorkspace } from "../workspace"
import { EMPTY_FILTER, filterCount, filterIsActive, type AssigneeFilter, type BoardFilter, type DueFilter } from "./board-logic"
import { columnKeyOf, type BoardColumn } from "./columns"
import { useBoardColumns } from "./use-board-columns"
import { useBoardData, useBoardFilter } from "./use-board-data"
import { useColumnFeeds } from "./use-column-feeds"
import { TaskCard } from "./TaskCard"
import { NewTaskLink } from "../components/task-link"

const PRIORITIES: Priority[] = ["critical", "high", "normal", "low"]
const PRIORITY_LABEL: Record<Priority, string> = { critical: "Critical", high: "High", normal: "Normal", low: "Low" }
const DUE_LABEL: Record<DueFilter, string> = { any: "Any", overdue: "Overdue", week: "Next 7 days", none: "No due date" }
const ASSIGNEE_GROUPS: Record<string, string> = { all: "Anyone", mine: "Assigned to me", unassigned: "Unassigned", agents: "Any agent", people: "Any person" }

export function ViewTabs({ active }: { active: "board" | "list" }) {
  return (
    <div className="inline-flex rounded-md border border-border p-0.5 text-sm" role="tablist" aria-label="View">
      {(
        [
          ["board", "/board", ColumnsIcon, "Board"],
          ["list", "/board/list", ListIcon, "List"],
        ] as const
      ).map(([id, to, Icon, label]) => (
        <Link
          key={id}
          to={to}
          role="tab"
          aria-selected={active === id}
          className={cn(
            "inline-flex h-7 items-center gap-1.5 rounded px-2",
            active === id ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground hover:text-foreground",
          )}
        >
          <Icon className="size-4" aria-hidden />
          {label}
        </Link>
      ))}
    </div>
  )
}

function Segmented<T extends string>({ value, options, onChange, label, multi }: { value: T[]; options: [T, string][]; onChange: (v: T[]) => void; label: string; multi?: boolean }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1">
      {options.map(([v, text]) => {
        const on = value.includes(v)
        return (
          <button
            key={v}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(multi ? (on ? value.filter((x) => x !== v) : [...value, v]) : [v])}
            className={cn(
              "h-7 rounded-full border px-2.5 text-xs transition-colors",
              on ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {text}
          </button>
        )
      })}
    </div>
  )
}

function FilterField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      {children}
    </div>
  )
}

/// The board's filter: search inline, everything else in one popover. It
/// narrows the cards in every column; columns themselves always stay.
function BoardFilters({ filter, onChange, repos }: { filter: BoardFilter; onChange: (f: BoardFilter) => void; repos: string[] }) {
  const { live } = useWorkspace()
  const n = filterCount(filter)
  const people = (live?.members ?? []).filter((m) => m.user != null && m.status === "active")
  const agents = live?.agents ?? []
  const assigneeItems: Record<string, string> = {
    ...ASSIGNEE_GROUPS,
    ...Object.fromEntries(agents.map((a) => [`agent:${a.id}`, a.display_name])),
    ...Object.fromEntries(people.map((m) => [`user:${m.user}`, m.display_name])),
  }
  return (
    <>
      <div className="relative w-full sm:w-64">
        <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          value={filter.search}
          onChange={(e) => onChange({ ...filter, search: e.target.value })}
          placeholder="Search #id or title"
          aria-label="Search tasks"
          className="h-8 rounded-full pl-8"
        />
      </div>
      <Popover>
        <PopoverTrigger render={<Button variant="outline" size="sm" className={cn("h-8 rounded-full font-normal", n > 0 && "border-primary/50")} />}>
          <ListFilterIcon />
          Filters
          {n > 0 ? <span className="rounded-full bg-primary px-1.5 text-[11px] font-medium tabular-nums text-primary-foreground">{n}</span> : null}
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 gap-4">
          <FilterField label="Assignee">
            <Select items={assigneeItems} value={filter.assignee} onValueChange={(v) => onChange({ ...filter, assignee: (v ?? "all") as AssigneeFilter })}>
              <SelectTrigger className="h-8 w-full" aria-label="Assignee">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(ASSIGNEE_GROUPS).map(([k, v]) => (
                  <SelectItem key={k} value={k}>
                    {v}
                  </SelectItem>
                ))}
                {agents.length ? (
                  <SelectGroup>
                    <SelectGroupLabel>Agents</SelectGroupLabel>
                    {agents.map((a) => (
                      <SelectItem key={a.id} value={`agent:${a.id}`}>
                        {a.display_name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ) : null}
                {people.length ? (
                  <SelectGroup>
                    <SelectGroupLabel>People</SelectGroupLabel>
                    {people.map((m) => (
                      <SelectItem key={m.id} value={`user:${m.user}`}>
                        {m.display_name}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ) : null}
              </SelectContent>
            </Select>
          </FilterField>
          <FilterField label="Priority">
            <Segmented multi label="Priority" value={filter.priorities} options={PRIORITIES.map((p) => [p, PRIORITY_LABEL[p]])} onChange={(priorities) => onChange({ ...filter, priorities })} />
          </FilterField>
          <FilterField label="Due">
            <Segmented label="Due" value={[filter.due]} options={Object.entries(DUE_LABEL) as [DueFilter, string][]} onChange={([due]) => onChange({ ...filter, due: due ?? "any" })} />
          </FilterField>
          {repos.length ? (
            <FilterField label="Repository">
              <Select
                items={{ all: "Any repository", ...Object.fromEntries(repos.map((r) => [r, r])) }}
                value={filter.repo}
                onValueChange={(v) => onChange({ ...filter, repo: v ?? "all" })}
              >
                <SelectTrigger className="h-8 w-full" aria-label="Repository">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any repository</SelectItem>
                  {repos.map((r) => (
                    <SelectItem key={r} value={r}>
                      {r}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FilterField>
          ) : null}
          <div className="flex justify-end border-t border-border pt-3">
            <Button variant="ghost" size="sm" disabled={n === 0} onClick={() => onChange({ ...EMPTY_FILTER, search: filter.search })}>
              Reset filters
            </Button>
          </div>
        </PopoverContent>
      </Popover>
      {filterIsActive(filter) ? (
        <Button variant="ghost" size="sm" className="h-8 rounded-full" onClick={() => onChange(EMPTY_FILTER)}>
          <XIcon />
          Clear
        </Button>
      ) : null}
    </>
  )
}

export function BoardToolbar({
  view,
  filter,
  onFilter,
  repos,
  beside,
}: {
  /// Next to the Board/List switch (the board's "Show hidden" toggle), so it
  /// never widens the columns' scroller.
  beside?: ReactNode
  view: "board" | "list"
  filter: BoardFilter
  onFilter: (f: BoardFilter) => void
  repos: string[]
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2 lg:px-6">
      <ViewTabs active={view} />
      {beside}
      <span className="mx-1 hidden h-5 w-px bg-border sm:block" aria-hidden />
      <BoardFilters filter={filter} onChange={onFilter} repos={repos} />
    </div>
  )
}

export function NewTaskButton() {
  return (
    <>
      <Button variant="ghost" size="sm" render={<Link to="/sessions" />} nativeButton={false} className="hidden sm:inline-flex">
        <TimerIcon />
        Sessions
      </Button>
      <Button size="sm" render={<NewTaskLink />} nativeButton={false}>
        <PlusIcon />
        <span className="hidden sm:inline">New task</span>
      </Button>
    </>
  )
}

function BoardEmpty() {
  return (
    <Empty className="mx-auto mt-10 h-auto max-w-lg flex-none rounded-2xl border border-dashed p-8">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <KanbanIcon />
        </EmptyMedia>
        <EmptyTitle>No tasks yet</EmptyTitle>
        <EmptyDescription>
          Tasks are how your agents know what to work on. Add one yourself, or ask an agent in chat to read the repo and draft the first few.
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="w-full gap-2">
        <Button className="w-full" render={<NewTaskLink />} nativeButton={false}>
          <PlusIcon />
          Create your first task
        </Button>
        <Button variant="outline" className="w-full" render={<Link to="/chat" />} nativeButton={false}>
          Ask an agent to propose tasks
        </Button>
        <p className="pt-2 text-xs text-muted-foreground">
          Agents can create tasks too, with <code className="font-mono">create_task</code>.
        </p>
      </EmptyContent>
    </Empty>
  )
}

function BoardSkeleton() {
  return (
    <div className="flex h-full gap-3 overflow-hidden p-4 lg:px-6" aria-busy="true" aria-label="Loading the board">
      {STATUS_ORDER.slice(0, 6).map((c, i) => (
        <div key={c} className="flex h-full w-[85vw] shrink-0 flex-col sm:w-72">
          <Skeleton className="mb-2 h-6 w-28" />
          <div className="flex-1 space-y-2 rounded-xl bg-muted/50 p-2">
            {Array.from({ length: 4 - (i % 3) }, (_, k) => (
              <Skeleton key={k} className="h-20 w-full rounded-lg" />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

export function BoardPage() {
  const navigate = useNavigate()
  const { activeProject, isSyncing, board, currentUser } = useWorkspace()
  const [filter, setFilter] = useBoardFilter()
  const { shown, card, repos, all, rawById } = useBoardData(filter)
  const [dragged, setDragged] = useState<string | null>(null)
  const [target, setTarget] = useState<{ column: string; taskId: string | null; position: "before" | "after" } | null>(null)
  const cols = useBoardColumns()
  const move = useMoveTask()
  // Remembered in this browser, per person and project (hidden columns are
  // a project's own), like the other panel switches.
  const [showHidden, setShowHidden] = usePanelOpen(`board.showHidden.${activeProject?.id ?? "none"}`, currentUser?.id ?? null, false)
  const rawOf = (id: string) => rawById.get(id)
  const keyOfTask = (t: Task) => columnKeyOf(cols.columns, statusOf(t), rawOf(t.id)?.status_column)
  const visibleCols = cols.columns.filter((col) => showHidden || !col.hidden)
  const feeds = useColumnFeeds([...new Set(visibleCols.map((c) => c.kind))], filter)

  // #5933/#1b: a drop in another column moves the task to that column's
  // status (and the column itself when the project has named columns). A drop
  // inside the same column only reorders, through v2's placeTask.
  const drop = (e: DragEvent, col: BoardColumn) => {
    e.preventDefault()
    const task = dragged ? all.find((t) => t.id === dragged) : undefined
    if (task) {
      const from = keyOfTask(task)
      if (from === col.key) {
        const group = pageGroupOf(col.kind) as ColumnId
        if (target?.taskId) board.placeTask(task.id, { columnId: group, taskId: target.taskId, position: target.position })
      } else {
        move(task.id, col.kind, cols.custom ? col.key : null)
      }
    }
    setDragged(null)
    setTarget(null)
  }

  const overCard = (e: DragEvent<HTMLElement>, column: string, taskId: string) => {
    if (!dragged) return
    e.preventDefault()
    const rect = e.currentTarget.getBoundingClientRect()
    const position = e.clientY < rect.top + rect.height / 2 ? "before" : "after"
    if (target?.taskId !== taskId || target.position !== position) setTarget({ column, taskId, position })
  }

  let body
  if (!activeProject) {
    body = (
      <Empty className="mx-auto mt-16 max-w-md rounded-2xl border border-dashed">
        <EmptyHeader>
          <EmptyTitle>No project yet</EmptyTitle>
          <EmptyDescription>A board belongs to a project. Create one to start.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button onClick={() => navigate("/projects/new")}>
            <PlusIcon />
            New project
          </Button>
        </EmptyContent>
      </Empty>
    )
  } else if (all.length === 0 && isSyncing) {
    body = <BoardSkeleton />
  } else if (all.length === 0 && board.total === 0) {
    body = <BoardEmpty />
  } else {
    body = (
      <div className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden">
        <div className="flex h-full snap-x snap-mandatory gap-3 p-4 lg:px-6">
          {/* The design's right-edge fade: says there's more board off screen. */}
          <div
            className="pointer-events-none sticky left-full z-10 order-last -ml-20 hidden h-full w-20 shrink-0 bg-gradient-to-l from-background to-transparent lg:block"
            aria-hidden
          />
          {visibleCols.map((col) => {
              const inColumn = shown.filter((t) => keyOfTask(t) === col.key)
              // The column's own feed (its status, under the filter): the
              // count is the server's, "more" pages that status alone.
              const kindShown = shown.filter((t) => statusOf(t) === col.kind).length
              const feed = feeds.stat(col.kind, kindShown)
              const siblings = visibleCols.filter((c) => c.kind === col.kind).length > 1
              // Custom columns sharing a status split its rows; the server's
              // per-column count applies unfiltered, the loaded rows otherwise.
              const total = siblings ? (filterIsActive(filter) ? null : col.count) : feed.count
              const more = feed.more
              const loading = feed.loading || feed.pending
              const canAdd = col.kind !== "archived"
              return (
                <section
                  key={col.key}
                  aria-label={col.label}
                  className="flex h-full w-[85vw] shrink-0 snap-start flex-col sm:w-72"
                  onDragOver={(e) => {
                    if (!dragged) return
                    e.preventDefault()
                    if (!inColumn.length && target?.column !== col.key) setTarget({ column: col.key, taskId: null, position: "after" })
                  }}
                  onDrop={(e) => drop(e, col)}
                >
                  <div className="mb-2 flex items-center gap-2 px-1">
                    {cols.custom ? (
                      <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-medium">
                        <span className="size-2 shrink-0 rounded-full" style={{ background: col.color ?? "var(--muted-foreground)" }} aria-hidden />
                        <span className="truncate">{col.label}</span>
                      </span>
                    ) : (
                      <TaskStatusChip status={col.kind} />
                    )}
                    <span className="text-xs tabular-nums text-muted-foreground">{feed.pending ? "…" : (total ?? (more ? `${inColumn.length}+` : inColumn.length))}</span>
                    {col.hidden ? <span className="text-xs text-muted-foreground">(hidden)</span> : null}
                    {canAdd ? (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="ml-auto"
                        aria-label={`Add a task to ${col.label}`}
                        render={<NewTaskLink status={col.kind} column={cols.custom ? col.key : null} />}
                        nativeButton={false}
                      >
                        <PlusIcon />
                      </Button>
                    ) : null}
                  </div>
                  <div
                    className={cn(
                      "min-h-0 flex-1 space-y-2 overflow-y-auto rounded-xl bg-muted/50 p-2 transition-colors [scrollbar-color:var(--border)_transparent] [scrollbar-width:thin]",
                      dragged && target?.column === col.key && "bg-accent/60",
                    )}
                  >
                    {inColumn.map((t) => (
                      <div key={t.id} onDragOver={(e) => overCard(e, col.key, t.id)} className="relative">
                        {target?.taskId === t.id && target.position === "before" ? <DropLine /> : null}
                        <TaskCard
                          card={card(t)}
                          dragging={dragged === t.id}
                          onDragStart={(e) => {
                            e.dataTransfer.effectAllowed = "move"
                            e.dataTransfer.setData("text/plain", `#${t.id}`)
                            setDragged(t.id)
                          }}
                          onDragEnd={() => {
                            setDragged(null)
                            setTarget(null)
                          }}
                        />
                        {target?.taskId === t.id && target.position === "after" ? <DropLine /> : null}
                      </div>
                    ))}
                    {!inColumn.length ? (
                      loading ? (
                        <div className="grid gap-2 px-1 py-1" aria-busy aria-label="Loading tasks">
                          <Skeleton className="h-16 w-full rounded-lg" />
                          <Skeleton className="h-16 w-full rounded-lg" />
                        </div>
                      ) : (
                        <p className="px-2 py-6 text-center text-xs text-muted-foreground">{filterIsActive(filter) ? "No task here matches the filter" : "No tasks in this column"}</p>
                      )
                    ) : null}
                    {more && inColumn.length ? (
                      <Button variant="ghost" size="sm" className="w-full" disabled={loading} onClick={() => feeds.loadMore(col.kind, kindShown)}>
                        {loading ? "Loading…" : feed.count != null ? `Load more (${feed.count - kindShown} left)` : "Load more"}
                      </Button>
                    ) : null}
                  </div>
                </section>
              )
            })}
        </div>
      </div>
    )
  }

  return (
    <V3Shell title="Board" flush>
      <div className="flex h-full min-h-0 flex-col">
        {activeProject && all.length > 0 ? (
          <BoardToolbar
            view="board"
            filter={filter}
            onFilter={setFilter}
            repos={repos}
            beside={
              cols.columns.some((c) => c.hidden) ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground"
                  aria-pressed={showHidden}
                  title={`Hidden columns: ${cols.columns.filter((c) => c.hidden).map((c) => c.label).join(", ")}`}
                  onClick={() => setShowHidden(!showHidden)}
                >
                  {showHidden ? <EyeOffIcon /> : <EyeIcon />}
                  {showHidden ? "Hide hidden" : `Show hidden (${cols.columns.filter((c) => c.hidden).length})`}
                </Button>
              ) : null
            }
          />
        ) : null}
        {board.syncError ? (
          <Alert variant="destructive" className="mx-4 mt-3 w-auto rounded-xl lg:mx-6">
            <TriangleAlertIcon />
            <AlertDescription className="text-foreground">{board.syncError}</AlertDescription>
          </Alert>
        ) : null}
        {body}
      </div>
    </V3Shell>
  )
}

function DropLine() {
  return <div className="my-1 h-0.5 rounded-full bg-ring" aria-hidden />
}
