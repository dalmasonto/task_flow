/// Reviews (design: reviews.html, reviews--empty): the review requests that
/// name you, the ones you made, and what was decided.
///
/// A table that follows the server's pagination (20 a page by default), one
/// server filter per tab. Requests are read over project-scoped, read-only
/// REST (#1098; written only by the request/cancel endpoints). A verdict goes through the trusted review
/// endpoint, which records the reviewer server-side and answers the request.
/// Requests aren't on the realtime stream, so the list reloads on focus, after
/// an action, and whenever a new verdict arrives on the stream.
/// Not built: the design's inline diff panel. There is no diff backend; a
/// request's link opens the diff or PR instead.
import { Fragment, useCallback, useEffect, useMemo, useState } from "react"
import { Link } from "react-router-dom"
import { CheckCheckIcon, ChevronLeftIcon, ChevronRightIcon, CircleCheckIcon, CircleXIcon, ClockIcon, ExternalLinkIcon, FileTextIcon, GitPullRequestIcon } from "lucide-react"
import { toast } from "sonner"

import type { TaskflowReviewRequest, TaskflowTask } from "@/api/client"
import { MarkdownRenderer } from "@/components/markdown-renderer"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { useLivenessNow } from "@/hooks/use-liveness-now"
import { API_BASE_URL, withBearer } from "@/lib/auth-api"
import { fetchTaskTitles, reviewTask, taskflowApi } from "@/lib/taskflow-api"
import { cn } from "@/lib/utils"

import { ActorAvatar } from "../components/actor-avatar"
import { guessModel } from "../components/actor-models"
import { StatusChip } from "../components/status-chip"
import { timeAgo } from "../lib/time"
import { V3Shell } from "../shell/V3Shell"
import { fetchTaskEvidence, type Evidence } from "../tasks/task-api"
import { ciSummary } from "../tasks/task-logic"
import { useWorkspace } from "../workspace"
import { unnamedInReview } from "./reviews-logic"
import { TaskLink } from "../components/task-link"
import { StateView } from "../components/state-view"

type Tab = "waiting" | "mine" | "open" | "closed"
const PAGE_SIZES = [10, 20, 50] as const

/// One tab's server filter (REST can't OR, so "involving me" is two tabs).
function tabFilter(tab: Tab, project: number, me: number | null): Record<string, unknown> {
  if (tab === "waiting") return { project, status: "open", reviewer_kind: "user", reviewer_user: me ?? -1 }
  if (tab === "mine") return { project, status: "open", requester_kind: "user", requester_user: me ?? -1 }
  if (tab === "open") return { project, status: "open" }
  return { project, status__ne: "open" }
}

async function fetchRequests(filter: Record<string, unknown>, page: number, size: number, newestFirst: boolean) {
  const res = await taskflowApi
    .from("taskflow_review_request")
    .filter(filter as never)
    .orderBy(newestFirst ? "-id" : "id")
    .param("page", page)
    .param("page_size", size)
    .list()
  return { rows: res.results as TaskflowReviewRequest[], count: res.count, totalPages: Math.max(1, res.total_pages) }
}

async function cancelRequest(id: number): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/api/taskflow/review-requests/${id}/cancel`, withBearer({ method: "POST" }))
  if (!res.ok) throw new Error(`Couldn't cancel the request (${res.status}).`)
}

/// #1128: the cached, server-verified CI verdict for this task, beside the
/// self-reported evidence chips (kept visibly distinct). Renders nothing
/// until GitHub has answered for the task.
function CiChip({ task }: { task: number }) {
  const { live } = useWorkspace()
  const raw = (live?.tasks ?? []).find((t) => t.id === task)
  const ci = ciSummary(raw)
  if (!ci) return null
  const icon =
    ci.state === "failing" ? (
      <CircleXIcon className="size-3.5 text-failed" aria-hidden />
    ) : ci.state === "pending" ? (
      <ClockIcon className="size-3.5 text-muted-foreground" aria-hidden />
    ) : (
      <CircleCheckIcon className="size-3.5 text-done" aria-hidden />
    )
  const cls = "inline-flex max-w-full items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs"
  const chip = (
    <>
      {icon}
      <span className="truncate">{ci.label}</span>
      <span className="shrink-0 text-muted-foreground">from GitHub</span>
    </>
  )
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      {ci.url ? (
        <a href={ci.url} target="_blank" rel="noreferrer noopener" className={cn(cls, "hover:bg-accent")}>
          {chip}
        </a>
      ) : (
        <span className={cls}>{chip}</span>
      )}
    </div>
  )
}

