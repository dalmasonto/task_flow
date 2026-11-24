/// The board as a list (design: board-list.html): the same tasks and filters
/// as the kanban, grouped by status into collapsible sections. The design's
/// "Working on" and "Lease" columns arrive with their backends (live tool,
/// claim leases); until then they're left out rather than shown empty.
import { ChevronRightIcon, PlusIcon, UserIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import type { Task } from "@/lib/workspace-view"
import { cn } from "@/lib/utils"

import { ActorAvatar } from "../components/actor-avatar"
import { TaskStatusChip } from "../components/status-chip"
import { statusOf } from "../lib/task-status"
import { timeAgo } from "../lib/time"
import { V3Shell } from "../shell/V3Shell"
import { filterIsActive } from "./board-logic"
import { BoardToolbar } from "./BoardPage"
import { PriorityMark } from "./TaskCard"
import { columnKeyOf } from "./columns"
import { useBoardColumns } from "./use-board-columns"
import { useBoardData, useBoardFilter } from "./use-board-data"
import { useColumnFeeds } from "./use-column-feeds"
import { NewTaskLink, TaskLink } from "../components/task-link"

const GRID = "grid grid-cols-[1rem_3.5rem_minmax(0,1fr)_1.5rem] items-center gap-3 md:grid-cols-[1rem_3.5rem_minmax(0,1fr)_9rem_5rem_6rem]"

export function BoardListPage() {
  const now = useLivenessNow()
  const [filter, setFilter] = useBoardFilter()
  const { shown, card, repos, rawById } = useBoardData(filter)
  // #5933: one section per board column, flat statuses (Paused is its own).
  const cols = useBoardColumns()
  const keyOfTask = (t: Task) => columnKeyOf(cols.columns, statusOf(t), rawById.get(t.id)?.status_column)
  const visibleCols = cols.columns.filter((col) => !col.hidden)
  const feeds = useColumnFeeds([...new Set(visibleCols.map((c) => c.kind))], filter)

  return (
    <V3Shell title="Board" flush>
      <div className="flex h-full min-h-0 flex-col">
        <BoardToolbar view="list" filter={filter} onFilter={setFilter} repos={repos} />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className={cn(GRID, "sticky top-0 z-10 border-b border-border bg-background px-4 py-2 text-xs font-medium text-muted-foreground lg:px-6")}>
            <span>
              <span className="sr-only">Priority</span>
            </span>
            <span>ID</span>
            <span>Title</span>
            <span className="hidden md:block">Assignee</span>
            <span className="hidden md:block">Due</span>
            <span className="hidden text-right md:block">Updated</span>
          </div>
          {visibleCols.map((col) => {
            const rows = shown.filter((t) => keyOfTask(t) === col.key)
            // Its own feed: the status's server count under the filter.
            const kindShown = shown.filter((t) => statusOf(t) === col.kind).length
            const feed = feeds.stat(col.kind, kindShown)
            const siblings = visibleCols.filter((c) => c.kind === col.kind).length > 1
            const total = siblings ? (filterIsActive(filter) ? null : col.count) : feed.count
            const more = feed.more
            const loading = feed.loading || feed.pending
            const shownTotal = feed.pending ? "…" : (total ?? (more ? `${rows.length}+` : rows.length))
            const canAdd = col.kind !== "archived"
            return (
              <Collapsible key={col.key} defaultOpen={col.kind !== "done"} className="group/section border-b border-border">
                <div className="flex items-center gap-2 bg-muted/40 px-4 py-1.5 lg:px-6">
                  <CollapsibleTrigger className="inline-flex items-center gap-2 rounded-md focus-visible:outline-2 focus-visible:outline-ring" aria-label={`${col.label}, ${rows.length} shown`}>
                    <ChevronRightIcon className="size-4 text-muted-foreground transition-transform group-data-[open]/section:rotate-90" aria-hidden />
                    {cols.custom ? <span className="text-sm font-medium">{col.label}</span> : <TaskStatusChip status={col.kind} />}
                    <span className="text-xs tabular-nums text-muted-foreground">{shownTotal}</span>
                  </CollapsibleTrigger>
                  {canAdd ? (
                    <Button variant="ghost" size="icon-sm" className="ml-auto" aria-label={`Add a task to ${col.label}`} render={<NewTaskLink status={col.kind} column={cols.custom ? col.key : null} />} nativeButton={false}>
                      <PlusIcon />
                    </Button>
                  ) : null}
                </div>
                <CollapsibleContent>
                  {rows.length ? (
                    <ul>
                      {rows.map((t) => {
                        const c = card(t)
                        return (
                          <li key={t.id} className="border-t border-border/60 first:border-t-0">
                            <TaskLink task={t.id} className={cn(GRID, "px-4 py-2.5 text-sm hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none lg:px-6")}>
                              <PriorityMark priority={c.priority} />
                              <span className="font-mono text-xs text-muted-foreground tabular-nums">#{c.id}</span>
                              <span className="min-w-0">
                                <span className="block truncate font-medium">{c.title}</span>
                                {c.gate || c.repo ? (
                                  <span className="block truncate text-xs text-muted-foreground">{[c.repo, c.gate && `Gate: ${c.gate}`].filter(Boolean).join(" · ")}</span>
                                ) : null}
                              </span>
                              <span className="flex min-w-0 items-center gap-2">
                                {c.assignee ? (
                                  <>
                                    <ActorAvatar model={c.assignee.isAgent ? c.assignee.model : null} name={c.assignee.name} size="xs" />
                                    <span className="hidden truncate text-xs text-muted-foreground md:inline">{c.assignee.name}</span>
                                  </>
                                ) : (
                                  <span className="inline-flex size-5 items-center justify-center rounded-full border border-dashed border-border" title="Unassigned">
                                    <UserIcon className="size-3" aria-hidden />
                                  </span>
                                )}
                              </span>
                              <span className={cn("hidden text-xs md:block", c.due?.overdue ? "text-destructive" : "text-muted-foreground")}>{c.due?.label ?? "—"}</span>
                              <span className="hidden text-right text-xs text-muted-foreground tabular-nums md:block">{timeAgo(c.updatedAt, now) ?? "—"}</span>
                            </TaskLink>
                          </li>
                        )
                      })}
                    </ul>
                  ) : (
                    <p className="px-4 py-3 text-xs text-muted-foreground lg:px-6">{loading ? "Loading…" : filterIsActive(filter) ? "Nothing here matches." : "Nothing here yet."}</p>
                  )}
                  {more && rows.length ? (
                    <div className="px-4 pb-2 lg:px-6">
                      <Button variant="ghost" size="sm" disabled={loading} onClick={() => feeds.loadMore(col.kind, kindShown)}>
                        {loading ? "Loading…" : feed.count != null ? `Load more (${feed.count - kindShown} left)` : "Load more"}
                      </Button>
                    </div>
                  ) : null}
                </CollapsibleContent>
              </Collapsible>
            )
          })}
        </div>
      </div>
    </V3Shell>
  )
}
