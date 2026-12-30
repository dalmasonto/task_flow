/// #TSK1645: Verdict Inbox (live vs orphaned asks) + Recovery Brief.
/// Full-width left-to-right v3 page.
import { useCallback, useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { AlertTriangleIcon, CheckCircle2Icon, RefreshCwIcon, ShieldAlertIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

import { V3Shell } from "../shell/V3Shell"
import { useWorkspace } from "../workspace"
import { fetchRecoveryBrief, fetchVerdictInbox, type RecoveryBrief, type VerdictInbox, type VerdictItem } from "./verdicts-api"

function formatAge(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.floor(seconds))}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`
  return `${Math.floor(seconds / 86400)}d`
}

function VerdictRow({ item }: { item: VerdictItem }) {
  const taskId = item.task_id ?? item.linked_task_id
  const agentId = item.agent_id ?? item.owner_agent_id
  const link = taskId ? `/tasks/${taskId}` : agentId ? `/agents/${agentId}` : item.channel_id ? `/chat/${item.channel_id}` : null
  const label = item.title || item.summary || item.target_ref || `${item.kind} #${item.id}`
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline" className="font-mono text-[11px] uppercase">
            {item.kind.replaceAll("_", " ")}
          </Badge>
          {item.stakes ? (
            <Badge
              variant="outline"
              className={cn(
                "text-[11px] uppercase",
                item.stakes === "high" && "border-destructive/40 text-destructive",
                item.stakes === "medium" && "border-amber-500/40 text-amber-600 dark:text-amber-400",
              )}
            >
              {item.stakes}
            </Badge>
          ) : null}
          {item.project_name ? <span className="text-xs text-muted-foreground">{item.project_name}</span> : null}
        </div>
        <p className="mt-1 truncate text-sm font-medium">{label}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {item.agent_label ? `${item.agent_label} · ` : ""}waiting {formatAge(item.age_seconds)}
        </p>
      </div>
      {link ? (
        <Button variant="outline" size="sm" nativeButton={false} render={<Link to={link} />}>
          Open
        </Button>
      ) : null}
    </div>
  )
}