function EvidenceChips({ task }: { task: number }) {
  const [items, setItems] = useState<Evidence[]>([])
  useEffect(() => {
    const ctl = new AbortController()
    fetchTaskEvidence(task, ctl.signal)
      .then(setItems)
      .catch(() => {})
    return () => ctl.abort()
  }, [task])
  if (!items.length) return null
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      {items.slice(0, 4).map((e) => {
        const icon =
          e.passed === true ? <CircleCheckIcon className="size-3.5 text-done" /> : e.passed === false ? <CircleXIcon className="size-3.5 text-failed" /> : e.kind === "pull_request" ? <GitPullRequestIcon className="size-3.5 text-muted-foreground" /> : <FileTextIcon className="size-3.5 text-muted-foreground" />
        const chip = (
          <>
            {icon}
            <span className="truncate">{e.label}</span>
          </>
        )
        const cls = "inline-flex max-w-full items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs"
        return e.url ? (
          <a key={e.id} href={e.url} target="_blank" rel="noreferrer noopener" className={cn(cls, "hover:bg-accent")}>
            {chip}
          </a>
        ) : (
          <span key={e.id} className={cls}>
            {chip}
          </span>
        )
      })}
      {items.length > 4 ? <span className="self-center text-xs text-muted-foreground">+{items.length - 4} more on the task</span> : null}
    </div>
  )
}

