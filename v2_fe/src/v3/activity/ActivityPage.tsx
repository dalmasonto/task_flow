/// Activity (design: activity.html, activity--empty): every task change,
/// review, tool call and log line in the project, newest first, by day.
///
/// A table that follows the server's pagination: one server page at a time
/// (page and page size go to the API, the pager shows its count and
/// total_pages), with the actor and type filters applied server-side. Live rows
/// from App's one realtime stream (live.taskActivity) are merged into page 1
/// only, under the same filters; nothing here opens a stream. Search filters
/// the page on screen (REST can't OR across fields).
import { useEffect, useMemo, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { ActivityIcon, BotIcon, ChevronLeftIcon, ChevronRightIcon, SearchIcon, UserIcon, WrenchIcon } from "lucide-react"

import type { TaskflowTaskActivity } from "@/api/client"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { fetchActivityActions, fetchTaskTitles, taskflowApi, taskflowTables } from "@/lib/taskflow-api"

import { ActorAvatar } from "../components/actor-avatar"
import { guessModel } from "../components/actor-models"
import { V3Shell } from "../shell/V3Shell"
import { useWorkspace } from "../workspace"
import { liveRowFits, matchesSearch, mergeActivity, verbOf, type ActorFilter } from "./activity-logic"
import { TaskLink } from "../components/task-link"
import { useDetail } from "../lib/use-detail"
import { StateView } from "../components/state-view"

const ANY = "any"

const PAGE_SIZES = [25, 50, 100] as const

async function fetchPage(project: number, page: number, size: number, actor: ActorFilter, action: string | null) {
  const res = await taskflowApi
    .from(taskflowTables.taskActivity)
    .filter({ project, ...(actor !== "all" ? { actor_kind: actor } : {}), ...(action ? { action } : {}) })
    .orderBy("-created_at", "-id")
    .param("page", page)
    .param("page_size", size)
    .list()
  return { rows: res.results as TaskflowTaskActivity[], totalPages: Math.max(1, res.total_pages), count: res.count }
}

/// "14:05" today, "Nov 22, 14:05" before that.
function when(at: string | null, now: number) {
  if (!at) return ""
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return ""
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
  return new Date(now).toDateString() === d.toDateString() ? time : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`
}

export function ActivityPage() {
  const detail = useDetail()
  const { live, projectTasks } = useWorkspace()
  const now = useLivenessNow()
  const project = live?.project.id ?? null
  const [actor, setActor] = useState<ActorFilter>("all")
  const [action, setAction] = useState<string | null>(null)
  const [actions, setActions] = useState<string[]>([])
  const [search, setSearch] = useState("")
  const [size, setSize] = useState<number>(50)
  const [page, setPage] = useState(1)
  // Keyed by what it was loaded under, so a change shows the skeleton at once
  // without a synchronous reset inside the effect.
  const key = `${project}|${actor}|${action ?? ""}|${size}|${page}`
  const [feed, setFeed] = useState<{ key: string; rows: TaskflowTaskActivity[]; totalPages: number; count: number; error: string | null } | null>(null)
  const current = feed?.key === key ? feed : null
  const rows = current && !current.error ? current.rows : null
  // Keep the last known totals while the next page loads, so the pager holds still.
  const totalPages = current?.totalPages ?? feed?.totalPages ?? 1
  const count = current?.count ?? feed?.count ?? 0
  const error = current?.error ?? null
  const [titles, setTitles] = useState<Record<number, string>>({})
  // Task ids already asked for; read and written only in callbacks.
  const requested = useRef(new Set<number>())

  const rememberTitles = (list: TaskflowTaskActivity[]) => {
    const known = new Set(projectTasks.map((t) => Number(t.id)))
    const missing = [...new Set(list.map((r) => r.task).filter((t): t is number => t != null && !known.has(t) && !requested.current.has(t)))]
    if (!missing.length) return
    for (const t of missing) requested.current.add(t)
    void fetchTaskTitles(missing)
      .then((ts) => setTitles((cur) => ({ ...cur, ...Object.fromEntries(ts.map((t) => [t.id, t.title])) })))
      .catch(() => {})
  }

  useEffect(() => {
    if (!project) return
    let live = true
    void fetchActivityActions(project)
      .then((a) => live && setActions(a))
      .catch(() => live && setActions([]))
    return () => {
      live = false
    }
  }, [project])

  useEffect(() => {
    if (!project) return
    let alive = true
    const k = `${project}|${actor}|${action ?? ""}|${size}|${page}`
    fetchPage(project, page, size, actor, action)
      .then(({ rows: r, totalPages: t, count: c }) => {
        if (!alive) return
        setFeed({ key: k, rows: r, totalPages: t, count: c, error: null })
        rememberTitles(r)
      })
      .catch((e: unknown) => alive && setFeed({ key: k, rows: [], totalPages: 1, count: 0, error: e instanceof Error ? e.message : "Couldn't load the activity." }))
    return () => {
      alive = false
    }
    // rememberTitles reads refs only; re-running on its identity would refetch every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, actor, action, size, page])

  // A filter or size change starts again at page 1.
  const refilter = <T,>(set: (v: T) => void) => (v: T) => {
    set(v)
    setPage(1)
  }

  const titleOf = (task: number | null) => (task == null ? undefined : (projectTasks.find((t) => Number(t.id) === task)?.title ?? titles[task]))

  const shown = useMemo(() => {
    if (!rows || !project) return []
    // Live rows belong on page 1 only; later pages are the server's, as is.
    const oldest = rows.length ? (rows[rows.length - 1].created_at ?? null) : null
    const liveRows = page === 1 ? (live?.taskActivity ?? []).filter((r) => liveRowFits(r, project, actor, action, totalPages > 1 ? oldest : null)) : []
    return mergeActivity(rows, liveRows).filter((r) => matchesSearch(r, titleOf(r.task), search))
    // titleOf closes over projectTasks/titles, both listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, live?.taskActivity, project, actor, action, search, page, totalPages, projectTasks, titles])

  const filtered = actor !== "all" || action != null || search.trim() !== ""
  const first = count ? (page - 1) * size + 1 : 0
  const last = Math.min(count, page * size)

  return (
    <V3Shell title="Activity">
      <div className="mx-auto max-w-6xl space-y-4">
        <div className="flex flex-wrap items-center gap-1.5 text-sm">
          {(
            [
              { id: "all", label: "Everything", icon: null },
              { id: "agent", label: "Agents", icon: <BotIcon /> },
              { id: "user", label: "People", icon: <UserIcon /> },
            ] as const
          ).map((f) => (
            <Button key={f.id} variant={actor === f.id ? "secondary" : "ghost"} size="sm" aria-pressed={actor === f.id} onClick={() => refilter(setActor)(f.id)}>
              {f.icon}
              {f.label}
            </Button>
          ))}
          <Select items={{ [ANY]: "Type: any", ...Object.fromEntries(actions.map((a) => [a, a.replace(/_/g, " ")])) }} value={action ?? ANY} onValueChange={(v) => refilter(setAction)(!v || v === ANY ? null : String(v))}>
            <SelectTrigger className="h-8 w-auto" aria-label="Type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY}>Type: any</SelectItem>
              {actions.map((a) => (
                <SelectItem key={a} value={a}>
                  {a.replace(/_/g, " ")}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <label className="relative ml-auto w-full sm:w-56">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search this page" aria-label="Search this page" className="h-8 pl-8" />
          </label>
        </div>

        {error ? <StateView size="sm" tone="error" title="Couldn't load the activity" description={error} className="rounded-xl border" /> : null}

        {rows && shown.length === 0 && !filtered && count === 0 ? (
          <Empty className="mt-10">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ActivityIcon />
              </EmptyMedia>
              <EmptyTitle>Nothing has happened yet</EmptyTitle>
              <EmptyDescription>Every task change, review, tool call and message from people and agents lands here as it happens.</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button render={<Link to="/api-keys/new" />} nativeButton={false}>
                <BotIcon />
                Connect an agent
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <div className="overflow-hidden rounded-lg border border-border">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/40 hover:bg-muted/40">
                  <TableHead className="w-48">Who</TableHead>
                  <TableHead>What</TableHead>
                  <TableHead className="w-64">Task</TableHead>
                  <TableHead className="w-32 text-right">When</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody aria-busy={!rows}>
                {!rows && !error
                  ? Array.from({ length: 8 }, (_, k) => (
                      <TableRow key={k}>
                        <TableCell colSpan={4}>
                          <Skeleton className="h-6 w-full" />
                        </TableCell>
                      </TableRow>
                    ))
                  : null}
                {rows && shown.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4} className="py-10 text-center text-muted-foreground">
                      Nothing matches these filters{search.trim() ? " on this page" : ""}.
                    </TableCell>
                  </TableRow>
                ) : null}
                {shown.map((r) => {
                  const { verb, tool } = verbOf(r.action)
                  const title = titleOf(r.task)
                  const body = r.body_markdown?.trim()
                  const what = tool ? (body ? body.split("\n")[0] : `ran ${verb}`) : verb
                  const more = body && (!tool || body.includes("\n")) ? (tool ? body.split("\n").slice(1).join(" ") : body) : null
                  return (
                    <TableRow key={r.id} className="relative cursor-pointer">
                      <TableCell className="align-top">
                        {/* The whole row opens the entry in the detail sheet; the task link sits above it. */}
                        <Link to={detail.href({ kind: "activity", id: r.id })} className="absolute inset-0 focus-visible:outline-2 focus-visible:outline-ring" aria-label={`Open: ${r.actor_label || "Someone"} ${verb}`} />
                        <span className="flex min-w-0 items-center gap-2">
                          {r.actor_kind === "system" ? (
                            <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                              <ActivityIcon className="size-3.5" />
                            </span>
                          ) : (
                            <ActorAvatar model={r.actor_kind === "agent" ? guessModel(r.actor_label) : null} name={r.actor_label || "Someone"} size="sm" />
                          )}
                          <span className="truncate font-medium">{r.actor_label || "Someone"}</span>
                        </span>
                      </TableCell>
                      <TableCell className="max-w-0 align-top whitespace-normal">
                        <p className="flex items-center gap-1.5 truncate">
                          {tool ? <WrenchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden /> : null}
                          <span className="truncate">{what}</span>
                        </p>
                        {more ? <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{more}</p> : null}
                      </TableCell>
                      <TableCell className="max-w-0 align-top">
                        {r.task != null ? (
                          <span className="flex min-w-0 items-center gap-1.5">
                            <TaskLink task={r.task} className="relative z-10 shrink-0 font-medium hover:underline">
                              #{r.task}
                            </TaskLink>
                            {title ? <span className="truncate text-muted-foreground">{title}</span> : null}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right align-top text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                        <time dateTime={r.created_at ?? undefined}>{when(r.created_at, now)}</time>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </div>
        )}

        {count > 0 || page > 1 ? (
          <nav aria-label="Pages" className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
            <span className="tabular-nums">
              {first}–{last} of {count}
            </span>
            <span className="ml-auto flex items-center gap-2">
              Rows
              <Select items={Object.fromEntries(PAGE_SIZES.map((n) => [String(n), String(n)]))} value={String(size)} onValueChange={(v) => refilter(setSize)(Number(v) || 50)}>
                <SelectTrigger className="h-8 w-20" aria-label="Rows per page">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PAGE_SIZES.map((n) => (
                    <SelectItem key={n} value={String(n)}>
                      {n}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </span>
            <span className="tabular-nums">
              Page {page} of {totalPages}
            </span>
            {!rows && !error ? <Spinner /> : null}
            <span className="flex gap-1">
              <Button variant="outline" size="icon-sm" aria-label="Previous page" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                <ChevronLeftIcon />
              </Button>
              <Button variant="outline" size="icon-sm" aria-label="Next page" disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>
                <ChevronRightIcon />
              </Button>
            </span>
          </nav>
        ) : null}
      </div>
    </V3Shell>
  )
}