export function VerdictsPage() {
  const { activeProject } = useWorkspace()
  const projectId = activeProject?.id != null && Number.isFinite(Number(activeProject.id)) ? Number(activeProject.id) : null
  const [tab, setTab] = useState<"verdicts" | "recovery">("verdicts")
  const [verdicts, setVerdicts] = useState<VerdictInbox | null>(null)
  const [recovery, setRecovery] = useState<RecoveryBrief | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [v, r] = await Promise.all([
        fetchVerdictInbox(projectId),
        projectId ? fetchRecoveryBrief(projectId) : Promise.resolve(null),
      ])
      setVerdicts(v)
      setRecovery(r)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load verdicts")
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <V3Shell
      title="Verdicts & Recovery"
      actions={
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
          Refresh
        </Button>
      }
    >
      <div className="w-full space-y-5">
        <div role="tablist" aria-label="Verdicts and recovery" className="flex gap-1 border-b border-border">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "verdicts"}
            onClick={() => setTab("verdicts")}
            className={cn(
              "border-b-2 px-3 pb-2.5 text-sm font-medium transition-colors",
              tab === "verdicts" ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            Verdict Inbox {verdicts ? `(${verdicts.counts.total})` : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "recovery"}
            onClick={() => setTab("recovery")}
            className={cn(
              "border-b-2 px-3 pb-2.5 text-sm font-medium transition-colors",
              tab === "recovery" ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            Recovery Brief {recovery ? `(${recovery.summary.total_open_items})` : ""}
          </button>
        </div>

        {error ? (
          <div className="rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm text-destructive">{error}</div>
        ) : null}

        {loading && !verdicts ? (
          <div className="space-y-3" aria-busy="true">
            <Skeleton className="h-16 w-full rounded-xl" />
            <Skeleton className="h-16 w-full rounded-xl" />
          </div>
        ) : tab === "verdicts" && verdicts ? (
          <div className="space-y-6">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
              {[
                ["Total", verdicts.counts.total],
                ["Live", verdicts.counts.live],
                ["Orphaned", verdicts.counts.orphaned],
                ["Approvals", verdicts.counts.approvals],
                ["Overdue", verdicts.counts.overdue_events],
              ].map(([label, value]) => (
                <div key={String(label)} className="rounded-xl border border-border bg-card px-4 py-3">
                  <p className="text-xs text-muted-foreground">{label}</p>
                  <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
                </div>
              ))}
            </div>

            {verdicts.counts.total === 0 ? (
              <Empty className="rounded-2xl border border-dashed py-12">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <CheckCircle2Icon />
                  </EmptyMedia>
                  <EmptyTitle>All clear</EmptyTitle>
                  <EmptyDescription>No pending approvals, reviews, prompts or overdue wake-ups.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <section className="space-y-3">
                  <h2 className="flex items-center gap-2 text-sm font-semibold">
                    <ShieldAlertIcon className="size-4 text-primary" />
                    Orphaned ({verdicts.orphaned.length})
                  </h2>
                  {verdicts.orphaned.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">No orphaned items.</p>
                  ) : (
                    verdicts.orphaned.map((item) => <VerdictRow key={`${item.kind}-${item.id}`} item={item} />)
                  )}
                </section>
                <section className="space-y-3">
                  <h2 className="flex items-center gap-2 text-sm font-semibold">
                    <AlertTriangleIcon className="size-4 text-amber-500" />
                    Live session ({verdicts.live.length})
                  </h2>
                  {verdicts.live.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-border px-4 py-6 text-sm text-muted-foreground">No live-session asks.</p>
                  ) : (
                    verdicts.live.map((item) => <VerdictRow key={`${item.kind}-${item.id}`} item={item} />)
                  )}
                </section>
              </div>
            )}
          </div>
        ) : tab === "recovery" && recovery ? (
          <div className="space-y-6">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              {[
                ["Open items", recovery.summary.total_open_items],
                ["Orphaned tasks", recovery.summary.orphaned_tasks],
                ["Overdue events", recovery.summary.overdue_events],
                ["Stale asks", recovery.summary.stale_asks],
              ].map(([label, value]) => (
                <div key={String(label)} className="rounded-xl border border-border bg-card px-4 py-3">
                  <p className="text-xs text-muted-foreground">{label}</p>
                  <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
                </div>
              ))}
            </div>

            {recovery.summary.total_open_items === 0 ? (
              <Empty className="rounded-2xl border border-dashed py-12">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <CheckCircle2Icon />
                  </EmptyMedia>
                  <EmptyTitle>Nothing to recover</EmptyTitle>
                  <EmptyDescription>Every in-progress task has a live agent, no overdue events, and no stale asks.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
                <section className="space-y-2.5">
                  <h2 className="text-sm font-semibold">Orphaned in-progress tasks</h2>
                  {recovery.orphaned_in_progress_tasks.map((t) => (
                    <Link
                      key={t.id}
                      to={`/tasks/${t.id}`}
                      className="block rounded-xl border border-border bg-card px-4 py-3 hover:border-primary/40"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-xs text-muted-foreground">#TSK{t.id}</span>
                        <Badge variant="outline" className="text-[11px]">{t.reason}</Badge>
                      </div>
                      <p className="mt-1 text-sm font-medium">{t.title}</p>
                    </Link>
                  ))}
                </section>
                <section className="space-y-2.5">
                  <h2 className="text-sm font-semibold">Overdue calendar events</h2>
                  {recovery.overdue_calendar_events.map((ev) => (
                    <Link
                      key={ev.id}
                      to="/calendar"
                      className="block rounded-xl border border-border bg-card px-4 py-3 hover:border-primary/40"
                    >
                      <p className="text-sm font-medium">{ev.title}</p>
                      <p className="mt-1 text-xs text-muted-foreground">Overdue by {formatAge(ev.overdue_seconds)}</p>
                    </Link>
                  ))}
                </section>
                <section className="space-y-2.5">
                  <h2 className="text-sm font-semibold">Stale unanswered asks</h2>
                  {recovery.stale_asks.map((ask) => (
                    <Link
                      key={ask.message_id}
                      to={`/chat/${ask.channel_id}`}
                      className="block rounded-xl border border-border bg-card px-4 py-3 hover:border-primary/40"
                    >
                      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span>{ask.sender_label}</span>
                        <span>{ask.age_hours}h ago</span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-sm">{ask.preview}</p>
                    </Link>
                  ))}
                </section>
              </div>
            )}
          </div>
        ) : null}
      </div>
    </V3Shell>
  )
}