function Decide({ task, onDone }: { task: number; onDone: () => void }) {
  const [note, setNote] = useState("")
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState<null | "approved" | "changes_requested">(null)
  const send = async (decision: "approved" | "changes_requested") => {
    if (decision === "changes_requested" && !note.trim()) {
      setOpen(true)
      return
    }
    setPending(decision)
    try {
      await reviewTask(task, decision, note.trim() || undefined)
      toast.success(decision === "approved" ? `Approved #${task}` : `Asked for changes on #${task}`)
      onDone()
    } catch (e) {
      toast.error("Couldn't send the review", { description: e instanceof Error ? e.message : undefined })
    } finally {
      setPending(null)
    }
  }
  return (
    <div className="mt-4 space-y-2">
      {open ? <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} autoFocus placeholder="What did you verify? What should change?" aria-label={`Review note for #${task}`} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void send("approved")} disabled={pending !== null}>
          {pending === "approved" ? <Spinner /> : null}
          Approve
        </Button>
        <Button size="sm" variant="outline" onClick={() => void send("changes_requested")} disabled={pending !== null}>
          {pending === "changes_requested" ? <Spinner /> : null}
          Request changes
        </Button>
        {!open ? (
          <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
            Add a note
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" className="ml-auto" render={<TaskLink task={task} />} nativeButton={false}>
          Open task
        </Button>
      </div>
    </div>
  )
}

export function ReviewsPage() {
  const { live, currentUser } = useWorkspace()
  const now = useLivenessNow()
  const project = live?.project.id ?? null
  const me = currentUser?.id ?? null
  const [tab, setTab] = useState<Tab>("waiting")
  const [size, setSize] = useState<number>(20)
  const [page, setPage] = useState(1)
  const [openRow, setOpenRow] = useState<number | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const key = `${project}|${tab}|${size}|${page}|${reloadTick}`
  const [loaded, setLoaded] = useState<{ key: string; rows: TaskflowReviewRequest[]; count: number; totalPages: number; error: string | null } | null>(null)
  const [counts, setCounts] = useState<{ waiting: number; mine: number } | null>(null)
  const [titles, setTitles] = useState<Record<number, string>>({})
  const current = loaded?.key === key ? loaded : null
  const rows = current && !current.error ? current.rows : null
  const count = current?.count ?? loaded?.count ?? 0
  const totalPages = current?.totalPages ?? loaded?.totalPages ?? 1
  const load = useCallback(() => setReloadTick((t) => t + 1), [])
  const verdictCount = live?.taskReviews.length ?? 0

  useEffect(() => {
    if (!project) return
    let alive = true
    const k = `${project}|${tab}|${size}|${page}|${reloadTick}`
    // Open queues read oldest first (first asked, first answered); closed, newest.
    fetchRequests(tabFilter(tab, project, me), page, size, tab === "closed")
      .then((r) => {
        if (!alive) return
        setLoaded({ key: k, ...r, error: null })
        const known = new Set((live?.tasks ?? []).map((t) => t.id))
        const missing = [...new Set(r.rows.map((x) => x.task))].filter((t) => !known.has(t))
        if (missing.length)
          void fetchTaskTitles(missing)
            .then((ts) => setTitles((cur) => ({ ...cur, ...Object.fromEntries(ts.map((t) => [t.id, t.title])) })))
            .catch(() => {})
      })
      .catch(() => alive && setLoaded({ key: k, rows: [], count: 0, totalPages: 1, error: "Couldn't load the review requests. Check your connection and try again." }))
    // The two badge counts: one row each, the server's count is what we want.
    void Promise.all([fetchRequests(tabFilter("waiting", project, me), 1, 1, false), fetchRequests(tabFilter("mine", project, me), 1, 1, false)])
      .then(([w, m]) => alive && setCounts({ waiting: w.count, mine: m.count }))
      .catch(() => {})
    return () => {
      alive = false
    }
    // live?.tasks only names titles; it must not refetch the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, tab, size, page, me, reloadTick, verdictCount])

  // Requests aren't on the stream: reload on focus (below) and when a new
  // verdict arrives on it (verdictCount is in the fetch effect's deps).
  useEffect(() => {
    window.addEventListener("focus", load)
    return () => window.removeEventListener("focus", load)
  }, [load])

  const unnamed = useMemo(() => unnamedInReview(live?.tasks ?? [], tab === "waiting" ? (rows ?? []) : []), [live?.tasks, rows, tab])
  const titleOf = (id: number) => (live?.tasks ?? []).find((t: TaskflowTask) => t.id === id)?.title ?? titles[id] ?? `Task #${id}`
  const switchTab = (t: Tab) => {
    setTab(t)
    setPage(1)
    setOpenRow(null)
  }

  const TABS: { id: Tab; label: string; n?: number }[] = [
    { id: "waiting", label: "Waiting on me", n: counts?.waiting },
    { id: "mine", label: "Requested by me", n: counts?.mine },
    { id: "open", label: "All open" },
    { id: "closed", label: "Closed" },
  ]
  const first = count ? (page - 1) * size + 1 : 0
  const last = Math.min(count, page * size)

  const who = (label: string, kind: string, shown = label) => (
    <span className="flex min-w-0 items-center gap-2">
      <ActorAvatar model={kind === "agent" ? guessModel(label) : null} name={label} size="xs" />
      <span className="truncate">{shown}</span>
    </span>
  )

  return (
    <V3Shell title="Reviews">
      <div className="mx-auto max-w-6xl space-y-4">
        <div role="tablist" aria-label="Reviews" className="flex flex-wrap gap-1 border-b border-border">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => switchTab(t.id)}
              className={cn("relative -mb-px inline-flex h-9 items-center gap-1.5 px-3 text-sm", tab === t.id ? "font-medium text-foreground after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-primary" : "text-muted-foreground hover:text-foreground")}
            >
              {t.label}
              {t.n ? <span className={cn("rounded-full px-1.5 text-xs tabular-nums", t.id === "waiting" ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground")}>{t.n}</span> : null}
            </button>
          ))}
        </div>

        {current?.error ? <StateView size="sm" tone="error" title="Couldn't load the review requests" description={current.error} action={<Button size="sm" variant="outline" onClick={load}>Try again</Button>} className="rounded-xl border" /> : null}

        {rows && count === 0 && page === 1 ? (
          <Empty className="mt-6">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <CheckCheckIcon />
              </EmptyMedia>
              <EmptyTitle>{tab === "waiting" ? "No reviews waiting on you" : tab === "mine" ? "No open requests from you" : tab === "open" ? "No open review requests" : "No closed requests yet"}</EmptyTitle>
              <EmptyDescription>When an agent moves a task to review and names you, it shows up here with its evidence.</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" render={<Link to="/board" />} nativeButton={false}>
                Go to the board
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <div className="overflow-hidden rounded-xl border border-border">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/40 hover:bg-muted/40">
                  <TableHead>Task</TableHead>
                  <TableHead className="w-44">Requested by</TableHead>
                  <TableHead className="w-44">Reviewer</TableHead>
                  <TableHead className="w-28">{tab === "closed" ? "Closed" : "Asked"}</TableHead>
                  <TableHead className="w-28">Status</TableHead>
                  <TableHead className="w-44 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody aria-busy={!rows}>
                {!rows && !current?.error
                  ? Array.from({ length: 6 }, (_, k) => (
                      <TableRow key={k}>
                        <TableCell colSpan={6}>
                          <Skeleton className="h-6 w-full" />
                        </TableCell>
                      </TableRow>
                    ))
                  : null}
                {(rows ?? []).map((r) => {
                  const forMe = me != null && r.reviewer_kind === "user" && r.reviewer_user === me
                  const byMe = me != null && r.requester_kind === "user" && r.requester_user === me
                  const expanded = openRow === r.id
                  return (
                    <Fragment key={r.id}>
                      <TableRow data-state={expanded ? "selected" : undefined}>
                        <TableCell className="max-w-0">
                          <TaskLink task={r.task} className="flex min-w-0 items-center gap-2 hover:underline">
                            <span className="shrink-0 font-mono text-xs text-muted-foreground">#{r.task}</span>
                            <span className="truncate font-medium">{titleOf(r.task)}</span>
                          </TaskLink>
                          {r.focus_markdown ? <p className="mt-0.5 truncate text-xs text-muted-foreground">Focus: {r.focus_markdown.replace(/[*_`#>]/g, "")}</p> : null}
                        </TableCell>
                        <TableCell className="max-w-0">{who(r.requester_label, r.requester_kind, byMe ? "You" : r.requester_label)}</TableCell>
                        <TableCell className="max-w-0">{who(r.reviewer_label, r.reviewer_kind, forMe ? "You" : r.reviewer_label)}</TableCell>
                        <TableCell className="text-xs text-muted-foreground tabular-nums">{timeAgo(tab === "closed" ? (r.closed_at ?? r.created_at) : r.created_at, now) ?? ""}</TableCell>
                        <TableCell>
                          {r.status === "open" ? <StatusChip tone="review" label="Waiting" /> : r.status === "answered" ? <StatusChip tone="done" label="Answered" /> : <StatusChip tone="idle" label="Cancelled" />}
                        </TableCell>
                        <TableCell className="text-right">
                          <span className="inline-flex items-center gap-1">
                            {r.link ? (
                              <Button size="icon-sm" variant="ghost" nativeButton={false} render={<a href={r.link} target="_blank" rel="noreferrer noopener" />} aria-label="Open the diff" title="Open the diff">
                                <ExternalLinkIcon />
                              </Button>
                            ) : null}
                            {r.status === "open" && byMe && !forMe ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  void cancelRequest(r.id)
                                    .then(() => {
                                      toast.success("Request cancelled")
                                      load()
                                    })
                                    .catch((e: unknown) => toast.error(e instanceof Error ? e.message : "Couldn't cancel the request"))
                                }
                              >
                                Cancel
                              </Button>
                            ) : null}
                            <Button size="sm" variant={r.status === "open" && forMe ? "default" : "outline"} aria-expanded={expanded} onClick={() => setOpenRow(expanded ? null : r.id)}>
                              {r.status === "open" && forMe ? "Review" : "Details"}
                            </Button>
                          </span>
                        </TableCell>
                      </TableRow>
                      {expanded ? (
                        <TableRow className="bg-muted/20 hover:bg-muted/20">
                          <TableCell colSpan={6} className="whitespace-normal">
                            {r.focus_markdown ? (
                              <div className="rounded-md bg-muted/60 p-3 text-sm">
                                <span className="font-medium">Focus: </span>
                                <MarkdownRenderer content={r.focus_markdown} className="inline text-sm [&>p]:inline" />
                              </div>
                            ) : null}
                            <CiChip task={r.task} />
                            <EvidenceChips task={r.task} />
                            {r.status === "open" && forMe ? (
                              <Decide
                                task={r.task}
                                onDone={() => {
                                  setOpenRow(null)
                                  load()
                                }}
                              />
                            ) : (
                              <div className="mt-3">
                                <Button size="sm" variant="outline" render={<TaskLink task={r.task} />} nativeButton={false}>
                                  Open task
                                </Button>
                              </div>
                            )}
                          </TableCell>
                        </TableRow>
                      ) : null}
                    </Fragment>
                  )
                })}
              </TableBody>
            </Table>
          </div>
        )}

        {count > 0 ? (
          <nav aria-label="Pages" className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
            <span className="tabular-nums">
              {first}–{last} of {count}
            </span>
            <span className="ml-auto flex items-center gap-2">
              Rows
              <Select items={Object.fromEntries(PAGE_SIZES.map((n) => [String(n), String(n)]))} value={String(size)} onValueChange={(v) => { setSize(Number(v) || 20); setPage(1) }}>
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
            {!rows ? <Spinner /> : null}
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

        {tab === "waiting" && unnamed.length ? (
          <section>
            <h2 className="mt-4 mb-2 text-sm font-semibold">In review, nobody named</h2>
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
              {unnamed.map((t) => (
                <li key={t.id} className="flex items-center gap-3 px-4 py-3 text-sm">
                  <TaskLink task={t.id} className="min-w-0 flex-1 truncate hover:underline">
                    <span className="font-mono text-xs text-muted-foreground">#{t.id}</span> {t.title}
                  </TaskLink>
                  <span className="shrink-0 text-xs text-muted-foreground">{timeAgo(t.updated_at, now) ?? ""}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </V3Shell>
  )
}
